import * as crypto from 'node:crypto';

import type {
  DatabaseClient,
  DatabaseTransaction,
} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import {
  parseUserSetting,
  serializeUserSetting,
  type UserRow,
  type UserSettingJson,
} from '../domain/user.js';
import type {UserSessionRow} from '../domain/user_session.js';
import {
  findUserById,
  incrementUserAuthVersionInTx,
} from '../repository/user_repository.js';
import {
  confirmUserSessionActiveSnapshot,
  findUserSessionBySid,
} from '../repository/user_session_repository.js';

/** Schema version for signed Valkey `user:<id>` hashes (`Quota` excluded from MAC). */
export const USER_CACHE_SCHEMA_VERSION = 2;

/** Schema version for signed Valkey `auth:session:<hmac>` hashes. */
export const USER_SESSION_CACHE_SCHEMA_VERSION = 1;

/** Error thrown when a restrictive user auth update is in-flight (`fence/version > incoming`). */
export class UserAuthCachePendingError extends Error {
  constructor(message = 'User authentication cache update is pending') {
    super(message);
    this.name = 'UserAuthCachePendingError';
  }
}

/** Error thrown when a cached or persisted session is revoked, revoking, or expired. */
export class UserSessionInactiveError extends Error {
  constructor(message = 'User session is inactive or revoked') {
    super(message);
    this.name = 'UserSessionInactiveError';
  }
}

/** Signed user snapshot stored in Valkey (`user:<id>`) and in-process fallback cache. */
export interface CachedUserSnapshot {
  readonly id: number;
  readonly username: string;
  readonly email: string;
  readonly group: string;
  readonly role: number;
  readonly status: number;
  readonly quota: number;
  readonly setting: string;
  readonly parsedSetting: UserSettingJson;
  readonly authVersion: number;
}

/** Runtime status of a session cache entry (`revoking` exists only as a cache tombstone). */
export type SessionCacheStatus = 'active' | 'revoking' | 'revoked';

/** Signed session snapshot stored in Valkey (`auth:session:<hmac>`) and in-process fallback cache. */
export interface CachedSessionSnapshot {
  readonly sid: string;
  readonly userId: number;
  readonly version: number;
  readonly userAuthVersion: number;
  readonly status: SessionCacheStatus;
  readonly loginMethod: string;
  readonly ip: string;
  readonly userAgent: string;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number;
  readonly revokedReason: string;
}

/**
 * Lua CAS write for `user:<id>` with 3-key version fencing (`{user:<id>}` cluster hash tag):
 * `KEYS = [user:<id>, auth:user:fence:{user:<id>}, auth:user:version:{user:<id>}]`
 */
export const WRITE_USER_CACHE_LUA = `
local incoming = tonumber(ARGV[1])
local pending = tonumber(redis.call('GET', KEYS[2]) or '0')
local committed = tonumber(redis.call('GET', KEYS[3]) or '0')
local current = tonumber(redis.call('HGET', KEYS[1], 'AuthVersion') or '0')
if pending > incoming or committed > incoming or current > incoming then
  return 0
end
if committed < incoming then
  redis.call('SET', KEYS[3], ARGV[1])
end
if pending > 0 and pending <= incoming then
  redis.call('DEL', KEYS[2])
end
if ARGV[10] == '0' and redis.call('EXISTS', KEYS[1]) == 0 then
  return 1
end
redis.call('HSET', KEYS[1],
  'Id', ARGV[2], 'Group', ARGV[3], 'Email', ARGV[4],
  'Status', ARGV[5], 'Role', ARGV[6], 'Username', ARGV[7],
  'Setting', ARGV[8], 'AuthVersion', ARGV[1], 'CacheSchema', ARGV[9],
  'CacheExpiresAt', ARGV[13], 'CacheMAC', ARGV[14])
if ARGV[10] == '1' and not string.match(redis.call('HGET', KEYS[1], 'Quota') or '', '^-?%d+$') then
  redis.call('HSET', KEYS[1], 'Quota', ARGV[11])
end
redis.call('EXPIRE', KEYS[1], ARGV[12])
return 1
`;

/** Lua script for setting or extending the pending version fence `auth:user:fence:{user:<id>}`. */
export const SET_USER_AUTH_VERSION_FENCE_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local incoming = tonumber(ARGV[1])
if current < incoming then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
elseif current == incoming then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
elseif redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

