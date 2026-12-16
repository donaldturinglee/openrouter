import {
  baseModelName,
  formatMatchingModelName,
  routingMatchModelName,
} from '../../system_service/service/default_pricing.js';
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

/** Per-request channel pins and filters (`ChannelConstraints`). */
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
  modelName: string;
  requestPath: string;
  private retryCount: number;
  affinityRetryOffset: number;

  constructor(init: {
    modelName: string;
    requestPath: string;
    retry?: number;
    affinityRetryOffset?: number;
  }) {
    this.modelName = init.modelName;
    this.requestPath = init.requestPath;
    this.retryCount = init.retry ?? 0;
    this.affinityRetryOffset = init.affinityRetryOffset ?? 0;
  }

  getRetry(): number {
    return this.retryCount;
  }

  setRetry(retry: number): void {
    this.retryCount = retry;
  }

  increaseRetry(): void {
    this.retryCount += 1;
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
  getPreferredChannel(params: {modelName: string}): number | undefined;
  onPreferredChannelUsed?(params: {
    channelId: number;
  }): {affinityRetryOffset?: number} | void;
}

/**
 * Full `SelectChannelForRequest` scheduling chain (`new-api/service/channel_select.go`):
 * 1. Ranked channel pin (`PinSourceToken` rank 0 vs `PinSourceOriginTask` rank 10)
 * 2. Session affinity on first attempt (`retry === 0`)
 * 3. Apply constraint filters, priority tier fallback, and memory/DB weighted random pick.
 */
export async function selectChannelForRequest(params: {
  channelCache: ChannelCacheManager;
  constraints: ChannelConstraints;
  modelName: string;
  retryParam: RetryParam;
  affinityResolver?: ChannelAffinityResolver;
  onWarnLog?: (message: string) => void;
}): Promise<
  | {ok: true; channel: CachedChannelEntry}
  | {ok: false; error: ChannelSelectError}
> {
  const {channelCache, constraints, modelName, retryParam} = params;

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
          message: `No available channel for model ${modelName}`,
          filterKind: filterCheck.failedKind,
          channel: pinnedChannel,
        },
      };
    }
    return {ok: true, channel: pinnedChannel};
  }

  // 2. First-attempt session affinity hook (Phase 10 extension point)
  if (retryParam.getRetry() === 0 && params.affinityResolver) {
    const preferredId = params.affinityResolver.getPreferredChannel({
      modelName,
    });
    if (preferredId !== undefined) {
      const preferred = await channelCache.cacheGetChannel(preferredId);
      if (
        preferred &&
        preferred.row.status === CHANNEL_STATUS_ENABLED &&
        channelSatisfiesFilters(preferred, modelName, constraints.filters)
          .satisfied
      ) {
        if (
          channelCache.isChannelEnabledForModel(modelName, preferred.row.id)
        ) {
          const hookRes = params.affinityResolver.onPreferredChannelUsed?.({
            channelId: preferred.row.id,
          });
          if (hookRes?.affinityRetryOffset !== undefined) {
            retryParam.affinityRetryOffset = hookRes.affinityRetryOffset;
          }
          return {ok: true, channel: preferred};
        }
      }
    }
  }

  try {
    const selected = await channelCache.getRandomSatisfiedChannel(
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
          message: `No available channel for model ${modelName}`,
          noAvailableChannel: true,
        },
      };
    }
    return {ok: true, channel: selected};
  } catch (error) {
    return {
      ok: false,
      error: {
        statusCode: 503,
        code: 'get_channel_failed',
        message:
          error instanceof Error
            ? error.message
            : `No available channel for model ${modelName}`,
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
