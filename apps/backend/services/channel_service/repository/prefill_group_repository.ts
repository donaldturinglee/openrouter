import {and, count, desc, eq, isNull, ne, type SQL} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {
  prefillGroups,
  type NewPrefillGroupRow,
  type PrefillGroupRow,
} from '../domain/prefill_group.js';

/** Checks whether an active (`deleted_at IS NULL`) prefill group already uses `name`. */
export async function isPrefillGroupNameDuplicated(
  db: QueryExecutor,
  name: string,
  excludeId = 0,
): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) {
    return false;
  }
  const predicates: SQL<unknown>[] = [
    isNull(prefillGroups.deletedAt),
    eq(prefillGroups.name, trimmed),
  ];
  if (excludeId > 0) {
    predicates.push(ne(prefillGroups.id, excludeId));
  }
  const rows = await db
    .select({total: count()})
    .from(prefillGroups)
    .where(and(...predicates));
  return Number(rows[0]?.total ?? 0) > 0;
}

/** Lists all active (`deleted_at IS NULL`) prefill groups, optionally filtered by `type`, ordered by `updated_time DESC`. */
export async function listPrefillGroups(
  db: QueryExecutor,
  typeFilter?: string,
): Promise<PrefillGroupRow[]> {
  const predicates: SQL<unknown>[] = [isNull(prefillGroups.deletedAt)];
  const trimmedType = (typeFilter ?? '').trim();
  if (trimmedType !== '') {
    predicates.push(eq(prefillGroups.type, trimmedType));
  }
  return db
    .select()
    .from(prefillGroups)
    .where(and(...predicates))
    .orderBy(desc(prefillGroups.updatedTime), desc(prefillGroups.id));
}

/** Finds an active (`deleted_at IS NULL`) prefill group by `id`. */
export async function findPrefillGroupById(
  db: QueryExecutor,
  id: number,
): Promise<PrefillGroupRow | undefined> {
  const rows = await db
    .select()
    .from(prefillGroups)
    .where(and(eq(prefillGroups.id, id), isNull(prefillGroups.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Inserts a new prefill group row and returns the persisted record. */
export async function insertPrefillGroup(
  db: QueryExecutor,
  values: NewPrefillGroupRow,
): Promise<PrefillGroupRow> {
  const inserted = await db.insert(prefillGroups).values(values).returning();
  return inserted[0];
}

/** Updates an active prefill group row by `id` and returns the updated record. */
export async function updatePrefillGroupById(
  db: QueryExecutor,
  id: number,
  patch: Partial<
    Pick<
      PrefillGroupRow,
      'name' | 'type' | 'items' | 'description' | 'updatedTime'
    >
  >,
): Promise<PrefillGroupRow | undefined> {
  const updated = await db
    .update(prefillGroups)
    .set(patch)
    .where(and(eq(prefillGroups.id, id), isNull(prefillGroups.deletedAt)))
    .returning();
  return updated[0];
}

/** Soft-deletes an active prefill group by `id`. */
export async function softDeletePrefillGroupById(
  db: QueryExecutor,
  id: number,
  now: Date = new Date(),
): Promise<boolean> {
  const deleted = await db
    .update(prefillGroups)
    .set({deletedAt: now})
    .where(and(eq(prefillGroups.id, id), isNull(prefillGroups.deletedAt)))
    .returning({id: prefillGroups.id});
  return deleted.length > 0;
}
