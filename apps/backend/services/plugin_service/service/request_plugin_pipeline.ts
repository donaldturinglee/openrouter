import {NewApiError} from '@openrouter/relaykit';

import type {OptionCenter} from '../../system_service/service/option_service.js';
import {getCachedAhoCorasickMatcher} from './aho_corasick_and_utils.js';
import type {JsPluginSandboxPool} from './js_plugin_sandbox.js';
import {
  applyTransactionalRequestPatch,
  type RequestPatchEffect,
  type RequestPatchStageGuardMode,
  type Rfc6902Operation,
} from './request_patch.js';

/** Async `report` worker pool bounds (`ROADMAP.md:382`). */
export const REPORT_POOL_WORKERS = 8;
export const REPORT_POOL_MAX_QUEUE = 256;
export const REPORT_POOL_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const REPORT_MAX_RESPONSE_CAPTURE_BYTES = 1024 * 1024; // 1 MiB

/** Tiered `other.request_plugins` log bounds (`ROADMAP.md:382`). */
export const MAX_REQUEST_PLUGIN_LOG_ENTRIES = 32;
export const MAX_REQUEST_PLUGIN_LOG_BYTES = 8 * 1024; // 8 KB

export type RequestPluginStage =
  | 'ingress'
  | 'late_ingress'
  | 'request'
  | 'outbound'
  | 'egress'
  | 'reply'
  | 'report';

export interface RequestPluginInstanceConfig {
  readonly id: string;
  readonly pluginKey: string;
  readonly name?: string;
  readonly enabled: boolean;
  readonly optional?: boolean;
  readonly scope?: 'global' | 'group' | 'channel';
  readonly groups?: string[];
  readonly channelIds?: number[];
  readonly config?: Record<string, unknown>;
}

export interface RequestPluginLogTrace {
  readonly instanceId: string;
  readonly pluginKey: string;
  readonly stage: RequestPluginStage;
  readonly status: 'ok' | 'modified' | 'rejected' | 'failed_optional';
  readonly durationMs: number;
  readonly detail?: string;
}

export interface BuiltinRequestPluginDefinition {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly stages: readonly RequestPluginStage[];
  readonly configSchema: Record<
    string,
    {
      type: 'string' | 'number' | 'boolean' | 'array' | 'object';
      format?: string;
      default?: unknown;
      description: string;
    }
  >;
}

/**
 * Exact **6 built-in request-processing plugins** (`ROADMAP.md:383`):
 * 1. `request-filter` (Aho-Corasick keyword / regex sensitive words)
 * 2. `content-moderation` (external moderation API on text/documents/images & held-back stream chunks)
 * 3. `request-redact` (PII redaction of API keys, emails, ID cards, Luhn bank cards, phone numbers)
 * 4. `auto-reasoning`
 * 5. `image-compress`
 * 6. `param-override`
 */
export const BUILTIN_REQUEST_PLUGINS: readonly BuiltinRequestPluginDefinition[] =
  [
    {
      key: 'request-filter',
      name: 'Sensitive Keyword & Regex Filter',
      version: '1.0.0',
      description:
        'Aho-Corasick multi-pattern keyword and regex filter blocking or masking prompt and SSE reply streams',
      stages: ['ingress', 'reply'],
      configSchema: {
        keywords: {
          type: 'array',
          default: [],
          description: 'List of sensitive keywords matched via Aho-Corasick',
        },
        regexes: {
          type: 'array',
          default: [],
          description: 'Optional regular expressions',
        },
        action: {
          type: 'string',
          default: 'block',
          description:
            '"block" (reject 400 / stop stream) or "mask" (replace with mask)',
        },
        mask: {
          type: 'string',
          default: '***',
          description: 'Mask replacement string when action is "mask"',
        },
        applyToReply: {
          type: 'boolean',
          default: true,
          description: 'Also inspect non-streaming and SSE streaming replies',
        },
      },
    },
    {
      key: 'content-moderation',
      name: 'External Content Moderation',
      version: '1.0.0',
      description:
        'Calls an external HTTP moderation endpoint covering text, documents, images, and held-back stream chunks',
      stages: ['ingress', 'reply'],
      configSchema: {
        endpointUrl: {
          type: 'string',
          format: 'url',
          default: '',
          description:
            'External moderation endpoint URL (auto-allowlisted for utils.fetch)',
        },
        apiKey: {
          type: 'string',
          format: 'secret',
          default: '',
          description: 'Bearer API key for moderation service',
        },
        action: {
          type: 'string',
          default: 'block',
          description: '"block" or "mask"',
        },
      },
    },
    {
      key: 'request-redact',
      name: 'PII & Secret Redaction',
      version: '1.0.0',
      description:
        'Redacts API keys, email addresses, resident ID cards, Luhn bank cards, and phone numbers in requests and replies',
      stages: ['ingress', 'outbound', 'reply'],
      configSchema: {
        redactApiKeys: {
          type: 'boolean',
          default: true,
          description: 'Redact sk-... / nap_... / Bearer secrets',
        },
        redactEmails: {
          type: 'boolean',
          default: true,
          description: 'Redact email addresses',
        },
        redactIdCards: {
          type: 'boolean',
          default: true,
          description: 'Redact 18-digit resident ID numbers',
        },
        redactBankCards: {
          type: 'boolean',
          default: true,
          description: 'Redact 13-19 digit Luhn-valid bank card numbers',
        },
        redactPhones: {
          type: 'boolean',
          default: true,
          description: 'Redact mobile phone numbers',
        },
        applyToReply: {
          type: 'boolean',
          default: true,
          description:
            'Also redact PII in non-streaming and SSE streaming replies',
        },
      },
    },
    {
      key: 'auto-reasoning',
      name: 'Automatic Reasoning Effort',
      version: '1.0.0',
      description:
        'Automatically sets reasoning effort based on model patterns and prompt complexity',
      stages: ['request'],
      configSchema: {
        defaultEffort: {
          type: 'string',
          default: 'medium',
          description: 'Default reasoning effort (low, medium, high)',
        },
        highEffortKeywords: {
          type: 'array',
          default: ['prove', 'step by step', 'architect'],
          description: 'Prompt keywords escalating effort to high',
        },
        overrideExisting: {
          type: 'boolean',
          default: false,
          description: 'Override client-specified reasoning effort',
        },
      },
    },
    {
      key: 'image-compress',
      name: 'Inline Image Re-encode & Downscale',
      version: '1.0.0',
      description:
        'Emits media.reencode patch descriptors for oversized inline data-URI images',
      stages: ['outbound'],
      configSchema: {
        format: {
          type: 'string',
          default: 'webp',
          description: 'Target image format (webp, jpeg, png)',
        },
        maxWidth: {
          type: 'number',
          default: 1536,
          description: 'Maximum pixel width',
        },
        quality: {
          type: 'number',
          default: 85,
          description: 'Target compression quality (1-100)',
        },
        minDataUriBytes: {
          type: 'number',
          default: 1024,
          description: 'Minimum data URI length to trigger re-encode',
        },
      },
    },
    {
      key: 'param-override',
      name: 'Declarative Parameter & Header Override',
      version: '1.0.0',
      description:
        'Applies transactional RFC 6902 JSON patches and non-protected HTTP header overrides',
      stages: ['outbound'],
      configSchema: {
        operations: {
          type: 'array',
          default: [],
          description: 'RFC 6902 json.patch operations',
        },
        headers: {
          type: 'array',
          default: [],
          description: 'header.patch operations ({op, name, value})',
        },
      },
    },
  ];

