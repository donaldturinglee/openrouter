import * as crypto from 'node:crypto';
import {Decimal} from 'decimal.js';
import {sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {ChannelType} from '../../channel_service/domain/channel.js';
import {
  modelMetaMatchesName,
  resolveModelMetadataByPrecedence,
  type ModelMetaRow,
} from '../../channel_service/domain/model_meta.js';
import {listEnabledAbilitiesWithChannels} from '../../channel_service/repository/ability_repository.js';
import {listAllActiveModelsMeta} from '../../channel_service/repository/model_meta_repository.js';
import {listAllActiveVendors} from '../../channel_service/repository/vendor_repository.js';
import {
  getGroupRatioMap,
  getUserAutoGroups,
  getUserUsableGroups,
} from '../../channel_service/service/channel_select_service.js';
import {options} from '../../system_service/domain/option.js';
import {
  BUILTIN_BILLING_EXPR,
  DEFAULT_AUDIO_COMPLETION_RATIO,
  DEFAULT_AUDIO_RATIO,
  DEFAULT_CACHE_RATIO,
  DEFAULT_COMPLETION_RATIO,
  DEFAULT_CREATE_CACHE_RATIO,
  DEFAULT_IMAGE_RATIO,
  DEFAULT_MODEL_PRICE,
  DEFAULT_MODEL_RATIO,
  formatMatchingModelName,
  resolveCompletionRatioInfo,
} from '../../system_service/service/default_ratios.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  CLAUDE_CACHE_CREATION_1H_MULTIPLIER,
  OPENAI_CACHE_CREATION_12H_MULTIPLIER,
} from '../domain/quota_math.js';
import {getGroupGroupRatio, getQuotaPerUnit} from './pricing_engine.js';
import {
  compileTieredExpr,
  convertExprCostToQuotaChecked,
  evaluateTieredExpr,
  exprUsedUsageKeys,
  exprUsedVars,
  exprUsesChatQuantities,
  exprUsesFixedPricing,
  resolveAutoExcludedTokenParams,
  smokeTestTieredExpr,
  type RawUsageForAutoExclusion,
  type RequestRuleTrace,
  type TieredRequestContext,
  type TieredTokenParams,
} from './tiered_expr_runtime.js';
import {getGeminiInputAudioPricePerMillionTokens} from './tool_pricing.js';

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
  readonly model_ratio: number;
  readonly model_price: number;
  readonly owner_by: string;
  readonly completion_ratio: number;
  readonly cache_ratio?: number;
  readonly create_cache_ratio?: number;
  readonly image_ratio?: number;
  readonly audio_ratio?: number;
  readonly audio_completion_ratio?: number;
  readonly enable_groups: string[];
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
  readonly group_ratio: Record<string, number>;
  readonly usable_group: Record<string, string>;
  readonly supported_endpoint: Record<string, EndpointInfo>;
  readonly auto_groups: string[];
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

/** Cache write mode label (`model.CacheWriteMode`). */
export type CacheWriteMode = 'none' | 'standard' | 'claude_ttl' | 'openai_ttl';

/** Display-only legacy billing metadata (`model.LegacyBillingDetails`). */
export interface LegacyBillingDetails {
  audio_input_price?: number;
  audio_output_price?: number;
  image_count?: boolean;
  request_rules?: Array<{condition: string; multiplier: number}>;
  audio_text_branches?: boolean;
}

/** Shared description returned by preview, convert, and snapshot (`model.ModelPricingDescription`). */
export interface ModelPricingDescription {
  readonly effective?: PricingValues;
  readonly cache_write_mode?: CacheWriteMode;
  readonly billing_details: LegacyBillingDetails;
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
  readonly plugin_key: string;
  readonly plugin_name: string;
  readonly reason: 'unconfigured' | 'incompatible' | 'stale';
}

/** Conversion preview returned by `POST /api/option/model_pricing/convert`. */
export interface ModelPricingConversion extends ModelPricingDescription {
  readonly expression?: string;
  readonly unsupported_reason?: string;
  readonly differences: string[];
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
  readonly request_rules: RequestRuleTrace[];
  readonly quota_before_group: number;
  readonly quota_after_group: number;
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
  'AudioCompletionRatio',
  'AudioRatio',
  'CacheRatio',
  'CompletionRatio',
  'CreateCacheRatio',
  'ImageRatio',
  'ModelPrice',
  'ModelRatio',
  'billing_setting.billing_expr',
  'billing_setting.billing_mode',
  'billing_setting.plugin_billing_expr',
] as const;

const PRICING_CACHE_TTL_MS = 60_000;
const EXPOSED_RATIO_CACHE_TTL_MS = 30_000;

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
  if (
    isImageGenerationModelName(modelName) &&
    !endpoints.includes('image-generation')
  ) {
    endpoints = ['image-generation', ...endpoints];
  }
  return endpoints;
}

function parseNumberMap(raw: string): Record<string, number> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // Ignore malformed JSON
  }
  return {};
}

function parseStringMap(raw: string): Record<string, string> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // Ignore malformed JSON
  }
  return {};
}

