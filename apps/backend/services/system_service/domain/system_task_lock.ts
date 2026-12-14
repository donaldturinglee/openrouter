import {bigint, index, integer, pgTable, varchar} from 'drizzle-orm/pg-core';

/**
 * Distributed database lease lock table (`system_task_locks`, `ROADMAP.md:417, 419`).
 * Enforces 60s database lease + 20s renewal heartbeat + SQL lease fencing + 30s stale lock cleanup
 * so multi-master clusters execute each scheduled task on at most one live owner and safely take over expired leases.
 */
export const systemTaskLocks = pgTable(
  'system_task_locks',
  {
    lockKey: varchar('lock_key', {length: 191}).primaryKey(),
    taskId: integer('task_id').notNull().default(0),
    ownerNode: varchar('owner_node', {length: 191}).notNull(),
    leaseToken: varchar('lease_token', {length: 128}).notNull(),
    leaseExpiresAt: bigint('lease_expires_at', {mode: 'number'}).notNull(),
    acquiredAt: bigint('acquired_at', {mode: 'number'}).notNull().default(0),
    renewedAt: bigint('renewed_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [index('idx_system_task_locks_expires').on(table.leaseExpiresAt)],
);

export type SystemTaskLockRow = typeof systemTaskLocks.$inferSelect;
export type NewSystemTaskLockRow = typeof systemTaskLocks.$inferInsert;