// ============================================================================
// PII Redaction Engine (`request-redact`, `ROADMAP.md:383`)
// ============================================================================

function passesLuhnCheck(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum > 0 && sum % 10 === 0;
}

export function redactPiiInText(
  text: string,
  cfg?: Record<string, unknown>,
  isCompleteBuffer = true,
): {text: string; changed: boolean} {
  if (!text) return {text, changed: false};
  let cur = text;

  if (cfg?.redactApiKeys !== false) {
    const apiKeyRe = isCompleteBuffer
      ? /\b(?:sk-[A-Za-z0-9_-]{12,}|nap_[0-9A-Za-z]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g
      : /\b(?:sk-[A-Za-z0-9_-]{12,}|nap_[0-9A-Za-z]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})(?=[^A-Za-z0-9_-])/g;
    cur = cur.replace(apiKeyRe, '[REDACTED_API_KEY]');
  }
  if (cfg?.redactEmails !== false) {
    const emailRe = isCompleteBuffer
      ? /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
      : /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?=[^A-Za-z0-9._%+-])/g;
    cur = cur.replace(emailRe, '[REDACTED_EMAIL]');
  }
  if (cfg?.redactIdCards !== false) {
    // 18-digit Chinese resident ID card (`11010119900307123X`)
    const idCardRe = isCompleteBuffer
      ? /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]\b/g
      : /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?=[^0-9A-Za-z])/g;
    cur = cur.replace(idCardRe, '[REDACTED_ID_CARD]');
  }
  if (cfg?.redactBankCards !== false) {
    const cardRe = isCompleteBuffer
      ? /\b(?:\d[ -]*?){13,19}\b/g
      : /\b(?:\d[ -]*?){13,19}(?=[^0-9 -])/g;
    cur = cur.replace(cardRe, (rawMatch) => {
      const digits = rawMatch.replace(/[ -]/g, '');
      return passesLuhnCheck(digits) ? '[REDACTED_BANK_CARD]' : rawMatch;
    });
  }
  if (cfg?.redactPhones !== false) {
    const phoneRe = isCompleteBuffer
      ? /(?:(?:\+?86[- ]?)?1[3-9]\d{9})\b/g
      : /(?:(?:\+?86[- ]?)?1[3-9]\d{9})(?=[^0-9])/g;
    cur = cur.replace(phoneRe, '[REDACTED_PHONE]');
  }

  return {text: cur, changed: cur !== text};
}

/** Maximum UTF-16 lookbehind window needed across PII patterns (e.g. 64 code units for API keys/emails/cards). */
export const PII_REDACT_HOLDBACK_UTF16_LEN = 64;

