import {
  bigint,
  boolean,
  check,
  primaryKey,
  char,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';
import {sql} from 'drizzle-orm';
import {users} from './user.js';

/**
 * Scoped personal access tokens (`user_access_tokens`, `ROADMAP.md:353-354`).
 * Format: `nap_` + 43 base62 characters; only SHA-256 `token_hash` and a 4-character `token_hint`
 * are persisted. Capped at 20 tokens per user; `last_used_at`/`last_used_ip` updated at most every 60s.
 */
export const userAccessTokens = pgTable(
  'user_access_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    name: varchar('name', {length: 128}).notNull(),
    tokenHash: char('token_hash', {length: 64}).notNull(),
    tokenHint: varchar('token_hint', {length: 16}).notNull(),
    scopes: text('scopes').notNull().default('[]'),
    expiresAt: bigint('expires_at', {mode: 'number'}).notNull().default(0),
    lastUsedAt: bigint('last_used_at', {mode: 'number'}).notNull().default(0),
    lastUsedIp: varchar('last_used_ip', {length: 128}).notNull().default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_user_access_tokens_token_hash').on(table.tokenHash),
    index('idx_user_access_tokens_user_id').on(table.userId),
    index('idx_user_access_tokens_expires_at').on(table.expiresAt),
  ],
);

export type UserAccessTokenRow = typeof userAccessTokens.$inferSelect;
export type NewUserAccessTokenRow = typeof userAccessTokens.$inferInsert;

/** Built-in roles carry a console level. An optional personal role stores a user's permission exceptions. */
export const roles = pgTable(
  'roles',
  {
    id: serial('id').primaryKey(),
    code: varchar('code', {length: 64}).notNull(),
    name: varchar('name', {length: 128}).notNull(),
    description: text('description').notNull().default(''),
    builtin: boolean('builtin').notNull().default(false),
    level: integer('level').notNull().default(0),
    ownerUserId: integer('owner_user_id').references(() => users.id, {
      onDelete: 'cascade',
    }),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (t) => [
    uniqueIndex('unique_roles_code').on(t.code),
    uniqueIndex('unique_roles_owner').on(t.ownerUserId),
    check(
      'roles_personal_level',
      sql`${t.ownerUserId} IS NULL OR (${t.level}=0 AND NOT ${t.builtin})`,
    ),
  ],
);

export const permissions = pgTable(
  'permissions',
  {
    id: serial('id').primaryKey(),
    resource: varchar('resource', {length: 128}).notNull(),
    action: varchar('action', {length: 128}).notNull(),
  },
  (t) => [
    uniqueIndex('unique_permissions_resource_action').on(t.resource, t.action),
  ],
);

export const userRoles = pgTable(
  'user_roles',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, {onDelete: 'cascade'}),
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id, {onDelete: 'cascade'}),
  },
  (t) => [
    primaryKey({columns: [t.userId, t.roleId]}),
    index('index_user_roles_role').on(t.roleId),
  ],
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id, {onDelete: 'cascade'}),
    permissionId: integer('permission_id')
      .notNull()
      .references(() => permissions.id, {onDelete: 'cascade'}),
    effect: varchar('effect', {length: 5})
      .$type<'allow' | 'deny'>()
      .notNull()
      .default('allow'),
  },
  (t) => [
    primaryKey({columns: [t.roleId, t.permissionId]}),
    index('index_role_permissions_permission').on(t.permissionId),
    check('role_permissions_effect', sql`${t.effect} IN ('allow','deny')`),
  ],
);
