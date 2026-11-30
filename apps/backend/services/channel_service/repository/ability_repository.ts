import {and, desc, eq, inArray, sql} from 'drizzle-orm';

import type {
  DatabaseClient,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import {
  abilities,
  type AbilityRow,
  type NewAbilityRow,
} from '../domain/ability.js';
import {
  CHANNEL_STATUS_ENABLED,
  channels,
  parseChannelGroups,
  parseChannelModels,
  type ChannelRow,
} from '../domain/channel.js';

const ABILITY_INSERT_CHUNK_SIZE = 50;

/** Builds deduplicated `NewAbilityRow` entries for a channel's `(group x model)` cartesian product. */
export function buildAbilitiesForChannel(
  channel: Pick<
    ChannelRow,
    'id' | 'models' | 'group' | 'status' | 'priority' | 'weight' | 'tag'
  >,
): NewAbilityRow[] {
  const modelsList = parseChannelModels(channel.models);
  const groupsList = parseChannelGroups(channel.group);
  const seen = new Set<string>();
  const rows: NewAbilityRow[] = [];

  for (const modelName of modelsList) {
    for (const groupName of groupsList) {
      const compositeKey = `${groupName}\x00${modelName}`;
      if (seen.has(compositeKey)) {
        continue;
      }
      seen.add(compositeKey);
      rows.push({
        group: groupName,
        model: modelName,
        channelId: channel.id,
        enabled: channel.status === CHANNEL_STATUS_ENABLED,
        priority: channel.priority ?? 0,
        weight: Math.max(0, channel.weight ?? 0),
        tag: channel.tag ?? null,
      });
    }
  }
  return rows;
}

/** Inserts abilities for `channel` in chunks of 50 with `ON CONFLICT DO NOTHING`. */
export async function insertChannelAbilities(
  db: QueryExecutor,
  channel: Pick<
    ChannelRow,
    'id' | 'models' | 'group' | 'status' | 'priority' | 'weight' | 'tag'
  >,
): Promise<void> {
  const rows = buildAbilitiesForChannel(channel);
  if (rows.length === 0) {
    return;
  }
  for (let i = 0; i < rows.length; i += ABILITY_INSERT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + ABILITY_INSERT_CHUNK_SIZE);
    await db.insert(abilities).values(chunk).onConflictDoNothing();
  }
}

/** Inserts abilities for multiple channels in chunks of 50 with `ON CONFLICT DO NOTHING`. */
export async function insertChannelsAbilitiesBatch(
  db: QueryExecutor,
  channelList: readonly Pick<
    ChannelRow,
    'id' | 'models' | 'group' | 'status' | 'priority' | 'weight' | 'tag'
  >[],
): Promise<void> {
  const allRows: NewAbilityRow[] = [];
  for (const channel of channelList) {
    allRows.push(...buildAbilitiesForChannel(channel));
  }
  if (allRows.length === 0) {
    return;
  }
  for (let i = 0; i < allRows.length; i += ABILITY_INSERT_CHUNK_SIZE) {
    const chunk = allRows.slice(i, i + ABILITY_INSERT_CHUNK_SIZE);
    await db.insert(abilities).values(chunk).onConflictDoNothing();
  }
}

/** Deletes all ability rows belonging to `channelId`. */
export async function deleteChannelAbilities(
  db: QueryExecutor,
  channelId: number,
): Promise<void> {
  await db.delete(abilities).where(eq(abilities.channelId, channelId));
}

/** Deletes all ability rows belonging to `channelIds`. */
export async function deleteChannelAbilitiesBatch(
  db: QueryExecutor,
  channelIds: readonly number[],
): Promise<void> {
  if (channelIds.length === 0) {
    return;
  }
  await db
    .delete(abilities)
    .where(inArray(abilities.channelId, [...channelIds]));
}

/** Atomically replaces all `abilities` rows for a single `channel` inside its own transaction. */
export async function replaceChannelAbilities(
  db: DatabaseClient,
  channel: Pick<
    ChannelRow,
    'id' | 'models' | 'group' | 'status' | 'priority' | 'weight' | 'tag'
  >,
): Promise<void> {
  await db.transaction(async (tx) => {
    await deleteChannelAbilities(tx, channel.id);
    await insertChannelAbilities(tx, channel);
  });
}

