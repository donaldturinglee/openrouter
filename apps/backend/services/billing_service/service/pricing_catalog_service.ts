import * as crypto from 'node:crypto';
import {sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {ChannelType} from '../../channel_service/domain/channel.js';
import {
  resolveModelMetadataByPrecedence,
  type ModelMetaRow,
} from '../../channel_service/domain/model_meta.js';
import {listEnabledAbilitiesWithChannels} from '../../channel_service/repository/ability_repository.js';
import {listAllActiveModelsMeta} from '../../channel_service/repository/model_meta_repository.js';
import {listAllActiveVendors} from '../../channel_service/repository/vendor_repository.js';
import {TASK_DRIVERS} from '../../task_service/service/task_drivers.js';
import {options} from '../../system_service/domain/option.js';
import {
  BUILTIN_BILLING_EXPR,
  DEFAULT_PRICES,
  PRICE_KEYS,
  supportedBillingModes,
} from '../../system_service/service/default_pricing.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  getQuotaPerUnit,
  resolveModelPricing,
  resolveBillingModelName,
  resolvePricingValues,
} from './pricing_engine.js';
import {
  compileTieredExpr,
  convertExprCostToQuotaChecked,
  evaluateTieredExpr,
  exprUsedUsageKeys,
  exprUsedVars,
  exprUsesChatQuantities,
  resolveAutoExcludedTokenParams,
  smokeTestTieredExpr,
  type RawUsageForAutoExclusion,
  type TieredRequestContext,
  type TieredTokenParams,
} from './tiered_expr_runtime.js';

/** Exact 23 negative virtual vendor display IDs (`new-api/model/pricing_default.go`). */
export const DEFAULT_VENDOR_DISPLAY_IDS: Readonly<Record<string, number>> = {
  '360': -1001,
  Anthropic: -1002,
  Cloudflare: -1003,
  Cohere: -1004,
  DeepSeek: -1005,
  Google: -1006,
  Jina: -1007,
  Meta: -1008,
  MiniMax: -1009,
  Mistral: -1010,
  Moonshot: -1011,
  OpenAI: -1012,
  Vidu: -1013,
  xAI: -1014,
  即梦: -1015,
  字节跳动: -1016,
  快手: -1017,
  智谱: -1018,
  百度: -1019,
  腾讯: -1020,
  讯飞: -1021,
  阿里巴巴: -1022,
  零一万物: -1023,
};

const DEFAULT_VENDOR_RULES: Readonly<Record<string, string>> = {
  gpt: 'OpenAI',
  'dall-e': 'OpenAI',
  whisper: 'OpenAI',
  o1: 'OpenAI',
  o3: 'OpenAI',
  claude: 'Anthropic',
  gemini: 'Google',
  moonshot: 'Moonshot',
  kimi: 'Moonshot',
  chatglm: '智谱',
  'glm-': '智谱',
  qwen: '阿里巴巴',
  deepseek: 'DeepSeek',
  abab: 'MiniMax',
  minimax: 'MiniMax',
  ernie: '百度',
  spark: '讯飞',
  hunyuan: '腾讯',
  command: 'Cohere',
  '@cf/': 'Cloudflare',
  '360': '360',
  yi: '零一万物',
  jina: 'Jina',
  mistral: 'Mistral',
  grok: 'xAI',
  llama: 'Meta',
  doubao: '字节跳动',
  kling: '快手',
  jimeng: '即梦',
  vidu: 'Vidu',
};

const DEFAULT_VENDOR_ICONS: Readonly<Record<string, string>> = {
  OpenAI: 'OpenAI',
  Anthropic: 'Claude.Color',
  Google: 'Gemini.Color',
  Moonshot: 'Moonshot',
  智谱: 'Zhipu.Color',
  阿里巴巴: 'Qwen.Color',
  DeepSeek: 'DeepSeek.Color',
  MiniMax: 'Minimax.Color',
  百度: 'Wenxin.Color',
  讯飞: 'Spark.Color',
  腾讯: 'Hunyuan.Color',
  Cohere: 'Cohere.Color',
  Cloudflare: 'Cloudflare.Color',
  '360': 'Ai360.Color',
  零一万物: 'Yi.Color',
  Jina: 'Jina',
  Mistral: 'Mistral.Color',
  xAI: 'XAI',
  Meta: 'Ollama',
  字节跳动: 'Doubao.Color',
  快手: 'Kling.Color',
  即梦: 'Jimeng.Color',
  Vidu: 'Vidu',
  微软: 'AzureAI',
  Microsoft: 'AzureAI',
  Azure: 'AzureAI',
};

/** Endpoint descriptor exposed in `GET /api/pricing` (`common.EndpointInfo`). */
export interface EndpointInfo {
  readonly path: string;
  readonly method: string;
}

