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
 * Daily check-in awards table (`checkins`).
 * Enforces one check-in per user per calendar date via `unique_checkins_user_date`.
 */
export const checkins = pgTable(
  'checkins',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    checkinDate: varchar('checkin_date', {length: 16}).notNull(),
    quotaAwarded: bigint('quota_awarded', {mode: 'number'})
      .notNull()
      .default(0),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_checkins_user_date').on(
      table.userId,
      table.checkinDate,
    ),
    index('idx_checkins_user_created_at').on(table.userId, table.createdAt),
  ],
);

export type CheckinRow = typeof checkins.$inferSelect;
export type NewCheckinRow = typeof checkins.$inferInsert;
