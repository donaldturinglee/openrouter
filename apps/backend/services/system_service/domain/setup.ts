import {bigint, pgTable, serial, varchar} from 'drizzle-orm/pg-core';

/** First-run system initialization audit record (`setups`). */
export const setups = pgTable('setups', {
  id: serial('id').primaryKey(),
  version: varchar('version', {length: 50}).notNull(),
  initializedAt: bigint('initialized_at', {mode: 'number'}).notNull(),
});

/** Row shape selected from `setups`. */
export type SetupRow = typeof setups.$inferSelect;

/** Row shape inserted into `setups`. */
export type NewSetupRow = typeof setups.$inferInsert;
