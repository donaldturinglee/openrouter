import {and, count, desc, eq, gt, lte, ne, or} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {
  userSessions,
  type NewUserSessionRow,
  type UserSessionRow,
} from '../domain/user_session.js';

/** Truncates a UTF-8 string to at most `maxBytes` without splitting multibyte code points. */
export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  const trimmed = value.trim();
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) {
    return trimmed;
  }
  let result = '';
  let usedBytes = 0;
  for (const ch of trimmed) {
    const charBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += charBytes;
  }
  return result;
}

/** Inserts a new `user_sessions` record (truncating `ip` to 64B and `user_agent` to 512B). */
export async function insertUserSession(
  db: QueryExecutor,
  row: NewUserSessionRow,
): Promise<UserSessionRow> {
  const [inserted] = await db
    .insert(userSessions)
    .values({
      ...row,
      ip: truncateUtf8Bytes(row.ip ?? '', 64),
      userAgent: truncateUtf8Bytes(row.userAgent ?? '', 512),
    })
    .returning();
  return inserted;
}

/** Reads a `user_sessions` row by primary key `sid`. */
export async function findUserSessionBySid(
  db: QueryExecutor,
  sid: string,
): Promise<UserSessionRow | undefined> {
  const rows = await db
    .select()
    .from(userSessions)
    .where(eq(userSessions.sid, sid))
    .limit(1);
  return rows[0];
}

/** Reads a `user_sessions` row scoped to `(sid, user_id)`. */
export async function findUserSessionBySidAndUser(
  db: QueryExecutor,
  sid: string,
  userId: number,
): Promise<UserSessionRow | undefined> {
  const rows = await db
    .select()
    .from(userSessions)
    .where(and(eq(userSessions.sid, sid), eq(userSessions.userId, userId)))
    .limit(1);
  return rows[0];
}

/**
 * Re-checks in PostgreSQL that an active session snapshot is still active at the exact
 * `(version, user_auth_version)` when the observation deadline expired during cache write.
 */
export async function confirmUserSessionActiveSnapshot(
  db: QueryExecutor,
  snapshot: {
    sid: string;
    userId: number;
    version: number;
    userAuthVersion: number;
  },
  nowSeconds: number,
): Promise<boolean> {
  const rows = await db
    .select({total: count()})
    .from(userSessions)
    .where(
      and(
        eq(userSessions.sid, snapshot.sid),
        eq(userSessions.userId, snapshot.userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, nowSeconds),
        eq(userSessions.version, snapshot.version),
        eq(userSessions.userAuthVersion, snapshot.userAuthVersion),
      ),
    );
  return Number(rows[0]?.total ?? 0) === 1;
}

/** Counts all active, unexpired sessions for `userId` (including older `user_auth_version` rows). */
export async function countActiveSessionsForUser(
  db: QueryExecutor,
  userId: number,
  nowSeconds: number,
): Promise<number> {
  const rows = await db
    .select({total: count()})
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        eq(userSessions.status, 'active'),
        gt(userSessions.expiresAt, nowSeconds),
      ),
    );
  return Number(rows[0]?.total ?? 0);
}

/** Counts all sessions created for `userId` strictly after `sinceCreatedAtSeconds`. */
export async function countIssuedSessionsInWindow(
  db: QueryExecutor,
  userId: number,
  sinceCreatedAtSeconds: number,
): Promise<number> {
  const rows = await db
    .select({total: count()})
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        gt(userSessions.createdAt, sinceCreatedAtSeconds),
      ),
    );
  return Number(rows[0]?.total ?? 0);
}

/**
 * Lists up to `limit` (`100`) active, unexpired sessions at the user's current `userAuthVersion`,
 * placing `currentSid` first followed by others ordered by `last_active_at DESC, created_at DESC`.
 */
