import {and, eq, gte, isNull, lte, sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import {channels} from '../../channel_service/domain/channel.js';
import {tokens} from '../../token_service/domain/token.js';
import {
  deriveTokenCacheKey,
  type TokenCacheManager,
} from '../../token_service/service/token_cache_service.js';
import {users} from '../../user_service/domain/user.js';
import {
  USER_CACHE_SCHEMA_VERSION,
  USER_QUOTA_DELTA_LUA,
  buildUserCacheKeys,
  type AuthCacheManager,
} from '../../user_service/service/auth_cache_service.js';
import {MAX_WALLET_QUOTA, validateWalletQuota} from '../domain/quota_math.js';
import {
  BatchUpdateType,
  type BatchUpdateManager,
} from '../service/batch_update_service.js';

/**
 * Atomic Valkey Lua reservation script for `user:<id>` (`new-api/model/quota_reserve.go:userQuotaReserveScript`).
 * Verifies `Id`, `CacheSchema == 2`, and `HEXISTS Quota` before checking `Quota >= amount` and running `HINCRBY`.
 * `AuthCacheManager`'s `CacheMAC` remains valid because `Quota` is zeroed when computing `CacheMAC`.
 */
export const USER_QUOTA_RESERVE_LUA = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or tonumber(redis.call('HGET', KEYS[1], 'CacheSchema') or '0') ~= tonumber(ARGV[3])
  or redis.call('HEXISTS', KEYS[1], 'Quota') == 0 then
  return -1
end
local quota = tonumber(redis.call('HGET', KEYS[1], 'Quota'))
if quota == nil or quota < tonumber(ARGV[1]) then
  return 0
end
redis.call('HINCRBY', KEYS[1], 'Quota', -tonumber(ARGV[1]))
return 1`;

/**
 * Atomic 3-field Valkey Lua reservation script for `token:<hmac>` (`new-api/model/quota_reserve.go:tokenQuotaReserveScript`).
 * Updates `RemainQuota -amount`, `UsedQuota +amount`, and `AccessedTime = now` in one atomic script.
 * `TokenCacheManager`'s `CacheMAC` remains valid because all 3 volatile fields are zeroed in `CacheMAC`.
 */
export const TOKEN_QUOTA_RESERVE_LUA = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or redis.call('HEXISTS', KEYS[1], 'RemainQuota') == 0
  or redis.call('HEXISTS', KEYS[1], 'UsedQuota') == 0 then
  return -1
end
local remain = tonumber(redis.call('HGET', KEYS[1], 'RemainQuota'))
if remain == nil or remain < tonumber(ARGV[1]) then
  return 0
end
redis.call('HINCRBY', KEYS[1], 'RemainQuota', -tonumber(ARGV[1]))
redis.call('HINCRBY', KEYS[1], 'UsedQuota', tonumber(ARGV[1]))
redis.call('HSET', KEYS[1], 'AccessedTime', ARGV[3])
return 1`;

/**
 * Guarded 3-field Valkey Lua delta script for `token:<hmac>` (`new-api/model/quota_reserve.go:tokenQuotaDeltaScript`).
 */
export const TOKEN_QUOTA_DELTA_RESERVE_LUA = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or redis.call('HEXISTS', KEYS[1], 'RemainQuota') == 0
  or redis.call('HEXISTS', KEYS[1], 'UsedQuota') == 0 then
  return -1
end
redis.call('HINCRBY', KEYS[1], 'RemainQuota', tonumber(ARGV[1]))
redis.call('HINCRBY', KEYS[1], 'UsedQuota', -tonumber(ARGV[1]))
redis.call('HSET', KEYS[1], 'AccessedTime', ARGV[3])
return 1`;

type CacheQuotaResult = 'insufficient' | 'ok' | 'miss';

function decodeLuaQuotaResult(raw: unknown): CacheQuotaResult {
  const num = Number(raw);
  if (num === 1) {
    return 'ok';
  }
  if (num === 0) {
    return 'insufficient';
  }
  return 'miss';
}

/** Error thrown when crediting a wallet would exceed `MAX_WALLET_QUOTA`. */
export class WalletQuotaLimitExceededError extends Error {
  constructor() {
    super(`wallet quota exceeds ${MAX_WALLET_QUOTA}`);
    this.name = 'WalletQuotaLimitExceededError';
  }
}

/** Dependencies for `QuotaAccountingStore`. */
export interface QuotaAccountingStoreDeps {
  readonly db: DatabaseClient;
  readonly valkey?: ValkeyClientLike;
  readonly cryptoSecret: string;
  readonly authCache: AuthCacheManager;
  readonly tokenCache: TokenCacheManager;
  readonly batchUpdateManager?: BatchUpdateManager;
  readonly nowSeconds?: () => number;
  readonly onLog?: (line: string) => void;
}

/**
 * Atomic quota reservation, settlement, refund, and accounting store (`new-api/model/quota_reserve.go`, `user.go`, `token.go`).
 * Coordinates Valkey Lua reservations with compensating rollbacks, PostgreSQL conditional row-locked fallback (`WHERE quota >= amount`),
 * and optional `BatchUpdateManager` persistence.
 */
export class QuotaAccountingStore {
  private readonly nowSeconds: () => number;

  constructor(private readonly deps: QuotaAccountingStoreDeps) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private get batchEnabled(): boolean {
    return Boolean(this.deps.batchUpdateManager?.enabled);
  }

  /** Reads the user's current wallet quota (consulting signed Valkey cache first unless `bypassCache` is true). */
  async getUserQuota(userId: number, bypassCache = false): Promise<number> {
    if (!bypassCache && this.deps.valkey) {
      const cached = await this.deps.authCache.getUserCache(userId);
      if (cached) {
        return cached.quota;
      }
    }
    const rows = await this.deps.db
      .select({quota: users.quota})
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    const row = rows[0];
    if (!row) {
      throw new Error(`user ${userId} does not exist`);
    }
    return row.quota;
  }

  private async cacheTryReserveUserQuota(
    userId: number,
    amount: number,
  ): Promise<CacheQuotaResult> {
    if (!this.deps.valkey) {
      return 'miss';
    }
    const {userKey} = buildUserCacheKeys(userId);
    const raw = await this.deps.valkey.eval(
      USER_QUOTA_RESERVE_LUA,
      1,
      userKey,
      String(Math.trunc(amount)),
      String(userId),
      String(USER_CACHE_SCHEMA_VERSION),
    );
    return decodeLuaQuotaResult(raw);
  }

  private async cacheApplyUserQuotaDelta(
    userId: number,
    delta: number,
  ): Promise<CacheQuotaResult> {
    if (!this.deps.valkey) {
      return 'miss';
    }
    const {userKey} = buildUserCacheKeys(userId);
    const raw = await this.deps.valkey.eval(
      USER_QUOTA_DELTA_LUA,
      1,
      userKey,
      String(Math.trunc(delta)),
      String(userId),
      String(USER_CACHE_SCHEMA_VERSION),
    );
    return decodeLuaQuotaResult(raw);
  }

  private async cacheTryReserveTokenQuota(
    tokenId: number,
    rawKey: string,
    amount: number,
  ): Promise<CacheQuotaResult> {
    if (!this.deps.valkey || !rawKey) {
      return 'miss';
    }
    const cacheKey = deriveTokenCacheKey(this.deps.cryptoSecret, rawKey);
    const raw = await this.deps.valkey.eval(
      TOKEN_QUOTA_RESERVE_LUA,
      1,
      cacheKey,
      String(Math.trunc(amount)),
      String(tokenId),
      String(this.nowSeconds()),
    );
    return decodeLuaQuotaResult(raw);
  }

  private async cacheApplyTokenQuotaDelta(
    tokenId: number,
    rawKey: string,
    delta: number,
  ): Promise<CacheQuotaResult> {
    if (!this.deps.valkey || !rawKey) {
      return 'miss';
    }
    const cacheKey = deriveTokenCacheKey(this.deps.cryptoSecret, rawKey);
    const raw = await this.deps.valkey.eval(
      TOKEN_QUOTA_DELTA_RESERVE_LUA,
      1,
      cacheKey,
      String(Math.trunc(delta)),
      String(tokenId),
      String(this.nowSeconds()),
    );
    return decodeLuaQuotaResult(raw);
  }

  private async persistUserQuotaDelta(
    userId: number,
    delta: number,
  ): Promise<void> {
    if (this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.UserQuota,
        userId,
        delta,
      );
      return;
    }
    const updated = await this.deps.db
      .update(users)
      .set({
        quota: sql`${users.quota} + ${delta}`,
      })
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .returning({id: users.id});
    if (updated.length !== 1) {
      throw new Error(`user ${userId} record not found`);
    }
  }

  private async persistTokenQuotaDelta(
    tokenId: number,
    delta: number,
  ): Promise<void> {
    if (this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.TokenQuota,
        tokenId,
        delta,
      );
      return;
    }
    const nowSec = this.nowSeconds();
    const updated = await this.deps.db
      .update(tokens)
      .set({
        remainQuota: sql`${tokens.remainQuota} + ${delta}`,
        usedQuota: sql`${tokens.usedQuota} - ${delta}`,
        accessedTime: nowSec,
      })
      .where(and(eq(tokens.id, tokenId), isNull(tokens.deletedAt)))
      .returning({id: tokens.id});
    if (updated.length !== 1) {
      throw new Error(`token ${tokenId} record not found`);
    }
  }

  private async reserveUserQuotaDb(
    userId: number,
    quota: number,
  ): Promise<boolean> {
    const updated = await this.deps.db
      .update(users)
      .set({
        quota: sql`${users.quota} - ${quota}`,
      })
      .where(
        and(
          eq(users.id, userId),
          isNull(users.deletedAt),
          gte(users.quota, quota),
        ),
      )
      .returning({id: users.id});

    if (updated.length === 1) {
      if (!this.deps.valkey) {
        await this.deps.authCache.applyUserQuotaDelta(userId, -quota);
      }
      return true;
    }
    return false;
  }

  private async reserveTokenQuotaDb(
    tokenId: number,
    quota: number,
  ): Promise<boolean> {
    const nowSec = this.nowSeconds();
    const updated = await this.deps.db
      .update(tokens)
      .set({
        remainQuota: sql`${tokens.remainQuota} - ${quota}`,
        usedQuota: sql`${tokens.usedQuota} + ${quota}`,
        accessedTime: nowSec,
      })
      .where(
        and(
          eq(tokens.id, tokenId),
          isNull(tokens.deletedAt),
          gte(tokens.remainQuota, quota),
        ),
      )
      .returning({id: tokens.id});
    return updated.length === 1;
  }

  /**
   * Atomically checks and deducts `quota` from a user's wallet (`TryReserveUserQuota`).
   * Never oversells under concurrent contention in either Valkey or PostgreSQL-only mode.
   */
  async tryReserveUserQuota(userId: number, quota: number): Promise<boolean> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0) {
      return true;
    }
    if (!this.deps.valkey) {
      return this.reserveUserQuotaDb(userId, quota);
    }

    let result: CacheQuotaResult = 'miss';
    let cacheErr: unknown = null;
    try {
      result = await this.cacheTryReserveUserQuota(userId, quota);
      if (result === 'miss') {
        const hydrated = await this.deps.authCache.getUserCache(userId);
        if (hydrated) {
          result = await this.cacheTryReserveUserQuota(userId, quota);
        }
      }
    } catch (err) {
      cacheErr = err;
    }

    if (cacheErr !== null || result === 'miss') {
      if (cacheErr !== null) {
        this.deps.onLog?.(
          `[SYS] user quota cache reserve unavailable, falling back to database: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`,
        );
      }
      return this.reserveUserQuotaDb(userId, quota);
    }

    if (result === 'insufficient') {
      return false;
    }

    try {
      await this.persistUserQuotaDelta(userId, -quota);
      return true;
    } catch (persistErr) {
      try {
        const compensated = await this.cacheApplyUserQuotaDelta(userId, quota);
        if (compensated !== 'ok') {
          this.deps.onLog?.(
            `[SYS_ERR] failed to compensate reserved user quota: result=${compensated}`,
          );
        }
      } catch (compErr) {
        this.deps.onLog?.(
          `[SYS_ERR] failed to compensate reserved user quota: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
        );
      }
      throw persistErr;
    }
  }

  /**
   * Atomically checks and deducts `quota` from a token (`TryReserveTokenQuota`).
   * Unlimited tokens skip the balance check while still updating `RemainQuota`/`UsedQuota`/`AccessedTime`.
   */
  async tryReserveTokenQuota(
    tokenId: number,
    rawKey: string,
    quota: number,
    unlimited: boolean,
  ): Promise<boolean> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0) {
      return true;
    }
    if (unlimited) {
      await this.decreaseTokenQuota(tokenId, rawKey, quota);
      return true;
    }
    if (!this.deps.valkey) {
      return this.reserveTokenQuotaDb(tokenId, quota);
    }

    let result: CacheQuotaResult = 'miss';
    let cacheErr: unknown = null;
    try {
      result = await this.cacheTryReserveTokenQuota(tokenId, rawKey, quota);
      if (result === 'miss') {
        const dbTok = await this.deps.tokenCache.getTokenByKey(rawKey, true);
        if (dbTok) {
          await this.deps.tokenCache.cacheInitToken(dbTok);
          result = await this.cacheTryReserveTokenQuota(tokenId, rawKey, quota);
        }
      }
    } catch (err) {
      cacheErr = err;
    }

    if (cacheErr !== null || result === 'miss') {
      if (cacheErr !== null) {
        this.deps.onLog?.(
          `[SYS] token quota cache reserve unavailable, falling back to database: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`,
        );
      }
      return this.reserveTokenQuotaDb(tokenId, quota);
    }

    if (result === 'insufficient') {
      return false;
    }

    try {
      await this.persistTokenQuotaDelta(tokenId, -quota);
      return true;
    } catch (persistErr) {
      try {
        const compensated = await this.cacheApplyTokenQuotaDelta(
          tokenId,
          rawKey,
          quota,
        );
        if (compensated !== 'ok') {
          this.deps.onLog?.(
            `[SYS_ERR] failed to compensate reserved token quota: result=${compensated}`,
          );
        }
      } catch (compErr) {
        this.deps.onLog?.(
          `[SYS_ERR] failed to compensate reserved token quota: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
        );
      }
      throw persistErr;
    }
  }

  /** Increases a user's wallet quota with `MAX_WALLET_QUOTA` ceiling guard (`IncreaseUserQuota`). */
  async increaseUserQuota(
    userId: number,
    quota: number,
    directDb = false,
  ): Promise<void> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0) {
      return;
    }
    validateWalletQuota(quota);

    if (!directDb && this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.UserQuota,
        userId,
        quota,
      );
      await this.deps.authCache
        .applyUserQuotaDelta(userId, quota)
        .catch((err) => {
          this.deps.onLog?.(
            `[SYS] failed to increase user quota in cache: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      return;
    }

    const updated = await this.deps.db
      .update(users)
      .set({
        quota: sql`${users.quota} + ${quota}`,
      })
      .where(
        and(
          eq(users.id, userId),
          isNull(users.deletedAt),
          lte(users.quota, MAX_WALLET_QUOTA - quota),
        ),
      )
      .returning({id: users.id});

    if (updated.length !== 1) {
      const existing = await this.deps.db
        .select({id: users.id})
        .from(users)
        .where(and(eq(users.id, userId), isNull(users.deletedAt)))
        .limit(1);
      if (existing.length === 0) {
        throw new Error(`user ${userId} record not found`);
      }
      throw new WalletQuotaLimitExceededError();
    }

    await this.deps.authCache
      .applyUserQuotaDelta(userId, quota)
      .catch((err) => {
        this.deps.onLog?.(
          `[SYS] failed to increase user quota in cache: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /** Decreases a user's wallet quota unconditionally (`DecreaseUserQuota`, allowing post-settle overdraft). */
  async decreaseUserQuota(
    userId: number,
    quota: number,
    directDb = false,
  ): Promise<void> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0) {
      return;
    }

    await this.deps.authCache
      .applyUserQuotaDelta(userId, -quota)
      .catch((err) => {
        this.deps.onLog?.(
          `[SYS] failed to decrease user quota in cache: ${err instanceof Error ? err.message : String(err)}`,
        );
      });

    if (!directDb && this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.UserQuota,
        userId,
        -quota,
      );
      return;
    }

    await this.deps.db
      .update(users)
      .set({
        quota: sql`${users.quota} - ${quota}`,
      })
      .where(and(eq(users.id, userId), isNull(users.deletedAt)));
  }

  /** Refunds/increases a token's remaining quota and decrements its `used_quota` (`IncreaseTokenQuota`). */
  async increaseTokenQuota(
    tokenId: number,
    rawKey: string,
    quota: number,
  ): Promise<void> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0 || tokenId <= 0) {
      return;
    }
    if (this.deps.valkey && rawKey) {
      await this.cacheApplyTokenQuotaDelta(tokenId, rawKey, quota).catch(
        (err) => {
          this.deps.onLog?.(
            `[SYS] failed to increase token quota in cache: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
    }
    if (this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.TokenQuota,
        tokenId,
        quota,
      );
      return;
    }
    const nowSec = this.nowSeconds();
    await this.deps.db
      .update(tokens)
      .set({
        remainQuota: sql`${tokens.remainQuota} + ${quota}`,
        usedQuota: sql`${tokens.usedQuota} - ${quota}`,
        accessedTime: nowSec,
      })
      .where(and(eq(tokens.id, tokenId), isNull(tokens.deletedAt)));
  }

  /** Decreases a token's remaining quota and increments its `used_quota` (`DecreaseTokenQuota`). */
  async decreaseTokenQuota(
    tokenId: number,
    rawKey: string,
    quota: number,
  ): Promise<void> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0 || tokenId <= 0) {
      return;
    }
    if (this.deps.valkey && rawKey) {
      await this.cacheApplyTokenQuotaDelta(tokenId, rawKey, -quota).catch(
        (err) => {
          this.deps.onLog?.(
            `[SYS] failed to decrease token quota in cache: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
    }
    if (this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.TokenQuota,
        tokenId,
        -quota,
      );
      return;
    }
    const nowSec = this.nowSeconds();
    await this.deps.db
      .update(tokens)
      .set({
        remainQuota: sql`${tokens.remainQuota} - ${quota}`,
        usedQuota: sql`${tokens.usedQuota} + ${quota}`,
        accessedTime: nowSec,
      })
      .where(and(eq(tokens.id, tokenId), isNull(tokens.deletedAt)));
  }

  /** Increments `users.used_quota` and `users.request_count` (`UpdateUserUsedQuotaAndRequestCount`). */
  async updateUserUsedQuotaAndRequestCount(
    userId: number,
    quota: number,
  ): Promise<void> {
    if (userId <= 0) {
      return;
    }
    if (this.batchEnabled && this.deps.batchUpdateManager) {
      if (quota !== 0) {
        this.deps.batchUpdateManager.addRecord(
          BatchUpdateType.UsedQuota,
          userId,
          quota,
        );
      }
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.RequestCount,
        userId,
        1,
      );
      return;
    }
    await this.deps.db
      .update(users)
      .set({
        usedQuota: sql`${users.usedQuota} + ${quota}`,
        requestCount: sql`${users.requestCount} + 1`,
      })
      .where(and(eq(users.id, userId), isNull(users.deletedAt)));
  }

  /** Increments `channels.used_quota` (`UpdateChannelUsedQuota`). */
  async updateChannelUsedQuota(
    channelId: number,
    quota: number,
  ): Promise<void> {
    if (channelId <= 0 || quota === 0) {
      return;
    }
    if (this.batchEnabled && this.deps.batchUpdateManager) {
      this.deps.batchUpdateManager.addRecord(
        BatchUpdateType.ChannelUsedQuota,
        channelId,
        quota,
      );
      return;
    }
    await this.deps.db
      .update(channels)
      .set({
        usedQuota: sql`${channels.usedQuota} + ${quota}`,
      })
      .where(eq(channels.id, channelId));
  }
}
