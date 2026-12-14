import {isRequestPluginProtectedHeader} from '../../relay_service/service/http_transport.js';

/** Mandatory `requestpatch` DoS limits (`ROADMAP.md:381`). */
export const REQUEST_PATCH_LIMITS = {
  MaxEffects: 32,
  MaxOperations: 512,
  MaxHeaders: 64,
  MaxDepth: 128,
  MaxMediaTextBytes: 1024 * 1024, // 1 MiB
  MaxHeaderValueBytes: 8_192,
  DefaultMaxBodyBytes: 8 * 1024 * 1024, // 8 MiB copy-bomb cap
} as const;

/** Exact 5 fields guarded during `ingress` and `unpriced_late_ingress` (`ROADMAP.md:381`). */
export const INGRESS_GUARDED_FIELDS = [
  'model',
  'stream',
  'action',
  'customId',
  'content',
] as const;

/** Exact 11 billing-critical fields guarded during `outbound` and `priced_late_ingress` (`ROADMAP.md:381`). */
export const OUTBOUND_BILLING_GUARDED_TOP_FIELDS = [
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
] as const;

export type RequestPatchStageGuardMode =
  | 'ingress'
  | 'unpriced_late_ingress'
  | 'priced_late_ingress'
  | 'outbound'
  | 'unrestricted';

export interface Rfc6902Operation {
  readonly op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
  readonly path: string;
  readonly from?: string;
  readonly value?: unknown;
}

export type RequestPatchEffect =
  | {
      readonly type: 'json.patch';
      readonly operations: readonly Rfc6902Operation[];
    }
  | {
      readonly type: 'header.patch';
      readonly headers: ReadonlyArray<{
        readonly op: 'set' | 'add' | 'remove';
        readonly name: string;
        readonly value?: string;
      }>;
    }
  | {
      readonly type: 'reasoning.set';
      readonly effort: 'none' | 'minimal' | 'low' | 'medium' | 'high' | string;
      readonly budgetTokens?: number;
      readonly override?: boolean;
    }
  | {
      readonly type: 'media.reencode';
      readonly targetPath: string;
      readonly format: 'jpeg' | 'webp' | 'png';
      readonly maxWidth?: number;
      readonly maxHeight?: number;
      readonly quality?: number;
    }
  | {
      readonly type: 'media.text';
      readonly targetPath: string;
      readonly text: string;
      readonly mimeType?: string;
    };

export class RequestPatchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RequestPatchError';
    this.code = code;
  }
}