function escapeJsonPointerToken(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Walks string leaves in a JSON request body (excluding guarded fields like `model`) and collects `replace` operations. */
function collectTextReplacementOps(
  node: unknown,
  pointerPrefix: string,
  guardedTopKeys: ReadonlySet<string>,
  transform: (s: string) => {text: string; changed: boolean},
  outOps: Rfc6902Operation[],
): void {
  if (typeof node === 'string') {
    const res = transform(node);
    if (res.changed) {
      outOps.push({op: 'replace', path: pointerPrefix, value: res.text});
    }
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectTextReplacementOps(
        node[i],
        `${pointerPrefix}/${i}`,
        guardedTopKeys,
        transform,
        outOps,
      );
    }
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (pointerPrefix === '' && guardedTopKeys.has(k)) {
        continue;
      }
      collectTextReplacementOps(
        v,
        `${pointerPrefix}/${escapeJsonPointerToken(k)}`,
        guardedTopKeys,
        transform,
        outOps,
      );
    }
  }
}

function extractAllBodyText(
  node: unknown,
  pointerPrefix = '',
  skipTopKeys = new Set(['model']),
): string {
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node
      .map((item, idx) =>
        extractAllBodyText(item, `${pointerPrefix}/${idx}`, skipTopKeys),
      )
      .filter(Boolean)
      .join('\n');
  }
  if (node && typeof node === 'object') {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (pointerPrefix === '' && skipTopKeys.has(k)) continue;
      const sub = extractAllBodyText(v, `${pointerPrefix}/${k}`, skipTopKeys);
      if (sub) parts.push(sub);
    }
    return parts.join('\n');
  }
  return '';
}

// ============================================================================
// UTF-16 Sliding Hold-Back Window for Streaming SSE `reply` (`ROADMAP.md:382-383`)
// ============================================================================

export type StreamingReplyTransformOutcome =
  | {readonly action: 'emit'; readonly text: string}
  | {readonly action: 'stop'; readonly reason: string};

/**
 * Stateful UTF-16 sliding hold-back window for SSE streaming responses (`ROADMAP.md:382-383`).
 * Holds back up to `holdBackCodeUnits` UTF-16 code units (preserving surrogate pairs cleanly!)
 * so multi-chunk sensitive words (`request-filter`), external moderation chunks (`content-moderation`),
 * or split PII tokens (`request-redact`) cannot slip across SSE chunk boundaries uninspected!
 */
export class Utf16StreamingReplyHoldBackFilter {
  private buffer = '';
  private readonly holdBackLen: number;

  constructor(
    holdBackCodeUnits: number,
    private readonly inspectFn: (
      windowText: string,
      isFinalFlush: boolean,
    ) => Promise<{
      blockedReason?: string;
      transformedText: string;
    }>,
  ) {
    this.holdBackLen = Math.max(0, holdBackCodeUnits);
  }

  /** Pushes a new incremental text delta and returns the safe prefix ready to emit (or `stop`!). */
  async pushDelta(delta: string): Promise<StreamingReplyTransformOutcome> {
    if (!delta) {
      return {action: 'emit', text: ''};
    }
    this.buffer += delta;

    const inspected = await this.inspectFn(this.buffer, false);
    if (inspected.blockedReason) {
      this.buffer = '';
      return {action: 'stop', reason: inspected.blockedReason};
    }
    this.buffer = inspected.transformedText;

    if (this.buffer.length <= this.holdBackLen) {
      return {action: 'emit', text: ''};
    }

    let splitIdx = this.buffer.length - this.holdBackLen;
    // Never split between a UTF-16 high surrogate (0xD800..0xDBFF) and low surrogate (0xDC00..0xDFFF)!
    const prevCode = this.buffer.charCodeAt(splitIdx - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      splitIdx -= 1;
    }
    if (splitIdx <= 0) {
      return {action: 'emit', text: ''};
    }

    const safePrefix = this.buffer.slice(0, splitIdx);
    this.buffer = this.buffer.slice(splitIdx);
    return {action: 'emit', text: safePrefix};
  }

  /** Flushes the remaining held-back UTF-16 tail at end of stream. */
  async flushFinal(): Promise<StreamingReplyTransformOutcome> {
    if (this.buffer.length === 0) {
      return {action: 'emit', text: ''};
    }
    const remaining = this.buffer;
    this.buffer = '';
    const inspected = await this.inspectFn(remaining, true);
    if (inspected.blockedReason) {
      return {action: 'stop', reason: inspected.blockedReason};
    }
    return {action: 'emit', text: inspected.transformedText};
  }
}

// ============================================================================
// Bounded Async `report` Worker Pool (`8` workers, `256` req / `64 MiB`, `ROADMAP.md:382`)
// ============================================================================

export interface AsyncReportJob {
  readonly requestId: string;
  readonly model: string;
  readonly userGroup: string;
  readonly channelId: number;
  readonly statusCode: number;
  readonly requestBodyJson: string;
  readonly responseBodyCapture: string;
  readonly usage?: Record<string, unknown>;
}

export class AsyncReportWorkerPool {
  private readonly queue: Array<{
    job: AsyncReportJob;
    byteSize: number;
    handler: (job: AsyncReportJob) => Promise<void>;
  }> = [];
  private queuedBytes = 0;
  private activeWorkers = 0;
  private droppedJobs = 0;

  constructor(
    private readonly maxWorkers = REPORT_POOL_WORKERS,
    private readonly maxQueue = REPORT_POOL_MAX_QUEUE,
    private readonly maxBytes = REPORT_POOL_MAX_BYTES,
  ) {}

  get stats() {
    return {
      queued: this.queue.length,
      queuedBytes: this.queuedBytes,
      activeWorkers: this.activeWorkers,
      droppedJobs: this.droppedJobs,
    };
  }

