import * as crypto from 'node:crypto';
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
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
import {
  roles,
  userRoles,
  userAccessTokens,
} from '../domain/access_token_rbac.js';
import {authFlows} from '../domain/auth_flow.js';
import {externalIdentityClaims, userOauthBindings} from '../domain/oauth.js';
import {
  passkeyCredentials,
  twoFaBackupCodes,
  twoFas,
} from '../domain/security_mfa.js';
import {
  parseUserSetting,
  accounts,
  users,
  type UserRow,
  type UserSettingJson,
} from '../domain/user.js';
import {userSessions} from '../domain/user_session.js';
import {tokens} from '../../token_service/domain/token.js';

// Resolve one console level for a user even if several roles are assigned.
// A correlated aggregate keeps pagination and row locks on the underlying records.
export const userLevel = sql<number>`(SELECT COALESCE(max(r.level),0)
  FROM user_roles ur JOIN roles r ON r.id=ur.role_id
  WHERE ur.user_id = "users"."id" AND r.owner_user_id IS NULL)`;

const {userId: _userId, ...accountColumns} = getTableColumns(accounts);
export const userFields = {
  ...getTableColumns(users),
  ...accountColumns,
  role: userLevel,
};

export function selectUsers(db: QueryExecutor) {
  return db
    .select(userFields)
    .from(users)
    .innerJoin(accounts, eq(accounts.userId, users.id));
}

async function assignBuiltinRole(
  tx: DatabaseTransaction,
  userId: number,
  level: number,
) {
  const [role] = await tx
    .select({id: roles.id})
    .from(roles)
    .where(and(eq(roles.level, level), eq(roles.builtin, true)))
    .limit(1);
  if (!role) throw new Error('Unknown console role');
  await tx.insert(userRoles).values({userId, roleId: role.id});
}

/** Change the console role without deleting custom permissions or other memberships. */
export async function replaceBuiltinRole(
  tx: DatabaseTransaction,
  userId: number,
  level: number,
) {
  await tx
    .delete(userRoles)
    .where(
      and(
        eq(userRoles.userId, userId),
        inArray(
          userRoles.roleId,
          tx.select({id: roles.id}).from(roles).where(eq(roles.builtin, true)),
        ),
      ),
    );
  await assignBuiltinRole(tx, userId, level);
}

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
    .where(and(eq(userLevel, USER_ROLE.ROOT), isNull(users.deletedAt)))
    .limit(1);
  return rows.length > 0;
}

/** Inserts a root administrator account (`role = ROOT`). */
export async function createRootUser(
  db: QueryExecutor,
  params: {
    username: string;
    passwordHash: string;
    email: string;
    displayName?: string;
    createdAtSeconds?: number;
  },
): Promise<UserRow> {
  return insertUser(db, {
    ...params,
    displayName: params.displayName ?? 'Root User',
    role: USER_ROLE.ROOT,
  });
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
  const rows = await selectUsers(db)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  return rows[0];
}

/** Finds a user by `id` including soft-deleted rows (`Unscoped`). */
export async function findUserByIdUnscoped(
  db: QueryExecutor,
  userId: number,
): Promise<UserRow | undefined> {
  const rows = await selectUsers(db).where(eq(users.id, userId)).limit(1);
  return rows[0];
}

