import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  channels,
  normalizeChannelInfo,
  parseChannelModels,
  type ChannelRow,
  type NewChannelRow,
} from '../domain/channel.js';

/** Redacts secret fields (`key` and volatile disabled maps) for console list/get/search responses. */
export function sanitizeChannelForResponse(row: ChannelRow): ChannelRow {
  const info = normalizeChannelInfo(row.channelInfo);
  if (info.is_multi_key) {
    info.multi_key_disabled_reason = null;
    info.multi_key_disabled_time = null;
  }
  return {
    ...row,
    key: '',
    channelInfo: info,
  };
}

/** Normalizes a console `group` filter (`''`, `'all'`, or `'null'` -> `''`). */
export function normalizeChannelGroupFilter(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (
    trimmed === '' ||
    trimmed.toLowerCase() === 'all' ||
    trimmed.toLowerCase() === 'null'
  ) {
    return '';
  }
  return trimmed;
}

/** Parses console `status` filter (`'enabled'|'1'` -> `1`, `'disabled'|'0'` -> `0`, else `-1`). */
export function parseChannelStatusFilter(raw: string | undefined): number {
  const lowered = (raw ?? '').trim().toLowerCase();
  if (lowered === 'enabled' || lowered === '1') {
    return CHANNEL_STATUS_ENABLED;
  }
  if (lowered === 'disabled' || lowered === '0') {
    return 0;
  }
  return -1;
}

function buildGroupMembershipSql(
  groupFilter: string,
): SQL<unknown> | undefined {
  if (!groupFilter) {
    return undefined;
  }
  return or(
    eq(channels.group, groupFilter),
    ilike(channels.group, `${groupFilter},%`),
    ilike(channels.group, `%,${groupFilter},%`),
    ilike(channels.group, `%,${groupFilter}`),
  );
}

function buildBaseChannelWhere(params: {
  group?: string;
  statusFilter?: number;
  typeFilter?: number;
}): SQL<unknown>[] {
  const predicates: SQL<unknown>[] = [];
  const groupCond = buildGroupMembershipSql(
    normalizeChannelGroupFilter(params.group),
  );
  if (groupCond) {
    predicates.push(groupCond);
  }
  if (params.statusFilter === CHANNEL_STATUS_ENABLED) {
    predicates.push(eq(channels.status, CHANNEL_STATUS_ENABLED));
  } else if (params.statusFilter === 0) {
    predicates.push(ne(channels.status, CHANNEL_STATUS_ENABLED));
  }
  if (params.typeFilter !== undefined && params.typeFilter >= 0) {
    predicates.push(eq(channels.type, params.typeFilter));
  }
  return predicates;
}

function buildChannelSortOrder(params: {
  sortBy?: string;
  sortOrder?: string;
  idSort?: boolean;
}): SQL<unknown>[] {
  const order =
    (params.sortOrder ?? '').trim().toLowerCase() === 'asc' ? asc : desc;
  switch ((params.sortBy ?? '').trim()) {
    case 'id':
      return [order(channels.id)];
    case 'name':
      return [order(channels.name), desc(channels.id)];
    case 'status':
      return [order(channels.status), desc(channels.id)];
    case 'response_time':
      return [order(channels.responseTime), desc(channels.id)];
    case 'used_quota':
      return [order(channels.usedQuota), desc(channels.id)];
    case 'balance':
      return [order(channels.balance), desc(channels.id)];
    case 'priority':
      return [order(channels.priority), desc(channels.id)];
    case 'weight':
      return [order(channels.weight), desc(channels.id)];
    case 'created_time':
      return [order(channels.createdTime), desc(channels.id)];
    default:
      if (params.idSort) {
        return [desc(channels.id)];
      }
      return [
        desc(channels.priority),
        desc(channels.weight),
        desc(channels.id),
      ];
  }
}

/** Selects every channel row (including `key`), ordered by `id ASC`. */
export async function findAllChannels(
  db: QueryExecutor,
): Promise<ChannelRow[]> {
  const rows = await db.select().from(channels).orderBy(asc(channels.id));
  return rows.map((r) => ({
    ...r,
    channelInfo: normalizeChannelInfo(r.channelInfo),
  }));
}

