import {
  ERROR_CODE_VIOLATION_FEE_GROK_CSAM,
  NewApiError,
} from '@openrouter/relaykit';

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
