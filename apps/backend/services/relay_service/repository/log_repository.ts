import {and, count, desc, eq, gte, lte, sql, type SQL} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {LogType, logs, type LogRow, type NewLogRow} from '../domain/log.js';

export const LOG_SEARCH_COUNT_LIMIT = 10_000;
export const LOG_TOKEN_MAX_RECENT_ITEMS = 1000;

export interface LogQueryFilter {
  readonly type?: number;
  readonly startTimestamp?: number;
  readonly endTimestamp?: number;
  readonly modelName?: string;
  readonly username?: string;
  readonly tokenName?: string;
  readonly channelId?: number;
  readonly group?: string;
  readonly requestId?: string;
  readonly upstreamRequestId?: string;
  readonly userId?: number;
}

export interface LogStatResult {
  readonly quota: number;
  readonly rpm: number;
  readonly tpm: number;
}

function buildLikeOrEq(
  column: typeof logs.modelName | typeof logs.username,
  rawValue: string,
): SQL {
  if (!rawValue.includes('%')) {
    return eq(column, rawValue);
  }
  const escaped = rawValue.replaceAll('!', '!!').replaceAll('_', '!_');
  return sql`${column} LIKE ${escaped} ESCAPE '!'`;
}

function buildLogWherePredicates(filter: LogQueryFilter): SQL[] {
  const preds: SQL[] = [];

  if (filter.userId !== undefined && filter.userId > 0) {
    preds.push(eq(logs.userId, filter.userId));
  }
  if (filter.type !== undefined && filter.type > 0) {
    preds.push(eq(logs.type, filter.type));
  }
  if (filter.startTimestamp !== undefined && filter.startTimestamp > 0) {
    preds.push(gte(logs.createdAt, filter.startTimestamp));
  }
  if (filter.endTimestamp !== undefined && filter.endTimestamp > 0) {
    preds.push(lte(logs.createdAt, filter.endTimestamp));
  }
  if (filter.modelName && filter.modelName.trim() !== '') {
    preds.push(buildLikeOrEq(logs.modelName, filter.modelName.trim()));
  }
  if (filter.username && filter.username.trim() !== '') {
    preds.push(buildLikeOrEq(logs.username, filter.username.trim()));
  }
  if (filter.tokenName && filter.tokenName.trim() !== '') {
    preds.push(eq(logs.tokenName, filter.tokenName.trim()));
  }
  if (filter.channelId !== undefined && filter.channelId > 0) {
    preds.push(eq(logs.channelId, filter.channelId));
  }
  if (filter.group && filter.group.trim() !== '') {
    preds.push(eq(logs.group, filter.group.trim()));
  }
  if (filter.requestId && filter.requestId.trim() !== '') {
    preds.push(eq(logs.requestId, filter.requestId.trim()));
  }
  if (filter.upstreamRequestId && filter.upstreamRequestId.trim() !== '') {
    preds.push(eq(logs.upstreamRequestId, filter.upstreamRequestId.trim()));
  }

  return preds;
}

export async function insertLogRow(
  logDb: DatabaseClient,
  row: NewLogRow,
): Promise<LogRow> {
  const inserted = await logDb.insert(logs).values(row).returning();
  return inserted[0]!;
}

export async function queryAdminLogs(
  logDb: DatabaseClient,
  filter: LogQueryFilter,
  page: number,
  pageSize: number,
): Promise<{rows: LogRow[]; total: number}> {
  const safePage = Math.max(1, page);
  const safePageSize = Math.min(100, Math.max(1, pageSize));
  const offset = (safePage - 1) * safePageSize;

  const preds = buildLogWherePredicates(filter);
  const whereClause = preds.length > 0 ? and(...preds) : undefined;

  const [countRes, rows] = await Promise.all([
    whereClause
      ? logDb.select({total: count()}).from(logs).where(whereClause)
      : logDb.select({total: count()}).from(logs),
    (whereClause
      ? logDb.select().from(logs).where(whereClause)
      : logDb.select().from(logs)
    )
      .orderBy(desc(logs.createdAt), desc(logs.id))
      .limit(safePageSize)
      .offset(offset),
  ]);

  return {
    rows,
    total: Number(countRes[0]?.total ?? 0),
  };
}

export async function queryUserLogs(
  logDb: DatabaseClient,
  userId: number,
  filter: Omit<LogQueryFilter, 'username' | 'channelId' | 'userId'>,
  page: number,
  pageSize: number,
): Promise<{rows: LogRow[]; total: number}> {
  const safePage = Math.max(1, page);
  const safePageSize = Math.min(100, Math.max(1, pageSize));
  const offset = (safePage - 1) * safePageSize;

  const preds = buildLogWherePredicates({...filter, userId});
  const whereClause = and(...preds)!;

  const boundedSubquery = logDb
    .select({one: sql<number>`1`.as('one')})
    .from(logs)
    .where(whereClause)
    .limit(LOG_SEARCH_COUNT_LIMIT)
    .as('log_bounded');

  const [countRes, rows] = await Promise.all([
    logDb.select({total: count()}).from(boundedSubquery),
    logDb
      .select()
      .from(logs)
      .where(whereClause)
      .orderBy(desc(logs.id))
      .limit(safePageSize)
      .offset(offset),
  ]);

  return {
    rows,
    total: Number(countRes[0]?.total ?? 0),
  };
}

export async function queryLogsByTokenId(
  logDb: DatabaseClient,
  tokenId: number,
  limit = LOG_TOKEN_MAX_RECENT_ITEMS,
): Promise<LogRow[]> {
  if (tokenId <= 0) {
    return [];
  }
  return logDb
    .select()
    .from(logs)
    .where(eq(logs.tokenId, tokenId))
    .orderBy(desc(logs.id))
    .limit(Math.max(1, limit));
}

export async function queryLogStat(
  logDb: DatabaseClient,
  filter: LogQueryFilter,
  nowSeconds: number,
): Promise<LogStatResult> {
  // Always filter `type = LogType.Consume (2)` (`new-api/model/log.go:730-731`)
  const quotaPreds = buildLogWherePredicates({
    ...filter,
    type: LogType.Consume,
  });

  // RPM / TPM use the same non-time filters restricted to the last 60 seconds
  const recentPreds = buildLogWherePredicates({
    ...filter,
    type: LogType.Consume,
    startTimestamp: Math.max(1, nowSeconds - 60),
    endTimestamp: undefined,
  });

  const [quotaRes, recentRes] = await Promise.all([
    logDb
      .select({
        quota: sql<number>`COALESCE(SUM(${logs.quota}), 0)`,
      })
      .from(logs)
      .where(and(...quotaPreds)),
    logDb
      .select({
        rpm: count(),
        tpm: sql<number>`COALESCE(SUM(${logs.promptTokens}), 0) + COALESCE(SUM(${logs.completionTokens}), 0)`,
      })
      .from(logs)
      .where(and(...recentPreds)),
  ]);

  return {
    quota: Number(quotaRes[0]?.quota ?? 0),
    rpm: Number(recentRes[0]?.rpm ?? 0),
    tpm: Number(recentRes[0]?.tpm ?? 0),
  };
}

export async function queryLogsForExport(
  logDb: DatabaseClient,
  filter: LogQueryFilter,
  maxRows = 50_000,
): Promise<LogRow[]> {
  const preds = buildLogWherePredicates(filter);
  const whereClause = preds.length > 0 ? and(...preds) : undefined;
  return (
    whereClause
      ? logDb.select().from(logs).where(whereClause)
      : logDb.select().from(logs)
  )
    .orderBy(desc(logs.id))
    .limit(maxRows);
}
