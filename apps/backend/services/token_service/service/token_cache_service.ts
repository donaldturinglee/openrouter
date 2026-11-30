import * as crypto from 'node:crypto';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import {computeAuthCacheMac} from '../../user_service/service/auth_cache_service.js';
import {
  TOKEN_STATUS_DISABLED,
  TOKEN_STATUS_ENABLED,
  TOKEN_STATUS_EXHAUSTED,
  TOKEN_STATUS_EXPIRED,
  type TokenRow,
} from '../domain/token.js';
import {
  findAllUserTokenKeysUnscoped,
  findTokenByKey,
  updateTokenStatusById,
} from '../repository/token_repository.js';

/** Natural 10-second fence duration (`token:fence:{token:<hmac>}`), never deleted early. */
export const TOKEN_CACHE_FENCE_SECONDS = 10;

/** Default token cache TTL in seconds when `syncFrequencySeconds <= 0`. */
export const DEFAULT_TOKEN_CACHE_TTL_SECONDS = 60;

/**
 * Lua CAS script (`cacheInitToken` from `new-api/model/token_cache.go`):
 * - Returns `0` when `KEYS[2]` (`token:fence:{token:<hmac>}`) exists.
 * - Returns `2` when `KEYS[1]` already exists and either repair is not requested or `CacheMAC` changed.
 * - Preserves valid integer counters (`AccessedTime`, `RemainQuota`, `UsedQuota`) across metadata repairs.
 */
export const CACHE_INIT_TOKEN_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
local exists = redis.call('EXISTS', KEYS[1])
if exists == 1 and (ARGV[21] ~= 'true' or (redis.call('HGET', KEYS[1], 'CacheMAC') or '') ~= ARGV[22]) then
  redis.call('EXPIRE', KEYS[1], ARGV[18])
  return 2
end
redis.call('HDEL', KEYS[1], 'DeletedAt')
redis.call('HSET', KEYS[1],
  'Id', ARGV[1], 'UserId', ARGV[2], 'Status', ARGV[3], 'Name', ARGV[4],
  'CreatedTime', ARGV[5], 'ExpiredTime', ARGV[7],
  'UnlimitedQuota', ARGV[8], 'ModelLimitsEnabled', ARGV[9], 'ModelLimits', ARGV[10],
  'AllowIps', ARGV[11], 'Group', ARGV[12], 'CrossGroupRetry', ARGV[13],
  'AutoGroups', ARGV[14], 'AllowUserQuotaQuery', ARGV[17],
  'CacheExpiresAt', ARGV[19], 'CacheMAC', ARGV[20])
for _, counter in ipairs({{'AccessedTime', ARGV[6]}, {'RemainQuota', ARGV[15]}, {'UsedQuota', ARGV[16]}}) do
  if not string.match(redis.call('HGET', KEYS[1], counter[1]) or '', '^-?%d+$') then
    redis.call('HSET', KEYS[1], counter[1], counter[2])
  end
end
redis.call('EXPIRE', KEYS[1], ARGV[18])
if exists == 1 then
  return 2
end
return 1
`;

/**
 * Guarded in-place `HINCRBY` for `token:<hmac>` volatile counters (`RemainQuota`, `UsedQuota`, `AccessedTime`).
 * `CacheMAC` remains valid because all three volatile fields are zeroed when computing `CacheMAC`.
 */
export const TOKEN_QUOTA_DELTA_LUA = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[4]) then
  return -1
end
if tonumber(ARGV[1]) ~= 0 then
  redis.call('HINCRBY', KEYS[1], 'RemainQuota', ARGV[1])
end
if tonumber(ARGV[2]) ~= 0 then
  redis.call('HINCRBY', KEYS[1], 'UsedQuota', ARGV[2])
end
if tonumber(ARGV[3]) > 0 then
  redis.call('HSET', KEYS[1], 'AccessedTime', ARGV[3])
end
return 1
`;

/** Derives `token:<HMAC-SHA256-hex(CRYPTO_SECRET, rawKey)>`. */
export function deriveTokenCacheKey(
  cryptoSecret: string,
  rawKey: string,
): string {
  const hmac = crypto
    .createHmac('sha256', cryptoSecret)
    .update(rawKey, 'utf8')
    .digest('hex');
  return `token:${hmac}`;
}

/** Derives cluster-slot-aligned fence key `token:fence:{token:<hmac>}`. */
export function deriveTokenCacheFenceKey(
  cryptoSecret: string,
  rawKey: string,
): string {
  const cacheKey = deriveTokenCacheKey(cryptoSecret, rawKey);
  return `token:fence:{${cacheKey}}`;
}

