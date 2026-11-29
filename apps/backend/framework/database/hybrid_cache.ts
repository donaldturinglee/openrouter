import {withTimeout, type ValkeyClientLike} from './valkey.js';

/** Default per-operation timeout (GET / SET) in Valkey mode. */
export const DEFAULT_VALKEY_OP_TIMEOUT_MS = 2_000;

/** Default total timeout for SCAN loops in Valkey mode. */
export const DEFAULT_VALKEY_SCAN_TIMEOUT_MS = 30_000;

/** Default timeout for pipelined UNLINK batches in Valkey mode. */
export const DEFAULT_VALKEY_UNLINK_TIMEOUT_MS = 10_000;

/** Codec that serializes and deserializes values for Valkey string storage. */
export interface ValueCodec<V> {
  encode(value: V): string;
  decode(raw: string): V;
}

/** Codec for base-10 safe integers. */
export const intCodec: ValueCodec<number> = {
  encode(value: number): string {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`intCodec cannot encode non-integer: ${value}`);
    }
    return String(value);
  },
  decode(raw: string): number {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`intCodec failed to decode integer: "${raw}"`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`intCodec integer out of safe range: "${raw}"`);
    }
    return parsed;
  },
};

/** Identity codec for raw strings. */
export const stringCodec: ValueCodec<string> = {
  encode(value: string): string {
    return value;
  },
  decode(raw: string): string {
    return raw;
  },
};

/** Creates a typed JSON codec rejecting empty or whitespace-only payloads. */
export function createJsonCodec<V>(): ValueCodec<V> {
  return {
    encode(value: V): string {
      return JSON.stringify(value);
    },
    decode(raw: string): V {
      if (raw.trim() === '') {
        throw new Error('jsonCodec cannot decode empty string');
      }
      return JSON.parse(raw) as V;
    },
  };
}

/** Key namespace helper modeled on new-api's `pkg/cachex.Namespace`. */
export class CacheNamespace {
  private readonly normalizedPrefix: string;

  constructor(rawNamespace: string) {
    const trimmed = rawNamespace.trim().replace(/:+$/, '');
    this.normalizedPrefix = trimmed === '' ? '' : `${trimmed}:`;
  }

  /** Builds a fully qualified cache key idempotently. */
  fullKey(key: string): string {
    const trimmed = key.trim();
    if (trimmed === '') {
      return '';
    }
    if (this.normalizedPrefix === '') {
      return trimmed.replace(/^:+/, '');
    }
    if (trimmed.startsWith(this.normalizedPrefix)) {
      return trimmed;
    }
    return `${this.normalizedPrefix}${trimmed.replace(/^:+/, '')}`;
  }

  /** Returns the glob pattern matching all keys in this namespace. */
  matchPattern(): string {
    return this.normalizedPrefix === '' ? '*' : `${this.normalizedPrefix}*`;
  }
}

interface LruEntry<V> {
  value: V;
  expiresAt: number | undefined;
}

class InMemoryLru<V> {
  private readonly store = new Map<string, LruEntry<V>>();
  private janitorTimer: NodeJS.Timeout | undefined;

  constructor(
    readonly maxEntries: number,
    private readonly defaultTtlMs: number | undefined,
    janitorIntervalMs = 30_000,
  ) {
    if (janitorIntervalMs > 0) {
      this.janitorTimer = setInterval(() => {
        this.evictExpired();
      }, janitorIntervalMs);
      this.janitorTimer.unref?.();
    }
  }

  get(key: string): {value: V | undefined; found: boolean} {
    const entry = this.store.get(key);
    if (!entry) {
      return {value: undefined, found: false};
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return {value: undefined, found: false};
    }
    // Refresh recency in Map iteration order.
    this.store.delete(key);
    this.store.set(key, entry);
    return {value: entry.value, found: true};
  }

  set(key: string, value: V, ttlMs?: number): void {
    const effectiveTtl = ttlMs ?? this.defaultTtlMs;
    const expiresAt =
      effectiveTtl !== undefined && effectiveTtl > 0
        ? Date.now() + effectiveTtl
        : undefined;

    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.maxEntries > 0 && this.store.size >= this.maxEntries) {
      this.evictExpired();
      if (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
    }
    this.store.set(key, {value, expiresAt});
  }

