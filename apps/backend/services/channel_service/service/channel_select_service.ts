import {
  baseModelName,
  formatMatchingModelName,
  routingMatchModelName,
} from '../../system_service/service/default_ratios.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {CHANNEL_STATUS_ENABLED} from '../domain/channel.js';
import {
  channelSatisfiesFilters,
  type CachedChannelEntry,
  type ChannelCacheManager,
  type ChannelFilter,
  type ChannelFilterKind,
} from './channel_cache_service.js';

/** Ranked pin sources (`new-api/dto/channel_constraints.go`). */
export type ChannelPinSource = 'token' | 'origin_task';

/** Numeric pin priority ranks (lower rank wins: `0` beats `10`). */
export const PIN_RANK_TOKEN = 0;
export const PIN_RANK_ORIGIN_TASK = 10;

/** Retry policy when a channel is pinned. */
export type PinRetryMode = 'same_channel' | 'single_attempt';

/** Merges two `PinRetryMode` values, keeping the stricter mode (`single_attempt` wins). */
export function stricterPinRetryMode(
  a: PinRetryMode,
  b: PinRetryMode,
): PinRetryMode {
  return a === 'single_attempt' || b === 'single_attempt'
    ? 'single_attempt'
    : 'same_channel';
}

/** Explicit channel pin attached to a request. */
export interface ChannelPin {
  readonly channelId: number;
  readonly source: ChannelPinSource;
  readonly rank: number;
  readonly retryMode: PinRetryMode;
}

/** Per-request channel pins and 4-stage filters (`ChannelConstraints`). */
export class ChannelConstraints {
  readonly pins: ChannelPin[] = [];
  readonly filters: ChannelFilter[] = [];

  addPin(pin: ChannelPin): void {
    this.pins.push(pin);
  }

  addFilter(filter: ChannelFilter): void {
    this.filters.push(filter);
  }

  /**
   * Resolves the winning pin:
   * - Pins targeting the same `channelId` merge to the stricter `retryMode` and lowest `rank`.
   * - Lowest `rank` wins across distinct channels; losing pins on other channels are returned in `overridden`.
   */
  resolvedPin():
    | {found: false; overridden: readonly ChannelPin[]}
    | {found: true; pin: ChannelPin; overridden: readonly ChannelPin[]} {
    if (this.pins.length === 0) {
      return {found: false, overridden: []};
    }

    const merged = new Map<number, ChannelPin>();
    const order: number[] = [];
    for (const pin of this.pins) {
      const existing = merged.get(pin.channelId);
      if (!existing) {
        merged.set(pin.channelId, {...pin});
        order.push(pin.channelId);
        continue;
      }
      merged.set(pin.channelId, {
        channelId: pin.channelId,
        source: pin.rank < existing.rank ? pin.source : existing.source,
        rank: Math.min(existing.rank, pin.rank),
        retryMode: stricterPinRetryMode(existing.retryMode, pin.retryMode),
      });
    }

    let winner = merged.get(order[0])!;
    for (let i = 1; i < order.length; i++) {
      const candidate = merged.get(order[i])!;
      if (candidate.rank < winner.rank) {
        winner = candidate;
      }
    }

    const overridden: ChannelPin[] = [];
    for (const channelId of order) {
      const candidate = merged.get(channelId)!;
      if (candidate.channelId !== winner.channelId) {
        overridden.push(candidate);
      }
    }
    return {found: true, pin: winner, overridden};
  }

  /** Returns `true` when a resolved pin forbids further retries (`single_attempt`). */
  suppressesRetry(): boolean {
    const res = this.resolvedPin();
    return res.found && res.pin.retryMode === 'single_attempt';
  }
}

/** Parses global `AutoGroups` option into an ordered list of group names. */
export function getGlobalAutoGroups(optionCenter: OptionCenter): string[] {
  const raw = optionCenter.get('AutoGroups').trim();
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((g) => g.trim())
      .filter((g) => g !== '');
  } catch {
    return [];
  }
}

