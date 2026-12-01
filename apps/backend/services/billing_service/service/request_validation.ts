import {ERROR_CODE_INVALID_REQUEST, NewApiError} from '@openrouter/relaykit';

import {
  MAX_BILLABLE_TOOL_CALL_COUNT,
  MAX_BOUNDED_REQUEST_TOKENS,
  MAX_IMAGE_N,
  MAX_QUOTA,
  MAX_TASK_DURATION_SECONDS,
  quotaFromFloatChecked,
  quotaRoundChecked,
  type QuotaClamp,
  type QuotaSysErrorLogger,
} from '../domain/quota_math.js';

const TOKEN_LIMIT_FIELDS = [
  'max_tokens',
  'max_completion_tokens',
  'min_tokens',
  'max_tokens_to_sample',
  'max_output_tokens',
] as const;

function invalidRequestMultiplierError(message: string): NewApiError {
  return new NewApiError(message, {
    statusCode: 400,
    errorType: 'invalid_request_error',
    errorCode: ERROR_CODE_INVALID_REQUEST,
    skipRetry: true,
    localError: true,
  });
}

function validateNonNegativeIntBound(
  value: unknown,
  fieldName: string,
  maxLimit: number,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maxLimit
  ) {
    throw invalidRequestMultiplierError(
      `${fieldName} must be an integer between 0 and ${maxLimit}`,
    );
  }
}

/**
 * Validates and normalizes an image request `n` count (`absent` or `0` -> `1`, maximum `128`).
 * Rejects negative, fractional, non-numeric, or `> 128` values with HTTP 400.
 */
export function resolveImageRequestCount(
  rawN: unknown,
  rawParametersN?: unknown,
): number {
  if (rawParametersN !== undefined && rawParametersN !== null) {
    if (
      typeof rawParametersN !== 'number' ||
      !Number.isSafeInteger(rawParametersN) ||
      rawParametersN < 1 ||
      rawParametersN > MAX_IMAGE_N
    ) {
      throw invalidRequestMultiplierError(
        `parameters.n must be an integer between 1 and ${MAX_IMAGE_N}`,
      );
    }
    return rawParametersN;
  }

  if (rawN === undefined || rawN === null || rawN === 0) {
    return 1;
  }
  if (
    typeof rawN !== 'number' ||
    !Number.isSafeInteger(rawN) ||
    rawN < 0 ||
    rawN > MAX_IMAGE_N
  ) {
    throw invalidRequestMultiplierError(
      `n must be an integer between 1 and ${MAX_IMAGE_N}`,
    );
  }
  return rawN;
}

/**
 * Validates a task `seconds` / `duration` multiplier (`[0, 3600]`, where `0` means omitted
 * and `-1` reserves the model's longest configured duration).
 */
export function resolveTaskDurationSeconds(
  rawSeconds: unknown,
  options?: {
    allowAutoNegativeOne?: boolean;
    longestModelDurationSeconds?: number;
  },
): number {
  if (rawSeconds === undefined || rawSeconds === null || rawSeconds === 0) {
    return 0;
  }
  if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds)) {
    throw invalidRequestMultiplierError(
      `seconds must be between 0 and ${MAX_TASK_DURATION_SECONDS}`,
    );
  }
  if (rawSeconds === -1 && options?.allowAutoNegativeOne) {
    const longest =
      options.longestModelDurationSeconds ?? MAX_TASK_DURATION_SECONDS;
    if (
      !Number.isFinite(longest) ||
      longest <= 0 ||
      longest > MAX_TASK_DURATION_SECONDS
    ) {
      return MAX_TASK_DURATION_SECONDS;
    }
    return Math.ceil(longest);
  }
  if (rawSeconds < 0 || rawSeconds > MAX_TASK_DURATION_SECONDS) {
    throw invalidRequestMultiplierError(
      `seconds must be between 0 and ${MAX_TASK_DURATION_SECONDS}`,
    );
  }
  return rawSeconds;
}

/**
 * Validates all user-controlled request billing multipliers on a parsed JSON request payload
 * before `prepareRequestBilling` runs (`ROADMAP.md:220`).
 */
