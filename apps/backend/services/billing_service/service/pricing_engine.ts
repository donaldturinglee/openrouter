import {
  ERROR_CODE_MODEL_PRICE_ERROR,
  NewApiError,
  RELAY_FORMAT_OPENAI_REALTIME,
  type RelayFormat,
  type TokenCountMeta,
} from '@openrouter/relaykit';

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
  baseModelName,
  formatMatchingModelName,
  resolveCompletionRatioInfo,
} from '../../system_service/service/default_ratios.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {UserSettingJson} from '../../user_service/domain/user.js';
import {PriceData, type GroupRatioInfo} from '../domain/price_data.js';
import {
  CLAUDE_CACHE_CREATION_1H_MULTIPLIER,
  DEFAULT_QUOTA_PER_UNIT,
  OPENAI_CACHE_CREATION_12H_MULTIPLIER,
  QuotaClamp,
  UNSET_MODEL_FALLBACK_RATIO,
  quotaFromFloatStrict,
  quotaRoundStrict,
  type QuotaSysErrorLogger,
} from '../domain/quota_math.js';
import {resolveImageRequestCount} from './request_validation.js';
import {
  computeExprHash,
  evaluateTieredExpr,
  exprUsesFixedPricing,
  type TieredBillingSnapshot,
  type TieredRequestContext,
} from './tiered_expr_runtime.js';

const DEFAULT_CACHE_READ_FALLBACK = 1.0;
const DEFAULT_CREATE_CACHE_FALLBACK = 1.25;
const DEFAULT_IMAGE_RATIO_FALLBACK = 1.0;

const VALID_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const DEEPSEEK_V4_SUFFIXES = [
  '-none',
  '-low',
  '-medium',
  '-high',
  '-max',
] as const;

function parseNumericMap(raw: string): Record<string, number> {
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
    // Ignore malformed map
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
    // Ignore malformed map
  }
  return {};
}

function parseStringArray(raw: string): string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    // Ignore malformed array
  }
  return [];
}

/** Reads dynamic `QuotaPerUnit` from `OptionCenter` (default `500_000` = `$1.00 USD`). */
export function getQuotaPerUnit(optionCenter: OptionCenter): number {
  const val = optionCenter.getFloat('QuotaPerUnit', DEFAULT_QUOTA_PER_UNIT);
  return Number.isFinite(val) && val > 0 ? val : DEFAULT_QUOTA_PER_UNIT;
}

/** Validates and returns `quota_setting.pre_consume_multiplier` (`> 0` and finite, default `1`). */
export function getInputPreConsumeMultiplier(
  optionCenter: OptionCenter,
): number {
  const raw = optionCenter.get('quota_setting.pre_consume_multiplier').trim();
  const multiplier = raw === '' ? 1 : Number(raw);
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw new Error(
      'pre-consume multiplier must be a finite number greater than zero',
    );
  }
  return multiplier;
}

/** Resolves `GroupGroupRatio[userGroup][usingGroup]` when configured (`group_ratio.go:88`). */
export function getGroupGroupRatio(
  optionCenter: OptionCenter,
  userGroup: string,
  usingGroup: string,
): {found: boolean; ratio: number} {
  if (!userGroup || !usingGroup) {
    return {found: false, ratio: -1};
  }
  const raw =
    optionCenter.get('GroupGroupRatio') ||
    optionCenter.get('group_ratio_setting.group_group_ratio');
  if (!raw || raw.trim() === '') {
    return {found: false, ratio: -1};
  }
  try {
    const outer = JSON.parse(raw) as unknown;
    if (!outer || typeof outer !== 'object' || Array.isArray(outer)) {
      return {found: false, ratio: -1};
    }
    const inner = (outer as Record<string, unknown>)[userGroup];
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
      return {found: false, ratio: -1};
    }
    const ratio = (inner as Record<string, unknown>)[usingGroup];
    if (typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= 0) {
      return {found: true, ratio};
    }
  } catch {
    // Ignore malformed JSON
  }
  return {found: false, ratio: -1};
}

