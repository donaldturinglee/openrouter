import {pgTable, serial, text, uniqueIndex, varchar} from 'drizzle-orm/pg-core';

/**
 * Shared RSA-2048 login transport encryption key table (`login_encryption_keys`).
 * Persists `slot = 'active'` so all replicas present the same public key and `kid`.
 */
export const loginEncryptionKeys = pgTable(
  'login_encryption_keys',
  {
    id: serial('id').primaryKey(),
    slot: varchar('slot', {length: 32}).notNull(),
    privateKeyPem: text('private_key_pem').notNull(),
  },
  (table) => [uniqueIndex('unique_login_encryption_keys_slot').on(table.slot)],
);

/** Row shape selected from `login_encryption_keys`. */
export type LoginEncryptionKeyRow = typeof loginEncryptionKeys.$inferSelect;

/** Row shape inserted into `login_encryption_keys`. */
export type NewLoginEncryptionKeyRow = typeof loginEncryptionKeys.$inferInsert;
