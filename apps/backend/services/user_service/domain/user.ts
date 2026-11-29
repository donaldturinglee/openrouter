import {
  bigint,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Users table (`users`).
 * All four quota accounting columns (`quota`, `used_quota`, `aff_quota`, `aff_history`)
 * are strictly 64-bit PostgreSQL `BIGINT` (`int8`), verified at startup.
 */
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    username: varchar('username', {length: 255}).notNull(),
    password: text('password').notNull(),
    displayName: varchar('display_name', {length: 255}).notNull().default(''),
    role: integer('role').notNull().default(1),
    status: integer('status').notNull().default(1),
    email: varchar('email', {length: 50}).notNull().default(''),
    githubId: varchar('github_id', {length: 255}).notNull().default(''),
    discordId: varchar('discord_id', {length: 255}).notNull().default(''),
    oidcId: varchar('oidc_id', {length: 255}).notNull().default(''),
    wechatId: varchar('wechat_id', {length: 255}).notNull().default(''),
    telegramId: varchar('telegram_id', {length: 255}).notNull().default(''),
    linuxDoId: varchar('linux_do_id', {length: 255}).notNull().default(''),
    quota: bigint('quota', {mode: 'number'}).notNull().default(0),
    usedQuota: bigint('used_quota', {mode: 'number'}).notNull().default(0),
    affQuota: bigint('aff_quota', {mode: 'number'}).notNull().default(0),
    affHistory: bigint('aff_history', {mode: 'number'}).notNull().default(0),
    requestCount: integer('request_count').notNull().default(0),
    group: varchar('group', {length: 64}).notNull().default('default'),
    affCode: varchar('aff_code', {length: 32}),
    affCount: integer('aff_count').notNull().default(0),
    inviterId: integer('inviter_id').notNull().default(0),
    setting: text('setting').notNull().default(''),
    remark: varchar('remark', {length: 255}).notNull().default(''),
    stripeCustomer: varchar('stripe_customer', {length: 64})
      .notNull()
      .default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    lastLoginAt: bigint('last_login_at', {mode: 'number'}).notNull().default(0),
    authVersion: bigint('auth_version', {mode: 'number'}).notNull().default(1),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('unique_users_username').on(table.username),
    uniqueIndex('unique_users_aff_code').on(table.affCode),
    index('index_users_on_display_name').on(table.displayName),
    index('index_users_on_email').on(table.email),
    index('index_users_on_role').on(table.role),
    index('index_users_on_inviter_id').on(table.inviterId),
    index('index_users_on_deleted_at').on(table.deletedAt),
  ],
);

/** Row shape selected from the `users` table. */
export type UserRow = typeof users.$inferSelect;

/** Row shape inserted into the `users` table. */
export type NewUserRow = typeof users.$inferInsert;