  enqueue(
    job: AsyncReportJob,
    handler: (job: AsyncReportJob) => Promise<void>,
  ): boolean {
    const clippedResp =
      Buffer.byteLength(job.responseBodyCapture, 'utf8') >
      REPORT_MAX_RESPONSE_CAPTURE_BYTES
        ? Buffer.from(job.responseBodyCapture, 'utf8')
            .subarray(0, REPORT_MAX_RESPONSE_CAPTURE_BYTES)
            .toString('utf8')
        : job.responseBodyCapture;
    const normalizedJob: AsyncReportJob = {
      ...job,
      responseBodyCapture: clippedResp,
    };
    const byteSize =
      Buffer.byteLength(normalizedJob.requestBodyJson, 'utf8') +
      Buffer.byteLength(normalizedJob.responseBodyCapture, 'utf8') +
      256;

    if (
      this.queue.length >= this.maxQueue ||
      this.queuedBytes + byteSize > this.maxBytes
    ) {
      this.droppedJobs += 1;
      return false;
    }

    this.queue.push({job: normalizedJob, byteSize, handler});
    this.queuedBytes += byteSize;
    this.pump();
    return true;
  }

  private pump(): void {
    while (this.activeWorkers < this.maxWorkers && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - next.byteSize);
      this.activeWorkers += 1;
      void next
        .handler(next.job)
        .catch(() => undefined)
        .finally(() => {
          this.activeWorkers = Math.max(0, this.activeWorkers - 1);
          this.pump();
        });
    }
  }
}

// ============================================================================
// 6-Stage Request-Processing Pipeline Service (`ROADMAP.md:380-383`)
// ============================================================================

export class RequestPluginPipelineService {
  readonly reportPool = new AsyncReportWorkerPool();

  constructor(
    private readonly deps: {
      optionCenter: OptionCenter;
      sandboxPool: JsPluginSandboxPool;
      resolveCustomPluginSource?: (key: string) => {
        source: string;
        allowedHosts?: readonly string[];
        urlConfigFields?: readonly string[];
        metaScope?: 'global' | 'group' | 'channel';
      } | null;
      fetchFn?: typeof fetch;
    },
  ) {}

