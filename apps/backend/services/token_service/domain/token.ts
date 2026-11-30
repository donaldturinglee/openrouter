import * as crypto from 'node:crypto';
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/** Token status: enabled and usable for relay requests. */
export const TOKEN_STATUS_ENABLED = 1;

/** Token status: manually disabled by the owner or administrator. */
export const TOKEN_STATUS_DISABLED = 2;

/** Token status: automatically marked expired (`expired_time !== -1 && expired_time < now`). */
export const TOKEN_STATUS_EXPIRED = 3;

/** Token status: automatically marked quota-exhausted (`!unlimited_quota && remain_quota <= 0`). */
export const TOKEN_STATUS_EXHAUSTED = 4;

/** Maximum wallet/token quota ceiling (`500_000_000_000_000`, i.e. 1B * 500,000 units). */
export const MAX_TOKEN_QUOTA = 500_000_000_000_000;

/** Length of raw token secrets persisted in `tokens.key` (displayed externally with `sk-`). */
export const RAW_TOKEN_KEY_LENGTH = 48;

const TOKEN_ALPHABET =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Generates an unbiased CSPRNG 48-character alphanumeric token key (without `sk-` prefix).
 */
export function generateTokenKey(length = RAW_TOKEN_KEY_LENGTH): string {
  const chars: string[] = [];
  const maxUnbiased = 256 - (256 % TOKEN_ALPHABET.length);
  while (chars.length < length) {
    const bytes = crypto.randomBytes(Math.max(length * 2, 64));
    for (const byte of bytes) {
      if (byte >= maxUnbiased) {
        continue;
      }
      chars.push(TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length]);
      if (chars.length === length) {
        break;
      }
    }
  }
  return chars.join('');
}

/**
 * Masks a raw token key (`tokens.key`, without `sk-`) for console list/detail responses:
 * - `len <= 4` -> `'*'.repeat(len)`
 * - `len <= 8` -> `k.slice(0, 2) + '****' + k.slice(-2)`
 * - `len > 8`  -> `k.slice(0, 4) + '**********' + k.slice(-4)`
 */
export function maskTokenKey(rawKey: string): string {
  const len = rawKey.length;
  if (len <= 4) {
    return '*'.repeat(len);
  }
  if (len <= 8) {
    return `${rawKey.slice(0, 2)}****${rawKey.slice(-2)}`;
  }
  return `${rawKey.slice(0, 4)}**********${rawKey.slice(-4)}`;
}

/** Formats a raw token key with the external `sk-` prefix. */
export function formatFullTokenKey(rawKey: string): string {
  if (!rawKey) {
    return '';
  }
  return rawKey.startsWith('sk-') ? rawKey : `sk-${rawKey}`;
}

/** Parses `tokens.auto_groups` JSON string into an ordered array of group names. */
export function parseTokenAutoGroups(raw: string | null | undefined): string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  } catch {
    return [];
  }
}

/** Serializes an ordered array of auto-group names for `tokens.auto_groups`. */
export function serializeTokenAutoGroups(
  groups: readonly string[] | null | undefined,
): string {
  if (!groups || groups.length === 0) {
    return '';
  }
  const normalized = groups.map((g) => g.trim()).filter((g) => g !== '');
  return normalized.length > 0 ? JSON.stringify(normalized) : '';
}

/** Parses comma-separated `tokens.model_limits` into a lookup map (`modelName -> true`). */
export function parseTokenModelLimitsMap(
  raw: string | null | undefined,
): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (!raw) {
    return result;
  }
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (trimmed !== '') {
      result[trimmed] = true;
    }
  }
  return result;
}

/** Parses newline- or comma-separated IP / CIDR allowlist entries from `tokens.allow_ips`. */
export function parseTokenAllowIps(raw: string | null | undefined): string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  const list: string[] = [];
  for (const line of raw.split(/[\r\n,]+/)) {
    const trimmed = line.trim();
    if (trimmed !== '') {
      list.push(trimmed);
    }
  }
  return list;
}

/**
 * Relay API tokens table (`tokens`), aligned with `new-api/model/token.go`.
 */
export const tokens = pgTable(
  'tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().default(0),
    key: varchar('key', {length: 128}).notNull(),
    status: integer('status').notNull().default(TOKEN_STATUS_ENABLED),
    name: varchar('name', {length: 255}).notNull().default(''),
    createdTime: bigint('created_time', {mode: 'number'}).notNull().default(0),
    accessedTime: bigint('accessed_time', {mode: 'number'})
      .notNull()
      .default(0),
    expiredTime: bigint('expired_time', {mode: 'number'}).notNull().default(-1),
    remainQuota: bigint('remain_quota', {mode: 'number'}).notNull().default(0),
    unlimitedQuota: boolean('unlimited_quota').notNull().default(false),
    modelLimitsEnabled: boolean('model_limits_enabled')
      .notNull()
      .default(false),
    modelLimits: text('model_limits').notNull().default(''),
    allowIps: text('allow_ips').default(''),
    usedQuota: bigint('used_quota', {mode: 'number'}).notNull().default(0),
    group: varchar('group', {length: 64}).notNull().default(''),
    crossGroupRetry: boolean('cross_group_retry').notNull().default(false),
    autoGroups: text('auto_groups').notNull().default(''),
    allowUserQuotaQuery: boolean('allow_user_quota_query')
      .notNull()
      .default(false),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('idx_tokens_key').on(table.key),
    index('idx_tokens_user_id').on(table.userId),
    index('idx_tokens_name').on(table.name),
    index('idx_tokens_deleted_at').on(table.deletedAt),
  ],
);

/** Row shape selected from the `tokens` table. */
export type TokenRow = typeof tokens.$inferSelect;

/** Row shape inserted into the `tokens` table. */
export type NewTokenRow = typeof tokens.$inferInsert;
