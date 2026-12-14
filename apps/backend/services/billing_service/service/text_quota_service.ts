import {Decimal} from 'decimal.js';
import {
  RELAY_FORMAT_CLAUDE,
  cacheCreationTokensTotal,
  cacheWrite12hTokens,
  type RelayFormat,
  type Usage,
} from '@openrouter/relaykit';

import {ChannelType} from '../../channel_service/domain/channel.js';
import {DEFAULT_MODEL_RATIO} from '../../system_service/service/default_ratios.js';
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
  type RequestRuleTrace,
  type TieredBillingSnapshot,
} from './tiered_expr_runtime.js';
import {
  buildToolPriceIndex,
  calculateToolCallSurcharge,
  getGeminiInputAudioPricePerMillionTokens,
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
  completionRatio: number;
  cacheRatio: number;
  imageRatio: number;
  modelRatio: number;
  groupRatio: number;
  modelPrice: number;
  cacheCreationRatio: number;
  cacheCreationRatio5m: number;
  cacheCreationRatio1h: number;
  cacheCreationRatio12h: number;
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
  requestRules?: RequestRuleTrace[];
  hasBillableUsage: boolean;
  firstClamp: QuotaClamp | null;
}

function hasCustomModelRatio(modelName: string, currentRatio: number): boolean {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_MODEL_RATIO, modelName)) {
    return true;
  }
  return currentRatio !== DEFAULT_MODEL_RATIO[modelName];
}

/**
 * Back-calculates Claude prompt cache creation tokens from OpenRouter `usage.cost`
 * when default model ratios are in use (`new-api/service/quota.go:CalcOpenRouterCacheCreateTokens`).
 */
