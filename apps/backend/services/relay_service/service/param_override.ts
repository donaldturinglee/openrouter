import type {Request} from 'express';
import {
  ERROR_CODE_CHANNEL_HEADER_OVERRIDE_INVALID,
  ERROR_CODE_CHANNEL_PARAM_OVERRIDE_INVALID,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  isPlainRecord,
  type RelayFormat,
} from '@openrouter/relaykit';

import type {ChannelOtherSettingsJson} from '../../channel_service/domain/channel.js';
import type {RelayInfo} from './relay_info.js';

/** Header patch effect queued by `requestplugin.outbound` (`header.patch`). */
export interface RequestPluginHeaderEffect {
  action: 'set' | 'remove';
  name: string;
  value?: string;
}

const SENSITIVE_AUDIT_PATH_PREFIXES = [
  'model',
  'original_model',
  'upstream_model',
  'reasoning',
  'reasoning_effort',
  'output_config',
  'generationConfig.thinkingConfig',
  'generation_config.thinking_config',
  'service_tier',
  'inference_geo',
  'speed',
  'messages',
  'input',
  'instructions',
  'system',
  'contents',
  'systemInstruction',
  'system_instruction',
] as const;

/** Exact 18 lowercased headers skipped by `HeaderOverride` allowlist passthrough (`*` / `re:*` / `regex:*`). */
export const PASSTHROUGH_SKIP_HEADERS_LOWER = new Set<string>([
  // Hop-by-hop
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // Framing / session
  'cookie',
  'host',
  'content-length',
  'accept-encoding',
  // Credentials
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  // WebSocket handshake
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
]);

const PATH_BASED_WILDCARD_MODES = new Set<string>([
  'delete',
  'set',
  'prepend',
  'append',
  'trim_prefix',
  'trim_suffix',
  'ensure_prefix',
  'ensure_suffix',
  'trim_space',
  'to_lower',
  'to_upper',
  'replace',
  'regex_replace',
  'prune_objects',
]);

const CONDITION_MODES = new Set<string>([
  'full',
  'prefix',
  'suffix',
  'contains',
  'regex',
  'gt',
  'gte',
  'lt',
  'lte',
]);

// --- 1. `removeDisabledFields` (`relay/common/relay_info.go:1212-1290`) ---

/**
 * Strips disabled upstream fields from serialized JSON unless explicitly permitted by
 * `channelOtherSettings` or bypassed by passthrough mode (`RemoveDisabledFields`).
 */
export function removeDisabledFields(
  jsonText: string,
  channelOtherSettings?: ChannelOtherSettingsJson,
  passThroughEnabled = false,
  globalDisableStore = false,
): string {
  if (passThroughEnabled || jsonText.trim() === '') {
    return jsonText;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return jsonText;
  }
  if (!isPlainRecord(parsed)) {
    return jsonText;
  }

  let mutated = false;
  const doc: Record<string, unknown> = {...parsed};

  if (!channelOtherSettings?.allow_service_tier && 'service_tier' in doc) {
    delete doc.service_tier;
    mutated = true;
  }
  if (!channelOtherSettings?.allow_inference_geo && 'inference_geo' in doc) {
    delete doc.inference_geo;
    mutated = true;
  }
  if (!channelOtherSettings?.allow_speed && 'speed' in doc) {
    delete doc.speed;
    mutated = true;
  }
  if (
    (channelOtherSettings?.disable_store || globalDisableStore) &&
    'store' in doc
  ) {
    delete doc.store;
    mutated = true;
  }
  if (
    !channelOtherSettings?.allow_safety_identifier &&
    'safety_identifier' in doc
  ) {
    delete doc.safety_identifier;
    mutated = true;
  }
  if (
    !channelOtherSettings?.allow_include_obfuscation &&
    isPlainRecord(doc.stream_options) &&
    'include_obfuscation' in doc.stream_options
  ) {
    const nextStreamOpts = {...doc.stream_options};
    delete nextStreamOpts.include_obfuscation;
    if (Object.keys(nextStreamOpts).length === 0) {
      delete doc.stream_options;
    } else {
      doc.stream_options = nextStreamOpts;
    }
    mutated = true;
  }

  return mutated ? JSON.stringify(doc) : jsonText;
}

// --- 2. JSON Path Navigation, Negative Indices & Wildcards ---

interface ConditionOperation {
  path: string;
  mode: string;
  value: unknown;
  invert: boolean;
  passMissingKey: boolean;
}

interface ParamOperation {
  path?: string;
  mode: string;
  value?: unknown;
  keepOrigin?: boolean;
  from?: string;
  to?: string;
  conditions: ConditionOperation[];
  logic: 'AND' | 'OR';
}

