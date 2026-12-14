import * as crypto from 'node:crypto';
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import {USER_STATUS} from '../../../api/enums/user_status.js';
import type {
  DatabaseTransaction,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import {authFlows} from '../domain/auth_flow.js';
import {
  parseUserSetting,
  users,
  type NewUserRow,
  type UserRow,
  type UserSettingJson,
} from '../domain/user.js';
import {userSessions} from '../domain/user_session.js';
import {tokens} from '../../token_service/domain/token.js';

/** Initial root account quota (`100_000_000` units = `$200.00 USD` at `500_000` units/USD). */
export const INITIAL_ROOT_USER_QUOTA = 100_000_000;

/** Maximum symmetric safe integer wallet quota (`±9_007_199_254_740_991`). */
export const MAX_WALLET_QUOTA = Number.MAX_SAFE_INTEGER;

const ALPHANUMERIC_CHARS =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Generates a cryptographically random alphanumeric string of `length` characters. */
export function generateRandomAlphanumeric(length: number): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHANUMERIC_CHARS[bytes[i] % ALPHANUMERIC_CHARS.length];
  }
  return out;
}

/** Normalizes an email address (`trim().toLowerCase()`). */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Builds default `sidebar_modules` JSON string for a newly created user role. */
export function buildDefaultUserSetting(role: number): UserSettingJson {
  if (role === USER_ROLE.ROOT) {
    return {};
  }
  if (role >= USER_ROLE.ADMIN) {
    return {
      sidebar_modules: JSON.stringify({
        chat: true,
        console: true,
        personal: true,
        admin: {
          channel: true,
          models: true,
          token: true,
          user: true,
          redemption: true,
          topup: true,
          setting: false,
        },
      }),
    };
  }
  return {
    sidebar_modules: JSON.stringify({
      chat: true,
      console: true,
      personal: true,
      admin: false,
    }),
  };
}

/** Checks whether at least one non-deleted root user (`role = 100`) exists in `users`. */
export async function rootUserExists(db: QueryExecutor): Promise<boolean> {
  const rows = await db
    .select({id: users.id})
    .from(users)
    .where(and(eq(users.role, USER_ROLE.ROOT), isNull(users.deletedAt)))
    .limit(1);
  return rows.length > 0;
}

/** Inserts a root administrator account (`role = ROOT`). */
export async function createRootUser(
  db: QueryExecutor,
  params: {
    username: string;
    passwordHash: string;
    email?: string;
    displayName?: string;
    quota?: number;
    createdAtSeconds?: number;
  },
): Promise<UserRow> {
  const nowSeconds = params.createdAtSeconds ?? Math.floor(Date.now() / 1000);
  const [inserted] = await db
    .insert(users)
    .values({
      username: params.username,
      password: params.passwordHash,
      email: params.email ? normalizeEmail(params.email) : '',
      displayName: params.displayName ?? 'Root User',
      role: USER_ROLE.ROOT,
      status: USER_STATUS.ENABLED,
      quota: params.quota ?? INITIAL_ROOT_USER_QUOTA,
      group: 'default',
      affCode: generateRandomAlphanumeric(4),
      createdAt: nowSeconds,
      authVersion: 1,
    })
    .returning();
  return inserted;
}

/** Lazily loads a user's preferred interface/relay language from `users.setting` JSONB. */
export async function findUserLanguageById(
  db: QueryExecutor,
  userId: number,
): Promise<string | undefined> {
  const rows = await db
    .select({setting: users.setting})
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);

  const parsed = parseUserSetting(rows[0]?.setting);
  return typeof parsed.language === 'string' && parsed.language !== ''
    ? parsed.language
    : undefined;
}

/** Finds a non-deleted user by primary key `id`. */
export async function findUserById(
  db: QueryExecutor,
  userId: number,
): Promise<UserRow | undefined> {
  const rows = await db
    .select()
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Finds a user by `id` including soft-deleted rows (`Unscoped`). */
export async function findUserByIdUnscoped(
  db: QueryExecutor,
  userId: number,
): Promise<UserRow | undefined> {
  const rows = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0];
}

