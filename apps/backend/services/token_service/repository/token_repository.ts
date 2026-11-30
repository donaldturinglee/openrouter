import {
  and,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  type SQL,
} from 'drizzle-orm';

import type {
  DatabaseTransaction,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import {tokens, type NewTokenRow, type TokenRow} from '../domain/token.js';

/** Counts non-deleted tokens owned by `userId`. */
export async function countUserTokens(
  db: QueryExecutor,
  userId: number,
): Promise<number> {
  const rows = await db
    .select({total: count()})
    .from(tokens)
    .where(and(eq(tokens.userId, userId), isNull(tokens.deletedAt)));
  return Number(rows[0]?.total ?? 0);
}

/** Lists paginated non-deleted tokens owned by `userId` (`id DESC`). */
export async function listUserTokensPage(
  db: QueryExecutor,
  userId: number,
  page: number,
  pageSize: number,
): Promise<{items: TokenRow[]; total: number}> {
  const safePage = Math.max(1, page);
  const safePageSize = Math.max(1, pageSize);
  const offset = (safePage - 1) * safePageSize;
  const whereClause = and(eq(tokens.userId, userId), isNull(tokens.deletedAt));

  const [totalRows, items] = await Promise.all([
    db.select({total: count()}).from(tokens).where(whereClause),
    db
      .select()
      .from(tokens)
      .where(whereClause)
      .orderBy(desc(tokens.id))
      .limit(safePageSize)
      .offset(offset),
  ]);

  return {
    items,
    total: Number(totalRows[0]?.total ?? 0),
  };
}

/** Searches non-deleted tokens owned by `userId` by `keyword` (id or name) and/or `token` substring. */
export async function searchUserTokensPage(
  db: QueryExecutor,
  params: {
    userId: number;
    keyword?: string;
    token?: string;
    page: number;
    pageSize: number;
  },
): Promise<{items: TokenRow[]; total: number}> {
  const filters: SQL<unknown>[] = [
    eq(tokens.userId, params.userId),
    isNull(tokens.deletedAt),
  ];

  const kw = (params.keyword ?? '').trim();
  if (kw !== '') {
    const kwPredicates: SQL<unknown>[] = [ilike(tokens.name, `%${kw}%`)];
    if (/^\d+$/.test(kw)) {
      const numericId = Number(kw);
      if (Number.isSafeInteger(numericId) && numericId > 0) {
        kwPredicates.push(eq(tokens.id, numericId));
      }
    }
    const combined = or(...kwPredicates);
    if (combined) {
      filters.push(combined);
    }
  }

  let tokenSearch = (params.token ?? '').trim();
  if (tokenSearch.startsWith('sk-')) {
    tokenSearch = tokenSearch.slice(3);
  }
  if (tokenSearch !== '') {
    filters.push(ilike(tokens.key, `%${tokenSearch}%`));
  }

  const safePage = Math.max(1, params.page);
  const safePageSize = Math.max(1, params.pageSize);
  const offset = (safePage - 1) * safePageSize;
  const whereClause = and(...filters);

  const [totalRows, items] = await Promise.all([
    db.select({total: count()}).from(tokens).where(whereClause),
    db
      .select()
      .from(tokens)
      .where(whereClause)
      .orderBy(desc(tokens.id))
      .limit(safePageSize)
      .offset(offset),
  ]);

  return {
    items,
    total: Number(totalRows[0]?.total ?? 0),
  };
}

/** Finds an active (`deleted_at IS NULL`) token by `id` and `userId`. */
export async function findTokenByIdAndUser(
  db: QueryExecutor,
  id: number,
  userId: number,
): Promise<TokenRow | undefined> {
  const rows = await db
    .select()
    .from(tokens)
    .where(
      and(
        eq(tokens.id, id),
        eq(tokens.userId, userId),
        isNull(tokens.deletedAt),
      ),
    )
    .limit(1);
  return rows[0];
}

/** Finds an active (`deleted_at IS NULL`) token by `id`. */
export async function findTokenById(
  db: QueryExecutor,
  id: number,
): Promise<TokenRow | undefined> {
  const rows = await db
    .select()
    .from(tokens)
    .where(and(eq(tokens.id, id), isNull(tokens.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Finds an active (`deleted_at IS NULL`) token by its raw 48-char `key` (without `sk-`). */
export async function findTokenByKey(
  db: QueryExecutor,
  rawKey: string,
): Promise<TokenRow | undefined> {
  if (!rawKey) {
    return undefined;
  }
  const rows = await db
    .select()
    .from(tokens)
    .where(and(eq(tokens.key, rawKey), isNull(tokens.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Finds active (`deleted_at IS NULL`) tokens owned by `userId` matching `ids`. */
export async function findUserTokensByIds(
  db: QueryExecutor,
  userId: number,
  ids: readonly number[],
): Promise<TokenRow[]> {
  if (ids.length === 0) {
    return [];
  }
  return db
    .select()
    .from(tokens)
    .where(
      and(
        eq(tokens.userId, userId),
        inArray(tokens.id, [...ids]),
        isNull(tokens.deletedAt),
      ),
    );
}

/**
 * Queries ALL raw `key` values belonging to `userId` unscoped (including soft-deleted rows),
 * so user disable/ban/delete can fence and evict every cached token in Valkey.
 */
export async function findAllUserTokenKeysUnscoped(
  db: QueryExecutor,
  userId: number,
): Promise<string[]> {
  const rows = await db
    .select({key: tokens.key})
    .from(tokens)
    .where(eq(tokens.userId, userId));
  return rows.map((row) => row.key).filter((k) => k !== '');
}

/** Inserts a new token row and returns the persisted record. */
export async function insertToken(
  db: QueryExecutor,
  values: NewTokenRow,
): Promise<TokenRow> {
  const inserted = await db.insert(tokens).values(values).returning();
  return inserted[0];
}

/** Updates mutable fields on an active token owned by `userId` and returns the updated row. */
export async function updateTokenByIdAndUser(
  db: QueryExecutor,
  id: number,
  userId: number,
  patch: Partial<
    Pick<
      TokenRow,
      | 'name'
      | 'status'
      | 'expiredTime'
      | 'remainQuota'
      | 'unlimitedQuota'
      | 'modelLimitsEnabled'
      | 'modelLimits'
      | 'allowIps'
      | 'group'
      | 'crossGroupRetry'
      | 'autoGroups'
      | 'allowUserQuotaQuery'
      | 'accessedTime'
    >
  >,
): Promise<TokenRow | undefined> {
  const updated = await db
    .update(tokens)
    .set(patch)
    .where(
      and(
        eq(tokens.id, id),
        eq(tokens.userId, userId),
        isNull(tokens.deletedAt),
      ),
    )
    .returning();
  return updated[0];
}

/** Updates `status` and/or `accessedTime` on a token by primary key `id`. */
export async function updateTokenStatusById(
  db: QueryExecutor,
  id: number,
  patch: Partial<Pick<TokenRow, 'status' | 'accessedTime'>>,
): Promise<void> {
  await db
    .update(tokens)
    .set(patch)
    .where(and(eq(tokens.id, id), isNull(tokens.deletedAt)));
}

/** Soft-deletes a single token owned by `userId` and returns the deleted row. */
export async function softDeleteTokenByIdAndUser(
  db: QueryExecutor,
  id: number,
  userId: number,
  now: Date = new Date(),
): Promise<TokenRow | undefined> {
  const deleted = await db
    .update(tokens)
    .set({deletedAt: now})
    .where(
      and(
        eq(tokens.id, id),
        eq(tokens.userId, userId),
        isNull(tokens.deletedAt),
      ),
    )
    .returning();
  return deleted[0];
}

/** Soft-deletes a batch of tokens owned by `userId` and returns the deleted rows. */
export async function softDeleteTokenBatchByUser(
  db: QueryExecutor,
  userId: number,
  ids: readonly number[],
  now: Date = new Date(),
): Promise<TokenRow[]> {
  if (ids.length === 0) {
    return [];
  }
  return db
    .update(tokens)
    .set({deletedAt: now})
    .where(
      and(
        eq(tokens.userId, userId),
        inArray(tokens.id, [...ids]),
        isNull(tokens.deletedAt),
      ),
    )
    .returning();
}

/** Permanently deletes all token rows owned by `userId` inside a hard-delete transaction. */
export async function hardDeleteUserTokensInTx(
  tx: DatabaseTransaction,
  userId: number,
): Promise<void> {
  await tx.delete(tokens).where(eq(tokens.userId, userId));
}
