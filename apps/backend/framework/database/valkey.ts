import {Redis} from 'iovalkey';

/** Minimal Valkey pipeline interface used for atomic batched UNLINK operations. */
export interface ValkeyPipelineLike {
  unlink(...keys: string[]): ValkeyPipelineLike;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

/** Minimal Valkey client contract consumed by HybridCache, auth cache fencing, rate limiting, and health management. */
export interface ValkeyClientLike {
  get(key: string): Promise<string | null>;
  mget(...keys: string[]): Promise<Array<string | null>>;
  set(
    key: string,
    value: string,
    pxToken: 'PX',
    ttlMs: number,
  ): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  eval(
    script: string,
    numkeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
  scan(
    cursor: string,
    matchToken: 'MATCH',
    pattern: string,
    countToken: 'COUNT',
    count: number,
  ): Promise<[string, string[]]>;
  pipeline(): ValkeyPipelineLike;
  ping(): Promise<string>;
  quit(): Promise<unknown>;
  disconnect(): void;
}

/** Runs an async operation bounded by a hard timeout in milliseconds. */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Connects to Valkey using `iovalkey` and verifies connectivity with a 5-second PING check.
 */
export async function createValkeyClient(
  valkeyUrl: string,
  _poolSize = 10,
): Promise<ValkeyClientLike> {
  const client = new Redis(valkeyUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
  });

  try {
    await withTimeout(client.connect(), 5_000, 'Valkey connect');
    await withTimeout(client.ping(), 5_000, 'Valkey ping');
    return client as unknown as ValkeyClientLike;
  } catch (error) {
    client.disconnect();
    throw error instanceof Error
      ? error
      : new Error(`Failed to connect to Valkey: ${String(error)}`);
  }
}

/** Gracefully closes a Valkey client connection if present. */
export async function closeValkeyClient(
  client: ValkeyClientLike | undefined,
): Promise<void> {
  if (!client) {
    return;
  }
  try {
    await withTimeout(client.quit(), 2_000, 'Valkey quit');
  } catch {
    client.disconnect();
  }
}
