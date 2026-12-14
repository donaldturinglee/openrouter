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
 * TOTP two-factor authentication state table (`two_fas`, `ROADMAP.md:337-338`).
 * `secret` is stored encrypted at rest (AES-256-GCM under `CRYPTO_SECRET`); plaintext secrets
 * are never stored in `auth_flows` or audit logs.
 */
export const twoFas = pgTable(
  'two_fas',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    secret: text('secret').notNull(),
    isEnabled: boolean('is_enabled').notNull().default(false),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: bigint('locked_until', {mode: 'number'}).notNull().default(0),
    lastUsedStep: bigint('last_used_step', {mode: 'number'})
      .notNull()
      .default(-1),
    enabledAt: bigint('enabled_at', {mode: 'number'}).notNull().default(0),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_two_fas_user_id').on(table.userId),
    index('idx_two_fas_is_enabled').on(table.isEnabled),
  ],
);

export type TwoFaRow = typeof twoFas.$inferSelect;
export type NewTwoFaRow = typeof twoFas.$inferInsert;

/**
 * Single-use bcrypt-hashed TOTP recovery codes (`two_fa_backup_codes`, `ROADMAP.md:337-338`).
 * Four codes are generated during `POST /api/user/2fa/setup` or `POST /api/user/2fa/backup_codes`.
 */
export const twoFaBackupCodes = pgTable(
  'two_fa_backup_codes',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    codeHash: text('code_hash').notNull(),
    usedAt: bigint('used_at', {mode: 'number'}),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    index('idx_two_fa_backup_codes_user_id').on(table.userId),
    index('idx_two_fa_backup_codes_user_unused').on(table.userId, table.usedAt),
  ],
);

export type TwoFaBackupCodeRow = typeof twoFaBackupCodes.$inferSelect;
export type NewTwoFaBackupCodeRow = typeof twoFaBackupCodes.$inferInsert;

/**
 * WebAuthn / Passkey credentials table (`passkey_credentials`, `ROADMAP.md:337, 339-340`).
 * Enforces `user_id` uniqueness: one passkey per user, and re-registration replaces the old credential.
 */
export const passkeyCredentials = pgTable(
  'passkey_credentials',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull(),
    credentialId: varchar('credential_id', {length: 512}).notNull(),
    publicKey: text('public_key').notNull(),
    algorithm: integer('algorithm').notNull().default(-7),
    signCount: bigint('sign_count', {mode: 'number'}).notNull().default(0),
    rpId: varchar('rp_id', {length: 255}).notNull().default(''),
    transports: text('transports').notNull().default('[]'),
    aaguid: varchar('aaguid', {length: 64}).notNull().default(''),
    backupEligible: boolean('backup_eligible').notNull().default(false),
    backupState: boolean('backup_state').notNull().default(false),
    displayName: varchar('display_name', {length: 128}).notNull().default(''),
    lastUsedAt: bigint('last_used_at', {mode: 'number'}).notNull().default(0),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('unique_passkey_credentials_user_id').on(table.userId),
    uniqueIndex('unique_passkey_credentials_credential_id').on(
      table.credentialId,
    ),
    index('idx_passkey_credentials_rp_id').on(table.rpId),
  ],
);

export type PasskeyCredentialRow = typeof passkeyCredentials.$inferSelect;
export type NewPasskeyCredentialRow = typeof passkeyCredentials.$inferInsert;
