import {and, eq, isNull, sql, type SQL} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {channels} from '../../channel_service/domain/channel.js';
import {tokens} from '../../token_service/domain/token.js';
import {users} from '../../user_service/domain/user.js';
import {
  MAX_QUOTA,
  MAX_WALLET_QUOTA,
  MIN_QUOTA,
  MIN_WALLET_QUOTA,
} from '../domain/quota_math.js';

/** The 5 batch persistence bucket types (`new-api/model/utils.go:15-22`). */
export enum BatchUpdateType {
  UserQuota = 0,
  TokenQuota = 1,
  UsedQuota = 2,
  ChannelUsedQuota = 3,
  RequestCount = 4,
}

const BUCKET_COUNT = 5;

function bucketBounds(type: BatchUpdateType): {min: number; max: number} {
  if (type === BatchUpdateType.RequestCount) {
    return {min: MIN_QUOTA, max: MAX_QUOTA};
  }
  return {min: MIN_WALLET_QUOTA, max: MAX_WALLET_QUOTA};
}

/** Dependencies for `BatchUpdateManager`. */
export interface BatchUpdateManagerDeps {
  readonly db: DatabaseClient;
  readonly enabled: boolean;
  readonly intervalSeconds?: number;
  readonly nowSeconds?: () => number;
  readonly onLog?: (line: string) => void;
}

/**
 * Asynchronous quota batch persistence buffer (`BATCH_UPDATE_ENABLED`, default off, `5s` interval).
 * Accumulates 5 saturating buckets and merges each user's `quota`, `used_quota`, and `request_count`
 * into a single SQL `UPDATE` statement at flush time (`new-api/model/utils.go`).
 */
export class BatchUpdateManager {
  readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly nowSeconds: () => number;
  private stores: Array<Map<number, number>>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeFlush: Promise<void> | null = null;

  constructor(private readonly deps: BatchUpdateManagerDeps) {
    this.enabled = deps.enabled;
    const sec =
      deps.intervalSeconds && deps.intervalSeconds > 0
        ? deps.intervalSeconds
        : 5;
    this.intervalMs = sec * 1000;
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.stores = Array.from(
      {length: BUCKET_COUNT},
      () => new Map<number, number>(),
    );
  }

  /** Starts the periodic flush timer when `enabled` is true. */
  start(): void {
    if (!this.enabled || this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      void this.flush().catch((err) => {
        this.deps.onLog?.(
          `[SYS_ERR] batch update flush error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Stops the periodic timer without discarding buffered records. */
  stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Stops the periodic timer and flushes all buffered records (called on graceful shutdown). */
  async dispose(): Promise<void> {
    this.stopTimer();
    await this.flush();
  }

  /** Accumulates `value` into `(type, id)` with explicit integer overflow/underflow saturation. */
  addRecord(type: BatchUpdateType, id: number, value: number): void {
    if (!Number.isFinite(value) || value === 0 || id <= 0) {
      return;
    }
    const store = this.stores[type];
    if (!store) {
      return;
    }
    const {min, max} = bucketBounds(type);
    const intVal = Math.max(min, Math.min(max, Math.trunc(value)));
    const existing = store.get(id);
    if (existing === undefined) {
      store.set(id, intVal);
      return;
    }

    const rawSum = existing + intVal;
    if (rawSum > max || (intVal > 0 && rawSum < existing)) {
      this.deps.onLog?.(
        `[SYS_ERR] batch update overflow: type=${type} id=${id} old=${existing} value=${intVal}`,
      );
      store.set(id, max);
      return;
    }
    if (rawSum < min || (intVal < 0 && rawSum > existing)) {
      this.deps.onLog?.(
        `[SYS_ERR] batch update overflow: type=${type} id=${id} old=${existing} value=${intVal}`,
      );
      store.set(id, min);
      return;
    }
    store.set(id, rawSum);
  }

  /** Inspects the buffered value in a bucket (for deterministic unit testing). */
  peekRecord(type: BatchUpdateType, id: number): number | undefined {
    return this.stores[type]?.get(id);
  }

  /** Atomically swaps and flushes all non-empty buckets to PostgreSQL. */
  async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
    }
    const run = this.executeFlushOnce();
    this.activeFlush = run;
    try {
      await run;
    } finally {
      if (this.activeFlush === run) {
        this.activeFlush = null;
      }
    }
  }

  private async executeFlushOnce(): Promise<void> {
    const hasData = this.stores.some((s) => s.size > 0);
    if (!hasData) {
      return;
    }

    const swapped = this.stores;
    this.stores = Array.from(
      {length: BUCKET_COUNT},
      () => new Map<number, number>(),
    );

    this.deps.onLog?.('[SYS] batch update started');
    const nowSec = this.nowSeconds();

    // 1. Flush token deltas per token entity
    const tokenStore = swapped[BatchUpdateType.TokenQuota]!;
    for (const [tokenId, delta] of tokenStore.entries()) {
      if (delta === 0) {
        continue;
      }
      try {
        await this.deps.db
          .update(tokens)
          .set({
            remainQuota: sql`${tokens.remainQuota} + ${delta}`,
            usedQuota: sql`${tokens.usedQuota} - ${delta}`,
            accessedTime: nowSec,
          })
          .where(and(eq(tokens.id, tokenId), isNull(tokens.deletedAt)));
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] failed to batch update token quota (id=${tokenId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 2. Flush channel used_quota deltas per channel entity
    const channelStore = swapped[BatchUpdateType.ChannelUsedQuota]!;
    for (const [channelId, delta] of channelStore.entries()) {
      if (delta === 0) {
        continue;
      }
      try {
        await this.deps.db
          .update(channels)
          .set({
            usedQuota: sql`${channels.usedQuota} + ${delta}`,
          })
          .where(eq(channels.id, channelId));
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] failed to batch update channel used quota (id=${channelId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 3. Merge each user's `quota`, `used_quota`, and `request_count` into ONE SQL UPDATE statement!
    const userQuotaStore = swapped[BatchUpdateType.UserQuota]!;
    const usedQuotaStore = swapped[BatchUpdateType.UsedQuota]!;
    const requestCountStore = swapped[BatchUpdateType.RequestCount]!;

    const userIds = new Set<number>([
      ...userQuotaStore.keys(),
      ...usedQuotaStore.keys(),
      ...requestCountStore.keys(),
    ]);

    for (const userId of userIds) {
      const qDelta = userQuotaStore.get(userId) ?? 0;
      const usedDelta = usedQuotaStore.get(userId) ?? 0;
      const reqDelta = requestCountStore.get(userId) ?? 0;
      if (qDelta === 0 && usedDelta === 0 && reqDelta === 0) {
        continue;
      }

      const patch: {
        quota?: SQL;
        usedQuota?: SQL;
        requestCount?: SQL;
      } = {};
      if (qDelta !== 0) {
        patch.quota = sql`${users.quota} + ${qDelta}`;
      }
      if (usedDelta !== 0) {
        patch.usedQuota = sql`${users.usedQuota} + ${usedDelta}`;
      }
      if (reqDelta !== 0) {
        patch.requestCount = sql`${users.requestCount} + ${reqDelta}`;
      }

      try {
        await this.deps.db
          .update(users)
          .set(patch)
          .where(and(eq(users.id, userId), isNull(users.deletedAt)));
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] failed to batch update user counters (id=${userId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.deps.onLog?.('[SYS] batch update finished');
  }
}
