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
import {sql} from 'drizzle-orm';

/** Structured user preferences stored in `users.setting` (`JSONB`). */
export interface UserSettingJson {
  notify_type?: 'email' | 'webhook' | 'bark' | 'gotify';
  webhook_url?: string;
  webhook_secret?: string;
  notification_email?: string;
  bark_url?: string;
  gotify_url?: string;
  gotify_token?: string;
  gotify_priority?: number;
  upstream_model_update_notify_enabled?: boolean;
  channel_notify_enabled?: boolean;
  record_ip_log?: boolean;
  sidebar_modules?: string;
  language?: string;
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
 */
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    username: varchar('username', {length: 255}).notNull(),
    displayName: varchar('display_name', {length: 255}).notNull().default(''),
    usedQuota: bigint('used_quota', {mode: 'number'}).notNull().default(0),
    requestCount: integer('request_count').notNull().default(0),
    setting: jsonb('setting').$type<UserSettingJson>().notNull().default({}),
    remark: varchar('remark', {length: 255}).notNull().default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('unique_users_username').on(table.username),
    index('index_users_on_display_name').on(table.displayName),
    index('index_users_on_deleted_at').on(table.deletedAt),
  ],
);

/** Each console user owns one set of credentials. Profile and usage data stay on the user. */
export const accounts = pgTable(
  'accounts',
  {
    userId: integer('user_id')
      .primaryKey()
      .references(() => users.id, {onDelete: 'cascade'}),
    password: text('password_hash').notNull(),
    email: varchar('email', {length: 50}).notNull().default(''),
    status: integer('status').notNull().default(1),
    authVersion: bigint('auth_version', {mode: 'number'}).notNull().default(1),
    lastLoginAt: bigint('last_login_at', {mode: 'number'}).notNull().default(0),
    githubId: varchar('github_id', {length: 255}).notNull().default(''),
    discordId: varchar('discord_id', {length: 255}).notNull().default(''),
    oidcId: varchar('oidc_id', {length: 255}).notNull().default(''),
    wechatId: varchar('wechat_id', {length: 255}).notNull().default(''),
    telegramId: varchar('telegram_id', {length: 255}).notNull().default(''),
    linuxDoId: varchar('linux_do_id', {length: 255}).notNull().default(''),
  },
  (table) => [
    index('index_accounts_on_email').on(sql`lower(${table.email})`),
    index('index_accounts_on_github_id').on(table.githubId),
    index('index_accounts_on_discord_id').on(table.discordId),
    index('index_accounts_on_oidc_id').on(table.oidcId),
    index('index_accounts_on_wechat_id').on(table.wechatId),
    index('index_accounts_on_telegram_id').on(table.telegramId),
    index('index_accounts_on_linux_do_id').on(table.linuxDoId),
  ],
);
export type UserProfileRow = typeof users.$inferSelect;
export type AccountRow = typeof accounts.$inferSelect;
/** Internal joined identity. Password hashes are only used by the authentication services. */
export type UserRow = UserProfileRow &
  Omit<AccountRow, 'userId'> & {role: number};
export type NewUserRow = typeof users.$inferInsert;