function splitPathTokens(rawPath: string): string[] {
  const tokens: string[] = [];
  let current = '';
  for (let i = 0; i < rawPath.length; i += 1) {
    const ch = rawPath[i]!;
    if (ch === '\\' && i + 1 < rawPath.length) {
      current += rawPath[i + 1]!;
      i += 1;
    } else if (ch === '.') {
      tokens.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '' || rawPath.endsWith('.')) {
    tokens.push(current);
  }
  return tokens;
}

function joinPathTokens(tokens: string[]): string {
  return tokens.map((t) => t.replace(/[\\.*]/g, '\\$&')).join('.');
}

function getByTokens(
  root: unknown,
  tokens: string[],
): {exists: boolean; value: unknown} {
  if (tokens.length === 0) {
    return {exists: true, value: root};
  }
  let cur: unknown = root;
  for (const tok of tokens) {
    if (Array.isArray(cur)) {
      if (!/^-?\d+$/.test(tok)) {
        return {exists: false, value: undefined};
      }
      let idx = Number(tok);
      if (idx < 0) {
        idx = cur.length + idx;
      }
      if (idx < 0 || idx >= cur.length) {
        return {exists: false, value: undefined};
      }
      cur = cur[idx];
    } else if (isPlainRecord(cur)) {
      if (!Object.prototype.hasOwnProperty.call(cur, tok)) {
        return {exists: false, value: undefined};
      }
      cur = cur[tok];
    } else {
      return {exists: false, value: undefined};
    }
  }
  return {exists: cur !== undefined, value: cur};
}

function resolveNegativeIndicesInPath(root: unknown, rawPath: string): string {
  if (!rawPath.includes('.-')) {
    return rawPath;
  }
  const tokens = splitPathTokens(rawPath);
  const resolved: string[] = [];
  let cur: unknown = root;

  for (const tok of tokens) {
    if (/^-\d+$/.test(tok) && Array.isArray(cur)) {
      const idx = cur.length + Number(tok);
      if (idx >= 0 && idx < cur.length) {
        resolved.push(String(idx));
        cur = cur[idx];
        continue;
      }
    }
    resolved.push(tok);
    if (Array.isArray(cur) && /^\d+$/.test(tok)) {
      cur = cur[Number(tok)];
    } else if (isPlainRecord(cur)) {
      cur = cur[tok];
    } else {
      cur = undefined;
    }
  }
  return joinPathTokens(resolved);
}

function expandWildcardPaths(root: unknown, rawPath: string): string[] {
  const negResolved = resolveNegativeIndicesInPath(root, rawPath);
  const tokens = splitPathTokens(negResolved);
  if (!tokens.includes('*')) {
    return [negResolved];
  }

  const results: string[][] = [];
  const walk = (node: unknown, idx: number, prefix: string[]) => {
    if (idx === tokens.length) {
      results.push(prefix);
      return;
    }
    const tok = tokens[idx]!;
    if (tok === '*') {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          walk(node[i], idx + 1, [...prefix, String(i)]);
        }
      } else if (isPlainRecord(node)) {
        for (const k of Object.keys(node).sort()) {
          walk(node[k], idx + 1, [...prefix, k]);
        }
      }
      return;
    }
    if (Array.isArray(node) && /^\d+$/.test(tok)) {
      const arrIdx = Number(tok);
      if (arrIdx >= 0 && arrIdx < node.length) {
        walk(node[arrIdx], idx + 1, [...prefix, tok]);
      }
    } else if (isPlainRecord(node)) {
      if (
        idx === tokens.length - 1 ||
        Object.prototype.hasOwnProperty.call(node, tok)
      ) {
        walk(node[tok], idx + 1, [...prefix, tok]);
      }
    }
  };

  walk(root, 0, []);
  return results.map(joinPathTokens);
}

function setByPath(
  root: Record<string, unknown>,
  rawPath: string,
  val: unknown,
): void {
  const resolved = resolveNegativeIndicesInPath(root, rawPath);
  const tokens = splitPathTokens(resolved);
  if (tokens.length === 0) {
    return;
  }
  let cur: Record<string, unknown> | unknown[] = root;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const tok = tokens[i]!;
    const nextTok = tokens[i + 1]!;
    const nextContainer = /^\d+$/.test(nextTok) ? [] : {};
    if (Array.isArray(cur)) {
      const idx = Number(tok);
      if (!Number.isInteger(idx) || idx < 0) {
        throw paramConfigError(
          `invalid array index "${tok}" in path "${rawPath}"`,
        );
      }
      if (
        cur[idx] === undefined ||
        cur[idx] === null ||
        typeof cur[idx] !== 'object'
      ) {
        cur[idx] = nextContainer;
      }
      cur = cur[idx] as Record<string, unknown> | unknown[];
    } else {
      if (
        cur[tok] === undefined ||
        cur[tok] === null ||
        typeof cur[tok] !== 'object'
      ) {
        cur[tok] = nextContainer;
      }
      cur = cur[tok] as Record<string, unknown> | unknown[];
    }
  }

  const leaf = tokens.at(-1)!;
  if (Array.isArray(cur)) {
    const idx = Number(leaf);
    if (!Number.isInteger(idx) || idx < 0) {
      throw paramConfigError(
        `invalid array index "${leaf}" in path "${rawPath}"`,
      );
    }
    cur[idx] = structuredClone(val);
  } else {
    cur[leaf] = structuredClone(val);
  }
}

function deleteByPath(root: Record<string, unknown>, rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === '') {
    return false;
  }
  const resolved = resolveNegativeIndicesInPath(root, trimmed);
  const tokens = splitPathTokens(resolved);
  if (tokens.length === 0) {
    return false;
  }
  const parentLookup = getByTokens(root, tokens.slice(0, -1));
  if (!parentLookup.exists) {
    return false;
  }
  const leaf = tokens.at(-1)!;
  const parent = parentLookup.value;
  if (Array.isArray(parent)) {
    if (!/^\d+$/.test(leaf)) {
      return false;
    }
    const idx = Number(leaf);
    if (idx < 0 || idx >= parent.length) {
      return false;
    }
    parent.splice(idx, 1);
    return true;
  }
  if (
    isPlainRecord(parent) &&
    Object.prototype.hasOwnProperty.call(parent, leaf)
  ) {
    delete parent[leaf];
    return true;
  }
  return false;
}

// --- 3. Errors & Condition Evaluation ---

function paramConfigError(message: string): NewApiError {
  return new NewApiError(message, {
    statusCode: 500,
    errorCode: ERROR_CODE_CHANNEL_PARAM_OVERRIDE_INVALID,
    errorType: 'new_api_error',
    skipRetry: true,
  });
}

function paramRequestValueError(message: string): NewApiError {
  return new NewApiError(message, {
    statusCode: 400,
    errorCode: ERROR_CODE_INVALID_REQUEST,
    errorType: 'invalid_request_error',
    skipRetry: true,
  });
}

function headerConfigError(message: string): NewApiError {
  return new NewApiError(message, {
    statusCode: 500,
    errorCode: ERROR_CODE_CHANNEL_HEADER_OVERRIDE_INVALID,
    errorType: 'new_api_error',
    skipRetry: true,
  });
}

function jsonTypeCategory(val: unknown): string {
  if (val === null) {
    return 'null';
  }
  if (Array.isArray(val)) {
    return 'array';
  }
  return typeof val;
}