  keys(): string[] {
    const now = Date.now();
    const validKeys: string[] = [];
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.store.delete(key);
      } else {
        validKeys.push(key);
      }
    }
    return validKeys;
  }

  delete(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) {
      return false;
    }
    const expired =
      entry.expiresAt !== undefined && entry.expiresAt <= Date.now();
    this.store.delete(key);
    return !expired;
  }

  purge(): void {
    this.store.clear();
  }

  evictExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.store.delete(key);
      }
    }
  }

  dispose(): void {
    if (this.janitorTimer) {
      clearInterval(this.janitorTimer);
      this.janitorTimer = undefined;
    }
    this.store.clear();
  }
}

/** Configuration options for HybridCache. */
export interface HybridCacheOptions<V> {
  namespace: string;
  codec?: ValueCodec<V>;
  valkey?: ValkeyClientLike;
  valkeyEnabled?: () => boolean;
  lruCapacity?: number;
  defaultTtlMs?: number;
  janitorIntervalMs?: number;
  opTimeoutMs?: number;
  scanTimeoutMs?: number;
  unlinkTimeoutMs?: number;
}

/** Result returned by HybridCache.get. */
export interface CacheGetResult<V> {
  value: V | undefined;
  found: boolean;
}

/**
 * Dual-backend cache modeled on new-api's `pkg/cachex.HybridCache`.
 * When Valkey is configured and enabled, all reads/writes go exclusively to Valkey
 * and network/codec errors propagate without ever falling back to stale local memory.
 * When Valkey is not configured, an in-process LRU with TTL and a background janitor is used.
 */
export class HybridCache<V> {
  private readonly namespace: CacheNamespace;
  private readonly codec: ValueCodec<V> | undefined;
  private readonly valkey: ValkeyClientLike | undefined;
  private readonly valkeyEnabledFn: (() => boolean) | undefined;
  private readonly lruCapacity: number;
  private readonly defaultTtlMs: number | undefined;
  private readonly janitorIntervalMs: number;
  private readonly opTimeoutMs: number;
  private readonly scanTimeoutMs: number;
  private readonly unlinkTimeoutMs: number;
  private memoryCache: InMemoryLru<V> | undefined;

  constructor(options: HybridCacheOptions<V>) {
    this.namespace = new CacheNamespace(options.namespace);
    this.codec = options.codec;
    this.valkey = options.valkey;
    this.valkeyEnabledFn = options.valkeyEnabled;
    this.lruCapacity = options.lruCapacity ?? 10_000;
    this.defaultTtlMs = options.defaultTtlMs;
    this.janitorIntervalMs = options.janitorIntervalMs ?? 30_000;
    this.opTimeoutMs = options.opTimeoutMs ?? DEFAULT_VALKEY_OP_TIMEOUT_MS;
    this.scanTimeoutMs =
      options.scanTimeoutMs ?? DEFAULT_VALKEY_SCAN_TIMEOUT_MS;
    this.unlinkTimeoutMs =
      options.unlinkTimeoutMs ?? DEFAULT_VALKEY_UNLINK_TIMEOUT_MS;
  }

  private isValkeyActive(): boolean {
    return (
      this.valkey !== undefined &&
      this.codec !== undefined &&
      (this.valkeyEnabledFn === undefined || this.valkeyEnabledFn())
    );
  }

  private getMemoryCache(): InMemoryLru<V> {
    if (!this.memoryCache) {
      this.memoryCache = new InMemoryLru<V>(
        this.lruCapacity,
        this.defaultTtlMs,
        this.janitorIntervalMs,
      );
    }
    return this.memoryCache;
  }

  /** Returns the fully namespaced cache key. */
  fullKey(key: string): string {
    return this.namespace.fullKey(key);
  }

  /** Retrieves a cached entry; throws on Valkey/codec failures in Valkey mode. */
  async get(key: string): Promise<CacheGetResult<V>> {
    const full = this.namespace.fullKey(key);
    if (full === '') {
      return {value: undefined, found: false};
    }

    if (this.isValkeyActive()) {
      const raw = await withTimeout(
        this.valkey!.get(full),
        this.opTimeoutMs,
        `HybridCache GET ${full}`,
      );
      if (raw === null) {
        return {value: undefined, found: false};
      }
      const decoded = this.codec!.decode(raw);
      return {value: decoded, found: true};
    }

    return this.getMemoryCache().get(full);
  }

  /** Stores a value with an explicit TTL in milliseconds. */
  async setWithTtl(key: string, value: V, ttlMs: number): Promise<void> {
    const full = this.namespace.fullKey(key);
    if (full === '') {
      return;
    }

    if (this.isValkeyActive()) {
      const encoded = this.codec!.encode(value);
      const effectiveTtlMs = Math.max(1, Math.trunc(ttlMs));
      await withTimeout(
        this.valkey!.set(full, encoded, 'PX', effectiveTtlMs),
        this.opTimeoutMs,
        `HybridCache SET ${full}`,
      );
      return;
    }

    this.getMemoryCache().set(full, value, ttlMs);
  }

