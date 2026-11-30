import {
  bigserial,
  char,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Single-use authentication ceremonies table (`auth_flows`).
 * Stores only the HMAC-SHA256 `token_hash` and supports single-transaction atomic consumption.
 */
export const authFlows = pgTable(
  'auth_flows',
  {
    id: bigserial('id', {mode: 'number'}).primaryKey(),
    tokenHash: char('token_hash', {length: 64}).notNull(),
    purpose: varchar('purpose', {length: 32}).notNull(),
    provider: varchar('provider', {length: 64}).notNull().default(''),
    intent: varchar('intent', {length: 16}).notNull().default(''),
    userId: integer('user_id').notNull().default(0),
    sessionId: varchar('session_id', {length: 64}).notNull().default(''),
    payload: text('payload').notNull().default(''),
    createdAt: timestamp('created_at', {withTimezone: true})
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', {withTimezone: true}).notNull(),
    consumedAt: timestamp('consumed_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('unique_auth_flows_token_hash').on(table.tokenHash),
    index('idx_auth_flow_purpose_expiry').on(table.purpose, table.expiresAt),
    index('idx_auth_flows_user_id').on(table.userId),
    index('idx_auth_flows_session_id').on(table.sessionId),
    index('idx_auth_flows_consumed_at').on(table.consumedAt),
  ],
);

/** Row shape selected from `auth_flows`. */
export type AuthFlowRow = typeof authFlows.$inferSelect;

/** Row shape inserted into `auth_flows`. */
export type NewUserAuthFlowRow = typeof authFlows.$inferInsert;
