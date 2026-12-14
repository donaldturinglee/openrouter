import * as crypto from 'node:crypto';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {routingMatchModelName} from '../../system_service/service/default_ratios.js';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED,
  ChannelType,
  channelSettingBindsTaskPlugin,
  normalizeChannelInfo,
  parseChannelGroups,
  parseChannelKeys,
  parseChannelModelMapping,
  parseChannelModels,
  parseChannelOtherInfo,
  parseChannelOtherSettings,
  parseChannelSettings,
  type AdvancedCustomConfigJson,
  type ChannelOtherSettingsJson,
  type ChannelRow,
  type ChannelSettingsJson,
} from '../domain/channel.js';
import {
  deleteChannelAbilitiesBatch,
  insertChannelAbilities,
  listAllAbilities,
  listEnabledAbilitiesByGroupAndModel,
  truncateAbilitiesTable,
  updateAbilityStatus,
} from '../repository/ability_repository.js';
import {
  findAllChannels,
  findChannelById,
  findChannelsByIds,
  updateChannelById,
} from '../repository/channel_repository.js';

/** Fixed 4-stage filter evaluation order (`filterEvalOrder` in `new-api/model/channel_constraint.go`). */
export type ChannelFilterKind =
  | 'request_path'
  | 'task_plugin_endpoint'
  | 'task_plugin_identity'
  | 'responses_websocket';

export const CHANNEL_FILTER_EVAL_ORDER: readonly ChannelFilterKind[] = [
  'request_path',
  'task_plugin_endpoint',
  'task_plugin_identity',
  'responses_websocket',
] as const;

/** Constraint filter evaluated during channel candidate selection. */
export interface ChannelFilter {
  readonly kind: ChannelFilterKind;
  readonly requestPath?: string;
  readonly taskPluginKey?: string;
  readonly taskPluginKeys?: readonly string[];
  readonly taskPluginChannelTypes?: readonly number[];
  readonly taskPluginRelayOnly?: boolean;
}

/** Pre-parsed channel snapshot stored inside `ChannelCacheManager.channelsIDM`. */
export interface CachedChannelEntry {
  row: ChannelRow;
  keys: string[];
  models: string[];
  groups: string[];
  parsedSetting: ChannelSettingsJson;
  parsedOtherSettings: ChannelOtherSettingsJson;
  modelMapping: Record<string, string>;
}

/** Builds a `CachedChannelEntry` from a raw `ChannelRow`. */
export function buildCachedChannelEntry(row: ChannelRow): CachedChannelEntry {
  const channelInfo = normalizeChannelInfo(row.channelInfo);
  const keys = parseChannelKeys(row.key);
  if (channelInfo.is_multi_key && channelInfo.multi_key_size !== keys.length) {
    channelInfo.multi_key_size = keys.length;
  }
  return {
    row: {
      ...row,
      channelInfo,
    },
    keys,
    models: parseChannelModels(row.models),
    groups: parseChannelGroups(row.group),
    parsedSetting: parseChannelSettings(row.setting),
    parsedOtherSettings: parseChannelOtherSettings(row.settings),
    modelMapping: parseChannelModelMapping(row.modelMapping),
  };
}

function matchAdvPathPattern(routePath: string, reqPath: string): boolean {
  if (routePath === reqPath) {
    return true;
  }
  const matchSingle = (pattern: string, actual: string): boolean => {
    if (!pattern.includes('{model}')) {
      return pattern === actual;
    }
    const escaped = pattern
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace('\\{model\\}', '([^/:]+)');
    return new RegExp(`^${escaped}$`).test(actual);
  };
  if (routePath.endsWith(':generateContent')) {
    const streamVariant = `${routePath.slice(0, -':generateContent'.length)}:streamGenerateContent`;
    if (
      matchSingle(routePath, reqPath) ||
      matchSingle(streamVariant, reqPath)
    ) {
      return true;
    }
  }
  return matchSingle(routePath, reqPath);
}

