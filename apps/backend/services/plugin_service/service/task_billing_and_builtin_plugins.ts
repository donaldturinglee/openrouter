import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  quotaRoundChecked,
  quotaRoundStrict,
} from '../../billing_service/domain/quota_math.js';
import {
  convertExprCostToQuotaChecked,
  convertExprCostToQuotaStrict,
  evaluateTieredExpr,
  exprUsedUsageKeys,
  exprUsesChatQuantities,
  exprUsesFixedPricing,
  type TieredRequestContext,
} from '../../billing_service/service/tiered_expr_runtime.js';
import type {PluginMetadataManifest} from './js_plugin_sandbox.js';

/** Exact 64-vector Cartesian smoke-test cap for task `u()` expressions (`ROADMAP.md:390, 399`). */
export const MAX_TASK_CARTESIAN_SMOKE_VECTORS = 64;

export type TaskUsageSchemaMap = NonNullable<
  PluginMetadataManifest['usageSchema']
>;

export class TaskBillingIsolationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TaskBillingIsolationError';
    this.code = code;
  }
}

/**
 * Generates up to **64** deterministic Cartesian product vectors across a task plugin's `usageSchema` (`ROADMAP.md:390, 399`).
 */
export function buildTaskCartesianSmokeVectors(
  usageSchema?: TaskUsageSchemaMap,
): Array<Record<string, number | string | boolean>> {
  const entries = Object.entries(usageSchema ?? {});
  if (entries.length === 0) {
    return [
      {},
      {duration: 0, count: 1},
      {duration: 5, count: 1, resolution: '720p', audio: false},
      {duration: 10, count: 2, resolution: '1080p', audio: true},
    ];
  }

  const domainPerKey: Array<{
    key: string;
    values: Array<number | string | boolean>;
  }> = entries.map(([key, spec]) => {
    if (spec.type === 'boolean') {
      return {key, values: [false, true]};
    }
    if (spec.type === 'string') {
      const enums =
        spec.enum && spec.enum.length > 0
          ? spec.enum.map((v) => String(v))
          : ['', 'default', 'hd', '4k'];
      return {key, values: enums.slice(0, 4)};
    }
    // `number`
    if (spec.enum && spec.enum.length > 0) {
      return {
        key,
        values: spec.enum.map((v) => Number(v)).slice(0, 4),
      };
    }
    const min = spec.min ?? 0;
    const max = spec.max ?? Math.max(min + 10, 60);
    const mid = Number(((min + max) / 2).toFixed(3));
    const q1 = Number(((min * 3 + max) / 4).toFixed(3));
    return {
      key,
      values: [...new Set([min, q1, mid, max])],
    };
  });

  // Generate full Cartesian product up to a safe cap, then deterministically stride-sample 64 vectors
  let product: Array<Record<string, number | string | boolean>> = [{}];
  for (const dim of domainPerKey) {
    const next: Array<Record<string, number | string | boolean>> = [];
    for (const prefix of product) {
      for (const val of dim.values) {
        next.push({...prefix, [dim.key]: val});
        if (next.length >= 4096) break;
      }
      if (next.length >= 4096) break;
    }
    product = next;
  }

  if (product.length <= MAX_TASK_CARTESIAN_SMOKE_VECTORS) {
    return product;
  }

  const sampled: Array<Record<string, number | string | boolean>> = [];
  for (let i = 0; i < MAX_TASK_CARTESIAN_SMOKE_VECTORS; i += 1) {
    const idx = Math.floor(
      (i * (product.length - 1)) / (MAX_TASK_CARTESIAN_SMOKE_VECTORS - 1),
    );
    sampled.push(product[idx]!);
  }
  return sampled;
}

const TASK_SAMPLE_REQUESTS: readonly TieredRequestContext[] = [
  {},
  {
    body: {
      size: '1024x1792',
      resolution: '4k',
      duration: 10,
      seconds: 10,
      quality: 'hd',
    },
    headers: {'x-tier': 'pro'},
  },
];

/**
 * Validates a task `u()` billing expression with strict two-way isolation (`ROADMAP.md:390, 399`):
 * - Tasks FORBID `fixed()`!
 * - Tasks FORBID all 13 chat variables (`p`, `c`, `len`, `cr`, `cc`, `cc1h`, `cc12h`, `img`, `img_cr`, `img_o`, `ai`, `ao`, `image_count`)!
 * - Validates referenced `u("key")` keys against `usageSchema` (when declared).
 * - Executes up to **64 Cartesian smoke-test vectors** across `usageSchema` × sample requests and verifies finite `rawCost >= 0`.
 */
