import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Multi-node cluster instance registry & heartbeat watermarks (`system_instances`, `ROADMAP.md:417`).
 * Each node sends a 30s heartbeat (plus immediate push after applying a 7-topic sync bus tick);
 * nodes silent for over 90s are reported as `stale`.
 */
export const systemInstances = pgTable(
  'system_instances',
  {
    id: serial('id').primaryKey(),
    nodeName: varchar('node_name', {length: 191}).notNull(),
    nodeType: varchar('node_type', {length: 32}).notNull().default('master'),
    host: varchar('host', {length: 191}).notNull().default(''),
    version: varchar('version', {length: 64}).notNull().default('v0.0.0'),
    cpuUsage: doublePrecision('cpu_usage').notNull().default(0),
    memoryUsage: doublePrecision('memory_usage').notNull().default(0),
    diskUsage: doublePrecision('disk_usage').notNull().default(0),
    activeConnections: integer('active_connections').notNull().default(0),
    overloadTripped: boolean('overload_tripped').notNull().default(false),
    syncRevisions: text('sync_revisions').notNull().default('{}'),
    syncErrors: text('sync_errors').notNull().default('{}'),
    startedAt: bigint('started_at', {mode: 'number'}).notNull().default(0),
    lastHeartbeatAt: bigint('last_heartbeat_at', {mode: 'number'})
      .notNull()
      .default(0),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull().default(0),
  },
  (table) => [
    uniqueIndex('idx_system_instances_node_name').on(table.nodeName),
    index('idx_system_instances_last_heartbeat').on(table.lastHeartbeatAt),
  ],
);

export type SystemInstanceRow = typeof systemInstances.$inferSelect;
export type NewSystemInstanceRow = typeof systemInstances.$inferInsert;