  getConfiguredInstances(): RequestPluginInstanceConfig[] {
    const raw = this.deps.optionCenter
      .get('request_plugin_setting.instances')
      .trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item, idx) => ({
          id: String(item.id ?? `inst_${idx + 1}`),
          pluginKey: String(item.pluginKey ?? item.plugin_key ?? ''),
          ...(typeof item.name === 'string' ? {name: item.name} : {}),
          enabled: item.enabled !== false,
          optional: Boolean(item.optional),
          scope: (item.scope === 'group' || item.scope === 'channel'
            ? item.scope
            : 'global') as 'global' | 'group' | 'channel',
          ...(Array.isArray(item.groups)
            ? {groups: item.groups.map((g) => String(g))}
            : {}),
          ...(Array.isArray(item.channelIds)
            ? {channelIds: item.channelIds.map((c) => Number(c))}
            : {}),
          config:
            item.config &&
            typeof item.config === 'object' &&
            !Array.isArray(item.config)
              ? (item.config as Record<string, unknown>)
              : {},
        }))
        .filter((inst) => inst.pluginKey !== '');
    } catch {
      return [];
    }
  }

  private matchesScope(
    inst: RequestPluginInstanceConfig,
    ctx: {userGroup?: string; channelId?: number},
    metaScope?: 'global' | 'group' | 'channel',
  ): boolean {
    if (!inst.enabled) return false;
    const effectiveScope = inst.scope ?? metaScope ?? 'global';
    if (effectiveScope === 'group') {
      if (!ctx.userGroup) return false;
      return (inst.groups ?? []).includes(ctx.userGroup);
    }
    if (effectiveScope === 'channel') {
      if (!ctx.channelId) return false;
      return (inst.channelIds ?? []).includes(ctx.channelId);
    }
    return true;
  }

  /** Caps `other.request_plugins` trace list to `<= 32` entries and `<= 8 KB` (`ROADMAP.md:382`). */
  formatTieredLogs(traces: readonly RequestPluginLogTrace[]): {
    requestPlugins: RequestPluginLogTrace[];
    adminInfo: {totalTraces: number; truncated: boolean};
  } {
    const out: RequestPluginLogTrace[] = [];
    let bytes = 2;
    let truncated = false;
    for (const tr of traces) {
      if (out.length >= MAX_REQUEST_PLUGIN_LOG_ENTRIES) {
        truncated = true;
        break;
      }
      const entryBytes = Buffer.byteLength(JSON.stringify(tr), 'utf8') + 1;
      if (bytes + entryBytes > MAX_REQUEST_PLUGIN_LOG_BYTES) {
        truncated = true;
        break;
      }
      out.push(tr);
      bytes += entryBytes;
    }
    return {
      requestPlugins: out,
      adminInfo: {totalTraces: traces.length, truncated},
    };
  }

  /**
   * Executes a request stage (`ingress`, `late_ingress`, `outbound`, `egress`) across matching instances.
   */
  async runBodyStage(params: {
    stage: 'ingress' | 'late_ingress' | 'outbound' | 'egress';
    stageGuard: RequestPatchStageGuardMode;
    rawBodyJson: string;
    headers?: Record<string, string>;
    userGroup?: string;
    channelId?: number;
    instancesOverride?: readonly RequestPluginInstanceConfig[];
    tracesSink?: RequestPluginLogTrace[];
  }): Promise<{
    rawBodyJson: string;
    headers: Record<string, string>;
    traces: RequestPluginLogTrace[];
  }> {
    const instances = params.instancesOverride ?? this.getConfiguredInstances();
    const traces = params.tracesSink ?? [];
    let currentHeaders: Record<string, string> = {...(params.headers ?? {})};
    if (instances.length === 0) {
      return {rawBodyJson: params.rawBodyJson, headers: currentHeaders, traces};
    }

    let bodyObj: unknown;
    try {
      bodyObj = params.rawBodyJson ? JSON.parse(params.rawBodyJson) : {};
    } catch {
      return {rawBodyJson: params.rawBodyJson, headers: currentHeaders, traces};
    }

    const guardedForStringWalk =
      params.stageGuard === 'outbound' ||
      params.stageGuard === 'priced_late_ingress'
        ? new Set([
            'model',
            'stream',
            'stream_options',
            'n',
            'size',
            'quality',
            'resolution',
            'seconds',
            'duration',
            'service_tier',
          ])
        : new Set(['model', 'stream', 'action', 'customId']);

    for (const inst of instances) {
      const customPlugin = this.deps.resolveCustomPluginSource?.(
        inst.pluginKey,
      );
      if (
        !this.matchesScope(
          inst,
          {
            ...(params.userGroup ? {userGroup: params.userGroup} : {}),
            ...(params.channelId ? {channelId: params.channelId} : {}),
          },
          customPlugin?.metaScope,
        )
      ) {
        continue;
      }

      // Early `ingress` runs global-scoped instances; `late_ingress` runs group/channel-scoped instances after channel selection!
      if (
        params.stage === 'ingress' &&
        (inst.scope === 'group' || inst.scope === 'channel')
      ) {
        continue;
      }
      if (
        params.stage === 'late_ingress' &&
        inst.scope !== 'group' &&
        inst.scope !== 'channel'
      ) {
        continue;
      }

      const started = Date.now();
      try {
        const effects = await this.evaluateInstanceEffectsForStage({
          inst,
          stage: params.stage === 'late_ingress' ? 'ingress' : params.stage,
          bodyObj,
          headers: currentHeaders,
          guardedForStringWalk,
          customPlugin: customPlugin ?? null,
        });

        if (effects.rejectedReason) {
          traces.push({
            instanceId: inst.id,
            pluginKey: inst.pluginKey,
            stage: params.stage,
            status: 'rejected',
            durationMs: Date.now() - started,
            detail: effects.rejectedReason,
          });
          throw new NewApiError(effects.rejectedReason, {
            statusCode: 400,
            errorCode: 'request_rejected',
            errorType: 'invalid_request_error',
            skipRetry: true,
          });
        }

        if (effects.patchEffects.length > 0) {
          const patched = applyTransactionalRequestPatch({
            initialState: {body: bodyObj, headers: currentHeaders},
            effects: effects.patchEffects,
            stageGuard: params.stageGuard,
          });
          bodyObj = patched.body;
          currentHeaders = patched.headers;
          traces.push({
            instanceId: inst.id,
            pluginKey: inst.pluginKey,
            stage: params.stage,
            status: 'modified',
            durationMs: Date.now() - started,
          });
        } else {
          traces.push({
            instanceId: inst.id,
            pluginKey: inst.pluginKey,
            stage: params.stage,
            status: 'ok',
            durationMs: Date.now() - started,
          });
        }
      } catch (err) {
        if (
          err instanceof NewApiError &&
          err.errorCode === 'request_rejected'
        ) {
          throw err;
        }
        if (inst.optional) {
          traces.push({
            instanceId: inst.id,
            pluginKey: inst.pluginKey,
            stage: params.stage,
            status: 'failed_optional',
            durationMs: Date.now() - started,
            detail: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        throw new NewApiError(
          err instanceof Error
            ? err.message
            : 'Request plugin execution failed',
          {
            statusCode: 500,
            errorCode: 'request_plugin_failed',
            errorType: 'new_api_error',
            skipRetry: true,
          },
        );
      }
    }

    return {
      rawBodyJson: JSON.stringify(bodyObj),
      headers: currentHeaders,
      traces,
    };
  }

  /** Executes `request` stage (`auto-reasoning` / custom JS `request` hook). */
  async runReasoningStage(params: {
    bodyObj: unknown;
    currentEffort: string;
    userGroup?: string;
    channelId?: number;
    instancesOverride?: readonly RequestPluginInstanceConfig[];
  }): Promise<{effort: string; override?: boolean} | null> {
    const instances = params.instancesOverride ?? this.getConfiguredInstances();
    let decision: {effort: string; override?: boolean} | null = null;

    for (const inst of instances) {
      if (
        !this.matchesScope(inst, {
          ...(params.userGroup ? {userGroup: params.userGroup} : {}),
          ...(params.channelId ? {channelId: params.channelId} : {}),
        })
      ) {
        continue;
      }
      if (inst.pluginKey === 'auto-reasoning') {
        const cfg = inst.config ?? {};
        const highKws = Array.isArray(cfg.highEffortKeywords)
          ? cfg.highEffortKeywords.map((x) => String(x))
          : ['prove', 'step by step', 'architect'];
        const text = extractAllBodyText(params.bodyObj);
        const matcher = getCachedAhoCorasickMatcher(highKws, true);
        const effort = matcher.containsAny(text)
          ? 'high'
          : String(cfg.defaultEffort ?? 'medium');
        const override = Boolean(cfg.overrideExisting);
        if (!params.currentEffort || override) {
          decision = {effort, override};
        }
      }
    }
    return decision;
  }

  /**
   * Inspects & transforms non-streaming response text during the `reply` stage (`ROADMAP.md:382-383`).
   */
  async inspectReplyText(params: {
    text: string;
    userGroup?: string;
    channelId?: number;
    instancesOverride?: readonly RequestPluginInstanceConfig[];
    isFinalFlush?: boolean;
  }): Promise<{text: string; blockedReason?: string}> {
    const instances = params.instancesOverride ?? this.getConfiguredInstances();
    let cur = params.text;

    for (const inst of instances) {
      const customPlugin = this.deps.resolveCustomPluginSource?.(
        inst.pluginKey,
      );
      if (
        !this.matchesScope(
          inst,
          {
            ...(params.userGroup ? {userGroup: params.userGroup} : {}),
            ...(params.channelId ? {channelId: params.channelId} : {}),
          },
          customPlugin?.metaScope,
        )
      ) {
        continue;
      }
      const cfg = inst.config ?? {};

      try {
        if (inst.pluginKey === 'request-filter' && cfg.applyToReply !== false) {
          const kws = Array.isArray(cfg.keywords)
            ? cfg.keywords.map((x) => String(x))
            : [];
          const regexes = Array.isArray(cfg.regexes)
            ? cfg.regexes.map((x) => String(x))
            : [];
          const action = String(cfg.action ?? 'block');
          const mask = String(cfg.mask ?? '***');

          if (kws.length > 0) {
            const matcher = getCachedAhoCorasickMatcher(kws, true);
            if (action === 'mask') {
              cur = matcher.replaceAll(cur, mask).text;
            } else if (matcher.containsAny(cur)) {
              return {
                text: cur,
                blockedReason:
                  'Response blocked by request-filter sensitive keyword policy',
              };
            }
          }
          for (const pat of regexes) {
            const re = new RegExp(pat, 'gi');
            if (action === 'mask') {
              cur = cur.replace(re, mask);
            } else if (re.test(cur)) {
              return {
                text: cur,
                blockedReason:
                  'Response blocked by request-filter regex policy',
              };
            }
          }
        } else if (
          inst.pluginKey === 'request-redact' &&
          cfg.applyToReply !== false
        ) {
          cur = redactPiiInText(cur, cfg, params.isFinalFlush !== false).text;
        } else if (inst.pluginKey === 'content-moderation') {
          const modOut = await this.callExternalModeration(cfg, cur);
          if (modOut.flagged) {
            if (String(cfg.action ?? 'block') === 'mask') {
              cur = '[MODERATED]';
            } else {
              return {
                text: cur,
                blockedReason: modOut.reason || 'Flagged by content-moderation',
              };
            }
          }
        } else if (customPlugin) {
          const urlVals = (customPlugin.urlConfigFields ?? [])
            .map((f) => String(cfg[f] ?? ''))
            .filter(Boolean);
          const hookOut = await this.deps.sandboxPool.executeHook<{
            reject?: string;
            text?: string;
          }>({
            pluginKey: inst.pluginKey,
            source: customPlugin.source,
            hook: 'reply',
            category: 'request_processing',
            input: {text: cur},
            context: {config: cfg},
            ...(customPlugin.allowedHosts
              ? {declaredAllowedHosts: customPlugin.allowedHosts}
              : {}),
            configUrlValues: urlVals,
          });
          if (!hookOut.missingHook && hookOut.result) {
            if (hookOut.result.reject) {
              return {text: cur, blockedReason: hookOut.result.reject};
            }
            if (typeof hookOut.result.text === 'string') {
              cur = hookOut.result.text;
            }
          }
        }
      } catch (err) {
        if (inst.optional) continue;
        throw new NewApiError(
          err instanceof Error ? err.message : 'Reply plugin failed',
          {
            statusCode: 500,
            errorCode: 'request_plugin_failed',
            errorType: 'new_api_error',
          },
        );
      }
    }

    return {text: cur};
  }

  /**
   * Creates a stateful `Utf16StreamingReplyHoldBackFilter` sized automatically to cover all active
   * Aho-Corasick keywords and PII redaction patterns (`ROADMAP.md:382-383`)!
   */
  createStreamingReplyFilter(params?: {
    userGroup?: string;
    channelId?: number;
    instancesOverride?: readonly RequestPluginInstanceConfig[];
  }): Utf16StreamingReplyHoldBackFilter | null {
    const instances =
      params?.instancesOverride ?? this.getConfiguredInstances();
    let maxHoldBack = 0;
    let hasActiveReplyPlugin = false;

    for (const inst of instances) {
      if (
        !this.matchesScope(inst, {
          ...(params?.userGroup ? {userGroup: params.userGroup} : {}),
          ...(params?.channelId ? {channelId: params.channelId} : {}),
        })
      ) {
        continue;
      }
      const cfg = inst.config ?? {};
      if (inst.pluginKey === 'request-filter' && cfg.applyToReply !== false) {
        hasActiveReplyPlugin = true;
        const kws = Array.isArray(cfg.keywords)
          ? cfg.keywords.map((x) => String(x))
          : [];
        const matcher = getCachedAhoCorasickMatcher(kws, true);
        maxHoldBack = Math.max(
          maxHoldBack,
          Math.max(0, matcher.maxKeywordLength - 1),
        );
        if (Array.isArray(cfg.regexes) && cfg.regexes.length > 0) {
          maxHoldBack = Math.max(maxHoldBack, 32);
        }
      } else if (
        inst.pluginKey === 'request-redact' &&
        cfg.applyToReply !== false
      ) {
        hasActiveReplyPlugin = true;
        maxHoldBack = Math.max(maxHoldBack, PII_REDACT_HOLDBACK_UTF16_LEN);
      } else if (inst.pluginKey === 'content-moderation') {
        hasActiveReplyPlugin = true;
        maxHoldBack = Math.max(maxHoldBack, 48);
      } else if (this.deps.resolveCustomPluginSource?.(inst.pluginKey)) {
        hasActiveReplyPlugin = true;
        maxHoldBack = Math.max(maxHoldBack, 32);
      }
    }

    if (!hasActiveReplyPlugin) {
      return null;
    }

    return new Utf16StreamingReplyHoldBackFilter(
      maxHoldBack,
      async (windowText, isFinalFlush) => {
        const res = await this.inspectReplyText({
          text: windowText,
          isFinalFlush,
          ...(params?.userGroup ? {userGroup: params.userGroup} : {}),
          ...(params?.channelId ? {channelId: params.channelId} : {}),
          ...(params?.instancesOverride
            ? {instancesOverride: params.instancesOverride}
            : {}),
        });
        return {
          transformedText: res.text,
          ...(res.blockedReason ? {blockedReason: res.blockedReason} : {}),
        };
      },
    );
  }

  /** Dispatches async `report` stage onto the bounded 8-worker / 256-req / 64-MiB pool (`ROADMAP.md:382`). */
  enqueueReportStage(
    job: AsyncReportJob,
    instancesOverride?: readonly RequestPluginInstanceConfig[],
  ): boolean {
    const instances = instancesOverride ?? this.getConfiguredInstances();
    const matching = instances.filter((inst) =>
      this.matchesScope(inst, {
        userGroup: job.userGroup,
        channelId: job.channelId,
      }),
    );
    if (matching.length === 0) {
      return true;
    }
    return this.reportPool.enqueue(job, async (queuedJob) => {
      for (const inst of matching) {
        const custom = this.deps.resolveCustomPluginSource?.(inst.pluginKey);
        if (!custom) continue;
        const cfg = inst.config ?? {};
        const urlVals = (custom.urlConfigFields ?? [])
          .map((f) => String(cfg[f] ?? ''))
          .filter(Boolean);
        await this.deps.sandboxPool.executeHook({
          pluginKey: inst.pluginKey,
          source: custom.source,
          hook: 'report',
          category: 'request_processing',
          input: queuedJob,
          context: {config: cfg},
          ...(custom.allowedHosts
            ? {declaredAllowedHosts: custom.allowedHosts}
            : {}),
          configUrlValues: urlVals,
        });
      }
    });
  }

  private async callExternalModeration(
    cfg: Record<string, unknown>,
    text: string,
  ): Promise<{flagged: boolean; reason?: string}> {
    const endpoint = String(cfg.endpointUrl ?? '').trim();
    if (!endpoint || !text.trim()) {
      return {flagged: false};
    }
    const fetchFn = this.deps.fetchFn ?? globalThis.fetch;
    const apiKey = String(cfg.apiKey ?? '').trim();
    const resp = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? {authorization: `Bearer ${apiKey}`} : {}),
      },
      body: JSON.stringify({input: text}),
      redirect: 'manual',
    });
    if (!resp.ok) {
      throw new Error(`Moderation endpoint HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      flagged?: boolean;
      reason?: string;
      results?: Array<{flagged?: boolean}>;
    };
    const flagged =
      Boolean(data.flagged) ||
      Boolean(data.results?.some((r) => Boolean(r.flagged)));
    return {
      flagged,
      ...(data.reason ? {reason: data.reason} : {}),
    };
  }

  private async evaluateInstanceEffectsForStage(params: {
    inst: RequestPluginInstanceConfig;
    stage: 'ingress' | 'outbound' | 'egress';
    bodyObj: unknown;
    headers: Record<string, string>;
    guardedForStringWalk: ReadonlySet<string>;
    customPlugin: {
      source: string;
      allowedHosts?: readonly string[];
      urlConfigFields?: readonly string[];
    } | null;
  }): Promise<{
    rejectedReason?: string;
    patchEffects: RequestPatchEffect[];
  }> {
    const {inst, stage, bodyObj, guardedForStringWalk, customPlugin} = params;
    const cfg = inst.config ?? {};

    if (inst.pluginKey === 'request-filter' && stage === 'ingress') {
      const kws = Array.isArray(cfg.keywords)
        ? cfg.keywords.map((x) => String(x))
        : [];
      const regexes = Array.isArray(cfg.regexes)
        ? cfg.regexes.map((x) => String(x))
        : [];
      const action = String(cfg.action ?? 'block');
      const mask = String(cfg.mask ?? '***');

      if (action === 'block') {
        const allText = extractAllBodyText(bodyObj);
        if (
          kws.length > 0 &&
          getCachedAhoCorasickMatcher(kws, true).containsAny(allText)
        ) {
          return {
            rejectedReason:
              'Request blocked by request-filter sensitive keyword policy',
            patchEffects: [],
          };
        }
        for (const pat of regexes) {
          if (new RegExp(pat, 'i').test(allText)) {
            return {
              rejectedReason: 'Request blocked by request-filter regex policy',
              patchEffects: [],
            };
          }
        }
        return {patchEffects: []};
      }

      const ops: Rfc6902Operation[] = [];
      const matcher = getCachedAhoCorasickMatcher(kws, true);
      collectTextReplacementOps(
        bodyObj,
        '',
        guardedForStringWalk,
        (s) => {
          let next = kws.length > 0 ? matcher.replaceAll(s, mask).text : s;
          for (const pat of regexes) {
            next = next.replace(new RegExp(pat, 'gi'), mask);
          }
          return {text: next, changed: next !== s};
        },
        ops,
      );
      return {
        patchEffects:
          ops.length > 0 ? [{type: 'json.patch', operations: ops}] : [],
      };
    }

    if (inst.pluginKey === 'content-moderation' && stage === 'ingress') {
      const allText = extractAllBodyText(bodyObj);
      const modOut = await this.callExternalModeration(cfg, allText);
      if (modOut.flagged) {
        return {
          rejectedReason:
            modOut.reason || 'Request rejected by content-moderation',
          patchEffects: [],
        };
      }
      return {patchEffects: []};
    }

    if (
      inst.pluginKey === 'request-redact' &&
      (stage === 'ingress' || stage === 'outbound')
    ) {
      const ops: Rfc6902Operation[] = [];
      collectTextReplacementOps(
        bodyObj,
        '',
        guardedForStringWalk,
        (s) => redactPiiInText(s, cfg),
        ops,
      );
      return {
        patchEffects:
          ops.length > 0 ? [{type: 'json.patch', operations: ops}] : [],
      };
    }

    if (inst.pluginKey === 'image-compress' && stage === 'outbound') {
      const minBytes = Number(cfg.minDataUriBytes ?? 1024);
      const format =
        cfg.format === 'jpeg' || cfg.format === 'png' ? cfg.format : 'webp';
      const maxWidth = Number(cfg.maxWidth ?? 1536);
      const quality = Number(cfg.quality ?? 85);
      const effects: RequestPatchEffect[] = [];

      const scanImages = (node: unknown, ptr: string) => {
        if (effects.length >= 16) return;
        if (
          typeof node === 'string' &&
          node.startsWith('data:image/') &&
          node.length >= minBytes
        ) {
          effects.push({
            type: 'media.reencode',
            targetPath: ptr,
            format,
            maxWidth,
            quality,
          });
          return;
        }
        if (Array.isArray(node)) {
          node.forEach((el, i) => scanImages(el, `${ptr}/${i}`));
        } else if (node && typeof node === 'object') {
          for (const [k, v] of Object.entries(
            node as Record<string, unknown>,
          )) {
            scanImages(v, `${ptr}/${escapeJsonPointerToken(k)}`);
          }
        }
      };
      scanImages(bodyObj, '');
      return {patchEffects: effects};
    }

    if (inst.pluginKey === 'param-override' && stage === 'outbound') {
      const effects: RequestPatchEffect[] = [];
      if (Array.isArray(cfg.operations) && cfg.operations.length > 0) {
        effects.push({
          type: 'json.patch',
          operations: cfg.operations as Rfc6902Operation[],
        });
      }
      if (Array.isArray(cfg.headers) && cfg.headers.length > 0) {
        effects.push({
          type: 'header.patch',
          headers: cfg.headers as Array<{
            op: 'set' | 'add' | 'remove';
            name: string;
            value?: string;
          }>,
        });
      }
      return {patchEffects: effects};
    }

    if (customPlugin) {
      // Custom JS request-processing plugin: NEVER receives `channelBaseUrl` in `utils.fetch` allowlist (`ROADMAP.md:378`)!
      const urlVals = (customPlugin.urlConfigFields ?? [])
        .map((f) => String(cfg[f] ?? ''))
        .filter(Boolean);
      const hookOut = await this.deps.sandboxPool.executeHook<{
        reject?: string;
        effects?: RequestPatchEffect[];
      }>({
        pluginKey: inst.pluginKey,
        source: customPlugin.source,
        hook: stage,
        category: 'request_processing',
        input: {body: bodyObj, headers: params.headers, stage},
        context: {config: cfg},
        ...(customPlugin.allowedHosts
          ? {declaredAllowedHosts: customPlugin.allowedHosts}
          : {}),
        configUrlValues: urlVals,
      });
      if (!hookOut.missingHook && hookOut.result) {
        if (hookOut.result.reject) {
          return {
            rejectedReason: String(hookOut.result.reject),
            patchEffects: [],
          };
        }
        if (Array.isArray(hookOut.result.effects)) {
          return {patchEffects: hookOut.result.effects};
        }
      }
    }

    return {patchEffects: []};
  }
}
