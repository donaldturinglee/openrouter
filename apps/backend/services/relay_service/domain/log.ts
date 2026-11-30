import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  serial,
  text,
  varchar,
} from 'drizzle-orm/pg-core';

/** Explicit `LogType` enum values (`new-api/model/log.go` — never reorder). */
export const LogType = {
  Unknown: 0,
  Topup: 1,
  Consume: 2,
  Manage: 3,
  System: 4,
  Error: 5,
  Refund: 6,
  Login: 7,
} as const;

export type LogTypeValue = (typeof LogType)[keyof typeof LogType];

/**
 * Physical `logs` table (`new-api/model/log.go`), stored in the primary database or
 * separate `LOG_DATABASE_URL` connection pool.
 */
export const logs = pgTable(
  'logs',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().default(0),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    type: integer('type').notNull().default(0),
    content: text('content').notNull().default(''),
    username: varchar('username', {length: 255}).notNull().default(''),
    tokenName: varchar('token_name', {length: 255}).notNull().default(''),
    modelName: varchar('model_name', {length: 255}).notNull().default(''),
    quota: bigint('quota', {mode: 'number'}).notNull().default(0),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    useTime: integer('use_time').notNull().default(0),
    isStream: boolean('is_stream').notNull().default(false),
    channelId: integer('channel_id').notNull().default(0),
    tokenId: integer('token_id').notNull().default(0),
    group: varchar('group', {length: 64}).notNull().default(''),
    ip: varchar('ip', {length: 64}).notNull().default(''),
    requestId: varchar('request_id', {length: 64}).notNull().default(''),
    upstreamRequestId: varchar('upstream_request_id', {length: 128})
      .notNull()
      .default(''),
    other: text('other').notNull().default(''),
  },
  (table) => [
    index('idx_created_at_id').on(table.createdAt, table.id),
    index('idx_user_id_id').on(table.userId, table.id),
    index('idx_logs_user_id').on(table.userId),
    index('idx_created_at_type').on(table.createdAt, table.type),
    index('idx_logs_username').on(table.username),
    index('index_username_model_name').on(table.modelName, table.username),
    index('idx_logs_token_name').on(table.tokenName),
    index('idx_logs_model_name').on(table.modelName),
    index('idx_logs_channel_id').on(table.channelId),
    index('idx_logs_token_id').on(table.tokenId),
    index('idx_logs_group').on(table.group),
    index('idx_logs_ip').on(table.ip),
    index('idx_logs_request_id').on(table.requestId),
    index('idx_logs_upstream_request_id').on(table.upstreamRequestId),
  ],
);

export type LogRow = typeof logs.$inferSelect;
export type NewLogRow = typeof logs.$inferInsert;

/** Wire representation of a log item returned by `/api/log*` (`channel_id` maps to `"channel"`). */
export interface LogResponseDto {
  id: number;
  user_id: number;
  created_at: number;
  type: number;
  content: string;
  username: string;
  token_name: string;
  model_name: string;
  quota: number;
  prompt_tokens: number;
  completion_tokens: number;
  use_time: number;
  is_stream: boolean;
  channel: number;
  channel_name: string;
  token_id: number;
  group: string;
  ip: string;
  request_id: string;
  upstream_request_id: string;
  other: string;
}

/** Structured translatable content fragment stored in `other.content_parts` (`public` scope). */
export interface LogContentPart {
  readonly key: string;
  readonly params?: Record<string, unknown>;
  readonly text?: string;
}

const RESERVED_SCOPE_KEYS = new Set(['admin_info', 'audit_info', 'root_info']);
const LEGACY_SENSITIVE_PUBLIC_KEYS = new Set([
  'channel_id',
  'channel_name',
  'channel_type',
  'reject_reason',
]);

/**
 * Role-isolated 4-layer builder for `logs.other` (`new-api/model/log_other.go`):
 * - `public` (top-level keys, visible to user/admin/root; rejects reserved & legacy-sensitive keys)
 * - `admin_info` (visible to admin/root)
 * - `audit_info` (visible to admin/root)
 * - `root_info` (visible to root only)
 */
export class LogOther {
  private readonly publicScope = new Map<string, unknown>();
  private readonly adminScope = new Map<string, unknown>();
  private readonly auditScope = new Map<string, unknown>();
  private readonly rootScope = new Map<string, unknown>();

