import type {
  ValkeyClientLike,
  ValkeyPipelineLike,
} from '../../framework/database/valkey.js';
import {
  PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA,
  SET_USER_AUTH_VERSION_FENCE_LUA,
  USER_QUOTA_DELTA_LUA,
  WRITE_USER_CACHE_LUA,
  WRITE_USER_SESSION_CACHE_LUA,
} from '../../services/user_service/service/auth_cache_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA} from '../../framework/web/rate_limit.js';
import {
  CACHE_INIT_TOKEN_LUA,
  TOKEN_QUOTA_DELTA_LUA,
} from '../../services/token_service/service/token_cache_service.js';
import {
  TOKEN_QUOTA_DELTA_RESERVE_LUA,
  TOKEN_QUOTA_RESERVE_LUA,
  USER_QUOTA_RESERVE_LUA,
} from '../../services/billing_service/repository/quota_reserve_repository.js';
import {NOTIFY_LIMIT_LUA} from '../../services/billing_service/service/notification_service.js';

export {PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA};

/**
 * Deterministic in-memory Valkey simulator that executes all 6 Phase 1 Lua scripts
 * (`WRITE_USER_CACHE_LUA`, `SET_USER_AUTH_VERSION_FENCE_LUA`, `PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA`,
 * `USER_QUOTA_DELTA_LUA`, `WRITE_USER_SESSION_CACHE_LUA`, and `RATE_LIMIT_FIXED_WINDOW_LUA`)
 * with exact TTL / `PEXPIREAT` semantics.
 */