/** Locks a non-deleted user row `FOR UPDATE` inside a transaction. */
export async function findUserByIdForUpdate(
  tx: DatabaseTransaction,
  userId: number,
): Promise<UserRow | undefined> {
  const rows = await selectUsers(tx)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for('update');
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
  const rows = await selectUsers(db)
    .where(
      and(
        isNull(users.deletedAt),
        ne(accounts.email, ''),
        sql`LOWER(${accounts.email}) = ${normalized}`,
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
    ne(accounts.email, ''),
    sql`LOWER(${accounts.email}) = ${normalized}`,
  ];
  if (excludeUserId > 0) {
    conditions.push(ne(accounts.userId, excludeUserId));
  }
  const rows = await db
    .select({total: count()})
    .from(accounts)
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

/** Checks whether a username exists, including soft-deleted rows. */
export async function checkUserExistsOrDeleted(
  db: QueryExecutor,
  username: string,
): Promise<boolean> {
  const rows = await db
    .select({id: users.id})
    .from(users)
    .where(eq(users.username, username))
    .limit(1);
  return rows.length > 0;
}

/** Inserts a new user row with role-appropriate default settings. */
export async function insertUser(
  db: QueryExecutor,
  values: {
    username: string;
    passwordHash: string;
    displayName?: string;
    email?: string;
    role?: number;
    status?: number;
    remark?: string;
    createdAtSeconds?: number;
  },
): Promise<UserRow> {
  const role = values.role ?? USER_ROLE.COMMON;
  const nowSeconds = values.createdAtSeconds ?? Math.floor(Date.now() / 1000);
  return db.transaction(async (tx) => {
    const [profile] = await tx
      .insert(users)
      .values({
        username: values.username,
        displayName: values.displayName ?? values.username,
        setting: buildDefaultUserSetting(role),
        remark: values.remark ?? '',
        createdAt: nowSeconds,
      })
      .returning({id: users.id});
    await tx.insert(accounts).values({
      userId: profile.id,
      password: values.passwordHash,
      email: normalizeEmail(values.email ?? ''),
      status: values.status ?? USER_STATUS.ENABLED,
    });
    await assignBuiltinRole(tx, profile.id, role);
    const created = await findUserById(tx, profile.id);
    if (!created) throw new Error('Failed to initialize account');
    return created;
  });
}

/** Atomically increments `accounts.auth_version` inside a transaction and returns the new version. */
export async function incrementUserAuthVersionInTx(
  tx: DatabaseTransaction,
  userId: number,
): Promise<number> {
  const updated = await tx
    .update(accounts)
    .set({authVersion: sql`${accounts.authVersion} + 1`})
    .where(eq(accounts.userId, userId))
    .returning({authVersion: accounts.authVersion});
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
    .update(accounts)
    .set({lastLoginAt: nowSeconds})
    .where(eq(accounts.userId, userId));
}

const ALLOWED_USER_SORT_FIELDS = new Set([
  'id',
  'username',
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
      case 'created_at':
        return dir(users.createdAt);
      case 'last_login_at':
        return dir(accounts.lastLoginAt);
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
    db
      .select({total: count()})
      .from(users)
      .innerJoin(accounts, eq(accounts.userId, users.id)),
    selectUsers(db)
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
      ilike(accounts.email, pattern),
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

  if (params.role !== undefined && !Number.isNaN(params.role)) {
    filters.push(eq(userLevel, params.role));
  }
  if (params.status !== undefined && !Number.isNaN(params.status)) {
    if (params.status === -1) {
      filters.push(isNotNull(users.deletedAt));
    } else {
      filters.push(isNull(users.deletedAt));
      filters.push(eq(accounts.status, params.status));
    }
  }

  const whereClause = filters.length > 0 ? and(...filters) : undefined;
  const offset = (params.page - 1) * params.pageSize;

  const [totalRows, items] = await Promise.all([
    whereClause
      ? db
          .select({total: count()})
          .from(users)
          .innerJoin(accounts, eq(accounts.userId, users.id))
          .where(whereClause)
      : db
          .select({total: count()})
          .from(users)
          .innerJoin(accounts, eq(accounts.userId, users.id)),
    (whereClause ? selectUsers(db).where(whereClause) : selectUsers(db))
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
  await tx
    .delete(externalIdentityClaims)
    .where(eq(externalIdentityClaims.userId, userId));
  await tx
    .delete(userOauthBindings)
    .where(eq(userOauthBindings.userId, userId));
  await tx
    .delete(passkeyCredentials)
    .where(eq(passkeyCredentials.userId, userId));
  await tx.delete(twoFaBackupCodes).where(eq(twoFaBackupCodes.userId, userId));
  await tx.delete(twoFas).where(eq(twoFas.userId, userId));
  await tx.delete(userAccessTokens).where(eq(userAccessTokens.userId, userId));
  await tx.delete(tokens).where(eq(tokens.userId, userId));
  await tx.delete(userSessions).where(eq(userSessions.userId, userId));
  await tx.delete(authFlows).where(eq(authFlows.userId, userId));
  await tx.delete(users).where(eq(users.id, userId));
}
