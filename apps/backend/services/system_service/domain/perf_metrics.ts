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
 * Bucketed real-time relay performance metrics (`perf_metrics`, `ROADMAP.md:412`).
 * Lock-free local `hotBuckets` whose period has ended are flushed via `ON CONFLICT DO UPDATE`
 * every `flush_interval` minutes (re-adding failed counters so zero samples are lost).
 */
export const perfMetrics = pgTable(
  'perf_metrics',
  {
    id: serial('id').primaryKey(),
    bucketTime: bigint('bucket_time', {mode: 'number'}).notNull(),
    granularity: varchar('granularity', {length: 16}).notNull().default('hour'),
    modelName: varchar('model_name', {length: 191}).notNull().default(''),
    group: varchar('group', {length: 64}).notNull().default('default'),
    channelId: integer('channel_id').notNull().default(0),
    totalCount: integer('total_count').notNull().default(0),
    successCount: integer('success_count').notNull().default(0),
    upstreamErrorCount: integer('upstream_error_count').notNull().default(0),
    clientErrorCount: integer('client_error_count').notNull().default(0),
    gatewayErrorCount: integer('gateway_error_count').notNull().default(0),
    rateLimitCount: integer('rate_limit_count').notNull().default(0),
    timeoutCount: integer('timeout_count').notNull().default(0),
    ttftSumMs: bigint('ttft_sum_ms', {mode: 'number'}).notNull().default(0),
    ttftCount: integer('ttft_count').notNull().default(0),
    latencySumMs: bigint('latency_sum_ms', {mode: 'number'})
      .notNull()
      .default(0),
    latencyCount: integer('latency_count').notNull().default(0),
    outputTokensSum: bigint('output_tokens_sum', {mode: 'number'})
      .notNull()
      .default(0),
    tpsDurationSumMs: bigint('tps_duration_sum_ms', {mode: 'number'})
      .notNull()
      .default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('idx_perf_metrics_bucket_unique').on(
      table.bucketTime,
      table.granularity,
      table.modelName,
      table.group,
      table.channelId,
    ),
    index('idx_perf_metrics_model_bucket').on(
      table.modelName,
      table.bucketTime,
    ),
    index('idx_perf_metrics_bucket_time').on(table.bucketTime),
  ],
);

export type PerfMetricRow = typeof perfMetrics.$inferSelect;
export type NewPerfMetricRow = typeof perfMetrics.$inferInsert;