/** Resolves `GroupRatio[groupName]` (default `1.0` when unconfigured). */
export function getGroupRatio(
  optionCenter: OptionCenter,
  groupName: string,
): number {
  const map = parseNumericMap(
    optionCenter.get('GroupRatio') ||
      optionCenter.get('group_ratio_setting.group_ratio'),
  );
  const val = map[groupName];
  return val !== undefined && val >= 0 ? val : 1;
}

/** Resolves effective `GroupRatioInfo` for `(userGroup, usingGroup)` (`price.go:HandleGroupRatio`). */
export function resolveGroupRatioInfo(
  optionCenter: OptionCenter,
  userGroup: string,
  usingGroup: string,
): GroupRatioInfo {
  const special = getGroupGroupRatio(optionCenter, userGroup, usingGroup);
  if (special.found) {
    return {
      groupRatio: special.ratio,
      groupSpecialRatio: special.ratio,
      hasSpecialRatio: true,
    };
  }
  return {
    groupRatio: getGroupRatio(optionCenter, usingGroup),
    groupSpecialRatio: -1,
    hasSpecialRatio: false,
  };
}

/** Parses `@key:value` modifiers attached to a model identifier (`model@effort:high@thinking:on`). */
export function parseModelModifiers(rawModelName: string): {
  readonly base: string;
  readonly modifiers: ReadonlyArray<{key: string; value: string}>;
  readonly hasModifiers: boolean;
} {
  const trimmed = rawModelName.trim();
  const firstAt = trimmed.indexOf('@');
  if (firstAt <= 0) {
    return {base: trimmed, modifiers: [], hasModifiers: false};
  }
  const base = trimmed.slice(0, firstAt);
  const tail = trimmed.slice(firstAt + 1);
  const modifiers: Array<{key: string; value: string}> = [];
  for (const segment of tail.split('@')) {
    const colon = segment.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const key = segment.slice(0, colon).trim().toLowerCase();
    const value = segment.slice(colon + 1).trim();
    if (key) {
      modifiers.push({key, value});
    }
  }
  return {base, modifiers, hasModifiers: modifiers.length > 0};
}

function shouldPreserveThinkingSuffix(
  optionCenter: OptionCenter,
  modelName: string,
): boolean {
  const blacklist = parseStringArray(
    optionCenter.get('global.thinking_model_blacklist'),
  );
  return blacklist.includes(modelName);
}

function parseDeepSeekV4ThinkingSuffix(modelName: string): {
  matched: boolean;
  base: string;
  effort: string;
} {
  const slashIdx = modelName.lastIndexOf('/');
  const prefix = slashIdx >= 0 ? modelName.slice(0, slashIdx + 1) : '';
  const bare = slashIdx >= 0 ? modelName.slice(slashIdx + 1) : modelName;
  if (!bare.startsWith('deepseek-v4')) {
    return {matched: false, base: modelName, effort: ''};
  }
  for (const suffix of DEEPSEEK_V4_SUFFIXES) {
    if (bare.endsWith(suffix) && bare.length > suffix.length) {
      return {
        matched: true,
        base: prefix + bare.slice(0, -suffix.length),
        effort: suffix.slice(1),
      };
    }
  }
  return {matched: false, base: modelName, effort: ''};
}

/**
 * Generates specificity-descending canonical billing model names (`<base>@effort:<e>@thinking:on`, `<base>@thinking:on|off`),
 * matching `new-api/setting/reasoning/suffix.go:CanonicalBillingModelNames`.
 */