const DEFAULT_ENDPOINT_INFO: Readonly<Record<string, EndpointInfo>> = {
  openai: {path: '/v1/chat/completions', method: 'POST'},
  'openai-decisions': {path: '/v1/decisions', method: 'POST'},
  'openai-response': {path: '/v1/responses', method: 'POST'},
  'openai-response-compact': {path: '/v1/responses/compact', method: 'POST'},
  anthropic: {path: '/v1/messages', method: 'POST'},
  gemini: {path: '/v1beta/models/{model}:generateContent', method: 'POST'},
  embeddings: {path: '/v1/embeddings', method: 'POST'},
  'jina-rerank': {path: '/v1/rerank', method: 'POST'},
  'image-generation': {path: '/v1/images/generations', method: 'POST'},
  'openai-video': {path: '/v1/videos', method: 'POST'},
};

/** Vendor entry returned by `GET /api/pricing` (`model.PricingVendor`). */
export interface PricingVendorDto {
  readonly id: number;
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
}

/** Model pricing entry returned by `GET /api/pricing` (`model.Pricing`). */
export interface PricingItemDto {
  readonly model_name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly tags?: string;
  readonly vendor_id?: number;
  readonly quota_type: number;
  readonly model_price: number;
  readonly owner_by: string;
  readonly input_price?: number;
  readonly output_price?: number;
  readonly cached_input_price?: number;
  readonly cache_write_price?: number;
  readonly cache_write_1h_price?: number;
  readonly cache_write_12h_price?: number;
  readonly image_input_price?: number;
  readonly audio_input_price?: number;
  readonly audio_output_price?: number;
  readonly supported_endpoint_types: string[];
  readonly billing_mode?: string;
  readonly billing_expr?: string;
  readonly pricing_version?: string;
}

/** Response envelope for `GET /api/pricing`. */
export interface PricingCatalogResponse {
  readonly success: true;
  readonly data: PricingItemDto[];
  readonly vendors: PricingVendorDto[];
  readonly supported_endpoint: Record<string, EndpointInfo>;
  readonly pricing_version: string;
}

/** Editable per-model pricing map (`model.PricingValues`). */
export type PricingValues = Record<string, unknown>;

/** Optimistic-locked per-model pricing change (`model.ModelPricingChange`). */
export interface ModelPricingChange {
  readonly model_name: string;
  readonly expected_version: string;
  readonly pricing: PricingValues;
  readonly reset?: boolean;
}

export interface ModelPricingDescription {
  readonly effective: PricingValues;
}

/** Snapshot entry returned by `GET /api/option/model_pricing`. */
export interface ModelPricingEntry extends ModelPricingDescription {
  readonly model_name: string;
  readonly version: string;
  readonly configured: PricingValues;
}

/** Snapshot returned by `GET /api/option/model_pricing`. */
export interface ModelPricingSnapshot {
  readonly entries: ModelPricingEntry[];
  readonly options: Record<string, string>;
  readonly empty_version: string;
}

/** Issue entry returned by `GET /api/option/model_pricing/issues`. */
export interface ModelPricingIssue {
  readonly model_name: string;
  readonly driver_key: string;
  readonly driver_name: string;
  readonly reason: 'unconfigured' | 'incompatible' | 'stale';
}

/** Live billing simulation output returned by `POST /api/option/model_pricing/simulate`. */
export interface ModelPricingSimulationResult {
  readonly expression: string;
  readonly excluded_tokens: TieredTokenParams;
  readonly raw_cost: number;
  readonly matched_tier: string;
  readonly billing_unit: 'token' | 'request';
  readonly fixed_price?: number;
  readonly image_count?: number;
  readonly quota: number;
}

/** Sentinel error thrown when `expected_version` does not match current SHA-256 version (`409 Conflict`). */
export class ModelPricingConflictError extends Error {
  constructor(message = 'model pricing changed; reload before saving') {
    super(message);
    this.name = 'ModelPricingConflictError';
  }
}

/** Ordered option keys locked and updated by `UpdateModelPricing` (`modelPricingOptionKeys`). */
export const MODEL_PRICING_OPTION_KEYS = [
  ...PRICE_KEYS,
  'billing_setting.billing_expr',
  'billing_setting.billing_mode',
  'billing_setting.task_billing_expr',
] as const;

const PRICING_CACHE_TTL_MS = 60_000;

