import {
  bigint,
  boolean,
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

/** Supported subscription duration units (`new-api/model/subscription.go`). */
export const SUBSCRIPTION_DURATION_UNITS = [
  'year',
  'month',
  'day',
  'hour',
  'custom',
] as const;

export type SubscriptionDurationUnit =
  (typeof SUBSCRIPTION_DURATION_UNITS)[number];

/** Supported periodic quota reset modes (`new-api/model/subscription.go`). */
export const SUBSCRIPTION_RESET_PERIODS = [
  'never',
  'daily',
  'weekly',
  'monthly',
  'custom',
] as const;

export type SubscriptionResetPeriod =
  (typeof SUBSCRIPTION_RESET_PERIODS)[number];

/** Lifecycle statuses for `user_subscriptions`. */
export const USER_SUBSCRIPTION_STATUS = {
  ACTIVE: 'active',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;

export type UserSubscriptionStatus =
  (typeof USER_SUBSCRIPTION_STATUS)[keyof typeof USER_SUBSCRIPTION_STATUS];

/** Lifecycle statuses for `subscription_pre_consume_records`. */
export const SUBSCRIPTION_PRE_CONSUME_STATUS = {
  PRE_CONSUMED: 'pre_consumed',
  SETTLED: 'settled',
  REFUNDED: 'refunded',
} as const;

export type SubscriptionPreConsumeStatus =
  (typeof SUBSCRIPTION_PRE_CONSUME_STATUS)[keyof typeof SUBSCRIPTION_PRE_CONSUME_STATUS];

/**
 * Subscription plans catalog table (`subscription_plans`).
 * Enforces USD pricing (`currency = 'USD'`, `price_amount <= 9999`), periodic quota resets,
 * `allow_wallet_overflow`, and `upgrade_group` / `downgrade_group` lifecycle rules.
 */
export const subscriptionPlans = pgTable(
  'subscription_plans',
  {
    id: serial('id').primaryKey(),
    title: varchar('title', {length: 128}).notNull(),
    subtitle: varchar('subtitle', {length: 255}).notNull().default(''),
    description: text('description').notNull().default(''),
    currency: varchar('currency', {length: 16}).notNull().default('USD'),
    priceAmount: doublePrecision('price_amount').notNull().default(0),
    durationUnit: varchar('duration_unit', {length: 32})
      .notNull()
      .default('month'),
    durationValue: integer('duration_value').notNull().default(1),
    customSeconds: bigint('custom_seconds', {mode: 'number'})
      .notNull()
      .default(0),
    totalQuota: bigint('total_quota', {mode: 'number'}).notNull().default(0),
    resetPeriod: varchar('reset_period', {length: 32})
      .notNull()
      .default('never'),
    customResetSeconds: bigint('custom_reset_seconds', {mode: 'number'})
      .notNull()
      .default(0),
    maxPurchasePerUser: integer('max_purchase_per_user').notNull().default(0),
    allowWalletOverflow: boolean('allow_wallet_overflow')
      .notNull()
      .default(true),
    upgradeGroup: varchar('upgrade_group', {length: 64}).notNull().default(''),
    downgradeGroup: varchar('downgrade_group', {length: 64})
      .notNull()
      .default(''),
    models: text('models').notNull().default(''),
    sortOrder: integer('sort_order').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    creemProductId: varchar('creem_product_id', {length: 128})
      .notNull()
      .default(''),
    waffoPancakeProductId: varchar('waffo_pancake_product_id', {length: 128})
      .notNull()
      .default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    index('idx_subscription_plans_enabled_sort').on(
      table.enabled,
      table.sortOrder,
      table.id,
    ),
    index('idx_subscription_plans_deleted_at').on(table.deletedAt),
  ],
);

export type SubscriptionPlanRow = typeof subscriptionPlans.$inferSelect;
export type NewSubscriptionPlanRow = typeof subscriptionPlans.$inferInsert;

/**
 * Subscription purchase orders table (`subscription_orders`).
 * Supports `balance`, `epay`, `stripe`, `creem`, and `waffo_pancake` (`WAFFO_PANCAKE_SUB-` prefix).
 */
export const subscriptionOrders = pgTable(
  'subscription_orders',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    planId: integer('plan_id').notNull(),
    tradeNo: varchar('trade_no', {length: 128}).notNull(),
    paymentMethod: varchar('payment_method', {length: 64})
      .notNull()
      .default(''),
    subPaymentType: varchar('sub_payment_type', {length: 64})
      .notNull()
      .default(''),
    priceAmount: doublePrecision('price_amount').notNull().default(0),
    currency: varchar('currency', {length: 16}).notNull().default('USD'),
    money: doublePrecision('money').notNull().default(0),
    quotaDeducted: bigint('quota_deducted', {mode: 'number'})
      .notNull()
      .default(0),
    status: varchar('status', {length: 32}).notNull().default('pending'),
    userSubscriptionId: integer('user_subscription_id').notNull().default(0),
    createTime: bigint('create_time', {mode: 'number'}).notNull().default(0),
    completeTime: bigint('complete_time', {mode: 'number'})
      .notNull()
      .default(0),
    other: text('other').notNull().default(''),
  },
  (table) => [
    uniqueIndex('unique_subscription_orders_trade_no').on(table.tradeNo),
    index('idx_subscription_orders_user_id').on(table.userId, table.createTime),
    index('idx_subscription_orders_plan_id').on(table.planId),
    index('idx_subscription_orders_status').on(table.status),
  ],
);

export type SubscriptionOrderRow = typeof subscriptionOrders.$inferSelect;
export type NewSubscriptionOrderRow = typeof subscriptionOrders.$inferInsert;

/**
 * Active and historical user subscription bindings (`user_subscriptions`).
 * Locked with `FOR UPDATE` ordered by `end_time ASC, id ASC` during multi-subscription consumption.
 */
export const userSubscriptions = pgTable(
  'user_subscriptions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    planId: integer('plan_id').notNull(),
    planTitleSnapshot: varchar('plan_title_snapshot', {length: 128})
      .notNull()
      .default(''),
    source: varchar('source', {length: 32}).notNull().default('purchase'),
    orderId: integer('order_id').notNull().default(0),
    status: varchar('status', {length: 32}).notNull().default('active'),
    startTime: bigint('start_time', {mode: 'number'}).notNull().default(0),
    endTime: bigint('end_time', {mode: 'number'}).notNull().default(0),
    amountTotal: bigint('amount_total', {mode: 'number'}).notNull().default(0),
    amountUsed: bigint('amount_used', {mode: 'number'}).notNull().default(0),
    resetPeriod: varchar('reset_period', {length: 32})
      .notNull()
      .default('never'),
    customResetSeconds: bigint('custom_reset_seconds', {mode: 'number'})
      .notNull()
      .default(0),
    nextResetTime: bigint('next_reset_time', {mode: 'number'})
      .notNull()
      .default(0),
    lastResetTime: bigint('last_reset_time', {mode: 'number'})
      .notNull()
      .default(0),
    resetCount: integer('reset_count').notNull().default(0),
    allowWalletOverflow: boolean('allow_wallet_overflow')
      .notNull()
      .default(true),
    upgradeGroup: varchar('upgrade_group', {length: 64}).notNull().default(''),
    downgradeGroup: varchar('downgrade_group', {length: 64})
      .notNull()
      .default(''),
    prevUserGroup: varchar('prev_user_group', {length: 64})
      .notNull()
      .default(''),
    modelsSnapshot: text('models_snapshot').notNull().default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    index('idx_user_subscriptions_consume_order').on(
      table.userId,
      table.status,
      table.endTime,
      table.id,
    ),
    index('idx_user_subscriptions_status_end_time').on(
      table.status,
      table.endTime,
    ),
    index('idx_user_subscriptions_status_next_reset').on(
      table.status,
      table.nextResetTime,
    ),
    index('idx_user_subscriptions_plan_id').on(table.planId),
    index('idx_user_subscriptions_deleted_at').on(table.deletedAt),
  ],
);