/** Lua script for publishing the permanent monotonic `auth:user:version:{user:<id>}` floor. */
export const PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA = `
local incoming = tonumber(ARGV[1])
local committed = tonumber(redis.call('GET', KEYS[1]) or '0')
local pending = tonumber(redis.call('GET', KEYS[2]) or '0')
if committed < incoming then
  redis.call('SET', KEYS[1], ARGV[1])
end
if pending > 0 and pending <= incoming then
  redis.call('DEL', KEYS[2])
end
return 1
`;

/**
 * Guarded in-place `HINCRBY` for `user:<id>.Quota` (`CacheMAC` stays valid because `Quota` is zeroed in MAC).
 */
export const USER_QUOTA_DELTA_LUA = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or tonumber(redis.call('HGET', KEYS[1], 'CacheSchema') or '0') ~= tonumber(ARGV[3])
  or redis.call('HEXISTS', KEYS[1], 'Quota') == 0 then
  return -1
end
redis.call('HINCRBY', KEYS[1], 'Quota', ARGV[1])
return 1
`;

/**
 * Lua CAS write for `auth:session:<hmac>`:
 * refuses `'active'` writes once `'revoking'` or `'revoked'` is set, refuses stale `Version`,
 * and uses `PEXPIREAT` for active snapshots vs `PEXPIRE` for deny tombstones.
 */
export const WRITE_USER_SESSION_CACHE_LUA = `
local current_status = redis.call('HGET', KEYS[1], 'Status')
local current_version = tonumber(redis.call('HGET', KEYS[1], 'Version') or '0')
if ARGV[5] == 'active' and (current_status == 'revoking' or current_status == 'revoked') then
  return 0
end
if current_version > tonumber(ARGV[3]) then
  return 0
end
redis.call('HSET', KEYS[1],
  'SID', ARGV[1], 'UserID', ARGV[2], 'Version', ARGV[3],
  'UserAuthVersion', ARGV[4], 'Status', ARGV[5],
  'LoginMethod', ARGV[6], 'IP', ARGV[7], 'UserAgent', ARGV[8],
  'CreatedAt', ARGV[9], 'LastActiveAt', ARGV[10], 'ExpiresAt', ARGV[11],
  'RevokedAt', ARGV[12], 'RevokedReason', ARGV[13], 'CacheSchema', ARGV[14],
  'CacheExpiresAt', ARGV[16], 'CacheMAC', ARGV[17])
if ARGV[5] == 'active' then
  redis.call('PEXPIREAT', KEYS[1], ARGV[15])
else
  redis.call('PEXPIRE', KEYS[1], ARGV[15])
