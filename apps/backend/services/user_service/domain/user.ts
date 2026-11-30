import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/** Structured user preferences stored in `users.setting` (`JSONB`). */
export interface UserSettingJson {
  notify_type?: 'email' | 'webhook' | 'bark' | 'gotify';
  quota_warning_threshold?: number;
  quota_warning_enabled?: boolean;
  webhook_url?: string;
  webhook_secret?: string;
  notification_email?: string;
  bark_url?: string;
  gotify_url?: string;
  gotify_token?: string;
  gotify_priority?: number;
  upstream_model_update_notify_enabled?: boolean;
  channel_notify_enabled?: boolean;
  accept_unset_model_ratio_model?: boolean;
  record_ip_log?: boolean;
  sidebar_modules?: string;
  language?: string;
  billing_preference?: string;
  [key: string]: unknown;
}

/** Parses a `users.setting` JSONB object or serialized string into a normalized plain object. */
export function parseUserSetting(
  raw: UserSettingJson | string | null | undefined,
): UserSettingJson {
  if (!raw) {
    return {};
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return {};
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {...(parsed as UserSettingJson)};
      }
      return {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return {...raw};
  }
  return {};
}

/** Serializes `users.setting` into the wire JSON string format expected by console clients and Valkey. */
export function serializeUserSetting(
  setting: UserSettingJson | string | null | undefined,
): string {
  if (typeof setting === 'string') {
    return setting;
  }
  if (!setting || typeof setting !== 'object') {
    return '';
  }
  const keys = Object.keys(setting);
  if (keys.length === 0) {
    return '';
  }
  return JSON.stringify(setting);
}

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
    setting: jsonb('setting').$type<UserSettingJson>().notNull().default({}),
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
    index('index_users_on_github_id').on(table.githubId),
    index('index_users_on_discord_id').on(table.discordId),
    index('index_users_on_oidc_id').on(table.oidcId),
    index('index_users_on_wechat_id').on(table.wechatId),
    index('index_users_on_telegram_id').on(table.telegramId),
    index('index_users_on_linux_do_id').on(table.linuxDoId),
    index('index_users_on_stripe_customer').on(table.stripeCustomer),
    index('index_users_on_role').on(table.role),
    index('index_users_on_inviter_id').on(table.inviterId),
    index('index_users_on_deleted_at').on(table.deletedAt),
  ],
);

/** Row shape selected from the `users` table. */
export type UserRow = typeof users.$inferSelect;

/** Row shape inserted into the `users` table. */
export type NewUserRow = typeof users.$inferInsert;