function buildDefaultPricingMaps(): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const key of MODEL_PRICING_OPTION_KEYS) {
    result[key] = {};
  }
  const seeds: Array<[string, Readonly<Record<string, number>>]> = [
    ['ModelPrice', DEFAULT_MODEL_PRICE],
    ['ModelRatio', DEFAULT_MODEL_RATIO],
    ['CompletionRatio', DEFAULT_COMPLETION_RATIO],
    ['CacheRatio', DEFAULT_CACHE_RATIO],
    ['CreateCacheRatio', DEFAULT_CREATE_CACHE_RATIO],
    ['ImageRatio', DEFAULT_IMAGE_RATIO],
    ['AudioRatio', DEFAULT_AUDIO_RATIO],
    ['AudioCompletionRatio', DEFAULT_AUDIO_COMPLETION_RATIO],
  ];
  for (const [key, map] of seeds) {
    result[key] = {...map};
  }
  return result;
}

function splitPluginBillingExprKey(rawKey: string): {
  plugin: string;
  model: string;
  ok: boolean;
} {
  const idx = rawKey.indexOf('::');
  if (idx <= 0) {
    return {plugin: '', model: '', ok: false};
  }
  const plugin = rawKey.slice(0, idx).trim();
  const model = rawKey.slice(idx + 2).trim();
  if (!plugin || !model || !/^[a-z0-9][a-z0-9._-]*$/i.test(plugin)) {
    return {plugin: '', model: '', ok: false};
  }
  return {plugin, model, ok: true};
}