function advancedCustomSupportsPath(
  config: AdvancedCustomConfigJson | undefined,
  requestPath: string,
): {supported: boolean; nativeResponses: boolean} {
  if (!config) {
    return {supported: false, nativeResponses: false};
  }
  const cleanPath = requestPath.split('?')[0] || requestPath;
  const isNativeConv = (conv: unknown): boolean => {
    const s = typeof conv === 'string' ? conv.trim() : '';
    return s === '' || s === 'none';
  };

  const listCandidates = Array.isArray(config.advanced_routes)
    ? config.advanced_routes
    : Array.isArray(config.routes)
      ? config.routes
      : null;

  if (listCandidates) {
    for (const route of listCandidates) {
      if (!route || route.enabled === false) {
        continue;
      }
      const inPath = String(route.incoming_path ?? route.path ?? '').trim();
      if (inPath && matchAdvPathPattern(inPath, cleanPath)) {
        return {
          supported: true,
          nativeResponses:
            cleanPath === '/v1/responses' && isNativeConv(route.converter),
        };
      }
    }
    return {supported: false, nativeResponses: false};
  }

  if (config.routes && typeof config.routes === 'object') {
    for (const [routeKey, route] of Object.entries(config.routes)) {
      if (!route || route.enabled === false) {
        continue;
      }
      const inPath = String(
        route.incoming_path ?? route.path ?? routeKey,
      ).trim();
      if (inPath && matchAdvPathPattern(inPath, cleanPath)) {
        return {
          supported: true,
          nativeResponses:
            cleanPath === '/v1/responses' && isNativeConv(route.converter),
        };
      }
    }
  }
  return {supported: false, nativeResponses: false};
}

/** Evaluates a single `ChannelFilter` against a `CachedChannelEntry`. */
export function channelMatchesSingleFilter(
  entry: CachedChannelEntry,
  _modelName: string,
  filter: ChannelFilter,
  advancedConfigOverride?: AdvancedCustomConfigJson,
): boolean {
  const ch = entry.row;
  switch (filter.kind) {
    case 'request_path': {
      if (!filter.requestPath) {
        return true;
      }
      if (ch.type !== ChannelType.AdvancedCustom) {
        return true;
      }
      const advConfig =
        advancedConfigOverride ?? entry.parsedOtherSettings.advanced_custom;
      return advancedCustomSupportsPath(advConfig, filter.requestPath)
        .supported;
    }
    case 'task_plugin_identity': {
      if (!filter.taskPluginKey) {
        return ch.type !== ChannelType.TaskPlugin;
      }
      if (
        ch.type === ChannelType.TaskPlugin ||
        ch.type === ChannelType.NewAPI
      ) {
        if (
          channelSettingBindsTaskPlugin(
            entry.parsedSetting,
            filter.taskPluginKey,
          )
        ) {
          return true;
        }
        return (filter.taskPluginKeys ?? []).some((key) =>
          channelSettingBindsTaskPlugin(entry.parsedSetting, key),
        );
      }
      return (filter.taskPluginChannelTypes ?? []).includes(ch.type);
    }
    case 'task_plugin_endpoint': {
      let pluginChannel = (filter.taskPluginChannelTypes ?? []).includes(
        ch.type,
      );
      if (
        ch.type === ChannelType.TaskPlugin ||
        ch.type === ChannelType.NewAPI
      ) {
        pluginChannel = (filter.taskPluginKeys ?? []).some((key) =>
          channelSettingBindsTaskPlugin(entry.parsedSetting, key),
        );
      }
      const relayChannel = ch.type !== ChannelType.TaskPlugin;
      if (filter.taskPluginRelayOnly) {
        return relayChannel && !pluginChannel;
      }
      return relayChannel || pluginChannel;
    }
    case 'responses_websocket': {
      if (!entry.parsedSetting.responses_websocket_enabled) {
        return false;
      }
      switch (ch.type) {
        case ChannelType.OpenAI:
        case ChannelType.Azure:
        case ChannelType.Codex:
        case ChannelType.Sub2API:
        case ChannelType.NewAPI:
          return true;
        case ChannelType.AdvancedCustom: {
          const advConfig =
            advancedConfigOverride ?? entry.parsedOtherSettings.advanced_custom;
          return advancedCustomSupportsPath(advConfig, '/v1/responses')
            .nativeResponses;
        }
        default:
          return false;
      }
    }
    default:
      return true;
  }
}

/**
 * Evaluates all `filters` in strict 4-stage order (`request_path` -> `task_plugin_endpoint` ->
 * `task_plugin_identity` -> `responses_websocket`).
 */
export function channelSatisfiesFilters(
  entry: CachedChannelEntry | undefined,
  modelName: string,
  filters: readonly ChannelFilter[],
  advancedConfigOverride?: AdvancedCustomConfigJson,
): {satisfied: boolean; failedKind?: ChannelFilterKind} {
  if (!entry) {
    return {satisfied: false};
  }
  for (const kind of CHANNEL_FILTER_EVAL_ORDER) {
    for (const filter of filters) {
      if (filter.kind !== kind) {
        continue;
      }
      if (
        !channelMatchesSingleFilter(
          entry,
          modelName,
          filter,
          advancedConfigOverride,
        )
      ) {
        return {satisfied: false, failedKind: kind};
      }
    }
  }
  return {satisfied: true};
}

