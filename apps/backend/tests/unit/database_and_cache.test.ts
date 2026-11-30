import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, expect, it} from 'vitest';

import {
  HybridCache,
  createJsonCodec,
  intCodec,
} from '../../framework/database/hybrid_cache.js';
import {
  redactSqlForLog,
  sanitizePostgresError,
} from '../../framework/database/postgresql.js';
import type {
  ValkeyClientLike,
  ValkeyPipelineLike,
} from '../../framework/database/valkey.js';
import {
  BODY_CACHE_DIR_NAME,
  cleanupOldCacheFiles,
} from '../../framework/web/body_storage.js';

function createMockValkey(options?: {failGet?: boolean}): {
  client: ValkeyClientLike;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();

  const client: ValkeyClientLike = {
    async get(key: string): Promise<string | null> {
      if (options?.failGet) {
        throw new Error('ECONNRESET Valkey socket closed');
      }
      return store.get(key) ?? null;
    },
    async mget(...keys: string[]): Promise<Array<string | null>> {
      return keys.map((k) => store.get(k) ?? null);
    },
    async set(key: string, value: string): Promise<unknown> {
      store.set(key, value);
      return 'OK';
    },
    async del(...keys: string[]): Promise<number> {
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) {
          count += 1;
        }
      }
      return count;
    },
    async hget(): Promise<string | null> {
      return null;
    },
    async hgetall(): Promise<Record<string, string>> {
      return {};
    },
    async eval(): Promise<unknown> {
      return 1;
    },
    async scan(
      cursor: string,
      _matchToken: 'MATCH',
      pattern: string,
    ): Promise<[string, string[]]> {
      const regex = new RegExp(
        `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`,
      );
      const matched = Array.from(store.keys()).filter((k) => regex.test(k));
      return [cursor === '0' ? '0' : '0', matched];
    },
    pipeline(): ValkeyPipelineLike {
      const queued: string[] = [];
      const pipe: ValkeyPipelineLike = {
        unlink(...keys: string[]) {
          queued.push(...keys);
          return pipe;
        },
        async exec() {
          return queued.map((k) => {
            const existed = store.delete(k);
            return [null, existed ? 1 : 0];
          });
        },
      };
      return pipe;
    },
    async ping(): Promise<string> {
      return 'PONG';
    },
    async quit(): Promise<unknown> {
      return 'OK';
    },
    disconnect(): void {},
  };

  return {client, store};
}

describe('HybridCache<V>', () => {
  it('operates in in-process LRU mode with TTL, LRU eviction, and prefix deletion', async () => {
    const cache = new HybridCache<number>({
      namespace: 'unit:lru',
      lruCapacity: 2,
      defaultTtlMs: 5_000,
      janitorIntervalMs: 0,
    });

    expect(cache.algorithm()).toEqual(['lru', '']);
    await cache.setWithTtl('a', 1, 5_000);
    await cache.setWithTtl('b', 2, 5_000);
    // Touch 'a' so 'b' becomes least-recently-used.
    expect(await cache.get('a')).toEqual({value: 1, found: true});
    await cache.setWithTtl('c', 3, 5_000);

    expect(await cache.get('b')).toEqual({value: undefined, found: false});
    expect(await cache.get('c')).toEqual({value: 3, found: true});

    await cache.setWithTtl('sub:1', 10, 5_000);
    const deleted = await cache.deleteByPrefix('sub');
    expect(deleted).toBe(1);

    cache.dispose();
  });

  it('uses Valkey exclusively when configured and never falls back to local reads on Valkey errors', async () => {
    const {client, store} = createMockValkey();
    const cache = new HybridCache<{name: string}>({
      namespace: 'unit:valkey',
      codec: createJsonCodec<{name: string}>(),
      valkey: client,
    });

    expect(cache.algorithm()).toEqual(['redis', '']);
    await cache.setWithTtl('user:1', {name: 'root'}, 10_000);
    expect(store.has('unit:valkey:user:1')).toBe(true);
    expect(await cache.get('user:1')).toEqual({
      value: {name: 'root'},
      found: true,
    });

    await cache.setWithTtl('user:2', {name: 'admin'}, 10_000);
    const purgedCount = await cache.deleteByPrefix('user');
    expect(purgedCount).toBe(2);
    expect(store.size).toBe(0);

    // Failing Valkey client MUST propagate error rather than returning a local miss/value.
    const failing = new HybridCache<number>({
      namespace: 'unit:fail',
      codec: intCodec,
      valkey: createMockValkey({failGet: true}).client,
    });
    await expect(failing.get('k1')).rejects.toThrow(/ECONNRESET/);
  });
});

describe('PostgreSQL error sanitization and body cache cleanup', () => {
  it('redacts SQL literals and SQLSTATE details when debug is false', () => {
    expect(
      redactSqlForLog(
        "SELECT * FROM users WHERE username = 'secret_admin' AND id = $1",
        false,
      ),
    ).toBe("SELECT * FROM users WHERE username = '***' AND id = $1");

    expect(
      sanitizePostgresError(
        {code: '23505', message: 'duplicate key "admin@secret.io"'},
        false,
      ),
    ).toBe('postgres error SQLSTATE 23505');

    expect(sanitizePostgresError({code: '08P01'}, false)).toContain(
      'PgBouncer/Neon/Supabase',
    );
  });

  it('cleans up stale files older than 5 minutes in new-api-body-cache', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'body-cache-'));
    const cacheDir = path.join(tmpRoot, BODY_CACHE_DIR_NAME);
    await fs.mkdir(cacheDir, {recursive: true});

    const staleFile = path.join(cacheDir, 'stale.bin');
    const freshFile = path.join(cacheDir, 'fresh.bin');
    await fs.writeFile(staleFile, 'old-payload');
    await fs.writeFile(freshFile, 'new-payload');

    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(staleFile, tenMinutesAgo, tenMinutesAgo);

    const removed = await cleanupOldCacheFiles(tmpRoot);
    expect(removed).toBe(1);

    const remaining = await fs.readdir(cacheDir);
    expect(remaining).toEqual(['fresh.bin']);

    await fs.rm(tmpRoot, {recursive: true, force: true});
  });
});