/** Locks a non-deleted user row `FOR UPDATE` inside a transaction. */
export async function findUserByIdForUpdate(
  tx: DatabaseTransaction,
  userId: number,
): Promise<UserRow | undefined> {
  const rows = await tx
    .select()
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for('update');
  return rows[0];
}

/** Finds a non-deleted user matching `username = identifier` or `LOWER(email) = LOWER(identifier)`. */
export async function findUserByLoginIdentifier(
  db: QueryExecutor,
  identifier: string,
): Promise<UserRow | undefined> {
  const trimmed = identifier.trim();
  if (!trimmed) {
    return undefined;
  }
  const normalized = normalizeEmail(trimmed);
  const rows = await db
    .select()
    .from(users)
    .where(
      and(
        isNull(users.deletedAt),
        or(
          eq(users.username, trimmed),
          and(ne(users.email, ''), sql`LOWER(${users.email}) = ${normalized}`),
        ),
      ),
    )
    .limit(1);
  return rows[0];
}

/**
 * Looks up a unique non-deleted user by normalized email (`LIMIT 2` to reject ambiguous legacy duplicates).
 */
export async function findUniqueUserByEmail(
  db: QueryExecutor,
  rawEmail: string,
): Promise<
  {kind: 'found'; user: UserRow} | {kind: 'not_found'} | {kind: 'ambiguous'}
> {
  const normalized = normalizeEmail(rawEmail);
  if (!normalized) {
    return {kind: 'not_found'};
  }
  const rows = await db
    .select()
    .from(users)
    .where(
      and(
        isNull(users.deletedAt),
        ne(users.email, ''),
        sql`LOWER(${users.email}) = ${normalized}`,
      ),
    )
    .limit(2);
  if (rows.length === 0) {
    return {kind: 'not_found'};
  }
  if (rows.length > 1) {
    return {kind: 'ambiguous'};
  }
  return {kind: 'found', user: rows[0]};
}

/** Checks unscoped whether an email address is already bound to any user (including soft-deleted). */
export async function isEmailAlreadyTaken(
  db: QueryExecutor,
  rawEmail: string,
  excludeUserId = 0,
): Promise<boolean> {
  const normalized = normalizeEmail(rawEmail);
  if (!normalized) {
    return false;
  }
  const conditions: SQL<unknown>[] = [
    ne(users.email, ''),
    sql`LOWER(${users.email}) = ${normalized}`,
  ];
  if (excludeUserId > 0) {
    conditions.push(ne(users.id, excludeUserId));
  }
  const rows = await db
    .select({total: count()})
    .from(users)
    .where(and(...conditions));
  return Number(rows[0]?.total ?? 0) > 0;
}

/**
 * Acquires a PostgreSQL transaction-scoped advisory lock on `hashtext(normalizedEmail)`
 * and verifies unscoped email uniqueness before inserting or binding an email.
 */