/** Simple async mutex ensuring serialized execution (`channelCacheReloadLock` & per-channel polling locks). */
class AsyncMutex {
  private queue: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Options for constructing `ChannelCacheManager`. */
export interface ChannelCacheManagerOptions {
  db: DatabaseClient;
  valkey?: ValkeyClientLike;
  memoryCacheEnabled?: boolean;
  syncFrequencySeconds?: number;
  randomIntFn?: (maxExclusive: number) => number;
  nowSeconds?: () => number;
  onInvalidatePricingCache?: () => void;
  onRebuildTaskAliasView?: () => void;
  onBumpSyncTopicChannels?: () => void;
  onChannelClosed?: (channelId: number, reason: string) => void;
  onLog?: (message: string) => void;
}

/**
 * In-process channel routing index (`group2model2channels`, `channelsIDM`, `channel2advancedCustomConfig`)
 * with serialized reloads (`channelCacheReloadLock`), multi-key polling cursor preservation across reloads,
 * startup panic self-healing (`FixAbility` one-time retry), and strict lock ordering (`channelSyncLock` released
 * BEFORE `onInvalidatePricingCache` and `onRebuildTaskAliasView` run).
 */
export class ChannelCacheManager {
  private readonly db: DatabaseClient;
  readonly memoryCacheEnabled: boolean;
  private readonly syncFrequencySeconds: number;
  private readonly randomIntFn: (maxExclusive: number) => number;
  private readonly nowSeconds: () => number;
  private readonly onInvalidatePricingCache?: () => void;
  private readonly onRebuildTaskAliasView?: () => void;
  private readonly onBumpSyncTopicChannels?: () => void;
  private onChannelClosed?: (channelId: number, reason: string) => void;
  private readonly onLog?: (message: string) => void;

  private group2model2channels = new Map<string, Map<string, number[]>>();
  private channelsIDM = new Map<number, CachedChannelEntry>();
  private channel2advancedCustomConfig = new Map<
    number,
    AdvancedCustomConfigJson
  >();

  private readonly channelCacheReloadLock = new AsyncMutex();
  private readonly pollingLocks = new Map<number, AsyncMutex>();
  private fixRunning = false;
  private syncTimer?: ReturnType<typeof setInterval>;
  private channelsWatermark = 0;

  constructor(options: ChannelCacheManagerOptions) {
    this.db = options.db;
    // Enabling Valkey automatically turns on `MemoryCacheEnabled`.
    this.memoryCacheEnabled = Boolean(
      options.memoryCacheEnabled || options.valkey,
    );
    this.syncFrequencySeconds = options.syncFrequencySeconds ?? 60;
    this.randomIntFn =
      options.randomIntFn ?? ((maxExclusive) => crypto.randomInt(maxExclusive));
    this.nowSeconds =
      options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.onInvalidatePricingCache = options.onInvalidatePricingCache;
    this.onRebuildTaskAliasView = options.onRebuildTaskAliasView;
    this.onBumpSyncTopicChannels = options.onBumpSyncTopicChannels;
    this.onChannelClosed = options.onChannelClosed;
    this.onLog = options.onLog;
  }

  /** Registers or replaces the cluster-wide `wsmanager` eviction callback. */
  setOnChannelClosed(
    cb: ((channelId: number, reason: string) => void) | undefined,
  ): void {
    this.onChannelClosed = cb;
  }

  /** Notifies active WebSocket relays that `channelId` was disabled, auto-banned, or deleted. */
  notifyChannelClosed(channelId: number, reason: string): void {
    this.onChannelClosed?.(channelId, reason);
  }

  /** Current local watermark bumped whenever channels/abilities change (`SyncTopicChannels`). */
  getChannelsWatermark(): number {
    return this.channelsWatermark;
  }

  /** Bumps `SyncTopicChannels` watermark. */
  bumpSyncTopicChannels(): void {
    this.channelsWatermark += 1;
    this.onBumpSyncTopicChannels?.();
  }

  /** Acquires the per-channel mutex protecting `channel_info` (polling cursor + multi-key status). */
  async withChannelPollingLock<T>(
    channelId: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    let lock = this.pollingLocks.get(channelId);
    if (!lock) {
      lock = new AsyncMutex();
      this.pollingLocks.set(channelId, lock);
    }
    return lock.runExclusive(fn);
  }

  /**
   * Startup initialization wrapped in panic/consistency self-healing:
   * if the initial load fails, runs `fixAbility()` once and retries `initChannelCache()`.
   */
  async initChannelCacheWithSelfHealing(): Promise<void> {
    try {
      await this.initChannelCache();
    } catch (firstError) {
      this.onLog?.(
        `[WARN] channel cache startup failed (${firstError instanceof Error ? firstError.message : String(firstError)}); running FixAbility self-healing once`,
      );
      await this.fixAbility();
      await this.initChannelCache();
    }
  }

