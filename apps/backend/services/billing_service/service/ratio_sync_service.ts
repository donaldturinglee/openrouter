import {Decimal} from 'decimal.js';
import {asc, eq} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {
  CHANNEL_STATUS_ENABLED,
  ChannelType,
  channels,
} from '../../channel_service/domain/channel.js';
import {
  BUILTIN_BILLING_EXPR,
  formatMatchingModelName,
} from '../../system_service/service/default_ratios.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {
  PricingCatalogService,
  PricingValues,
} from './pricing_catalog_service.js';
import {getQuotaPerUnit} from './pricing_engine.js';

/** Built-in upstream preset IDs (`ROADMAP.md:308`, `new-api/controller/ratio_sync.go`). */
export const RATIO_SYNC_PRESET_MODELS_DEV = -100;
export const RATIO_SYNC_PRESET_OPENROUTER = -101;

/** Max concurrent upstream HTTP requests (`ROADMAP.md:308`). */
export const RATIO_SYNC_CONCURRENCY_LIMIT = 8;

/** Max upstream pricing response body size: 10 MiB (`ROADMAP.md:308`). */
export const RATIO_SYNC_MAX_BODY_BYTES = 10 * 1024 * 1024;

/** Max transport retry attempts (`200ms * 2^n` sleep between failures; no retry on non-200). */
export const RATIO_SYNC_MAX_ATTEMPTS = 3;

export type UpstreamPricingFormat =
  'ratio_config' | 'pricing' | 'openrouter_models' | 'models_dev';

/** Syncable upstream channel or built-in preset descriptor (`GET /api/ratio_sync/channels`). */
export interface SyncableUpstreamChannelDto {
  readonly id: number;
  readonly name: string;
  readonly type: number;
  readonly base_url: string;
  readonly default_endpoint: string;
  readonly status: number;
  readonly is_preset: boolean;
  readonly has_key: boolean;
}

/** Explicit upstream target requested in `POST /api/ratio_sync/fetch`. */
export interface RatioSyncUpstreamInput {
  readonly id?: number;
  readonly name?: string;
  readonly base_url?: string;
  readonly endpoint?: string;
  readonly api_key?: string;
}

/** Normalized per-model pricing extracted from one upstream source. */
export interface ExtractedUpstreamModelPricing {
  model_ratio?: number;
  completion_ratio?: number;
  cache_ratio?: number;
  create_cache_ratio?: number;
  image_ratio?: number;
  audio_ratio?: number;
  audio_completion_ratio?: number;
  model_price?: number;
  billing_mode?: 'ratio' | 'tiered_expr';
  billing_expr?: string;
  low_confidence: boolean;
  provider?: string;
}

/** Field-level diff between local effective pricing and upstream extracted pricing. */
export interface UpstreamPricingFieldDiff {
  readonly field: string;
  readonly local_value: unknown;
  readonly upstream_value: unknown;
}

/** Per-model diff item for one upstream source. */
export interface UpstreamModelDiffItem {
  readonly model_name: string;
  readonly upstream_id: number;
  readonly upstream_name: string;
  readonly format: UpstreamPricingFormat;
  readonly low_confidence: boolean;
  readonly confidence: 'high' | 'low';
  readonly suppressed_by_tiered_expr: boolean;
  readonly diffs: UpstreamPricingFieldDiff[];
  readonly suggested_pricing: PricingValues;
}

/** Per-upstream fetch result (`TestResult`). */
export interface UpstreamFetchOutcome {
  readonly id: number;
  readonly name: string;
  readonly status: 'success' | 'error';
  readonly format?: UpstreamPricingFormat;
  readonly model_count: number;
  readonly diff_count: number;
  readonly error?: string;
}