export interface RequestPatchState {
  readonly body: unknown;
  readonly headers: Record<string, string>;
  readonly reasoning?: {
    effort: string;
    budgetTokens?: number;
    override?: boolean;
  };
  readonly mediaReencodes: Array<{
    targetPath: string;
    format: 'jpeg' | 'webp' | 'png';
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
  }>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepCloneOrderPreserving(val: unknown, depth = 0): unknown {
  if (depth > REQUEST_PATCH_LIMITS.MaxDepth) {
    throw new RequestPatchError(
      'PATCH_MAX_DEPTH_EXCEEDED',
      `JSON nesting exceeds maxDepth (${REQUEST_PATCH_LIMITS.MaxDepth})`,
    );
  }
  if (val === null || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => deepCloneOrderPreserving(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(val as Record<string, unknown>)) {
    out[key] = deepCloneOrderPreserving(
      (val as Record<string, unknown>)[key],
      depth + 1,
    );
  }
  return out;
}

function measureDepth(val: unknown, depth = 0): number {
  if (depth > REQUEST_PATCH_LIMITS.MaxDepth) {
    throw new RequestPatchError(
      'PATCH_MAX_DEPTH_EXCEEDED',
      `JSON value exceeds maxDepth (${REQUEST_PATCH_LIMITS.MaxDepth})`,
    );
  }
  if (val === null || typeof val !== 'object') {
    return depth;
  }
  let max = depth;
  if (Array.isArray(val)) {
    for (const item of val) {
      max = Math.max(max, measureDepth(item, depth + 1));
    }
    return max;
  }
  for (const v of Object.values(val as Record<string, unknown>)) {
    max = Math.max(max, measureDepth(v, depth + 1));
  }
  return max;
}

function parseJsonPointer(pointer: string): string[] {
  if (pointer === '') {
    return [];
  }
  if (!pointer.startsWith('/')) {
    throw new RequestPatchError(
      'PATCH_INVALID_JSON_POINTER',
      `Invalid RFC 6902 JSON Pointer "${pointer}" (must start with "/")`,
    );
  }
  const tokens = pointer
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (tokens.length > REQUEST_PATCH_LIMITS.MaxDepth) {
    throw new RequestPatchError(
      'PATCH_MAX_DEPTH_EXCEEDED',
      `JSON Pointer "${pointer}" exceeds maxDepth (${REQUEST_PATCH_LIMITS.MaxDepth})`,
    );
  }
  return tokens;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (
        !Object.prototype.hasOwnProperty.call(b, k) ||
        !deepEqualJson(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k],
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

const FORBIDDEN_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function resolveParentContainer(
  root: unknown,
  tokens: readonly string[],
): {parent: Record<string, unknown> | unknown[]; lastKey: string} {
  let cur: unknown = root;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const seg = tokens[i]!;
    if (FORBIDDEN_PROTOTYPE_KEYS.has(seg)) {
      throw new RequestPatchError(
        'PATCH_PROTOTYPE_POLLUTION',
        `Forbidden prototype key "${seg}" in JSON Pointer`,
      );
    }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) {
        throw new RequestPatchError(
          'PATCH_INVALID_ARRAY_INDEX',
          `Invalid array index "${seg}"`,
        );
      }
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) {
        throw new RequestPatchError(
          'PATCH_INDEX_OUT_OF_BOUNDS',
          `Array index ${idx} out of bounds`,
        );
      }
      cur = cur[idx];
    } else if (isPlainObject(cur)) {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) {
        throw new RequestPatchError(
          'PATCH_PATH_NOT_FOUND',
          `Missing intermediate object member "${seg}"`,
        );
      }
      cur = cur[seg];
    } else {
      throw new RequestPatchError(
        'PATCH_NOT_CONTAINER',
        `Cannot traverse scalar at "${seg}"`,
      );
    }
  }
  const lastKey = tokens[tokens.length - 1]!;
  if (FORBIDDEN_PROTOTYPE_KEYS.has(lastKey)) {
    throw new RequestPatchError(
      'PATCH_PROTOTYPE_POLLUTION',
      `Forbidden prototype key "${lastKey}" in JSON Pointer`,
    );
  }
  if (!Array.isArray(cur) && !isPlainObject(cur)) {
    throw new RequestPatchError(
      'PATCH_NOT_CONTAINER',
      'Target parent is not a JSON object or array',
    );
  }
  return {parent: cur, lastKey};
}

function getAtPointer(root: unknown, pointer: string): unknown {
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0) return root;
  const {parent, lastKey} = resolveParentContainer(root, tokens);
  if (Array.isArray(parent)) {
    if (!/^\d+$/.test(lastKey)) {
      throw new RequestPatchError(
        'PATCH_INVALID_ARRAY_INDEX',
        `Invalid array index "${lastKey}"`,
      );
    }
    const idx = Number(lastKey);
    if (idx < 0 || idx >= parent.length) {
      throw new RequestPatchError(
        'PATCH_INDEX_OUT_OF_BOUNDS',
        `Array index ${idx} out of bounds`,
      );
    }
    return parent[idx];
  }
  if (!Object.prototype.hasOwnProperty.call(parent, lastKey)) {
    throw new RequestPatchError(
      'PATCH_PATH_NOT_FOUND',
      `Path "${pointer}" does not exist`,
    );
  }
  return parent[lastKey];
}

function removeAtPointer(root: unknown, pointer: string): unknown {
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0) {
    throw new RequestPatchError(
      'PATCH_CANNOT_REMOVE_ROOT',
      'RFC 6902 remove cannot target root document ""',
    );
  }
  const {parent, lastKey} = resolveParentContainer(root, tokens);
  if (Array.isArray(parent)) {
    if (!/^\d+$/.test(lastKey)) {
      throw new RequestPatchError(
        'PATCH_INVALID_ARRAY_INDEX',
        `Invalid array index "${lastKey}"`,
      );
    }
    const idx = Number(lastKey);
    if (idx < 0 || idx >= parent.length) {
      throw new RequestPatchError(
        'PATCH_INDEX_OUT_OF_BOUNDS',
        `Array index ${idx} out of bounds`,
      );
    }
    const [removed] = parent.splice(idx, 1);
    return removed;
  }
  if (!Object.prototype.hasOwnProperty.call(parent, lastKey)) {
    throw new RequestPatchError(
      'PATCH_PATH_NOT_FOUND',
      `Cannot remove non-existent member "${pointer}"`,
    );
  }
  // Order-preserving delete
  const removed = parent[lastKey];
  delete parent[lastKey];
  return removed;
}