function stringifyScalar(val: unknown): string {
  if (val === null || val === undefined) {
    return '';
  }
  if (typeof val === 'string') {
    return val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  return JSON.stringify(val);
}

function tryParseConditions(rawConds: unknown): ConditionOperation[] | null {
  if (rawConds === undefined || rawConds === null) {
    return [];
  }
  if (Array.isArray(rawConds)) {
    const out: ConditionOperation[] = [];
    for (const item of rawConds) {
      if (!isPlainRecord(item)) {
        return null;
      }
      const path = typeof item.path === 'string' ? item.path.trim() : '';
      const mode =
        typeof item.mode === 'string' ? item.mode.trim().toLowerCase() : '';
      if (path === '' || !CONDITION_MODES.has(mode)) {
        return null;
      }
      out.push({
        path,
        mode,
        value: item.value,
        invert: item.invert === true,
        passMissingKey: item.pass_missing_key === true,
      });
    }
    return out;
  }
  if (isPlainRecord(rawConds)) {
    const entries = Object.entries(rawConds);
    if (entries.length === 0) {
      return null;
    }
    const out: ConditionOperation[] = [];
    for (const [rawKey, val] of entries) {
      const path = rawKey.trim();
      if (path === '') {
        return null;
      }
      out.push({
        path,
        mode: 'full',
        value: val,
        invert: false,
        passMissingKey: false,
      });
    }
    return out;
  }
  return null;
}

function tryParseOperations(
  paramOverride: Record<string, unknown>,
): ParamOperation[] | null {
  const rawOpsEntry = Object.entries(paramOverride).find(
    ([k]) => k.trim().toLowerCase() === 'operations',
  );
  if (!rawOpsEntry) {
    return null;
  }
  const rawOps = rawOpsEntry[1];
  if (!Array.isArray(rawOps)) {
    return null;
  }

  const ops: ParamOperation[] = [];
  for (const elem of rawOps) {
    if (
      !isPlainRecord(elem) ||
      typeof elem.mode !== 'string' ||
      elem.mode === ''
    ) {
      return null;
    }
    const conds = tryParseConditions(elem.conditions);
    if (conds === null) {
      return null;
    }
    const rawLogic =
      typeof elem.logic === 'string' ? elem.logic.trim().toUpperCase() : 'OR';
    ops.push({
      path: typeof elem.path === 'string' ? elem.path : undefined,
      mode: elem.mode,
      value: elem.value,
      keepOrigin: elem.keep_origin === true,
      from: typeof elem.from === 'string' ? elem.from : undefined,
      to: typeof elem.to === 'string' ? elem.to : undefined,
      conditions: conds,
      logic: rawLogic === 'AND' ? 'AND' : 'OR',
    });
  }
  return ops;
}

function evaluateSingleCondition(
  doc: unknown,
  contextObj: Record<string, unknown> | null,
  cond: ConditionOperation,
): boolean {
  const resolvedDocPath = resolveNegativeIndicesInPath(doc, cond.path);
  let lookup = getByTokens(doc, splitPathTokens(resolvedDocPath));

  if (!lookup.exists && contextObj) {
    const resolvedCtxPath = resolveNegativeIndicesInPath(contextObj, cond.path);
    lookup = getByTokens(contextObj, splitPathTokens(resolvedCtxPath));
  }

  // Critical invariant: missing key returns pass_missing_key directly WITHOUT applying invert!
  if (!lookup.exists) {
    return cond.passMissingKey;
  }

  const actual = lookup.value;
  const target = cond.value;
  let matched: boolean;

  switch (cond.mode) {
    case 'full': {
      if (actual === null && target === null) {
        matched = true;
      } else if (actual === null || target === null) {
        matched = false;
      } else if (typeof actual === 'boolean' && typeof target === 'boolean') {
        matched = actual === target;
      } else if (jsonTypeCategory(actual) !== jsonTypeCategory(target)) {
        throw paramRequestValueError(
          `condition type mismatch at path "${cond.path}": got ${jsonTypeCategory(actual)}, expected ${jsonTypeCategory(target)}`,
        );
      } else if (typeof actual === 'number' && typeof target === 'number') {
        matched = actual === target;
      } else {
        matched = stringifyScalar(actual) === stringifyScalar(target);
      }
      break;
    }
    case 'prefix':
      matched = stringifyScalar(actual).startsWith(stringifyScalar(target));
      break;
    case 'suffix':
      matched = stringifyScalar(actual).endsWith(stringifyScalar(target));
      break;
    case 'contains':
      matched = stringifyScalar(actual).includes(stringifyScalar(target));
      break;
    case 'regex': {
      if (typeof target !== 'string') {
        throw paramConfigError(
          `regex condition on "${cond.path}" requires a string pattern`,
        );
      }
      let re: RegExp;
      try {
        re = new RegExp(target);
      } catch (err) {
        throw paramConfigError(
          `invalid regex "${target}" on "${cond.path}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      matched = re.test(stringifyScalar(actual));
      break;
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof target !== 'number' || !Number.isFinite(target)) {
        throw paramConfigError(
          `numeric condition "${cond.mode}" on "${cond.path}" requires a numeric target value`,
        );
      }
      if (typeof actual !== 'number' || !Number.isFinite(actual)) {
        throw paramRequestValueError(
          `request field "${cond.path}" must be a number for "${cond.mode}" comparison`,
        );
      }
      if (cond.mode === 'gt') {
        matched = actual > target;
      } else if (cond.mode === 'gte') {
        matched = actual >= target;
      } else if (cond.mode === 'lt') {
        matched = actual < target;
      } else {
        matched = actual <= target;
      }
      break;
    }
    default:
      throw paramConfigError(`unsupported condition mode "${cond.mode}"`);
  }

  return cond.invert ? !matched : matched;
}

function evaluateConditions(
  doc: unknown,
  contextObj: Record<string, unknown> | null,
  conditions: ConditionOperation[],
  logic: 'AND' | 'OR',
): boolean {
  if (conditions.length === 0) {
    return true;
  }
  if (logic === 'AND') {
    return conditions.every((c) => evaluateSingleCondition(doc, contextObj, c));
  }
  return conditions.some((c) => evaluateSingleCondition(doc, contextObj, c));
}

// --- 4. Built-in Context, Prune Objects & Reasoning Effort Sync ---

function sanitizeHeaderMap(
  raw: Record<string, unknown> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) {
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim().toLowerCase();
    if (key === '') {
      continue;
    }
    const isRuleKey =
      key === '*' || key.startsWith('re:') || key.startsWith('regex:');
    const strVal = stringifyScalar(v).trim();
    if (strVal !== '' || isRuleKey) {
      out[key] = strVal;
    }
  }
  return out;
}

function buildOverrideContext(
  info: RelayInfo,
  req: Request | null | undefined,
  headerOverride: Record<string, string>,
): Record<string, unknown> {
  const reqHeaders: Record<string, string> = {};
  if (req?.headers) {
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') {
        reqHeaders[k.toLowerCase()] = v;
      } else if (Array.isArray(v)) {
        reqHeaders[k.toLowerCase()] = v.join(',');
      }
    }
  }

  const upstreamModel = info.getUpstreamModelName();
  const ctx: Record<string, unknown> = {
    user_id: info.userId,
    user_group: info.userGroup,
    token_group: info.tokenGroup,
    using_group: info.usingGroup,
    model: upstreamModel || info.originModelName,
    upstream_model: upstreamModel,
    original_model: info.originModelName,
    request_path: info.requestUrlPath,
    request_headers: reqHeaders,
    header_override: headerOverride,
    retry_index: info.retryIndex,
    is_retry: info.retryIndex > 0,
    retry: {
      index: info.retryIndex,
      is_retry: info.retryIndex > 0,
    },
    is_channel_test: info.isChannelTest,
  };

  if (info.lastError) {
    const errObj = {
      status_code: info.lastError.statusCode,
      message: info.lastError.message,
      code: info.lastError.errorCode,
      error_code: info.lastError.errorCode,
      type: info.lastError.errorType,
      error_type: info.lastError.errorType,
      skip_retry: info.lastError.skipRetry,
    };
    ctx.last_error = errObj;
    ctx.last_error_status_code = errObj.status_code;
    ctx.last_error_message = errObj.message;
    ctx.last_error_code = errObj.code;
    ctx.last_error_type = errObj.type;
  }

  return ctx;
}

function parsePruneRule(rawVal: unknown): {
  conditions: ConditionOperation[];
  logic: 'AND' | 'OR';
  recursive: boolean;
} {
  if (typeof rawVal === 'string' && rawVal.trim() !== '') {
    return {
      conditions: [
        {
          path: 'type',
          mode: 'full',
          value: rawVal.trim(),
          invert: false,
          passMissingKey: false,
        },
      ],
      logic: 'AND',
      recursive: true,
    };
  }
  if (!isPlainRecord(rawVal)) {
    throw paramConfigError(
      'prune_objects requires a non-empty string or configuration object',
    );
  }
  const logic =
    typeof rawVal.logic === 'string' &&
    rawVal.logic.trim().toUpperCase() === 'OR'
      ? 'OR'
      : 'AND';
  const recursive = rawVal.recursive !== false;
  const conditions: ConditionOperation[] = [];

  if (rawVal.conditions !== undefined) {
    const parsed = tryParseConditions(rawVal.conditions);
    if (!parsed) {
      throw paramConfigError('invalid conditions inside prune_objects');
    }
    conditions.push(...parsed);
  }
  if (isPlainRecord(rawVal.where)) {
    for (const [k, v] of Object.entries(rawVal.where)) {
      if (k.trim() !== '') {
        conditions.push({
          path: k.trim(),
          mode: 'full',
          value: v,
          invert: false,
          passMissingKey: false,
        });
      }
    }
  }
  if (typeof rawVal.type === 'string' && rawVal.type.trim() !== '') {
    conditions.push({
      path: 'type',
      mode: 'full',
      value: rawVal.type.trim(),
      invert: false,
      passMissingKey: false,
    });
  }

  if (conditions.length === 0) {
    throw paramConfigError(
      'prune_objects requires at least one match condition',
    );
  }
  return {conditions, logic, recursive};
}

function pruneNodeInPlace(
  node: unknown,
  rule: {
    conditions: ConditionOperation[];
    logic: 'AND' | 'OR';
    recursive: boolean;
  },
): void {
  if (Array.isArray(node)) {
    for (let i = node.length - 1; i >= 0; i -= 1) {
      const child = node[i];
      if (isPlainRecord(child)) {
        if (evaluateConditions(child, null, rule.conditions, rule.logic)) {
          node.splice(i, 1);
          continue;
        }
      }
      if (rule.recursive && (Array.isArray(child) || isPlainRecord(child))) {
        pruneNodeInPlace(child, rule);
      }
    }
  } else if (isPlainRecord(node)) {
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (isPlainRecord(child)) {
        if (evaluateConditions(child, null, rule.conditions, rule.logic)) {
          delete node[key];
          continue;
        }
      }
      if (rule.recursive && (Array.isArray(child) || isPlainRecord(child))) {
        pruneNodeInPlace(child, rule);
      }
    }
  }
}

function effortFromBudgetNum(budget: number): string {
  if (budget === 0) {
    return 'none';
  }
  if (budget < 0) {
    return 'high';
  }
  if (budget <= 1024) {
    return 'low';
  }
  if (budget <= 8192) {
    return 'medium';
  }
  return 'high';
}

function extractReasoningEffortFromJsonObject(
  format: RelayFormat,
  doc: Record<string, unknown>,
): {exists: boolean; effort: string} {
  if (format === RELAY_FORMAT_OPENAI) {
    if (
      typeof doc.reasoning_effort === 'string' &&
      doc.reasoning_effort !== ''
    ) {
      return {exists: true, effort: doc.reasoning_effort};
    }
    if (isPlainRecord(doc.reasoning)) {
      if (doc.reasoning.enabled === false) {
        return {exists: true, effort: 'none'};
      }
      if (
        typeof doc.reasoning.effort === 'string' &&
        doc.reasoning.effort !== ''
      ) {
        return {exists: true, effort: doc.reasoning.effort};
      }
      if (typeof doc.reasoning.max_tokens === 'number') {
        return {
          exists: true,
          effort: effortFromBudgetNum(doc.reasoning.max_tokens),
        };
      }
      if (doc.reasoning.enabled === true) {
        return {exists: true, effort: 'high'};
      }
    }
    return {exists: false, effort: ''};
  }

  if (format === RELAY_FORMAT_OPENAI_RESPONSES) {
    if (
      isPlainRecord(doc.reasoning) &&
      typeof doc.reasoning.effort === 'string' &&
      doc.reasoning.effort !== ''
    ) {
      return {exists: true, effort: doc.reasoning.effort};
    }
    return {exists: false, effort: ''};
  }

  if (format === RELAY_FORMAT_CLAUDE) {
    if (
      isPlainRecord(doc.output_config) &&
      typeof doc.output_config.effort === 'string' &&
      doc.output_config.effort !== ''
    ) {
      return {exists: true, effort: doc.output_config.effort};
    }
    if (isPlainRecord(doc.thinking)) {
      if (doc.thinking.type === 'disabled') {
        return {exists: true, effort: 'none'};
      }
      if (typeof doc.thinking.budget_tokens === 'number') {
        return {
          exists: true,
          effort: effortFromBudgetNum(doc.thinking.budget_tokens),
        };
      }
      if (doc.thinking.type === 'enabled' || doc.thinking.type === 'adaptive') {
        return {exists: true, effort: 'high'};
      }
    }
    return {exists: false, effort: ''};
  }

  if (format === RELAY_FORMAT_GEMINI) {
    const gen = isPlainRecord(doc.generationConfig)
      ? doc.generationConfig
      : isPlainRecord(doc.generation_config)
        ? doc.generation_config
        : undefined;
    const tc =
      gen && isPlainRecord(gen.thinkingConfig)
        ? gen.thinkingConfig
        : gen && isPlainRecord(gen.thinking_config)
          ? gen.thinking_config
          : undefined;
    if (tc) {
      const lvl = tc.thinkingLevel ?? tc.thinking_level;
      if (typeof lvl === 'string' && lvl !== '') {
        return {exists: true, effort: lvl.toLowerCase()};
      }
      const bud = tc.thinkingBudget ?? tc.thinking_budget;
      if (typeof bud === 'number') {
        return {exists: true, effort: effortFromBudgetNum(bud)};
      }
    }
  }

  return {exists: false, effort: ''};
}

function isSensitiveAuditPath(rawPath: string | undefined): boolean {
  if (!rawPath) {
    return false;
  }
  const trimmed = rawPath.trim();
  return SENSITIVE_AUDIT_PATH_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix}.`),
  );
}

// --- 5. Main `applyParamOverrideWithRelayInfo` Engine (All 23 Modes) ---

/** Result returned by `applyParamOverrideWithRelayInfo`. */
export interface ParamOverrideResult {
  jsonText: string;
  runtimeHeadersOverride: Record<string, string>;
  audit: string[];
}

/**
 * Executes legacy top-level key overrides and all 23 `ParamOperation` modes against `jsonText`,
 * updating `info.reasoningEffort`, runtime header overrides, and `ParamOverrideAudit`
 * (`relay/common/override.go:ApplyParamOverrideWithRelayInfo`).
 */
export function applyParamOverrideWithRelayInfo(
  jsonText: string,
  paramOverride: Record<string, unknown> | null | undefined,
  info: RelayInfo,
  req?: Request | null,
): ParamOverrideResult {
  const initialHeaders = sanitizeHeaderMap(info.channelMeta?.headersOverride);
  if (!paramOverride || Object.keys(paramOverride).length === 0) {
    return {
      jsonText,
      runtimeHeadersOverride: initialHeaders,
      audit: [],
    };
  }

  let beforeDoc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    if (!isPlainRecord(parsed)) {
      throw new Error('JSON body must be an object');
    }
    beforeDoc = parsed;
  } catch (err) {
    throw paramConfigError(
      `param_override requires valid JSON object body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const doc = structuredClone(beforeDoc);
  const headerOverride = {...initialHeaders};
  const contextObj = buildOverrideContext(info, req, headerOverride);
  const parsedOps = tryParseOperations(paramOverride);

  const legacyEntries =
    parsedOps === null
      ? Object.entries(paramOverride)
      : Object.entries(paramOverride).filter(
          ([k]) => k.trim().toLowerCase() !== 'operations',
        );

  let shouldAudit = legacyEntries.some(([k]) => isSensitiveAuditPath(k));
  if (!shouldAudit && parsedOps) {
    shouldAudit = parsedOps.some(
      (op) =>
        isSensitiveAuditPath(op.path) ||
        isSensitiveAuditPath(op.from) ||
        isSensitiveAuditPath(op.to),
    );
  }
  const auditSet = new Set<string>();
  const recordAudit = (line: string) => {
    if (shouldAudit) {
      auditSet.add(line);
    }
  };

  // 1. Legacy literal top-level key/value map (dots & wildcards stay literal!)
  for (const [literalKey, val] of legacyEntries) {
    doc[literalKey] = structuredClone(val);
    recordAudit(`legacy.set(${literalKey})`);
  }

  // 2. Structured `operations` array
  if (parsedOps) {
    const readContextHeader = (lowerName: string): string | undefined => {
      if (
        Object.prototype.hasOwnProperty.call(headerOverride, lowerName) &&
        headerOverride[lowerName] !== ''
      ) {
        return headerOverride[lowerName];
      }
      const reqHdrs = contextObj.request_headers as Record<string, string>;
      if (
        Object.prototype.hasOwnProperty.call(reqHdrs, lowerName) &&
        reqHdrs[lowerName] !== ''
      ) {
        return reqHdrs[lowerName];
      }
      return undefined;
    };

    for (const op of parsedOps) {
      if (!evaluateConditions(doc, contextObj, op.conditions, op.logic)) {
        continue;
      }

      if (op.mode === 'return_error') {
        if (typeof op.value === 'string' && op.value.trim() !== '') {
          throw new NewApiError(op.value.trim(), {
            statusCode: 400,
            errorCode: ERROR_CODE_INVALID_REQUEST,
            errorType: 'invalid_request_error',
            skipRetry: true,
          });
        }
        if (isPlainRecord(op.value)) {
          const msgRaw = op.value.message ?? op.value.msg;
          const msg = typeof msgRaw === 'string' ? msgRaw.trim() : '';
          if (msg === '') {
            throw paramConfigError('return_error requires a non-empty message');
          }
          const code =
            typeof op.value.code === 'string' && op.value.code !== ''
              ? op.value.code
              : ERROR_CODE_INVALID_REQUEST;
          const errType =
            typeof op.value.type === 'string' && op.value.type !== ''
              ? op.value.type
              : 'invalid_request_error';
          const statusRaw = op.value.status_code ?? op.value.status ?? 400;
          const statusCode =
            typeof statusRaw === 'number' &&
            Number.isInteger(statusRaw) &&
            statusRaw >= 100 &&
            statusRaw <= 511
              ? statusRaw
              : 400;
          const skipRetry = op.value.skip_retry !== false;
          throw new NewApiError(msg, {
            statusCode,
            errorCode: code,
            errorType: errType,
            skipRetry,
          });
        }
        throw paramConfigError('invalid return_error configuration');
      }

      if (op.mode === 'move' || op.mode === 'copy') {
        const fromPath = (op.from ?? '').trim();
        const toPath = (op.to ?? '').trim();
        if (fromPath === '' || toPath === '') {
          throw paramConfigError(
            `${op.mode} requires non-empty "from" and "to"`,
          );
        }
        const resolvedFrom = resolveNegativeIndicesInPath(doc, fromPath);
        const src = getByTokens(doc, splitPathTokens(resolvedFrom));
        if (!src.exists) {
          throw paramConfigError(
            `${op.mode} source path "${fromPath}" does not exist`,
          );
        }
        setByPath(doc, toPath, src.value);
        if (op.mode === 'move') {
          deleteByPath(doc, resolvedFrom);
        }
        recordAudit(`${op.mode}(${fromPath} -> ${toPath})`);
        continue;
      }

      if (op.mode === 'set_header') {
        const hName = (op.path ?? '').trim().toLowerCase();
        if (hName === '' || op.value === undefined || op.value === null) {
          throw paramConfigError(
            'set_header requires non-empty "path" and non-null "value"',
          );
        }
        if (op.keepOrigin && headerOverride[hName]) {
          continue;
        }
        if (isPlainRecord(op.value)) {
          const mapping = op.value;
          const keepOnlyDeclared = mapping.$keep_only_declared === true;
          const existingRaw = readContextHeader(hName) ?? '';
          const existingTokens = existingRaw
            .split(',')
            .map((t) => t.trim())
            .filter((t) => t !== '');
          const outTokens: string[] = [];

          const appendMapped = (mappedVal: unknown) => {
            if (mappedVal === null || mappedVal === undefined) {
              return;
            }
            if (Array.isArray(mappedVal)) {
              for (const item of mappedVal) {
                const s = stringifyScalar(item).trim();
                if (s !== '') {
                  outTokens.push(s);
                }
              }
            } else {
              for (const part of stringifyScalar(mappedVal).split(',')) {
                const s = part.trim();
                if (s !== '') {
                  outTokens.push(s);
                }
              }
            }
          };

          for (const tok of existingTokens) {
            if (Object.prototype.hasOwnProperty.call(mapping, tok)) {
              appendMapped(mapping[tok]);
            } else if (
              !keepOnlyDeclared &&
              Object.prototype.hasOwnProperty.call(mapping, '*')
            ) {
              appendMapped(mapping['*']);
            } else if (!keepOnlyDeclared) {
              outTokens.push(tok);
            }
          }

          if (mapping.$append !== undefined) {
            appendMapped(mapping.$append);
          }

          const uniq = [...new Set(outTokens)];
          if (uniq.length === 0) {
            delete headerOverride[hName];
          } else {
            headerOverride[hName] = uniq.join(',');
          }
        } else {
          const valStr = stringifyScalar(op.value).trim();
          if (valStr === '') {
            delete headerOverride[hName];
          } else {
            headerOverride[hName] = valStr;
          }
        }
        recordAudit(`set_header(${hName})`);
        continue;
      }

      if (op.mode === 'delete_header') {
        const hName = (op.path ?? '').trim().toLowerCase();
        if (hName === '') {
          throw paramConfigError('delete_header requires non-empty "path"');
        }
        delete headerOverride[hName];
        recordAudit(`delete_header(${hName})`);
        continue;
      }

      if (op.mode === 'copy_header' || op.mode === 'move_header') {
        const fromH = (op.from ?? op.path ?? '').trim().toLowerCase();
        const toH = (op.to ?? op.path ?? '').trim().toLowerCase();
        if (fromH === '' || toH === '') {
          throw paramConfigError(
            `${op.mode} requires non-empty source and target header names`,
          );
        }
        const srcVal = readContextHeader(fromH);
        if (srcVal !== undefined) {
          if (!(op.keepOrigin && headerOverride[toH])) {
            headerOverride[toH] = srcVal;
          }
          if (op.mode === 'move_header' && fromH !== toH) {
            delete headerOverride[fromH];
          }
          recordAudit(`${op.mode}(${fromH} -> ${toH})`);
        }
        continue;
      }

      if (op.mode === 'pass_headers') {
        const names: string[] = [];
        const pushHeaderInput = (raw: unknown) => {
          if (typeof raw === 'string') {
            const trimmed = raw.trim();
            if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
              try {
                pushHeaderInput(JSON.parse(trimmed));
                return;
              } catch {
                // Treat as comma-separated header list
              }
            }
            for (const part of trimmed.split(',')) {
              if (part.trim() !== '') {
                names.push(part.trim().toLowerCase());
              }
            }
          } else if (Array.isArray(raw)) {
            for (const item of raw) {
              pushHeaderInput(item);
            }
          } else if (isPlainRecord(raw)) {
            if (raw.headers !== undefined) {
              pushHeaderInput(raw.headers);
            }
            if (raw.names !== undefined) {
              pushHeaderInput(raw.names);
            }
            if (raw.header !== undefined) {
              pushHeaderInput(raw.header);
            }
          }
        };
        pushHeaderInput(op.value);
        for (const hName of names) {
          if (op.keepOrigin && headerOverride[hName]) {
            continue;
          }
          const srcVal = readContextHeader(hName);
          if (srcVal !== undefined) {
            headerOverride[hName] = srcVal;
          }
        }
        recordAudit(`pass_headers(${names.join(',')})`);
        continue;
      }

      if (op.mode === 'sync_fields') {
        const fromSpec = (op.from ?? '').trim();
        const toSpec = (op.to ?? '').trim();
        if (fromSpec === '' || toSpec === '') {
          throw paramConfigError(
            'sync_fields requires non-empty "from" and "to"',
          );
        }
        const readSyncSide = (
          spec: string,
        ): {present: boolean; value: unknown} => {
          if (spec.toLowerCase().startsWith('header:')) {
            const hName = spec.slice(7).trim().toLowerCase();
            const v = readContextHeader(hName);
            const present = v !== undefined && v.trim() !== '';
            return {present, value: v};
          }
          const jsonPath = spec.toLowerCase().startsWith('json:')
            ? spec.slice(5).trim()
            : spec.toLowerCase().startsWith('body:')
              ? spec.slice(5).trim()
              : spec;
          const resolved = resolveNegativeIndicesInPath(doc, jsonPath);
          const got = getByTokens(doc, splitPathTokens(resolved));
          const present =
            got.exists &&
            got.value !== null &&
            !(typeof got.value === 'string' && got.value.trim() === '');
          return {present, value: got.value};
        };

        const writeSyncSide = (spec: string, val: unknown) => {
          if (spec.toLowerCase().startsWith('header:')) {
            const hName = spec.slice(7).trim().toLowerCase();
            const s = stringifyScalar(val).trim();
            if (s !== '') {
              headerOverride[hName] = s;
            }
            return;
          }
          const jsonPath = spec.toLowerCase().startsWith('json:')
            ? spec.slice(5).trim()
            : spec.toLowerCase().startsWith('body:')
              ? spec.slice(5).trim()
              : spec;
          setByPath(doc, jsonPath, val);
        };

        const left = readSyncSide(fromSpec);
        const right = readSyncSide(toSpec);
        if (left.present && !right.present) {
          writeSyncSide(toSpec, left.value);
          recordAudit(`sync_fields(${fromSpec} -> ${toSpec})`);
        } else if (right.present && !left.present) {
          writeSyncSide(fromSpec, right.value);
          recordAudit(`sync_fields(${toSpec} -> ${fromSpec})`);
        }
        continue;
      }

      if (!PATH_BASED_WILDCARD_MODES.has(op.mode)) {
        throw paramConfigError(`unsupported param_override mode "${op.mode}"`);
      }

      if (op.mode === 'prune_objects') {
        const rule = parsePruneRule(op.value);
        const rawPath = (op.path ?? '').trim();
        if (rawPath === '') {
          pruneNodeInPlace(doc, rule);
        } else {
          for (const targetPath of expandWildcardPaths(doc, rawPath)) {
            const got = getByTokens(doc, splitPathTokens(targetPath));
            if (got.exists) {
              pruneNodeInPlace(got.value, rule);
            }
          }
        }
        continue;
      }

      const rawOpPath = (op.path ?? '').trim();
      if (rawOpPath === '') {
        if (op.mode === 'delete') {
          continue;
        }
        throw paramConfigError(`mode "${op.mode}" requires a non-empty "path"`);
      }

      const targetPaths = expandWildcardPaths(doc, rawOpPath);
      if (op.mode === 'delete') {
        for (let i = targetPaths.length - 1; i >= 0; i -= 1) {
          if (deleteByPath(doc, targetPaths[i]!)) {
            recordAudit(`delete(${targetPaths[i]!})`);
          }
        }
        continue;
      }

      for (const targetPath of targetPaths) {
        const cur = getByTokens(doc, splitPathTokens(targetPath));

        if (op.mode === 'set') {
          if (op.keepOrigin && cur.exists) {
            continue;
          }
          setByPath(doc, targetPath, op.value);
          recordAudit(`set(${targetPath})`);
          continue;
        }

        if (op.mode === 'prepend' || op.mode === 'append') {
          if (!cur.exists) {
            throw paramConfigError(
              `${op.mode} target "${targetPath}" does not exist`,
            );
          }
          if (Array.isArray(cur.value)) {
            const items = Array.isArray(op.value)
              ? structuredClone(op.value)
              : [structuredClone(op.value)];
            const nextArr =
              op.mode === 'prepend'
                ? [...items, ...cur.value]
                : [...cur.value, ...items];
            setByPath(doc, targetPath, nextArr);
          } else if (typeof cur.value === 'string') {
            const piece = stringifyScalar(op.value);
            setByPath(
              doc,
              targetPath,
              op.mode === 'prepend'
                ? `${piece}${cur.value}`
                : `${cur.value}${piece}`,
            );
          } else if (isPlainRecord(cur.value) && isPlainRecord(op.value)) {
            const merged = {...cur.value};
            for (const key of Object.keys(op.value).sort()) {
              if (
                op.keepOrigin &&
                merged[key] !== undefined &&
                merged[key] !== null
              ) {
                continue;
              }
              merged[key] = structuredClone(op.value[key]);
            }
            setByPath(doc, targetPath, merged);
          } else {
            throw paramConfigError(
              `${op.mode} cannot be applied to type ${jsonTypeCategory(cur.value)} at "${targetPath}"`,
            );
          }
          recordAudit(`${op.mode}(${targetPath})`);
          continue;
        }

        // String-only transformations
        if (!cur.exists || typeof cur.value !== 'string') {
          throw paramConfigError(
            `${op.mode} requires existing string at "${targetPath}"`,
          );
        }
        const str = cur.value;

        switch (op.mode) {
          case 'trim_prefix': {
            if (op.value === undefined || op.value === null) {
              throw paramConfigError('trim_prefix requires non-null value');
            }
            const pfx = stringifyScalar(op.value);
            setByPath(
              doc,
              targetPath,
              str.startsWith(pfx) ? str.slice(pfx.length) : str,
            );
            break;
          }
          case 'trim_suffix': {
            if (op.value === undefined || op.value === null) {
              throw paramConfigError('trim_suffix requires non-null value');
            }
            const sfx = stringifyScalar(op.value);
            setByPath(
              doc,
              targetPath,
              sfx !== '' && str.endsWith(sfx) ? str.slice(0, -sfx.length) : str,
            );
            break;
          }
          case 'ensure_prefix': {
            const pfx = stringifyScalar(op.value);
            if (pfx === '') {
              throw paramConfigError('ensure_prefix requires non-empty value');
            }
            if (!str.startsWith(pfx)) {
              setByPath(doc, targetPath, `${pfx}${str}`);
            }
            break;
          }
          case 'ensure_suffix': {
            const sfx = stringifyScalar(op.value);
            if (sfx === '') {
              throw paramConfigError('ensure_suffix requires non-empty value');
            }
            if (!str.endsWith(sfx)) {
              setByPath(doc, targetPath, `${str}${sfx}`);
            }
            break;
          }
          case 'trim_space':
            setByPath(doc, targetPath, str.trim());
            break;
          case 'to_lower':
            setByPath(doc, targetPath, str.toLowerCase());
            break;
          case 'to_upper':
            setByPath(doc, targetPath, str.toUpperCase());
            break;
          case 'replace': {
            const fromStr = op.from ?? '';
            if (fromStr === '') {
              throw paramConfigError('replace requires non-empty "from"');
            }
            setByPath(doc, targetPath, str.replaceAll(fromStr, op.to ?? ''));
            break;
          }
          case 'regex_replace': {
            const pat = op.from ?? '';
            if (pat === '') {
              throw paramConfigError('regex_replace requires non-empty "from"');
            }
            let re: RegExp;
            try {
              re = new RegExp(pat, 'g');
            } catch (err) {
              throw paramConfigError(
                `invalid regex "${pat}" in regex_replace: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            setByPath(doc, targetPath, str.replace(re, op.to ?? ''));
            break;
          }
          default:
            break;
        }
        recordAudit(`${op.mode}(${targetPath})`);
      }
    }
  }

  // 3. Synchronize `info.reasoningEffort` after ParamOverride
  const finalFormat = info.requestConversionChain.at(-1) ?? info.relayFormat;
  const beforeReasoning = extractReasoningEffortFromJsonObject(
    finalFormat,
    beforeDoc,
  );
  const afterReasoning = extractReasoningEffortFromJsonObject(finalFormat, doc);
  if (afterReasoning.exists) {
    info.setReasoningEffort(afterReasoning.effort);
  } else if (beforeReasoning.exists) {
    info.setReasoningEffort('');
  }

  return {
    jsonText: JSON.stringify(doc),
    runtimeHeadersOverride: headerOverride,
    audit: [...auditSet],
  };
}

