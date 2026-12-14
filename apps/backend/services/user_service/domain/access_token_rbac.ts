import {
  bigint,
  boolean,
  char,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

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

/**
 * Flat 4-tuple Casbin policy rules (`casbin_rule`, `ROADMAP.md:353, 355`):
 * `(ptype='p', v0=subject, v1=resource, v2=action, v3='allow'|'deny')`.
 */
export const casbinRule = pgTable(
  'casbin_rule',
  {
    id: serial('id').primaryKey(),
    ptype: varchar('ptype', {length: 16}).notNull().default('p'),
    v0: varchar('v0', {length: 128}).notNull().default(''),
    v1: varchar('v1', {length: 128}).notNull().default(''),
    v2: varchar('v2', {length: 128}).notNull().default(''),
    v3: varchar('v3', {length: 128}).notNull().default('allow'),
    v4: varchar('v4', {length: 128}).notNull().default(''),
    v5: varchar('v5', {length: 128}).notNull().default(''),
  },
  (table) => [
    uniqueIndex('unique_casbin_rule_tuple').on(
      table.ptype,
      table.v0,
      table.v1,
      table.v2,
      table.v3,
      table.v4,
      table.v5,
    ),
    index('idx_casbin_rule_subject').on(table.ptype, table.v0),
  ],
);

export type CasbinRuleRow = typeof casbinRule.$inferSelect;
export type NewCasbinRuleRow = typeof casbinRule.$inferInsert;

/**
 * RBAC roles metadata catalog (`authz_roles`, `ROADMAP.md:353, 355`).
 */
export const authzRoles = pgTable(
  'authz_roles',
  {
    id: serial('id').primaryKey(),
    code: varchar('code', {length: 64}).notNull(),
    name: varchar('name', {length: 128}).notNull(),
    description: text('description').notNull().default(''),
    builtin: boolean('builtin').notNull().default(false),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [uniqueIndex('unique_authz_roles_code').on(table.code)],
);

export type AuthzRoleRow = typeof authzRoles.$inferSelect;
export type NewAuthzRoleRow = typeof authzRoles.$inferInsert;