export function validateTaskBillingExpr(
  exprStr: string,
  usageSchema?: TaskUsageSchemaMap,
): {vectorCount: number; usedUsageKeys: string[]} {
  if (!exprStr || exprStr.trim() === '') {
    throw new TaskBillingIsolationError(
      'TASK_EXPR_EMPTY',
      'Task billing expression is required',
    );
  }

  if (exprUsesFixedPricing(exprStr)) {
    throw new TaskBillingIsolationError(
      'TASK_EXPR_FORBIDS_FIXED',
      'Task billing expressions forbid fixed() — return USD cost directly from u() / numeric expressions',
    );
  }

  if (exprUsesChatQuantities(exprStr)) {
    throw new TaskBillingIsolationError(
      'TASK_EXPR_FORBIDS_CHAT_VARS',
      'Task billing expressions forbid the 13 chat token/image_count variables; use u("fact") instead',
    );
  }

  const usedKeys = [...exprUsedUsageKeys(exprStr)].sort();
  if (usageSchema && Object.keys(usageSchema).length > 0) {
    for (const k of usedKeys) {
      if (!Object.prototype.hasOwnProperty.call(usageSchema, k)) {
        throw new TaskBillingIsolationError(
          'TASK_EXPR_UNKNOWN_USAGE_KEY',
          `Task billing expression references undeclared u("${k}") key`,
        );
      }
    }
  }

  const vectors = buildTaskCartesianSmokeVectors(usageSchema);
  const nowMs = Date.now();
  for (const vec of vectors) {
    for (const reqCtx of TASK_SAMPLE_REQUESTS) {
      const evalRes = evaluateTieredExpr(
        exprStr,
        {p: 0, c: 0, len: 0, usageFacts: vec},
        nowMs,
        reqCtx,
      );
      if (!Number.isFinite(evalRes.rawCost) || evalRes.rawCost < 0) {
        throw new TaskBillingIsolationError(
          'TASK_EXPR_SMOKE_FAILED',
          `Task billing expression produced invalid cost (${evalRes.rawCost}) on smoke vector ${JSON.stringify(vec)}`,
        );
      }
    }
  }

  return {vectorCount: vectors.length, usedUsageKeys: usedKeys};
}

function parseJsonStringRecord(raw: string): Record<string, string> {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim() !== '') {
          out[k] = v.trim();
        }
      }
      return out;
    }
  } catch {
    // Ignore malformed JSON
  }
  return {};
}

