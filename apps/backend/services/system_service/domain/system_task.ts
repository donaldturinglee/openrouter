import {
  bigint,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Distributed scheduled/manual tasks AND 7-topic cluster sync event log (`system_tasks`, `ROADMAP.md:417-421`).
 * - Active scheduled/manual tasks deduplicate via unique nullable `active_key` (`NULL` once completed/failed or for `sync_<topic>` rows).
 * - Cluster sync watermarks query `MAX(id)` per `type` through `idx_system_tasks_type_id` every 3 seconds.
 */
export const systemTasks = pgTable(
  'system_tasks',
  {
    id: serial('id').primaryKey(),
    type: varchar('type', {length: 64}).notNull(),
    status: varchar('status', {length: 32}).notNull().default('pending'),
    activeKey: varchar('active_key', {length: 191}),
    triggerSource: varchar('trigger_source', {length: 32})
      .notNull()
      .default('scheduled'),
    ownerNode: varchar('owner_node', {length: 191}).notNull().default(''),
    leaseToken: varchar('lease_token', {length: 128}).notNull().default(''),
    leaseExpiresAt: bigint('lease_expires_at', {mode: 'number'})
      .notNull()
      .default(0),
    progress: integer('progress').notNull().default(0),
    progressMessage: text('progress_message').notNull().default(''),
    payload: text('payload').notNull().default('{}'),
    result: text('result').notNull().default('{}'),
    errorMessage: text('error_message').notNull().default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    startedAt: bigint('started_at', {mode: 'number'}).notNull().default(0),
    finishedAt: bigint('finished_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('idx_system_tasks_active_key').on(table.activeKey),
    index('idx_system_tasks_type_id').on(table.type, table.id),
    index('idx_system_tasks_status_lease').on(
      table.status,
      table.leaseExpiresAt,
    ),
    index('idx_system_tasks_created_at').on(table.createdAt),
  ],
);

export type SystemTaskRow = typeof systemTasks.$inferSelect;
export type NewSystemTaskRow = typeof systemTasks.$inferInsert;