  /**
   * Reloads `group2model2channels`, `channelsIDM`, and `channel2advancedCustomConfig` under `channelCacheReloadLock`.
   * Preserves `multi_key_polling_index` for polling multi-key channels and invokes pricing/alias hooks AFTER swap.
   */
  async initChannelCache(): Promise<void> {
    await this.channelCacheReloadLock.runExclusive(async () => {
      if (!this.memoryCacheEnabled) {
        this.onInvalidatePricingCache?.();
        this.onRebuildTaskAliasView?.();
        return;
      }

      const [allChannels, allAbilities] = await Promise.all([
        findAllChannels(this.db),
        listAllAbilities(this.db),
      ]);

      const nextChannelsIDM = new Map<number, CachedChannelEntry>();
      const nextAdvancedConfigs = new Map<number, AdvancedCustomConfigJson>();

      for (const row of allChannels) {
        const entry = buildCachedChannelEntry(row);
        nextChannelsIDM.set(row.id, entry);
        if (
          row.type === ChannelType.AdvancedCustom &&
          entry.parsedOtherSettings.advanced_custom
        ) {
          nextAdvancedConfigs.set(
            row.id,
            entry.parsedOtherSettings.advanced_custom,
          );
        }
      }

      const nextGroup2Model = new Map<string, Map<string, number[]>>();
      for (const ability of allAbilities) {
        if (!nextGroup2Model.has(ability.group)) {
          nextGroup2Model.set(ability.group, new Map<string, number[]>());
        }
      }

      for (const entry of nextChannelsIDM.values()) {
        if (entry.row.status !== CHANNEL_STATUS_ENABLED) {
          continue;
        }
        for (const group of entry.groups) {
          let modelMap = nextGroup2Model.get(group);
          if (!modelMap) {
            modelMap = new Map<string, number[]>();
            nextGroup2Model.set(group, modelMap);
          }
          for (const modelName of entry.models) {
            let list = modelMap.get(modelName);
            if (!list) {
              list = [];
              modelMap.set(modelName, list);
            }
            list.push(entry.row.id);
          }
        }
      }

      // Pre-sort every `(group, model)` candidate list by `priority DESC`.
      for (const modelMap of nextGroup2Model.values()) {
        for (const [modelName, ids] of modelMap.entries()) {
          ids.sort((idA, idB) => {
            const pA = nextChannelsIDM.get(idA)?.row.priority ?? 0;
            const pB = nextChannelsIDM.get(idB)?.row.priority ?? 0;
            return pB - pA;
          });
          modelMap.set(modelName, ids);
        }
      }

      // Atomic state swap (`channelSyncLock` section): preserve polling cursors from previous `channelsIDM`.
      const previousChannelsIDM = this.channelsIDM;
      for (const [id, nextEntry] of nextChannelsIDM.entries()) {
        if (
          nextEntry.row.channelInfo.is_multi_key &&
          nextEntry.row.channelInfo.multi_key_mode === 'polling'
        ) {
          const oldEntry = previousChannelsIDM.get(id);
          if (
            oldEntry &&
            oldEntry.row.channelInfo.is_multi_key &&
            oldEntry.row.channelInfo.multi_key_mode === 'polling'
          ) {
            nextEntry.row.channelInfo.multi_key_polling_index =
              oldEntry.row.channelInfo.multi_key_polling_index;
          }
        }
      }

      this.group2model2channels = nextGroup2Model;
      this.channelsIDM = nextChannelsIDM;
      this.channel2advancedCustomConfig = nextAdvancedConfigs;
    });

    // Strictly AFTER `channelSyncLock` / reload swap completes:
    this.onInvalidatePricingCache?.();
    this.onRebuildTaskAliasView?.();
    this.onLog?.('[SYS] channels synced from database');
  }