/** Finds a channel by `id`, optionally redacting `key` for console responses. */
export async function findChannelById(
  db: QueryExecutor,
  id: number,
  includeKey: boolean,
): Promise<ChannelRow | undefined> {
  const rows = await db
    .select()
    .from(channels)
    .where(eq(channels.id, id))
    .limit(1);
  if (!rows[0]) {
    return undefined;
  }
  const normalized: ChannelRow = {
    ...rows[0],
    channelInfo: normalizeChannelInfo(rows[0].channelInfo),
  };
  return includeKey ? normalized : sanitizeChannelForResponse(normalized);
}

/** Finds multiple channels by `ids`, optionally redacting `key`. */
export async function findChannelsByIds(
  db: QueryExecutor,
  ids: readonly number[],
  includeKey: boolean,
): Promise<ChannelRow[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await db
    .select()
    .from(channels)
    .where(inArray(channels.id, [...ids]));
  return rows.map((row) => {
    const normalized: ChannelRow = {
      ...row,
      channelInfo: normalizeChannelInfo(row.channelInfo),
    };
    return includeKey ? normalized : sanitizeChannelForResponse(normalized);
  });
}

/** Paginated channel listing (`GET /api/channel/`), supporting `tag_mode`, sorting, and `type_counts`. */
export async function listChannelsPage(
  db: QueryExecutor,
  params: {
    page: number;
    pageSize: number;
    group?: string;
    statusFilter?: number;
    typeFilter?: number;
    tagMode?: boolean;
    idSort?: boolean;
    sortBy?: string;
    sortOrder?: string;
  },
): Promise<{
  items: ChannelRow[];
  total: number;
  typeCounts: Record<number, number>;
}> {
  const safePage = Math.max(1, params.page);
  const safePageSize = Math.max(1, params.pageSize);
  const offset = (safePage - 1) * safePageSize;

  const listPredicates = buildBaseChannelWhere(params);
  const listWhere =
    listPredicates.length > 0 ? and(...listPredicates) : undefined;
  const sortOrders = buildChannelSortOrder(params);

  const items: ChannelRow[] = [];
  let total: number;

  if (params.tagMode) {
    const tagPredicates: SQL<unknown>[] = [
      ...listPredicates,
      isNotNull(channels.tag),
      ne(channels.tag, ''),
    ];
    const tagWhere = and(...tagPredicates);
    const allTagRows = await db
      .selectDistinct({tag: channels.tag})
      .from(channels)
      .where(tagWhere)
      .orderBy(asc(channels.tag));
    const nonEmptyTags = allTagRows
      .map((r) => r.tag)
      .filter((t): t is string => typeof t === 'string' && t !== '');
    total = nonEmptyTags.length;
    const pagedTags = nonEmptyTags.slice(offset, offset + safePageSize);
    for (const tag of pagedTags) {
      const tagRows = await db
        .select()
        .from(channels)
        .where(and(...listPredicates, eq(channels.tag, tag)))
        .orderBy(...sortOrders);
      items.push(...tagRows.map(sanitizeChannelForResponse));
    }
  } else {
    const [totalRows, rows] = await Promise.all([
      listWhere
        ? db.select({total: count()}).from(channels).where(listWhere)
        : db.select({total: count()}).from(channels),
      (listWhere
        ? db.select().from(channels).where(listWhere)
        : db.select().from(channels)
      )
        .orderBy(...sortOrders)
        .limit(safePageSize)
        .offset(offset),
    ]);
    total = Number(totalRows[0]?.total ?? 0);
    items.push(...rows.map(sanitizeChannelForResponse));
  }

  // `type_counts` counts across all types matching `group` + `status` (unfiltered by `type`).
  const countPredicates = buildBaseChannelWhere({
    group: params.group,
    statusFilter: params.statusFilter,
    typeFilter: -1,
  });
  const countWhere =
    countPredicates.length > 0 ? and(...countPredicates) : undefined;
  const typeGroupRows = await (countWhere
    ? db
        .select({type: channels.type, cnt: count()})
        .from(channels)
        .where(countWhere)
        .groupBy(channels.type)
    : db
        .select({type: channels.type, cnt: count()})
        .from(channels)
        .groupBy(channels.type));

  const typeCounts: Record<number, number> = {};
  for (const row of typeGroupRows) {
    typeCounts[row.type] = Number(row.cnt);
  }

  return {items, total, typeCounts};
}