  setPublic(key: string, value: unknown): this {
    const trimmed = key.trim();
    if (
      trimmed === '' ||
      RESERVED_SCOPE_KEYS.has(trimmed) ||
      LEGACY_SENSITIVE_PUBLIC_KEYS.has(trimmed)
    ) {
      return this;
    }
    if (value !== undefined) {
      this.publicScope.set(trimmed, value);
    }
    return this;
  }

  mergePublic(entries: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(entries)) {
      this.setPublic(k, v);
    }
    return this;
  }

  setAdmin(key: string, value: unknown): this {
    const trimmed = key.trim();
    if (trimmed !== '' && value !== undefined) {
      this.adminScope.set(trimmed, value);
    }
    return this;
  }

  mergeAdmin(entries: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(entries)) {
      this.setAdmin(k, v);
    }
    return this;
  }

  setAudit(key: string, value: unknown): this {
    const trimmed = key.trim();
    if (trimmed !== '' && value !== undefined) {
      this.auditScope.set(trimmed, value);
    }
    return this;
  }

  mergeAudit(entries: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(entries)) {
      this.setAudit(k, v);
    }
    return this;
  }

  setRoot(key: string, value: unknown): this {
    const trimmed = key.trim();
    if (trimmed !== '' && value !== undefined) {
      this.rootScope.set(trimmed, value);
    }
    return this;
  }

  mergeRoot(entries: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(entries)) {
      this.setRoot(k, v);
    }
    return this;
  }

  /**
   * Stores structured i18n `content_parts` inside `public` and returns the English rendered summary
   * joined by `", "` for `logs.content`.
   */
  setContent(parts: readonly LogContentPart[]): string {
    if (parts.length === 0) {
      return '';
    }
    const serializedParts = parts.map((p) =>
      p.params && Object.keys(p.params).length > 0
        ? {key: p.key, params: p.params}
        : {key: p.key},
    );
    this.publicScope.set('content_parts', serializedParts);
    return parts
      .map((p) => {
        if (p.text) {
          return p.text;
        }
        if (!p.params) {
          return p.key;
        }
        let rendered = p.key;
        for (const [pk, pv] of Object.entries(p.params)) {
          rendered = rendered.split(`{{${pk}}}`).join(String(pv));
        }
        return rendered;
      })
      .join(', ');
  }

  toMap(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of this.publicScope.entries()) {
      out[k] = v;
    }
    if (this.adminScope.size > 0) {
      out.admin_info = Object.fromEntries(this.adminScope.entries());
    }
    if (this.auditScope.size > 0) {
      out.audit_info = Object.fromEntries(this.auditScope.entries());
    }
    if (this.rootScope.size > 0) {
      out.root_info = Object.fromEntries(this.rootScope.entries());
    }
    return out;
  }

  jsonString(): string {
    return JSON.stringify(this.toMap());
  }
}

export type LogOtherVisibility = 'user' | 'admin' | 'root';

function skipJsonWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) {
      break;
    }
    i += 1;
  }
  return i;
}

function scanJsonStringEnd(src: string, quoteIdx: number): number {
  let i = quoteIdx + 1;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 0x5c) {
      i += 2;
      continue;
    }
    if (c === 0x22) {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

function scanJsonValueEnd(src: string, startIdx: number): number {
  const first = src.charCodeAt(startIdx);
  if (first === 0x22) {
    return scanJsonStringEnd(src, startIdx);
  }
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = startIdx;
    while (i < src.length) {
      const c = src.charCodeAt(i);
      if (c === 0x22) {
        const next = scanJsonStringEnd(src, i);
        if (next === -1) {
          return -1;
        }
        i = next;
        continue;
      }
      if (c === 0x7b || c === 0x5b) {
        depth += 1;
      } else if (c === 0x7d || c === 0x5d) {
        depth -= 1;
        if (depth === 0) {
          return i + 1;
        }
      }
      i += 1;
    }
    return -1;
  }

  let i = startIdx;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (
      c === 0x2c ||
      c === 0x7d ||
      c === 0x5d ||
      c === 0x20 ||
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d
    ) {
      break;
    }
    i += 1;
  }
  return i > startIdx ? i : -1;
}

/**
 * Parses a JSON object into ordered `[decodedKey, rawValueJsonSlice]` pairs WITHOUT converting
 * nested numeric values into IEEE-754 `number`s, preserving 64-bit integer lexemes verbatim!
 */
