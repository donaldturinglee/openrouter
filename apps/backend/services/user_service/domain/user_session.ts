import {
  bigint,
  char,
  index,
  integer,
  pgTable,
  text,
  varchar,
} from 'drizzle-orm/pg-core';

/** Persisted status values for `user_sessions` (`'revoking'` exists only as a Valkey deny tombstone). */
export type UserSessionPersistedStatus = 'active' | 'revoked';

/**
 * Browser login sessions table (`user_sessions`).
 * Keyed by UUID `sid`; tracks monotonic session and user auth versions plus refresh-token rotation hashes.
 */
export const userSessions = pgTable(
  'user_sessions',
  {
    sid: varchar('sid', {length: 64}).primaryKey(),
    userId: integer('user_id').notNull(),
    version: bigint('version', {mode: 'number'}).notNull().default(1),
    userAuthVersion: bigint('user_auth_version', {mode: 'number'}).notNull(),
    status: varchar('status', {length: 16}).notNull(),
    refreshHash: char('refresh_hash', {length: 64}).notNull(),
    previousRefreshHash: varchar('previous_refresh_hash', {length: 64})
      .notNull()
      .default(''),
    previousValidUntil: bigint('previous_valid_until', {mode: 'number'})
      .notNull()
      .default(0),
    loginMethod: varchar('login_method', {length: 32}).notNull(),
    ip: varchar('ip', {length: 64}).notNull().default(''),
    userAgent: text('user_agent').notNull().default(''),
    createdAt: bigint('created_at', {mode: 'number'}).notNull(),
    lastActiveAt: bigint('last_active_at', {mode: 'number'}).notNull(),
    expiresAt: bigint('expires_at', {mode: 'number'}).notNull(),
    revokedAt: bigint('revoked_at', {mode: 'number'}).notNull().default(0),
    revokedReason: varchar('revoked_reason', {length: 64})
      .notNull()
      .default(''),
  },
  (table) => [
    index('idx_user_sessions_user_status_expiry').on(
      table.userId,
      table.status,
      table.expiresAt,
    ),
    index('idx_user_sessions_user_created').on(table.userId, table.createdAt),
    index('idx_user_sessions_status_revoked').on(table.status, table.revokedAt),
    index('idx_user_sessions_expires_at').on(table.expiresAt),
  ],
);

/** Row shape selected from `user_sessions`. */
export type UserSessionRow = typeof userSessions.$inferSelect;

/** Row shape inserted into `user_sessions`. */
export type NewUserSessionRow = typeof userSessions.$inferInsert;