function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJsonStringify(record[k])}`,
    );
    return `{${pairs.join(',')}}`;
  }
  return 'null';
}

/**
 * Computes the canonical SHA-256 hex version digest of a model's `PricingValues`,
 * matching Go's sorted-key `encoding/json.Marshal` + `sha256.Sum256`.
 */
export function computeModelPricingVersion(values: PricingValues): string {
  const canonical = canonicalJsonStringify(values);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isImageGenerationModelName(modelName: string): boolean {
  const lower = modelName.toLowerCase();
  return (
    lower.includes('dall-e') ||
    lower.includes('gpt-image') ||
    lower.includes('imagen') ||
    lower.includes('flux') ||
    lower.includes('midjourney') ||
    lower.includes('stable-diffusion') ||
    lower.includes('ideogram') ||
    lower.includes('recraft')
  );
}

function inferEndpointTypesForChannel(
  channelType: number,
  modelName: string,
): string[] {
  const lower = modelName.toLowerCase();
  let endpoints: string[];
  switch (channelType) {
    case ChannelType.Jina:
      endpoints = ['jina-rerank'];
      break;
    case ChannelType.Aws:
    case ChannelType.Anthropic:
      endpoints = ['anthropic', 'openai'];
      break;
    case ChannelType.VertexAi:
    case ChannelType.Gemini:
      endpoints = ['gemini', 'openai'];
      break;
    case ChannelType.OpenRouter:
      endpoints = ['openai'];
      break;
    case ChannelType.Xai:
      endpoints = ['openai', 'openai-response'];
      break;
    case ChannelType.DeepSeek:
      endpoints = ['openai', 'openai-response', 'anthropic'];
      break;
    case ChannelType.Sora:
      endpoints = ['openai-video'];
      break;
    default:
      endpoints = lower.includes('embedding')
        ? ['embeddings', 'openai']
        : ['openai'];
      break;
  }
  if (channelType === ChannelType.OpenAI && lower === 'gpt-6-luna') {
    endpoints.push('openai-response', 'openai-decisions');
  }
  if (
    isImageGenerationModelName(modelName) &&
    !endpoints.includes('image-generation')
  ) {
    endpoints = ['image-generation', ...endpoints];
  }
  return endpoints;
}

function buildDefaultPricingMaps() {
  const maps: Record<string, Record<string, unknown>> = {};
  for (const key of MODEL_PRICING_OPTION_KEYS) maps[key] = {};
  for (const key of PRICE_KEYS) maps[key] = {...DEFAULT_PRICES[key]};
  return maps;
}

function splitTaskBillingExprKey(rawKey: string): {
  driver: string;
  model: string;
  ok: boolean;
} {
  const idx = rawKey.indexOf('::');
  if (idx <= 0) {
    return {driver: '', model: '', ok: false};
  }
  const driver = rawKey.slice(0, idx).trim();
  const model = rawKey.slice(idx + 2).trim();
  if (!driver || !model || !/^[a-z0-9][a-z0-9._-]*$/i.test(driver)) {
    return {driver: '', model: '', ok: false};
  }
  return {driver, model, ok: true};
}

function extractModelPricingValues(
  values: Record<string, Record<string, unknown>>,
  modelName: string,
): PricingValues {
  const out: PricingValues = {};
  for (const key of MODEL_PRICING_OPTION_KEYS) {
    if (key === 'billing_setting.task_billing_expr') {
      const variants: Record<string, unknown> = {};
      for (const [variantKey, expr] of Object.entries(values[key] ?? {})) {
        const split = splitTaskBillingExprKey(variantKey);
        if (split.ok && split.model === modelName) {
          variants[split.driver] = expr;
        }
      }
      if (Object.keys(variants).length > 0) {
        out[key] = variants;
      }
      continue;
    }
    const mapForKey = values[key] ?? {};
    if (Object.prototype.hasOwnProperty.call(mapForKey, modelName)) {
      out[key] = mapForKey[modelName];
    }
  }
  return out;
}

function replaceModelPricingInMaps(
  values: Record<string, Record<string, unknown>>,
  modelName: string,
  draft: PricingValues,
): void {
  for (const key of MODEL_PRICING_OPTION_KEYS) {
    const mapForKey = values[key] ?? (values[key] = {});
    if (key === 'billing_setting.task_billing_expr') {
      for (const variantKey of Object.keys(mapForKey)) {
        const split = splitTaskBillingExprKey(variantKey);
        if (split.ok && split.model === modelName) {
          delete mapForKey[variantKey];
        }
      }
      const variants = draft[key];
      if (
        variants &&
        typeof variants === 'object' &&
        !Array.isArray(variants)
      ) {
        for (const [driverKey, expr] of Object.entries(
          variants as Record<string, unknown>,
        )) {
          mapForKey[`${driverKey}::${modelName}`] = expr;
        }
      }
      continue;
    }
    delete mapForKey[modelName];
    if (
      Object.prototype.hasOwnProperty.call(draft, key) &&
      draft[key] !== undefined
    ) {
      mapForKey[modelName] = draft[key];
    }
  }
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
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

interface CachedPricingCatalog {
  readonly items: PricingItemDto[];
  readonly vendors: PricingVendorDto[];
  readonly supportedEndpoints: Record<string, EndpointInfo>;
  readonly expiresAtMs: number;
}

/** Dependencies for `PricingCatalogService`. */
export interface PricingCatalogServiceDeps {
  readonly db: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly nowMs?: () => number;
  readonly onLog?: (line: string) => void;
}

/** Model catalog and versioned pricing settings. */
export class PricingCatalogService {
  private readonly nowMs: () => number;
  private pricingCache: CachedPricingCatalog | null = null;
  private readonly pricingRefreshMutex = new AsyncMutex();
  private readonly modelPricingMutationMutex = new AsyncMutex();

  constructor(private readonly deps: PricingCatalogServiceDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    deps.optionCenter.onChange(() => {
      this.invalidateCaches();
    });
  }

  invalidateCaches(): void {
    this.pricingCache = null;
  }

  private async ensurePricingCache(): Promise<CachedPricingCatalog> {
    const now = this.nowMs();
    if (
      this.pricingCache !== null &&
      now < this.pricingCache.expiresAtMs &&
      this.pricingCache.items.length > 0
    ) {
      return this.pricingCache;
    }

    return this.pricingRefreshMutex.runExclusive(async () => {
      const recheckNow = this.nowMs();
      if (
        this.pricingCache !== null &&
        recheckNow < this.pricingCache.expiresAtMs &&
        this.pricingCache.items.length > 0
      ) {
        return this.pricingCache;
      }
      const rebuilt = await this.rebuildPricingCatalog();
      this.pricingCache = rebuilt;
      return rebuilt;
    });
  }

  private async rebuildPricingCatalog(): Promise<CachedPricingCatalog> {
    const {db} = this.deps;
    const enabledAbilities = await listEnabledAbilitiesWithChannels(db);
    const allMeta = await listAllActiveModelsMeta(db);
    const allVendors = await listAllActiveVendors(db);

    const abilityModels = Array.from(
      new Set(enabledAbilities.map((a) => a.model)),
    );
    const resolvedMeta = resolveModelMetadataByPrecedence(
      allMeta,
      abilityModels,
    );

    const vendorMap = new Map<number, PricingVendorDto>();
    for (const v of allVendors) {
      if (v.status === 1) {
        vendorMap.set(v.id, {
          id: v.id,
          name: v.name,
          description: v.description || undefined,
          icon: v.icon || undefined,
        });
      }
    }

    const sortedPatterns = Object.keys(DEFAULT_VENDOR_RULES).sort((a, b) =>
      b.length !== a.length ? b.length - a.length : a.localeCompare(b),
    );

    const getOrCreateDisplayVendor = (vendorName: string): number => {
      for (const [id, existing] of vendorMap.entries()) {
        if (existing.name.toLowerCase() === vendorName.toLowerCase()) {
          return id;
        }
      }
      const virtualId = DEFAULT_VENDOR_DISPLAY_IDS[vendorName] ?? 0;
      if (virtualId === 0) {
        return 0;
      }
      vendorMap.set(virtualId, {
        id: virtualId,
        name: vendorName,
        icon: DEFAULT_VENDOR_ICONS[vendorName] || undefined,
      });
      return virtualId;
    };

    const effectiveMetaByModel = new Map<
      string,
      Pick<
        ModelMetaRow,
        'description' | 'icon' | 'tags' | 'vendorId' | 'status' | 'endpoints'
      >
    >();
    for (const modelName of abilityModels) {
      const matched = resolvedMeta.get(modelName);
      if (matched) {
        effectiveMetaByModel.set(modelName, matched);
        continue;
      }
      let vendorId = 0;
      const lower = modelName.toLowerCase();
      for (const pattern of sortedPatterns) {
        if (lower.includes(pattern)) {
          vendorId = getOrCreateDisplayVendor(DEFAULT_VENDOR_RULES[pattern]!);
          break;
        }
      }
      effectiveMetaByModel.set(modelName, {
        description: '',
        icon: '',
        tags: '',
        vendorId,
        status: 1,
        endpoints: '',
      });
    }

    const modelEndpointsMap = new Map<string, string[]>();
    for (const ability of enabledAbilities) {
      const endpoints = modelEndpointsMap.get(ability.model) ?? [];
      for (const ep of inferEndpointTypesForChannel(
        ability.channelType,
        ability.model,
      )) {
        if (!endpoints.includes(ep)) {
          endpoints.push(ep);
        }
      }
      modelEndpointsMap.set(ability.model, endpoints);
    }

    const supportedEndpoints: Record<string, EndpointInfo> = {};
    for (const endpoints of modelEndpointsMap.values()) {
      for (const ep of endpoints) {
        if (DEFAULT_ENDPOINT_INFO[ep] && !supportedEndpoints[ep]) {
          supportedEndpoints[ep] = DEFAULT_ENDPOINT_INFO[ep]!;
        }
      }
    }

    for (const [modelName, meta] of effectiveMetaByModel.entries()) {
      const rawEp = meta.endpoints.trim();
      if (!rawEp) {
        continue;
      }
      try {
        const parsed = JSON.parse(rawEp) as unknown;
        const list = modelEndpointsMap.get(modelName) ?? [];
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item.trim() !== '') {
              const epKey = item.trim();
              if (!list.includes(epKey)) {
                list.push(epKey);
              }
              if (DEFAULT_ENDPOINT_INFO[epKey] && !supportedEndpoints[epKey]) {
                supportedEndpoints[epKey] = DEFAULT_ENDPOINT_INFO[epKey]!;
              }
            }
          }
        } else if (parsed && typeof parsed === 'object') {
          for (const [epKey, epVal] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            if (typeof epVal === 'string') {
              if (!list.includes(epKey)) {
                list.push(epKey);
              }
              supportedEndpoints[epKey] = {path: epVal, method: 'POST'};
            } else if (
              epVal &&
              typeof epVal === 'object' &&
              !Array.isArray(epVal)
            ) {
              const obj = epVal as {path?: unknown; method?: unknown};
              if (!list.includes(epKey)) {
                list.push(epKey);
              }
              supportedEndpoints[epKey] = {
                path: typeof obj.path === 'string' ? obj.path : '',
                method:
                  typeof obj.method === 'string'
                    ? obj.method.toUpperCase()
                    : 'POST',
              };
            }
          }
        }
        modelEndpointsMap.set(modelName, list);
      } catch {
        // Ignore non-JSON endpoint metadata
      }
    }

    const items: PricingItemDto[] = [];
    for (const modelName of modelEndpointsMap.keys()) {
      const meta = effectiveMetaByModel.get(modelName);
      if (meta && meta.status !== 1) {
        continue;
      }

      const {optionCenter} = this.deps;
      const resolved = resolveModelPricing(
        resolveBillingModelName(modelName, optionCenter),
        optionCenter,
      );
      const prices =
        resolved.mode === 'unit_price' ? resolved.prices : undefined;

      const vendorOwner =
        meta?.vendorId && vendorMap.has(meta.vendorId)
          ? (vendorMap.get(meta.vendorId)?.name ?? '')
          : '';

      items.push({
        model_name: modelName,
        ...(meta?.description ? {description: meta.description} : {}),
        ...(meta?.icon ? {icon: meta.icon} : {}),
        ...(meta?.tags ? {tags: meta.tags} : {}),
        ...(meta?.vendorId ? {vendor_id: meta.vendorId} : {}),
        quota_type: resolved.mode === 'fixed_price' ? 1 : 0,
        model_price: resolved.mode === 'fixed_price' ? resolved.modelPrice : 0,
        owner_by: vendorOwner,
        billing_mode: resolved.mode,
        ...(resolved.mode === 'tiered_expr'
          ? {billing_expr: resolved.expr}
          : {}),
        supported_endpoint_types: modelEndpointsMap.get(modelName) ?? [],
        ...(prices?.InputPrice !== undefined
          ? {input_price: prices.InputPrice}
          : {}),
        ...(prices?.OutputPrice !== undefined
          ? {output_price: prices.OutputPrice}
          : {}),
        ...(prices?.CachedInputPrice !== undefined
          ? {cached_input_price: prices.CachedInputPrice}
          : {}),
        ...(prices?.CacheWritePrice !== undefined
          ? {cache_write_price: prices.CacheWritePrice}
          : {}),
        ...(prices?.CacheWrite1hPrice !== undefined
          ? {cache_write_1h_price: prices.CacheWrite1hPrice}
          : {}),
        ...(prices?.CacheWrite12hPrice !== undefined
          ? {cache_write_12h_price: prices.CacheWrite12hPrice}
          : {}),
        ...(prices?.ImageInputPrice !== undefined
          ? {image_input_price: prices.ImageInputPrice}
          : {}),
        ...(prices?.AudioInputPrice !== undefined
          ? {audio_input_price: prices.AudioInputPrice}
          : {}),
        ...(prices?.AudioOutputPrice !== undefined
          ? {audio_output_price: prices.AudioOutputPrice}
          : {}),
      });
    }

    if (items.length > 0) {
      items[0] = {
        ...items[0]!,
        pricing_version:
          '5a90f2b86c08bd983a9a2e6d66c255f4eaef9c4bc934386d2b6ae84ef0ff1f1f',
      };
    }

    const vendors = Array.from(vendorMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    return {
      items,
      vendors,
      supportedEndpoints,
      expiresAtMs: this.nowMs() + PRICING_CACHE_TTL_MS,
    };
  }

  async getPricingResponse(): Promise<PricingCatalogResponse> {
    const cached = await this.ensurePricingCache();
    return {
      success: true,
      data: cached.items,
      vendors: cached.vendors,
      supported_endpoint: {...cached.supportedEndpoints},
      pricing_version: 'a42d372ccf0b5dd13ecf71203521f9d2',
    };
  }

  private async readModelPricingMapsFromDb(
    executor: Pick<DatabaseClient, 'execute'> = this.deps.db,
    forUpdate = false,
  ): Promise<{
    values: Record<string, Record<string, unknown>>;
  }> {
    const keyListSql = sql.join(
      MODEL_PRICING_OPTION_KEYS.map((k) => sql`${k}`),
      sql`, `,
    );
    const lockClause = forUpdate ? sql` FOR UPDATE` : sql``;
    const rawResult = await executor.execute(
      sql`SELECT key, value FROM options WHERE key IN (${keyListSql})${lockClause}`,
    );
    const rows = (
      Array.isArray(rawResult)
        ? rawResult
        : ((rawResult as {rows?: unknown[]}).rows ?? [])
    ) as Array<{key: string; value: string}>;

    const values = buildDefaultPricingMaps();
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch (err) {
        throw new Error(
          `${row.key}: ${err instanceof Error ? err.message : 'invalid JSON'}`,
          {cause: err},
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${row.key} must be a JSON object`);
      }
      const parsedMap = parsed as Record<string, unknown>;
      values[row.key] =
        row.key === 'billing_setting.billing_mode'
          ? supportedBillingModes(parsedMap)
          : parsedMap;
    }

    return {values};
  }

  private computeEffectiveModelPricing(
    values: Record<string, Record<string, unknown>>,
    modelName: string,
  ): PricingValues {
    const result = extractModelPricingValues(values, modelName);
    const pricing = resolvePricingValues(modelName, (key, name) => {
      const map = values[key];
      return map && Object.hasOwn(map, name) ? map[name] : undefined;
    });
    if (pricing.mode === 'tiered_expr') {
      result['billing_setting.billing_mode'] = 'tiered_expr';
      result['billing_setting.billing_expr'] = pricing.expr;
    } else if (pricing.mode === 'fixed_price')
      result.ModelPrice = pricing.modelPrice;
    else if (pricing.mode === 'unit_price')
      Object.assign(result, pricing.prices);
    return result;
  }

  private validateModelPricingDraft(
    modelName: string,
    draft: PricingValues,
    previous: PricingValues,
  ): void {
    if (modelName.trim() === '') {
      throw new Error('model name is required');
    }

    const allowedKeys = new Set<string>(MODEL_PRICING_OPTION_KEYS);
    for (const [key, value] of Object.entries(draft)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`unsupported pricing field: ${key}`);
      }
      if (key === 'billing_setting.task_billing_expr') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error(
            'task billing expressions must map task drivers to expressions',
          );
        }
        for (const [driverKey, expr] of Object.entries(
          value as Record<string, unknown>,
        )) {
          if (!TASK_DRIVERS.has(driverKey)) {
            throw new Error(`Unknown task driver ${driverKey}`);
          }
          if (typeof expr !== 'string' || expr.trim() === '') {
            throw new Error(
              `model ${modelName}: driver ${driverKey}: billing expression is required`,
            );
          }
          compileTieredExpr(expr);
        }
        continue;
      }
      if (key === 'billing_setting.billing_mode') {
        if (value !== 'unit_price' && value !== 'tiered_expr') {
          throw new Error('invalid billing mode');
        }
        continue;
      }
      if (key === 'billing_setting.billing_expr') {
        if (typeof value !== 'string' || value.trim() === '') {
          throw new Error('billing expression is required');
        }
        compileTieredExpr(value);
        const unchanged = previous[key] === value;
        if (
          !unchanged &&
          exprUsedVars(value).has('u') &&
          exprUsesChatQuantities(value)
        ) {
          throw new Error(
            `model ${modelName}: an expression cannot read both u() usage facts and chat request quantities such as token counts or image_count`,
          );
        }
        if (!unchanged || exprUsedUsageKeys(value).size === 0) {
          smokeTestTieredExpr(value);
        }
        continue;
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(`${key} must be a finite, non-negative number`);
      }
    }
    if (draft['billing_setting.billing_mode'] !== 'tiered_expr') {
      const hasTokenPrices =
        draft['billing_setting.billing_mode'] === 'unit_price' ||
        PRICE_KEYS.some(
          (key) => key !== 'ModelPrice' && draft[key] !== undefined,
        );
      if (
        hasTokenPrices &&
        (draft.InputPrice === undefined || draft.OutputPrice === undefined)
      ) {
        throw new Error(
          'InputPrice and OutputPrice are required for token pricing',
        );
      }
      if (hasTokenPrices && draft.ModelPrice !== undefined)
        throw new Error('Choose either token or per-request pricing');
    }
    if (draft['billing_setting.billing_mode'] === 'tiered_expr') {
      if (
        !Object.prototype.hasOwnProperty.call(
          draft,
          'billing_setting.billing_expr',
        ) &&
        !Object.prototype.hasOwnProperty.call(BUILTIN_BILLING_EXPR, modelName)
      ) {
        throw new Error('billing expression is required');
      }
    }
  }

  /** Returns `GET /api/option/model_pricing` snapshot with SHA-256 `version` and `empty_version`. */
  async getModelPricingSnapshot(
    requestedModels?: readonly string[],
  ): Promise<ModelPricingSnapshot> {
    const {values} = await this.readModelPricingMapsFromDb();
    let names: string[];
    if (requestedModels && requestedModels.length > 0) {
      names = Array.from(
        new Set(requestedModels.filter((n) => n.trim() !== '')),
      );
    } else {
      const nameSet = new Set<string>();
      for (const [key, mapForKey] of Object.entries(values)) {
        for (const rawName of Object.keys(mapForKey)) {
          if (key === 'billing_setting.task_billing_expr') {
            const split = splitTaskBillingExprKey(rawName);
            if (split.ok) {
              nameSet.add(split.model);
            }
          } else {
            nameSet.add(rawName);
          }
        }
      }
      const abilities = await listEnabledAbilitiesWithChannels(this.deps.db);
      for (const ab of abilities) {
        if (
          Object.prototype.hasOwnProperty.call(BUILTIN_BILLING_EXPR, ab.model)
        ) {
          nameSet.add(ab.model);
        }
      }
      names = Array.from(nameSet);
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const entries: ModelPricingEntry[] = names.map((modelName) => {
      const configured = extractModelPricingValues(values, modelName);
      const effective = this.computeEffectiveModelPricing(values, modelName);
      return {
        model_name: modelName,
        version: computeModelPricingVersion(configured),
        configured,
        effective,
      };
    });

    const displayOptions: Record<string, Record<string, unknown>> = {};
    for (const key of MODEL_PRICING_OPTION_KEYS) {
      displayOptions[key] = {...(values[key] ?? {})};
    }
    for (const [builtinModel, builtinExpr] of Object.entries(
      BUILTIN_BILLING_EXPR,
    )) {
      if (!names.includes(builtinModel)) {
        continue;
      }
      const eff = this.computeEffectiveModelPricing(values, builtinModel);
      if (eff['billing_setting.billing_mode'] !== 'tiered_expr') {
        continue;
      }
      if (
        !Object.prototype.hasOwnProperty.call(
          displayOptions['billing_setting.billing_mode']!,
          builtinModel,
        )
      ) {
        displayOptions['billing_setting.billing_mode']![builtinModel] =
          'tiered_expr';
      }
      if (
        !Object.prototype.hasOwnProperty.call(
          displayOptions['billing_setting.billing_expr']!,
          builtinModel,
        )
      ) {
        displayOptions['billing_setting.billing_expr']![builtinModel] =
          builtinExpr;
      }
    }

    const serializedOptions: Record<string, string> = {};
    for (const key of MODEL_PRICING_OPTION_KEYS) {
      serializedOptions[key] = canonicalJsonStringify(displayOptions[key]);
    }

    return {
      entries,
      options: serializedOptions,
      empty_version: computeModelPricingVersion({}),
    };
  }

  /** Returns `GET /api/option/model_pricing/issues` (saved overrides for unknown task drivers). */
  async getModelPricingIssues(): Promise<ModelPricingIssue[]> {
    const {values} = await this.readModelPricingMapsFromDb();
    const driverMap = values['billing_setting.task_billing_expr'] ?? {};
    const issues: ModelPricingIssue[] = [];
    for (const variantKey of Object.keys(driverMap).sort()) {
      const split = splitTaskBillingExprKey(variantKey);
      if (!split.ok || TASK_DRIVERS.has(split.driver)) {
        continue;
      }
      issues.push({
        model_name: split.model,
        driver_key: split.driver,
        driver_name: split.driver,
        reason: 'stale',
      });
    }
    return issues;
  }

  /** Previews effective pricing without mutating DB (`POST /api/option/model_pricing/preview`). */
  async previewModelPricing(
    modelName: string,
    draft: PricingValues | null | undefined,
  ): Promise<ModelPricingDescription> {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
      throw new Error('pricing draft is required');
    }
    const {values} = await this.readModelPricingMapsFromDb();
    const previous = extractModelPricingValues(values, modelName);
    this.validateModelPricingDraft(modelName, draft, previous);
    replaceModelPricingInMaps(values, modelName, draft);
    const effective = this.computeEffectiveModelPricing(values, modelName);
    return {
      effective,
    };
  }

  /**
   * Simulates evaluating a `tiered_expr` against raw OpenAI/Claude usage and request parameters
   * (`POST /api/option/model_pricing/simulate`).
   */
  simulateModelPricing(params: {
    expression: string;
    usage: RawUsageForAutoExclusion;
    nowMs?: number;
    requestContext?: TieredRequestContext;
  }): ModelPricingSimulationResult {
    const expr = params.expression.trim();
    if (!expr) {
      throw new Error('billing expression is required');
    }
    compileTieredExpr(expr);
    const excluded = resolveAutoExcludedTokenParams(expr, params.usage);
    const evalOut = evaluateTieredExpr(
      expr,
      excluded,
      params.nowMs ?? this.nowMs(),
      params.requestContext,
    );
    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const converted = convertExprCostToQuotaChecked({
      rawCost: evalOut.rawCost,
      quotaPerUnit,
      mode: 'token',
    });

    return {
      expression: expr,
      excluded_tokens: excluded,
      raw_cost: evalOut.rawCost,
      matched_tier: evalOut.matchedTier,
      billing_unit: evalOut.billingUnit,
      ...(evalOut.fixedPrice !== undefined
        ? {fixed_price: evalOut.fixedPrice}
        : {}),
      ...(evalOut.imageCount !== undefined
        ? {image_count: evalOut.imageCount}
        : {}),
      quota: converted.quota,
    };
  }

  /**
   * Atomically validates and saves `ModelPricingChange[]` (`POST /api/option/model_pricing`),
   * locking `options` rows with `FOR UPDATE` and throwing `ModelPricingConflictError` (`409`) on version mismatch.
   */
  async updateModelPricing(
    changes: readonly ModelPricingChange[],
  ): Promise<string[]> {
    if (!Array.isArray(changes) || changes.length === 0) {
      throw new Error('select model pricing changes before saving');
    }
    const seen = new Set<string>();
    for (const change of changes) {
      if (!change || typeof change.model_name !== 'string') {
        throw new Error('model name is required');
      }
      if (seen.has(change.model_name)) {
        throw new Error('duplicate model pricing change');
      }
      seen.add(change.model_name);
      if (!change.expected_version || change.expected_version.trim() === '') {
        throw new ModelPricingConflictError();
      }
    }

    return this.modelPricingMutationMutex.runExclusive(async () => {
      let committedSerialized: Record<string, string> = {};

      await this.deps.db.transaction(async (tx) => {
        const defaults = buildDefaultPricingMaps();
        for (const key of MODEL_PRICING_OPTION_KEYS) {
          await tx
            .insert(options)
            .values({
              key,
              value: canonicalJsonStringify(defaults[key]),
            })
            .onConflictDoNothing();
        }

        const {values} = await this.readModelPricingMapsFromDb(tx, true);

        for (const change of changes) {
          const previous = extractModelPricingValues(values, change.model_name);
          const currentVersion = computeModelPricingVersion(previous);
          if (currentVersion !== change.expected_version) {
            throw new ModelPricingConflictError(
              `model pricing changed; reload before saving: ${change.model_name}`,
            );
          }

          const nextPricing = change.reset
            ? extractModelPricingValues(defaults, change.model_name)
            : (change.pricing ?? {});
          this.validateModelPricingDraft(
            change.model_name,
            nextPricing,
            previous,
          );
          replaceModelPricingInMaps(values, change.model_name, nextPricing);
        }

        const nextSerialized: Record<string, string> = {};
        for (const key of MODEL_PRICING_OPTION_KEYS) {
          const encoded = canonicalJsonStringify(values[key]);
          nextSerialized[key] = encoded;
          await tx
            .insert(options)
            .values({key, value: encoded})
            .onConflictDoUpdate({
              target: options.key,
              set: {value: encoded},
            });
        }
        committedSerialized = nextSerialized;
      });

      this.deps.optionCenter.applyCommittedOptionMapEntries(
        committedSerialized,
      );
      this.invalidateCaches();
      return changes.map((c) => c.model_name);
    });
  }
}
