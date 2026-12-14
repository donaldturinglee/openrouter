import {Decimal} from 'decimal.js';
import {
  ERROR_CODE_INVALID_REQUEST,
  ERROR_CODE_MODEL_PRICE_ERROR,
  NewApiError,
  isPlainRecord,
  type Usage,
} from '@openrouter/relaykit';

import {
  extractMultipartBoundary,
  getFirstMultipartField,
  parseMultipartFormData,
} from '../../../framework/web/multipart.js';
import type {StreamEndReasonValue} from '../../relay_service/service/relay_info.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {PriceData} from '../domain/price_data.js';
import {
  MAX_IMAGE_N,
  quotaFromDecimalChecked,
  quotaFromFloatStrict,
  quotaRoundChecked,
  quotaRoundStrict,
  type QuotaClamp,
  type QuotaSysErrorLogger,
} from '../domain/quota_math.js';
import type {BillingRelayContext} from './billing_session.js';
import {
  getInputPreConsumeMultiplier,
  getQuotaPerUnit,
} from './pricing_engine.js';
import {resolveImageRequestCount} from './request_validation.js';
import {
  evaluateTieredExpr,
  resolveAutoExcludedTokenParams,
  type RequestRuleTrace,
  type TieredBillingSnapshot,
} from './tiered_expr_runtime.js';

const MAX_IMAGE_REQUEST_N = MAX_IMAGE_N;

function invalidImageCountError(field: string, value: unknown): NewApiError {
  return new NewApiError(
    `invalid image count field "${field}": ${String(value)} (must be an integer in 1..${MAX_IMAGE_REQUEST_N})`,
    {
      statusCode: 400,
      errorType: 'invalid_request_error',
      errorCode: ERROR_CODE_INVALID_REQUEST,
      skipRetry: true,
      localError: true,
    },
  );
}

function validateProviderPositiveImageCount(
  field: string,
  raw: unknown,
): number {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw <= 0 ||
    raw > MAX_IMAGE_REQUEST_N
  ) {
    throw invalidImageCountError(field, raw);
  }
  return raw;
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim() !== '';
}

/**
 * Extracts the actual outbound image count from a post-override / post-conversion or passthrough payload
 * (`ROADMAP.md:279`, `new-api/relay/image_handler.go:OutboundImageCount`):
 * 1. Adaptor-specific `outboundImageCount` hook
 * 2. Gemini/Vertex Imagen `parameters.sampleCount` (defaults to `4` when `instances` array is present without `sampleCount`)
 * 3. Provider `parameters.n` (`0` rejected)
 * 4. Replicate `input.num_outputs`
 * 5. SiliconFlow `batch_size`
 * 6. Standard OpenAI `n` (absent or `0` means `1`, maximum `128`)
 */
export function extractOutboundImageCount(params: {
  outboundBody: Uint8Array | string;
  contentType?: string;
  adaptor?: {outboundImageCount?(rawBody: string): number | undefined};
}): number {
  const ct = (params.contentType ?? '').toLowerCase();
  if (extractMultipartBoundary(ct) !== null) {
    const bytes =
      typeof params.outboundBody === 'string'
        ? Buffer.from(params.outboundBody, 'utf8')
        : params.outboundBody;
    const form = parseMultipartFormData(bytes, params.contentType ?? '');
    const rawN = getFirstMultipartField(form, 'n');
    if (rawN === undefined || rawN.trim() === '') {
      return 1;
    }
    const parsedN = Number(rawN.trim());
    return resolveImageRequestCount(parsedN);
  }

  const bodyText =
    typeof params.outboundBody === 'string'
      ? params.outboundBody
      : Buffer.from(params.outboundBody).toString('utf8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    parsed = null;
  }

  if (isPlainRecord(parsed)) {
    if (isPlainRecord(parsed.parameters)) {
      if (parsed.parameters.sampleCount !== undefined) {
        return validateProviderPositiveImageCount(
          'parameters.sampleCount',
          parsed.parameters.sampleCount,
        );
      }
      if (parsed.parameters.n !== undefined) {
        return validateProviderPositiveImageCount(
          'parameters.n',
          parsed.parameters.n,
        );
      }
    }
    if (Array.isArray(parsed.instances)) {
      return 4;
    }
    if (isPlainRecord(parsed.input) && parsed.input.num_outputs !== undefined) {
      return validateProviderPositiveImageCount(
        'input.num_outputs',
        parsed.input.num_outputs,
      );
    }
    if (parsed.batch_size !== undefined) {
      return validateProviderPositiveImageCount(
        'batch_size',
        parsed.batch_size,
      );
    }
  }

  const adaptorCount = params.adaptor?.outboundImageCount?.(bodyText);
  if (adaptorCount !== undefined) {
    return validateProviderPositiveImageCount(
      'outboundImageCount',
      adaptorCount,
    );
  }

  if (isPlainRecord(parsed) && parsed.n !== undefined && parsed.n !== null) {
    return resolveImageRequestCount(parsed.n);
  }

  return 1;
}