export async function ensureEmailAvailableInTx(
  tx: DatabaseTransaction,
  rawEmail: string,
  excludeUserId = 0,
): Promise<boolean> {
  const normalized = normalizeEmail(rawEmail);
  if (!normalized) {
    return true;
  }
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${normalized}))`);
  const taken = await isEmailAlreadyTaken(tx, normalized, excludeUserId);
  return !taken;
}

/** Checks unscoped whether `username` (or optional `email`) already exists, including soft-deleted rows. */
export async function checkUserExistsOrDeleted(
  db: QueryExecutor,
  username: string,
  email = '',
): Promise<boolean> {
  const normalizedEmail = normalizeEmail(email);
  const predicate = normalizedEmail
    ? or(
        eq(users.username, username),
        and(
          ne(users.email, ''),
          sql`LOWER(${users.email}) = ${normalizedEmail}`,
        ),
      )
    : eq(users.username, username);

  const rows = await db
    .select({id: users.id})
    .from(users)
    .where(predicate)
    .limit(1);
  return rows.length > 0;
}

/** Resolves a non-deleted inviter user ID from a referral `aff_code` (`0` when not found). */
export async function findInviterIdByAffCode(
  db: QueryExecutor,
  affCode: string,
): Promise<number> {
  const trimmed = affCode.trim();
  if (!trimmed) {
    return 0;
  }
  const rows = await db
    .select({id: users.id})
    .from(users)
    .where(and(eq(users.affCode, trimmed), isNull(users.deletedAt)))
    .limit(1);
  return rows[0]?.id ?? 0;
}

/** Generates a unique 4-character alphanumeric `aff_code` with collision retries. */
export async function generateUniqueAffCode(
  db: QueryExecutor,
): Promise<string> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = generateRandomAlphanumeric(4);
    const existing = await db
      .select({id: users.id})
      .from(users)
      .where(eq(users.affCode, candidate))
      .limit(1);
    if (existing.length === 0) {
      return candidate;
    }
  }
  return generateRandomAlphanumeric(8);
}

/** Inserts a new user row with role-appropriate default settings and a unique `aff_code`. */
export async function insertUser(
  db: QueryExecutor,
  values: {
    username: string;
    passwordHash: string;
    displayName?: string;
    email?: string;
    role?: number;
    status?: number;
    quota?: number;
    group?: string;
    inviterId?: number;
    remark?: string;
    createdAtSeconds?: number;
  },
): Promise<UserRow> {
  const role = values.role ?? USER_ROLE.COMMON;
  const nowSeconds = values.createdAtSeconds ?? Math.floor(Date.now() / 1000);
  const affCode = await generateUniqueAffCode(db);
  const insertValues: NewUserRow = {
    username: values.username,
    password: values.passwordHash,
    displayName: values.displayName ?? values.username,
    email: values.email ? normalizeEmail(values.email) : '',
    role,
    status: values.status ?? USER_STATUS.ENABLED,
    quota: values.quota ?? 0,
    group: values.group ?? 'default',
    affCode,
    inviterId: values.inviterId ?? 0,
    setting: buildDefaultUserSetting(role),
    remark: values.remark ?? '',
    createdAt: nowSeconds,
    authVersion: 1,
  };
  const [created] = await db.insert(users).values(insertValues).returning();
  return created;
}

/** Ensures a user has a non-empty `aff_code`, generating and persisting one if absent. */
export async function ensureUserAffCode(
  db: QueryExecutor,
  user: UserRow,
): Promise<string> {
  if (user.affCode && user.affCode.trim() !== '') {
    return user.affCode;
  }
  const code = await generateUniqueAffCode(db);
  await db.update(users).set({affCode: code}).where(eq(users.id, user.id));
  return code;
}

/** Atomically increments `users.auth_version` inside a transaction and returns the new version. */
export async function incrementUserAuthVersionInTx(
  tx: DatabaseTransaction,
  userId: number,
): Promise<number> {
  const updated = await tx
    .update(users)
    .set({authVersion: sql`${users.authVersion} + 1`})
    .where(eq(users.id, userId))
    .returning({authVersion: users.authVersion});
  if (!updated[0]) {
    throw new Error(`User ${userId} not found when incrementing auth_version`);
  }
  return updated[0].authVersion;
}

/** Updates `last_login_at` on successful login. */
export async function updateUserLastLoginAt(
  db: QueryExecutor,
  userId: number,
  nowSeconds: number,
): Promise<void> {
  await db
    .update(users)
    .set({lastLoginAt: nowSeconds})
    .where(eq(users.id, userId));
}

const ALLOWED_USER_SORT_FIELDS = new Set([
  'id',
  'username',
  'quota',
  'group',
  'created_at',
  'last_login_at',
]);

function buildUserOrderBy(sortByRaw?: string, sortOrderRaw?: string): SQL[] {
  const sortBy =
    sortByRaw && ALLOWED_USER_SORT_FIELDS.has(sortByRaw) ? sortByRaw : 'id';
  const ascending =
    sortByRaw && ALLOWED_USER_SORT_FIELDS.has(sortByRaw)
      ? sortOrderRaw?.toLowerCase() === 'asc'
      : false;

  const dir = ascending ? asc : desc;
  const primary = (() => {
    switch (sortBy) {
      case 'username':
        return dir(users.username);
      case 'quota':
        return dir(users.quota);
      case 'group':
        return dir(users.group);
      case 'created_at':
        return dir(users.createdAt);
      case 'last_login_at':
        return dir(users.lastLoginAt);
      default:
        return dir(users.id);
    }
  })();

  return sortBy === 'id' ? [primary] : [primary, desc(users.id)];
}

/** Paginated unscoped user query (`GET /api/user/`). */
export async function listUsersPage(
  db: QueryExecutor,
  params: {
    page: number;
    pageSize: number;
    sortBy?: string;
    sortOrder?: string;
  },
): Promise<{items: UserRow[]; total: number}> {
  const offset = (params.page - 1) * params.pageSize;
  const [totalRows, items] = await Promise.all([
    db.select({total: count()}).from(users),
    db
      .select()
      .from(users)
      .orderBy(...buildUserOrderBy(params.sortBy, params.sortOrder))
      .limit(params.pageSize)
      .offset(offset),
  ]);
  return {
    items,
    total: Number(totalRows[0]?.total ?? 0),
  };
}

/** Paginated filtered user search (`GET /api/user/search`). */
export async function searchUsersPage(
  db: QueryExecutor,
  params: {
    keyword?: string;
    group?: string;
    role?: number;
    status?: number;
    page: number;
    pageSize: number;
    sortBy?: string;
    sortOrder?: string;
  },
): Promise<{items: UserRow[]; total: number}> {
  const filters: SQL<unknown>[] = [];
  const kw = params.keyword?.trim() ?? '';
  if (kw !== '') {
    const pattern = `%${kw}%`;
    const kwConditions: SQL<unknown>[] = [
      ilike(users.username, pattern),
      ilike(users.email, pattern),
      ilike(users.displayName, pattern),
    ];
    if (/^\d+$/.test(kw)) {
      const numericId = Number(kw);
      if (Number.isSafeInteger(numericId) && numericId > 0) {
        kwConditions.push(eq(users.id, numericId));
      }
    }
    const combined = or(...kwConditions);
    if (combined) {
      filters.push(combined);
    }
  }

  if (params.group && params.group.trim() !== '') {
    filters.push(eq(users.group, params.group.trim()));
  }
  if (params.role !== undefined && !Number.isNaN(params.role)) {
    filters.push(eq(users.role, params.role));
  }
  if (params.status !== undefined && !Number.isNaN(params.status)) {
    if (params.status === -1) {
      filters.push(isNotNull(users.deletedAt));
    } else {
      filters.push(isNull(users.deletedAt));
      filters.push(eq(users.status, params.status));
    }
  }

  const whereClause = filters.length > 0 ? and(...filters) : undefined;
  const offset = (params.page - 1) * params.pageSize;

  const [totalRows, items] = await Promise.all([
    whereClause
      ? db.select({total: count()}).from(users).where(whereClause)
      : db.select({total: count()}).from(users),
    (whereClause
      ? db.select().from(users).where(whereClause)
      : db.select().from(users)
    )
      .orderBy(...buildUserOrderBy(params.sortBy, params.sortOrder))
      .limit(params.pageSize)
      .offset(offset),
  ]);

  return {
    items,
    total: Number(totalRows[0]?.total ?? 0),
  };
}

/** Soft-deletes a user row (`deleted_at = now()`) inside a transaction. */
export async function softDeleteUserInTx(
  tx: DatabaseTransaction,
  userId: number,
  now: Date = new Date(),
): Promise<void> {
  await tx.update(users).set({deletedAt: now}).where(eq(users.id, userId));
}

/**
 * Permanently deletes a user row and all of their authentication artifacts
 * (`user_sessions`, `auth_flows`, and later Phase 2/8 tables), preserving usage/billing history.
 */
export async function hardDeleteUserAndAuthArtifactsInTx(
  tx: DatabaseTransaction,
  userId: number,
): Promise<void> {
  await tx.delete(tokens).where(eq(tokens.userId, userId));
  await tx.delete(userSessions).where(eq(userSessions.userId, userId));
  await tx.delete(authFlows).where(eq(authFlows.userId, userId));
  await tx.delete(users).where(eq(users.id, userId));
}
