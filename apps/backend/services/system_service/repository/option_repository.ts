import {sql} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {options, type OptionRow} from '../domain/option.js';

/** Reads all persisted key/value rows from the `options` table. */
export async function findAllOptions(db: QueryExecutor): Promise<OptionRow[]> {
  return db.select().from(options);
}

/** Upserts a single key/value row in `options`. */
export async function upsertOption(
  db: QueryExecutor,
  key: string,
  value: string,
): Promise<void> {
  await db.insert(options).values({key, value}).onConflictDoUpdate({
    target: options.key,
    set: {value},
  });
}

/** Upserts multiple key/value rows in `options` within the caller's executor/transaction. */
export async function upsertOptionsBatch(
  db: QueryExecutor,
  entries: ReadonlyArray<{key: string; value: string}>,
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  await db
    .insert(options)
    .values(entries.map(({key, value}) => ({key, value})))
    .onConflictDoUpdate({
      target: options.key,
      set: {value: sql`excluded.value`},
    });
}
