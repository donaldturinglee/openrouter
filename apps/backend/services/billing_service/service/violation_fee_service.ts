import {Decimal} from 'decimal.js';
import {
  ERROR_CODE_VIOLATION_FEE_GROK_CSAM,
  NewApiError,
} from '@openrouter/relaykit';

import type {LogService} from '../../relay_service/service/log_service.js';
import type {RelayInfo} from '../../relay_service/service/relay_info.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {quotaFromDecimal} from '../domain/quota_math.js';
import type {QuotaAccountingStore} from '../repository/quota_reserve_repository.js';
import type {UserNotificationService} from './notification_service.js';
import {getQuotaPerUnit} from './pricing_engine.js';

/** Prefix shared by all violation-fee error codes (`new-api/service/violation_fee.go`). */
export const VIOLATION_FEE_CODE_PREFIX = 'violation_fee.';

/** Grok safety-check marker #1 triggering the violation fee. */
export const CSAM_VIOLATION_MARKER = 'Failed check: SAFETY_CHECK_TYPE';

/** Grok safety-check marker #2 triggering the violation fee. */
export const CONTENT_VIOLATES_USAGE_MARKER =
  'Content violates usage guidelines';

/** Reports whether `code` has the `violation_fee.` prefix. */
export function isViolationFeeCode(code: string): boolean {
  return code.startsWith(VIOLATION_FEE_CODE_PREFIX);
}

/** Reports whether `err` carries either Grok safety violation marker. */
export function hasCsamViolationMarker(err: NewApiError | null): boolean {
  if (!err) {
    return false;
  }
  if (
    err.message.includes(CSAM_VIOLATION_MARKER) ||
    err.message.includes(CONTENT_VIOLATES_USAGE_MARKER)
  ) {
    return true;
  }
  const oaiMsg = err.toOpenAIError().message;
  return (
    oaiMsg.includes(CSAM_VIOLATION_MARKER) ||
    oaiMsg.includes(CONTENT_VIOLATES_USAGE_MARKER)
  );
}

/**
 * Normalizes violation errors BEFORE retry decision logic (`violation_fee.go:NormalizeViolationFeeError`):
 * - Rewrites both `errorType` (`error.type`) and `errorCode` (`error.code`) to `violation_fee.grok.csam`.
 * - Forces `skipRetry = true` so no backup channel is retried!
 */
export function normalizeViolationFeeError(
  err: NewApiError | null,
): NewApiError | null {
  if (!err) {
    return null;
  }
  if (hasCsamViolationMarker(err)) {
    const oai = err.toOpenAIError();
    return NewApiError.fromOpenAIError(
      {
        message: oai.message,
        type: ERROR_CODE_VIOLATION_FEE_GROK_CSAM,
        param: oai.param,
        code: ERROR_CODE_VIOLATION_FEE_GROK_CSAM,
      },
      err.statusCode,
      {
        skipRetry: true,
        localError: err.localError,
        recordErrorLog: err.recordErrorLog,
      },
    );
  }
  if (isViolationFeeCode(err.errorCode)) {
    const oai = err.toOpenAIError();
    return NewApiError.fromOpenAIError(oai, err.statusCode, {
      skipRetry: true,
      localError: err.localError,
      recordErrorLog: err.recordErrorLog,
    });
  }
  return err;
}

/** Computes the violation fee in quota units (`amount * QuotaPerUnit * groupRatio`, rounded half away from zero). */
export function calculateViolationFeeQuota(
  amountUsd: number,
  groupRatio: number,
  quotaPerUnit: number,
): number {
  if (amountUsd <= 0 || groupRatio <= 0 || quotaPerUnit <= 0) {
    return 0;
  }
  const dec = new Decimal(amountUsd)
    .mul(new Decimal(quotaPerUnit))
    .mul(new Decimal(groupRatio))
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const quota = quotaFromDecimal(dec);
  return quota > 0 ? quota : 0;
}

/**
 * Charges the Grok violation fee AFTER refunding pre-consumed reservation (`violation_fee.go:ChargeViolationFeeIfNeeded`),
 * controlled by `grok.violation_deduction_enabled` (default `true`) and `grok.violation_deduction_amount` (default `0.05` USD),
 * and records a consume log with `other.violation_fee = true`.
 */
export async function chargeViolationFeeIfNeeded(params: {
  info: RelayInfo;
  channelId: number;
  apiErr: NewApiError | null;
  upstreamRequestId?: string;
  optionCenter: OptionCenter;
  store: QuotaAccountingStore;
  logService: LogService;
  notificationService?: UserNotificationService;
  onLog?: (line: string) => void;
}): Promise<boolean> {
  const {info, apiErr, optionCenter, store, logService} = params;
  if (!apiErr) {
    return false;
  }
  const shouldCharge =
    apiErr.errorCode === ERROR_CODE_VIOLATION_FEE_GROK_CSAM ||
    hasCsamViolationMarker(apiErr);
  if (!shouldCharge) {
    return false;
  }

  const deductionEnabled = optionCenter.getBool(
    'grok.violation_deduction_enabled',
    true,
  );
  if (!deductionEnabled) {
    return false;
  }

  const amountUsd = optionCenter.getFloat(
    'grok.violation_deduction_amount',
    0.05,
  );
  const groupRatio = info.priceData.groupRatioInfo.groupRatio;
  const quotaPerUnit = getQuotaPerUnit(optionCenter);
  const feeQuota = calculateViolationFeeQuota(
    amountUsd,
    groupRatio,
    quotaPerUnit,
  );
  if (feeQuota <= 0) {
    return false;
  }

  try {
    await store.decreaseUserQuota(info.userId, feeQuota, false);
    if (!info.isPlayground && info.tokenId > 0) {
      await store.decreaseTokenQuota(info.tokenId, info.tokenKey, feeQuota);
    }
  } catch (err) {
    params.onLog?.(
      `[SYS_ERR] failed to charge violation fee: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }

  await store.updateUserUsedQuotaAndRequestCount(info.userId, feeQuota);
  await store.updateChannelUsedQuota(params.channelId, feeQuota);

  if (params.notificationService && info.userQuota > 0) {
    await params.notificationService.checkAndSendQuotaNotify({
      userId: info.userId,
      userEmail: info.userEmail,
      userSetting: info.userSetting,
      beforeQuota: info.userQuota,
      afterQuota: info.userQuota - feeQuota,
    });
  }

  const useTimeSeconds = Math.max(
    0,
    Math.floor((Date.now() - info.startTimeMs) / 1000),
  );
  const oai = apiErr.toOpenAIError();

  await logService.recordViolationFeeLog({
    info,
    channelId: params.channelId,
    feeQuota,
    baseAmount: amountUsd,
    groupRatio,
    statusCode: apiErr.statusCode,
    upstreamErrorType: oai.type,
    upstreamErrorCode: String(oai.code ?? ''),
    violationFeeMarker: CSAM_VIOLATION_MARKER,
    useTimeSeconds,
    upstreamRequestId: params.upstreamRequestId,
  });

  return true;
}