export function validateRequestBillingMultipliers(
  payload: Record<string, unknown>,
  options?: {isImageRequest?: boolean},
): void {
  for (const field of TOKEN_LIMIT_FIELDS) {
    validateNonNegativeIntBound(
      payload[field],
      field,
      MAX_BOUNDED_REQUEST_TOKENS,
    );
  }

  const genConfig =
    (payload.generationConfig as Record<string, unknown> | undefined) ??
    (payload.generation_config as Record<string, unknown> | undefined);
  if (genConfig && typeof genConfig === 'object' && !Array.isArray(genConfig)) {
    validateNonNegativeIntBound(
      genConfig.maxOutputTokens,
      'generationConfig.maxOutputTokens',
      MAX_BOUNDED_REQUEST_TOKENS,
    );
    validateNonNegativeIntBound(
      genConfig.max_output_tokens,
      'generation_config.max_output_tokens',
      MAX_BOUNDED_REQUEST_TOKENS,
    );
    if (
      genConfig.candidateCount !== undefined &&
      genConfig.candidateCount !== null
    ) {
      const cc = genConfig.candidateCount;
      if (
        typeof cc !== 'number' ||
        !Number.isSafeInteger(cc) ||
        cc < 1 ||
        cc > MAX_IMAGE_N
      ) {
        throw invalidRequestMultiplierError(
          `generationConfig.candidateCount must be an integer between 1 and ${MAX_IMAGE_N}`,
        );
      }
    }
  }

  const paramsObj = payload.parameters;
  if (paramsObj !== undefined && paramsObj !== null) {
    if (typeof paramsObj !== 'object' || Array.isArray(paramsObj)) {
      if (options?.isImageRequest) {
        throw invalidRequestMultiplierError('parameters must be a JSON object');
      }
    } else {
      const rec = paramsObj as Record<string, unknown>;
      if (rec.n !== undefined && rec.n !== null) {
        resolveImageRequestCount(undefined, rec.n);
      }
      if (rec.sampleCount !== undefined && rec.sampleCount !== null) {
        resolveImageRequestCount(undefined, rec.sampleCount);
      }
    }
  }

  if (options?.isImageRequest) {
    const normalizedN = resolveImageRequestCount(payload.n);
    payload.n = normalizedN;
  } else if (payload.n !== undefined && payload.n !== null) {
    const chatN = payload.n;
    if (
      typeof chatN !== 'number' ||
      !Number.isSafeInteger(chatN) ||
      chatN < 1 ||
      chatN > MAX_IMAGE_N
    ) {
      throw invalidRequestMultiplierError(
        `n must be an integer between 1 and ${MAX_IMAGE_N}`,
      );
    }
  }

  if (payload.seconds !== undefined && payload.seconds !== null) {
    resolveTaskDurationSeconds(payload.seconds);
  }
}

/** Caps a billable tool-call count to `[0, MAX_BILLABLE_TOOL_CALL_COUNT]` (`10,000`). */
export function boundBillableToolCallCount(
  rawCount: number,
  onClamped?: (rawCount: number, cappedCount: number) => void,
): number {
  if (!Number.isFinite(rawCount) || rawCount <= 0) {
    return 0;
  }
  const intCount = Math.trunc(rawCount);
  if (intCount > MAX_BILLABLE_TOOL_CALL_COUNT) {
    onClamped?.(intCount, MAX_BILLABLE_TOOL_CALL_COUNT);
    return MAX_BILLABLE_TOOL_CALL_COUNT;
  }
  return intCount;
}

/**
 * Converts a media container duration (in seconds) into audio tokens (`1,000 tokens/minute`)
 * using `quotaRoundChecked` saturation (`Math.ceil(duration) / 60 * 1000`, negative clamped to `0`).
 */
export function convertMediaDurationToTokens(
  durationSeconds: number,
  onSysError?: QuotaSysErrorLogger,
): {tokens: number; clamp: QuotaClamp | null} {
  if (Number.isNaN(durationSeconds) || durationSeconds <= 0) {
    return {tokens: 0, clamp: null};
  }
  if (!Number.isFinite(durationSeconds)) {
    const res = quotaRoundChecked(Number.POSITIVE_INFINITY, onSysError);
    return {tokens: Math.max(0, res.quota), clamp: res.clamp};
  }
  const rawTokens = (Math.ceil(durationSeconds) / 60) * 1000;
  const res = quotaRoundChecked(rawTokens, onSysError);
  return {
    tokens: Math.max(0, Math.min(MAX_QUOTA, res.quota)),
    clamp: res.clamp,
  };
}

/**
 * Converts an untrusted upstream unit/credit deduction into a non-negative saturated integer
 * bounded by `[0, MAX_QUOTA]` (`ROADMAP.md:220`).
 */
export function saturateUpstreamDeduction(
  rawDeduction: number,
  onSysError?: QuotaSysErrorLogger,
): {deduction: number; clamp: QuotaClamp | null} {
  if (rawDeduction <= 0 && !Number.isNaN(rawDeduction)) {
    return {deduction: 0, clamp: null};
  }
  const res = quotaFromFloatChecked(rawDeduction, onSysError);
  return {deduction: Math.max(0, res.quota), clamp: res.clamp};
}