/**
 * Re-evaluates and tops up image billing reservation right before upstream submission (`PrepareImageBillingForRequest`, `ROADMAP.md:225, 279`).
 *
 * - Skips re-reservation ONLY for token-only tiered image expressions (`tieredSnapshot.estimatedImageCount === undefined`),
 *   which preserve the `TrustQuotaUSD` bypass.
 * - For all other image requests, recomputes target reservation for `outboundImageCount` and calls `billing.reserve(targetQuota)`,
 *   which upgrades `requireAvailableQuota = true`, clears `trusted`, and fails with 403 before submitting in debt.
 */
export async function recheckOutboundImageBilling(params: {
  info: BillingRelayContext & {
    priceData: PriceData;
    tieredSnapshot: TieredBillingSnapshot | null;
  };
  outboundImageCount: number;
  optionCenter: OptionCenter;
  onSysError?: QuotaSysErrorLogger;
}): Promise<void> {
  const {info, outboundImageCount, optionCenter, onSysError} = params;

  // Token-only tiered image expressions (`EstimatedImageCount == nil`) skip `image_count` re-reservation and keep trust!
  if (
    info.tieredSnapshot !== null &&
    info.tieredSnapshot.estimatedImageCount === undefined
  ) {
    return;
  }

  const count = resolveImageRequestCount(outboundImageCount);
  info.imageRequestCount = count;

  const enableFreeModelPreConsume = optionCenter.getBool(
    'quota_setting.enable_free_model_pre_consume',
    true,
  );
  const groupRatio = info.priceData.groupRatioInfo.groupRatio;

  let targetQuota: number;
  try {
    if (info.tieredSnapshot !== null) {
      const snap = info.tieredSnapshot;
      const evalOut = evaluateTieredExpr(
        snap.exprString,
        {
          p: snap.estimatedPromptTokens,
          c: 0,
          len: snap.estimatedPromptTokens,
          image_count: count,
        },
        Date.now(),
        snap.requestContext,
      );
      let quotaBeforeGroup = (evalOut.rawCost / 1_000_000) * snap.quotaPerUnit;
      if (evalOut.billingUnit !== 'request') {
        quotaBeforeGroup *= snap.preConsumeMultiplier;
      }
      targetQuota =
        !enableFreeModelPreConsume && groupRatio === 0
          ? 0
          : quotaRoundStrict(quotaBeforeGroup * groupRatio, onSysError);

      info.tieredSnapshot = {
        ...snap,
        groupRatio,
        estimatedQuotaBeforeGroup: quotaBeforeGroup,
        estimatedQuotaAfterGroup: targetQuota,
        estimatedTier: evalOut.matchedTier,
        estimatedBillingUnit: evalOut.billingUnit,
        estimatedFixedPrice: evalOut.fixedPrice,
        estimatedImageCount: evalOut.imageCount ?? count,
      };
    } else if (info.priceData.usePrice) {
      const quotaPerUnit = getQuotaPerUnit(optionCenter);
      info.priceData.addOtherRatio('n', count);
      if (info.priceData.freeModel) {
        targetQuota = 0;
      } else {
        const raw = info.priceData.applyOtherRatiosToFloat(
          info.priceData.modelPrice * quotaPerUnit * groupRatio,
        );
        targetQuota = quotaFromFloatStrict(raw, onSysError);
      }
    } else {
      const mult = getInputPreConsumeMultiplier(optionCenter);
      const baseTokens = Math.max(
        1,
        info.priceData.quotaToPreConsume > 0 ? 0 : 0,
      );
      void baseTokens;
      if (info.priceData.freeModel) {
        targetQuota = 0;
      } else {
        info.priceData.addOtherRatio('n', count);
        const baseFloat =
          info.finalPreConsumedQuota > 0
            ? info.finalPreConsumedQuota
            : info.priceData.quotaToPreConsume;
        targetQuota =
          count > 1 && baseFloat > 0
            ? quotaFromFloatStrict(baseFloat * count * mult, onSysError)
            : info.priceData.quotaToPreConsume;
      }
    }
  } catch (err) {
    if (err instanceof NewApiError) {
      throw err;
    }
    throw new NewApiError(err instanceof Error ? err.message : String(err), {
      statusCode: 400,
      errorType: 'new_api_error',
      errorCode: ERROR_CODE_MODEL_PRICE_ERROR,
      skipRetry: true,
      localError: true,
    });
  }

  info.priceData.quotaToPreConsume = targetQuota;
  if (info.billing) {
    await info.billing.reserve(targetQuota);
  }
}

