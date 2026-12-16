import {Decimal} from 'decimal.js';
import {
  RELAY_FORMAT_CLAUDE,
  cacheCreationTokensTotal,
  cacheWrite12hTokens,
  type RelayFormat,
  type Usage,
} from '@openrouter/relaykit';

import {ChannelType} from '../../channel_service/domain/channel.js';
import {DEFAULT_PRICES} from '../../system_service/service/default_pricing.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {PriceData} from '../domain/price_data.js';
import {
  quotaFromDecimalChecked,
  quotaRoundChecked,
  type QuotaClamp,
  type QuotaSysErrorLogger,
} from '../domain/quota_math.js';
import {getQuotaPerUnit} from './pricing_engine.js';
import {
  evaluateTieredExpr,
  resolveAutoExcludedTokenParams,
  type TieredBillingSnapshot,
} from './tiered_expr_runtime.js';
import {
  buildToolPriceIndex,
  calculateToolCallSurcharge,
  TOOL_PRICE_OPTION_KEY,
  type ToolSurchargeItem,
} from './tool_pricing.js';

/** Full breakdown computed by `calculateTextQuotaSummary` (`new-api/service/text_quota.go`). */
export interface TextQuotaSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheTokens: number;
  cacheCreationTokens: number;
  cacheCreationTokens5m: number;
  cacheCreationTokens1h: number;
  cacheCreationTokens12h: number;
  cacheWriteTokens: number;
  imageTokens: number;
  audioTokens: number;
  outputAudioTokens: number;
  modelName: string;
  modelPrice: number;
  quota: number;
  isClaudeUsageSemantic: boolean;
  usageSemantic: string;
  audioInputPrice: number;
  toolSurchargeItems: ToolSurchargeItem[];
  toolCallSurchargeQuota: Decimal;
  fixedPriceBilling: boolean;
  tieredBillingApplied: boolean;
  matchedTier?: string;
  billingUnit?: 'token' | 'request';
  fixedPrice?: number;
  hasBillableUsage: boolean;
  firstClamp: QuotaClamp | null;
}

// Infer unreported cache writes only when the upstream cost uses the built-in prices.
export function calcOpenRouterCacheCreateTokens(
  usage: Usage,
  priceData: PriceData,
  onSysError?: QuotaSysErrorLogger,
): number {
  const prices = priceData.prices;
  if (prices.CacheWritePrice === undefined || prices.InputPrice === undefined)
    return 0;
  const cost = typeof usage.cost === 'number' ? usage.cost : Number.NaN;
  if (!Number.isFinite(cost)) {
    return 0;
  }

  const quotaPrice = prices.InputPrice / 1_000_000;
  const promptCacheCreatePrice = prices.CacheWritePrice / 1_000_000;
  const promptCacheReadPrice =
    (prices.CachedInputPrice ?? prices.InputPrice) / 1_000_000;
  const completionPrice = (prices.OutputPrice ?? prices.InputPrice) / 1_000_000;

  const denom = promptCacheCreatePrice - quotaPrice;
  if (denom === 0) {
    return 0;
  }

  const totalPromptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;
  const promptCacheReadTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;

  const rawValue =
    (cost -
      totalPromptTokens * quotaPrice +
      promptCacheReadTokens * (quotaPrice - promptCacheReadPrice) -
      completionTokens * completionPrice) /
    denom;

  const {quota, clamp} = quotaRoundChecked(rawValue, onSysError);
  if (clamp !== null) {
    return -1;
  }
  return quota;
}

