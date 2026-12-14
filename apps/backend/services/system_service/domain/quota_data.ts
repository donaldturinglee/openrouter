import {
  bigint,
  index,
  integer,
  pgTable,
  serial,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Hourly aggregated usage analytics table (`quota_data`, `ROADMAP.md:411`).
 * Buffered in memory and flushed with `ON CONFLICT DO UPDATE` on timer and before graceful shutdown;
 * supports multi-dimensional dashboards, role-isolated traffic Sankey diagrams, and public model rankings.
 */
export const quotaData = pgTable(
  'quota_data',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().default(0),
    username: varchar('username', {length: 191}).notNull().default(''),
    tokenId: integer('token_id').notNull().default(0),
    tokenName: varchar('token_name', {length: 191}).notNull().default(''),
    modelName: varchar('model_name', {length: 191}).notNull().default(''),
    group: varchar('group', {length: 64}).notNull().default('default'),
    channelId: integer('channel_id').notNull().default(0),
    nodeName: varchar('node_name', {length: 128}).notNull().default('default'),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    count: integer('count').notNull().default(0),
    quota: bigint('quota', {mode: 'number'}).notNull().default(0),
    tokenUsed: bigint('token_used', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('idx_quota_data_hourly_dim_unique').on(
      table.createdAt,
      table.userId,
      table.tokenId,
      table.modelName,
      table.group,
      table.channelId,
      table.nodeName,
    ),
    index('idx_quota_data_created_at').on(table.createdAt),
    index('idx_quota_data_user_created').on(table.userId, table.createdAt),
    index('idx_quota_data_model_created').on(table.modelName, table.createdAt),
  ],
);

export type QuotaDataRow = typeof quotaData.$inferSelect;
export type NewQuotaDataRow = typeof quotaData.$inferInsert;
