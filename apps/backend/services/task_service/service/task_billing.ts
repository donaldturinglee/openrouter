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

/** Exact 64-vector Cartesian smoke-test cap for task `u()` expressions (`ROADMAP.md:390, 399`). */
export const MAX_TASK_CARTESIAN_SMOKE_VECTORS = 64;

export type TaskUsageSchemaMap = Record<
  string,
  {
    type: 'number' | 'string' | 'boolean';
    min?: number;
    max?: number;
    enum?: Array<string | number>;
  }
>;

export const TASK_USAGE_SCHEMA: TaskUsageSchemaMap = {
  duration: {type: 'number', min: 1, max: 60},
  count: {type: 'number', min: 1, max: 8},
  resolution: {type: 'string', enum: ['480p', '720p', '1080p', '4k']},
  audio: {type: 'boolean'},
};

export class TaskBillingIsolationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TaskBillingIsolationError';
    this.code = code;
  }
}

/**
 * Generates up to **64** deterministic Cartesian product vectors across a task driver's `usageSchema` (`ROADMAP.md:390, 399`).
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
    | 'driver_client_model'
    | 'driver_mapped_model'
    | 'client_model_expr'
    | 'mapped_model_expr'
    | 'legacy_usd';
  readonly exprString?: string;
  readonly baseUsd: number;
  readonly otherRatios: Record<string, number>;
}

/**
 * 4-level task billing override lookup (`ROADMAP.md:390`):
 * 1. `billing_setting.task_billing_expr["<driverKey>::<clientModel>"]`
 * 2. `billing_setting.task_billing_expr["<driverKey>::<mappedModel>"]`
 * 3. `billing_setting.billing_expr["<clientModel>"]`
 * 4. `billing_setting.billing_expr["<mappedModel>"]`
 * Falls back to `ModelPrice` / `ModelRatio` + `task_pricing_setting` (`sora_size_ratio`, `vertex_resolution_4k_ratio`).
 * Shared models whose model-level `billing_expr` uses chat variables or `fixed()` require a `task_billing_expr` override!
 */
export function resolveTaskPricingPlan(params: {
  optionCenter: OptionCenter;
  driverKey: string;
  clientModel: string;
  mappedModel: string;
  requestBody?: Record<string, unknown>;
  usageSchema?: TaskUsageSchemaMap;
  sharedWithChat?: boolean;
}): ResolvedTaskPricingPlan {
  const {optionCenter, driverKey, clientModel, mappedModel} = params;
  const taskExprMap = parseJsonStringRecord(
    optionCenter.get('billing_setting.task_billing_expr'),
  );
  const modelExprMap = parseJsonStringRecord(
    optionCenter.get('billing_setting.billing_expr'),
  );
  const modelModeMap = parseJsonStringRecord(
    optionCenter.get('billing_setting.billing_mode'),
  );

  // Level 1: `<driverKey>::<clientModel>`
  const lvl1Key = `${driverKey}::${clientModel}`;
  if (taskExprMap[lvl1Key]) {
    validateTaskBillingExpr(taskExprMap[lvl1Key]!, params.usageSchema);
    return {
      sourceLevel: 'driver_client_model',
      exprString: taskExprMap[lvl1Key]!,
      baseUsd: 0,
      otherRatios: {},
    };
  }

  // Level 2: `<driverKey>::<mappedModel>`
  const lvl2Key = `${driverKey}::${mappedModel}`;
  if (mappedModel !== clientModel && taskExprMap[lvl2Key]) {
    validateTaskBillingExpr(taskExprMap[lvl2Key]!, params.usageSchema);
    return {
      sourceLevel: 'driver_mapped_model',
      exprString: taskExprMap[lvl2Key]!,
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
        'TASK_SHARED_MODEL_REQUIRES_TASK_OVERRIDE',
        `Model "${clientModel}" has a chat billing expression; configure task_billing_expr["${lvl1Key}"] for task isolation`,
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
        'TASK_SHARED_MODEL_REQUIRES_TASK_OVERRIDE',
        `Mapped model "${mappedModel}" has a chat billing expression; configure task_billing_expr["${lvl2Key}"] for task isolation`,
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

  if (driverKey === 'sora' || clientModel.toLowerCase().includes('sora')) {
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
    (driverKey === 'vertex-ai' ||
      driverKey === 'google' ||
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
    // Bound task multiplier before pre-consumption (Rule 2: `ROADMAP.md:446`)
    effectiveOtherRatios.task_adjust = Math.min(1000, params.adjustMultiplier);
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
        mode: 'task_usd',
      });
      return {quota: conv.quota, rawUsd, effectiveOtherRatios};
    }
    const conv = convertExprCostToQuotaChecked({
      rawCost: rawUsd,
      quotaPerUnit: params.quotaPerUnit,
      mode: 'task_usd',
    });
    return {quota: conv.quota, rawUsd, effectiveOtherRatios};
  }

  const rawUsd = Math.max(0, params.plan.baseUsd) * combinedMultiplier;
  const rawQuotaFloat = rawUsd * params.quotaPerUnit;
  const quota = params.strictPreConsume
    ? quotaRoundStrict(rawQuotaFloat)
    : quotaRoundChecked(rawQuotaFloat).quota;
  return {quota, rawUsd, effectiveOtherRatios};
}