/** Filtered channel search (`GET /api/channel/search`), omitting `key`. */
export async function searchChannelsPage(
  db: QueryExecutor,
  params: {
    keyword?: string;
    group?: string;
    model?: string;
    statusFilter?: number;
    typeFilter?: number;
    tagMode?: boolean;
    idSort?: boolean;
    sortBy?: string;
    sortOrder?: string;
    page: number;
    pageSize: number;
  },
): Promise<{
  items: ChannelRow[];
  total: number;
  typeCounts: Record<number, number>;
}> {
  const predicates = buildBaseChannelWhere({
    group: params.group,
    statusFilter: params.statusFilter,
    typeFilter: -1,
  });

  const kw = (params.keyword ?? '').trim();
  if (kw !== '') {
    const pattern = `%${kw}%`;
    const kwOr: SQL<unknown>[] = [
      ilike(channels.name, pattern),
      eq(channels.key, kw),
      ilike(channels.baseUrl, pattern),
      ilike(channels.tag, pattern),
    ];
    if (/^\d+$/.test(kw)) {
      const numericId = Number(kw);
      if (Number.isSafeInteger(numericId) && numericId > 0) {
        kwOr.push(eq(channels.id, numericId));
      }
    }
    const combined = or(...kwOr);
    if (combined) {
      predicates.push(combined);
    }
  }

  const modelKw = (params.model ?? '').trim();
  if (modelKw !== '') {
    predicates.push(ilike(channels.models, `%${modelKw}%`));
  }

  const sortOrders = buildChannelSortOrder(params);
  let matchedRows: ChannelRow[] = [];

  if (params.tagMode) {
    const tagRows = await db
      .selectDistinct({tag: channels.tag})
      .from(channels)
      .where(and(...predicates, isNotNull(channels.tag), ne(channels.tag, '')))
      .orderBy(asc(channels.tag));
    const tags = tagRows
      .map((r) => r.tag)
      .filter((t): t is string => typeof t === 'string' && t !== '');
    const groupOnly = buildBaseChannelWhere({
      group: params.group,
      statusFilter: params.statusFilter,
      typeFilter: -1,
    });
    for (const tag of tags) {
      const rows = await db
        .select()
        .from(channels)
        .where(and(...groupOnly, eq(channels.tag, tag)))
        .orderBy(...sortOrders);
      matchedRows.push(...rows);
    }
  } else {
    const whereClause = predicates.length > 0 ? and(...predicates) : undefined;
    matchedRows = await (
      whereClause
        ? db.select().from(channels).where(whereClause)
        : db.select().from(channels)
    ).orderBy(...sortOrders);
  }

  const typeCounts: Record<number, number> = {};
  for (const row of matchedRows) {
    typeCounts[row.type] = (typeCounts[row.type] ?? 0) + 1;
  }

  if (params.typeFilter !== undefined && params.typeFilter >= 0) {
    matchedRows = matchedRows.filter((row) => row.type === params.typeFilter);
  }

  const safePage = Math.max(1, params.page);
  const safePageSize = Math.max(1, params.pageSize);
  const total = matchedRows.length;
  const startIdx = Math.min((safePage - 1) * safePageSize, total);
  const endIdx = Math.min(startIdx + safePageSize, total);

  return {
    items: matchedRows.slice(startIdx, endIdx).map(sanitizeChannelForResponse),
    total,
    typeCounts,
  };
}

/** Inserts a single channel row and returns the persisted record (including `key`). */
export async function insertChannel(
  db: QueryExecutor,
  values: NewChannelRow,
): Promise<ChannelRow> {
  const inserted = await db.insert(channels).values(values).returning();
  return {
    ...inserted[0],
    channelInfo: normalizeChannelInfo(inserted[0].channelInfo),
  };
}

/** Inserts multiple channel rows inside a transaction and returns the persisted records. */
export async function insertChannelsBatch(
  db: QueryExecutor,
  valuesList: readonly NewChannelRow[],
): Promise<ChannelRow[]> {
  if (valuesList.length === 0) {
    return [];
  }
  const inserted = await db
    .insert(channels)
    .values([...valuesList])
    .returning();
  return inserted.map((r) => ({
    ...r,
    channelInfo: normalizeChannelInfo(r.channelInfo),
  }));
}

