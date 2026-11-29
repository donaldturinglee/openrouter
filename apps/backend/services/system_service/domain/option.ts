import {pgTable, text} from 'drizzle-orm/pg-core';

/** Dynamic key/value runtime configuration table (`options`). */
export const options = pgTable('options', {
  key: text('key').primaryKey(),
  value: text('value').notNull().default(''),
});

/** Row shape selected from `options`. */
export type OptionRow = typeof options.$inferSelect;

/** Row shape inserted into `options`. */
export type NewOptionRow = typeof options.$inferInsert;