export function canonicalBillingModelNames(
  modelName: string,
  optionCenter: OptionCenter,
): string[] {
  if (shouldPreserveThinkingSuffix(optionCenter, modelName)) {
    return [];
  }
  const spec = parseModelModifiers(modelName);
  let base = spec.base;

  let mode: 'unset' | 'on' | 'off' = 'unset';
  let effort = '';

  const lastByKey = new Map<string, number>();
  spec.modifiers.forEach((m, idx) => lastByKey.set(m.key, idx));

  spec.modifiers.forEach((m, idx) => {
    if (lastByKey.get(m.key) !== idx) {
      return;
    }
    if (m.key === 'thinking') {
      const lower = m.value.toLowerCase();
      if (lower === 'off' || lower === 'false' || lower === '0') {
        mode = 'off';
        effort = '';
      } else if (
        lower === 'on' ||
        lower === 'true' ||
        lower === 'adaptive' ||
        (/^\d+$/.test(lower) && Number(lower) > 0)
      ) {
        mode = 'on';
      }
    } else if (m.key === 'effort') {
      const lower = m.value.toLowerCase();
      if (VALID_EFFORTS.has(lower)) {
        if (lower === 'none') {
          mode = 'off';
          effort = '';
        } else {
          mode = 'on';
          effort = lower;
        }
      }
    }
  });

  if (mode === 'unset' && !shouldPreserveThinkingSuffix(optionCenter, base)) {
    const effortPreserved = parseStringArray(
      optionCenter.get('global.effort_tail_model_ids'),
    );
    if (!effortPreserved.includes(base)) {
      if (base.endsWith('-nothinking')) {
        base = base.slice(0, -'-nothinking'.length);
        mode = 'off';
      } else if (base.endsWith('-thinking')) {
        base = base.slice(0, -'-thinking'.length);
        mode = 'on';
      } else {
        for (const eff of [
          'minimal',
          'medium',
          'xhigh',
          'high',
          'low',
          'none',
        ] as const) {
          const suf = `-${eff}`;
          if (base.endsWith(suf) && base.length > suf.length) {
            base = base.slice(0, -suf.length);
            if (eff === 'none') {
              mode = 'off';
            } else {
              mode = 'on';
              effort = eff;
            }
            break;
          }
        }
      }
    }
  }

  if (mode === 'unset' || base === '') {
    return [];
  }

  const out: string[] = [];
  if (mode === 'off') {
    out.push(`${base}@thinking:off`);
  } else {
    if (effort !== '') {
      out.push(`${base}@effort:${effort}@thinking:on`);
    }
    out.push(`${base}@thinking:on`);
  }
  return Array.from(new Set(out.filter((n) => n !== '' && n !== base)));
}

/** Resolved 5-level pricing mode outcome for a model. */
export type ResolvedPricingPrecedence =
  | {
      readonly level: 1;
      readonly mode: 'tiered_expr';
      readonly expr: string;
      readonly source: 'explicit_tiered_expr';
    }
  | {
      readonly level: 2;
      readonly mode: 'fixed_price';
      readonly modelPrice: number;
      readonly matchName: string;
    }
  | {
      readonly level: 3;
      readonly mode: 'usage_ratio';
      readonly modelRatio: number;
      readonly matchName: string;
    }
  | {
      readonly level: 4;
      readonly mode: 'tiered_expr';
      readonly expr: string;
      readonly source: 'builtin_tiered_expr';
    }
  | {
      readonly level: 5;
      readonly mode: 'unset_fallback_ratio';
      readonly modelRatio: number;
      readonly matchName: string;
    }
  | {
      readonly level: 0;
      readonly mode: 'unconfigured';
      readonly matchName: string;
    };

/**
 * Evaluates the exact 5-level pricing precedence (`ROADMAP.md:221`):
 * (1) explicit `billing_mode === 'tiered_expr'` ->
 * (2) `ModelPrice` fixed per-call price ->
 * (3) configured `ModelRatio` usage ratio ->
 * (4) `BUILTIN_BILLING_EXPR` (only when no legacy price or ratio is configured) ->
 * (5) unset fallback ratio `37.5` (only when `SelfUseModeEnabled || AcceptUnsetRatioModel`; else unconfigured -> 400).
 */
