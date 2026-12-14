import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Custom OAuth 2.0 / OIDC providers table (`custom_oauth_providers`, `ROADMAP.md:344, 351`).
 * Supports `AuthStyle` (`0` default [behaves as `1`], `1` params, `2` HTTP Basic), PKCE,
 * gjson dot-path claim mapping, and recursive 12-operator `AND`/`OR` `AccessPolicy`.
 */
export const customOauthProviders = pgTable(
  'custom_oauth_providers',
  {
    id: serial('id').primaryKey(),
    slug: varchar('slug', {length: 64}).notNull(),
    name: varchar('name', {length: 128}).notNull(),
    icon: text('icon').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    wellKnown: text('well_known').notNull().default(''),
    issuer: text('issuer').notNull().default(''),
    clientId: text('client_id').notNull(),
    clientSecret: text('client_secret').notNull(),
    authorizationEndpoint: text('authorization_endpoint').notNull(),
    tokenEndpoint: text('token_endpoint').notNull(),
    userinfoEndpoint: text('userinfo_endpoint').notNull().default(''),
    scopes: text('scopes').notNull().default('openid profile email'),
    authStyle: integer('auth_style').notNull().default(0),
    usePkce: boolean('use_pkce').notNull().default(true),
    idPath: varchar('id_path', {length: 255}).notNull().default('sub'),
    usernamePath: varchar('username_path', {length: 255})
      .notNull()
      .default('preferred_username'),
    displayNamePath: varchar('display_name_path', {length: 255})
      .notNull()
      .default('name'),
    emailPath: varchar('email_path', {length: 255}).notNull().default('email'),
    emailVerifiedPath: varchar('email_verified_path', {length: 255})
      .notNull()
      .default('email_verified'),
    accessPolicy: text('access_policy').notNull().default(''),
    accessDeniedMessage: text('access_denied_message').notNull().default(''),
    autoRegister: boolean('auto_register').notNull().default(true),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_custom_oauth_providers_slug').on(table.slug),
    index('idx_custom_oauth_providers_enabled').on(table.enabled),
  ],
);

export type CustomOauthProviderRow = typeof customOauthProviders.$inferSelect;
export type NewCustomOauthProviderRow =
  typeof customOauthProviders.$inferInsert;

/**
 * User bindings to custom OAuth/OIDC providers (`user_oauth_bindings`, `ROADMAP.md:344, 351`).
 */
export const userOauthBindings = pgTable(
  'user_oauth_bindings',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    providerId: integer('provider_id').notNull(),
    externalId: varchar('external_id', {length: 255}).notNull(),
    externalUsername: varchar('external_username', {length: 255})
      .notNull()
      .default(''),
    externalEmail: varchar('external_email', {length: 255})
      .notNull()
      .default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_user_oauth_bindings_provider_external').on(
      table.providerId,
      table.externalId,
    ),
    uniqueIndex('unique_user_oauth_bindings_user_provider').on(
      table.userId,
      table.providerId,
    ),
    index('idx_user_oauth_bindings_user_id').on(table.userId),
    index('idx_user_oauth_bindings_provider_id').on(table.providerId),
  ],
);

export type UserOauthBindingRow = typeof userOauthBindings.$inferSelect;
export type NewUserOauthBindingRow = typeof userOauthBindings.$inferInsert;

/**
 * Single-owner external identity claims (`external_identity_claims`, `ROADMAP.md:344, 349`).
 * Enforces database-level single ownership of external identities (such as Telegram OIDC `sub`,
 * GitHub numeric ID, OIDC, Discord, LinuxDO, WeChat, and custom OAuth subjects).
 */
export const externalIdentityClaims = pgTable(
  'external_identity_claims',
  {
    id: serial('id').primaryKey(),
    providerType: varchar('provider_type', {length: 32}).notNull(),
    providerKey: varchar('provider_key', {length: 128}).notNull(),
    externalId: varchar('external_id', {length: 255}).notNull(),
    userId: integer('user_id').notNull(),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_external_identity_claims_owner').on(
      table.providerType,
      table.providerKey,
      table.externalId,
    ),
    index('idx_external_identity_claims_user_id').on(table.userId),
  ],
);

export type ExternalIdentityClaimRow =
  typeof externalIdentityClaims.$inferSelect;
export type NewExternalIdentityClaimRow =
  typeof externalIdentityClaims.$inferInsert;