/** Updates a channel row by `id` (explicitly omitting `key` unless `patch.key` is provided) and returns it. */
export async function updateChannelById(
  db: QueryExecutor,
  id: number,
  patch: Partial<NewChannelRow>,
): Promise<ChannelRow | undefined> {
  const updated = await db
    .update(channels)
    .set(patch)
    .where(eq(channels.id, id))
    .returning();
  if (!updated[0]) {
    return undefined;
  }
  return {
    ...updated[0],
    channelInfo: normalizeChannelInfo(updated[0].channelInfo),
  };
}

/** Deletes a single channel row by `id`. */
export async function deleteChannelById(
  db: QueryExecutor,
  id: number,
): Promise<boolean> {
  const deleted = await db
    .delete(channels)
    .where(eq(channels.id, id))
    .returning({id: channels.id});
  return deleted.length > 0;
}

/** Deletes multiple channel rows by `ids` and returns the deleted IDs. */
export async function deleteChannelsByIds(
  db: QueryExecutor,
  ids: readonly number[],
): Promise<number[]> {
  if (ids.length === 0) {
    return [];
  }
  const deleted = await db
    .delete(channels)
    .where(inArray(channels.id, [...ids]))
    .returning({id: channels.id});
  return deleted.map((r) => r.id);
}

/** Deletes all manually or automatically disabled channels (`status IN (2, 3)`) and returns deleted IDs. */
export async function deleteDisabledChannels(
  db: QueryExecutor,
): Promise<number[]> {
  const deleted = await db
    .delete(channels)
    .where(
      inArray(channels.status, [
        CHANNEL_STATUS_MANUALLY_DISABLED,
        CHANNEL_STATUS_AUTO_DISABLED,
      ]),
    )
    .returning({id: channels.id});
  return deleted.map((r) => r.id);
}

/** Selects `{id, priority}` for all channels ordered by `id ASC` (optionally `FOR UPDATE` inside a tx). */
export async function listChannelPrioritySnapshots(
  db: QueryExecutor,
  lockRows = false,
): Promise<Array<{id: number; priority: number | null}>> {
  if (lockRows) {
    const raw = await db.execute(
      sql`SELECT "id", "priority" FROM "channels" ORDER BY "id" ASC FOR UPDATE`,
    );
    return (raw.rows as Array<{id: unknown; priority: unknown}>).map((r) => ({
      id: Number(r.id),
      priority:
        r.priority === null || r.priority === undefined
          ? null
          : Number(r.priority),
    }));
  }
  return db
    .select({id: channels.id, priority: channels.priority})
    .from(channels)
    .orderBy(asc(channels.id));
}

/** Finds all channels carrying `tag`. */
export async function findChannelsByTag(
  db: QueryExecutor,
  tag: string,
  includeKey: boolean,
): Promise<ChannelRow[]> {
  const rows = await db
    .select()
    .from(channels)
    .where(eq(channels.tag, tag))
    .orderBy(asc(channels.id));
  return rows.map((r) => {
    const normalized: ChannelRow = {
      ...r,
      channelInfo: normalizeChannelInfo(r.channelInfo),
    };
    return includeKey ? normalized : sanitizeChannelForResponse(normalized);
  });
}

/** Updates `status` across a batch of `channelIds`. */
export async function updateChannelsStatusBatch(
  db: QueryExecutor,
  channelIds: readonly number[],
  status: number,
): Promise<number> {
  if (channelIds.length === 0) {
    return 0;
  }
  const updated = await db
    .update(channels)
    .set({status})
    .where(inArray(channels.id, [...channelIds]))
    .returning({id: channels.id});
  return updated.length;
}

/** Sets `tag` across a batch of `channelIds`. */
export async function batchSetChannelsTag(
  db: QueryExecutor,
  channelIds: readonly number[],
  tag: string | null,
): Promise<ChannelRow[]> {
  if (channelIds.length === 0) {
    return [];
  }
  const updated = await db
    .update(channels)
    .set({tag})
    .where(inArray(channels.id, [...channelIds]))
    .returning();
  return updated.map((r) => ({
    ...r,
    channelInfo: normalizeChannelInfo(r.channelInfo),
  }));
}

/** Lists `id` and `models` for all channels (used to build `configured` model-to-channel maps without reading keys). */
export async function listChannelModelAssignments(
  db: QueryExecutor,
): Promise<Array<{id: number; status: number; models: string[]}>> {
  const rows = await db
    .select({
      id: channels.id,
      status: channels.status,
      models: channels.models,
    })
    .from(channels)
    .orderBy(asc(channels.id));
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    models: parseChannelModels(r.models),
  }));
}