function parseJsonNumberRecord(raw: string): Record<string, number> {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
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

export interface ResolvedTaskPricingPlan {
  readonly sourceLevel:
    | 'plugin_client_model'
    | 'plugin_mapped_model'
    | 'client_model_expr'
    | 'mapped_model_expr'
    | 'legacy_usd';
  readonly exprString?: string;
  readonly baseUsd: number;
  readonly otherRatios: Record<string, number>;
}

/**
 * 4-level task billing override lookup (`ROADMAP.md:390`):
 * 1. `billing_setting.plugin_billing_expr["<pluginKey>::<clientModel>"]`
 * 2. `billing_setting.plugin_billing_expr["<pluginKey>::<mappedModel>"]`
 * 3. `billing_setting.billing_expr["<clientModel>"]`
 * 4. `billing_setting.billing_expr["<mappedModel>"]`
 * Falls back to `ModelPrice` / `ModelRatio` + `task_pricing_setting` (`sora_size_ratio`, `vertex_resolution_4k_ratio`).
 * Shared models whose model-level `billing_expr` uses chat variables or `fixed()` require a `plugin_billing_expr` override!
 */
export function resolveTaskPricingPlan(params: {
  optionCenter: OptionCenter;
  pluginKey: string;
  clientModel: string;
  mappedModel: string;
  requestBody?: Record<string, unknown>;
  usageSchema?: TaskUsageSchemaMap;
  sharedWithChat?: boolean;
}): ResolvedTaskPricingPlan {
  const {optionCenter, pluginKey, clientModel, mappedModel} = params;
  const pluginExprMap = parseJsonStringRecord(
    optionCenter.get('billing_setting.plugin_billing_expr'),
  );
  const modelExprMap = parseJsonStringRecord(
    optionCenter.get('billing_setting.billing_expr'),
  );
  const modelModeMap = parseJsonStringRecord(
    optionCenter.get('billing_setting.billing_mode'),
  );

  // Level 1: `<pluginKey>::<clientModel>`
  const lvl1Key = `${pluginKey}::${clientModel}`;
  if (pluginExprMap[lvl1Key]) {
    validateTaskBillingExpr(pluginExprMap[lvl1Key]!, params.usageSchema);
    return {
      sourceLevel: 'plugin_client_model',
      exprString: pluginExprMap[lvl1Key]!,
      baseUsd: 0,
      otherRatios: {},
    };
  }

  // Level 2: `<pluginKey>::<mappedModel>`
  const lvl2Key = `${pluginKey}::${mappedModel}`;
  if (mappedModel !== clientModel && pluginExprMap[lvl2Key]) {
    validateTaskBillingExpr(pluginExprMap[lvl2Key]!, params.usageSchema);
    return {
      sourceLevel: 'plugin_mapped_model',
      exprString: pluginExprMap[lvl2Key]!,
      baseUsd: 0,
      otherRatios: {},
    };
  }

  // Level 3: client model's `tiered_expr`
  if (
    modelExprMap[clientModel] &&
    (modelModeMap[clientModel] ?? 'tiered_expr') === 'tiered_expr'
  ) {
    const candidate = modelExprMap[clientModel]!;
    if (
      params.sharedWithChat ||
      exprUsesChatQuantities(candidate) ||
      exprUsesFixedPricing(candidate)
    ) {
      throw new TaskBillingIsolationError(
        'TASK_SHARED_MODEL_REQUIRES_PLUGIN_OVERRIDE',
        `Model "${clientModel}" has a chat billing expression; configure plugin_billing_expr["${lvl1Key}"] for task isolation`,
      );
    }
    validateTaskBillingExpr(candidate, params.usageSchema);
    return {
      sourceLevel: 'client_model_expr',
      exprString: candidate,
      baseUsd: 0,
      otherRatios: {},
    };
  }

  // Level 4: mapped model's `tiered_expr`
  if (
    mappedModel !== clientModel &&
    modelExprMap[mappedModel] &&
    (modelModeMap[mappedModel] ?? 'tiered_expr') === 'tiered_expr'
  ) {
    const candidate = modelExprMap[mappedModel]!;
    if (
      params.sharedWithChat ||
      exprUsesChatQuantities(candidate) ||
      exprUsesFixedPricing(candidate)
    ) {
      throw new TaskBillingIsolationError(
        'TASK_SHARED_MODEL_REQUIRES_PLUGIN_OVERRIDE',
        `Mapped model "${mappedModel}" has a chat billing expression; configure plugin_billing_expr["${lvl2Key}"] for task isolation`,
      );
    }
    validateTaskBillingExpr(candidate, params.usageSchema);
    return {
      sourceLevel: 'mapped_model_expr',
      exprString: candidate,
      baseUsd: 0,
      otherRatios: {},
    };
  }

  // Legacy USD fallback + `task_pricing_setting` (`sora_size_ratio`, `vertex_resolution_4k_ratio`)
  const modelPriceMap = parseJsonNumberRecord(optionCenter.get('ModelPrice'));
  const modelRatioMap = parseJsonNumberRecord(optionCenter.get('ModelRatio'));
  const baseUsd =
    modelPriceMap[clientModel] ??
    modelPriceMap[mappedModel] ??
    (modelRatioMap[clientModel] ?? modelRatioMap[mappedModel] ?? 0.1) * 0.002;

  const otherRatios: Record<string, number> = {};
  const body = params.requestBody ?? {};

  if (pluginKey === 'sora' || clientModel.toLowerCase().includes('sora')) {
    const size = typeof body.size === 'string' ? body.size.trim() : '';
    if (size) {
      const soraRatios = parseJsonNumberRecord(
        optionCenter.get('task_pricing_setting.sora_size_ratio'),
      );
      if (soraRatios[size] && soraRatios[size]! > 0) {
        otherRatios.sora_size_ratio = Math.min(100, soraRatios[size]!);
      }
    }
  }

  const resStr =
    typeof body.resolution === 'string'
      ? body.resolution.trim().toLowerCase()
      : '';
  if (
    resStr === '4k' &&
    (pluginKey === 'vertex-ai' ||
      pluginKey === 'google' ||
      clientModel.toLowerCase().includes('veo'))
  ) {
    const veoRatios = parseJsonNumberRecord(
      optionCenter.get('task_pricing_setting.vertex_resolution_4k_ratio'),
    );
    for (const [prefix, mult] of Object.entries(veoRatios)) {
      if (
        (clientModel.toLowerCase().includes(prefix.toLowerCase()) ||
          mappedModel.toLowerCase().includes(prefix.toLowerCase())) &&
        mult > 0
      ) {
        otherRatios.vertex_resolution_4k_ratio = Math.min(100, mult);
        break;
      }
    }
  }

  return {
    sourceLevel: 'legacy_usd',
    baseUsd,
    otherRatios,
  };
}

/**
 * Evaluates pre-submit or completion task quota using zero-tolerance checked/strict rounding (`ROADMAP.md:390, 446`).
 */
export function computeTaskQuota(params: {
  plan: ResolvedTaskPricingPlan;
  usageFacts: Record<string, number | string | boolean>;
  quotaPerUnit: number;
  groupRatio: number;
  adjustMultiplier?: number;
  inheritedOtherRatios?: Readonly<Record<string, number>>;
  requestContext?: TieredRequestContext;
  strictPreConsume: boolean;
  nowMs?: number;
}): {
  quota: number;
  rawUsd: number;
  effectiveOtherRatios: Record<string, number>;
} {
  const effectiveOtherRatios: Record<string, number> = {
    ...(params.inheritedOtherRatios ?? {}),
    ...params.plan.otherRatios,
  };
  if (
    params.adjustMultiplier !== undefined &&
    Number.isFinite(params.adjustMultiplier) &&
    params.adjustMultiplier >= 0
  ) {
    // Bound user/plugin multiplier before pre-consumption (Rule 2: `ROADMAP.md:446`)
    effectiveOtherRatios.plugin_adjust = Math.min(
      1000,
      params.adjustMultiplier,
    );
  }

  let combinedMultiplier = 1;
  for (const m of Object.values(effectiveOtherRatios)) {
    if (Number.isFinite(m) && m >= 0) {
      combinedMultiplier *= Math.min(1000, m);
    }
  }

  if (params.plan.exprString) {
    const evalOut = evaluateTieredExpr(
      params.plan.exprString,
      {p: 0, c: 0, len: 0, usageFacts: params.usageFacts},
      params.nowMs ?? Date.now(),
      params.requestContext,
    );
    const rawUsd = Math.max(0, evalOut.rawCost) * combinedMultiplier;
    if (params.strictPreConsume) {
      const conv = convertExprCostToQuotaStrict({
        rawCost: rawUsd,
        quotaPerUnit: params.quotaPerUnit,
        groupRatio: params.groupRatio,
        mode: 'task_usd',
      });
      return {quota: conv.quota, rawUsd, effectiveOtherRatios};
    }
    const conv = convertExprCostToQuotaChecked({
      rawCost: rawUsd,
      quotaPerUnit: params.quotaPerUnit,
      groupRatio: params.groupRatio,
      mode: 'task_usd',
    });
    return {quota: conv.quota, rawUsd, effectiveOtherRatios};
  }

  const rawUsd = Math.max(0, params.plan.baseUsd) * combinedMultiplier;
  const rawQuotaFloat = rawUsd * params.quotaPerUnit * params.groupRatio;
  const quota = params.strictPreConsume
    ? quotaRoundStrict(rawQuotaFloat)
    : quotaRoundChecked(rawQuotaFloat).quota;
  return {quota, rawUsd, effectiveOtherRatios};
}

// ============================================================================
// Built-in Factory Task Drivers (11) & Host Protocol Bridges (2) (`ROADMAP.md:388, 393`)
// ============================================================================

export interface FactoryTaskPluginSpec {
  readonly key: string;
  readonly version: string;
  readonly name: string;
  readonly author: string;
  readonly description: string;
  readonly ownRoutePrefix?: string;
  readonly meta: PluginMetadataManifest;
  readonly source: string;
}

function buildDriverSource(meta: PluginMetadataManifest): string {
  return `module.exports = {
  meta: ${JSON.stringify(meta, null, 2)},
  submit(input, ctx) {
    const body = (input && input.body) || {};
    const duration = Number(body.duration || body.seconds || 5);
    return {
      action: (input && input.action) || 'generate',
      upstreamPath: '/v1/tasks/submit',
      payload: body,
      usageFacts: {
        duration: isFinite(duration) && duration > 0 ? duration : 5,
        count: Number(body.n || 1),
        resolution: String(body.resolution || '720p')
      }
    };
  },
  adjustBillingOnSubmit(input) {
    const body = (input && input.body) || {};
    const n = Number(body.n || 1);
    return { multiplier: isFinite(n) && n > 1 ? Math.min(16, n) : 1 };
  },
  poll(input) {
    return {
      status: (input && input.upstreamStatus) || 'IN_PROGRESS',
      progress: (input && input.progress) || '50%'
    };
  },
  adjustBillingOnComplete(input) {
    const data = (input && input.data) || {};
    if (data.usageFacts && typeof data.usageFacts === 'object') {
      return { usageFacts: data.usageFacts };
    }
    return {};
  }
};
`;
}

function makeBuiltinDriver(params: {
  key: string;
  name: string;
  description: string;
  models: string[];
  ownRoutePrefix?: string;
  routes: Array<{method: string; path: string; action?: string}>;
  pollingMode?: 'per_task' | 'batch';
  submitResponseTypes?: Array<'json' | 'sse'>;
  retainResult?: boolean;
}): FactoryTaskPluginSpec {
  const meta: PluginMetadataManifest = {
    key: params.key,
    version: '1.0.0',
    name: params.name,
    author: 'openrouter',
    description: params.description,
    upstreams: ['new_api'],
    models: params.models,
    pollingMode: params.pollingMode ?? 'per_task',
    submitResponseTypes: params.submitResponseTypes ?? ['json'],
    retainResult: params.retainResult ?? true,
    usageSchema: {
      duration: {type: 'number', min: 1, max: 60},
      count: {type: 'number', min: 1, max: 8},
      resolution: {type: 'string', enum: ['480p', '720p', '1080p', '4k']},
      audio: {type: 'boolean'},
    },
    routes: params.routes,
  };
  return {
    key: params.key,
    version: '1.0.0',
    name: params.name,
    author: 'openrouter',
    description: params.description,
    ...(params.ownRoutePrefix ? {ownRoutePrefix: params.ownRoutePrefix} : {}),
    meta,
    source: buildDriverSource(meta),
  };
}

/**
 * Exact **11 built-in task driver plugins** + **2 host protocol bridges** (`ROADMAP.md:388, 393`):
 * `sora`, `kling`, `vidu`, `sunoapi`, `alibaba`, `doubao`, `google`, `hailuo`, `jimeng`, `vertex-ai`, `xai`,
 * plus `openai_responses` and `openai_image`.
 */
export const FACTORY_TASK_PLUGINS: readonly FactoryTaskPluginSpec[] = [
  makeBuiltinDriver({
    key: 'sora',
    name: 'OpenAI Sora Video Driver',
    description: 'OpenAI Sora async video generation & remix task driver',
    models: ['sora-2', 'sora-2-pro', 'sora'],
    ownRoutePrefix: '/sora',
    routes: [
      {method: 'POST', path: '/sora/v1/videos', action: 'generate'},
      {method: 'GET', path: '/sora/v1/videos/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'kling',
    name: 'Kling AI Video Driver',
    description: 'Kuaishou Kling text-to-video and image-to-video async driver',
    models: ['kling-v1', 'kling-v1-6', 'kling-v2-master'],
    ownRoutePrefix: '/kling',
    routes: [
      {
        method: 'POST',
        path: '/kling/v1/videos/text2video',
        action: 'text2video',
      },
      {
        method: 'POST',
        path: '/kling/v1/videos/image2video',
        action: 'image2video',
      },
      {method: 'GET', path: '/kling/v1/videos/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'vidu',
    name: 'Vidu Video Driver',
    description: 'Shengshu Vidu async video synthesis task driver',
    models: ['vidu-2.0', 'vidu-q1'],
    ownRoutePrefix: '/vidu',
    routes: [
      {method: 'POST', path: '/vidu/ent/v2/text2video', action: 'text2video'},
      {
        method: 'GET',
        path: '/vidu/ent/v2/tasks/:task_id/creations',
        action: 'query',
      },
    ],
  }),
  makeBuiltinDriver({
    key: 'sunoapi',
    name: 'Suno Music Driver',
    description:
      'Suno AI async music & lyrics generation driver (batch polling)',
    models: ['chirp-v3-5', 'chirp-v4'],
    ownRoutePrefix: '/suno',
    pollingMode: 'batch',
    routes: [
      {method: 'POST', path: '/suno/submit/music', action: 'music'},
      {method: 'POST', path: '/suno/submit/lyrics', action: 'lyrics'},
      {method: 'GET', path: '/suno/fetch/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'alibaba',
    name: 'Alibaba Wanxiang Video & Image Driver',
    description: 'DashScope Wanx async video/image task driver',
    models: ['wan2.1-t2v-turbo', 'wan2.1-t2v-plus'],
    ownRoutePrefix: '/ali',
    routes: [
      {
        method: 'POST',
        path: '/ali/api/v1/services/aigc/video-generation/video-synthesis',
        action: 'generate',
      },
      {method: 'GET', path: '/ali/api/v1/tasks/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'doubao',
    name: 'ByteDance Doubao Seedance Video Driver',
    description: 'VolcEngine Ark Doubao async video task driver',
    models: ['doubao-seedance-1-0-pro', 'doubao-seaweed'],
    routes: [
      {method: 'POST', path: '/contents/generations/tasks', action: 'generate'},
      {
        method: 'GET',
        path: '/contents/generations/tasks/:task_id',
        action: 'query',
      },
    ],
  }),
  makeBuiltinDriver({
    key: 'google',
    name: 'Google Gemini Veo Driver',
    description: 'Google AI Studio Veo :predictLongRunning video driver',
    models: ['veo-2.0-generate-001', 'veo-3.0-generate-preview'],
    ownRoutePrefix: '/google',
    routes: [
      {method: 'POST', path: '/google/operations/generate', action: 'generate'},
      {method: 'GET', path: '/google/operations/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'hailuo',
    name: 'MiniMax Hailuo Video Driver',
    description: 'MiniMax Hailuo T2V/I2V async video generation driver',
    models: ['video-01', 'T2V-01-Director', 'I2V-01-live'],
    routes: [
      {method: 'POST', path: '/v1/video_generation', action: 'generate'},
      {method: 'GET', path: '/v1/query/video_generation', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'jimeng',
    name: 'Jimeng Dreamina Video & Image Driver',
    description: 'VolcEngine Jimeng async video and creative image task driver',
    models: ['jimeng-video-3.0', 'jimeng-image-3.0'],
    ownRoutePrefix: '/jimeng',
    routes: [
      {method: 'POST', path: '/jimeng/v1/generate', action: 'generate'},
      {method: 'GET', path: '/jimeng/v1/tasks/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'vertex-ai',
    name: 'Google Cloud Vertex AI Veo Driver',
    description: 'Vertex AI Veo 3.1 long-running operation task driver',
    models: ['veo-3.1', 'veo-3.1-fast-generate', 'veo-3.1-generate'],
    ownRoutePrefix: '/vertex-ai',
    routes: [
      {
        method: 'POST',
        path: '/vertex-ai/predictLongRunning',
        action: 'generate',
      },
      {method: 'GET', path: '/vertex-ai/operations/:task_id', action: 'query'},
    ],
  }),
  makeBuiltinDriver({
    key: 'xai',
    name: 'xAI Aurora Async Media Driver',
    description: 'xAI async media generation task driver',
    models: ['grok-2-aurora-async'],
    routes: [
      {method: 'POST', path: '/v1/generations', action: 'generate'},
      {method: 'GET', path: '/v1/generations/:task_id', action: 'query'},
    ],
  }),
  // Host protocol bridge 1: `openai_responses` (`POST /v1/responses`, `GET /v1/responses/:response_id`)
  makeBuiltinDriver({
    key: 'openai_responses',
    name: 'OpenAI Background Responses Bridge',
    description:
      'Serves async background OpenAI /v1/responses with 4-level observation concurrency limits (128/32/4/2)',
    models: ['o3-deep-research', 'o4-mini-deep-research'],
    submitResponseTypes: ['json', 'sse'],
    routes: [],
  }),
  // Host protocol bridge 2: `openai_image` (`POST /v1/images/{generations,edits}`)
  makeBuiltinDriver({
    key: 'openai_image',
    name: 'OpenAI Synchronous Image Task Bridge',
    description:
      'Bridges async image task drivers onto /v1/images/generations and /v1/images/edits with synchronous polling',
    models: [],
    routes: [],
  }),
];
