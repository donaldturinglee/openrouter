import {
  bigint,
  doublePrecision,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/** Supported wallet top-up gateway identifiers (`ROADMAP.md:318`). */
export const TOP_UP_GATEWAYS = [
  'epay',
  'stripe',
  'creem',
  'waffo',
  'waffo_pancake',
] as const;

export type TopUpGateway = (typeof TOP_UP_GATEWAYS)[number];

/** Lifecycle statuses for `top_ups`. */
export const TOP_UP_STATUS = {
  PENDING: 'pending',
  SUCCESS: 'success',
  FAILED: 'failed',
  CLOSED: 'closed',
} as const;

export type TopUpStatus = (typeof TOP_UP_STATUS)[keyof typeof TOP_UP_STATUS];

/** Status enum for `redemptions` (`new-api/common/constants.go`). */
export const REDEMPTION_STATUS = {
  ENABLED: 1,
  DISABLED: 2,
  USED: 3,
} as const;

export type RedemptionStatusValue =
  (typeof REDEMPTION_STATUS)[keyof typeof REDEMPTION_STATUS];

/**
 * Wallet top-up orders table (`top_ups`).
 * Unit contract (`ROADMAP.md:318`):
 * - `epay`, `waffo`, `waffo_pancake`: `amount` stores purchased units; credits `amount * QuotaPerUnit`.
 * - `stripe`: credits `money * QuotaPerUnit` (`amount` <= 10,000).
 * - `creem`: `amount` stores RAW QUOTA directly; credits `amount` WITHOUT multiplying by `QuotaPerUnit`!
 */
export const topUps = pgTable(
  'top_ups',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    amount: bigint('amount', {mode: 'number'}).notNull().default(0),
    money: doublePrecision('money').notNull().default(0),
    currency: varchar('currency', {length: 16}).notNull().default('USD'),
    tradeNo: varchar('trade_no', {length: 128}).notNull(),
    paymentMethod: varchar('payment_method', {length: 64})
      .notNull()
      .default(''),
    subPaymentType: varchar('sub_payment_type', {length: 64})
      .notNull()
      .default(''),
    createTime: bigint('create_time', {mode: 'number'}).notNull().default(0),
    completeTime: bigint('complete_time', {mode: 'number'})
      .notNull()
      .default(0),
    status: varchar('status', {length: 32}).notNull().default('pending'),
    other: text('other').notNull().default(''),
  },
  (table) => [
    uniqueIndex('unique_top_ups_trade_no').on(table.tradeNo),
    index('idx_top_ups_user_create_time').on(table.userId, table.createTime),
    index('idx_top_ups_status').on(table.status),
    index('idx_top_ups_create_time').on(table.createTime),
  ],
);

export type TopUpRow = typeof topUps.$inferSelect;
export type NewTopUpRow = typeof topUps.$inferInsert;

/**
 * Redemption codes table (`redemptions`).
 * Uses 32-character lowercase hex UUID keys, names of 1..20 chars, soft-delete via `deleted_at`,
 * and atomic CAS `WHERE key = ? AND status = 1` redemption.
 */
export const redemptions = pgTable(
  'redemptions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().default(0),
    key: varchar('key', {length: 32}).notNull(),
    status: integer('status').notNull().default(REDEMPTION_STATUS.ENABLED),
    name: varchar('name', {length: 100}).notNull().default(''),
    quota: bigint('quota', {mode: 'number'}).notNull().default(100),
    createdTime: bigint('created_time', {mode: 'number'}).notNull().default(0),
    redeemedTime: bigint('redeemed_time', {mode: 'number'})
      .notNull()
      .default(0),
    usedUserId: integer('used_user_id').notNull().default(0),
    expiredTime: bigint('expired_time', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('unique_redemptions_key').on(table.key),
    index('idx_redemptions_name').on(table.name),
    index('idx_redemptions_status').on(table.status),
    index('idx_redemptions_used_user_id').on(table.usedUserId),
    index('idx_redemptions_created_time').on(table.createdTime),
    index('idx_redemptions_deleted_at').on(table.deletedAt),
  ],
);

export type RedemptionRow = typeof redemptions.$inferSelect;
export type NewRedemptionRow = typeof redemptions.$inferInsert;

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