export function RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(
  nowMs: () => number = () => Date.now(),
): {
  client: ValkeyClientLike;
  strings: Map<string, string>;
  hashes: Map<string, Record<string, string>>;
  expiresAtMs: Map<string, number>;
} {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const expiresAtMs = new Map<string, number>();

  const purgeIfExpired = (key: string): void => {
    const exp = expiresAtMs.get(key);
    if (exp !== undefined && exp <= nowMs()) {
      strings.delete(key);
      hashes.delete(key);
      expiresAtMs.delete(key);
    }
  };

  const ttlSecondsOf = (key: string): number => {
    purgeIfExpired(key);
    if (!strings.has(key) && !hashes.has(key)) {
      return -2;
    }
    const exp = expiresAtMs.get(key);
    if (exp === undefined) {
      return -1;
    }
    return Math.max(1, Math.ceil((exp - nowMs()) / 1000));
  };

  const client: ValkeyClientLike = {
    async get(key: string): Promise<string | null> {
      purgeIfExpired(key);
      return strings.get(key) ?? null;
    },
    async mget(...keys: string[]): Promise<Array<string | null>> {
      return keys.map((k) => {
        purgeIfExpired(k);
        return strings.get(k) ?? null;
      });
    },
    async set(
      key: string,
      value: string,
      _px: 'PX',
      ttlMs: number,
    ): Promise<unknown> {
      strings.set(key, value);
      hashes.delete(key);
      expiresAtMs.set(key, nowMs() + ttlMs);
      return 'OK';
    },
    async del(...keys: string[]): Promise<number> {
      let deleted = 0;
      for (const k of keys) {
        const had = strings.delete(k) || hashes.delete(k);
        expiresAtMs.delete(k);
        if (had) {
          deleted += 1;
        }
      }
      return deleted;
    },
    async hget(key: string, field: string): Promise<string | null> {
      purgeIfExpired(key);
      return hashes.get(key)?.[field] ?? null;
    },
    async hgetall(key: string): Promise<Record<string, string>> {
      purgeIfExpired(key);
      const existing = hashes.get(key);
      return existing ? {...existing} : {};
    },
    async eval(
      script: string,
      numkeys: number,
      ...rawArgs: Array<string | number>
    ): Promise<unknown> {
      const keys = rawArgs.slice(0, numkeys).map(String);
      const argv = rawArgs.slice(numkeys).map(String);

      if (script === WRITE_USER_CACHE_LUA) {
        const [userKey, fenceKey, versionKey] = keys;
        purgeIfExpired(userKey);
        purgeIfExpired(fenceKey);
        purgeIfExpired(versionKey);

        const incoming = Number(argv[0]);
        const pending = Number(strings.get(fenceKey) ?? '0');
        const committed = Number(strings.get(versionKey) ?? '0');
        const current = Number(hashes.get(userKey)?.AuthVersion ?? '0');

        if (pending > incoming || committed > incoming || current > incoming) {
          return 0;
        }
        if (committed < incoming) {
          strings.set(versionKey, argv[0]);
          expiresAtMs.delete(versionKey);
        }
        if (pending > 0 && pending <= incoming) {
          strings.delete(fenceKey);
          expiresAtMs.delete(fenceKey);
        }
        if (argv[8] === '0' && !hashes.has(userKey)) {
          return 1;
        }
        const existingHash = hashes.get(userKey) ?? {};
        const nextHash: Record<string, string> = {
          ...existingHash,
          Id: argv[1],
          Email: argv[2],
          Status: argv[3],
          Role: argv[4],
          Username: argv[5],
          Setting: argv[6],
          AuthVersion: argv[0],
          CacheSchema: argv[7],
          CacheExpiresAt: argv[11],
          CacheMAC: argv[12],
        };
        delete nextHash.Group;
        if (argv[8] === '1' && !/^-?\d+$/.test(existingHash.Quota ?? '')) {
          nextHash.Quota = argv[9];
        }
        hashes.set(userKey, nextHash);
        expiresAtMs.set(userKey, nowMs() + Number(argv[10]) * 1000);
        return 1;
      }

      if (script === SET_USER_AUTH_VERSION_FENCE_LUA) {
        const [fenceKey] = keys;
        purgeIfExpired(fenceKey);
        const current = Number(strings.get(fenceKey) ?? '0');
        const incoming = Number(argv[0]);
        const ttlMs = Number(argv[1]) * 1000;
        if (current < incoming) {
          strings.set(fenceKey, argv[0]);
          expiresAtMs.set(fenceKey, nowMs() + ttlMs);
        } else if (current === incoming || ttlSecondsOf(fenceKey) < 0) {
          expiresAtMs.set(fenceKey, nowMs() + ttlMs);
        }
        return 1;
      }

      if (script === PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA) {
        const [versionKey, fenceKey] = keys;
        purgeIfExpired(fenceKey);
        const incoming = Number(argv[0]);
        const committed = Number(strings.get(versionKey) ?? '0');
        const pending = Number(strings.get(fenceKey) ?? '0');
        if (committed < incoming) {
          strings.set(versionKey, argv[0]);
          expiresAtMs.delete(versionKey);
        }
        if (pending > 0 && pending <= incoming) {
          strings.delete(fenceKey);
          expiresAtMs.delete(fenceKey);
        }
        return 1;
      }

      if (script === USER_QUOTA_DELTA_LUA) {
        const [userKey] = keys;
        purgeIfExpired(userKey);
        const hash = hashes.get(userKey);
        if (
          !hash ||
          Number(hash.Id ?? '0') !== Number(argv[1]) ||
          Number(hash.CacheSchema ?? '0') !== Number(argv[2]) ||
          hash.Quota === undefined
        ) {
          return -1;
        }
        hash.Quota = String(Number(hash.Quota) + Number(argv[0]));
        return 1;
      }

      if (script === WRITE_USER_SESSION_CACHE_LUA) {
        const [sessionKey] = keys;
        purgeIfExpired(sessionKey);
        const existing = hashes.get(sessionKey);
        const currentStatus = existing?.Status;
        const currentVersion = Number(existing?.Version ?? '0');
        if (
          argv[4] === 'active' &&
          (currentStatus === 'revoking' || currentStatus === 'revoked')
        ) {
          return 0;
        }
        if (currentVersion > Number(argv[2])) {
          return 0;
        }
        hashes.set(sessionKey, {
          SID: argv[0],
          UserID: argv[1],
          Version: argv[2],
          UserAuthVersion: argv[3],
          Status: argv[4],
          LoginMethod: argv[5],
          IP: argv[6],
          UserAgent: argv[7],
          CreatedAt: argv[8],
          LastActiveAt: argv[9],
          ExpiresAt: argv[10],
          RevokedAt: argv[11],
          RevokedReason: argv[12],
          CacheSchema: argv[13],
          CacheExpiresAt: argv[15],
          CacheMAC: argv[16],
        });
        if (argv[4] === 'active') {
          expiresAtMs.set(sessionKey, Number(argv[14]));
        } else {
          expiresAtMs.set(sessionKey, nowMs() + Number(argv[14]));
        }
        return 1;
      }

      if (script === RATE_LIMIT_FIXED_WINDOW_LUA) {
        const [rlKey] = keys;
        purgeIfExpired(rlKey);
        const count = Number(strings.get(rlKey) ?? '0') + 1;
        strings.set(rlKey, String(count));
        if (count === 1 || ttlSecondsOf(rlKey) < 0) {
          expiresAtMs.set(rlKey, nowMs() + Number(argv[1]) * 1000);
        }
        const ttl = ttlSecondsOf(rlKey);
        if (count > Number(argv[0])) {
          return [0, count, ttl];
        }
        return [1, count, ttl];
      }

      if (script === CACHE_INIT_TOKEN_LUA) {
        const [cacheKey, fenceKey] = keys;
        purgeIfExpired(cacheKey);
        purgeIfExpired(fenceKey);
        if (strings.has(fenceKey) || hashes.has(fenceKey)) {
          return 0;
        }
        const exists = hashes.has(cacheKey);
        const existingHash = hashes.get(cacheKey) ?? {};
        if (
          exists &&
          (argv[17] !== 'true' || (existingHash.CacheMAC ?? '') !== argv[18])
        ) {
          expiresAtMs.set(cacheKey, nowMs() + Number(argv[14]) * 1000);
          return 2;
        }
        const nextHash: Record<string, string> = {
          ...existingHash,
          Id: argv[0],
          UserId: argv[1],
          Status: argv[2],
          Name: argv[3],
          CreatedTime: argv[4],
          ExpiredTime: argv[6],
          UnlimitedQuota: argv[7],
          ModelLimitsEnabled: argv[8],
          ModelLimits: argv[9],
          AllowIps: argv[10],
          AllowUserQuotaQuery: argv[13],
          CacheExpiresAt: argv[15],
          CacheMAC: argv[16],
        };
        delete nextHash.DeletedAt;
        delete nextHash.Group;
        delete nextHash.CrossGroupRetry;
        delete nextHash.AutoGroups;
        if (!/^-?\d+$/.test(nextHash.AccessedTime ?? '')) {
          nextHash.AccessedTime = argv[5];
        }
        if (!/^-?\d+$/.test(nextHash.RemainQuota ?? '')) {
          nextHash.RemainQuota = argv[11];
        }
        if (!/^-?\d+$/.test(nextHash.UsedQuota ?? '')) {
          nextHash.UsedQuota = argv[12];
        }
        hashes.set(cacheKey, nextHash);
        expiresAtMs.set(cacheKey, nowMs() + Number(argv[14]) * 1000);
        return exists ? 2 : 1;
      }

      if (script === TOKEN_QUOTA_DELTA_LUA) {
        const [cacheKey] = keys;
        purgeIfExpired(cacheKey);
        const hash = hashes.get(cacheKey);
        if (!hash || Number(hash.Id ?? '0') !== Number(argv[3])) {
          return -1;
        }
        const remainDelta = Number(argv[0]);
        const usedDelta = Number(argv[1]);
        const accessedTime = Number(argv[2]);
        if (remainDelta !== 0) {
          hash.RemainQuota = String(
            Number(hash.RemainQuota ?? '0') + remainDelta,
          );
        }
        if (usedDelta !== 0) {
          hash.UsedQuota = String(Number(hash.UsedQuota ?? '0') + usedDelta);
        }
        if (accessedTime > 0) {
          hash.AccessedTime = String(accessedTime);
        }
        return 1;
      }

      if (script === USER_QUOTA_RESERVE_LUA) {
        const [userKey] = keys;
        purgeIfExpired(userKey);
        const hash = hashes.get(userKey);
        if (
          !hash ||
          Number(hash.Id ?? '0') !== Number(argv[1]) ||
          Number(hash.CacheSchema ?? '0') !== Number(argv[2]) ||
          hash.Quota === undefined
        ) {
          return -1;
        }
        const quota = Number(hash.Quota);
        const amount = Number(argv[0]);
        if (!Number.isFinite(quota) || quota < amount) {
          return 0;
        }
        hash.Quota = String(quota - amount);
        return 1;
      }

      if (script === TOKEN_QUOTA_RESERVE_LUA) {
        const [cacheKey] = keys;
        purgeIfExpired(cacheKey);
        const hash = hashes.get(cacheKey);
        if (
          !hash ||
          Number(hash.Id ?? '0') !== Number(argv[1]) ||
          hash.RemainQuota === undefined ||
          hash.UsedQuota === undefined
        ) {
          return -1;
        }
        const remain = Number(hash.RemainQuota);
        const used = Number(hash.UsedQuota);
        const amount = Number(argv[0]);
        if (!Number.isFinite(remain) || remain < amount) {
          return 0;
        }
        hash.RemainQuota = String(remain - amount);
        hash.UsedQuota = String(used + amount);
        hash.AccessedTime = argv[2];
        return 1;
      }

      if (script === TOKEN_QUOTA_DELTA_RESERVE_LUA) {
        const [cacheKey] = keys;
        purgeIfExpired(cacheKey);
        const hash = hashes.get(cacheKey);
        if (
          !hash ||
          Number(hash.Id ?? '0') !== Number(argv[1]) ||
          hash.RemainQuota === undefined ||
          hash.UsedQuota === undefined
        ) {
          return -1;
        }
        const delta = Number(argv[0]);
        hash.RemainQuota = String(Number(hash.RemainQuota) + delta);
        hash.UsedQuota = String(Number(hash.UsedQuota) - delta);
        hash.AccessedTime = argv[2];
        return 1;
      }

      if (script === NOTIFY_LIMIT_LUA) {
        const [limitKey] = keys;
        purgeIfExpired(limitKey);
        const count = Number(strings.get(limitKey) ?? '0') + 1;
        strings.set(limitKey, String(count));
        if (count === 1 || ttlSecondsOf(limitKey) < 0) {
          expiresAtMs.set(limitKey, nowMs() + Number(argv[1]) * 1000);
        }
        return count > Number(argv[0]) ? 0 : 1;
      }

      throw new Error('Unhandled Lua script in simulator');
    },
    async scan(
      _cursor: string,
      _match: 'MATCH',
      pattern: string,
    ): Promise<[string, string[]]> {
      const regex = new RegExp(
        `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`,
      );
      const allKeys = [...strings.keys(), ...hashes.keys()].filter((k) => {
        purgeIfExpired(k);
        return (strings.has(k) || hashes.has(k)) && regex.test(k);
      });
      return ['0', allKeys];
    },
    pipeline(): ValkeyPipelineLike {
      const queued: string[] = [];
      return {
        unlink(...keys: string[]) {
          queued.push(...keys);
          return this;
        },
        async exec() {
          return queued.map((k) => {
            const existed = strings.delete(k) || hashes.delete(k);
            expiresAtMs.delete(k);
            return [null, existed ? 1 : 0];
          });
        },
      };
    },
    async ping() {
      return 'PONG';
    },
    async quit() {
      return 'OK';
    },
    disconnect() {},
  };

  return {client, strings, hashes, expiresAtMs};
}
