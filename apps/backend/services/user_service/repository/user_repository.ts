import {and, eq, isNull} from 'drizzle-orm';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import {USER_STATUS} from '../../../api/enums/user_status.js';
import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {users, type UserRow} from '../domain/user.js';

/** Initial root account quota (`100_000_000` units = `$200.00 USD` at `500_000` units/USD). */
export const INITIAL_ROOT_USER_QUOTA = 100_000_000;

/** Checks whether at least one non-deleted root user (`role = 100`) exists in `users`. */
export async function rootUserExists(db: QueryExecutor): Promise<boolean> {
  const rows = await db
    .select({id: users.id})
    .from(users)
    .where(and(eq(users.role, USER_ROLE.ROOT), isNull(users.deletedAt)))
    .limit(1);
  return rows.length > 0;
}

/** Inserts the initial root administrator account during first-run setup. */
export async function createRootUser(
  db: QueryExecutor,
  params: {
    username: string;
    passwordHash: string;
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
      displayName: 'Root User',
      role: USER_ROLE.ROOT,
      status: USER_STATUS.ENABLED,
      quota: params.quota ?? INITIAL_ROOT_USER_QUOTA,
      group: 'default',
      createdAt: nowSeconds,
      authVersion: 1,
    })
    .returning();
  return inserted;
}

/** Lazily loads a user's preferred interface/relay language from `users.setting` JSON. */
export async function findUserLanguageById(
  db: QueryExecutor,
  userId: number,
): Promise<string | undefined> {
  const rows = await db
    .select({setting: users.setting})
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);

  const rawSetting = rows[0]?.setting?.trim() ?? '';
  if (!rawSetting) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawSetting) as {language?: unknown};
    return typeof parsed.language === 'string' ? parsed.language : undefined;
  } catch {
    return undefined;
  }
}
