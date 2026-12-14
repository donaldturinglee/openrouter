import {
  bigint,
  bigserial,
  index,
  integer,
  pgTable,
  text,
  varchar,
} from 'drizzle-orm/pg-core';

/** Supported audit log event categories (`ROADMAP.md:359`). */
export const AUDIT_LOG_CATEGORIES = [
  'login',
  'security',
  'operation',
  'access_token',
] as const;

export type AuditLogCategory = (typeof AUDIT_LOG_CATEGORIES)[number];

/**
 * Permanent security & operational audit log table (`audit_logs`, `ROADMAP.md:359`).
 * Independent of consume log cleanup; even when `LOG_DATABASE_URL` or ClickHouse TTL is enabled,
 * `audit_logs` MUST NEVER have a TTL or be deleted by log cleanup.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: bigserial('id', {mode: 'number'}).primaryKey(),
    createdAt: bigint('created_at', {mode: 'number'}).notNull().default(0),
    category: varchar('category', {length: 32}).notNull(),
    action: varchar('action', {length: 128}).notNull(),
    actorUserId: integer('actor_user_id').notNull().default(0),
    actorUsername: varchar('actor_username', {length: 255})
      .notNull()
      .default(''),
    actorRole: integer('actor_role').notNull().default(0),
    targetUserId: integer('target_user_id').notNull().default(0),
    targetType: varchar('target_type', {length: 64}).notNull().default(''),
    targetId: varchar('target_id', {length: 128}).notNull().default(''),
    authMethod: varchar('auth_method', {length: 32}).notNull().default(''),
    accessTokenId: integer('access_token_id').notNull().default(0),
    sessionId: varchar('session_id', {length: 64}).notNull().default(''),
    status: varchar('status', {length: 32}).notNull().default('success'),
    statusCode: integer('status_code').notNull().default(200),
    ip: varchar('ip', {length: 128}).notNull().default(''),
    userAgent: text('user_agent').notNull().default(''),
    requestId: varchar('request_id', {length: 128}).notNull().default(''),
    method: varchar('method', {length: 16}).notNull().default(''),
    path: text('path').notNull().default(''),
    metadata: text('metadata').notNull().default('{}'),
  },
  (table) => [
    index('idx_audit_logs_created_at').on(table.createdAt),
    index('idx_audit_logs_category_created').on(
      table.category,
      table.createdAt,
    ),
    index('idx_audit_logs_actor_created').on(
      table.actorUserId,
      table.createdAt,
    ),
    index('idx_audit_logs_target_created').on(
      table.targetUserId,
      table.createdAt,
    ),
  ],
);

export type AuditLogRow = typeof auditLogs.$inferSelect;
export type NewAuditLogRow = typeof auditLogs.$inferInsert;