/**
 * Counts actual delivered images from a JSON response body (`ROADMAP.md:280`):
 * - Object-shaped `data`: non-empty `url` or `b64_json` counts as `1`, else `0`.
 * - Array-shaped `data`: `Math.max(nonEmptyUrlCount, nonEmptyB64Count)` — NEVER `data.length`!
 * - Vertex/Gemini Imagen `predictions` array: `Math.max(nonEmptyBytesBase64Count, nonEmptyGcsUriCount)`.
 */
export function countImagesInResponsePayload(payload: unknown): number {
  if (!isPlainRecord(payload)) {
    return 0;
  }

  const data = payload.data;
  if (isPlainRecord(data)) {
    return isNonEmptyString(data.url) || isNonEmptyString(data.b64_json)
      ? 1
      : 0;
  }

  if (Array.isArray(data)) {
    let urlCount = 0;
    let b64Count = 0;
    for (const item of data) {
      if (!isPlainRecord(item)) {
        continue;
      }
      if (isNonEmptyString(item.url)) {
        urlCount += 1;
      }
      if (isNonEmptyString(item.b64_json)) {
        b64Count += 1;
      }
    }
    return Math.max(urlCount, b64Count);
  }

  if (Array.isArray(payload.predictions)) {
    let b64Count = 0;
    let uriCount = 0;
    for (const pred of payload.predictions) {
      if (!isPlainRecord(pred)) {
        continue;
      }
      if (isNonEmptyString(pred.bytesBase64Encoded)) {
        b64Count += 1;
      }
      if (isNonEmptyString(pred.gcsUri)) {
        uriCount += 1;
      }
    }
    return Math.max(b64Count, uriCount);
  }

  return 0;
}

/**
 * Resolves the billable image count for a synchronous JSON response (`ROADMAP.md:280`):
 * a payload count of `0` or out of range (`> 128`) keeps `reservedCount`.
 */
export function resolveSyncImageChargeCount(
  payload: unknown,
  reservedCount: number,
): number {
  const counted = countImagesInResponsePayload(payload);
  if (counted <= 0 || counted > MAX_IMAGE_REQUEST_N) {
    return Math.max(1, reservedCount);
  }
  return counted;
}

/**
 * Filters a synchronous JSON `data` payload when re-emitting it as SSE (`ROADMAP.md:280`):
 * drops entries that lack both a non-empty `url` and a non-empty `b64_json`.
 */
export function filterImageEntriesWithPayload(
  data: unknown,
): Array<Record<string, unknown>> {
  if (isPlainRecord(data)) {
    return isNonEmptyString(data.url) || isNonEmptyString(data.b64_json)
      ? [data]
      : [];
  }
  if (!Array.isArray(data)) {
    return [];
  }
  const valid: Array<Record<string, unknown>> = [];
  for (const item of data) {
    if (
      isPlainRecord(item) &&
      (isNonEmptyString(item.url) || isNonEmptyString(item.b64_json))
    ) {
      valid.push(item);
    }
  }
  return valid;
}

/**
 * Resolves the billable image count for a real SSE image stream (`ROADMAP.md:280`):
 * - If `producedCount` is `0` or `> 128`, keep `reservedCount`.
 * - If `producedCount > reservedCount`, ALWAYS charge `producedCount` (even on `client_gone` / disconnect!).
 * - If `producedCount < reservedCount`, lower the charged count ONLY when the upstream stream finished cleanly
 *   with `done` or `eof`.
 */
export function resolveStreamImageChargeCount(params: {
  producedCount: number;
  reservedCount: number;
  endReason: StreamEndReasonValue;
}): number {
  const reserved = Math.max(1, params.reservedCount);
  const produced = params.producedCount;

  if (produced <= 0 || produced > MAX_IMAGE_REQUEST_N) {
    return reserved;
  }
  if (produced > reserved) {
    return produced;
  }
  if (produced < reserved) {
    return params.endReason === 'done' || params.endReason === 'eof'
      ? produced
      : reserved;
  }
  return reserved;
}