export type UserSubscriptionRow = typeof userSubscriptions.$inferSelect;
export type NewUserSubscriptionRow = typeof userSubscriptions.$inferInsert;

/**
 * Per-request idempotent subscription pre-consumption ledger (`subscription_pre_consume_records`).
 * Unique index on `request_id` keeps pre-consumption idempotent; rows not updated for 7 days are swept every 30m.
 */
export const subscriptionPreConsumeRecords = pgTable(
  'subscription_pre_consume_records',
  {
    id: serial('id').primaryKey(),
    requestId: varchar('request_id', {length: 128}).notNull(),
    userId: integer('user_id').notNull(),
    userSubscriptionId: integer('user_subscription_id').notNull(),
    planId: integer('plan_id').notNull().default(0),
    modelName: varchar('model_name', {length: 255}).notNull().default(''),
    amount: bigint('amount', {mode: 'number'}).notNull().default(0),
    status: varchar('status', {length: 32}).notNull().default('pre_consumed'),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_sub_pre_consume_request_id').on(table.requestId),
    index('idx_sub_pre_consume_user_sub_id').on(table.userSubscriptionId),
    index('idx_sub_pre_consume_updated_at').on(table.updatedAt),
  ],
);

export type SubscriptionPreConsumeRecordRow =
  typeof subscriptionPreConsumeRecords.$inferSelect;
export type NewSubscriptionPreConsumeRecordRow =
  typeof subscriptionPreConsumeRecords.$inferInsert;
