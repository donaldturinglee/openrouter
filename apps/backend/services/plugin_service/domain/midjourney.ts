import {
  bigint,
  bigserial,
  index,
  integer,
  pgTable,
  text,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Midjourney async drawing tasks table (`midjourneys`, `ROADMAP.md:385, 392`).
 * Supports channel types `2` (`Midjourney`) and `5` (`MidjourneyPlus`).
 */
export const midjourneys = pgTable(
  'midjourneys',
  {
    id: bigserial('id', {mode: 'number'}).primaryKey(),
    code: integer('code').notNull().default(1),
    userId: integer('user_id').notNull(),
    tokenId: integer('token_id').notNull().default(0),
    action: varchar('action', {length: 64}).notNull().default(''),
    mjId: varchar('mj_id', {length: 128}).notNull(),
    prompt: text('prompt').notNull().default(''),
    promptEn: text('prompt_en').notNull().default(''),
    description: text('description').notNull().default(''),
    state: text('state').notNull().default(''),
    submitTime: bigint('submit_time', {mode: 'number'}).notNull().default(0),
    startTime: bigint('start_time', {mode: 'number'}).notNull().default(0),
    finishTime: bigint('finish_time', {mode: 'number'}).notNull().default(0),
    imageUrl: text('image_url').notNull().default(''),
    videoUrl: text('video_url').notNull().default(''),
    status: varchar('status', {length: 32}).notNull().default('SUBMITTED'),
    progress: varchar('progress', {length: 32}).notNull().default('0%'),
    failReason: text('fail_reason').notNull().default(''),
    channelId: integer('channel_id').notNull().default(0),
    quota: bigint('quota', {mode: 'number'}).notNull().default(0),
    buttons: text('buttons').notNull().default('[]'),
    properties: text('properties').notNull().default('{}'),
    mode: varchar('mode', {length: 32}).notNull().default('fast'),
  },
  (table) => [
    index('idx_midjourneys_mj_id').on(table.mjId),
    index('idx_midjourneys_user_submit').on(table.userId, table.submitTime),
    index('idx_midjourneys_status_channel').on(table.status, table.channelId),
  ],
);

export type MidjourneyRow = typeof midjourneys.$inferSelect;
export type NewMidjourneyRow = typeof midjourneys.$inferInsert;