/** Parses `GroupRatio` option into a map of group ratios. */
export function getGroupRatioMap(
  optionCenter: OptionCenter,
): Record<string, number> {
  const raw = optionCenter.get('GroupRatio').trim();
  if (!raw) {
    return {default: 1};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const num = Number(v);
        if (Number.isFinite(num)) {
          out[k] = num;
        }
      }
      return out;
    }
  } catch {
    // Fall back to default.
  }
  return {default: 1};
}

/** Returns whether `groupName` exists in `GroupRatio`. */
export function containsGroupRatio(
  optionCenter: OptionCenter,
  groupName: string,
): boolean {
  const map = getGroupRatioMap(optionCenter);
  return Object.prototype.hasOwnProperty.call(map, groupName);
}

/**
 * Returns the map of groups a user in `userGroup` is permitted to use (`GetUserUsableGroups`),
 * including `userGroup` itself and `'auto'` when `AutoGroups` is non-empty.
 */
export function getUserUsableGroups(
  optionCenter: OptionCenter,
  userGroup: string,
): Record<string, string> {
  const base: Record<string, string> = {};
  const raw = optionCenter.get('UserUsableGroups').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, desc] of Object.entries(parsed)) {
          if (key.trim() !== '') {
            base[key.trim()] = typeof desc === 'string' ? desc : key.trim();
          }
        }
      }
    } catch {
      // Ignore malformed JSON.
    }
  }
  if (Object.keys(base).length === 0) {
    base.default = 'Default group';
    base.vip = 'VIP group';
  }
  const effectiveUserGroup = userGroup.trim() || 'default';
  if (!(effectiveUserGroup in base)) {
    base[effectiveUserGroup] = effectiveUserGroup;
  }
  if (getGlobalAutoGroups(optionCenter).length > 0 && !('auto' in base)) {
    base.auto = 'Auto group';
  }
  return base;
}

/** Checks whether `candidateGroup` is a concrete group (not `'auto'`) selectable by `userGroup`. */
export function isUserSelectableAutoSubgroup(
  optionCenter: OptionCenter,
  userGroup: string,
  candidateGroup: string,
): boolean {
  const trimmed = candidateGroup.trim();
  if (!trimmed || trimmed === 'auto') {
    return false;
  }
  const usable = getUserUsableGroups(optionCenter, userGroup);
  return (
    Object.prototype.hasOwnProperty.call(usable, trimmed) &&
    containsGroupRatio(optionCenter, trimmed)
  );
}

/** Returns the default ordered `auto` group list available to `userGroup`. */
export function getUserAutoGroups(
  optionCenter: OptionCenter,
  userGroup: string,
): string[] {
  return getGlobalAutoGroups(optionCenter).filter((g) =>
    isUserSelectableAutoSubgroup(optionCenter, userGroup, g),
  );
}

/**
 * Resolves the ordered `auto` group cascade for a request:
 * uses the token's custom `tokenAutoGroups` (filtered by user permissions) when non-empty,
 * otherwise falls back to `getUserAutoGroups(optionCenter, userGroup)`.
 */
export function getRequestAutoGroups(
  optionCenter: OptionCenter,
  userGroup: string,
  tokenAutoGroups?: readonly string[],
): string[] {
  if (tokenAutoGroups && tokenAutoGroups.length > 0) {
    return tokenAutoGroups.filter((g) =>
      isUserSelectableAutoSubgroup(optionCenter, userGroup, g),
    );
  }
  return getUserAutoGroups(optionCenter, userGroup);
}

/** Checks whether a token model-limit map authorizes `modelName` (exact, wildcard, or routing-normalized). */
export function tokenModelLimitAllows(
  limitMap: Readonly<Record<string, boolean>>,
  modelName: string,
): boolean {
  if (limitMap[modelName]) {
    return true;
  }
  const formatted = formatMatchingModelName(modelName);
  if (limitMap[formatted]) {
    return true;
  }
  return Boolean(limitMap[routingMatchModelName(modelName)]);
}