  /** Starts periodic background syncing when `memoryCacheEnabled && syncFrequencySeconds > 0`. */
  startPeriodicSync(): void {
    if (
      !this.memoryCacheEnabled ||
      this.syncFrequencySeconds <= 0 ||
      this.syncTimer
    ) {
      return;
    }
    this.syncTimer = setInterval(() => {
      void this.initChannelCache().catch((err) => {
        this.onLog?.(
          `[ERROR] periodic channel sync failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.syncFrequencySeconds * 1000);
    this.syncTimer.unref?.();
  }

  /** Stops periodic background syncing. */
  dispose(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
  }

  /**
   * One-click `FixAbility` (`POST /api/channel/fix`):
   * takes a non-blocking lock, truncates `abilities`, rebuilds 50 channels per batch, reloads cache, and bumps watermark.
   */
  async fixAbility(): Promise<{success: number; fails: number}> {
    if (this.fixRunning) {
      throw new ResponseError({
        message: createMessage(
          'A repair task is already running. Please try again later',
        ),
      });
    }
    this.fixRunning = true;
    try {
      await truncateAbilitiesTable(this.db);
      const allChannels = await findAllChannels(this.db);
      if (allChannels.length === 0) {
        await this.initChannelCache();
        this.bumpSyncTopicChannels();
        return {success: 0, fails: 0};
      }

      let successCount = 0;
      let failCount = 0;
      for (let i = 0; i < allChannels.length; i += 50) {
        const chunk = allChannels.slice(i, i + 50);
        try {
          await deleteChannelAbilitiesBatch(
            this.db,
            chunk.map((c) => c.id),
          );
        } catch {
          failCount += chunk.length;
          continue;
        }
        for (const channel of chunk) {
          try {
            await insertChannelAbilities(this.db, channel);
            successCount += 1;
          } catch {
            failCount += 1;
          }
        }
      }

      await this.initChannelCache();
      this.bumpSyncTopicChannels();
      return {success: successCount, fails: failCount};
    } finally {
      this.fixRunning = false;
    }
  }

  /** Looks up a channel by `id` from `channelsIDM` (or DB when `memoryCacheEnabled` is false). */
  async cacheGetChannel(id: number): Promise<CachedChannelEntry | undefined> {
    if (!this.memoryCacheEnabled) {
      const row = await findChannelById(this.db, id, true);
      return row ? buildCachedChannelEntry(row) : undefined;
    }
    return this.channelsIDM.get(id);
  }

  /** Checks whether `channelId` is enabled for `(group, modelName)` (including normalized model fallback). */
  isChannelEnabledForGroupModel(
    group: string,
    modelName: string,
    channelId: number,
  ): boolean {
    if (!this.memoryCacheEnabled) {
      return false;
    }
    const modelMap = this.group2model2channels.get(group);
    if (!modelMap) {
      return false;
    }
    if (modelMap.get(modelName)?.includes(channelId)) {
      return true;
    }
    const normalized = routingMatchModelName(modelName);
    if (normalized !== modelName) {
      return Boolean(modelMap.get(normalized)?.includes(channelId));
    }
    return false;
  }

  /** Updates in-memory channel status and evicts disabled channels from `group2model2channels`. */
  cacheUpdateChannelStatus(id: number, status: number): void {
    if (!this.memoryCacheEnabled) {
      return;
    }
    const entry = this.channelsIDM.get(id);
    if (entry) {
      entry.row.status = status;
    }
    if (status !== CHANNEL_STATUS_ENABLED) {
      for (const modelMap of this.group2model2channels.values()) {
        for (const [modelName, channelIds] of modelMap.entries()) {
          const idx = channelIds.indexOf(id);
          if (idx >= 0) {
            const nextIds = [...channelIds];
            nextIds.splice(idx, 1);
            modelMap.set(modelName, nextIds);
          }
        }
      }
    }
  }

  private filterCandidateIds(
    ids: readonly number[] | undefined,
    modelName: string,
    filters: readonly ChannelFilter[],
  ): {kept: number[]; emptiedBy?: ChannelFilterKind} {
    if (!ids || ids.length === 0) {
      return {kept: []};
    }
    let kept = [...ids];
    for (const kind of CHANNEL_FILTER_EVAL_ORDER) {
      const kindFilters = filters.filter((f) => f.kind === kind);
      if (kindFilters.length === 0) {
        continue;
      }
      const next: number[] = [];
      for (const id of kept) {
        const entry = this.channelsIDM.get(id);
        if (!entry) {
          if (kind === 'request_path') {
            next.push(id);
          }
          continue;
        }
        const adv = this.channel2advancedCustomConfig.get(id);
        const allPass = kindFilters.every((f) =>
          channelMatchesSingleFilter(entry, modelName, f, adv),
        );
        if (allPass) {
          next.push(id);
        }
      }
      if (kept.length > 0 && next.length === 0) {
        return {kept: [], emptiedBy: kind};
      }
      kept = next;
    }
    return {kept};
  }

  /**
   * Selects a channel for `(group, modelName, retry)` applying 4-stage constraint filters,
   * exact -> normalized model fallback, priority tier `min(max(retry, 0), tiers.length - 1)`,
   * and `new-api`'s exact memory-cache vs DB-fallback weight formula.
   */
  async getRandomSatisfiedChannel(
    group: string,
    modelName: string,
    retry: number,
    filters: readonly ChannelFilter[] = [],
  ): Promise<CachedChannelEntry | undefined> {
    if (!this.memoryCacheEnabled) {
      return this.getRandomSatisfiedChannelFromDb(
        group,
        modelName,
        retry,
        filters,
      );
    }

    const modelMap = this.group2model2channels.get(group);
    let {kept: candidates} = this.filterCandidateIds(
      modelMap?.get(modelName),
      modelName,
      filters,
    );

    if (candidates.length === 0) {
      const normalized = routingMatchModelName(modelName);
      if (normalized && normalized !== modelName) {
        candidates = this.filterCandidateIds(
          modelMap?.get(normalized),
          modelName,
          filters,
        ).kept;
      }
    }

    if (candidates.length === 0) {
      return undefined;
    }

    if (candidates.length === 1) {
      const only = this.channelsIDM.get(candidates[0]);
      if (!only) {
        throw new Error(
          `database consistency error: channel #${candidates[0]} does not exist, please contact the administrator`,
        );
      }
      return only;
    }

    const uniquePrioritiesSet = new Set<number>();
    for (const channelId of candidates) {
      const entry = this.channelsIDM.get(channelId);
      if (!entry) {
        throw new Error(
          `database consistency error: channel #${channelId} does not exist, please contact the administrator`,
        );
      }
      uniquePrioritiesSet.add(entry.row.priority ?? 0);
    }

    const sortedPriorities = Array.from(uniquePrioritiesSet).sort(
      (a, b) => b - a,
    );
    const tierIndex = Math.min(Math.max(retry, 0), sortedPriorities.length - 1);
    const targetPriority = sortedPriorities[tierIndex];

    let sumWeight = 0;
    const targetChannels: CachedChannelEntry[] = [];
    for (const channelId of candidates) {
      const entry = this.channelsIDM.get(channelId)!;
      if ((entry.row.priority ?? 0) === targetPriority) {
        sumWeight += Math.max(0, entry.row.weight ?? 0);
        targetChannels.push(entry);
      }
    }

    if (targetChannels.length === 0) {
      return undefined;
    }

    // Exact `new-api` memory-cache smoothing formula:
    // - All-zero tier (`sumWeight === 0`): every channel gets effective weight `100`.
    // - Mixed non-zero tier with integer average `< 10` (`Math.floor(sumWeight / len) < 10`):
    //   `smoothingFactor = 100`, `smoothingAdjustment = 0` -> zero-weight channels stay `0`!
    // - Otherwise: raw weights (`smoothingFactor = 1`, `smoothingAdjustment = 0`).
    let smoothingFactor = 1;
    let smoothingAdjustment = 0;
    if (sumWeight === 0) {
      sumWeight = targetChannels.length * 100;
      smoothingAdjustment = 100;
    } else if (Math.floor(sumWeight / targetChannels.length) < 10) {
      smoothingFactor = 100;
    }

    const totalWeight = sumWeight * smoothingFactor;
    let randomWeight = this.randomIntFn(totalWeight);
    for (const entry of targetChannels) {
      const w = Math.max(0, entry.row.weight ?? 0);
      randomWeight -= w * smoothingFactor + smoothingAdjustment;
      if (randomWeight < 0) {
        return entry;
      }
    }
    return targetChannels[targetChannels.length - 1];
  }

  private async getRandomSatisfiedChannelFromDb(
    group: string,
    modelName: string,
    retry: number,
    filters: readonly ChannelFilter[],
  ): Promise<CachedChannelEntry | undefined> {
    let rawAbilities = await listEnabledAbilitiesByGroupAndModel(
      this.db,
      group,
      modelName,
    );
    let filtered = await this.filterDbAbilities(
      rawAbilities,
      modelName,
      filters,
    );

    const normalized = routingMatchModelName(modelName);
    if (filtered.length === 0 && normalized && normalized !== modelName) {
      rawAbilities = await listEnabledAbilitiesByGroupAndModel(
        this.db,
        group,
        normalized,
      );
      filtered = await this.filterDbAbilities(rawAbilities, modelName, filters);
    }

    if (filtered.length === 0) {
      return undefined;
    }

    const uniquePriorities = Array.from(
      new Set(filtered.map((item) => item.ability.priority ?? 0)),
    ).sort((a, b) => b - a);

    const tierIndex = Math.min(Math.max(retry, 0), uniquePriorities.length - 1);
    const targetPriority = uniquePriorities[tierIndex];
    const tierItems = filtered.filter(
      (item) => (item.ability.priority ?? 0) === targetPriority,
    );

    // Exact `new-api` DB-fallback weight formula: `weight + 10` (`ability.go:154-166`).
    let weightSum = 0;
    for (const item of tierItems) {
      weightSum += Math.max(0, item.ability.weight) + 10;
    }
    let pick = this.randomIntFn(weightSum);
    for (const item of tierItems) {
      pick -= Math.max(0, item.ability.weight) + 10;
      if (pick < 0) {
        return item.entry;
      }
    }
    return tierItems[tierItems.length - 1]?.entry;
  }

  private async filterDbAbilities(
    abilityRows: Awaited<
      ReturnType<typeof listEnabledAbilitiesByGroupAndModel>
    >,
    modelName: string,
    filters: readonly ChannelFilter[],
  ): Promise<
    Array<{ability: (typeof abilityRows)[number]; entry: CachedChannelEntry}>
  > {
    if (abilityRows.length === 0) {
      return [];
    }
    const uniqueIds = Array.from(new Set(abilityRows.map((a) => a.channelId)));
    const channelRows = await findChannelsByIds(this.db, uniqueIds, true);
    const byId = new Map<number, CachedChannelEntry>();
    for (const row of channelRows) {
      byId.set(row.id, buildCachedChannelEntry(row));
    }
    const out: Array<{
      ability: (typeof abilityRows)[number];
      entry: CachedChannelEntry;
    }> = [];
    for (const ability of abilityRows) {
      const entry = byId.get(ability.channelId);
      if (
        entry &&
        entry.row.status === CHANNEL_STATUS_ENABLED &&
        channelSatisfiesFilters(entry, modelName, filters).satisfied
      ) {
        out.push({ability, entry});
      }
    }
    return out;
  }

  /**
   * Selects the next enabled API key for `entry` (`single`, `random`, or `polling`).
   * Thread-safe via `withChannelPollingLock`; persists `channel_info` to DB when `memoryCacheEnabled` is false.
   */
  async selectNextEnabledKey(entry: CachedChannelEntry): Promise<{
    key: string;
    index: number;
    isMultiKey: boolean;
  }> {
    const info = entry.row.channelInfo;
    if (!info.is_multi_key) {
      return {
        key: entry.row.key,
        index: 0,
        isMultiKey: false,
      };
    }

    return this.withChannelPollingLock(entry.row.id, async () => {
      const liveEntry = (await this.cacheGetChannel(entry.row.id)) ?? entry;
      const keys = liveEntry.keys;
      const statusList = liveEntry.row.channelInfo.multi_key_status_list;
      const getStatus = (idx: number): number => {
        if (!statusList) {
          return CHANNEL_STATUS_ENABLED;
        }
        return statusList[idx] ?? CHANNEL_STATUS_ENABLED;
      };

      const enabledIndices: number[] = [];
      for (let i = 0; i < keys.length; i++) {
        if (getStatus(i) === CHANNEL_STATUS_ENABLED) {
          enabledIndices.push(i);
        }
      }
      if (enabledIndices.length === 0) {
        throw new Error('channel_no_available_key');
      }

      if (liveEntry.row.channelInfo.multi_key_mode === 'random') {
        const chosen = enabledIndices[this.randomIntFn(enabledIndices.length)];
        return {key: keys[chosen], index: chosen, isMultiKey: true};
      }

      if (liveEntry.row.channelInfo.multi_key_mode === 'polling') {
        let start = liveEntry.row.channelInfo.multi_key_polling_index;
        if (start < 0 || start >= keys.length) {
          start = 0;
        }
        for (let offset = 0; offset < keys.length; offset++) {
          const idx = (start + offset) % keys.length;
          if (getStatus(idx) === CHANNEL_STATUS_ENABLED) {
            liveEntry.row.channelInfo.multi_key_polling_index =
              (idx + 1) % keys.length;
            if (!this.memoryCacheEnabled) {
              await updateChannelById(this.db, liveEntry.row.id, {
                channelInfo: liveEntry.row.channelInfo,
              });
            }
            return {key: keys[idx], index: idx, isMultiKey: true};
          }
        }
      }

      const fallback = enabledIndices[0];
      return {key: keys[fallback], index: fallback, isMultiKey: true};
    });
  }

  /**
   * Updates status for a channel or a single key inside a multi-key channel (`UpdateChannelStatus`):
   * - Failing key disables ONLY that key; the whole channel transitions to `CHANNEL_STATUS_AUTO_DISABLED`
   *   with `status_reason = 'all keys are disabled'` only when zero enabled keys remain!
   * - Never overwrites an administrator's manual disable (`status === 2`) with an automatic disable (`status === 3`).
   */
  async updateChannelOrKeyStatus(params: {
    channelId: number;
    usingKey?: string;
    status: number;
    reason: string;
  }): Promise<boolean> {
    const usingKey = params.usingKey ?? '';
    return this.withChannelPollingLock(params.channelId, async () => {
      const dbRow = await findChannelById(this.db, params.channelId, true);
      if (!dbRow) {
        return false;
      }
      if (
        params.status === CHANNEL_STATUS_AUTO_DISABLED &&
        dbRow.status === CHANNEL_STATUS_MANUALLY_DISABLED
      ) {
        return false;
      }

      const entry = buildCachedChannelEntry(dbRow);
      const cachedEntry = this.memoryCacheEnabled
        ? this.channelsIDM.get(params.channelId)
        : undefined;
      if (
        cachedEntry &&
        entry.row.channelInfo.is_multi_key &&
        cachedEntry.row.channelInfo.is_multi_key
      ) {
        entry.row.channelInfo.multi_key_polling_index =
          cachedEntry.row.channelInfo.multi_key_polling_index;
      }

      let nextChannelStatus = entry.row.status;
      const otherInfo = parseChannelOtherInfo(entry.row.otherInfo);
      const nowSec = this.nowSeconds();

      if (entry.row.channelInfo.is_multi_key && usingKey !== '') {
        const keyIndex = entry.keys.indexOf(usingKey);
        if (keyIndex < 0) {
          return false;
        }
        const statusMap: Record<number, number> = {
          ...(entry.row.channelInfo.multi_key_status_list ?? {}),
        };
        const reasonMap: Record<number, string> = {
          ...(entry.row.channelInfo.multi_key_disabled_reason ?? {}),
        };
        const timeMap: Record<number, number> = {
          ...(entry.row.channelInfo.multi_key_disabled_time ?? {}),
        };

        if (params.status === CHANNEL_STATUS_ENABLED) {
          delete statusMap[keyIndex];
          delete reasonMap[keyIndex];
          delete timeMap[keyIndex];
        } else {
          statusMap[keyIndex] = params.status;
          reasonMap[keyIndex] = params.reason;
          timeMap[keyIndex] = nowSec;
        }

        entry.row.channelInfo.multi_key_status_list = statusMap;
        entry.row.channelInfo.multi_key_disabled_reason = reasonMap;
        entry.row.channelInfo.multi_key_disabled_time = timeMap;

        const anyRemainingEnabled = entry.keys.some(
          (_, idx) =>
            (statusMap[idx] ?? CHANNEL_STATUS_ENABLED) ===
            CHANNEL_STATUS_ENABLED,
        );
        if (!anyRemainingEnabled) {
          nextChannelStatus = CHANNEL_STATUS_AUTO_DISABLED;
          otherInfo.status_reason = CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED;
          otherInfo.status_time = nowSec;
        } else if (params.status === CHANNEL_STATUS_ENABLED) {
          nextChannelStatus = CHANNEL_STATUS_ENABLED;
          if (
            otherInfo.status_reason === CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED
          ) {
            otherInfo.status_reason = '';
            otherInfo.status_time = nowSec;
          }
        }
      } else {
        if (entry.row.status === params.status) {
          return false;
        }
        nextChannelStatus = params.status;
        otherInfo.status_reason = params.reason;
        otherInfo.status_time = nowSec;
      }

      const statusChanged = nextChannelStatus !== dbRow.status;
      const serializedOtherInfo = JSON.stringify(otherInfo);
      await updateChannelById(this.db, params.channelId, {
        status: nextChannelStatus,
        channelInfo: entry.row.channelInfo,
        otherInfo: serializedOtherInfo,
      });

      if (this.memoryCacheEnabled && cachedEntry) {
        cachedEntry.row.status = nextChannelStatus;
        cachedEntry.row.channelInfo = entry.row.channelInfo;
        cachedEntry.row.otherInfo = serializedOtherInfo;
        if (statusChanged) {
          this.cacheUpdateChannelStatus(params.channelId, nextChannelStatus);
        }
      }

      if (statusChanged) {
        await updateAbilityStatus(
          this.db,
          params.channelId,
          nextChannelStatus === CHANNEL_STATUS_ENABLED,
        );
        if (nextChannelStatus !== CHANNEL_STATUS_ENABLED) {
          this.notifyChannelClosed(
            params.channelId,
            params.reason || 'channel auto-disabled',
          );
        }
      }
      if (
        statusChanged &&
        usingKey === '' &&
        params.status !== CHANNEL_STATUS_AUTO_DISABLED
      ) {
        this.bumpSyncTopicChannels();
      }
      return true;
    });
  }
}
