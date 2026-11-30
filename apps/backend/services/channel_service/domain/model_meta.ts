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

/** Exact model name match (`models.name_rule = 0`). */
export const NAME_RULE_EXACT = 0;

/** Prefix model name match (`models.name_rule = 1`). */
export const NAME_RULE_PREFIX = 1;

/** Substring (`contains`) model name match (`models.name_rule = 2`). */
export const NAME_RULE_CONTAINS = 2;

/** Suffix model name match (`models.name_rule = 3`). */
export const NAME_RULE_SUFFIX = 3;

/** Catalog evaluation order: exact (`0`), prefix (`1`), suffix (`3`), then contains (`2`). */
export const MODEL_META_RULE_PRECEDENCE = [
  NAME_RULE_EXACT,
  NAME_RULE_PREFIX,
  NAME_RULE_SUFFIX,
  NAME_RULE_CONTAINS,
] as const;

/** Aggregated visibility state on the public model square (`ModelSquareState`). */
export type ModelSquareState = 'visible' | 'unavailable' | 'hidden' | 'partial';

/** Checks whether a model metadata rule matches a concrete channel model name. */
export function modelMetaMatchesName(
  rule: {modelName: string; nameRule: number},
  candidateName: string,
): boolean {
  switch (rule.nameRule) {
    case NAME_RULE_PREFIX:
      return candidateName.startsWith(rule.modelName);
    case NAME_RULE_SUFFIX:
      return candidateName.endsWith(rule.modelName);
    case NAME_RULE_CONTAINS:
      return candidateName.includes(rule.modelName);
    case NAME_RULE_EXACT:
    default:
      return candidateName === rule.modelName;
  }
}

/**
 * Resolves effective model metadata for concrete model names following `new-api` precedence:
 * `0` (exact) -> `1` (prefix) -> `3` (suffix) -> `2` (contains).
 */
export function resolveModelMetadataByPrecedence<
  T extends {modelName: string; nameRule: number},
>(records: readonly T[], concreteNames: readonly string[]): Map<string, T> {
  const resolved = new Map<string, T>();
  for (const record of records) {
    if (
      record.nameRule === NAME_RULE_EXACT &&
      !resolved.has(record.modelName)
    ) {
      resolved.set(record.modelName, record);
    }
  }
  for (const rule of [
    NAME_RULE_PREFIX,
    NAME_RULE_SUFFIX,
    NAME_RULE_CONTAINS,
  ] as const) {
    for (const record of records) {
      if (record.nameRule !== rule) {
        continue;
      }
      for (const name of concreteNames) {
        if (!resolved.has(name) && modelMetaMatchesName(record, name)) {
          resolved.set(name, record);
        }
      }
    }
  }
  return resolved;
}

/**
 * Model catalog metadata table (`models`), aligned with `new-api/model/model_meta.go`.
 */
export const models = pgTable(
  'models',
  {
    id: serial('id').primaryKey(),
    modelName: varchar('model_name', {length: 128}).notNull(),
    description: text('description').notNull().default(''),
    icon: varchar('icon', {length: 128}).notNull().default(''),
    tags: varchar('tags', {length: 255}).notNull().default(''),
    vendorId: integer('vendor_id').notNull().default(0),
    endpoints: text('endpoints').notNull().default(''),
    status: integer('status').notNull().default(1),
    syncOfficial: integer('sync_official').notNull().default(1),
    nameRule: integer('name_rule').notNull().default(NAME_RULE_EXACT),
    createdTime: bigint('created_time', {mode: 'number'}).notNull().default(0),
    updatedTime: bigint('updated_time', {mode: 'number'}).notNull().default(0),
    deletedAt: timestamp('deleted_at', {withTimezone: true}),
  },
  (table) => [
    uniqueIndex('uk_model_name_delete_at').on(table.modelName, table.deletedAt),
    index('idx_models_vendor_id').on(table.vendorId),
    index('idx_models_deleted_at').on(table.deletedAt),
  ],
);

/** Row shape selected from the `models` table. */
export type ModelMetaRow = typeof models.$inferSelect;

/** Row shape inserted into the `models` table. */
export type NewModelMetaRow = typeof models.$inferInsert;