export async function listActiveUserSessions(
  db: QueryExecutor,
  params: {
    userId: number;
    userAuthVersion: number;
    currentSid: string;
    nowSeconds: number;
    limit?: number;
  },
): Promise<UserSessionRow[]> {
  const maxRows = params.limit ?? 100;
  const rows = await db
    .select()
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, params.userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
        eq(userSessions.userAuthVersion, params.userAuthVersion),
      ),
    )
    .orderBy(desc(userSessions.lastActiveAt), desc(userSessions.createdAt))
    .limit(maxRows + 1);

  const currentIdx = rows.findIndex((row) => row.sid === params.currentSid);
  if (currentIdx > 0) {
    const [currentRow] = rows.splice(currentIdx, 1);
    rows.unshift(currentRow);
  }
  return rows.slice(0, maxRows);
}

/**
 * Performs an atomic compare-and-swap rotation of `refresh_hash` -> `previous_refresh_hash`
 * with a `previous_valid_until` replay grace window.
 */
export async function casRotateUserSessionRefresh(
  db: QueryExecutor,
  params: {
    sid: string;
    userId: number;
    expectedRefreshHash: string;
    nextRefreshHash: string;
    previousValidUntil: number;
    nowSeconds: number;
    ip?: string;
    userAgent?: string;
  },
): Promise<UserSessionRow | undefined> {
  const patch: Partial<NewUserSessionRow> = {
    previousRefreshHash: params.expectedRefreshHash,
    previousValidUntil: params.previousValidUntil,
    refreshHash: params.nextRefreshHash,
    lastActiveAt: params.nowSeconds,
  };
  if (params.ip !== undefined) {
    patch.ip = truncateUtf8Bytes(params.ip, 64);
  }
  if (params.userAgent !== undefined) {
    patch.userAgent = truncateUtf8Bytes(params.userAgent, 512);
  }

  const updated = await db
    .update(userSessions)
    .set(patch)
    .where(
      and(
        eq(userSessions.sid, params.sid),
        eq(userSessions.userId, params.userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
        eq(userSessions.refreshHash, params.expectedRefreshHash),
      ),
    )
    .returning();
  return updated[0];
}

/** Marks a single active session as `revoked` if still active. */
export async function markUserSessionRevoked(
  db: QueryExecutor,
  params: {
    sid: string;
    userId: number;
    reason: string;
    nowSeconds: number;
  },
): Promise<UserSessionRow | undefined> {
  const updated = await db
    .update(userSessions)
    .set({
      status: 'revoked',
      revokedAt: params.nowSeconds,
      revokedReason: params.reason,
    })
    .where(
      and(
        eq(userSessions.sid, params.sid),
        eq(userSessions.userId, params.userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
      ),
    )
    .returning();
  return updated[0];
}

/**
 * Revokes a session by matching either `refresh_hash` or (within the 30s grace window) `previous_refresh_hash`.
 */
export async function markUserSessionRevokedByRefreshHash(
  db: QueryExecutor,
  params: {
    sid: string;
    presentedHash: string;
    reason: string;
    nowSeconds: number;
  },
): Promise<UserSessionRow | undefined> {
  const updated = await db
    .update(userSessions)
    .set({
      status: 'revoked',
      revokedAt: params.nowSeconds,
      revokedReason: params.reason,
    })
    .where(
      and(
        eq(userSessions.sid, params.sid),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
        or(
          eq(userSessions.refreshHash, params.presentedHash),
          and(
            eq(userSessions.previousRefreshHash, params.presentedHash),
            gt(userSessions.previousValidUntil, params.nowSeconds - 1),
          ),
        ),
      ),
    )
    .returning();
  return updated[0];
}

/** Selects all active sessions for `userId` except `keepSid` (including stale `user_auth_version` rows). */
export async function findActiveOtherUserSessions(
  db: QueryExecutor,
  userId: number,
  keepSid: string,
  nowSeconds: number,
): Promise<UserSessionRow[]> {
  return db
    .select()
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        ne(userSessions.sid, keepSid),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, nowSeconds),
      ),
    );
}