export function parseTopLevelJsonRawEntries(
  raw: string,
): Array<[string, string]> | null {
  try {
    const parsedCheck = JSON.parse(raw) as unknown;
    if (
      parsedCheck === null ||
      typeof parsedCheck !== 'object' ||
      Array.isArray(parsedCheck)
    ) {
      return null;
    }
  } catch {
    return null;
  }

  let i = skipJsonWs(raw, 0);
  if (i >= raw.length || raw.charCodeAt(i) !== 0x7b) {
    return null;
  }
  i = skipJsonWs(raw, i + 1);
  const entries: Array<[string, string]> = [];
  if (i < raw.length && raw.charCodeAt(i) === 0x7d) {
    return entries;
  }

  while (i < raw.length) {
    if (raw.charCodeAt(i) !== 0x22) {
      return null;
    }
    const keyEnd = scanJsonStringEnd(raw, i);
    if (keyEnd === -1) {
      return null;
    }
    const key = JSON.parse(raw.slice(i, keyEnd)) as string;
    i = skipJsonWs(raw, keyEnd);
    if (i >= raw.length || raw.charCodeAt(i) !== 0x3a) {
      return null;
    }
    i = skipJsonWs(raw, i + 1);
    if (i >= raw.length) {
      return null;
    }
    const valEnd = scanJsonValueEnd(raw, i);
    if (valEnd === -1) {
      return null;
    }
    const rawVal = raw.slice(i, valEnd);
    entries.push([key, rawVal]);

    i = skipJsonWs(raw, valEnd);
    if (i < raw.length && raw.charCodeAt(i) === 0x2c) {
      i = skipJsonWs(raw, i + 1);
      continue;
    }
    if (i < raw.length && raw.charCodeAt(i) === 0x7d) {
      return entries;
    }
    return null;
  }
  return null;
}

function injectRejectReasonIntoRawAdminInfo(
  existingAdminRaw: string | undefined,
  rejectReasonRaw: string,
): string {
  if (!existingAdminRaw || existingAdminRaw === 'null') {
    return `{"reject_reason":${rejectReasonRaw}}`;
  }
  const innerEntries = parseTopLevelJsonRawEntries(existingAdminRaw);
  if (!innerEntries) {
    return `{"reject_reason":${rejectReasonRaw}}`;
  }
  if (innerEntries.some(([k]) => k === 'reject_reason')) {
    return existingAdminRaw;
  }
  const combined = [
    ...innerEntries,
    ['reject_reason', rejectReasonRaw] as const,
  ];
  return `{${combined.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`;
}

/**
 * Projects `logs.other` according to the caller's role (`user` | `admin` | `root`) while keeping
 * every surviving value as raw JSON so 64-bit integers never lose precision (`model/log_other.go`).
 */
export function formatLogOtherJson(
  value: string,
  visibility: LogOtherVisibility,
): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    return visibility === 'root' ? value : '{}';
  }

  const entries = parseTopLevelJsonRawEntries(trimmed);
  if (!entries) {
    return visibility === 'root' ? value : '{}';
  }

  if (visibility === 'user') {
    let changed = false;
    const kept: Array<[string, string]> = [];
    for (const [k, rawVal] of entries) {
      if (RESERVED_SCOPE_KEYS.has(k) || LEGACY_SENSITIVE_PUBLIC_KEYS.has(k)) {
        changed = true;
        continue;
      }
      kept.push([k, rawVal]);
    }
    if (!changed) {
      return value;
    }
    return `{${kept.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`;
  }

  // `admin` or `root`: normalize legacy top-level `reject_reason` into `admin_info.reject_reason`,
  // and strip `root_info` when `visibility === 'admin'`.
  let changed = false;
  let legacyRejectReasonRaw: string | undefined;
  for (const [k, rawVal] of entries) {
    if (k === 'reject_reason') {
      legacyRejectReasonRaw = rawVal;
      changed = true;
    } else if (visibility === 'admin' && k === 'root_info') {
      changed = true;
    }
  }

  if (!changed) {
    return value;
  }

  const out: Array<[string, string]> = [];
  let adminHandled = false;
  for (const [k, rawVal] of entries) {
    if (k === 'reject_reason') {
      continue;
    }
    if (visibility === 'admin' && k === 'root_info') {
      continue;
    }
    if (k === 'admin_info' && legacyRejectReasonRaw !== undefined) {
      out.push([
        'admin_info',
        injectRejectReasonIntoRawAdminInfo(rawVal, legacyRejectReasonRaw),
      ]);
      adminHandled = true;
      continue;
    }
    out.push([k, rawVal]);
  }

  if (legacyRejectReasonRaw !== undefined && !adminHandled) {
    out.push([
      'admin_info',
      injectRejectReasonIntoRawAdminInfo(undefined, legacyRejectReasonRaw),
    ]);
  }

  return `{${out.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`;
}