  private async scanValkeyKeys(pattern: string): Promise<string[]> {
    const collected: string[] = [];
    const scanLoop = async (): Promise<string[]> => {
      let cursor = '0';
      do {
        const [nextCursor, batch] = await this.valkey!.scan(
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          1000,
        );
        collected.push(...batch);
        cursor = nextCursor;
      } while (cursor !== '0');
      return collected;
    };

    return withTimeout(
      scanLoop(),
      this.scanTimeoutMs,
      `HybridCache SCAN ${pattern}`,
    );
  }

  /** Lists all live keys in this cache namespace. */
  async keys(): Promise<string[]> {
    if (this.isValkeyActive()) {
      return this.scanValkeyKeys(this.namespace.matchPattern());
    }
    const prefix = this.namespace.matchPattern();
    const allKeys = this.getMemoryCache().keys();
    if (prefix === '*') {
      return allKeys;
    }
    const literalPrefix = prefix.slice(0, -1);
    return allKeys.filter((k) => k.startsWith(literalPrefix));
  }

  /** Deletes multiple keys using pipelined UNLINK in Valkey mode, returning per-fullKey deletion booleans. */
  async deleteMany(keys: readonly string[]): Promise<Record<string, boolean>> {
    const fullKeys: string[] = [];
    const seen = new Set<string>();
    for (const rawKey of keys) {
      const full = this.namespace.fullKey(rawKey);
      if (full !== '' && !seen.has(full)) {
        seen.add(full);
        fullKeys.push(full);
      }
    }

    const result: Record<string, boolean> = {};
    if (fullKeys.length === 0) {
      return result;
    }

    if (this.isValkeyActive()) {
      const pipeline = this.valkey!.pipeline();
      for (const fullKey of fullKeys) {
        pipeline.unlink(fullKey);
      }
      const responses = await withTimeout(
        pipeline.exec(),
        this.unlinkTimeoutMs,
        'HybridCache UNLINK pipeline',
      );
      for (let i = 0; i < fullKeys.length; i++) {
        const entry = responses?.[i];
        const err = entry?.[0] ?? null;
        const count = Number(entry?.[1] ?? 0);
        result[fullKeys[i]] = err === null && count > 0;
      }
      return result;
    }

    const mem = this.getMemoryCache();
    for (const fullKey of fullKeys) {
      result[fullKey] = mem.delete(fullKey);
    }
    return result;
  }

  /** Purges all keys matching a sub-prefix using SCAN + pipelined UNLINK. */
  async deleteByPrefix(prefix: string): Promise<number> {
    let fullPrefix = this.namespace.fullKey(prefix);
    if (fullPrefix === '') {
      return 0;
    }
    if (!fullPrefix.endsWith(':')) {
      fullPrefix = `${fullPrefix}:`;
    }

    if (this.isValkeyActive()) {
      const matched = await this.scanValkeyKeys(`${fullPrefix}*`);
      const deletedMap = await this.deleteMany(matched);
      return Object.values(deletedMap).filter(Boolean).length;
    }

    const matched = this.getMemoryCache()
      .keys()
      .filter((k) => k.startsWith(fullPrefix));
    const deletedMap = await this.deleteMany(matched);
    return Object.values(deletedMap).filter(Boolean).length;
  }

  /** Purges all keys in this cache namespace. */
  async purge(): Promise<void> {
    if (this.isValkeyActive()) {
      const matched = await this.scanValkeyKeys(this.namespace.matchPattern());
      await this.deleteMany(matched);
      return;
    }
    this.getMemoryCache().purge();
  }

  /** Reports `(mainCacheCapacity, missingCacheCapacity)`. */
  capacity(): [number, number] {
    if (this.isValkeyActive()) {
      return [0, 0];
    }
    return [this.lruCapacity, 0];
  }

  /** Reports `(mainCacheAlgorithm, missingCacheAlgorithm)`. */
  algorithm(): [string, string] {
    if (this.isValkeyActive()) {
      return ['redis', ''];
    }
    return ['lru', ''];
  }

  /** Stops the background janitor timer when using the in-memory LRU backend. */
  dispose(): void {
    this.memoryCache?.dispose();
    this.memoryCache = undefined;
  }
}
