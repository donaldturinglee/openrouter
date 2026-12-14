import {
  bigint,
  bigserial,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/** Canonical async task lifecycle states (`new-api/constant/task.go`, `ROADMAP.md:390`). */
export const TASK_STATUS = {
  NOT_START: 'NOT_START',
  SUBMITTED: 'SUBMITTED',
  QUEUED: 'QUEUED',
  IN_PROGRESS: 'IN_PROGRESS',
  SUCCESS: 'SUCCESS',
  FAILURE: 'FAILURE',
  UNKNOWN: 'UNKNOWN',
} as const;

export type TaskStatusValue = (typeof TASK_STATUS)[keyof typeof TASK_STATUS];

export function isTerminalTaskStatus(status: string): boolean {
  return status === TASK_STATUS.SUCCESS || status === TASK_STATUS.FAILURE;
}

/**
 * Durable async tasks table (`tasks`, `ROADMAP.md:385-390`).
 * Settled or refunded atomically via SQL CAS `WHERE id = ? AND status = ?`.
 */
export const tasks = pgTable(
  'tasks',
  {
    id: bigserial('id', {mode: 'number'}).primaryKey(),
    createdAt: bigint('created_at', {mode: 'number'}).notNull(),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull(),
    taskId: varchar('task_id', {length: 128}).notNull(),
    upstreamTaskId: varchar('upstream_task_id', {length: 256})
      .notNull()
      .default(''),
    platform: varchar('platform', {length: 64}).notNull(),
    userId: integer('user_id').notNull(),
    tokenId: integer('token_id').notNull().default(0),
    userGroup: varchar('user_group', {length: 64}).notNull().default('default'),
    channelId: integer('channel_id').notNull(),
    model: varchar('model', {length: 128}).notNull().default(''),
    mappedModel: varchar('mapped_model', {length: 128}).notNull().default(''),
    action: varchar('action', {length: 64}).notNull().default('generate'),
    status: varchar('status', {length: 32}).notNull().default('SUBMITTED'),
    failReason: text('fail_reason').notNull().default(''),
    submitTime: bigint('submit_time', {mode: 'number'}).notNull().default(0),
    startTime: bigint('start_time', {mode: 'number'}).notNull().default(0),
    finishTime: bigint('finish_time', {mode: 'number'}).notNull().default(0),
    progress: varchar('progress', {length: 32}).notNull().default('0%'),
    quota: bigint('quota', {mode: 'number'}).notNull().default(0),
    billingContext: text('billing_context').notNull().default('{}'),
    properties: text('properties').notNull().default('{}'),
    data: text('data').notNull().default('{}'),
    privateData: text('private_data').notNull().default('{}'),
  },
  (table) => [
    uniqueIndex('unique_tasks_task_id').on(table.taskId),
    index('idx_tasks_user_created').on(table.userId, table.createdAt),
    index('idx_tasks_status_updated').on(table.status, table.updatedAt),
    index('idx_tasks_platform_channel_status').on(
      table.platform,
      table.channelId,
      table.status,
    ),
  ],
);

export type TaskRow = typeof tasks.$inferSelect;
export type NewTaskRow = typeof tasks.$inferInsert;