/** Mutable retry state carried across attempts for a single relay request (`service.RetryParam`). */
export class RetryParam {
  tokenGroup: string;
  userGroup: string;
  modelName: string;
  requestPath: string;
  private retryCount: number;
  private resetNextTry = false;
  autoGroupIndex = 0;
  selectedAutoGroup = '';
  tokenAutoGroups: readonly string[];
  tokenCrossGroupRetry: boolean;
  affinityRetryOffset: number;

  constructor(init: {
    tokenGroup: string;
    userGroup: string;
    modelName: string;
    requestPath: string;
    retry?: number;
    tokenAutoGroups?: readonly string[];
    tokenCrossGroupRetry?: boolean;
    affinityRetryOffset?: number;
  }) {
    this.tokenGroup = init.tokenGroup;
    this.userGroup = init.userGroup;
    this.modelName = init.modelName;
    this.requestPath = init.requestPath;
    this.retryCount = init.retry ?? 0;
    this.tokenAutoGroups = init.tokenAutoGroups ?? [];
    this.tokenCrossGroupRetry = Boolean(init.tokenCrossGroupRetry);
    this.affinityRetryOffset = init.affinityRetryOffset ?? 0;
  }

  getRetry(): number {
    return this.retryCount;
  }

  setRetry(retry: number): void {
    this.retryCount = retry;
  }

  increaseRetry(): void {
    if (this.resetNextTry) {
      this.resetNextTry = false;
      return;
    }
    this.retryCount += 1;
  }

  resetRetryNextTry(): void {
    this.resetNextTry = true;
  }
}

/** Structured selection failure returned when `selectChannelForRequest` finds no eligible channel. */
export interface ChannelSelectError {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly filterKind?: ChannelFilterKind;
  readonly channel?: CachedChannelEntry;
  readonly noAvailableChannel?: boolean;
}

/** Optional Phase 10 session-affinity hook pluggable into `selectChannelForRequest`. */
export interface ChannelAffinityResolver {
  getPreferredChannel(params: {
    modelName: string;
    usingGroup: string;
  }): number | undefined;
  onPreferredChannelUsed?(params: {
    selectedGroup: string;
    channelId: number;
  }): {affinityRetryOffset?: number} | void;
}

/**
 * Full `SelectChannelForRequest` scheduling chain (`new-api/service/channel_select.go`):
 * 1. Ranked channel pin (`PinSourceToken` rank 0 vs `PinSourceOriginTask` rank 10)
 * 2. Session affinity on first attempt (`retry === 0`)
 * 3. `CacheGetRandomSatisfiedChannel` with ordered `"auto"` group cascade, `cross_group_retry` budget reset,
 *    4-stage constraint filters, priority tier fallback, and memory/DB weighted random pick.
 */
export async function selectChannelForRequest(params: {
  channelCache: ChannelCacheManager;
  optionCenter: OptionCenter;
  constraints: ChannelConstraints;
  modelName: string;
  retryParam: RetryParam;
  affinityResolver?: ChannelAffinityResolver;
  onWarnLog?: (message: string) => void;
}): Promise<
  | {ok: true; channel: CachedChannelEntry; selectedGroup: string}
  | {ok: false; error: ChannelSelectError}