// --- 6. `applyHeaderOverride` (`relay/channel/api_request.go`) ---

/**
 * Applies queued `RequestPluginHeaderEffect` patches followed by channel/runtime `HeaderOverride`
 * (Pass 1 allowlist passthrough `*`/`re:*`/`regex:*` skipping the 18 unsafe headers; Pass 2 explicit
 * overrides with `{client_header:<name>}` and `{api_key}` templates).
 */
export {applyParamOverrideWithRelayInfo as applyParamOverride};
export function applyHeaderOverride(params: {
  headers: Headers;
  info: RelayInfo;
  req?: Request | null;
  effectiveHeaderOverride?: Record<string, unknown> | null;
  pluginHeaderEffects?: readonly RequestPluginHeaderEffect[];
}): {overriddenPluginHeaders: string[]} {
  const {headers, info, req, effectiveHeaderOverride, pluginHeaderEffects} =
    params;
  const apiKey = info.channelMeta?.apiKey ?? '';

  // Step 3a: RequestPluginHeaders (skipping any header whose current value contains info.apiKey)
  const touchedByPlugin = new Set<string>();
  for (const eff of pluginHeaderEffects ?? []) {
    const hName = eff.name.trim();
    if (hName === '') {
      continue;
    }
    const curVal = headers.get(hName) ?? '';
    if (apiKey !== '' && curVal.includes(apiKey)) {
      continue;
    }
    if (eff.action === 'remove') {
      headers.delete(hName);
      touchedByPlugin.add(hName.toLowerCase());
    } else if (eff.action === 'set' && eff.value !== undefined) {
      headers.set(hName, eff.value);
      touchedByPlugin.add(hName.toLowerCase());
    }
  }

  const rawOverride =
    effectiveHeaderOverride ?? info.channelMeta?.headersOverride ?? null;
  if (!rawOverride || Object.keys(rawOverride).length === 0) {
    return {overriddenPluginHeaders: []};
  }

  const resolvedHeaders = new Map<string, {key: string; value: string}>();

  // Pass 1: Allowlist passthrough rules (`*`, `re:*`, `regex:*`)
  const passthroughMatchers: Array<(headerName: string) => boolean> = [];
  const explicitEntries: Array<[string, string]> = [];

  for (const [rawKey, rawVal] of Object.entries(rawOverride)) {
    const trimmedKey = rawKey.trim();
    if (trimmedKey === '') {
      continue;
    }
    const lowerKey = trimmedKey.toLowerCase();
    if (lowerKey === '*') {
      passthroughMatchers.push(() => true);
    } else if (lowerKey.startsWith('re:') || lowerKey.startsWith('regex:')) {
      const colonIdx = trimmedKey.indexOf(':');
      const pattern = trimmedKey.slice(colonIdx + 1).trim();
      if (pattern === '') {
        throw headerConfigError(
          `header_override regex rule "${trimmedKey}" has empty pattern`,
        );
      }
      let re: RegExp;
      try {
        re = new RegExp(pattern);
      } catch (err) {
        throw headerConfigError(
          `invalid header_override regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      passthroughMatchers.push((name) => re.test(name));
    } else {
      explicitEntries.push([trimmedKey, stringifyScalar(rawVal)]);
    }
  }

  if (!info.isChannelTest && req?.headers && passthroughMatchers.length > 0) {
    for (const [clientKey, clientVal] of Object.entries(req.headers)) {
      const lowerClientKey = clientKey.trim().toLowerCase();
      if (
        lowerClientKey === '' ||
        PASSTHROUGH_SKIP_HEADERS_LOWER.has(lowerClientKey)
      ) {
        continue;
      }
      if (!passthroughMatchers.some((fn) => fn(clientKey))) {
        continue;
      }
      const valStr = Array.isArray(clientVal)
        ? clientVal.join(',').trim()
        : typeof clientVal === 'string'
          ? clientVal.trim()
          : '';
      if (valStr !== '') {
        resolvedHeaders.set(lowerClientKey, {
          key: lowerClientKey,
          value: valStr,
        });
      }
    }
  }

  // Pass 2: Explicit header overrides (winning over Pass 1 passthrough)
  for (const [key, rawTemplate] of explicitEntries) {
    const trimmedVal = rawTemplate.trim();
    const lowerKey = key.toLowerCase();

    if (trimmedVal.includes('{client_header:')) {
      if (
        !trimmedVal.startsWith('{client_header:') ||
        !trimmedVal.endsWith('}')
      ) {
        throw headerConfigError(
          `"{client_header:<name>}" must be the entire value for header "${key}"`,
        );
      }
      const innerName = trimmedVal.slice('{client_header:'.length, -1).trim();
      if (
        innerName === '' ||
        innerName.includes('{') ||
        innerName.includes('}')
      ) {
        throw headerConfigError(
          `invalid "{client_header:...}" reference on header "${key}"`,
        );
      }
      if (info.isChannelTest || !req?.headers) {
        resolvedHeaders.delete(lowerKey);
        continue;
      }
      const rawClient = req.headers[innerName.toLowerCase()];
      const clientStr = Array.isArray(rawClient)
        ? rawClient.join(',').trim()
        : typeof rawClient === 'string'
          ? rawClient.trim()
          : '';
      // Security invariant: NEVER interpolate {api_key} inside {client_header:<name>}!
      if (clientStr === '') {
        resolvedHeaders.delete(lowerKey);
      } else {
        resolvedHeaders.set(lowerKey, {key, value: clientStr});
      }
      continue;
    }

    const interpolated = rawTemplate.replaceAll('{api_key}', apiKey).trim();
    if (interpolated === '') {
      resolvedHeaders.delete(lowerKey);
    } else {
      resolvedHeaders.set(lowerKey, {key, value: interpolated});
    }
  }

  const overriddenPluginHeaders: string[] = [];
  for (const [lowerKey, {key, value}] of resolvedHeaders.entries()) {
    headers.set(key, value);
    if (touchedByPlugin.has(lowerKey)) {
      overriddenPluginHeaders.push(lowerKey);
    }
  }

  return {overriddenPluginHeaders};
}
