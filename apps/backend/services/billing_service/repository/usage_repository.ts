import {and, eq, isNull, sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {channels} from '../../channel_service/domain/channel.js';
import {tokens} from '../../token_service/domain/token.js';
import {users} from '../../user_service/domain/user.js';
import {
  BatchUpdateType,
  type BatchUpdateManager,
} from '../service/batch_update_service.js';

interface UsageRecord {
  userId: number;
  tokenId: number;
  channelId: number;
  quota: number;
}

/** Updating a task estimate does not count another request. */
export class UsageStore {
  constructor(
    private readonly deps: {
      db: DatabaseClient;
      batchUpdateManager: BatchUpdateManager;
      nowSeconds: () => number;
    },
  ) {}

  async record(
    {userId, tokenId, channelId, quota}: UsageRecord,
    countRequest = true,
  ): Promise<void> {
    const {batchUpdateManager: batch, db, nowSeconds} = this.deps;
    if (batch.enabled) {
      batch.addRecord(BatchUpdateType.UsedQuota, userId, quota);
      if (countRequest)
        batch.addRecord(BatchUpdateType.RequestCount, userId, 1);
      batch.addRecord(BatchUpdateType.TokenUsage, tokenId, quota);
      batch.addRecord(BatchUpdateType.ChannelUsedQuota, channelId, quota);
      return;
    }
    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          usedQuota: sql`GREATEST(0, ${users.usedQuota} + ${quota})`,
          ...(countRequest
            ? {requestCount: sql`${users.requestCount} + 1`}
            : {}),
        })
        .where(and(eq(users.id, userId), isNull(users.deletedAt)));
      if (tokenId > 0) {
        await tx
          .update(tokens)
          .set({
            usedQuota: sql`GREATEST(0, ${tokens.usedQuota} + ${quota})`,
            accessedTime: nowSeconds(),
          })
          .where(and(eq(tokens.id, tokenId), isNull(tokens.deletedAt)));
      }
      if (channelId > 0 && quota !== 0) {
        await tx
          .update(channels)
          .set({usedQuota: sql`GREATEST(0, ${channels.usedQuota} + ${quota})`})
          .where(eq(channels.id, channelId));
      }
    });
  }
}
