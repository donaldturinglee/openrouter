import {asc} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {setups, type SetupRow} from '../domain/setup.js';

/** Returns the earliest initialization record in `setups`, if any. */
export async function findFirstSetup(
  db: QueryExecutor,
): Promise<SetupRow | undefined> {
  const rows = await db.select().from(setups).orderBy(asc(setups.id)).limit(1);
  return rows[0];
}

/** Inserts an initialization audit row into `setups`. */
export async function insertSetupRecord(
  db: QueryExecutor,
  params: {version: string; initializedAt: number},
): Promise<SetupRow> {
  const [inserted] = await db
    .insert(setups)
    .values({
      version: params.version,
      initializedAt: params.initializedAt,
    })
    .returning();
  return inserted;
}