function extractModelPricingValues(
  values: Record<string, Record<string, unknown>>,
  modelName: string,
): PricingValues {
  const out: PricingValues = {};
  for (const key of MODEL_PRICING_OPTION_KEYS) {
    if (key === 'billing_setting.plugin_billing_expr') {
      const variants: Record<string, unknown> = {};
      for (const [variantKey, expr] of Object.entries(values[key] ?? {})) {
        const split = splitPluginBillingExprKey(variantKey);
        if (split.ok && split.model === modelName) {
          variants[split.plugin] = expr;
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
    if (key === 'billing_setting.plugin_billing_expr') {
      for (const variantKey of Object.keys(mapForKey)) {
        const split = splitPluginBillingExprKey(variantKey);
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
        for (const [pluginKey, expr] of Object.entries(
          variants as Record<string, unknown>,
        )) {
          mapForKey[`${pluginKey}::${modelName}`] = expr;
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

/** Resolves `CacheWriteMode` for display and conversion (`ResolveCacheWriteMode`). */
export function resolveCacheWriteMode(
  modelName: string,
  configured: PricingValues,
): CacheWriteMode {
  const lower = modelName.toLowerCase();
  if (lower.includes('claude')) {
    return 'claude_ttl';
  }
  if (Object.prototype.hasOwnProperty.call(configured, 'CreateCacheRatio')) {
    return lower.includes('gpt') ? 'openai_ttl' : 'standard';
  }
  return 'none';
}

const CONVERSION_DIFFERENCE_NOTICES = [
  'Tiered expressions round quota half-away-from-zero (QuotaRound) instead of truncating toward zero, and never enforce the legacy 1-quota minimum charge.',
  'Token expressions apply pre_consume_multiplier to the expression evaluated at c=0, whereas fixed() request expressions reserve the exact per-request amount.',
] as const;

const TASK_ONLY_CHANNEL_TYPES = new Set<number>([
  ChannelType.Midjourney,
  ChannelType.MidjourneyPlus,
  ChannelType.SunoAPI,
  ChannelType.Sora,
  ChannelType.Kling,
  ChannelType.Jimeng,
  ChannelType.Vidu,
  ChannelType.DoubaoVideo,
]);

function isAsyncTaskOrVideoModelName(modelName: string): {
  isTaskPlugin: boolean;
  isVideo: boolean;
} {
  const lower = modelName.toLowerCase();
  if (
    lower.startsWith('sora') ||
    lower.startsWith('veo-') ||
    lower.includes('video')
  ) {
    return {isTaskPlugin: false, isVideo: true};
  }
  if (
    lower.startsWith('mj_') ||
    lower === 'swap_face' ||
    lower.startsWith('suno_') ||
    lower.startsWith('kling') ||
    lower.startsWith('jimeng') ||
    lower.startsWith('vidu')
  ) {
    return {isTaskPlugin: true, isVideo: false};
  }
  return {isTaskPlugin: false, isVideo: false};
}

function legacyDallePricingRules(
  modelName: string,
): Array<{condition: string; multiplier: number}> | undefined {
  const lower = modelName.toLowerCase();
  if (lower === 'dall-e-3') {
    return [
      {
        condition:
          'param("quality") == "hd" && (param("size") == "1024x1792" || param("size") == "1792x1024")',
        multiplier: 1.5,
      },
      {
        condition:
          'param("quality") == "hd" && param("size") != "1024x1792" && param("size") != "1792x1024"',
        multiplier: 2,
      },
      {
        condition:
          'param("size") == "1024x1792" || param("size") == "1792x1024"',
        multiplier: 2,
      },
    ];
  }
  if (lower === 'dall-e-2') {
    return [
      {condition: 'param("size") == "256x256"', multiplier: 0.8},
      {condition: 'param("size") == "512x512"', multiplier: 0.9},
    ];
  }
  return undefined;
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

interface CachedExposedRatio {
  readonly data: Record<string, unknown>;
  readonly expiresAtMs: number;
}

/** Dependencies for `PricingCatalogService`. */
export interface PricingCatalogServiceDeps {
  readonly db: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly nowMs?: () => number;
  readonly onLog?: (line: string) => void;
}

/**
 * Pricing catalog, exposed ratio config, and optimistic-locked model pricing configuration service
 * (`new-api/model/pricing.go`, `model/model_pricing_config.go`, `model/model_pricing_conversion.go`, `controller/pricing.go`).
 */
export class PricingCatalogService {
  private readonly nowMs: () => number;
  private pricingCache: CachedPricingCatalog | null = null;
  private exposedRatioCache: CachedExposedRatio | null = null;
  private readonly pricingRefreshMutex = new AsyncMutex();
  private readonly modelPricingMutationMutex = new AsyncMutex();

  constructor(private readonly deps: PricingCatalogServiceDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    deps.optionCenter.onChange(() => {
      this.invalidateCaches();
    });
  }

  /** Invalidates both the 1-minute `/api/pricing` cache and 30-second `/api/ratio_config` cache. */
  invalidateCaches(): void {
    this.pricingCache = null;
    this.exposedRatioCache = null;
  }

  private getEffectiveModelMaps(): {
    modelPrice: Record<string, number>;
    modelRatio: Record<string, number>;
    completionRatio: Record<string, number>;
    cacheRatio: Record<string, number>;
    createCacheRatio: Record<string, number>;
    imageRatio: Record<string, number>;
    audioRatio: Record<string, number>;
    audioCompletionRatio: Record<string, number>;
    billingMode: Record<string, string>;
    billingExpr: Record<string, string>;
  } {
    const {optionCenter} = this.deps;
    const modelPrice = {
      ...DEFAULT_MODEL_PRICE,
      ...parseNumberMap(optionCenter.get('ModelPrice')),
    };
    const modelRatio = {
      ...DEFAULT_MODEL_RATIO,
      ...parseNumberMap(optionCenter.get('ModelRatio')),
    };
    const completionRatio = {
      ...DEFAULT_COMPLETION_RATIO,
      ...parseNumberMap(optionCenter.get('CompletionRatio')),
    };
    const cacheRatio = {
      ...DEFAULT_CACHE_RATIO,
      ...parseNumberMap(optionCenter.get('CacheRatio')),
    };
    const createCacheRatio = {
      ...DEFAULT_CREATE_CACHE_RATIO,
      ...parseNumberMap(optionCenter.get('CreateCacheRatio')),
    };
    const imageRatio = {
      ...DEFAULT_IMAGE_RATIO,
      ...parseNumberMap(optionCenter.get('ImageRatio')),
    };
    const audioRatio = {
      ...DEFAULT_AUDIO_RATIO,
      ...parseNumberMap(optionCenter.get('AudioRatio')),
    };
    const audioCompletionRatio = {
      ...DEFAULT_AUDIO_COMPLETION_RATIO,
      ...parseNumberMap(optionCenter.get('AudioCompletionRatio')),
    };

    const persistedModes = parseStringMap(
      optionCenter.get('billing_setting.billing_mode'),
    );
    const persistedExprs = parseStringMap(
      optionCenter.get('billing_setting.billing_expr'),
    );
    const adminPrices = optionCenter.hasPersistedKey('ModelPrice')
      ? parseNumberMap(optionCenter.get('ModelPrice'))
      : {};
    const adminRatios = optionCenter.hasPersistedKey('ModelRatio')
      ? parseNumberMap(optionCenter.get('ModelRatio'))
      : {};

    const billingMode: Record<string, string> = {...persistedModes};
    const billingExpr: Record<string, string> = {...persistedExprs};

    for (const [builtinModel, builtinExpr] of Object.entries(
      BUILTIN_BILLING_EXPR,
    )) {
      const normalized = formatMatchingModelName(builtinModel);
      const hasLegacyOverride =
        Object.prototype.hasOwnProperty.call(adminPrices, builtinModel) ||
        Object.prototype.hasOwnProperty.call(adminPrices, normalized) ||
        Object.prototype.hasOwnProperty.call(adminRatios, builtinModel) ||
        Object.prototype.hasOwnProperty.call(adminRatios, normalized);

      if (
        !Object.prototype.hasOwnProperty.call(billingMode, builtinModel) &&
        !hasLegacyOverride
      ) {
        billingMode[builtinModel] = 'tiered_expr';
      }
      if (
        billingMode[builtinModel] === 'tiered_expr' &&
        !Object.prototype.hasOwnProperty.call(billingExpr, builtinModel)
      ) {
        billingExpr[builtinModel] = builtinExpr;
      }
    }

    return {
      modelPrice,
      modelRatio,
      completionRatio,
      cacheRatio,
      createCacheRatio,
      imageRatio,
      audioRatio,
      audioCompletionRatio,
      billingMode,
      billingExpr,
    };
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
    const {db, optionCenter} = this.deps;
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

    const modelGroupsMap = new Map<string, Set<string>>();
    const modelEndpointsMap = new Map<string, string[]>();
    for (const ability of enabledAbilities) {
      let groupSet = modelGroupsMap.get(ability.model);
      if (!groupSet) {
        groupSet = new Set<string>();
        modelGroupsMap.set(ability.model, groupSet);
      }
      groupSet.add(ability.group);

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

    const maps = this.getEffectiveModelMaps();
    const selfUse = optionCenter.getBool('SelfUseModeEnabled', false);

    const items: PricingItemDto[] = [];
    for (const [modelName, groupSet] of modelGroupsMap.entries()) {
      const meta = effectiveMetaByModel.get(modelName);
      if (meta && meta.status !== 1) {
        continue;
      }

      const normalized = formatMatchingModelName(modelName);
      const hasFixedPrice =
        Object.prototype.hasOwnProperty.call(maps.modelPrice, modelName) ||
        Object.prototype.hasOwnProperty.call(maps.modelPrice, normalized);
      const fixedPrice = hasFixedPrice
        ? (maps.modelPrice[modelName] ?? maps.modelPrice[normalized] ?? 0)
        : 0;

      let quotaType: number;
      let modelPrice = 0;
      let modelRatio = 0;
      let completionRatio = 0;

      if (hasFixedPrice) {
        quotaType = 1;
        modelPrice = fixedPrice;
      } else {
        quotaType = 0;
        modelRatio =
          maps.modelRatio[modelName] ??
          maps.modelRatio[normalized] ??
          (selfUse ? 37.5 : 37.5);
        const configuredCompletion =
          maps.completionRatio[modelName] ?? maps.completionRatio[normalized];
        completionRatio = resolveCompletionRatioInfo(
          modelName,
          configuredCompletion,
        ).ratio;
      }

      const cacheRatio = Object.prototype.hasOwnProperty.call(
        maps.cacheRatio,
        modelName,
      )
        ? maps.cacheRatio[modelName]
        : undefined;
      const createCacheRatio = Object.prototype.hasOwnProperty.call(
        maps.createCacheRatio,
        modelName,
      )
        ? maps.createCacheRatio[modelName]
        : undefined;
      const imageRatio = Object.prototype.hasOwnProperty.call(
        maps.imageRatio,
        modelName,
      )
        ? maps.imageRatio[modelName]
        : undefined;
      const audioRatio =
        maps.audioRatio[modelName] ?? maps.audioRatio[normalized];
      const audioCompletionRatio =
        maps.audioCompletionRatio[modelName] ??
        maps.audioCompletionRatio[normalized];

      const mode = maps.billingMode[modelName];
      const expr = maps.billingExpr[modelName];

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
        quota_type: quotaType,
        model_ratio: modelRatio,
        model_price: modelPrice,
        owner_by: vendorOwner,
        completion_ratio: completionRatio,
        ...(cacheRatio !== undefined ? {cache_ratio: cacheRatio} : {}),
        ...(createCacheRatio !== undefined
          ? {create_cache_ratio: createCacheRatio}
          : {}),
        ...(imageRatio !== undefined ? {image_ratio: imageRatio} : {}),
        ...(audioRatio !== undefined ? {audio_ratio: audioRatio} : {}),
        ...(audioCompletionRatio !== undefined
          ? {audio_completion_ratio: audioCompletionRatio}
          : {}),
        enable_groups: Array.from(groupSet),
        supported_endpoint_types: modelEndpointsMap.get(modelName) ?? [],
        ...(mode === 'tiered_expr' && expr && expr.trim() !== ''
          ? {billing_mode: mode, billing_expr: expr}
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

  /**
   * Builds the per-caller `GET /api/pricing` response (`controller/pricing.go:GetPricing`),
   * filtering models and group ratios by `getUserUsableGroups` and applying `GroupGroupRatio`.
   */
  async getPricingResponse(userGroup: string): Promise<PricingCatalogResponse> {
    const {optionCenter} = this.deps;
    const cached = await this.ensurePricingCache();
    const usableGroup = getUserUsableGroups(optionCenter, userGroup);

    const filteredData: PricingItemDto[] = [];
    if (Object.keys(usableGroup).length > 0) {
      for (const item of cached.items) {
        const groups = item.enable_groups.filter(
          (g) =>
            Object.prototype.hasOwnProperty.call(usableGroup, g) || g === 'all',
        );
        if (groups.length > 0) {
          filteredData.push({
            ...item,
            enable_groups: groups,
          });
        }
      }
    }

    const rawGroupRatios = getGroupRatioMap(optionCenter);
    const groupRatio: Record<string, number> = {};
    for (const [group, ratio] of Object.entries(rawGroupRatios)) {
      if (!Object.prototype.hasOwnProperty.call(usableGroup, group)) {
        continue;
      }
      if (userGroup !== '') {
        const special = getGroupGroupRatio(optionCenter, userGroup, group);
        groupRatio[group] = special.found ? special.ratio : ratio;
      } else {
        groupRatio[group] = ratio;
      }
    }

    return {
      success: true,
      data: filteredData,
      vendors: cached.vendors,
      group_ratio: groupRatio,
      usable_group: usableGroup,
      supported_endpoint: {...cached.supportedEndpoints},
      auto_groups: getUserAutoGroups(optionCenter, userGroup),
      pricing_version: 'a42d372ccf0b5dd13ecf71203521f9d2',
    };
  }

  /**
   * Returns `GET /api/ratio_config` (`controller/ratio_config.go`),
   * gated by `ExposeRatioEnabled` (`false` by default -> `403 Forbidden`) with a 30-second cache.
   */
  getExposedRatioConfig(): Record<string, unknown> {
    if (!this.deps.optionCenter.getBool('ExposeRatioEnabled', false)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'The ratio config API is not enabled',
      });
    }

    const now = this.nowMs();
    if (this.exposedRatioCache && now < this.exposedRatioCache.expiresAtMs) {
      return {...this.exposedRatioCache.data};
    }

    const maps = this.getEffectiveModelMaps();
    const data: Record<string, unknown> = {
      model_ratio: maps.modelRatio,
      completion_ratio: maps.completionRatio,
      cache_ratio: maps.cacheRatio,
      create_cache_ratio: maps.createCacheRatio,
      model_price: maps.modelPrice,
    };
    if (Object.keys(maps.billingMode).length > 0) {
      data.billing_mode = maps.billingMode;
    }
    if (Object.keys(maps.billingExpr).length > 0) {
      data.billing_expr = maps.billingExpr;
    }

    this.exposedRatioCache = {
      data,
      expiresAtMs: now + EXPOSED_RATIO_CACHE_TTL_MS,
    };
    return {...data};
  }

  private async readModelPricingMapsFromDb(
    executor: Pick<DatabaseClient, 'execute'> = this.deps.db,
    forUpdate = false,
  ): Promise<{
    values: Record<string, Record<string, unknown>>;
    existingKeys: Set<string>;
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
    const existingKeys = new Set<string>();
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
      values[row.key] = {...(parsed as Record<string, unknown>)};
      existingKeys.add(row.key);
    }

    return {values, existingKeys};
  }

  private computeEffectiveModelPricing(
    values: Record<string, Record<string, unknown>>,
    modelName: string,
  ): PricingValues {
    const result = extractModelPricingValues(values, modelName);
    const alias = formatMatchingModelName(modelName);
    for (const key of [
      'ModelPrice',
      'ModelRatio',
      'CompletionRatio',
      'AudioRatio',
      'AudioCompletionRatio',
    ] as const) {
      delete result[key];
      const mapForKey = values[key] ?? {};
      if (Object.prototype.hasOwnProperty.call(mapForKey, modelName)) {
        result[key] = mapForKey[modelName];
      } else if (Object.prototype.hasOwnProperty.call(mapForKey, alias)) {
        result[key] = mapForKey[alias];
      }
    }

    let mode =
      typeof result['billing_setting.billing_mode'] === 'string'
        ? result['billing_setting.billing_mode']
        : '';
    if (mode === '') {
      const hasPrice = Object.prototype.hasOwnProperty.call(
        result,
        'ModelPrice',
      );
      const hasRatio = Object.prototype.hasOwnProperty.call(
        result,
        'ModelRatio',
      );
      if (
        Object.prototype.hasOwnProperty.call(BUILTIN_BILLING_EXPR, modelName) &&
        !hasPrice &&
        !hasRatio
      ) {
        mode = 'tiered_expr';
      }
    }

    if (mode === 'tiered_expr') {
      result['billing_setting.billing_mode'] = 'tiered_expr';
      if (
        !Object.prototype.hasOwnProperty.call(
          result,
          'billing_setting.billing_expr',
        )
      ) {
        const builtin = BUILTIN_BILLING_EXPR[modelName];
        if (builtin) {
          result['billing_setting.billing_expr'] = builtin;
        }
      }
      return result;
    }

    if (Object.prototype.hasOwnProperty.call(result, 'ModelPrice')) {
      return result;
    }

    if (
      !Object.prototype.hasOwnProperty.call(result, 'ModelRatio') &&
      this.deps.optionCenter.getBool('SelfUseModeEnabled', false)
    ) {
      result.ModelRatio = 37.5;
    }

    const configuredCompletion =
      typeof result.CompletionRatio === 'number'
        ? result.CompletionRatio
        : undefined;
    result.CompletionRatio = resolveCompletionRatioInfo(
      modelName,
      configuredCompletion,
    ).ratio;

    const secondaryFallbacks: Readonly<Record<string, number>> = {
      CacheRatio: 1.0,
      CreateCacheRatio: 1.25,
      ImageRatio: 1.0,
    };
    for (const [key, fallback] of Object.entries(secondaryFallbacks)) {
      if (!Object.prototype.hasOwnProperty.call(result, key)) {
        result[key] = fallback;
      }
    }
    return result;
  }

  private resolveLegacyBillingDetails(
    modelName: string,
    effective: PricingValues,
    configured: PricingValues,
  ): {
    details: LegacyBillingDetails;
    invalidAudioPrice: boolean;
    conflictingAudioPrices: boolean;
  } {
    const details: LegacyBillingDetails = {};
    if (effective['billing_setting.billing_mode'] === 'tiered_expr') {
      return {details, invalidAudioPrice: false, conflictingAudioPrices: false};
    }
    if (Object.prototype.hasOwnProperty.call(effective, 'ModelPrice')) {
      details.image_count = isImageGenerationModelName(modelName);
      const rules = legacyDallePricingRules(modelName);
      if (rules) {
        details.request_rules = rules;
      }
      return {details, invalidAudioPrice: false, conflictingAudioPrices: false};
    }

    const ratio =
      typeof effective.ModelRatio === 'number'
        ? effective.ModelRatio
        : undefined;
    if (ratio === undefined) {
      return {details, invalidAudioPrice: false, conflictingAudioPrices: false};
    }
    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const base = new Decimal(ratio)
      .mul(1_000_000)
      .div(new Decimal(quotaPerUnit));

    const geminiAudioPrice =
      getGeminiInputAudioPricePerMillionTokens(modelName);
    if (geminiAudioPrice > 0) {
      details.audio_input_price = geminiAudioPrice;
      const hasInput = typeof effective.AudioRatio === 'number';
      const hasOutput = typeof effective.AudioCompletionRatio === 'number';
      let conflicting = false;
      if (hasInput || hasOutput) {
        const audio = hasInput ? (effective.AudioRatio as number) : 1;
        const output = hasOutput
          ? (effective.AudioCompletionRatio as number)
          : 1;
        const audioPrice = base.mul(new Decimal(audio));
        const textOutput = base.mul(
          new Decimal(
            typeof effective.CompletionRatio === 'number'
              ? effective.CompletionRatio
              : 1,
          ),
        );
        conflicting =
          !audioPrice.eq(new Decimal(geminiAudioPrice)) ||
          !audioPrice.mul(new Decimal(output)).eq(textOutput);
      }
      return {
        details,
        invalidAudioPrice: false,
        conflictingAudioPrices: conflicting,
      };
    }

    const hasAudio = typeof effective.AudioRatio === 'number';
    const hasAudioCompletion =
      typeof effective.AudioCompletionRatio === 'number';
    if (!hasAudio && !hasAudioCompletion) {
      return {details, invalidAudioPrice: false, conflictingAudioPrices: false};
    }
    const audioRatio = hasAudio ? (effective.AudioRatio as number) : 1;
    const audioCompletionRatio = hasAudioCompletion
      ? (effective.AudioCompletionRatio as number)
      : 1;
    const inPrice = base.mul(new Decimal(audioRatio)).toNumber();
    const outPrice = base
      .mul(new Decimal(audioRatio))
      .mul(new Decimal(audioCompletionRatio))
      .toNumber();
    if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice)) {
      return {details, invalidAudioPrice: true, conflictingAudioPrices: false};
    }
    details.audio_input_price = inPrice;
    details.audio_output_price = outPrice;
    details.audio_text_branches =
      effective.CacheRatio !== 1 ||
      effective.ImageRatio !== 1 ||
      resolveCacheWriteMode(modelName, configured) !== 'none';
    return {details, invalidAudioPrice: false, conflictingAudioPrices: false};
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
      if (key === 'billing_setting.plugin_billing_expr') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error(
            'plugin billing expressions must be a plugin-to-expression object',
          );
        }
        for (const [pluginKey, expr] of Object.entries(
          value as Record<string, unknown>,
        )) {
          if (typeof expr !== 'string' || expr.trim() === '') {
            throw new Error(
              `model ${modelName}: plugin ${pluginKey}: billing expression is required`,
            );
          }
          compileTieredExpr(expr);
        }
        continue;
      }
      if (key === 'billing_setting.billing_mode') {
        if (value !== 'ratio' && value !== 'tiered_expr') {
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
          if (key === 'billing_setting.plugin_billing_expr') {
            const split = splitPluginBillingExprKey(rawName);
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
      const {details} = this.resolveLegacyBillingDetails(
        modelName,
        effective,
        configured,
      );
      return {
        model_name: modelName,
        version: computeModelPricingVersion(configured),
        configured,
        effective,
        cache_write_mode: resolveCacheWriteMode(modelName, configured),
        billing_details: details,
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

  /** Returns `GET /api/option/model_pricing/issues` (`stale` saved plugin overrides before Phase 8 plugin runtime). */
  async getModelPricingIssues(): Promise<ModelPricingIssue[]> {
    const {values} = await this.readModelPricingMapsFromDb();
    const pluginMap = values['billing_setting.plugin_billing_expr'] ?? {};
    const issues: ModelPricingIssue[] = [];
    for (const variantKey of Object.keys(pluginMap).sort()) {
      const split = splitPluginBillingExprKey(variantKey);
      if (!split.ok) {
        continue;
      }
      issues.push({
        model_name: split.model,
        plugin_key: split.plugin,
        plugin_name: split.plugin,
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
    const {details} = this.resolveLegacyBillingDetails(
      modelName,
      effective,
      draft,
    );
    return {
      effective,
      cache_write_mode: resolveCacheWriteMode(modelName, draft),
      billing_details: details,
    };
  }

  /**
   * Previews converting legacy ratio/fixed pricing into a `tiered_expr` expression
   * (`POST /api/option/model_pricing/convert`, `model_pricing_conversion.go`).
   */
  async previewModelPricingConversion(
    modelName: string,
    draft: PricingValues | null | undefined,
  ): Promise<ModelPricingConversion> {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
      throw new Error('pricing draft is required');
    }
    const {values} = await this.readModelPricingMapsFromDb();
    const previous = extractModelPricingValues(values, modelName);
    this.validateModelPricingDraft(modelName, draft, previous);

    if (draft['billing_setting.billing_mode'] === 'tiered_expr') {
      return {
        billing_details: {},
        differences: [...CONVERSION_DIFFERENCE_NOTICES],
        unsupported_reason: 'This model already uses an expression.',
      };
    }

    const legacyDraft: PricingValues = {
      ...draft,
      'billing_setting.billing_mode': 'ratio',
    };
    replaceModelPricingInMaps(values, modelName, legacyDraft);
    const effective = this.computeEffectiveModelPricing(values, modelName);
    const {details, invalidAudioPrice, conflictingAudioPrices} =
      this.resolveLegacyBillingDetails(modelName, effective, draft);

    if (invalidAudioPrice) {
      throw new Error('audio prices must be finite');
    }
    if (conflictingAudioPrices) {
      return {
        billing_details: details,
        differences: [...CONVERSION_DIFFERENCE_NOTICES],
        unsupported_reason:
          'Gemini and OpenAI audio prices differ for this model. Use separate billing model names to convert them.',
      };
    }
    if (modelName.toLowerCase().includes('realtime')) {
      return {
        billing_details: details,
        differences: [...CONVERSION_DIFFERENCE_NOTICES],
        unsupported_reason: 'Realtime pricing must be converted manually.',
      };
    }

    const nameFlags = isAsyncTaskOrVideoModelName(modelName);
    if (nameFlags.isVideo) {
      return {
        billing_details: details,
        differences: [...CONVERSION_DIFFERENCE_NOTICES],
        unsupported_reason: 'Video pricing must be converted manually.',
      };
    }
    if (
      nameFlags.isTaskPlugin ||
      Object.prototype.hasOwnProperty.call(
        draft,
        'billing_setting.plugin_billing_expr',
      ) ||
      Object.prototype.hasOwnProperty.call(
        previous,
        'billing_setting.plugin_billing_expr',
      )
    ) {
      return {
        billing_details: details,
        differences: [...CONVERSION_DIFFERENCE_NOTICES],
        unsupported_reason:
          'Async task plugin pricing uses u() expressions and must be configured per task plugin.',
      };
    }

    // Inspect enabled channel routing for unverifiable model_mapping, task channels, or OpenRouter Claude cost back-calculation.
    const routingRows = await this.deps.db.execute(
      sql`SELECT c.type AS channel_type, c.model_mapping AS model_mapping, c.setting AS setting
          FROM abilities a
          INNER JOIN channels c ON c.id = a.channel_id
          WHERE a.enabled = true AND a.model = ${modelName}`,
    );
    const activeRoutes = (
      Array.isArray(routingRows)
        ? routingRows
        : ((routingRows as {rows?: unknown[]}).rows ?? [])
    ) as Array<{
      channel_type: number;
      model_mapping: string | null;
      setting: string | null;
    }>;

    const cacheWriteModeCheck = resolveCacheWriteMode(modelName, draft);
    for (const route of activeRoutes) {
      if (TASK_ONLY_CHANNEL_TYPES.has(Number(route.channel_type))) {
        return {
          billing_details: details,
          differences: [...CONVERSION_DIFFERENCE_NOTICES],
          unsupported_reason:
            'Async task plugin pricing uses u() expressions and must be configured per task plugin.',
        };
      }
      if (route.setting && route.setting.trim() !== '') {
        try {
          const parsedSetting = JSON.parse(route.setting) as {
            task_plugin_key?: unknown;
          };
          if (
            typeof parsedSetting.task_plugin_key === 'string' &&
            parsedSetting.task_plugin_key.trim() !== ''
          ) {
            return {
              billing_details: details,
              differences: [...CONVERSION_DIFFERENCE_NOTICES],
              unsupported_reason:
                'Models bound to a task plugin cannot be auto-converted from legacy token ratios.',
            };
          }
        } catch {
          // Ignore invalid JSON
        }
      }
      if (route.model_mapping && route.model_mapping.trim() !== '') {
        try {
          const mapping = JSON.parse(route.model_mapping) as Record<
            string,
            unknown
          >;
          const mappedTarget = mapping[modelName];
          if (
            typeof mappedTarget === 'string' &&
            mappedTarget.trim() !== '' &&
            mappedTarget.trim() !== modelName
          ) {
            return {
              billing_details: details,
              differences: [...CONVERSION_DIFFERENCE_NOTICES],
              unsupported_reason: `Routing maps "${modelName}" to "${mappedTarget.trim()}", so upstream usage semantics cannot be verified automatically.`,
            };
          }
        } catch {
          return {
            billing_details: details,
            differences: [...CONVERSION_DIFFERENCE_NOTICES],
            unsupported_reason:
              'Channel model_mapping is invalid JSON; routing configuration cannot be verified.',
          };
        }
      }
      if (
        Number(route.channel_type) === ChannelType.OpenRouter &&
        cacheWriteModeCheck === 'claude_ttl' &&
        effective.CreateCacheRatio !== 1
      ) {
        return {
          billing_details: details,
          differences: [...CONVERSION_DIFFERENCE_NOTICES],
          unsupported_reason:
            'OpenRouter Claude channels rely on usage.cost back-calculation for prompt cache creation tokens, which cannot be represented as a static token expression.',
        };
      }
    }

    const allMeta = await listAllActiveModelsMeta(this.deps.db);
    for (const meta of allMeta) {
      if (!meta.endpoints || !modelMetaMatchesName(meta, modelName)) {
        continue;
      }
      if (meta.endpoints.includes('openai-video')) {
        return {
          billing_details: details,
          differences: [...CONVERSION_DIFFERENCE_NOTICES],
          unsupported_reason: 'Video pricing must be converted manually.',
        };
      }
      if (
        meta.endpoints.includes('image-generation') &&
        Object.prototype.hasOwnProperty.call(effective, 'ModelPrice')
      ) {
        details.image_count = true;
      }
    }

    let expression: string;
    if (Object.prototype.hasOwnProperty.call(effective, 'ModelPrice')) {
      const priceDec = new Decimal(effective.ModelPrice as number).toString();
      if (details.image_count) {
        expression = `tier("image", fixed(${priceDec})) * image_count`;
        for (const rule of details.request_rules ?? []) {
          expression += ` * (${rule.condition} ? ${new Decimal(rule.multiplier).toString()} : 1)`;
        }
      } else {
        expression = `tier("request", fixed(${priceDec}))`;
      }
    } else {
      if (typeof effective.ModelRatio !== 'number') {
        return {
          billing_details: details,
          differences: [...CONVERSION_DIFFERENCE_NOTICES],
          unsupported_reason:
            'Configure an input price before converting this model.',
        };
      }
      const cacheWriteMode = resolveCacheWriteMode(modelName, draft);
      const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
      const base = new Decimal(effective.ModelRatio)
        .mul(1_000_000)
        .div(new Decimal(quotaPerUnit));
      const ordinaryAudio = details.audio_output_price !== undefined;
      if (ordinaryAudio && cacheWriteMode !== 'none') {
        details.audio_text_branches = true;
      }
      const mergeCacheRead =
        base.isZero() ||
        (cacheWriteMode === 'none' &&
          effective.ImageRatio === 1 &&
          (details.audio_input_price === undefined || ordinaryAudio));

      const parts: string[] = [`p * ${base.toString()}`];
      const lanes: Array<{
        variable: string;
        key: string;
        multiplier: number;
      }> = [
        {variable: 'c', key: 'CompletionRatio', multiplier: 1},
        {variable: 'cr', key: 'CacheRatio', multiplier: 1},
        {variable: 'cc', key: 'CreateCacheRatio', multiplier: 1},
        {
          variable: 'cc1h',
          key: 'CreateCacheRatio',
          multiplier: CLAUDE_CACHE_CREATION_1H_MULTIPLIER,
        },
        {
          variable: 'cc12h',
          key: 'CreateCacheRatio',
          multiplier: OPENAI_CACHE_CREATION_12H_MULTIPLIER,
        },
        {variable: 'img', key: 'ImageRatio', multiplier: 1},
      ];

      for (const lane of lanes) {
        if (
          ordinaryAudio &&
          !details.audio_text_branches &&
          lane.variable !== 'c'
        ) {
          continue;
        }
        if (
          (lane.variable === 'cc' && cacheWriteMode === 'none') ||
          (lane.variable === 'cc1h' && cacheWriteMode !== 'claude_ttl') ||
          (lane.variable === 'cc12h' && cacheWriteMode !== 'openai_ttl')
        ) {
          continue;
        }
        const mult =
          typeof effective[lane.key] === 'number'
            ? (effective[lane.key] as number)
            : 1;
        if (
          (lane.variable === 'img' ||
            (lane.variable === 'cr' && mergeCacheRead)) &&
          mult === 1
        ) {
          continue;
        }
        const coeff = base
          .mul(new Decimal(mult))
          .mul(new Decimal(lane.multiplier))
          .toString();
        parts.push(`${lane.variable} * ${coeff}`);
      }

      if (!details.audio_text_branches) {
        if (details.audio_input_price !== undefined) {
          parts.push(
            `ai * ${new Decimal(details.audio_input_price).toString()}`,
          );
        }
        if (details.audio_output_price !== undefined) {
          parts.push(
            `ao * ${new Decimal(details.audio_output_price).toString()}`,
          );
        }
      }

      expression = `tier("base", ${parts.join(' + ')})`;
      if (ordinaryAudio && details.audio_text_branches) {
        const compCoeff = base
          .mul(new Decimal(effective.CompletionRatio as number))
          .toString();
        expression = `(ai > 0 || ao > 0) ? tier("audio", max(len - ai, 0) * ${base.toString()} + c * ${compCoeff} + ai * ${new Decimal(details.audio_input_price!).toString()} + ao * ${new Decimal(details.audio_output_price!).toString()}) : ${expression}`;
      }
      smokeTestTieredExpr(expression);
      return {
        effective,
        cache_write_mode: cacheWriteMode,
        billing_details: details,
        differences: [...CONVERSION_DIFFERENCE_NOTICES],
        expression,
      };
    }

    if (!exprUsesFixedPricing(expression)) {
      smokeTestTieredExpr(expression);
    } else {
      smokeTestTieredExpr(expression);
    }

    return {
      effective,
      cache_write_mode: resolveCacheWriteMode(modelName, draft),
      billing_details: details,
      differences: [...CONVERSION_DIFFERENCE_NOTICES],
      expression,
    };
  }

  /**
   * Simulates evaluating a `tiered_expr` against raw OpenAI/Claude usage and request parameters
   * (`POST /api/option/model_pricing/simulate`).
   */
  simulateModelPricing(params: {
    expression: string;
    usage: RawUsageForAutoExclusion;
    groupRatio?: number;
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
    const groupRatio =
      typeof params.groupRatio === 'number' &&
      Number.isFinite(params.groupRatio) &&
      params.groupRatio >= 0
        ? params.groupRatio
        : 1;
    const converted = convertExprCostToQuotaChecked({
      rawCost: evalOut.rawCost,
      quotaPerUnit,
      groupRatio,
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
      request_rules: evalOut.requestRules,
      quota_before_group: converted.quotaBeforeGroup,
      quota_after_group: converted.quota,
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

  /** Resets `ModelRatio` to built-in `DEFAULT_MODEL_RATIO` (`POST /api/option/rest_model_ratio`). */
  async resetModelRatio(): Promise<void> {
    const defaultStr = canonicalJsonStringify(DEFAULT_MODEL_RATIO);
    await this.deps.optionCenter.updateSingleOption(
      this.deps.db,
      'ModelRatio',
      defaultStr,
    );
    this.invalidateCaches();
  }
}