function addOrReplaceAtPointer(
  root: unknown,
  pointer: string,
  value: unknown,
  mode: 'add' | 'replace',
): unknown {
  const clonedValue = deepCloneOrderPreserving(value);
  const tokens = parseJsonPointer(pointer);
  if (tokens.length === 0) {
    measureDepth(clonedValue, 0);
    return clonedValue;
  }
  const {parent, lastKey} = resolveParentContainer(root, tokens);
  measureDepth(clonedValue, tokens.length);

  if (Array.isArray(parent)) {
    if (mode === 'add' && lastKey === '-') {
      parent.push(clonedValue);
      return root;
    }
    if (!/^\d+$/.test(lastKey)) {
      throw new RequestPatchError(
        'PATCH_INVALID_ARRAY_INDEX',
        `Invalid array index "${lastKey}"`,
      );
    }
    const idx = Number(lastKey);
    if (mode === 'add') {
      if (idx < 0 || idx > parent.length) {
        throw new RequestPatchError(
          'PATCH_INDEX_OUT_OF_BOUNDS',
          `Array add index ${idx} out of bounds`,
        );
      }
      parent.splice(idx, 0, clonedValue);
    } else {
      if (idx < 0 || idx >= parent.length) {
        throw new RequestPatchError(
          'PATCH_INDEX_OUT_OF_BOUNDS',
          `Array replace index ${idx} out of bounds`,
        );
      }
      parent[idx] = clonedValue;
    }
    return root;
  }

  if (
    mode === 'replace' &&
    !Object.prototype.hasOwnProperty.call(parent, lastKey)
  ) {
    throw new RequestPatchError(
      'PATCH_PATH_NOT_FOUND',
      `Cannot replace non-existent member "${pointer}"`,
    );
  }
  // Order-preserving assignment: in V8, assigning an existing non-integer property preserves key insertion order!
  parent[lastKey] = clonedValue;
  return root;
}

function enforceStageFieldGuards(
  beforeBody: unknown,
  afterBody: unknown,
  stageGuard: RequestPatchStageGuardMode,
): void {
  if (stageGuard === 'unrestricted') {
    return;
  }
  if (!isPlainObject(beforeBody) || !isPlainObject(afterBody)) {
    return;
  }

  if (stageGuard === 'ingress' || stageGuard === 'unpriced_late_ingress') {
    // `ingress` guards `model`/`stream` plus Midjourney `action`/`customId`/`content` (`ROADMAP.md:381`)
    for (const field of INGRESS_GUARDED_FIELDS) {
      if (!deepEqualJson(beforeBody[field], afterBody[field])) {
        throw new RequestPatchError(
          'PATCH_GUARDED_FIELD_MODIFIED',
          `Stage "${stageGuard}" forbids modifying guarded field "${field}"`,
        );
      }
    }
    return;
  }

  // `outbound` and `priced_late_ingress` guard all 11 billing-critical fields (`ROADMAP.md:381`)
  for (const field of OUTBOUND_BILLING_GUARDED_TOP_FIELDS) {
    if (!deepEqualJson(beforeBody[field], afterBody[field])) {
      throw new RequestPatchError(
        'PATCH_BILLING_FIELD_MODIFIED',
        `Stage "${stageGuard}" forbids modifying billing-critical field "${field}"`,
      );
    }
  }
  const beforeCand = isPlainObject(beforeBody.generationConfig)
    ? beforeBody.generationConfig.candidateCount
    : undefined;
  const afterCand = isPlainObject(afterBody.generationConfig)
    ? afterBody.generationConfig.candidateCount
    : undefined;
  if (!deepEqualJson(beforeCand, afterCand)) {
    throw new RequestPatchError(
      'PATCH_BILLING_FIELD_MODIFIED',
      `Stage "${stageGuard}" forbids modifying billing-critical field "generationConfig.candidateCount"`,
    );
  }
}

/**
 * All-or-nothing transactional `requestpatch` engine (`ROADMAP.md:380-381`):
 * - Supports all 5 effect types (`json.patch`, `header.patch`, `reasoning.set`, `media.reencode`, `media.text`).
 * - Enforces all mandatory DoS bounds (`MaxEffects=32`, `MaxOperations=512`, `MaxHeaders=64`, `maxDepth=128`,
 *   `MaxMediaTextBytes=1MiB`, header values `<= 8192B`, and `MaxBodyBytes` copy-bomb check).
 * - Rejects mutations to protected headers or stage-guarded fields, rolling back ALL effects on any failure!
 */
