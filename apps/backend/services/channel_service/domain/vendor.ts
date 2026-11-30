import * as crypto from 'node:crypto';
import {
  bigint,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Upstream model vendors table (`vendors`), aligned with `new-api/model/vendor_meta.go`.
 */
export const vendors = pgTable(
  'vendors',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', {length: 128}).notNull(),
    description: text('description').notNull().default(''),
    icon: varchar('icon', {length: 128}).notNull().default(''),
    status: integer('status').notNull().default(1),
    createdTime: bigint('created_time', {mode: 'number'}).notNull().default(0),
    updatedTime: bigint('updated_time', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('uk_vendor_name_delete_at').on(table.name, table.deletedAt),
    index('idx_vendors_deleted_at').on(table.deletedAt),
  ],
);

/** Row shape selected from the `vendors` table. */
export type VendorRow = typeof vendors.$inferSelect;

/** Row shape inserted into the `vendors` table. */
export type NewVendorRow = typeof vendors.$inferInsert;

/** Computes the deterministic optimistic concurrency version hash (`VendorRecordVersion`) for a vendor row. */
export function computeVendorRecordVersion(vendor: {
  id: number;
  name: string;
  description?: string | null;
  icon?: string | null;
  status: number;
  updatedTime: number;
}): string {
  const canonical = JSON.stringify([
    vendor.id,
    vendor.name,
    vendor.description ?? '',
    vendor.icon ?? '',
    vendor.status,
    vendor.updatedTime,
  ]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}