/** Marks all active sessions for `userId` except `keepSid` as `revoked`. */
export async function markOtherUserSessionsRevoked(
  db: QueryExecutor,
  params: {
    userId: number;
    keepSid: string;
    reason: string;
    nowSeconds: number;
  },
): Promise<UserSessionRow[]> {
  return db
    .update(userSessions)
    .set({
      status: 'revoked',
      revokedAt: params.nowSeconds,
      revokedReason: params.reason,
    })
    .where(
      and(
        eq(userSessions.userId, params.userId),
        ne(userSessions.sid, params.keepSid),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
      ),
    )
    .returning();
}

/** Selects all active sessions for `userId` so Valkey tombstones can be written prior to DB revocation. */
export async function findAllActiveUserSessions(
  db: QueryExecutor,
  userId: number,
  nowSeconds: number,
): Promise<UserSessionRow[]> {
  return db
    .select()
    .from(userSessions)
    .where(
      and(
        eq(userSessions.userId, userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, nowSeconds),
      ),
    );
}

/** Marks all active sessions for `userId` as `revoked`. */
export async function markAllUserSessionsRevoked(
  db: QueryExecutor,
  params: {
    userId: number;
    reason: string;
    nowSeconds: number;
  },
): Promise<UserSessionRow[]> {
  return db
    .update(userSessions)
    .set({
      status: 'revoked',
      revokedAt: params.nowSeconds,
      revokedReason: params.reason,
    })
    .where(
      and(
        eq(userSessions.userId, params.userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
      ),
    )
    .returning();
}

/**
 * Advances a browser session's `version` (`sv + 1`) and `user_auth_version` after an authenticated
 * security change (such as a password update) so the caller stays signed in while other sessions die.
 */
export async function advanceUserSessionVersion(
  db: QueryExecutor,
  params: {
    sid: string;
    userId: number;
    newUserAuthVersion: number;
    nowSeconds: number;
  },
): Promise<UserSessionRow | undefined> {
  const existing = await findUserSessionBySidAndUser(
    db,
    params.sid,
    params.userId,
  );
  if (
    !existing ||
    existing.status !== 'active' ||
    existing.revokedAt !== 0 ||
    existing.expiresAt <= params.nowSeconds
  ) {
    return undefined;
  }

  const updated = await db
    .update(userSessions)
    .set({
      version: existing.version + 1,
      userAuthVersion: params.newUserAuthVersion,
      lastActiveAt: params.nowSeconds,
    })
    .where(
      and(
        eq(userSessions.sid, params.sid),
        eq(userSessions.userId, params.userId),
        eq(userSessions.status, 'active'),
        eq(userSessions.revokedAt, 0),
        gt(userSessions.expiresAt, params.nowSeconds),
        eq(userSessions.version, existing.version),
      ),
    )
    .returning();
  return updated[0];
}

/** Purges expired sessions and revoked sessions past `revokedRetentionSeconds`. */
export async function deleteExpiredUserSessions(
  db: QueryExecutor,
  nowSeconds: number,
  revokedRetentionSeconds: number,
): Promise<number> {
  const revokedCutoff = nowSeconds - revokedRetentionSeconds;
  const deleted = await db
    .delete(userSessions)
    .where(
      or(
        lte(userSessions.expiresAt, nowSeconds),
        and(
          eq(userSessions.status, 'revoked'),
          gt(userSessions.revokedAt, 0),
          lte(userSessions.revokedAt, revokedCutoff),
        ),
      ),
    )
    .returning({sid: userSessions.sid});
  return deleted.length;
}

/** Permanently deletes all `user_sessions` rows belonging to a user during hard user deletion. */
export async function deleteUserSessionsByUserId(
  db: QueryExecutor,
  userId: number,
): Promise<void> {
  await db.delete(userSessions).where(eq(userSessions.userId, userId));
}
