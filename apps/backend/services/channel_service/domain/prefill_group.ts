import {sql} from 'drizzle-orm';
import {
  bigint,
  index,
  jsonb,
  pgTable,
  serial,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/** Supported prefill group categories (`model`, `tag`, `endpoint`). */
export type PrefillGroupType = 'model' | 'tag' | 'endpoint';

/**
 * Reusable prefill groups table (`prefill_groups`), aligned with `new-api/model/prefill_group.go`.
 * Uses partial unique index `uk_prefill_name WHERE deleted_at IS NULL` so soft-deleted names can be reused.
 */
export const prefillGroups = pgTable(
  'prefill_groups',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', {length: 64}).notNull(),
    type: varchar('type', {length: 32}).notNull(),
    items: jsonb('items').$type<unknown>().notNull().default([]),
    description: varchar('description', {length: 255}).notNull().default(''),
    createdTime: bigint('created_time', {mode: 'number'}).notNull().default(0),
    updatedTime: bigint('updated_time', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('uk_prefill_name')
      .on(table.name)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_prefill_groups_type').on(table.type),
    index('idx_prefill_groups_deleted_at').on(table.deletedAt),
  ],
);

/** Row shape selected from the `prefill_groups` table. */
export type PrefillGroupRow = typeof prefillGroups.$inferSelect;

/** Row shape inserted into the `prefill_groups` table. */
export type NewPrefillGroupRow = typeof prefillGroups.$inferInsert;