/** Extracts normalized `Usage` from an OpenAI image response (`gpt-image-1` or standard `usage`). */
export function extractImageResponseUsage(
  payload: unknown,
  fallbackPromptTokens: number,
): Usage {
  if (isPlainRecord(payload) && isPlainRecord(payload.usage)) {
    const u = payload.usage;
    const inputTokens =
      typeof u.prompt_tokens === 'number'
        ? u.prompt_tokens
        : typeof u.input_tokens === 'number'
          ? u.input_tokens
          : fallbackPromptTokens;
    const outputTokens =
      typeof u.completion_tokens === 'number'
        ? u.completion_tokens
        : typeof u.output_tokens === 'number'
          ? u.output_tokens
          : 0;
    const totalTokens =
      typeof u.total_tokens === 'number'
        ? u.total_tokens
        : inputTokens + outputTokens;

    const details = isPlainRecord(u.input_tokens_details)
      ? u.input_tokens_details
      : isPlainRecord(u.prompt_tokens_details)
        ? u.prompt_tokens_details
        : null;
    const imageTokens =
      details && typeof details.image_tokens === 'number'
        ? details.image_tokens
        : 0;
    const textTokens =
      details && typeof details.text_tokens === 'number'
        ? details.text_tokens
        : undefined;

    return {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: totalTokens,
      ...(imageTokens > 0 || textTokens !== undefined
        ? {
            prompt_tokens_details: {
              ...(imageTokens > 0 ? {image_tokens: imageTokens} : {}),
              ...(textTokens !== undefined ? {text_tokens: textTokens} : {}),
            },
          }
        : {}),
    };
  }

  return {
    prompt_tokens: fallbackPromptTokens,
    completion_tokens: 0,
    total_tokens: fallbackPromptTokens,
  };
}

/**
 * Computes final settled quota for an image request given the effective `chargedImageCount` and `usage`.
 * Supports `tiered_expr` (`image_count` and/or token variables), per-call `ModelPrice`, and `ModelRatio`.
 */
export function calculateImageSettlementQuota(params: {
  priceData: PriceData;
  tieredSnapshot: TieredBillingSnapshot | null;
  chargedImageCount: number;
  usage: Usage;
  optionCenter: OptionCenter;
  onSysError?: QuotaSysErrorLogger;
}): {
  quota: number;
  clamp: QuotaClamp | null;
  requestRules?: RequestRuleTrace[];
} {
  const {priceData, tieredSnapshot, chargedImageCount, usage, optionCenter} =
    params;
  const groupRatio = priceData.groupRatioInfo.groupRatio;

  if (tieredSnapshot !== null) {
    const promptTokens = usage.prompt_tokens ?? 0;
    const completionTokens = usage.completion_tokens ?? 0;
    const excluded = resolveAutoExcludedTokenParams(tieredSnapshot.exprString, {
      isClaudeSemantic: false,
      promptTokens,
      completionTokens,
      cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
      imageInputTokens: usage.prompt_tokens_details?.image_tokens ?? 0,
      cachedImageInputTokens:
        usage.prompt_tokens_details?.cached_tokens_details?.image_tokens ?? 0,
      imageOutputTokens:
        usage.completion_tokens_details?.image_tokens ?? completionTokens,
      imageCount: chargedImageCount,
    });
    const evalOut = evaluateTieredExpr(
      tieredSnapshot.exprString,
      excluded,
      Date.now(),
      tieredSnapshot.requestContext,
    );
    const rawQuota =
      (evalOut.rawCost / 1_000_000) * tieredSnapshot.quotaPerUnit * groupRatio;
    const rounded = quotaRoundChecked(rawQuota, params.onSysError);
    return {
      ...rounded,
      ...(evalOut.requestRules.length > 0
        ? {requestRules: evalOut.requestRules}
        : {}),
    };
  }

  const quotaPerUnit = getQuotaPerUnit(optionCenter);
  if (priceData.usePrice) {
    priceData.addOtherRatio('n', chargedImageCount);
    let baseDec = new Decimal(priceData.modelPrice)
      .mul(new Decimal(quotaPerUnit))
      .mul(new Decimal(groupRatio));
    baseDec = priceData.applyOtherRatiosToDecimal(baseDec);
    return quotaFromDecimalChecked(baseDec, params.onSysError);
  }

  // Token/ratio-based image model (such as `gpt-image-1` when billed via `ModelRatio` + `ImageRatio` + `CompletionRatio`)
  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  const imgTokens = usage.prompt_tokens_details?.image_tokens ?? 0;
  const textTokens = Math.max(0, promptTokens - imgTokens);
  const ratio = new Decimal(priceData.modelRatio).mul(new Decimal(groupRatio));

  if (completionTokens > 0 || imgTokens > 0) {
    let dec = new Decimal(textTokens)
      .add(new Decimal(imgTokens).mul(new Decimal(priceData.imageRatio)))
      .add(
        new Decimal(completionTokens).mul(
          new Decimal(priceData.completionRatio),
        ),
      )
      .mul(ratio);
    if (!ratio.isZero() && promptTokens + completionTokens > 0 && dec.lte(0)) {
      dec = new Decimal(1);
    }
    return quotaFromDecimalChecked(dec, params.onSysError);
  }

  priceData.addOtherRatio('n', chargedImageCount);
  let dec = new Decimal(promptTokens).mul(ratio);
  dec = priceData.applyOtherRatiosToDecimal(dec);
  if (!ratio.isZero() && promptTokens > 0 && dec.lte(0)) {
    dec = new Decimal(1);
  }
  return quotaFromDecimalChecked(dec, params.onSysError);
}