/** Updates `abilities.enabled` for `channelId`. */
export async function updateAbilityStatus(
  db: QueryExecutor,
  channelId: number,
  enabled: boolean,
): Promise<void> {
  await db
    .update(abilities)
    .set({enabled})
    .where(eq(abilities.channelId, channelId));
}

/** Updates `abilities.enabled` for a batch of `channelIds`. */
export async function updateAbilityStatusBatch(
  db: QueryExecutor,
  channelIds: readonly number[],
  enabled: boolean,
): Promise<void> {
  if (channelIds.length === 0) {
    return;
  }
  await db
    .update(abilities)
    .set({enabled})
    .where(inArray(abilities.channelId, [...channelIds]));
}

/** Updates `abilities.enabled` for all rows carrying `tag`. */
export async function updateAbilityStatusByTag(
  db: QueryExecutor,
  tag: string,
  enabled: boolean,
): Promise<void> {
  await db.update(abilities).set({enabled}).where(eq(abilities.tag, tag));
}

/** Updates denormalized `tag`, `priority`, and/or `weight` on `abilities` matching `tag`. */
export async function updateAbilityByTag(
  db: QueryExecutor,
  tag: string,
  patch: {
    newTag?: string | null;
    priority?: number;
    weight?: number;
  },
): Promise<void> {
  const updateSet: Partial<Pick<AbilityRow, 'tag' | 'priority' | 'weight'>> =
    {};
  if (patch.newTag !== undefined) {
    updateSet.tag = patch.newTag;
  }
  if (patch.priority !== undefined) {
    updateSet.priority = patch.priority;
  }
  if (patch.weight !== undefined) {
    updateSet.weight = Math.max(0, patch.weight);
  }
  if (Object.keys(updateSet).length === 0) {
    return;
  }
  await db.update(abilities).set(updateSet).where(eq(abilities.tag, tag));
}

/** Selects all rows from `abilities`. */
export async function listAllAbilities(
  db: QueryExecutor,
): Promise<AbilityRow[]> {
  return db.select().from(abilities);
}

/** Selects enabled `abilities` for `(group, modelName)` ordered by `priority DESC, weight DESC`. */
export async function listEnabledAbilitiesByGroupAndModel(
  db: QueryExecutor,
  group: string,
  modelName: string,
): Promise<AbilityRow[]> {
  return db
    .select()
    .from(abilities)
    .where(
      and(
        eq(abilities.group, group),
        eq(abilities.model, modelName),
        eq(abilities.enabled, true),
      ),
    )
    .orderBy(desc(abilities.priority), desc(abilities.weight));
}

/** Enabled ability row joined with its parent channel type (`GetAllEnableAbilityWithChannels`). */
export interface EnabledAbilityWithChannel {
  readonly group: string;
  readonly model: string;
  readonly channelId: number;
  readonly channelName: string;
  readonly channelType: number;
}

/** Lists all enabled abilities joined with `channels.type` and `channels.name`. */
export async function listEnabledAbilitiesWithChannels(
  db: QueryExecutor,
): Promise<EnabledAbilityWithChannel[]> {
  const rows = await db
    .select({
      group: abilities.group,
      model: abilities.model,
      channelId: abilities.channelId,
      channelName: channels.name,
      channelType: channels.type,
    })
    .from(abilities)
    .innerJoin(channels, eq(abilities.channelId, channels.id))
    .where(eq(abilities.enabled, true));
  return rows;
}

/** Lists distinct enabled model names across all groups or within specific `groups`. */
export async function listDistinctEnabledModels(
  db: QueryExecutor,
  groups?: readonly string[],
): Promise<string[]> {
  if (groups && groups.length === 0) {
    return [];
  }
  const whereClause =
    groups && groups.length > 0
      ? and(eq(abilities.enabled, true), inArray(abilities.group, [...groups]))
      : eq(abilities.enabled, true);
  const rows = await db
    .selectDistinct({model: abilities.model})
    .from(abilities)
    .where(whereClause);
  return rows
    .map((r) => r.model)
    .filter((m) => m !== '')
    .sort();
}

/** Empties the entire `abilities` table before rebuilding in `FixAbility`. */
export async function truncateAbilitiesTable(db: QueryExecutor): Promise<void> {
  await db.execute(sql`TRUNCATE TABLE "abilities"`);
}
