import {
  and,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {models} from '../domain/model_meta.js';
import {vendors, type NewVendorRow, type VendorRow} from '../domain/vendor.js';

/** Checks case-insensitively whether an active (`deleted_at IS NULL`) vendor already uses `name`. */
export async function isActiveVendorNameDuplicated(
  db: QueryExecutor,
  name: string,
  excludeId = 0,
): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) {
    return false;
  }
  const predicates: SQL<unknown>[] = [
    isNull(vendors.deletedAt),
    sql`LOWER(${vendors.name}) = ${trimmed.toLowerCase()}`,
  ];
  if (excludeId > 0) {
    predicates.push(ne(vendors.id, excludeId));
  }
  const rows = await db
    .select({total: count()})
    .from(vendors)
    .where(and(...predicates));
  return Number(rows[0]?.total ?? 0) > 0;
}

/** Counts active (`deleted_at IS NULL`) `models` rows grouped by `vendor_id`. */
export async function countModelsByVendorId(
  db: QueryExecutor,
): Promise<Map<number, number>> {
  const rows = await db
    .select({vendorId: models.vendorId, cnt: count()})
    .from(models)
    .where(and(isNull(models.deletedAt), ne(models.vendorId, 0)))
    .groupBy(models.vendorId);
  const map = new Map<number, number>();
  for (const row of rows) {
    map.set(row.vendorId, Number(row.cnt));
  }
  return map;
}

/** Counts active `models` rows referencing a single `vendorId`. */
export async function countModelsForVendor(
  db: QueryExecutor,
  vendorId: number,
): Promise<number> {
  const rows = await db
    .select({total: count()})
    .from(models)
    .where(and(isNull(models.deletedAt), eq(models.vendorId, vendorId)));
  return Number(rows[0]?.total ?? 0);
}

/** Finds an active (`deleted_at IS NULL`) vendor by `id`. */
export async function findVendorById(
  db: QueryExecutor,
  id: number,
): Promise<VendorRow | undefined> {
  const rows = await db
    .select()
    .from(vendors)
    .where(and(eq(vendors.id, id), isNull(vendors.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Finds active (`deleted_at IS NULL`) vendors matching `ids`. */
export async function findVendorsByIds(
  db: QueryExecutor,
  ids: readonly number[],
): Promise<VendorRow[]> {
  if (ids.length === 0) {
    return [];
  }
  return db
    .select()
    .from(vendors)
    .where(and(inArray(vendors.id, [...ids]), isNull(vendors.deletedAt)));
}

/** Lists all active (`deleted_at IS NULL`) vendors ordered by `id DESC`. */
export async function listAllActiveVendors(
  db: QueryExecutor,
): Promise<VendorRow[]> {
  return db
    .select()
    .from(vendors)
    .where(isNull(vendors.deletedAt))
    .orderBy(desc(vendors.id));
}

/** Paginated vendor search (`GET /api/vendors/` & `GET /api/vendors/search`) with `association` filter. */
export async function searchVendorsPage(
  db: QueryExecutor,
  params: {
    keyword?: string;
    association?: string;
    page: number;
    pageSize: number;
  },
): Promise<{
  items: VendorRow[];
  total: number;
  modelCounts: Map<number, number>;
}> {
  const predicates: SQL<unknown>[] = [isNull(vendors.deletedAt)];

  const kw = (params.keyword ?? '').trim();
  if (kw !== '') {
    const pattern = `%${kw}%`;
    const kwOr = or(
      ilike(vendors.name, pattern),
      ilike(vendors.description, pattern),
    );
    if (kwOr) {
      predicates.push(kwOr);
    }
  }

  const assoc = (params.association ?? '').trim().toLowerCase();
  if (assoc === 'linked') {
    predicates.push(
      sql`EXISTS (SELECT 1 FROM "models" WHERE "models"."vendor_id" = "vendors"."id" AND "models"."deleted_at" IS NULL)`,
    );
  } else if (assoc === 'unlinked') {
    predicates.push(
      sql`NOT EXISTS (SELECT 1 FROM "models" WHERE "models"."vendor_id" = "vendors"."id" AND "models"."deleted_at" IS NULL)`,
    );
  }

  const safePage = Math.max(1, params.page);
  const safePageSize = Math.max(1, params.pageSize);
  const offset = (safePage - 1) * safePageSize;
  const whereClause = and(...predicates);

  const [totalRows, items, modelCounts] = await Promise.all([
    db.select({total: count()}).from(vendors).where(whereClause),
    db
      .select()
      .from(vendors)
      .where(whereClause)
      .orderBy(desc(vendors.id))
      .limit(safePageSize)
      .offset(offset),
    countModelsByVendorId(db),
  ]);

  return {
    items,
    total: Number(totalRows[0]?.total ?? 0),
    modelCounts,
  };
}

/** Inserts a new vendor row and returns the persisted record. */
export async function insertVendor(
  db: QueryExecutor,
  values: NewVendorRow,
): Promise<VendorRow> {
  const inserted = await db.insert(vendors).values(values).returning();
  return inserted[0];
}

/** Updates a vendor row by `id` and returns the updated record. */
export async function updateVendorById(
  db: QueryExecutor,
  id: number,
  patch: Partial<
    Pick<VendorRow, 'name' | 'description' | 'icon' | 'status' | 'updatedTime'>
  >,
): Promise<VendorRow | undefined> {
  const updated = await db
    .update(vendors)
    .set(patch)
    .where(and(eq(vendors.id, id), isNull(vendors.deletedAt)))
    .returning();
  return updated[0];
}

/** Soft-deletes active vendors matching `ids`. */
export async function softDeleteVendorsByIds(
  db: QueryExecutor,
  ids: readonly number[],
  now: Date = new Date(),
): Promise<number[]> {
  if (ids.length === 0) {
    return [];
  }
  const deleted = await db
    .update(vendors)
    .set({deletedAt: now})
    .where(and(inArray(vendors.id, [...ids]), isNull(vendors.deletedAt)))
    .returning({id: vendors.id});
  return deleted.map((r) => r.id);
}