> {
  const {channelCache, optionCenter, constraints, modelName, retryParam} =
    params;

  // 1. Pinned channel resolution
  const pinResult = constraints.resolvedPin();
  if (pinResult.found) {
    for (const lost of pinResult.overridden) {
      params.onWarnLog?.(
        `channel pin overridden: winning_source=${pinResult.pin.source} winning_channel_id=${pinResult.pin.channelId} overridden_source=${lost.source} overridden_channel_id=${lost.channelId}`,
      );
    }
    const pinnedChannel = await channelCache.cacheGetChannel(
      pinResult.pin.channelId,
    );
    if (!pinnedChannel) {
      return {
        ok: false,
        error: {
          statusCode: 400,
          code: 'invalid_channel_id',
          message: 'Invalid channel ID',
        },
      };
    }
    if (pinnedChannel.row.status !== CHANNEL_STATUS_ENABLED) {
      return {
        ok: false,
        error: {
          statusCode: 403,
          code: 'channel_disabled',
          message: 'This channel has been disabled',
        },
      };
    }
    const filterCheck = channelSatisfiesFilters(
      pinnedChannel,
      modelName,
      constraints.filters,
    );
    if (!filterCheck.satisfied) {
      return {
        ok: false,
        error: {
          statusCode: 400,
          code: filterCheck.failedKind ?? 'channel_rejected',
          message: `No available channel for model ${modelName} under group ${retryParam.tokenGroup}`,
          filterKind: filterCheck.failedKind,
          channel: pinnedChannel,
        },
      };
    }
    return {ok: true, channel: pinnedChannel, selectedGroup: ''};
  }

  // 2. First-attempt session affinity hook (Phase 10 extension point)
  const usingGroup = retryParam.tokenGroup;
  if (retryParam.getRetry() === 0 && params.affinityResolver) {
    const preferredId = params.affinityResolver.getPreferredChannel({
      modelName,
      usingGroup,
    });
    if (preferredId !== undefined) {
      const preferred = await channelCache.cacheGetChannel(preferredId);
      if (
        preferred &&
        preferred.row.status === CHANNEL_STATUS_ENABLED &&
        channelSatisfiesFilters(preferred, modelName, constraints.filters)
          .satisfied
      ) {
        if (usingGroup === 'auto') {
          for (const g of getRequestAutoGroups(
            optionCenter,
            retryParam.userGroup,
            retryParam.tokenAutoGroups,
          )) {
            if (
              channelCache.isChannelEnabledForGroupModel(
                g,
                modelName,
                preferred.row.id,
              )
            ) {
              retryParam.selectedAutoGroup = g;
              const hookRes = params.affinityResolver.onPreferredChannelUsed?.({
                selectedGroup: g,
                channelId: preferred.row.id,
              });
              if (hookRes?.affinityRetryOffset !== undefined) {
                retryParam.affinityRetryOffset = hookRes.affinityRetryOffset;
              }
              return {ok: true, channel: preferred, selectedGroup: g};
            }
          }
        } else if (
          channelCache.isChannelEnabledForGroupModel(
            usingGroup,
            modelName,
            preferred.row.id,
          )
        ) {
          const hookRes = params.affinityResolver.onPreferredChannelUsed?.({
            selectedGroup: usingGroup,
            channelId: preferred.row.id,
          });
          if (hookRes?.affinityRetryOffset !== undefined) {
            retryParam.affinityRetryOffset = hookRes.affinityRetryOffset;
          }
          return {ok: true, channel: preferred, selectedGroup: usingGroup};
        }
      }
    }
  }

  // 3. Weighted random + priority tier + auto-group cascade
  const retryTimes = Math.max(0, optionCenter.getInt('RetryTimes', 0));

  if (usingGroup === 'auto') {
    const autoGroups = getRequestAutoGroups(
      optionCenter,
      retryParam.userGroup,
      retryParam.tokenAutoGroups,
    );
    if (autoGroups.length === 0) {
      return {
        ok: false,
        error: {
          statusCode: 503,
          code: 'auto_groups_disabled',
          message: 'auto groups is not enabled',
        },
      };
    }

    const startGroupIndex = retryParam.autoGroupIndex;
    for (let i = startGroupIndex; i < autoGroups.length; i++) {
      const autoGroup = autoGroups[i];
      const groupRetry = i > startGroupIndex ? 0 : retryParam.getRetry();
      const priorityRetry = Math.max(
        groupRetry - retryParam.affinityRetryOffset,
        0,
      );

      let candidate: CachedChannelEntry | undefined;
      try {
        candidate = await channelCache.getRandomSatisfiedChannel(
          autoGroup,
          modelName,
          priorityRetry,
          constraints.filters,
        );
      } catch {
        candidate = undefined;
      }

      if (!candidate) {
        retryParam.autoGroupIndex = i + 1;
        retryParam.setRetry(0);
        retryParam.affinityRetryOffset = 0;
        continue;
      }

      retryParam.selectedAutoGroup = autoGroup;
      if (retryParam.tokenCrossGroupRetry && groupRetry >= retryTimes) {
        retryParam.autoGroupIndex = i + 1;
        retryParam.setRetry(0);
        retryParam.resetRetryNextTry();
        retryParam.affinityRetryOffset = 0;
      } else {
        retryParam.autoGroupIndex = i;
      }

      return {ok: true, channel: candidate, selectedGroup: autoGroup};
    }

    return {
      ok: false,
      error: {
        statusCode: 503,
        code: 'model_not_found',
        message: `No available channel for model ${modelName} under group auto`,
        noAvailableChannel: true,
      },
    };
  }

  try {
    const selected = await channelCache.getRandomSatisfiedChannel(
      usingGroup,
      modelName,
      Math.max(retryParam.getRetry() - retryParam.affinityRetryOffset, 0),
      constraints.filters,
    );
    if (!selected) {
      return {
        ok: false,
        error: {
          statusCode: 503,
          code: 'model_not_found',
          message: `No available channel for model ${modelName} under group ${usingGroup}`,
          noAvailableChannel: true,
        },
      };
    }
    return {ok: true, channel: selected, selectedGroup: usingGroup};
  } catch (error) {
    return {
      ok: false,
      error: {
        statusCode: 503,
        code: 'get_channel_failed',
        message:
          error instanceof Error
            ? error.message
            : `No available channel for model ${modelName} under group ${usingGroup}`,
      },
    };
  }
}