export function resolveFiveLevelPricingPrecedence(
  modelName: string,
  optionCenter: OptionCenter,
  acceptUnsetRatioModel = false,
): ResolvedPricingPrecedence {
  const formatted = formatMatchingModelName(modelName);
  const persistedModes = parseStringMap(
    optionCenter.get('billing_setting.billing_mode'),
  );
  const persistedExprs = parseStringMap(
    optionCenter.get('billing_setting.billing_expr'),
  );

  const explicitMode =
    persistedModes[modelName] ?? persistedModes[formatted] ?? '';

  // Level 1: Explicit `billing_mode === "tiered_expr"` outranks both `ModelPrice` and `ModelRatio`.
  if (explicitMode === 'tiered_expr') {
    const expr =
      persistedExprs[modelName] ??
      persistedExprs[formatted] ??
      BUILTIN_BILLING_EXPR[modelName] ??
      BUILTIN_BILLING_EXPR[formatted] ??
      '';
    return {
      level: 1,
      mode: 'tiered_expr',
      expr,
      source: 'explicit_tiered_expr',
    };
  }

  const priceMap = parseNumericMap(optionCenter.get('ModelPrice'));
  const ratioMap = parseNumericMap(optionCenter.get('ModelRatio'));

  // Level 2: `ModelPrice` fixed per-call price (`FormatMatchingModelName` applied).
  const fixedPrice = Object.prototype.hasOwnProperty.call(priceMap, formatted)
    ? priceMap[formatted]
    : Object.prototype.hasOwnProperty.call(priceMap, modelName)
      ? priceMap[modelName]
      : undefined;
  if (fixedPrice !== undefined && fixedPrice >= 0) {
    return {
      level: 2,
      mode: 'fixed_price',
      modelPrice: fixedPrice,
      matchName: formatted,
    };
  }

  // Level 3: Configured `ModelRatio` usage ratio (`FormatMatchingModelName` applied).
  const configuredRatio = Object.prototype.hasOwnProperty.call(
    ratioMap,
    formatted,
  )
    ? ratioMap[formatted]
    : Object.prototype.hasOwnProperty.call(ratioMap, modelName)
      ? ratioMap[modelName]
      : undefined;
  if (configuredRatio !== undefined && configuredRatio >= 0) {
    return {
      level: 3,
      mode: 'usage_ratio',
      modelRatio: configuredRatio,
      matchName: formatted,
    };
  }

  // Level 4: Built-in `builtinBillingExpr` (when not explicitly forced to `"ratio"` and no legacy price/ratio exists).
  if (explicitMode !== 'ratio') {
    const builtinExpr =
      BUILTIN_BILLING_EXPR[modelName] ?? BUILTIN_BILLING_EXPR[formatted];
    if (builtinExpr) {
      const effectiveExpr =
        persistedExprs[modelName] ?? persistedExprs[formatted] ?? builtinExpr;
      return {
        level: 4,
        mode: 'tiered_expr',
        expr: effectiveExpr,
        source: 'builtin_tiered_expr',
      };
    }
  }

  // Level 5: Unset fallback ratio `37.5` (only when `SelfUseModeEnabled || AcceptUnsetRatioModel`).
  const selfUseEnabled = optionCenter.getBool('SelfUseModeEnabled', false);
  if (selfUseEnabled || acceptUnsetRatioModel) {
    return {
      level: 5,
      mode: 'unset_fallback_ratio',
      modelRatio: UNSET_MODEL_FALLBACK_RATIO,
      matchName: formatted,
    };
  }

  return {
    level: 0,
    mode: 'unconfigured',
    matchName: formatted,
  };
}

/**
 * Reports whether `name` has an explicit `ModelPrice`, configured `ModelRatio`, or `tiered_expr` entry.
 * Unset `37.5` self-use fallback never counts as configured (`price.go:HasPriceOrRatioEntry`).
 */
export function hasPriceOrRatioEntry(
  name: string,
  optionCenter: OptionCenter,
): boolean {
  const resolved = resolveFiveLevelPricingPrecedence(name, optionCenter, false);
  return resolved.level >= 1 && resolved.level <= 4;
}

/**
 * Resolves the billing model identifier (`price.go:resolveBillingModelName`):
 * (1) raw name if it has no `@` modifiers ->
 * (2) canonical `@effort`/`@thinking` names (most specific first) ->
 * (3) DeepSeek V4 base without thinking tail ->
 * (4) stripped `baseModelName` ->
 * falls back to `baseModelName` when none are configured.
 */
