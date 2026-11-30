import {eq} from 'drizzle-orm';

import type {QueryExecutor} from '../../../framework/database/postgresql.js';
import {
  loginEncryptionKeys,
  type LoginEncryptionKeyRow,
} from '../domain/login_encryption_key.js';

/** Singleton slot identifier for the cluster-shared RSA-2048 login key. */
export const ACTIVE_LOGIN_ENCRYPTION_KEY_SLOT = 'active';

/** Fetches the active RSA-2048 private key row if initialized. */
export async function findActiveLoginEncryptionKey(
  db: QueryExecutor,
): Promise<LoginEncryptionKeyRow | undefined> {
  const rows = await db
    .select()
    .from(loginEncryptionKeys)
    .where(eq(loginEncryptionKeys.slot, ACTIVE_LOGIN_ENCRYPTION_KEY_SLOT))
    .limit(1);
  return rows[0];
}

/**
 * Ensures `login_encryption_keys(slot='active')` exists, using `ON CONFLICT DO NOTHING`
 * followed by a re-read so concurrent replicas converge on the exact same keypair.
 */
export async function ensureActiveLoginEncryptionKey(
  db: QueryExecutor,
  generatePrivateKeyPem: () => string,
): Promise<LoginEncryptionKeyRow> {
  const existing = await findActiveLoginEncryptionKey(db);
  if (existing) {
    return existing;
  }

  const candidatePem = generatePrivateKeyPem();
  await db
    .insert(loginEncryptionKeys)
    .values({
      slot: ACTIVE_LOGIN_ENCRYPTION_KEY_SLOT,
      privateKeyPem: candidatePem,
    })
    .onConflictDoNothing({target: loginEncryptionKeys.slot});

  const converged = await findActiveLoginEncryptionKey(db);
  if (!converged) {
    throw new Error('Failed to persist active login encryption key');
  }
  return converged;
}