/** Calculates audio/Realtime token quota (`new-api/service/quota.go:calculateAudioQuota`). */
export function calculateAudioQuota(params: {
  inputTextTokens: number;
  inputAudioTokens: number;
  outputTextTokens: number;
  outputAudioTokens: number;
  inputCachedTokens?: number;
  priceData: PriceData;
  quotaPerUnit: number;
  onSysError?: QuotaSysErrorLogger;
}): {quota: number; clamp: QuotaClamp | null} {
  const {priceData, quotaPerUnit} = params;
  if (priceData.usePrice)
    return quotaFromDecimalChecked(
      new Decimal(priceData.modelPrice).mul(quotaPerUnit),
      params.onSysError,
    );
  const cost = priceData.quotaForTokens(
    {
      input: params.inputTextTokens,
      output: params.outputTextTokens,
      cachedInput: params.inputCachedTokens,
      audioInput: params.inputAudioTokens,
      audioOutput: params.outputAudioTokens,
    },
    quotaPerUnit,
  );
  return quotaFromDecimalChecked(cost, params.onSysError);
}

/** Input parameters for `calculateTextQuotaSummary`. */
export interface CalculateTextQuotaInput {
  readonly billingModelName: string;
  readonly priceData: PriceData;
  readonly tieredSnapshot?: TieredBillingSnapshot | null;
  readonly usage: Usage | null;
  readonly estimatePromptTokens: number;
  readonly finalRequestRelayFormat: RelayFormat;
  readonly channelType: number;
  readonly isResponsesMode: boolean;
  readonly builtInToolCounts?: Readonly<Record<string, number>>;
  readonly optionCenter: OptionCenter;
  readonly nowMs?: number;
  readonly onSysError?: QuotaSysErrorLogger;
  readonly onWarn?: (msg: string) => void;
}