export function resolveBillingModelName(
  originModelName: string,
  optionCenter: OptionCenter,
): string {
  const candidates: string[] = [];
  const modSpec = parseModelModifiers(originModelName);
  if (!modSpec.hasModifiers) {
    candidates.push(originModelName);
  }
  candidates.push(...canonicalBillingModelNames(originModelName, optionCenter));

  const base = shouldPreserveThinkingSuffix(optionCenter, originModelName)
    ? originModelName
    : shouldPreserveThinkingSuffix(optionCenter, modSpec.base)
      ? modSpec.base
      : baseModelName(originModelName);

  const deepSeek = parseDeepSeekV4ThinkingSuffix(base);
  if (deepSeek.matched && !shouldPreserveThinkingSuffix(optionCenter, base)) {
    candidates.push(deepSeek.base);
  }
  candidates.push(base);

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (hasPriceOrRatioEntry(candidate, optionCenter)) {
      return candidate;
    }
  }
  return base;
}

/**
 * Lookups that MUST NOT apply `FormatMatchingModelName` (`ROADMAP.md:222`, `cache_ratio.go`, `model_ratio.go:660`):
 * `CacheRatio`, `CreateCacheRatio`, and `ImageRatio`.
 */
export function resolveExactSecondaryRatios(
  billingModelName: string,
  optionCenter: OptionCenter,
): {
  cacheRatio: number;
  hasCacheRatio: boolean;
  cacheCreationRatio: number;
  hasCreateCacheRatio: boolean;
  imageRatio: number;
  hasImageRatio: boolean;
} {
  const cacheMap = parseNumericMap(optionCenter.get('CacheRatio'));
  const createCacheMap = parseNumericMap(optionCenter.get('CreateCacheRatio'));
  const imageMap = parseNumericMap(optionCenter.get('ImageRatio'));

  const hasCacheRatio = Object.prototype.hasOwnProperty.call(
    cacheMap,
    billingModelName,
  );
  const hasCreateCacheRatio = Object.prototype.hasOwnProperty.call(
    createCacheMap,
    billingModelName,
  );
  const hasImageRatio = Object.prototype.hasOwnProperty.call(
    imageMap,
    billingModelName,
  );

  return {
    cacheRatio: hasCacheRatio
      ? cacheMap[billingModelName]!
      : DEFAULT_CACHE_READ_FALLBACK,
    hasCacheRatio,
    cacheCreationRatio: hasCreateCacheRatio
      ? createCacheMap[billingModelName]!
      : DEFAULT_CREATE_CACHE_FALLBACK,
    hasCreateCacheRatio,
    imageRatio: hasImageRatio
      ? imageMap[billingModelName]!
      : DEFAULT_IMAGE_RATIO_FALLBACK,
    hasImageRatio,
  };
}

/** Resolves `CompletionRatio`, `AudioRatio`, and `AudioCompletionRatio` (`FormatMatchingModelName` applied). */
export function resolveFormattedSecondaryRatios(
  billingModelName: string,
  optionCenter: OptionCenter,
): {
  completionRatio: number;
  completionLocked: boolean;
  audioRatio: number;
  containsAudioRatio: boolean;
  audioCompletionRatio: number;
  containsAudioCompletionRatio: boolean;
} {
  const formatted = formatMatchingModelName(billingModelName);
  const completionMap = parseNumericMap(optionCenter.get('CompletionRatio'));
  const audioMap = parseNumericMap(optionCenter.get('AudioRatio'));
  const audioCompMap = parseNumericMap(
    optionCenter.get('AudioCompletionRatio'),
  );

  const configuredComp = Object.prototype.hasOwnProperty.call(
    completionMap,
    formatted,
  )
    ? completionMap[formatted]
    : Object.prototype.hasOwnProperty.call(completionMap, billingModelName)
      ? completionMap[billingModelName]
      : undefined;
  const compInfo = resolveCompletionRatioInfo(billingModelName, configuredComp);

  const containsAudioRatio =
    Object.prototype.hasOwnProperty.call(audioMap, formatted) ||
    Object.prototype.hasOwnProperty.call(audioMap, billingModelName);
  const audioRatio = containsAudioRatio
    ? (audioMap[formatted] ?? audioMap[billingModelName] ?? 1)
    : 1;

  const containsAudioCompletionRatio =
    Object.prototype.hasOwnProperty.call(audioCompMap, formatted) ||
    Object.prototype.hasOwnProperty.call(audioCompMap, billingModelName);
  const audioCompletionRatio = containsAudioCompletionRatio
    ? (audioCompMap[formatted] ?? audioCompMap[billingModelName] ?? 1)
    : 1;

  return {
    completionRatio: compInfo.ratio,
    completionLocked: compInfo.locked,
    audioRatio,
    containsAudioRatio,
    audioCompletionRatio,
    containsAudioCompletionRatio,
  };
}

