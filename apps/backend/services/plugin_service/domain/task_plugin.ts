import {
  bigint,
  boolean,
  index,
  pgTable,
  serial,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Installed & overridden Task/Relay/Request-Processing JS Plugins (`task_plugins`, `ROADMAP.md:385`).
 * Layered on top of built-in factory plugins with composite unique `(key, version)`.
 */
export const taskPlugins = pgTable(
  'task_plugins',
  {
    id: serial('id').primaryKey(),
    key: varchar('key', {length: 128}).notNull(),
    version: varchar('version', {length: 64}).notNull(),
    name: varchar('name', {length: 255}).notNull().default(''),
    author: varchar('author', {length: 128}).notNull().default(''),
    description: text('description').notNull().default(''),
    source: text('source').notNull(),
    sourceHash: varchar('source_hash', {length: 64}).notNull(),
    icon: text('icon').notNull().default(''),
    origin: varchar('origin', {length: 32}).notNull().default('manual'),
    enabled: boolean('enabled').notNull().default(true),
    active: boolean('active').notNull().default(true),
    remark: text('remark').notNull().default(''),
    readme: text('readme').notNull().default(''),
    changelog: text('changelog').notNull().default(''),
    metaJson: text('meta_json').notNull().default('{}'),
    createdAt: bigint('created_at', {mode: 'number'}).notNull(),
    updatedAt: bigint('updated_at', {mode: 'number'}).notNull(),
  },
  (table) => [
    uniqueIndex('unique_task_plugins_key_version').on(table.key, table.version),
    index('idx_task_plugins_key_active_enabled').on(
      table.key,
      table.active,
      table.enabled,
    ),
  ],
);

export type TaskPluginRow = typeof taskPlugins.$inferSelect;
export type NewTaskPluginRow = typeof taskPlugins.$inferInsert;