end
return 1
`;

/** Computes `HMAC("auth-cache-v1:" + CRYPTO_SECRET, key + "\x00" + payload)` in lowercase hex. */
export function computeAuthCacheMac(
  cryptoSecret: string,
  cacheKey: string,
  payloadJson: string,
): string {
  return crypto
    .createHmac('sha256', `auth-cache-v1:${cryptoSecret}`)
    .update(`${cacheKey}\x00${payloadJson}`, 'utf8')
    .digest('hex');
}

/** Derives the Valkey key `auth:session:<HMAC("user-session-cache-v1:" + SESSION_SECRET, sid)>`. */
export function deriveUserSessionCacheKey(
  sessionSecret: string,
  sid: string,
): string {
  const digest = crypto
    .createHmac('sha256', `user-session-cache-v1:${sessionSecret}`)
    .update(sid, 'utf8')
    .digest('hex');
  return `auth:session:${digest}`;
}

/** Cluster hash-tagged Valkey keys for 3-key user version fencing. */
export function buildUserCacheKeys(userId: number): {
  readonly userKey: string;
  readonly fenceKey: string;
  readonly versionKey: string;
} {
  const tag = `{user:${userId}}`;
  return {
    userKey: `user:${userId}`,
    fenceKey: `auth:user:fence:${tag}`,
    versionKey: `auth:user:version:${tag}`,
  };
}

/**
 * Computes `CacheMAC` for `user:<id>`, deliberately zeroing the volatile `Quota` field
 * so in-place Valkey Lua `HINCRBY` deductions never break signature verification.
 */
export function computeUserCacheMac(params: {
  cryptoSecret: string;
  userKey: string;
  id: number;
  group: string;
  email: string;
  status: number;
  role: number;
  username: string;
  setting: string;
  authVersion: number;
  cacheExpiresAtMs: number;
}): string {
  const canonicalPayload = JSON.stringify({
    User: {
      Id: params.id,
      Group: params.group,
      Email: params.email,
      Quota: 0,
      Status: params.status,
      Role: params.role,
      Username: params.username,
      Setting: params.setting,
    },
    AuthVersion: params.authVersion,
    CacheSchema: USER_CACHE_SCHEMA_VERSION,
    CacheExpiresAt: params.cacheExpiresAtMs,
  });
  return computeAuthCacheMac(
    params.cryptoSecret,
    params.userKey,
    canonicalPayload,
  );
}

/** Computes `CacheMAC` for `auth:session:<hmac>` (`CacheSchema = 1`). */
export function computeSessionCacheMac(params: {
  cryptoSecret: string;
  sessionKey: string;
  entry: CachedSessionSnapshot;
  cacheExpiresAtMs: number;
}): string {
  const canonicalPayload = JSON.stringify({
    SID: params.entry.sid,
    UserID: params.entry.userId,
    Version: params.entry.version,
    UserAuthVersion: params.entry.userAuthVersion,
    Status: params.entry.status,
    LoginMethod: params.entry.loginMethod,
    IP: params.entry.ip,
    UserAgent: params.entry.userAgent,
    CreatedAt: params.entry.createdAt,
    LastActiveAt: params.entry.lastActiveAt,
    ExpiresAt: params.entry.expiresAt,
    RevokedAt: params.entry.revokedAt,
    RevokedReason: params.entry.revokedReason,
    CacheSchema: USER_SESSION_CACHE_SCHEMA_VERSION,
    CacheExpiresAt: params.cacheExpiresAtMs,
  });
  return computeAuthCacheMac(
    params.cryptoSecret,
    params.sessionKey,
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

function toCachedUserSnapshot(row: UserRow): CachedUserSnapshot {
  const serializedSetting = serializeUserSetting(row.setting);
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    group: row.group,
    role: row.role,
    status: row.status,
    quota: row.quota,
    setting: serializedSetting,
    parsedSetting: parseUserSetting(row.setting),
    authVersion: row.authVersion,
  };
}

function toCachedSessionSnapshot(
  row: UserSessionRow,
  overrideStatus?: SessionCacheStatus,
  overrideRevokedAt?: number,
  overrideRevokedReason?: string,
): CachedSessionSnapshot {
  return {
    sid: row.sid,
    userId: row.userId,
    version: row.version,
    userAuthVersion: row.userAuthVersion,
    status: overrideStatus ?? (row.status === 'active' ? 'active' : 'revoked'),
    loginMethod: row.loginMethod,
    ip: row.ip,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    lastActiveAt: row.lastActiveAt,
    expiresAt: row.expiresAt,
    revokedAt: overrideRevokedAt ?? row.revokedAt,
    revokedReason: overrideRevokedReason ?? row.revokedReason,
  };
}

interface LocalUserCacheEntry {
  snapshot: CachedUserSnapshot;
  expiresAtMs: number;
  mac: string;
}

interface LocalSessionCacheEntry {
  snapshot: CachedSessionSnapshot;
  expiresAtMs: number;
  mac: string;
}

/**
 * Coordinates signed `CacheMAC` verification, 3-key `{user:<id>}` version fencing,
 * volatile `Quota` exclusion, and session observation-deadline / tombstone caching.
 */
export class AuthCacheManager {
  private readonly db: DatabaseClient;
  private readonly valkey?: ValkeyClientLike;
  private readonly sessionSecret: string;
  private readonly cryptoSecret: string;
  private readonly syncFrequencySeconds: number;
  private readonly memoryCacheEnabled: boolean;
  private readonly nowMs: () => number;

  // In-process fenced state used only when `valkey` is not configured and `memoryCacheEnabled` is true.
  private readonly localUsers = new Map<number, LocalUserCacheEntry>();
  private readonly localUserFences = new Map<
    number,
    {version: number; expiresAtMs: number}
  >();
  private readonly localUserVersions = new Map<number, number>();
  private readonly localSessions = new Map<string, LocalSessionCacheEntry>();

  constructor(deps: {
    db: DatabaseClient;
    valkey?: ValkeyClientLike;
    sessionSecret: string;
    cryptoSecret: string;
    syncFrequencySeconds: number;
    memoryCacheEnabled?: boolean;
    nowMs?: () => number;
  }) {
    this.db = deps.db;
    this.valkey = deps.valkey;
    this.sessionSecret = deps.sessionSecret;
    this.cryptoSecret = deps.cryptoSecret;
    this.syncFrequencySeconds =
      deps.syncFrequencySeconds > 0 ? deps.syncFrequencySeconds : 60;
    this.memoryCacheEnabled = deps.memoryCacheEnabled ?? Boolean(deps.valkey);
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  private userCacheTtlSeconds(): number {
    return this.syncFrequencySeconds;
  }

  private userFenceTtlSeconds(): number {
    const ttl = this.userCacheTtlSeconds();
    return ttl + Math.max(ttl, 60);
  }

  private async getUserAuthVersionFloor(userId: number): Promise<number> {
    if (this.valkey) {
      const {fenceKey, versionKey} = buildUserCacheKeys(userId);
      const [fenceRaw, committedRaw] = await this.valkey.mget(
        fenceKey,
        versionKey,
      );
      const fence = Number(fenceRaw ?? '0');
      const committed = Number(committedRaw ?? '0');
      return Math.max(
        Number.isFinite(fence) ? fence : 0,
        Number.isFinite(committed) ? committed : 0,
      );
    }

    if (this.memoryCacheEnabled) {
      const now = this.nowMs();
      const fenceEntry = this.localUserFences.get(userId);
      let fence = 0;
      if (fenceEntry) {
        if (fenceEntry.expiresAtMs > now) {
          fence = fenceEntry.version;
        } else {
          this.localUserFences.delete(userId);
        }
      }
      const committed = this.localUserVersions.get(userId) ?? 0;
      return Math.max(fence, committed);
    }

    return 0;
  }

  /** Publishes a pending version fence before committing a restrictive `auth_version` increment. */
  async setUserAuthVersionFence(
    userId: number,
    nextAuthVersion: number,
  ): Promise<void> {
    const fenceTtlSec = this.userFenceTtlSeconds();
    if (this.valkey) {
      const {fenceKey} = buildUserCacheKeys(userId);
      await this.valkey.eval(
        SET_USER_AUTH_VERSION_FENCE_LUA,
        1,
        fenceKey,
        String(nextAuthVersion),
        String(fenceTtlSec),
      );
      return;
    }

    if (this.memoryCacheEnabled) {
      const existing = this.localUserFences.get(userId);
      const expiresAtMs = this.nowMs() + fenceTtlSec * 1000;
      if (!existing || existing.version <= nextAuthVersion) {
        this.localUserFences.set(userId, {
          version: nextAuthVersion,
          expiresAtMs,
        });
      }
    }
  }

  /**
   * Increments `users.auth_version` inside `tx` and immediately sets the Valkey pending fence
   * so concurrent cache refills cannot write back an older `auth_version` snapshot.
   */
  async incrementUserAuthVersionWithFenceInTx(
    tx: DatabaseTransaction,
    userId: number,
  ): Promise<number> {
    const nextAuthVersion = await incrementUserAuthVersionInTx(tx, userId);
    await this.setUserAuthVersionFence(userId, nextAuthVersion);
    return nextAuthVersion;
  }

  /** Publishes the permanent monotonic `auth:user:version:{user:<id>}` floor and clears satisfied fences. */
  async publishCommittedUserAuthVersion(
    userId: number,
    authVersion: number,
  ): Promise<void> {
    if (this.valkey) {
      const {versionKey, fenceKey} = buildUserCacheKeys(userId);
      await this.valkey.eval(
        PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA,
        2,
        versionKey,
        fenceKey,
        String(authVersion),
      );
      return;
    }

    if (this.memoryCacheEnabled) {
      const committed = this.localUserVersions.get(userId) ?? 0;
      if (committed < authVersion) {
        this.localUserVersions.set(userId, authVersion);
      }
      const fence = this.localUserFences.get(userId);
      if (fence && fence.version <= authVersion) {
        this.localUserFences.delete(userId);
      }
    }
  }

  /** Deletes `user:<id>` from cache while preserving the permanent monotonic version key. */
  async invalidateUserCache(userId: number): Promise<void> {
    if (this.valkey) {
      const {userKey} = buildUserCacheKeys(userId);
      await this.valkey.del(userKey);
      return;
    }
    this.localUsers.delete(userId);
  }

  /** Writes a user snapshot into cache under 3-key version fencing (`includeQuota = false` on profile edits). */
  async writeUserCache(
    snapshot: CachedUserSnapshot,
    includeQuota = true,
  ): Promise<boolean> {
    const now = this.nowMs();
    const ttlSeconds = this.userCacheTtlSeconds();
    const cacheExpiresAtMs = now + ttlSeconds * 1000;
    const {userKey, fenceKey, versionKey} = buildUserCacheKeys(snapshot.id);
    const mac = computeUserCacheMac({
      cryptoSecret: this.cryptoSecret,
      userKey,
      id: snapshot.id,
      group: snapshot.group,
      email: snapshot.email,
      status: snapshot.status,
      role: snapshot.role,
      username: snapshot.username,
      setting: snapshot.setting,
      authVersion: snapshot.authVersion,
      cacheExpiresAtMs,
    });

    if (this.valkey) {
      const result = await this.valkey.eval(
        WRITE_USER_CACHE_LUA,
        3,
        userKey,
        fenceKey,
        versionKey,
        String(snapshot.authVersion),
        String(snapshot.id),
        snapshot.group,
        snapshot.email,
        String(snapshot.status),
        String(snapshot.role),
        snapshot.username,
        snapshot.setting,
        String(USER_CACHE_SCHEMA_VERSION),
        includeQuota ? '1' : '0',
        String(snapshot.quota),
        String(ttlSeconds),
        String(cacheExpiresAtMs),
        mac,
      );
      return Number(result) === 1;
    }

    if (this.memoryCacheEnabled) {
      const floor = await this.getUserAuthVersionFloor(snapshot.id);
      const current = this.localUsers.get(snapshot.id);
      const currentVersion =
        current && current.expiresAtMs > now ? current.snapshot.authVersion : 0;
      if (
        floor > snapshot.authVersion ||
        currentVersion > snapshot.authVersion
      ) {
        return false;
      }
      await this.publishCommittedUserAuthVersion(
        snapshot.id,
        snapshot.authVersion,
      );
      if (!includeQuota && (!current || current.expiresAtMs <= now)) {
        return true;
      }
      const preservedQuota =
        current && current.expiresAtMs > now
          ? current.snapshot.quota
          : snapshot.quota;
      this.localUsers.set(snapshot.id, {
        snapshot: {...snapshot, quota: preservedQuota},
        expiresAtMs: cacheExpiresAtMs,
        mac,
      });
    }

    return true;
  }

  /** Reloads a user row from PostgreSQL and publishes its committed `auth_version` + cache snapshot. */
  async publishUserAuthCache(
    userId: number,
    includeQuota = false,
  ): Promise<void> {
    const row = await findUserById(this.db, userId);
    if (!row) {
      await this.invalidateUserCache(userId);
      return;
    }
    await this.publishCommittedUserAuthVersion(userId, row.authVersion);
    await this.writeUserCache(toCachedUserSnapshot(row), includeQuota);
  }

  /** Applies an atomic quota delta to `user:<id>` without touching `CacheMAC`. */
  async applyUserQuotaDelta(userId: number, delta: number): Promise<void> {
    if (delta === 0) {
      return;
    }
    if (this.valkey) {
      const {userKey} = buildUserCacheKeys(userId);
      await this.valkey.eval(
        USER_QUOTA_DELTA_LUA,
        1,
        userKey,
        String(delta),
        String(userId),
        String(USER_CACHE_SCHEMA_VERSION),
      );
      return;
    }
    const existing = this.localUsers.get(userId);
    if (existing && existing.expiresAtMs > this.nowMs()) {
      existing.snapshot = {
        ...existing.snapshot,
        quota: existing.snapshot.quota + delta,
      };
    }
  }

  /**
   * Resolves a user snapshot from Valkey (verifying `CacheMAC`, `CacheExpiresAt`, and version fences)
   * and fails closed to PostgreSQL on any integrity mismatch or expiry.
   */
  async getUserCache(userId: number): Promise<CachedUserSnapshot | undefined> {
    const now = this.nowMs();

    if (this.valkey) {
      const {userKey} = buildUserCacheKeys(userId);
      const [hash, floor] = await Promise.all([
        this.valkey.hgetall(userKey),
        this.getUserAuthVersionFloor(userId),
      ]);

      if (hash && Object.keys(hash).length > 0) {
        const cachedId = Number(hash.Id ?? '0');
        const schema = Number(hash.CacheSchema ?? '0');
        const authVersion = Number(hash.AuthVersion ?? '0');
        const cacheExpiresAtMs = Number(hash.CacheExpiresAt ?? '0');
        const storedMac = hash.CacheMAC ?? '';

        if (
          cachedId === userId &&
          schema === USER_CACHE_SCHEMA_VERSION &&
          authVersion > 0 &&
          cacheExpiresAtMs > now &&
          storedMac !== ''
        ) {
          const group = hash.Group ?? '';
          const email = hash.Email ?? '';
          const status = Number(hash.Status ?? '0');
          const role = Number(hash.Role ?? '0');
          const username = hash.Username ?? '';
          const setting = hash.Setting ?? '';
          const quota = Number(hash.Quota ?? '0');

          const expectedMac = computeUserCacheMac({
            cryptoSecret: this.cryptoSecret,
            userKey,
            id: cachedId,
            group,
            email,
            status,
            role,
            username,
            setting,
            authVersion,
            cacheExpiresAtMs,
          });

          if (
            timingSafeHexEqual(storedMac, expectedMac) &&
            Number.isSafeInteger(quota)
          ) {
            if (floor > authVersion) {
              throw new UserAuthCachePendingError();
            }
            return {
              id: cachedId,
              username,
              email,
              group,
              role,
              status,
              quota,
              setting,
              parsedSetting: parseUserSetting(setting),
              authVersion,
            };
          }
        }
      }

      // Cache miss, expired signed entry, or failed CacheMAC -> fail closed and reload from PostgreSQL.
      const dbUser = await findUserById(this.db, userId);
      if (!dbUser) {
        return undefined;
      }
      const postReadFloor = await this.getUserAuthVersionFloor(userId);
      if (postReadFloor > dbUser.authVersion) {
        throw new UserAuthCachePendingError();
      }
      const snapshot = toCachedUserSnapshot(dbUser);
      const wrote = await this.writeUserCache(snapshot, true);
      if (!wrote) {
        throw new UserAuthCachePendingError();
      }
      return snapshot;
    }

    if (this.memoryCacheEnabled) {
      const floor = await this.getUserAuthVersionFloor(userId);
      const local = this.localUsers.get(userId);
      if (local && local.expiresAtMs > now) {
        const {userKey} = buildUserCacheKeys(userId);
        const expectedMac = computeUserCacheMac({
          cryptoSecret: this.cryptoSecret,
          userKey,
          id: local.snapshot.id,
          group: local.snapshot.group,
          email: local.snapshot.email,
          status: local.snapshot.status,
          role: local.snapshot.role,
          username: local.snapshot.username,
          setting: local.snapshot.setting,
          authVersion: local.snapshot.authVersion,
          cacheExpiresAtMs: local.expiresAtMs,
        });
        if (timingSafeHexEqual(local.mac, expectedMac)) {
          if (floor > local.snapshot.authVersion) {
            throw new UserAuthCachePendingError();
          }
          return local.snapshot;
        }
        this.localUsers.delete(userId);
      }

      const dbUser = await findUserById(this.db, userId);
      if (!dbUser) {
        return undefined;
      }
      const postFloor = await this.getUserAuthVersionFloor(userId);
      if (postFloor > dbUser.authVersion) {
        throw new UserAuthCachePendingError();
      }
      const snapshot = toCachedUserSnapshot(dbUser);
      const wrote = await this.writeUserCache(snapshot, true);
      if (!wrote) {
        throw new UserAuthCachePendingError();
      }
      return snapshot;
    }

    const dbUser = await findUserById(this.db, userId);
    return dbUser ? toCachedUserSnapshot(dbUser) : undefined;
  }

  /**
   * Writes an active session snapshot bounded by `cacheDeadlineMs` (using `PEXPIREAT`)
   * and re-confirms in PostgreSQL if the observation deadline passed during the write.
   */
  async writeActiveSessionCache(
    row: UserSessionRow,
    cacheDeadlineMs?: number,
  ): Promise<boolean> {
    const now = this.nowMs();
    const sessionExpiryMs = row.expiresAt * 1000;
    const deadlineMs =
      cacheDeadlineMs ?? now + this.syncFrequencySeconds * 1000;
    const cacheExpiresAtMs = Math.min(deadlineMs, sessionExpiryMs);
    if (cacheExpiresAtMs <= now) {
      return confirmUserSessionActiveSnapshot(
        this.db,
        {
          sid: row.sid,
          userId: row.userId,
          version: row.version,
          userAuthVersion: row.userAuthVersion,
        },
        Math.floor(now / 1000),
      );
    }

    const snapshot = toCachedSessionSnapshot(row, 'active');
    const sessionKey = deriveUserSessionCacheKey(this.sessionSecret, row.sid);
    const mac = computeSessionCacheMac({
      cryptoSecret: this.cryptoSecret,
      sessionKey,
      entry: snapshot,
      cacheExpiresAtMs,
    });

    if (this.valkey) {
      const wrote = await this.valkey.eval(
        WRITE_USER_SESSION_CACHE_LUA,
        1,
        sessionKey,
        snapshot.sid,
        String(snapshot.userId),
        String(snapshot.version),
        String(snapshot.userAuthVersion),
        'active',
        snapshot.loginMethod,
        snapshot.ip,
        snapshot.userAgent,
        String(snapshot.createdAt),
        String(snapshot.lastActiveAt),
        String(snapshot.expiresAt),
        String(snapshot.revokedAt),
        snapshot.revokedReason,
        String(USER_SESSION_CACHE_SCHEMA_VERSION),
        String(cacheExpiresAtMs),
        String(cacheExpiresAtMs),
        mac,
      );
      if (Number(wrote) !== 1) {
        return false;
      }
    } else if (this.memoryCacheEnabled) {
      const current = this.localSessions.get(sessionKey);
      if (current && current.expiresAtMs > now) {
        if (
          current.snapshot.status === 'revoking' ||
          current.snapshot.status === 'revoked'
        ) {
          return false;
        }
        if (current.snapshot.version > snapshot.version) {
          return false;
        }
      }
      this.localSessions.set(sessionKey, {
        snapshot,
        expiresAtMs: cacheExpiresAtMs,
        mac,
      });
    }

    const afterWriteMs = this.nowMs();
    if (cacheExpiresAtMs - afterWriteMs < 1) {
      return confirmUserSessionActiveSnapshot(
        this.db,
        {
          sid: row.sid,
          userId: row.userId,
          version: row.version,
          userAuthVersion: row.userAuthVersion,
        },
        Math.floor(afterWriteMs / 1000),
      );
    }
    return true;
  }

  /**
   * Writes a `'revoking'` or `'revoked'` deny tombstone (`min(sessionTTL, SYNC_FREQUENCY)`).
   * Propagates Valkey errors so revocation fails closed before modifying PostgreSQL.
   */
  async writeSessionDenyTombstone(
    row: UserSessionRow,
    status: 'revoking' | 'revoked',
    nowSeconds: number,
    reason: string,
  ): Promise<void> {
    const now = this.nowMs();
    const remainingSessionMs = Math.max(0, row.expiresAt * 1000 - now);
    const maxCacheMs = this.syncFrequencySeconds * 1000;
    const ttlMs = Math.max(
      1_000,
      Math.min(remainingSessionMs || 1_000, maxCacheMs),
    );
    const cacheExpiresAtMs = now + ttlMs;

    const snapshot = toCachedSessionSnapshot(row, status, nowSeconds, reason);
    const sessionKey = deriveUserSessionCacheKey(this.sessionSecret, row.sid);
    const mac = computeSessionCacheMac({
      cryptoSecret: this.cryptoSecret,
      sessionKey,
      entry: snapshot,
      cacheExpiresAtMs,
    });

    if (this.valkey) {
      await this.valkey.eval(
        WRITE_USER_SESSION_CACHE_LUA,
        1,
        sessionKey,
        snapshot.sid,
        String(snapshot.userId),
        String(snapshot.version),
        String(snapshot.userAuthVersion),
        status,
        snapshot.loginMethod,
        snapshot.ip,
        snapshot.userAgent,
        String(snapshot.createdAt),
        String(snapshot.lastActiveAt),
        String(snapshot.expiresAt),
        String(snapshot.revokedAt),
        snapshot.revokedReason,
        String(USER_SESSION_CACHE_SCHEMA_VERSION),
        String(ttlMs),
        String(cacheExpiresAtMs),
        mac,
      );
      return;
    }

    if (this.memoryCacheEnabled) {
      this.localSessions.set(sessionKey, {
        snapshot,
        expiresAtMs: cacheExpiresAtMs,
        mac,
      });
    }
  }

  /**
   * Resolves a session from signed cache or PostgreSQL:
   * - Valid `'revoking'`/`'revoked'` tombstones fail IMMEDIATELY without querying PostgreSQL.
   * - Cache misses record `cacheDeadlineMs` BEFORE querying PostgreSQL and write with `PEXPIREAT`.
   */
  async getUserSessionCached(
    sid: string,
  ): Promise<CachedSessionSnapshot | undefined> {
    const now = this.nowMs();
    const nowSeconds = Math.floor(now / 1000);
    const sessionKey = deriveUserSessionCacheKey(this.sessionSecret, sid);

    if (this.valkey) {
      const hash = await this.valkey.hgetall(sessionKey);
      if (hash && Object.keys(hash).length > 0) {
        const schema = Number(hash.CacheSchema ?? '0');
        const cacheExpiresAtMs = Number(hash.CacheExpiresAt ?? '0');
        const storedMac = hash.CacheMAC ?? '';
        const statusRaw = hash.Status;

        if (
          hash.SID === sid &&
          schema === USER_SESSION_CACHE_SCHEMA_VERSION &&
          cacheExpiresAtMs > now &&
          storedMac !== '' &&
          (statusRaw === 'active' ||
            statusRaw === 'revoking' ||
            statusRaw === 'revoked')
        ) {
          const entry: CachedSessionSnapshot = {
            sid: hash.SID,
            userId: Number(hash.UserID ?? '0'),
            version: Number(hash.Version ?? '0'),
            userAuthVersion: Number(hash.UserAuthVersion ?? '0'),
            status: statusRaw,
            loginMethod: hash.LoginMethod ?? '',
            ip: hash.IP ?? '',
            userAgent: hash.UserAgent ?? '',
            createdAt: Number(hash.CreatedAt ?? '0'),
            lastActiveAt: Number(hash.LastActiveAt ?? '0'),
            expiresAt: Number(hash.ExpiresAt ?? '0'),
            revokedAt: Number(hash.RevokedAt ?? '0'),
            revokedReason: hash.RevokedReason ?? '',
          };
          const expectedMac = computeSessionCacheMac({
            cryptoSecret: this.cryptoSecret,
            sessionKey,
            entry,
            cacheExpiresAtMs,
          });
          if (timingSafeHexEqual(storedMac, expectedMac)) {
            if (
              entry.status !== 'active' ||
              entry.revokedAt !== 0 ||
              entry.expiresAt <= nowSeconds
            ) {
              // Never fall back to PostgreSQL on a signed deny tombstone!
              throw new UserSessionInactiveError();
            }
            return entry;
          }
        }
      }
    } else if (this.memoryCacheEnabled) {
      const local = this.localSessions.get(sessionKey);
      if (local && local.expiresAtMs > now) {
        const expectedMac = computeSessionCacheMac({
          cryptoSecret: this.cryptoSecret,
          sessionKey,
          entry: local.snapshot,
          cacheExpiresAtMs: local.expiresAtMs,
        });
        if (timingSafeHexEqual(local.mac, expectedMac)) {
          if (
            local.snapshot.status !== 'active' ||
            local.snapshot.revokedAt !== 0 ||
            local.snapshot.expiresAt <= nowSeconds
          ) {
            throw new UserSessionInactiveError();
          }
          return local.snapshot;
        }
        this.localSessions.delete(sessionKey);
      }
    }

    // Record observation deadline BEFORE reading PostgreSQL!
    const cacheDeadlineMs = this.nowMs() + this.syncFrequencySeconds * 1000;
    const row = await findUserSessionBySid(this.db, sid);
    if (!row) {
      return undefined;
    }

    if (
      row.status !== 'active' ||
      row.revokedAt !== 0 ||
      row.expiresAt <= nowSeconds
    ) {
      await this.writeSessionDenyTombstone(
        row,
        'revoked',
        row.revokedAt || nowSeconds,
        row.revokedReason || 'inactive',
      );
      throw new UserSessionInactiveError();
    }

    const confirmed = await this.writeActiveSessionCache(row, cacheDeadlineMs);
    if (!confirmed) {
      throw new UserSessionInactiveError();
    }
    return toCachedSessionSnapshot(row, 'active');
  }
}