/** Returns independent copies of all 8 built-in default pricing maps (`GetDefaultPricingMaps`). */
export function getDefaultPricingMaps(): Record<
  string,
  Record<string, number>
> {
  return {
    ModelPrice: {...DEFAULT_MODEL_PRICE},
    ModelRatio: {...DEFAULT_MODEL_RATIO},
    CompletionRatio: {...DEFAULT_COMPLETION_RATIO},
    CacheRatio: {...DEFAULT_CACHE_RATIO},
    CreateCacheRatio: {...DEFAULT_CREATE_CACHE_RATIO},
    ImageRatio: {...DEFAULT_IMAGE_RATIO},
    AudioRatio: {...DEFAULT_AUDIO_RATIO},
    AudioCompletionRatio: {...DEFAULT_AUDIO_COMPLETION_RATIO},
  };
}

/** Input to `prepareModelPricing` (`ModelPriceHelper`). */
export interface PrepareModelPricingInput {
  readonly originModelName: string;
  readonly userGroup: string;
  readonly usingGroup: string;
  readonly promptTokens: number;
  readonly relayFormat: RelayFormat;
  readonly userSetting?: UserSettingJson;
  readonly tokenCountMeta?: TokenCountMeta;
  readonly isImageRequest?: boolean;
  readonly imageRequestN?: number;
  readonly requestContext?: TieredRequestContext;
  readonly optionCenter: OptionCenter;
  readonly nowMs?: number;
  readonly onSysError?: QuotaSysErrorLogger;
}

/** Output of `prepareModelPricing`, producing both `PriceData` and an optional `TieredBillingSnapshot`. */
export interface PreparedModelPricing {
  readonly billingModelName: string;
  readonly priceData: PriceData;
  readonly tieredSnapshot: TieredBillingSnapshot | null;
  readonly imageQuotaBeforeGroup: number;
}