/**
 * Resolves chained `model_mapping` redirects with cycle detection (`new-api/relay/helper/model_mapped.go`):
 * - Supports multi-hop chains (`a -> b -> c` resolves to `c`).
 * - Supports base-model fallback when `currentModel` has `@` modifiers or legacy suffixes.
 * - Direct self-map on origin (`a -> a`) returns `{upstreamModelName: a, isModelMapped: false}`.
 * - Terminal self-map after a hop (`a -> b`, `b -> b`) stops cleanly at `b` with `isModelMapped: true`.
 * - Multi-node cycles (`a -> b -> a` or `a -> b -> c -> b`) throw `Error('model_mapping_contains_cycle')`.
 */
export function resolveChainedModelMapping(
  originModelName: string,
  rawModelMapping: string | Record<string, string> | null | undefined,
): {upstreamModelName: string; isModelMapped: boolean} {
  if (!rawModelMapping) {
    return {upstreamModelName: originModelName, isModelMapped: false};
  }

  let modelMap: Record<string, string>;
  if (typeof rawModelMapping === 'string') {
    const trimmed = rawModelMapping.trim();
    if (trimmed === '' || trimmed === '{}') {
      return {upstreamModelName: originModelName, isModelMapped: false};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('unmarshal_model_mapping_failed');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('unmarshal_model_mapping_failed');
    }
    modelMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== 'string') {
        throw new Error('unmarshal_model_mapping_failed');
      }
      modelMap[k] = v;
    }
  } else {
    modelMap = rawModelMapping;
  }

  let currentModel = originModelName;
  const visitedModels = new Set<string>([currentModel]);
  let isModelMapped = false;

  while (true) {
    let mappedModel = modelMap[currentModel];
    const base = baseModelName(currentModel);
    if ((!mappedModel || mappedModel === '') && base !== currentModel) {
      mappedModel = modelMap[base];
    }

    if (mappedModel && mappedModel !== '') {
      if (visitedModels.has(mappedModel)) {
        if (mappedModel === currentModel) {
          if (currentModel === originModelName) {
            return {upstreamModelName: originModelName, isModelMapped: false};
          }
          isModelMapped = true;
          break;
        }
        throw new Error('model_mapping_contains_cycle');
      }
      visitedModels.add(mappedModel);
      currentModel = mappedModel;
      isModelMapped = true;
    } else {
      break;
    }
  }

  return {
    upstreamModelName: isModelMapped ? currentModel : originModelName,
    isModelMapped,
  };
}