export function applyTransactionalRequestPatch(params: {
  initialState: {
    body: unknown;
    headers?: Readonly<Record<string, string>>;
    reasoning?: {
      effort: string;
      budgetTokens?: number;
      override?: boolean;
    };
  };
  effects: readonly RequestPatchEffect[];
  stageGuard: RequestPatchStageGuardMode;
  maxBodyBytes?: number;
}): RequestPatchState {
  const maxBodyBytes =
    params.maxBodyBytes ?? REQUEST_PATCH_LIMITS.DefaultMaxBodyBytes;

  if (params.effects.length > REQUEST_PATCH_LIMITS.MaxEffects) {
    throw new RequestPatchError(
      'PATCH_MAX_EFFECTS_EXCEEDED',
      `Patch effects count (${params.effects.length}) exceeds MaxEffects (${REQUEST_PATCH_LIMITS.MaxEffects})`,
    );
  }

  // Work on a deep isolated transaction copy — on any error, caller's `initialState` is untouched!
  let txBody = deepCloneOrderPreserving(params.initialState.body);
  const txHeaders: Record<string, string> = {};
  for (const [hk, hv] of Object.entries(params.initialState.headers ?? {})) {
    txHeaders[hk.toLowerCase()] = hv;
  }
  let txReasoning = params.initialState.reasoning
    ? {...params.initialState.reasoning}
    : undefined;
  const txMediaReencodes: RequestPatchState['mediaReencodes'] = [];

  let totalJsonOps = 0;
  let totalHeaderOps = 0;

  for (const effect of params.effects) {
    if (effect.type === 'json.patch') {
      totalJsonOps += effect.operations.length;
      if (totalJsonOps > REQUEST_PATCH_LIMITS.MaxOperations) {
        throw new RequestPatchError(
          'PATCH_MAX_OPERATIONS_EXCEEDED',
          `Total JSON patch operations (${totalJsonOps}) exceeds MaxOperations (${REQUEST_PATCH_LIMITS.MaxOperations})`,
        );
      }

      for (const op of effect.operations) {
        if (op.op === 'add' || op.op === 'replace') {
          if (op.value === undefined) {
            throw new RequestPatchError(
              'PATCH_MISSING_VALUE',
              `RFC 6902 "${op.op}" requires a "value"`,
            );
          }
          txBody = addOrReplaceAtPointer(txBody, op.path, op.value, op.op);
        } else if (op.op === 'remove') {
          removeAtPointer(txBody, op.path);
        } else if (op.op === 'test') {
          const actual = getAtPointer(txBody, op.path);
          if (!deepEqualJson(actual, op.value)) {
            throw new RequestPatchError(
              'PATCH_TEST_FAILED',
              `RFC 6902 test operation failed at "${op.path}"`,
            );
          }
        } else if (op.op === 'copy') {
          if (typeof op.from !== 'string') {
            throw new RequestPatchError(
              'PATCH_MISSING_FROM',
              'RFC 6902 copy requires "from"',
            );
          }
          const srcVal = getAtPointer(txBody, op.from);
          txBody = addOrReplaceAtPointer(txBody, op.path, srcVal, 'add');
          // Copy-bomb check immediately after every `copy`!
          const serializedBytes = Buffer.byteLength(
            JSON.stringify(txBody) ?? '',
            'utf8',
          );
          if (serializedBytes > maxBodyBytes) {
            throw new RequestPatchError(
              'PATCH_MAX_BODY_BYTES_EXCEEDED',
              `JSON copy-bomb check tripped: serialized body (${serializedBytes} bytes) exceeds MaxBodyBytes (${maxBodyBytes})`,
            );
          }
        } else if (op.op === 'move') {
          if (typeof op.from !== 'string') {
            throw new RequestPatchError(
              'PATCH_MISSING_FROM',
              'RFC 6902 move requires "from"',
            );
          }
          if (op.path !== op.from && op.path.startsWith(`${op.from}/`)) {
            throw new RequestPatchError(
              'PATCH_INVALID_MOVE_SUBTREE',
              `RFC 6902 move cannot move "${op.from}" into its own descendant "${op.path}"`,
            );
          }
          const moved = removeAtPointer(txBody, op.from);
          txBody = addOrReplaceAtPointer(txBody, op.path, moved, 'add');
        } else {
          throw new RequestPatchError(
            'PATCH_UNKNOWN_OPERATION',
            `Unsupported RFC 6902 operation "${String((op as {op?: unknown}).op)}"`,
          );
        }
      }
    } else if (effect.type === 'header.patch') {
      totalHeaderOps += effect.headers.length;
      if (totalHeaderOps > REQUEST_PATCH_LIMITS.MaxHeaders) {
        throw new RequestPatchError(
          'PATCH_MAX_HEADERS_EXCEEDED',
          `Header patch entries (${totalHeaderOps}) exceed MaxHeaders (${REQUEST_PATCH_LIMITS.MaxHeaders})`,
        );
      }

      for (const h of effect.headers) {
        const lowerName = h.name.trim().toLowerCase();
        if (!lowerName || !/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(lowerName)) {
          throw new RequestPatchError(
            'PATCH_INVALID_HEADER_NAME',
            `Invalid HTTP header name "${h.name}"`,
          );
        }
        if (isRequestPluginProtectedHeader(lowerName)) {
          throw new RequestPatchError(
            'PATCH_PROTECTED_HEADER',
            `Header "${h.name}" is protected and cannot be modified by request plugins`,
          );
        }
        if (h.op === 'remove') {
          delete txHeaders[lowerName];
        } else {
          const val = h.value ?? '';
          if (/[\r\n\0]/.test(val)) {
            throw new RequestPatchError(
              'PATCH_HEADER_CRLF_INJECTION',
              `Header "${h.name}" value contains forbidden CR/LF/NUL characters`,
            );
          }
          const valBytes = Buffer.byteLength(val, 'utf8');
          if (valBytes > REQUEST_PATCH_LIMITS.MaxHeaderValueBytes) {
            throw new RequestPatchError(
              'PATCH_HEADER_VALUE_TOO_LARGE',
              `Header "${h.name}" value exceeds 8192-byte limit (${valBytes} bytes)`,
            );
          }
          if (h.op === 'add' && txHeaders[lowerName]) {
            const combined = `${txHeaders[lowerName]}, ${val}`;
            if (
              Buffer.byteLength(combined, 'utf8') >
              REQUEST_PATCH_LIMITS.MaxHeaderValueBytes
            ) {
              throw new RequestPatchError(
                'PATCH_HEADER_VALUE_TOO_LARGE',
                `Combined header "${h.name}" exceeds 8192-byte limit`,
              );
            }
            txHeaders[lowerName] = combined;
          } else {
            txHeaders[lowerName] = val;
          }
        }
      }
      if (Object.keys(txHeaders).length > REQUEST_PATCH_LIMITS.MaxHeaders) {
        throw new RequestPatchError(
          'PATCH_MAX_HEADERS_EXCEEDED',
          `Total active headers exceed MaxHeaders (${REQUEST_PATCH_LIMITS.MaxHeaders})`,
        );
      }
    } else if (effect.type === 'reasoning.set') {
      txReasoning = {
        effort: effect.effort,
        ...(effect.budgetTokens !== undefined
          ? {budgetTokens: effect.budgetTokens}
          : {}),
        ...(effect.override !== undefined ? {override: effect.override} : {}),
      };
    } else if (effect.type === 'media.reencode') {
      txMediaReencodes.push({
        targetPath: effect.targetPath,
        format: effect.format,
        ...(effect.maxWidth !== undefined ? {maxWidth: effect.maxWidth} : {}),
        ...(effect.maxHeight !== undefined
          ? {maxHeight: effect.maxHeight}
          : {}),
        ...(effect.quality !== undefined ? {quality: effect.quality} : {}),
      });
    } else if (effect.type === 'media.text') {
      const textBytes = Buffer.byteLength(effect.text, 'utf8');
      if (textBytes > REQUEST_PATCH_LIMITS.MaxMediaTextBytes) {
        throw new RequestPatchError(
          'PATCH_MAX_MEDIA_TEXT_BYTES_EXCEEDED',
          `media.text payload (${textBytes} bytes) exceeds MaxMediaTextBytes (${REQUEST_PATCH_LIMITS.MaxMediaTextBytes})`,
        );
      }
      txBody = addOrReplaceAtPointer(
        txBody,
        effect.targetPath,
        effect.text,
        'add',
      );
    } else {
      throw new RequestPatchError(
        'PATCH_UNKNOWN_EFFECT',
        `Unsupported requestpatch effect "${String((effect as {type?: unknown}).type)}"`,
      );
    }
  }

  // Final serialized body size & depth check + stage field guard check
  measureDepth(txBody, 0);
  const finalBodyBytes = Buffer.byteLength(
    JSON.stringify(txBody) ?? '',
    'utf8',
  );
  if (finalBodyBytes > maxBodyBytes) {
    throw new RequestPatchError(
      'PATCH_MAX_BODY_BYTES_EXCEEDED',
      `Final patched body (${finalBodyBytes} bytes) exceeds MaxBodyBytes (${maxBodyBytes})`,
    );
  }

  enforceStageFieldGuards(params.initialState.body, txBody, params.stageGuard);

  return {
    body: txBody,
    headers: txHeaders,
    ...(txReasoning ? {reasoning: txReasoning} : {}),
    mediaReencodes: txMediaReencodes,
  };
}
