import * as crypto from 'node:crypto';
import {and, eq, gt, isNotNull, isNull, lt, or, type SQL} from 'drizzle-orm';

import type {
  DatabaseClient,
  DatabaseTransaction,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import {authFlows, type AuthFlowRow} from '../domain/auth_flow.js';

/** Default retention window (`24h`) before expired or consumed `auth_flows` rows are purged. */
export const AUTH_FLOW_DEFAULT_CLEANUP_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Reason why an `auth_flows` ceremony token could not be consumed. */
export type AuthFlowFailureKind = 'invalid' | 'consumed' | 'expired';

/** Typed error thrown when atomic consumption of an `auth_flows` token fails. */
export class AuthFlowConsumeError extends Error {
  readonly kind: AuthFlowFailureKind;

  constructor(kind: AuthFlowFailureKind, message?: string) {
    super(message ?? `Auth flow token is ${kind}`);
    this.name = 'AuthFlowConsumeError';
    this.kind = kind;
  }
}

/** Match criteria enforced atomically during `consumeAuthFlowWithAction`. */
export interface AuthFlowMatch {
  token: string;
  purpose: string;
  provider?: string;
  intent?: string;
  userId?: number;
  sessionId?: string;
}

/** Computes the domain-separated HMAC-SHA256 digest stored in `auth_flows.token_hash`. */
export function hashAuthFlowToken(
  sessionSecret: string,
  token: string,
): string {
  return crypto
    .createHmac('sha256', `auth-flow-v1:${sessionSecret}`)
    .update(token, 'utf8')
    .digest('hex');
}

/** Generates a 256-bit cryptographically random URL-safe ceremony token (`43` chars). */
export function generateAuthFlowToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Inserts a new single-use `auth_flows` row and returns the plaintext token alongside the stored row. */
export async function createAuthFlow(
  db: QueryExecutor,
  sessionSecret: string,
  params: {
    purpose: string;
    ttlSeconds: number;
    provider?: string;
    intent?: string;
    userId?: number;
    sessionId?: string;
    payload?: string;
    now?: Date;
  },
): Promise<{token: string; flow: AuthFlowRow}> {
  const now = params.now ?? new Date();
  const expiresAt = new Date(now.getTime() + params.ttlSeconds * 1000);
  const token = generateAuthFlowToken();
  const tokenHash = hashAuthFlowToken(sessionSecret, token);

  const [inserted] = await db
    .insert(authFlows)
    .values({
      tokenHash,
      purpose: params.purpose,
      provider: params.provider ?? '',
      intent: params.intent ?? '',
      userId: params.userId ?? 0,
      sessionId: params.sessionId ?? '',
      payload: params.payload ?? '',
      createdAt: now,
      expiresAt,
    })
    .returning();

  return {token, flow: inserted};
}

function buildMatchPredicates(
  tokenHash: string,
  match: AuthFlowMatch,
): SQL<unknown>[] {
  const predicates: SQL<unknown>[] = [
    eq(authFlows.tokenHash, tokenHash),
    eq(authFlows.purpose, match.purpose),
  ];
  if (match.provider !== undefined && match.provider !== '') {
    predicates.push(eq(authFlows.provider, match.provider));
  }
  if (match.intent !== undefined && match.intent !== '') {
    predicates.push(eq(authFlows.intent, match.intent));
  }
  if (match.userId !== undefined && match.userId > 0) {
    predicates.push(eq(authFlows.userId, match.userId));
  }
  if (match.sessionId !== undefined && match.sessionId !== '') {
    predicates.push(eq(authFlows.sessionId, match.sessionId));
  }
  return predicates;
}

/**
 * Atomically marks a matching, unexpired, unconsumed `auth_flows` row as consumed
 * and runs `action` inside the same database transaction (rolling back `consumed_at` on failure).
 */
export async function consumeAuthFlowWithAction<T>(
  db: DatabaseClient,
  sessionSecret: string,
  match: AuthFlowMatch,
  action: (tx: DatabaseTransaction, flow: AuthFlowRow) => Promise<T>,
  now: Date = new Date(),
): Promise<T> {
  if (!match.token || !match.purpose) {
    throw new AuthFlowConsumeError('invalid');
  }
  const tokenHash = hashAuthFlowToken(sessionSecret, match.token);
  const predicates = buildMatchPredicates(tokenHash, match);

  return db.transaction(async (tx) => {
    const updated = await tx
      .update(authFlows)
      .set({consumedAt: now})
      .where(
        and(
          ...predicates,
          isNull(authFlows.consumedAt),
          gt(authFlows.expiresAt, now),
        ),
      )
      .returning();

    if (updated.length !== 1) {
      const existingRows = await tx
        .select()
        .from(authFlows)
        .where(and(...predicates))
        .limit(1);
      const existing = existingRows[0];
      if (!existing) {
        throw new AuthFlowConsumeError('invalid');
      }
      if (existing.consumedAt !== null) {
        throw new AuthFlowConsumeError('consumed');
      }
      if (existing.expiresAt.getTime() <= now.getTime()) {
        throw new AuthFlowConsumeError('expired');
      }
      throw new AuthFlowConsumeError('invalid');
    }

    return action(tx, updated[0]);
  });
}

/** Deletes expired or consumed `auth_flows` rows older than `retentionMs`. */
export async function deleteExpiredAuthFlows(
  db: QueryExecutor,
  retentionMs = AUTH_FLOW_DEFAULT_CLEANUP_RETENTION_MS,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionMs);
  const deleted = await db
    .delete(authFlows)
    .where(
      or(
        lt(authFlows.expiresAt, cutoff),
        and(isNotNull(authFlows.consumedAt), lt(authFlows.consumedAt, cutoff)),
      ),
    )
    .returning({id: authFlows.id});
  return deleted.length;
}

/** Permanently deletes all `auth_flows` belonging to a user during hard user deletion. */
export async function deleteAuthFlowsByUserId(
  db: QueryExecutor,
  userId: number,
): Promise<void> {
  await db.delete(authFlows).where(eq(authFlows.userId, userId));
}