export function calcOpenRouterCacheCreateTokens(
  usage: Usage,
  priceData: PriceData,
  quotaPerUnit: number,
  onSysError?: QuotaSysErrorLogger,
): number {
  if (priceData.cacheCreationRatio === 1 || quotaPerUnit <= 0) {
    return 0;
  }
  const cost = typeof usage.cost === 'number' ? usage.cost : Number.NaN;
  if (!Number.isFinite(cost)) {
    return 0;
  }

  const quotaPrice = priceData.modelRatio / quotaPerUnit;
  const promptCacheCreatePrice = quotaPrice * priceData.cacheCreationRatio;
  const promptCacheReadPrice = quotaPrice * priceData.cacheRatio;
  const completionPrice = quotaPrice * priceData.completionRatio;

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
  usePrice: boolean;
  modelPrice: number;
  modelRatio: number;
  completionRatio: number;
  audioRatio: number;
  audioCompletionRatio: number;
  groupRatio: number;
  quotaPerUnit: number;
  onSysError?: QuotaSysErrorLogger;
}): {quota: number; clamp: QuotaClamp | null} {
  if (params.usePrice) {
    const quotaDec = new Decimal(params.modelPrice)
      .mul(new Decimal(params.quotaPerUnit))
      .mul(new Decimal(params.groupRatio));
    return quotaFromDecimalChecked(quotaDec, params.onSysError);
  }

  const ratio = new Decimal(params.groupRatio).mul(
    new Decimal(params.modelRatio),
  );
  let quotaDec = new Decimal(params.inputTextTokens)
    .add(
      new Decimal(params.outputTextTokens).mul(
        new Decimal(params.completionRatio),
      ),
    )
    .add(
      new Decimal(params.inputAudioTokens).mul(new Decimal(params.audioRatio)),
    )
    .add(
      new Decimal(params.outputAudioTokens)
        .mul(new Decimal(params.audioRatio))
        .mul(new Decimal(params.audioCompletionRatio)),
    )
    .mul(ratio);

  const totalTokens =
    params.inputTextTokens +
    params.inputAudioTokens +
    params.outputTextTokens +
    params.outputAudioTokens;
  if (!ratio.isZero() && totalTokens > 0 && quotaDec.lte(0)) {
    quotaDec = new Decimal(1);
  }

  return quotaFromDecimalChecked(quotaDec, params.onSysError);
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

/**
 * Computes final request settlement quota across all legacy and `tiered_expr` rules (`text_quota.go`):
 * - Subtracts image, Gemini audio, and (for non-Claude) cache-read & cache-write tokens from `baseTokens`, clamped `>= 0`.
 * - Bills Claude unlabeled + 5m writes at `1x` `CacheCreationRatio` and 1h writes at `1.6x`; non-Claude 12h writes at `2x`.
 * - Back-calculates OpenRouter Claude cache writes from `usage.cost` when default ratios apply.
 * - Bills output audio tokens (`outputAudio * audioRatio * audioCompletionRatio`) and Gemini audio input (`$/1M`).
 * - Applies `OtherRatios` BEFORE adding `ToolCallSurchargeQuota`.
 * - Enforces minimum charge of `1` quota ONLY on legacy billing when `!ratio.isZero() && hasBillableUsage()`, NEVER on `tiered_expr`!
 */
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
      hasCustomModelRatio(input.billingModelName, priceData.modelRatio);
    if (
      cacheCreationTokens === 0 &&
      priceData.cacheCreationRatio !== 1 &&
      effectiveUsage.cost !== undefined &&
      effectiveUsage.cost !== 0 &&
      !isUsingCustomSettings
    ) {
      const maybeCacheCreation = calcOpenRouterCacheCreateTokens(
        effectiveUsage,
        priceData,
        quotaPerUnit,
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
      groupRatio: priceData.groupRatioInfo.groupRatio,
      quotaPerUnit,
      onWarn: input.onWarn,
    });

  let audioInputPrice = 0;
  let legacyQuota: number;

  const dPromptTokens = new Decimal(promptTokens);
  const dCacheTokens = new Decimal(cacheTokens);
  const dImageTokens = new Decimal(imageTokens);
  const dAudioTokens = new Decimal(audioTokens);
  const dCompletionTokens = new Decimal(completionTokens);
  const dOutputAudioTokens = new Decimal(outputAudioTokens);
  const dCachedCreationTokens = new Decimal(cacheCreationTokens);

  const dCompletionRatio = new Decimal(priceData.completionRatio);
  const dCacheRatio = new Decimal(priceData.cacheRatio);
  const dImageRatio = new Decimal(priceData.imageRatio);
  const dModelRatio = new Decimal(priceData.modelRatio);
  const dGroupRatio = new Decimal(priceData.groupRatioInfo.groupRatio);
  const dModelPrice = new Decimal(priceData.modelPrice);
  const dCacheCreationRatio = new Decimal(priceData.cacheCreationRatio);
  const dCacheCreationRatio5m = new Decimal(priceData.cacheCreation5mRatio);
  const dCacheCreationRatio1h = new Decimal(priceData.cacheCreation1hRatio);
  const dCacheCreationRatio12h = new Decimal(priceData.cacheCreation12hRatio);
  const dQuotaPerUnit = new Decimal(quotaPerUnit);

  const ratio = dModelRatio.mul(dGroupRatio);

  if (!priceData.usePrice) {
    let baseTokens = dPromptTokens;

    let cachedTokensWithRatio = new Decimal(0);
    if (!dCacheTokens.isZero()) {
      if (!isClaudeUsageSemantic && !legacyClaudeDerived) {
        baseTokens = baseTokens.sub(dCacheTokens);
      }
      cachedTokensWithRatio = dCacheTokens.mul(dCacheRatio);
    }

    let cachedCreationTokensWithRatio = new Decimal(0);
    const hasSplitCacheCreation =
      cacheCreationTokens5m > 0 || cacheCreationTokens1h > 0;
    if (!dCachedCreationTokens.isZero() || hasSplitCacheCreation) {
      if (!isClaudeUsageSemantic && !legacyClaudeDerived) {
        baseTokens = baseTokens.sub(dCachedCreationTokens);
        const d12h = new Decimal(cacheCreationTokens12h);
        cachedCreationTokensWithRatio = dCachedCreationTokens
          .sub(d12h)
          .mul(dCacheCreationRatio)
          .add(d12h.mul(dCacheCreationRatio12h));
      } else {
        const remaining = Math.max(
          cacheCreationTokens - cacheCreationTokens5m - cacheCreationTokens1h,
          0,
        );
        cachedCreationTokensWithRatio = new Decimal(remaining)
          .mul(dCacheCreationRatio)
          .add(new Decimal(cacheCreationTokens5m).mul(dCacheCreationRatio5m))
          .add(new Decimal(cacheCreationTokens1h).mul(dCacheCreationRatio1h));
      }
    }

    let imageTokensWithRatio = new Decimal(0);
    if (!dImageTokens.isZero()) {
      baseTokens = baseTokens.sub(dImageTokens);
      imageTokensWithRatio = dImageTokens.mul(dImageRatio);
    }

    let audioInputQuota = new Decimal(0);
    let audioInputTokensWithRatio = new Decimal(0);
    if (!dAudioTokens.isZero()) {
      audioInputPrice = getGeminiInputAudioPricePerMillionTokens(
        input.billingModelName,
      );
      if (audioInputPrice > 0) {
        baseTokens = baseTokens.sub(dAudioTokens);
        audioInputQuota = new Decimal(audioInputPrice)
          .div(new Decimal(1_000_000))
          .mul(dAudioTokens)
          .mul(dGroupRatio)
          .mul(dQuotaPerUnit);
      } else if (priceData.audioRatio !== 1) {
        baseTokens = baseTokens.sub(dAudioTokens);
        audioInputTokensWithRatio = dAudioTokens.mul(
          new Decimal(priceData.audioRatio),
        );
      }
    }

    // Clamp `baseTokens >= 0` so overlapping cache/modality counts never produce a negative charge.
    if (baseTokens.isNegative()) {
      baseTokens = new Decimal(0);
    }

    const promptQuota = baseTokens
      .add(cachedTokensWithRatio)
      .add(imageTokensWithRatio)
      .add(cachedCreationTokensWithRatio)
      .add(audioInputTokensWithRatio);

    let completionQuota: Decimal;
    if (outputAudioTokens > 0) {
      const nonAudioCompletion = Math.max(
        0,
        completionTokens - outputAudioTokens,
      );
      completionQuota = new Decimal(nonAudioCompletion)
        .mul(dCompletionRatio)
        .add(
          dOutputAudioTokens
            .mul(new Decimal(priceData.audioRatio))
            .mul(new Decimal(priceData.audioCompletionRatio)),
        );
    } else {
      completionQuota = dCompletionTokens.mul(dCompletionRatio);
    }

    let quotaCalc = promptQuota
      .add(completionQuota)
      .mul(ratio)
      .add(audioInputQuota);

    // Apply `OtherRatios` BEFORE adding `ToolPrice` surcharges (`ROADMAP.md:223`).
    quotaCalc = priceData.applyOtherRatiosToDecimal(quotaCalc);
    quotaCalc = quotaCalc.add(toolCallSurchargeQuota);

    if (!ratio.isZero() && quotaCalc.lte(0)) {
      quotaCalc = new Decimal(1);
    }
    const res = quotaFromDecimalChecked(quotaCalc, input.onSysError);
    legacyQuota = res.quota;
    captureClamp(res.clamp);
  } else {
    let quotaCalc = dModelPrice.mul(dQuotaPerUnit).mul(dGroupRatio);
    quotaCalc = priceData.applyOtherRatiosToDecimal(quotaCalc);
    quotaCalc = quotaCalc.add(toolCallSurchargeQuota);
    const res = quotaFromDecimalChecked(quotaCalc, input.onSysError);
    legacyQuota = res.quota;
    captureClamp(res.clamp);
  }

  let fixedPriceBilling = priceData.usePrice;
  let tieredBillingApplied = false;
  let matchedTier: string | undefined;
  let billingUnit: 'token' | 'request' | undefined;
  let fixedPrice: number | undefined;
  let requestRules: RequestRuleTrace[] | undefined;
  let finalQuota = legacyQuota;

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
    requestRules = evalOut.requestRules;
    fixedPriceBilling = evalOut.billingUnit === 'request';
    if (fixedPriceBilling) {
      audioInputPrice = 0;
    }

    // Use `snap.quotaPerUnit` frozen at request start (`ROADMAP.md:209`), rounded via `QuotaRound`!
    const actualQuotaBeforeGroup =
      (evalOut.rawCost / 1_000_000) * snap.quotaPerUnit;
    const roundedTiered = quotaRoundChecked(
      actualQuotaBeforeGroup * snap.groupRatio,
      input.onSysError,
    );
    captureClamp(roundedTiered.clamp);

    if (toolCallSurchargeQuota.isZero()) {
      finalQuota =
        hasBillableTokensOrTools || fixedPriceBilling ? roundedTiered.quota : 0;
    } else {
      const composed = quotaFromDecimalChecked(
        new Decimal(actualQuotaBeforeGroup)
          .mul(new Decimal(snap.groupRatio))
          .add(toolCallSurchargeQuota),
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
    } else if (!ratio.isZero() && finalQuota === 0) {
      finalQuota = 1;
    }
  }

  const hasBillableUsage = fixedPriceBilling || hasBillableTokensOrTools;
  const cacheWriteTokens =
    cacheCreationTokens5m > 0 || cacheCreationTokens1h > 0
      ? Math.max(
          cacheCreationTokens,
          cacheCreationTokens5m + cacheCreationTokens1h,
        )
      : cacheCreationTokens;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheTokens,
    cacheCreationTokens,
    cacheCreationTokens5m,
    cacheCreationTokens1h,
    cacheCreationTokens12h,
    cacheWriteTokens,
    imageTokens,
    audioTokens,
    outputAudioTokens,
    modelName: input.billingModelName,
    completionRatio: priceData.completionRatio,
    cacheRatio: priceData.cacheRatio,
    imageRatio: priceData.imageRatio,
    modelRatio: priceData.modelRatio,
    groupRatio: priceData.groupRatioInfo.groupRatio,
    modelPrice: priceData.modelPrice,
    cacheCreationRatio: priceData.cacheCreationRatio,
    cacheCreationRatio5m: priceData.cacheCreation5mRatio,
    cacheCreationRatio1h: priceData.cacheCreation1hRatio,
    cacheCreationRatio12h: priceData.cacheCreation12hRatio,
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
    ...(requestRules && requestRules.length > 0 ? {requestRules} : {}),
    hasBillableUsage,
    firstClamp,
  };
}
