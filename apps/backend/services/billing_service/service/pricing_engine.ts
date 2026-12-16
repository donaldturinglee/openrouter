import {
  ERROR_CODE_MODEL_PRICE_ERROR,
  NewApiError,
  RELAY_FORMAT_OPENAI_REALTIME,
  type RelayFormat,
} from '@openrouter/relaykit';

import {
  BUILTIN_BILLING_EXPR,
  TOKEN_PRICE_KEYS,
  type TokenPrices,
  baseModelName,
  formatMatchingModelName,
} from '../../system_service/service/default_pricing.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {PriceData} from '../domain/price_data.js';
import {
  DEFAULT_QUOTA_PER_UNIT,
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

// Parsing the same price maps for every model in a directory would be quadratic.
const optionMaps = new WeakMap<
  OptionCenter,
  Map<string, {raw: string; map: Record<string, unknown>}>
>();
function lookup(options: OptionCenter, key: string, model: string): unknown {
  let maps = optionMaps.get(options);
  if (!maps) {
    maps = new Map();
    optionMaps.set(options, maps);
  }
  const raw = options.get(key);
  let item = maps.get(key);
  if (item?.raw !== raw) {
    let map: Record<string, unknown> = {};
    try {
      const obj: unknown = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj))
        map = obj as Record<string, unknown>;
    } catch {
      // A missing configuration is handled as an unpriced model below.
    }
    item = {raw, map};
    maps.set(key, item);
  }
  return Object.hasOwn(item.map, model) ? item.map[model] : undefined;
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

export type ModelPricing =
  | {mode: 'tiered_expr'; expr: string}
  | {mode: 'fixed_price'; modelPrice: number}
  | {mode: 'unit_price'; prices: TokenPrices}
  | {mode: 'unconfigured'};

/** Explicit expressions take precedence, followed by per-call and token prices, then built-in expressions. */
export function resolveModelPricing(
  model: string,
  options: OptionCenter,
): ModelPricing {
  return resolvePricingValues(model, (key, name) => lookup(options, key, name));
}

export function resolvePricingValues(
  model: string,
  get: (key: string, name: string) => unknown,
): ModelPricing {
  const formatted = formatMatchingModelName(model);
  const read = (key: string) =>
    get(key, model) ?? (model !== formatted ? get(key, formatted) : undefined);
  const mode = read('billing_setting.billing_mode');
  const builtin = Object.hasOwn(BUILTIN_BILLING_EXPR, formatted)
    ? BUILTIN_BILLING_EXPR[formatted]
    : undefined;
  const expr = read('billing_setting.billing_expr') ?? builtin;
  if (mode === 'tiered_expr')
    return {mode: 'tiered_expr', expr: typeof expr === 'string' ? expr : ''};
  const fixed = read('ModelPrice');
  if (typeof fixed === 'number' && fixed >= 0)
    return {mode: 'fixed_price', modelPrice: fixed};
  if (typeof read('InputPrice') === 'number') {
    const prices: TokenPrices = {};
    for (const key of TOKEN_PRICE_KEYS) {
      const value =
        key.startsWith('Cache') || key === 'ImageInputPrice'
          ? get(key, model)
          : read(key);
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        prices[key] = value;
    }
    if (prices.InputPrice !== undefined) {
      prices.OutputPrice ??= prices.InputPrice;
      return {mode: 'unit_price', prices};
    }
  }
  if (mode !== 'unit_price' && builtin && typeof expr === 'string')
    return {mode: 'tiered_expr', expr};
  return {mode: 'unconfigured'};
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
    if (resolveModelPricing(candidate, optionCenter).mode !== 'unconfigured') {
      return candidate;
    }
  }
  return base;
}

/** Input to `prepareModelPricing` (`ModelPriceHelper`). */
export interface PrepareModelPricingInput {
  readonly originModelName: string;
  readonly promptTokens: number;
  readonly relayFormat: RelayFormat;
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
 * Computes usage `PriceData` and `TieredBillingSnapshot` (`new-api/relay/helper/price.go:ModelPriceHelper`).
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
  const precedence = resolveModelPricing(billingModelName, optionCenter);

  if (precedence.mode === 'unconfigured') {
    throw new NewApiError(`Model price not configured: ${billingModelName}`, {
      statusCode: 400,
      errorType: 'new_api_error',
      errorCode: ERROR_CODE_MODEL_PRICE_ERROR,
      skipRetry: true,
      localError: true,
    });
  }

  const quotaPerUnit = getQuotaPerUnit(optionCenter);

  // Freeze the selected expression and ledger units for settlement.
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

      const snapshot: TieredBillingSnapshot = {
        billingMode: 'tiered_expr',
        modelName: billingModelName,
        exprString: exprStr,
        exprHash: computeExprHash(exprStr),
        quotaPerUnit,
        estimatedPromptTokens: input.promptTokens,
        estimatedTier: evalOut.matchedTier,
        estimatedBillingUnit: evalOut.billingUnit,
        estimatedFixedPrice: evalOut.fixedPrice,
        estimatedImageCount: evalOut.imageCount,
        requestContext: input.requestContext,
      };

      const priceData = new PriceData();

      return {
        billingModelName,
        priceData,
        tieredSnapshot: snapshot,
      };
    } catch (err) {
      throw toModelPriceError(err);
    }
  }

  return {
    billingModelName,
    priceData: new PriceData(precedence),
    tieredSnapshot: null,
  };
}