/** Full response returned by `POST /api/ratio_sync/fetch`. */
export interface RatioSyncFetchResponse {
  readonly differences: Record<
    string,
    Record<string, {local: unknown; upstreams: Record<string, unknown>}>
  >;
  readonly items: UpstreamModelDiffItem[];
  readonly test_results: UpstreamFetchOutcome[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function extractFirstBearerKey(rawKey: string): string {
  const first = rawKey
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .find((s) => s !== '');
  return first ?? '';
}

function isLowConfidenceRatioPair(
  modelRatio: number | undefined,
  completionRatio: number | undefined,
): boolean {
  return modelRatio === 37.5 && (completionRatio ?? 1.0) === 1.0;
}

function roundSignificantDecimal(d: Decimal): number {
  return Number(d.toSignificantDigits(12).toString());
}

async function readResponseBytesBounded(
  resp: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLengthHeader = resp.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(
        `Upstream response exceeds ${maxBytes} bytes limit (Content-Length=${declared})`,
      );
    }
  }
  if (!resp.body) {
    const arr = new Uint8Array(await resp.arrayBuffer());
    if (arr.byteLength > maxBytes) {
      throw new Error(`Upstream response exceeds ${maxBytes} bytes limit`);
    }
    return arr;
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Upstream response exceeds ${maxBytes} bytes limit`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  const runners = Array.from({length: workerCount}, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) {
        return;
      }
      results[idx] = await worker(items[idx]!, idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function parseFiniteNonNegative(val: unknown): number | undefined {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? val : undefined;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val.trim());
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }
  return undefined;
}

/**
 * Parses any of the 4 supported upstream pricing payload formats (`ROADMAP.md:308`):
 * 1. `/api/ratio_config`
 * 2. `/api/pricing`
 * 3. OpenRouter `/v1/models`
 * 4. `models.dev` `/api.json` (selecting the cheapest non-zero provider per model)
 */
export function parseUpstreamPricingPayload(
  payload: unknown,
  endpointHint: string,
  quotaPerUnit: number,
): {
  format: UpstreamPricingFormat;
  models: Map<string, ExtractedUpstreamModelPricing>;
} {
  if (!isPlainObject(payload)) {
    throw new Error('Upstream pricing payload must be a JSON object');
  }

  const normalizedEndpoint = endpointHint.toLowerCase();
  const dataField = payload.data;

  // Format 1: `/api/ratio_config` (`{ data: { model_ratio, ... } }` or top-level `{ model_ratio, ... }`)
  const ratioRoot =
    isPlainObject(dataField) &&
    (isPlainObject(dataField.model_ratio) ||
      isPlainObject(dataField.model_price))
      ? dataField
      : isPlainObject(payload.model_ratio) || isPlainObject(payload.model_price)
        ? payload
        : null;

  if (ratioRoot !== null) {
    const models = new Map<string, ExtractedUpstreamModelPricing>();
    const ensure = (name: string): ExtractedUpstreamModelPricing => {
      let cur = models.get(name);
      if (!cur) {
        cur = {low_confidence: false};
        models.set(name, cur);
      }
      return cur;
    };

    const assignNumericMap = (
      srcKey: string,
      apply: (target: ExtractedUpstreamModelPricing, val: number) => void,
    ): void => {
      const rawMap = ratioRoot[srcKey];
      if (!isPlainObject(rawMap)) {
        return;
      }
      for (const [modelName, rawVal] of Object.entries(rawMap)) {
        const num = parseFiniteNonNegative(rawVal);
        if (num !== undefined && modelName.trim() !== '') {
          apply(ensure(modelName.trim()), num);
        }
      }
    };

    assignNumericMap('model_ratio', (t, v) => {
      t.model_ratio = v;
    });
    assignNumericMap('completion_ratio', (t, v) => {
      t.completion_ratio = v;
    });
    assignNumericMap('cache_ratio', (t, v) => {
      t.cache_ratio = v;
    });
    assignNumericMap('create_cache_ratio', (t, v) => {
      t.create_cache_ratio = v;
    });
    assignNumericMap('image_ratio', (t, v) => {
      t.image_ratio = v;
    });
    assignNumericMap('audio_ratio', (t, v) => {
      t.audio_ratio = v;
    });
    assignNumericMap('audio_completion_ratio', (t, v) => {
      t.audio_completion_ratio = v;
    });
    assignNumericMap('model_price', (t, v) => {
      t.model_price = v;
    });

    if (isPlainObject(ratioRoot.billing_mode)) {
      for (const [m, modeVal] of Object.entries(ratioRoot.billing_mode)) {
        if (modeVal === 'tiered_expr' || modeVal === 'ratio') {
          ensure(m).billing_mode = modeVal;
        }
      }
    }
    if (isPlainObject(ratioRoot.billing_expr)) {
      for (const [m, exprVal] of Object.entries(ratioRoot.billing_expr)) {
        if (typeof exprVal === 'string' && exprVal.trim() !== '') {
          ensure(m).billing_expr = exprVal.trim();
        }
      }
    }

    for (const item of models.values()) {
      item.low_confidence = isLowConfidenceRatioPair(
        item.model_ratio,
        item.completion_ratio,
      );
    }

    return {format: 'ratio_config', models};
  }

  // Format 2 or 3: `{ data: [...] }`
  if (Array.isArray(dataField)) {
    const firstObj = dataField.find(isPlainObject);
    const looksLikeOpenRouter =
      normalizedEndpoint.includes('/v1/models') ||
      Boolean(
        firstObj &&
        typeof firstObj.id === 'string' &&
        isPlainObject(firstObj.pricing),
      );

    if (looksLikeOpenRouter) {
      // Format 3: OpenRouter `/v1/models`
      const models = new Map<string, ExtractedUpstreamModelPricing>();
      for (const entry of dataField) {
        if (!isPlainObject(entry) || typeof entry.id !== 'string') {
          continue;
        }
        const modelId = entry.id.trim();
        if (!modelId || !isPlainObject(entry.pricing)) {
          continue;
        }
        const pricing = entry.pricing;
        const promptPerToken = parseFiniteNonNegative(pricing.prompt);
        const completionPerToken = parseFiniteNonNegative(pricing.completion);
        const requestFixed = parseFiniteNonNegative(pricing.request);
        const cacheReadPerToken = parseFiniteNonNegative(
          pricing.input_cache_read,
        );
        const cacheWritePerToken = parseFiniteNonNegative(
          pricing.input_cache_write,
        );

        const item: ExtractedUpstreamModelPricing = {low_confidence: false};
        if (promptPerToken !== undefined && promptPerToken > 0) {
          const dPrompt = new Decimal(promptPerToken);
          item.model_ratio = roundSignificantDecimal(
            dPrompt.mul(new Decimal(quotaPerUnit)),
          );
          if (completionPerToken !== undefined) {
            item.completion_ratio = roundSignificantDecimal(
              new Decimal(completionPerToken).div(dPrompt),
            );
          }
          if (cacheReadPerToken !== undefined) {
            item.cache_ratio = roundSignificantDecimal(
              new Decimal(cacheReadPerToken).div(dPrompt),
            );
          }
          if (cacheWritePerToken !== undefined) {
            item.create_cache_ratio = roundSignificantDecimal(
              new Decimal(cacheWritePerToken).div(dPrompt),
            );
          }
        } else if (requestFixed !== undefined && requestFixed > 0) {
          item.model_price = requestFixed;
        } else if (promptPerToken === 0 && completionPerToken === 0) {
          item.model_ratio = 0;
          item.completion_ratio = 1;
        } else {
          continue;
        }

        item.low_confidence = isLowConfidenceRatioPair(
          item.model_ratio,
          item.completion_ratio,
        );
        models.set(modelId, item);
      }
      return {format: 'openrouter_models', models};
    }

    // Format 2: `/api/pricing`
    const models = new Map<string, ExtractedUpstreamModelPricing>();
    for (const entry of dataField) {
      if (!isPlainObject(entry) || typeof entry.model_name !== 'string') {
        continue;
      }
      const modelName = entry.model_name.trim();
      if (!modelName) {
        continue;
      }
      const item: ExtractedUpstreamModelPricing = {low_confidence: false};
      const quotaType = Number(entry.quota_type ?? 0);
      if (quotaType === 1) {
        const price = parseFiniteNonNegative(entry.model_price);
        if (price !== undefined) {
          item.model_price = price;
        }
      } else {
        const mr = parseFiniteNonNegative(entry.model_ratio);
        if (mr !== undefined) {
          item.model_ratio = mr;
        }
        const cr = parseFiniteNonNegative(entry.completion_ratio);
        if (cr !== undefined) {
          item.completion_ratio = cr;
        }
      }
      const cacheR = parseFiniteNonNegative(entry.cache_ratio);
      if (cacheR !== undefined) {
        item.cache_ratio = cacheR;
      }
      const createCacheR = parseFiniteNonNegative(entry.create_cache_ratio);
      if (createCacheR !== undefined) {
        item.create_cache_ratio = createCacheR;
      }
      const imgR = parseFiniteNonNegative(entry.image_ratio);
      if (imgR !== undefined) {
        item.image_ratio = imgR;
      }
      const audR = parseFiniteNonNegative(entry.audio_ratio);
      if (audR !== undefined) {
        item.audio_ratio = audR;
      }
      const audCompR = parseFiniteNonNegative(entry.audio_completion_ratio);
      if (audCompR !== undefined) {
        item.audio_completion_ratio = audCompR;
      }
      if (
        entry.billing_mode === 'tiered_expr' &&
        typeof entry.billing_expr === 'string' &&
        entry.billing_expr.trim() !== ''
      ) {
        item.billing_mode = 'tiered_expr';
        item.billing_expr = entry.billing_expr.trim();
      }
      item.low_confidence = isLowConfidenceRatioPair(
        item.model_ratio,
        item.completion_ratio,
      );
      models.set(modelName, item);
    }
    return {format: 'pricing', models};
  }

  // Format 4: `models.dev` `/api.json` (`{ [providerId]: { models: { [modelId]: { cost: { input, output, cache_read, cache_write } } } } }`)
  // Takes the cheapest non-zero provider across all providers offering the model (`ROADMAP.md:308`).
  const cheapestByModel = new Map<
    string,
    {inputPerMillion: number; extracted: ExtractedUpstreamModelPricing}
  >();
  let sawModelsDevProvider = false;

  for (const [providerKey, providerVal] of Object.entries(payload)) {
    if (!isPlainObject(providerVal) || !isPlainObject(providerVal.models)) {
      continue;
    }
    sawModelsDevProvider = true;
    const providerModels = providerVal.models;
    for (const [rawModelKey, modelVal] of Object.entries(providerModels)) {
      if (!isPlainObject(modelVal) || !isPlainObject(modelVal.cost)) {
        continue;
      }
      const cost = modelVal.cost;
      const inputPerM = parseFiniteNonNegative(cost.input);
      if (inputPerM === undefined || inputPerM <= 0) {
        continue;
      }
      const outputPerM = parseFiniteNonNegative(cost.output);
      const cacheReadPerM = parseFiniteNonNegative(cost.cache_read);
      const cacheWritePerM = parseFiniteNonNegative(cost.cache_write);

      const canonicalId =
        typeof modelVal.id === 'string' && modelVal.id.trim() !== ''
          ? modelVal.id.trim()
          : rawModelKey.trim();
      if (!canonicalId) {
        continue;
      }

      const existing = cheapestByModel.get(canonicalId);
      if (existing && existing.inputPerMillion <= inputPerM) {
        continue;
      }

      const dInput = new Decimal(inputPerM);
      const modelRatio = roundSignificantDecimal(
        dInput.div(new Decimal(1_000_000)).mul(new Decimal(quotaPerUnit)),
      );
      const completionRatio =
        outputPerM !== undefined
          ? roundSignificantDecimal(new Decimal(outputPerM).div(dInput))
          : 1;
      const extracted: ExtractedUpstreamModelPricing = {
        model_ratio: modelRatio,
        completion_ratio: completionRatio,
        ...(cacheReadPerM !== undefined
          ? {
              cache_ratio: roundSignificantDecimal(
                new Decimal(cacheReadPerM).div(dInput),
              ),
            }
          : {}),
        ...(cacheWritePerM !== undefined
          ? {
              create_cache_ratio: roundSignificantDecimal(
                new Decimal(cacheWritePerM).div(dInput),
              ),
            }
          : {}),
        low_confidence: isLowConfidenceRatioPair(modelRatio, completionRatio),
        provider: providerKey,
      };
      cheapestByModel.set(canonicalId, {
        inputPerMillion: inputPerM,
        extracted,
      });
    }
  }

  if (!sawModelsDevProvider) {
    throw new Error('Unrecognized upstream pricing payload format');
  }

  const models = new Map<string, ExtractedUpstreamModelPricing>();
  for (const [modelId, entry] of cheapestByModel.entries()) {
    models.set(modelId, entry.extracted);
  }
  return {format: 'models_dev', models};
}

export interface RatioSyncServiceDeps {
  readonly db: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly pricingService: PricingCatalogService;
  readonly fetchFn?: typeof fetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Concurrent 4-format upstream pricing sync service (`new-api/controller/ratio_sync.go`, `ROADMAP.md:308`).
 */
export class RatioSyncService {
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(private readonly deps: RatioSyncServiceDeps) {
    this.fetchFn = deps.fetchFn ?? globalThis.fetch;
    this.sleepFn =
      deps.sleepFn ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** Lists built-in presets (`-100`, `-101`) and DB channels eligible for upstream pricing sync (`GET /api/ratio_sync/channels`). */
  async listSyncableChannels(): Promise<SyncableUpstreamChannelDto[]> {
    const dbRows = await this.deps.db
      .select({
        id: channels.id,
        name: channels.name,
        type: channels.type,
        key: channels.key,
        baseUrl: channels.baseUrl,
        status: channels.status,
      })
      .from(channels)
      .orderBy(asc(channels.id));

    const openRouterChannelWithKey = dbRows.find(
      (r) =>
        r.type === ChannelType.OpenRouter &&
        r.status === CHANNEL_STATUS_ENABLED &&
        extractFirstBearerKey(r.key) !== '',
    );

    const out: SyncableUpstreamChannelDto[] = [
      {
        id: RATIO_SYNC_PRESET_MODELS_DEV,
        name: 'models.dev (Official Catalog)',
        type: 0,
        base_url: 'https://models.dev',
        default_endpoint: '/api.json',
        status: CHANNEL_STATUS_ENABLED,
        is_preset: true,
        has_key: false,
      },
      {
        id: RATIO_SYNC_PRESET_OPENROUTER,
        name: 'OpenRouter (/v1/models)',
        type: ChannelType.OpenRouter,
        base_url: 'https://openrouter.ai/api',
        default_endpoint: '/v1/models',
        status: CHANNEL_STATUS_ENABLED,
        is_preset: true,
        has_key: Boolean(openRouterChannelWithKey),
      },
    ];

    for (const row of dbRows) {
      const effectiveBaseUrl =
        (row.baseUrl ?? '').trim() ||
        (row.type === ChannelType.OpenRouter
          ? 'https://openrouter.ai/api'
          : '');
      if (!effectiveBaseUrl) {
        continue;
      }
      out.push({
        id: row.id,
        name: row.name,
        type: row.type,
        base_url: effectiveBaseUrl,
        default_endpoint:
          row.type === ChannelType.OpenRouter
            ? '/v1/models'
            : '/api/ratio_config',
        status: row.status,
        is_preset: false,
        has_key: extractFirstBearerKey(row.key) !== '',
      });
    }

    return out;
  }

  private async fetchWithTransportRetry(
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<Uint8Array> {
    let lastError: unknown;
    for (let attempt = 0; attempt < RATIO_SYNC_MAX_ATTEMPTS; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let resp: Response;
      try {
        resp = await this.fetchFn(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
      } catch (transportErr) {
        clearTimeout(timer);
        lastError = transportErr;
        if (attempt < RATIO_SYNC_MAX_ATTEMPTS - 1) {
          // `200ms * 2^n` backoff on transport errors (`200ms`, `400ms`, `ROADMAP.md:308`).
          await this.sleepFn(200 * 2 ** attempt);
        }
        continue;
      }

      try {
        // NEVER retry non-200 HTTP responses (`ROADMAP.md:308`).
        if (resp.status !== 200) {
          throw new Error(`Upstream returned HTTP ${resp.status}`);
        }
        return await readResponseBytesBounded(resp, RATIO_SYNC_MAX_BODY_BYTES);
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? 'Upstream transport failed'));
  }

  /**
   * Fetches upstream pricing concurrently (limit 8) across presets/channels/ad-hoc upstreams
   * and computes diffs against current local pricing (`POST /api/ratio_sync/fetch`).
   */
  async fetchAndCompareUpstreams(params: {
    channelIds?: readonly number[];
    upstreams?: readonly RatioSyncUpstreamInput[];
    endpoint?: string;
    timeoutSeconds?: number;
  }): Promise<RatioSyncFetchResponse> {
    const timeoutMs =
      Math.max(1, Math.min(60, params.timeoutSeconds ?? 15)) * 1000;
    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);

    const dbChannels = await this.deps.db
      .select({
        id: channels.id,
        name: channels.name,
        type: channels.type,
        key: channels.key,
        baseUrl: channels.baseUrl,
      })
      .from(channels)
      .where(eq(channels.status, CHANNEL_STATUS_ENABLED));

    const allDbChannelsById = new Map<
      number,
      {
        id: number;
        name: string;
        type: number;
        key: string;
        baseUrl: string | null;
      }
    >();
    const allRows = await this.deps.db
      .select({
        id: channels.id,
        name: channels.name,
        type: channels.type,
        key: channels.key,
        baseUrl: channels.baseUrl,
      })
      .from(channels);
    for (const r of allRows) {
      allDbChannelsById.set(r.id, r);
    }

    const fallbackOpenRouterKey = extractFirstBearerKey(
      dbChannels.find((c) => c.type === ChannelType.OpenRouter)?.key ?? '',
    );

    interface ResolvedTarget {
      readonly id: number;
      readonly name: string;
      readonly baseUrl: string;
      readonly endpoint: string;
      readonly bearerKey: string;
      readonly requiresBearerKey: boolean;
    }

    const targets: ResolvedTarget[] = [];

    for (const rawId of params.channelIds ?? []) {
      if (rawId === RATIO_SYNC_PRESET_MODELS_DEV) {
        targets.push({
          id: RATIO_SYNC_PRESET_MODELS_DEV,
          name: 'models.dev',
          baseUrl: 'https://models.dev',
          endpoint: params.endpoint?.trim() || '/api.json',
          bearerKey: '',
          requiresBearerKey: false,
        });
        continue;
      }
      if (rawId === RATIO_SYNC_PRESET_OPENROUTER) {
        targets.push({
          id: RATIO_SYNC_PRESET_OPENROUTER,
          name: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api',
          endpoint: params.endpoint?.trim() || '/v1/models',
          bearerKey: fallbackOpenRouterKey,
          requiresBearerKey: true,
        });
        continue;
      }
      const ch = allDbChannelsById.get(rawId);
      if (!ch) {
        continue;
      }
      const isOpenRouter = ch.type === ChannelType.OpenRouter;
      const baseUrl =
        (ch.baseUrl ?? '').trim() ||
        (isOpenRouter ? 'https://openrouter.ai/api' : '');
      const endpoint =
        params.endpoint?.trim() ||
        (isOpenRouter ? '/v1/models' : '/api/ratio_config');
      targets.push({
        id: ch.id,
        name: ch.name,
        baseUrl,
        endpoint,
        bearerKey: extractFirstBearerKey(ch.key),
        requiresBearerKey: isOpenRouter || endpoint.includes('/v1/models'),
      });
    }

    let customSeq = -1000;
    for (const up of params.upstreams ?? []) {
      if (up.id === RATIO_SYNC_PRESET_MODELS_DEV) {
        targets.push({
          id: RATIO_SYNC_PRESET_MODELS_DEV,
          name: up.name?.trim() || 'models.dev',
          baseUrl: up.base_url?.trim() || 'https://models.dev',
          endpoint: up.endpoint?.trim() || '/api.json',
          bearerKey: up.api_key?.trim() ?? '',
          requiresBearerKey: false,
        });
        continue;
      }
      if (up.id === RATIO_SYNC_PRESET_OPENROUTER) {
        targets.push({
          id: RATIO_SYNC_PRESET_OPENROUTER,
          name: up.name?.trim() || 'OpenRouter',
          baseUrl: up.base_url?.trim() || 'https://openrouter.ai/api',
          endpoint: up.endpoint?.trim() || '/v1/models',
          bearerKey: up.api_key?.trim() || fallbackOpenRouterKey,
          requiresBearerKey: true,
        });
        continue;
      }
      if (up.id !== undefined && allDbChannelsById.has(up.id)) {
        const ch = allDbChannelsById.get(up.id)!;
        const isOpenRouter = ch.type === ChannelType.OpenRouter;
        const ep =
          up.endpoint?.trim() ||
          (isOpenRouter ? '/v1/models' : '/api/ratio_config');
        targets.push({
          id: ch.id,
          name: up.name?.trim() || ch.name,
          baseUrl:
            up.base_url?.trim() ||
            (ch.baseUrl ?? '').trim() ||
            (isOpenRouter ? 'https://openrouter.ai/api' : ''),
          endpoint: ep,
          bearerKey: up.api_key?.trim() || extractFirstBearerKey(ch.key),
          requiresBearerKey: isOpenRouter || ep.includes('/v1/models'),
        });
        continue;
      }

      const baseUrl = (up.base_url ?? '').trim();
      if (!baseUrl) {
        continue;
      }
      const id = up.id ?? customSeq--;
      const ep = up.endpoint?.trim() || '/api/ratio_config';
      targets.push({
        id,
        name: up.name?.trim() || baseUrl,
        baseUrl,
        endpoint: ep,
        bearerKey: up.api_key?.trim() ?? '',
        requiresBearerKey: ep.includes('/v1/models'),
      });
    }

    const localSnapshot =
      await this.deps.pricingService.getModelPricingSnapshot();
    const localEffectiveByModel = new Map<string, PricingValues>();
    for (const entry of localSnapshot.entries) {
      localEffectiveByModel.set(
        entry.model_name,
        entry.effective ?? entry.configured,
      );
    }

    const perTargetResults = await runWithConcurrencyLimit(
      targets,
      RATIO_SYNC_CONCURRENCY_LIMIT,
      async (
        target,
      ): Promise<{
        outcome: UpstreamFetchOutcome;
        diffItems: UpstreamModelDiffItem[];
      }> => {
        if (!target.baseUrl) {
          return {
            outcome: {
              id: target.id,
              name: target.name,
              status: 'error',
              model_count: 0,
              diff_count: 0,
              error: 'Channel base_url is empty',
            },
            diffItems: [],
          };
        }
        if (target.requiresBearerKey && !target.bearerKey) {
          return {
            outcome: {
              id: target.id,
              name: target.name,
              status: 'error',
              model_count: 0,
              diff_count: 0,
              error: 'OpenRouter /v1/models requires a channel Bearer API key',
            },
            diffItems: [],
          };
        }

        const joinedUrl = `${target.baseUrl.replace(/\/+$/, '')}/${target.endpoint.replace(/^\/+/, '')}`;
        const headers: Record<string, string> = {
          Accept: 'application/json',
        };
        if (target.bearerKey) {
          headers.Authorization = `Bearer ${target.bearerKey}`;
        }

        try {
          const bytes = await this.fetchWithTransportRetry(
            joinedUrl,
            headers,
            timeoutMs,
          );
          const parsedJson = JSON.parse(
            Buffer.from(bytes).toString('utf8'),
          ) as unknown;
          const {format, models} = parseUpstreamPricingPayload(
            parsedJson,
            target.endpoint,
            quotaPerUnit,
          );

          const diffItems: UpstreamModelDiffItem[] = [];
          for (const [modelName, ext] of models.entries()) {
            const localEff = localEffectiveByModel.get(modelName) ?? {};
            const builtinExpr =
              BUILTIN_BILLING_EXPR[modelName] ??
              BUILTIN_BILLING_EXPR[formatMatchingModelName(modelName)];
            const localIsTieredExpr =
              localEff['billing_setting.billing_mode'] === 'tiered_expr' ||
              (localEff['billing_setting.billing_mode'] === undefined &&
                Boolean(builtinExpr));

            const diffs: UpstreamPricingFieldDiff[] = [];
            const suggested: PricingValues = {};

            // `tiered_expr` suppresses legacy numeric diffs (`ROADMAP.md:308`)!
            let suppressedByTieredExpr = false;
            if (localIsTieredExpr && ext.billing_mode !== 'tiered_expr') {
              suppressedByTieredExpr = true;
            } else if (ext.billing_mode === 'tiered_expr' && ext.billing_expr) {
              suggested['billing_setting.billing_mode'] = 'tiered_expr';
              suggested['billing_setting.billing_expr'] = ext.billing_expr;
              if (
                localEff['billing_setting.billing_mode'] !== 'tiered_expr' ||
                localEff['billing_setting.billing_expr'] !== ext.billing_expr
              ) {
                diffs.push({
                  field: 'billing_setting.billing_expr',
                  local_value: localEff['billing_setting.billing_expr'] ?? null,
                  upstream_value: ext.billing_expr,
                });
              }
            } else {
              const numericPairs: Array<[string, number | undefined]> = [
                ['ModelPrice', ext.model_price],
                ['ModelRatio', ext.model_ratio],
                ['CompletionRatio', ext.completion_ratio],
                ['CacheRatio', ext.cache_ratio],
                ['CreateCacheRatio', ext.create_cache_ratio],
                ['ImageRatio', ext.image_ratio],
                ['AudioRatio', ext.audio_ratio],
                ['AudioCompletionRatio', ext.audio_completion_ratio],
              ];

              suggested['billing_setting.billing_mode'] = 'ratio';
              for (const [field, upVal] of numericPairs) {
                if (upVal === undefined) {
                  continue;
                }
                suggested[field] = upVal;
                const localVal = localEff[field];
                const same =
                  typeof localVal === 'number' &&
                  Math.abs(localVal - upVal) <= 1e-9;
                if (!same) {
                  diffs.push({
                    field,
                    local_value: localVal ?? null,
                    upstream_value: upVal,
                  });
                }
              }
            }

            if (diffs.length > 0 || suppressedByTieredExpr) {
              diffItems.push({
                model_name: modelName,
                upstream_id: target.id,
                upstream_name: target.name,
                format,
                low_confidence: ext.low_confidence,
                confidence: ext.low_confidence ? 'low' : 'high',
                suppressed_by_tiered_expr: suppressedByTieredExpr,
                diffs,
                suggested_pricing: suggested,
              });
            }
          }

          const activeDiffCount = diffItems.filter(
            (d) => d.diffs.length > 0,
          ).length;

          return {
            outcome: {
              id: target.id,
              name: target.name,
              status: 'success',
              format,
              model_count: models.size,
              diff_count: activeDiffCount,
            },
            diffItems,
          };
        } catch (err) {
          return {
            outcome: {
              id: target.id,
              name: target.name,
              status: 'error',
              model_count: 0,
              diff_count: 0,
              error: err instanceof Error ? err.message : String(err),
            },
            diffItems: [],
          };
        }
      },
    );

    const allItems: UpstreamModelDiffItem[] = [];
    const differences: Record<
      string,
      Record<string, {local: unknown; upstreams: Record<string, unknown>}>
    > = {};

    for (const res of perTargetResults) {
      for (const item of res.diffItems) {
        allItems.push(item);
        if (item.diffs.length === 0) {
          continue;
        }
        const byField =
          differences[item.model_name] ?? (differences[item.model_name] = {});
        for (const d of item.diffs) {
          const entry =
            byField[d.field] ??
            (byField[d.field] = {
              local: d.local_value,
              upstreams: {},
            });
          entry.upstreams[item.upstream_name] = d.upstream_value;
        }
      }
    }

    return {
      differences,
      items: allItems,
      test_results: perTargetResults.map((r) => r.outcome),
    };
  }
}