// Cache reads and writes are included in OpenAI prompt totals but separate in Claude usage.
export function calculateTextQuotaSummary(
  input: CalculateTextQuotaInput,
): TextQuotaSummary {
  const {priceData, optionCenter} = input;
  const quotaPerUnit = getQuotaPerUnit(optionCenter);

  let firstClamp: QuotaClamp | null = null;
  const captureClamp = (clamp: QuotaClamp | null): void => {
    if (clamp !== null && firstClamp === null) {
      firstClamp = clamp;
    }
  };

  const effectiveUsage: Usage = input.usage
    ? structuredClone(input.usage)
    : {
        prompt_tokens: input.estimatePromptTokens,
        completion_tokens: 0,
        total_tokens: input.estimatePromptTokens,
      };

  const usageSemantic =
    effectiveUsage.usage_semantic && effectiveUsage.usage_semantic !== ''
      ? effectiveUsage.usage_semantic
      : input.finalRequestRelayFormat === RELAY_FORMAT_CLAUDE
        ? 'anthropic'
        : 'openai';
  const isClaudeUsageSemantic = usageSemantic === 'anthropic';

  const legacyClaudeDerived =
    input.finalRequestRelayFormat !== RELAY_FORMAT_CLAUDE &&
    !effectiveUsage.usage_source &&
    !effectiveUsage.usage_semantic &&
    ((effectiveUsage.claude_cache_creation_5_m_tokens ?? 0) > 0 ||
      (effectiveUsage.claude_cache_creation_1_h_tokens ?? 0) > 0);

  let promptTokens = effectiveUsage.prompt_tokens ?? 0;
  const completionTokens = effectiveUsage.completion_tokens ?? 0;
  const totalTokens = promptTokens + completionTokens;
  const cacheTokens = effectiveUsage.prompt_tokens_details?.cached_tokens ?? 0;
  let cacheCreationTokens = cacheCreationTokensTotal(
    effectiveUsage.prompt_tokens_details,
  );
  const cacheCreationTokens5m =
    effectiveUsage.claude_cache_creation_5_m_tokens ?? 0;
  const cacheCreationTokens1h =
    effectiveUsage.claude_cache_creation_1_h_tokens ?? 0;
  const cacheCreationTokens12h =
    !isClaudeUsageSemantic && !legacyClaudeDerived
      ? cacheWrite12hTokens(effectiveUsage.prompt_tokens_details)
      : 0;
  cacheCreationTokens = Math.max(
    cacheCreationTokens,
    cacheCreationTokens5m + cacheCreationTokens1h + cacheCreationTokens12h,
  );
  const imageTokens = effectiveUsage.prompt_tokens_details?.image_tokens ?? 0;
  const audioTokens = effectiveUsage.prompt_tokens_details?.audio_tokens ?? 0;
  const outputAudioTokens =
    effectiveUsage.completion_tokens_details?.audio_tokens ?? 0;

  const isOpenRouterClaudeBilling =
    input.channelType === ChannelType.OpenRouter && isClaudeUsageSemantic;
  if (isOpenRouterClaudeBilling) {
    promptTokens -= cacheTokens;
    const isUsingCustomSettings =
      priceData.usePrice ||
      (
        [
          'InputPrice',
          'OutputPrice',
          'CachedInputPrice',
          'CacheWritePrice',
        ] as const
      ).some(
        (key) =>
          priceData.prices[key] !== DEFAULT_PRICES[key][input.billingModelName],
      );
    if (
      cacheCreationTokens === 0 &&
      priceData.prices.CacheWritePrice !== undefined &&
      effectiveUsage.cost !== undefined &&
      effectiveUsage.cost !== 0 &&
      !isUsingCustomSettings
    ) {
      const maybeCacheCreation = calcOpenRouterCacheCreateTokens(
        effectiveUsage,
        priceData,
        input.onSysError,
      );
      if (maybeCacheCreation >= 0 && promptTokens >= maybeCacheCreation) {
        cacheCreationTokens = maybeCacheCreation;
      }
    }
    promptTokens -= cacheCreationTokens;
  }

  const toolIndex = buildToolPriceIndex(
    optionCenter.get(TOOL_PRICE_OPTION_KEY),
  );
  const {items: toolSurchargeItems, surchargeQuota: toolCallSurchargeQuota} =
    calculateToolCallSurcharge({
      toolIndex,
      builtInToolCounts: input.builtInToolCounts ?? {},
      isResponsesMode: input.isResponsesMode,
      billingModelName: input.billingModelName,
      quotaPerUnit,
      onWarn: input.onWarn,
    });

  const audioInputPrice =
    audioTokens > 0 ? (priceData.prices.AudioInputPrice ?? 0) : 0;
  let finalQuota = 0;
  let positiveCost = false;
  if (!input.tieredSnapshot) {
    let quotaCost: Decimal;
    if (priceData.usePrice) {
      quotaCost = new Decimal(priceData.modelPrice).mul(quotaPerUnit);
    } else {
      const split = isClaudeUsageSemantic || legacyClaudeDerived;
      const cached =
        effectiveUsage.prompt_tokens_details?.cached_tokens_details;
      const cachedImages = Math.min(
        imageTokens,
        cacheTokens,
        Math.max(0, cached?.image_tokens ?? 0),
      );
      const cachedAudio = Math.min(
        audioTokens,
        cacheTokens - cachedImages,
        Math.max(0, cached?.audio_tokens ?? 0),
      );
      const imageInput = imageTokens - cachedImages;
      const audioInput = audioTokens - cachedAudio;
      const inputTokens =
        promptTokens -
        imageInput -
        audioInput -
        (split ? 0 : cacheTokens + cacheCreationTokens);
      quotaCost = priceData.quotaForTokens(
        {
          input: Math.max(0, inputTokens),
          output: Math.max(0, completionTokens - outputAudioTokens),
          cachedInput: cacheTokens,
          write: Math.max(
            0,
            cacheCreationTokens -
              cacheCreationTokens1h -
              cacheCreationTokens12h,
          ),
          write1h: cacheCreationTokens1h,
          write12h: cacheCreationTokens12h,
          imageInput,
          audioInput,
          audioOutput: outputAudioTokens,
        },
        quotaPerUnit,
      );
    }
    const total = quotaCost.add(toolCallSurchargeQuota);
    positiveCost = total.gt(0);
    const result = quotaFromDecimalChecked(total, input.onSysError);
    finalQuota = result.quota;
    captureClamp(result.clamp);
  }

  let fixedPriceBilling = priceData.usePrice;
  let tieredBillingApplied = false;
  let matchedTier: string | undefined;
  let billingUnit: 'token' | 'request' | undefined;
  let fixedPrice: number | undefined;

  const hasBillableTokensOrTools =
    totalTokens > 0 ||
    (isClaudeUsageSemantic &&
      (cacheTokens > 0 ||
        cacheCreationTokens > 0 ||
        cacheCreationTokens5m > 0 ||
        cacheCreationTokens1h > 0)) ||
    !toolCallSurchargeQuota.isZero();

  if (input.tieredSnapshot) {
    const snap = input.tieredSnapshot;
    const excludedTokens = resolveAutoExcludedTokenParams(snap.exprString, {
      isClaudeSemantic: isClaudeUsageSemantic,
      promptTokens,
      completionTokens,
      cacheReadTokens: cacheTokens,
      cacheCreationTokens,
      cacheCreation5mTokens: cacheCreationTokens5m,
      cacheCreation1hTokens: cacheCreationTokens1h,
      cacheCreation12hTokens: cacheCreationTokens12h,
      imageInputTokens: imageTokens,
      cachedImageInputTokens:
        effectiveUsage.prompt_tokens_details?.cached_tokens_details
          ?.image_tokens ?? 0,
      imageOutputTokens:
        effectiveUsage.completion_tokens_details?.image_tokens ?? 0,
      audioInputTokens: audioTokens,
      audioOutputTokens: outputAudioTokens,
      imageCount: snap.estimatedImageCount ?? 1,
    });

    const evalOut = evaluateTieredExpr(
      snap.exprString,
      excludedTokens,
      input.nowMs,
      snap.requestContext,
    );

    tieredBillingApplied = true;
    matchedTier = evalOut.matchedTier;
    billingUnit = evalOut.billingUnit;
    fixedPrice = evalOut.fixedPrice;
    fixedPriceBilling = evalOut.billingUnit === 'request';

    // Use `snap.quotaPerUnit` frozen at request start (`ROADMAP.md:209`), rounded via `QuotaRound`!
    const actualQuotaRaw = (evalOut.rawCost / 1_000_000) * snap.quotaPerUnit;
    const roundedTiered = quotaRoundChecked(actualQuotaRaw, input.onSysError);
    captureClamp(roundedTiered.clamp);

    if (toolCallSurchargeQuota.isZero()) {
      finalQuota =
        hasBillableTokensOrTools || fixedPriceBilling ? roundedTiered.quota : 0;
    } else {
      const composed = quotaFromDecimalChecked(
        new Decimal(actualQuotaRaw).add(toolCallSurchargeQuota),
        input.onSysError,
      );
      captureClamp(composed.clamp);
      finalQuota = composed.quota;
    }
    // CRITICAL (`ROADMAP.md:223`): minimum charge of `1` NEVER applies to `tiered_expr`!
  } else {
    const hasBillable = fixedPriceBilling || hasBillableTokensOrTools;
    if (!hasBillable) {
      finalQuota = 0;
    } else if (positiveCost && finalQuota === 0) {
      finalQuota = 1;
    }
  }

  const hasBillableUsage = fixedPriceBilling || hasBillableTokensOrTools;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheTokens,
    cacheCreationTokens,
    cacheCreationTokens5m,
    cacheCreationTokens1h,
    cacheCreationTokens12h,
    cacheWriteTokens: cacheCreationTokens,
    imageTokens,
    audioTokens,
    outputAudioTokens,
    modelName: input.billingModelName,
    modelPrice: priceData.modelPrice,
    quota: finalQuota,
    isClaudeUsageSemantic,
    usageSemantic,
    audioInputPrice,
    toolSurchargeItems,
    toolCallSurchargeQuota,
    fixedPriceBilling,
    tieredBillingApplied,
    matchedTier,
    billingUnit,
    fixedPrice,
    hasBillableUsage,
    firstClamp,
  };
}