/**
 * Computes `CacheMAC` for `token:<hmac>`, deliberately zeroing volatile fields:
 * `Key = ""`, `RemainQuota = 0`, `UsedQuota = 0`, `AccessedTime = 0`.
 */
export function computeTokenCacheMac(params: {
  cryptoSecret: string;
  cacheKey: string;
  token: TokenRow;
  cacheExpiresAtMs: number;
}): string {
  const normalizedAllowIps =
    params.token.allowIps && params.token.allowIps !== ''
      ? params.token.allowIps
      : null;
  const canonicalPayload = JSON.stringify({
    Token: {
      Id: params.token.id,
      UserId: params.token.userId,
      Key: '',
      Status: params.token.status,
      Name: params.token.name,
      CreatedTime: params.token.createdTime,
      AccessedTime: 0,
      ExpiredTime: params.token.expiredTime,
      RemainQuota: 0,
      UnlimitedQuota: params.token.unlimitedQuota,
      ModelLimitsEnabled: params.token.modelLimitsEnabled,
      ModelLimits: params.token.modelLimits,
      AllowIps: normalizedAllowIps,
      UsedQuota: 0,
      Group: params.token.group,
      CrossGroupRetry: params.token.crossGroupRetry,
      AutoGroups: params.token.autoGroups,
      AllowUserQuotaQuery: params.token.allowUserQuotaQuery,
    },
    AutoGroups: params.token.autoGroups,
    CacheExpiresAt: params.cacheExpiresAtMs,
  });
  return computeAuthCacheMac(
    params.cryptoSecret,
    params.cacheKey,
    canonicalPayload,
  );
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function parseStrictInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^-?\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseBoolField(raw: string | undefined): boolean | undefined {
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (raw === 'false' || raw === '0') {
    return false;
  }
  return undefined;
}

/** Validation outcome returned by `TokenCacheManager.validateUserToken`. */
export type TokenValidationResult =
  | {kind: 'ok'; token: TokenRow}
  | {
      kind: 'invalid';
      reason: 'not_found' | 'disabled' | 'expired' | 'exhausted';
    }
  | {kind: 'db_error'; error: unknown};

/** Options for constructing `TokenCacheManager`. */
export interface TokenCacheManagerOptions {
  db: DatabaseClient;
  valkey?: ValkeyClientLike;
  cryptoSecret: string;
  syncFrequencySeconds?: number;
  nowMs?: () => number;
}

/**
 * Signed Valkey token cache (`token:<hmac>`) with 10-second mutation fencing (`token:fence:{token:<hmac>}`),
 * `CacheMAC` integrity verification (volatile quota fields zeroed), and per-user cache invalidation.
 */
export class TokenCacheManager {
  private readonly db: DatabaseClient;
  private readonly valkey?: ValkeyClientLike;
  private readonly cryptoSecret: string;
  private readonly ttlSeconds: number;
  private readonly nowMs: () => number;

  constructor(options: TokenCacheManagerOptions) {
    this.db = options.db;
    this.valkey = options.valkey;
    this.cryptoSecret = options.cryptoSecret;
    const freq = options.syncFrequencySeconds ?? 0;
    this.ttlSeconds = freq > 0 ? freq : DEFAULT_TOKEN_CACHE_TTL_SECONDS;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private nowSeconds(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  /**
   * Raises the natural 10-second mutation fence `token:fence:{token:<hmac>}` and deletes `token:<hmac>`.
   * Never deletes the fence early so in-flight readers holding pre-mutation snapshots cannot republish them.
   */
  async invalidateTokenCacheForMutation(rawKey: string): Promise<void> {
    if (!this.valkey || !rawKey) {
      return;
    }
    const cacheKey = deriveTokenCacheKey(this.cryptoSecret, rawKey);
    const fenceKey = deriveTokenCacheFenceKey(this.cryptoSecret, rawKey);
    await this.valkey.set(
      fenceKey,
      '1',
      'PX',
      TOKEN_CACHE_FENCE_SECONDS * 1000,
    );
    await this.valkey.del(cacheKey);
  }

  /**
   * Invalidates ALL token cache entries belonging to `userId` (called when banning, disabling, or deleting a user).
   */
  async invalidateUserTokensCache(userId: number): Promise<void> {
    if (!this.valkey || userId <= 0) {
      return;
    }
    const keys = await findAllUserTokenKeysUnscoped(this.db, userId);
    await Promise.all(
      keys.map((key) => this.invalidateTokenCacheForMutation(key)),
    );
  }

  private decodeHashToToken(
    rawKey: string,
    hash: Record<string, string>,
  ): {
    token?: TokenRow;
    cacheMac: string;
    cacheExpiresAtMs?: number;
  } {
    const cacheMac = hash.CacheMAC ?? '';
    const id = parseStrictInt(hash.Id);
    const userId = parseStrictInt(hash.UserId);
    const status = parseStrictInt(hash.Status);
    const createdTime = parseStrictInt(hash.CreatedTime);
    const accessedTime = parseStrictInt(hash.AccessedTime);
    const expiredTime = parseStrictInt(hash.ExpiredTime);
    const remainQuota = parseStrictInt(hash.RemainQuota);
    const usedQuota = parseStrictInt(hash.UsedQuota);
    const unlimitedQuota = parseBoolField(hash.UnlimitedQuota);
    const modelLimitsEnabled = parseBoolField(hash.ModelLimitsEnabled);
    const crossGroupRetry = parseBoolField(hash.CrossGroupRetry);
    const allowUserQuotaQuery = parseBoolField(hash.AllowUserQuotaQuery);
    const cacheExpiresAtMs = parseStrictInt(hash.CacheExpiresAt);

    if (
      id === undefined ||
      id <= 0 ||
      userId === undefined ||
      status === undefined ||
      createdTime === undefined ||
      accessedTime === undefined ||
      expiredTime === undefined ||
      remainQuota === undefined ||
      usedQuota === undefined ||
      unlimitedQuota === undefined ||
      modelLimitsEnabled === undefined ||
      crossGroupRetry === undefined ||
      allowUserQuotaQuery === undefined ||
      cacheExpiresAtMs === undefined
    ) {
      return {cacheMac, cacheExpiresAtMs};
    }

    const token: TokenRow = {
      id,
      userId,
      key: rawKey,
      status,
      name: hash.Name ?? '',
      createdTime,
      accessedTime,
      expiredTime,
      remainQuota,
      unlimitedQuota,
      modelLimitsEnabled,
      modelLimits: hash.ModelLimits ?? '',
      allowIps: hash.AllowIps ?? '',
      usedQuota,
      group: hash.Group ?? '',
      crossGroupRetry,
      autoGroups: hash.AutoGroups ?? '',
      allowUserQuotaQuery,
      deletedAt: null,
    };
    return {token, cacheMac, cacheExpiresAtMs};
  }

  /**
   * Reads a token from Valkey `token:<hmac>`, verifying completeness, non-expiration, and `CacheMAC`.
   * Returns `undefined` when Valkey is disabled, cold, incomplete, expired, or fails MAC verification.
   */
  async getCachedTokenByKey(rawKey: string): Promise<TokenRow | undefined> {
    if (!this.valkey || !rawKey) {
      return undefined;
    }
    const cacheKey = deriveTokenCacheKey(this.cryptoSecret, rawKey);
    const hash = await this.valkey.hgetall(cacheKey);
    if (!hash || Object.keys(hash).length === 0) {
      return undefined;
    }

    const decoded = this.decodeHashToToken(rawKey, hash);
    if (
      !decoded.token ||
      decoded.cacheExpiresAtMs === undefined ||
      decoded.cacheExpiresAtMs <= this.nowMs()
    ) {
      return undefined;
    }

    const expectedMac = computeTokenCacheMac({
      cryptoSecret: this.cryptoSecret,
      cacheKey,
      token: decoded.token,
      cacheExpiresAtMs: decoded.cacheExpiresAtMs,
    });
    if (!timingSafeHexEqual(expectedMac, decoded.cacheMac)) {
      return undefined;
    }
    return decoded.token;
  }

  /**
   * Publishes or repairs `token:<hmac>` in Valkey from a DB `TokenRow`, preserving valid numeric counters.
   * Returns `0` when fenced, `1` when initialized, or `2` when an existing hash was refreshed/repaired.
   */
  async cacheInitToken(token: TokenRow): Promise<number> {
    if (!this.valkey || !token.key) {
      return 0;
    }
    const cacheKey = deriveTokenCacheKey(this.cryptoSecret, token.key);
    const fenceKey = deriveTokenCacheFenceKey(this.cryptoSecret, token.key);
    const existingHash = await this.valkey.hgetall(cacheKey);
    let existingCacheMac = '';
    let repair = true;
    if (existingHash && Object.keys(existingHash).length > 0) {
      existingCacheMac = existingHash.CacheMAC ?? '';
      const decoded = this.decodeHashToToken(token.key, existingHash);
      if (
        decoded.token &&
        decoded.cacheExpiresAtMs !== undefined &&
        decoded.cacheExpiresAtMs > this.nowMs()
      ) {
        const expectedExistingMac = computeTokenCacheMac({
          cryptoSecret: this.cryptoSecret,
          cacheKey,
          token: decoded.token,
          cacheExpiresAtMs: decoded.cacheExpiresAtMs,
        });
        if (timingSafeHexEqual(expectedExistingMac, existingCacheMac)) {
          repair = false;
        }
      }
    }

    const cacheExpiresAtMs = this.nowMs() + this.ttlSeconds * 1000;
    const mac = computeTokenCacheMac({
      cryptoSecret: this.cryptoSecret,
      cacheKey,
      token,
      cacheExpiresAtMs,
    });

    const res = await this.valkey.eval(
      CACHE_INIT_TOKEN_LUA,
      2,
      cacheKey,
      fenceKey,
      String(token.id),
      String(token.userId),
      String(token.status),
      token.name,
      String(token.createdTime),
      String(token.accessedTime),
      String(token.expiredTime),
      String(token.unlimitedQuota),
      String(token.modelLimitsEnabled),
      token.modelLimits,
      token.allowIps ?? '',
      token.group,
      String(token.crossGroupRetry),
      token.autoGroups,
      String(token.remainQuota),
      String(token.usedQuota),
      String(token.allowUserQuotaQuery),
      String(this.ttlSeconds),
      String(cacheExpiresAtMs),
      mac,
      String(repair),
      existingCacheMac,
    );
    return Number(res ?? 0);
  }

  /**
   * Resolves a token by raw key (Valkey cache first, falling back to DB and repairing cache when unfenced).
   */
  async getTokenByKey(
    rawKey: string,
    bypassCache = false,
  ): Promise<TokenRow | undefined> {
    if (!rawKey) {
      return undefined;
    }
    if (!bypassCache && this.valkey) {
      const cached = await this.getCachedTokenByKey(rawKey);
      if (cached) {
        return cached;
      }
    }
    const dbToken = await findTokenByKey(this.db, rawKey);
    if (!dbToken) {
      return undefined;
    }
    if (!bypassCache && this.valkey) {
      await this.cacheInitToken(dbToken);
    }
    return dbToken;
  }

  /**
   * Full `ValidateUserToken` check for `TokenAuth`:
   * verifies existence, status (`1`), expiry (`-1` or `>= now`), and remaining quota (`unlimited_quota || remain_quota > 0`).
   * Auto-transitions expired (`3`) or quota-exhausted (`4`) tokens in PostgreSQL and invalidates Valkey.
   */
  async validateUserToken(rawKey: string): Promise<TokenValidationResult> {
    if (!rawKey) {
      return {kind: 'invalid', reason: 'not_found'};
    }
    let token: TokenRow | undefined;
    try {
      token = await this.getTokenByKey(rawKey, false);
    } catch (error) {
      return {kind: 'db_error', error};
    }

    if (!token) {
      return {kind: 'invalid', reason: 'not_found'};
    }
    if (token.status === TOKEN_STATUS_DISABLED) {
      return {kind: 'invalid', reason: 'disabled'};
    }
    if (token.status === TOKEN_STATUS_EXPIRED) {
      return {kind: 'invalid', reason: 'expired'};
    }
    if (token.status === TOKEN_STATUS_EXHAUSTED) {
      return {kind: 'invalid', reason: 'exhausted'};
    }
    if (token.status !== TOKEN_STATUS_ENABLED) {
      return {kind: 'invalid', reason: 'disabled'};
    }

    const nowSec = this.nowSeconds();
    if (token.expiredTime !== -1 && token.expiredTime < nowSec) {
      try {
        await this.invalidateTokenCacheForMutation(token.key);
        await updateTokenStatusById(this.db, token.id, {
          status: TOKEN_STATUS_EXPIRED,
        });
      } catch {
        // Best-effort status transition; still fail closed!
      }
      return {kind: 'invalid', reason: 'expired'};
    }

    if (!token.unlimitedQuota && token.remainQuota <= 0) {
      try {
        await this.invalidateTokenCacheForMutation(token.key);
        await updateTokenStatusById(this.db, token.id, {
          status: TOKEN_STATUS_EXHAUSTED,
        });
      } catch {
        // Best-effort status transition; still fail closed!
      }
      return {kind: 'invalid', reason: 'exhausted'};
    }

    return {kind: 'ok', token};
  }

  /** Applies an in-place Lua counter adjustment on `token:<hmac>` without invalidating `CacheMAC`. */
  async applyTokenQuotaDelta(
    rawKey: string,
    tokenId: number,
    remainDelta: number,
    usedDelta: number,
    accessedTimeSeconds = 0,
  ): Promise<void> {
    if (!this.valkey || !rawKey) {
      return;
    }
    const cacheKey = deriveTokenCacheKey(this.cryptoSecret, rawKey);
    await this.valkey.eval(
      TOKEN_QUOTA_DELTA_LUA,
      1,
      cacheKey,
      String(Math.trunc(remainDelta)),
      String(Math.trunc(usedDelta)),
      String(Math.trunc(accessedTimeSeconds)),
      String(tokenId),
    );
  }
}