function toModelPriceError(err: unknown): NewApiError {
  if (err instanceof NewApiError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new NewApiError(msg, {
    statusCode: 400,
    errorType: 'new_api_error',
    errorCode: ERROR_CODE_MODEL_PRICE_ERROR,
    skipRetry: true,
    localError: true,
  });
}

/**
 * Computes pre-consumption `PriceData` and `TieredBillingSnapshot` (`new-api/relay/helper/price.go:ModelPriceHelper`).
 * Enforces `*Strict` conversion so pre-consume overflows fail fast with HTTP 400 `model_price_error`.
 */
export function prepareModelPricing(
  input: PrepareModelPricingInput,
): PreparedModelPricing {
  const {optionCenter} = input;
  const resolvedBillingModel = resolveBillingModelName(
    input.originModelName,
    optionCenter,
  );
  const billingModelName = resolvedBillingModel || input.originModelName;
  const groupRatioInfo = resolveGroupRatioInfo(
    optionCenter,
    input.userGroup,
    input.usingGroup,
  );

  const acceptUnset = Boolean(
    input.userSetting?.accept_unset_model_ratio_model,
  );
  const precedence = resolveFiveLevelPricingPrecedence(
    billingModelName,
    optionCenter,
    acceptUnset,
  );

  if (precedence.mode === 'unconfigured') {
    throw new NewApiError(
      `Model price not configured: ${precedence.matchName}`,
      {
        statusCode: 400,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_MODEL_PRICE_ERROR,
        skipRetry: true,
        localError: true,
      },
    );
  }

  let preConsumeMultiplier: number;
  try {
    preConsumeMultiplier = getInputPreConsumeMultiplier(optionCenter);
  } catch (err) {
    throw toModelPriceError(err);
  }

  const enableFreeModelPreConsume = optionCenter.getBool(
    'quota_setting.enable_free_model_pre_consume',
    true,
  );
  const quotaPerUnit = getQuotaPerUnit(optionCenter);

  // Levels 1 & 4: `tiered_expr`
  if (precedence.mode === 'tiered_expr') {
    const exprStr = precedence.expr.trim();
    if (!exprStr) {
      throw toModelPriceError(
        new Error(
          `model ${billingModelName} is configured as tiered_expr but has no billing expression`,
        ),
      );
    }

    try {
      if (
        input.relayFormat === RELAY_FORMAT_OPENAI_REALTIME &&
        exprUsesFixedPricing(exprStr)
      ) {
        throw new Error('fixed pricing is not supported for Realtime requests');
      }

      const imageCount = input.isImageRequest
        ? resolveImageRequestCount(input.imageRequestN ?? 1)
        : 1;

      const evalOut = evaluateTieredExpr(
        exprStr,
        {
          p: input.promptTokens,
          c: 0,
          len: input.promptTokens,
          image_count: imageCount,
        },
        input.nowMs,
        input.requestContext,
      );

      let quotaBeforeGroup = (evalOut.rawCost / 1_000_000) * quotaPerUnit;
      if (evalOut.billingUnit !== 'request') {
        quotaBeforeGroup *= preConsumeMultiplier;
      }

      let preConsumedQuota = quotaRoundStrict(
        quotaBeforeGroup * groupRatioInfo.groupRatio,
        input.onSysError,
      );

      let freeModel = false;
      if (!enableFreeModelPreConsume && groupRatioInfo.groupRatio === 0) {
        preConsumedQuota = 0;
        freeModel = true;
      }

      const snapshot: TieredBillingSnapshot = {
        billingMode: 'tiered_expr',
        modelName: billingModelName,
        exprString: exprStr,
        exprHash: computeExprHash(exprStr),
        quotaPerUnit,
        groupRatio: groupRatioInfo.groupRatio,
        preConsumeMultiplier,
        estimatedPromptTokens: input.promptTokens,
        estimatedQuotaBeforeGroup: quotaBeforeGroup,
        estimatedQuotaAfterGroup: preConsumedQuota,
        estimatedTier: evalOut.matchedTier,
        estimatedBillingUnit: evalOut.billingUnit,
        estimatedFixedPrice: evalOut.fixedPrice,
        estimatedImageCount: evalOut.imageCount,
        requestContext: input.requestContext,
      };

      const priceData = new PriceData({
        freeModel,
        groupRatioInfo,
        quotaToPreConsume: preConsumedQuota,
      });

      return {
        billingModelName,
        priceData,
        tieredSnapshot: snapshot,
        imageQuotaBeforeGroup: 0,
      };
    } catch (err) {
      if (err instanceof QuotaClamp) {
        throw toModelPriceError(err);
      }
      throw toModelPriceError(err);
    }
  }

  // Level 2 (`fixed_price`) or Levels 3 & 5 (`usage_ratio` / `unset_fallback_ratio`)
  const usePrice = precedence.mode === 'fixed_price';
  let modelPrice = usePrice ? precedence.modelPrice : -1;
  const modelRatio = usePrice ? 1 : precedence.modelRatio;

  const exactSec = resolveExactSecondaryRatios(billingModelName, optionCenter);
  const formattedSec = resolveFormattedSecondaryRatios(
    billingModelName,
    optionCenter,
  );

  let preConsumedQuota = 0;
  let imageQuotaBeforeGroup = 0;

  try {
    if (!usePrice) {
      const preConsumedTokens = input.promptTokens * preConsumeMultiplier;
      const ratio = modelRatio * groupRatioInfo.groupRatio;
      preConsumedQuota = quotaFromFloatStrict(
        preConsumedTokens * ratio,
        input.onSysError,
      );
      if (input.isImageRequest) {
        imageQuotaBeforeGroup = preConsumedTokens * modelRatio;
      }
    } else {
      if (
        input.tokenCountMeta?.imagePriceRatio &&
        input.tokenCountMeta.imagePriceRatio !== 0
      ) {
        modelPrice = modelPrice * input.tokenCountMeta.imagePriceRatio;
      }
      if (input.isImageRequest) {
        imageQuotaBeforeGroup = modelPrice * quotaPerUnit;
      }
    }

    let freeModel = false;
    if (!enableFreeModelPreConsume) {
      if (groupRatioInfo.groupRatio === 0) {
        preConsumedQuota = 0;
        freeModel = true;
      } else if (usePrice && modelPrice === 0) {
        preConsumedQuota = 0;
        freeModel = true;
      } else if (!usePrice && modelRatio === 0) {
        preConsumedQuota = 0;
        freeModel = true;
      }
    }

    const priceData = new PriceData({
      freeModel,
      modelPrice,
      modelRatio,
      completionRatio: formattedSec.completionRatio,
      groupRatioInfo,
      usePrice,
      cacheRatio: exactSec.cacheRatio,
      imageRatio: exactSec.imageRatio,
      audioRatio: formattedSec.audioRatio,
      audioCompletionRatio: formattedSec.audioCompletionRatio,
      cacheCreationRatio: exactSec.cacheCreationRatio,
      cacheCreation5mRatio: exactSec.cacheCreationRatio,
      cacheCreation1hRatio:
        exactSec.cacheCreationRatio * CLAUDE_CACHE_CREATION_1H_MULTIPLIER,
      cacheCreation12hRatio:
        exactSec.cacheCreationRatio * OPENAI_CACHE_CREATION_12H_MULTIPLIER,
      quotaToPreConsume: preConsumedQuota,
    });

    if (usePrice && input.tokenCountMeta?.billingRatios) {
      for (const [name, r] of Object.entries(
        input.tokenCountMeta.billingRatios,
      )) {
        priceData.addOtherRatio(name, r);
      }
    }

    if (input.isImageRequest) {
      const count = resolveImageRequestCount(input.imageRequestN ?? 1);
      if (usePrice) {
        priceData.addOtherRatio('n', count);
      } else {
        priceData.quotaToPreConsume = quotaFromFloatStrict(
          priceData.applyOtherRatiosToFloat(
            imageQuotaBeforeGroup * groupRatioInfo.groupRatio,
          ),
          input.onSysError,
        );
      }
    }

    if (usePrice && !freeModel) {
      const rawPreConsume = priceData.applyOtherRatiosToFloat(
        modelPrice * quotaPerUnit * groupRatioInfo.groupRatio,
      );
      priceData.quotaToPreConsume = quotaFromFloatStrict(
        rawPreConsume,
        input.onSysError,
      );
    }

    return {
      billingModelName,
      priceData,
      tieredSnapshot: null,
      imageQuotaBeforeGroup,
    };
  } catch (err) {
    throw toModelPriceError(err);
  }
}

/**
 * Re-evaluates `tiered_expr` pre-consumption when auto-group selection or retry switches `usingGroup`
 * (`PrepareTieredBillingForSelectedGroup`), calling `session.reserve()` when the new group raises the reservation.
 */
export function recalculateTieredQuotaForGroup(
  snapshot: TieredBillingSnapshot,
  groupRatioInfo: GroupRatioInfo,
  enableFreeModelPreConsume: boolean,
  onSysError?: QuotaSysErrorLogger,
): {preConsumedQuota: number; freeModel: boolean} {
  snapshot.groupRatio = groupRatioInfo.groupRatio;
  let preConsumedQuota = quotaRoundStrict(
    snapshot.estimatedQuotaBeforeGroup * groupRatioInfo.groupRatio,
    onSysError,
  );
  let freeModel = false;
  if (!enableFreeModelPreConsume && groupRatioInfo.groupRatio === 0) {
    preConsumedQuota = 0;
    freeModel = true;
  }
  snapshot.estimatedQuotaAfterGroup = preConsumedQuota;
  return {preConsumedQuota, freeModel};
}
