import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Denormalized `(group, model, channel_id)` routing index table (`abilities`),
 * aligned with `new-api/model/ability.go`.
 */
export const abilities = pgTable(
  'abilities',
  {
    group: varchar('group', {length: 64}).notNull(),
    model: varchar('model', {length: 255}).notNull(),
    channelId: integer('channel_id').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    priority: bigint('priority', {mode: 'number'}).default(0),
    weight: integer('weight').notNull().default(0),
    tag: varchar('tag', {length: 255}),
  },
  (table) => [
    primaryKey({
      name: 'pk_abilities',
      columns: [table.group, table.model, table.channelId],
    }),
    index('idx_abilities_channel_id').on(table.channelId),
    index('idx_abilities_priority').on(table.priority),
    index('idx_abilities_weight').on(table.weight),
    index('idx_abilities_tag').on(table.tag),
  ],
);

/** Row shape selected from the `abilities` table. */
export type AbilityRow = typeof abilities.$inferSelect;

/** Row shape inserted into the `abilities` table. */
export type NewAbilityRow = typeof abilities.$inferInsert;
