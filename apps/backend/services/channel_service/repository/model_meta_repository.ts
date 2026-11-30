import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  type SQL,
} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {
  models,
  type ModelMetaRow,
  type NewModelMetaRow,
} from '../domain/model_meta.js';

/** Checks whether an active (`deleted_at IS NULL`) model metadata record already uses `modelName`. */
export async function isActiveModelNameDuplicated(
  db: QueryExecutor,
  modelName: string,
  excludeId = 0,
): Promise<boolean> {
  const trimmed = modelName.trim();
  if (!trimmed) {
    return false;
  }
  const predicates: SQL<unknown>[] = [
    isNull(models.deletedAt),
    eq(models.modelName, trimmed),
  ];
  if (excludeId > 0) {
    predicates.push(ne(models.id, excludeId));
  }
  const rows = await db
    .select({total: count()})
    .from(models)
    .where(and(...predicates));
  return Number(rows[0]?.total ?? 0) > 0;
}

/** Lists all active (`deleted_at IS NULL`) model metadata rows ordered by `id DESC`. */
export async function listAllActiveModelsMeta(
  db: QueryExecutor,
): Promise<ModelMetaRow[]> {
  return db
    .select()
    .from(models)
    .where(isNull(models.deletedAt))
    .orderBy(desc(models.id));
}

/** Finds an active (`deleted_at IS NULL`) model metadata row by `id`. */
export async function findModelMetaById(
  db: QueryExecutor,
  id: number,
): Promise<ModelMetaRow | undefined> {
  const rows = await db
    .select()
    .from(models)
    .where(and(eq(models.id, id), isNull(models.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Finds an active (`deleted_at IS NULL`) model metadata row by exact `modelName`. */
export async function findModelMetaByName(
  db: QueryExecutor,
  modelName: string,
): Promise<ModelMetaRow | undefined> {
  const trimmed = modelName.trim();
  if (!trimmed) {
    return undefined;
  }
  const rows = await db
    .select()
    .from(models)
    .where(and(eq(models.modelName, trimmed), isNull(models.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Searches active (`deleted_at IS NULL`) model metadata rows (without synthetic channel-only rows). */
export async function searchPersistedModelsMeta(
  db: QueryExecutor,
  params: {
    keyword?: string;
    vendorId?: number;
    status?: number;
    syncOfficial?: number;
  },
): Promise<ModelMetaRow[]> {
  const predicates: SQL<unknown>[] = [isNull(models.deletedAt)];
  const kw = (params.keyword ?? '').trim();
  if (kw !== '') {
    const pattern = `%${kw}%`;
    const kwOr = or(
      ilike(models.modelName, pattern),
      ilike(models.description, pattern),
      ilike(models.tags, pattern),
    );
    if (kwOr) {
      predicates.push(kwOr);
    }
  }
  if (params.vendorId !== undefined && params.vendorId > 0) {
    predicates.push(eq(models.vendorId, params.vendorId));
  }
  if (params.status !== undefined) {
    predicates.push(eq(models.status, params.status));
  }
  if (params.syncOfficial !== undefined) {
    predicates.push(eq(models.syncOfficial, params.syncOfficial));
  }
  return db
    .select()
    .from(models)
    .where(and(...predicates))
    .orderBy(desc(models.id));
}

/** Inserts a new model metadata row and returns the persisted record. */
export async function insertModelMeta(
  db: QueryExecutor,
  values: NewModelMetaRow,
): Promise<ModelMetaRow> {
  const inserted = await db.insert(models).values(values).returning();
  return inserted[0];
}

/** Updates an active model metadata row by `id` and returns the updated record. */
export async function updateModelMetaById(
  db: QueryExecutor,
  id: number,
  patch: Partial<
    Pick<
      ModelMetaRow,
      | 'modelName'
      | 'description'
      | 'icon'
      | 'tags'
      | 'vendorId'
      | 'endpoints'
      | 'status'
      | 'syncOfficial'
      | 'nameRule'
      | 'updatedTime'
    >
  >,
): Promise<ModelMetaRow | undefined> {
  const updated = await db
    .update(models)
    .set(patch)
    .where(and(eq(models.id, id), isNull(models.deletedAt)))
    .returning();
  return updated[0];
}

/** Reassigns `vendor_id` on active `models` rows matching `modelIds` or `sourceVendorIds`. */
export async function reassignModelsVendor(
  db: QueryExecutor,
  params: {
    targetVendorId: number;
    modelIds?: readonly number[];
    sourceVendorIds?: readonly number[];
    updatedTime: number;
  },
): Promise<number[]> {
  const predicates: SQL<unknown>[] = [isNull(models.deletedAt)];
  if (params.modelIds && params.modelIds.length > 0) {
    predicates.push(inArray(models.id, [...params.modelIds]));
  } else if (params.sourceVendorIds && params.sourceVendorIds.length > 0) {
    predicates.push(inArray(models.vendorId, [...params.sourceVendorIds]));
  } else {
    return [];
  }
  const updated = await db
    .update(models)
    .set({
      vendorId: params.targetVendorId,
      updatedTime: params.updatedTime,
    })
    .where(and(...predicates))
    .returning({id: models.id});
  return updated.map((r) => r.id);
}

/** Lists active `models` rows matching `ids` or `vendorIds` ordered by `id ASC`. */
export async function findModelsByIdsOrVendors(
  db: QueryExecutor,
  params: {
    modelIds?: readonly number[];
    vendorIds?: readonly number[];
  },
): Promise<ModelMetaRow[]> {
  const predicates: SQL<unknown>[] = [isNull(models.deletedAt)];
  if (params.modelIds && params.modelIds.length > 0) {
    predicates.push(inArray(models.id, [...params.modelIds]));
  } else if (params.vendorIds && params.vendorIds.length > 0) {
    predicates.push(inArray(models.vendorId, [...params.vendorIds]));
  } else {
    return [];
  }
  return db
    .select()
    .from(models)
    .where(and(...predicates))
    .orderBy(asc(models.id));
}

/** Soft-deletes active model metadata rows matching `ids` and returns deleted IDs. */
export async function softDeleteModelsMetaByIds(
  db: QueryExecutor,
  ids: readonly number[],
  now: Date = new Date(),
): Promise<number[]> {
  if (ids.length === 0) {
    return [];
  }
  const deleted = await db
    .update(models)
    .set({deletedAt: now})
    .where(and(inArray(models.id, [...ids]), isNull(models.deletedAt)))
    .returning({id: models.id});
  return deleted.map((r) => r.id);
}

/** Counts total active (`deleted_at IS NULL`) model metadata rows. */
export async function countActiveModelsMeta(
  db: QueryExecutor,
): Promise<number> {
  const rows = await db
    .select({total: count()})
    .from(models)
    .where(isNull(models.deletedAt));
  return Number(rows[0]?.total ?? 0);
}
