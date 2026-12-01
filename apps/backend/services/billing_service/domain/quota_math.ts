import {Decimal} from 'decimal.js';

/** Default dynamic quota units per $1.00 USD (`new-api/common/constants.go`). */
export const DEFAULT_QUOTA_PER_UNIT = 500_000;

/** Supported quota display modes (`general_setting.quota_display_type`). */
export const QUOTA_DISPLAY_TYPES = ['USD', 'CNY', 'TOKENS', 'CUSTOM'] as const;

/** Runtime display format for quota balances and model pricing. */
export type QuotaDisplayType = (typeof QUOTA_DISPLAY_TYPES)[number];

/** Single-request quota upper bound (`math.MaxInt32`, approx $4,294.97 at default scale). */
export const MAX_QUOTA = 2_147_483_647;

/** Single-request quota lower bound (`math.MinInt32`). */
export const MIN_QUOTA = -2_147_483_648;

/** Symmetric 53-bit JavaScript-safe integer bound for wallets, top-ups, and token limits (`2^53 - 1`). */
export const MAX_WALLET_QUOTA = 9_007_199_254_740_991;

/** Symmetric negative wallet quota bound (`-(2^53 - 1)`). */
export const MIN_WALLET_QUOTA = -9_007_199_254_740_991;

/** Maximum allowed value for `max_tokens`-family request multipliers (`Math.floor(MAX_QUOTA / 2)`). */
export const MAX_BOUNDED_REQUEST_TOKENS = 1_073_741_823;

/** Maximum allowed image generation count `n` (`dto.MaxImageN`). */
export const MAX_IMAGE_N = 128;

/** Maximum allowed video/task duration in seconds (`relaycommon.MaxTaskDurationSeconds`). */
export const MAX_TASK_DURATION_SECONDS = 3_600;

/** Maximum billable tool calls counted on a single request (`relaycommon.MaxBillableToolCallCount`). */
export const MAX_BILLABLE_TOOL_CALL_COUNT = 10_000;

/** Fallback model ratio when unconfigured and `SelfUseModeEnabled || AcceptUnsetRatioModel` is enabled. */
export const UNSET_MODEL_FALLBACK_RATIO = 37.5;

/** Claude 1-hour prompt cache creation multiplier relative to 5-minute write ratio (`6 / 3.75 = 1.6`). */
export const CLAUDE_CACHE_CREATION_1H_MULTIPLIER = 6 / 3.75;

/** OpenAI 12-hour prompt cache creation multiplier relative to standard write ratio (`2.0`). */
export const OPENAI_CACHE_CREATION_12H_MULTIPLIER = 2;

const FLOAT64_EXACT_INTEGER_THRESHOLD = 4_503_599_627_370_496; // 2^52

/** Reason why a quota conversion saturated at its domain boundary. */
export type QuotaClampKind = 'overflow' | 'underflow' | 'nan';

/** Conversion operation identifier recorded in `QuotaClamp`. */
export type QuotaConversionOp =
  | 'QuotaFromFloat'
  | 'QuotaRound'
  | 'QuotaFromDecimal'
  | 'WalletQuotaFromDecimal';

/** Audit shape persisted to `other.admin_info.quota_saturation` on consume logs. */
export interface QuotaSaturationAuditMap {
  readonly op: QuotaConversionOp;
  readonly kind: QuotaClampKind;
  readonly original: number;
  readonly clamped: number;
}

/**
 * Typed saturation descriptor (`new-api/common/quota_math.go:QuotaClamp`).
 * Serves both as the settlement audit marker and as the fail-fast `Error` thrown by `*Strict` helpers.
 */
export class QuotaClamp extends Error {
  readonly op: QuotaConversionOp;
  readonly kind: QuotaClampKind;
  readonly original: number;
  readonly clamped: number;

  constructor(params: {
    op: QuotaConversionOp;
    kind: QuotaClampKind;
    original: number;
    clamped: number;
  }) {
    super(
      `quota conversion (${params.op}) ${params.kind}: original=${params.original}, clamped=${params.clamped}`,
    );
    this.name = 'QuotaClamp';
    this.op = params.op;
    this.kind = params.kind;
    this.original = params.original;
    this.clamped = params.clamped;
  }

  /** Serializes the saturation marker for `other.admin_info.quota_saturation`. */
  auditMap(): QuotaSaturationAuditMap {
    return {
      op: this.op,
      kind: this.kind,
      original: this.original,
      clamped: this.clamped,
    };
  }
}

/** Optional callback invoked whenever any quota conversion saturates (`common.SysError`). */
export type QuotaSysErrorLogger = (message: string) => void;

let globalSysErrorLogger: QuotaSysErrorLogger | undefined;

/** Registers a process-wide fallback `SysError` sink for quota saturation events. */
export function setQuotaSysErrorLogger(
  logger: QuotaSysErrorLogger | undefined,
): void {
  globalSysErrorLogger = logger;
}

function emitQuotaClampSysError(
  clamp: QuotaClamp,
  onSysError?: QuotaSysErrorLogger,
): void {
  const line = `[SYS_ERR] ${clamp.message}`;
  if (onSysError) {
    onSysError(line);
    return;
  }
  globalSysErrorLogger?.(line);
}

function normalizeNegativeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Exact IEEE-754 half-away-from-zero rounding matching Go's `math.Round` (`-0.5 -> -1`, `0.5 -> 1`,
 * and `0.5 - Number.EPSILON / 4 -> 0` without naive `+ 0.5` double-rounding).
 */
export function roundHalfAwayFromZeroFloat(value: number): number {
  if (Number.isNaN(value) || !Number.isFinite(value) || value === 0) {
    return value === 0 ? 0 : value;
  }
  const abs = Math.abs(value);
  if (abs >= FLOAT64_EXACT_INTEGER_THRESHOLD) {
    return value;
  }
  const integerPart = Math.trunc(abs);
  const fractionalPart = abs - integerPart;
  const roundedAbs = fractionalPart >= 0.5 ? integerPart + 1 : integerPart;
  return normalizeNegativeZero(value < 0 ? -roundedAbs : roundedAbs);
}

function saturateNumberBounded(
  value: number,
  op: QuotaConversionOp,
  maxQuota: number,
  minQuota: number,
  onSysError?: QuotaSysErrorLogger,
): {quota: number; clamp: QuotaClamp | null} {
  if (Number.isNaN(value)) {
    const clamp = new QuotaClamp({
      op,
      kind: 'nan',
      original: value,
      clamped: 0,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: 0, clamp};
  }
  if (value > maxQuota) {
    const clamp = new QuotaClamp({
      op,
      kind: 'overflow',
      original: value,
      clamped: maxQuota,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: maxQuota, clamp};
  }
  if (value < minQuota) {
    const clamp = new QuotaClamp({
      op,
      kind: 'underflow',
      original: value,
      clamped: minQuota,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: minQuota, clamp};
  }
  return {quota: normalizeNegativeZero(Math.trunc(value)), clamp: null};
}

function saturateDecimalBounded(
  value: Decimal,
  op: QuotaConversionOp,
  maxQuota: number,
  minQuota: number,
  onSysError?: QuotaSysErrorLogger,
): {quota: number; clamp: QuotaClamp | null} {
  if (value.isNaN()) {
    const clamp = new QuotaClamp({
      op,
      kind: 'nan',
      original: Number.NaN,
      clamped: 0,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: 0, clamp};
  }
  if (!value.isFinite()) {
    const isPositive = value.greaterThan(0);
    const clamped = isPositive ? maxQuota : minQuota;
    const clamp = new QuotaClamp({
      op,
      kind: isPositive ? 'overflow' : 'underflow',
      original: isPositive
        ? Number.POSITIVE_INFINITY
        : Number.NEGATIVE_INFINITY,
      clamped,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: clamped, clamp};
  }

  // `Decimal.ROUND_HALF_UP` rounds equidistant `.5` values away from zero (`-0.5 -> -1`, `0.5 -> 1`).
  const rounded = value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const approxOriginal = rounded.toNumber();

  if (rounded.greaterThan(maxQuota)) {
    const clamp = new QuotaClamp({
      op,
      kind: 'overflow',
      original: approxOriginal,
      clamped: maxQuota,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: maxQuota, clamp};
  }
  if (rounded.lessThan(minQuota)) {
    const clamp = new QuotaClamp({
      op,
      kind: 'underflow',
      original: approxOriginal,
      clamped: minQuota,
    });
    emitQuotaClampSysError(clamp, onSysError);
    return {quota: minQuota, clamp};
  }
  return {quota: normalizeNegativeZero(rounded.toNumber()), clamp: null};
}

function strictQuotaResult(result: {
  quota: number;
  clamp: QuotaClamp | null;
}): number {
  if (result.clamp !== null) {
    throw result.clamp;
  }
  return result.quota;
}

/** Validates that an integer wallet quota does not exceed `MAX_WALLET_QUOTA` (`common.ValidateWalletQuota`). */
export function validateWalletQuota(quota: number): void {
  if (
    !Number.isFinite(quota) ||
    Math.trunc(quota) !== quota ||
    quota > MAX_WALLET_QUOTA ||
    quota < MIN_WALLET_QUOTA
  ) {
    throw new Error(`wallet quota exceeds ${MAX_WALLET_QUOTA}`);
  }
}

/**
 * Policy 1 (Checked): Truncates a floating-point quota toward zero and saturates within `[MIN_QUOTA, MAX_QUOTA]`.
 */
export function quotaFromFloatChecked(
  value: number,
  onSysError?: QuotaSysErrorLogger,
): {quota: number; clamp: QuotaClamp | null} {
  return saturateNumberBounded(
    value,
    'QuotaFromFloat',
    MAX_QUOTA,
    MIN_QUOTA,
    onSysError,
  );
}

/** Policy 1 (Saturating): Truncates toward zero and returns the clamped single-request integer quota. */
export function quotaFromFloat(
  value: number,
  onSysError?: QuotaSysErrorLogger,
): number {
  return quotaFromFloatChecked(value, onSysError).quota;
}

/** Policy 1 (Strict): Truncates toward zero and throws `QuotaClamp` when outside `[MIN_QUOTA, MAX_QUOTA]` or `NaN`. */
export function quotaFromFloatStrict(
  value: number,
  onSysError?: QuotaSysErrorLogger,
): number {
  return strictQuotaResult(quotaFromFloatChecked(value, onSysError));
}

/**
 * Policy 2 (Checked): Rounds a floating-point quota half away from zero (`-0.5 -> -1`) and saturates within `[MIN_QUOTA, MAX_QUOTA]`.
 */
export function quotaRoundChecked(
  value: number,
  onSysError?: QuotaSysErrorLogger,
): {quota: number; clamp: QuotaClamp | null} {
  return saturateNumberBounded(
    roundHalfAwayFromZeroFloat(value),
    'QuotaRound',
    MAX_QUOTA,
    MIN_QUOTA,
    onSysError,
  );
}

/** Policy 2 (Saturating): Rounds half away from zero and returns the clamped single-request integer quota. */
export function quotaRound(
  value: number,
  onSysError?: QuotaSysErrorLogger,
): number {
  return quotaRoundChecked(value, onSysError).quota;
}

/** Policy 2 (Strict): Rounds half away from zero and throws `QuotaClamp` when outside `[MIN_QUOTA, MAX_QUOTA]` or `NaN`. */
export function quotaRoundStrict(
  value: number,
  onSysError?: QuotaSysErrorLogger,
): number {
  return strictQuotaResult(quotaRoundChecked(value, onSysError));
}

/**
 * Policy 3 (Checked): Rounds a `Decimal` half away from zero (`Decimal.ROUND_HALF_UP`) and saturates within `[MIN_QUOTA, MAX_QUOTA]`.
 */
export function quotaFromDecimalChecked(
  value: Decimal,
  onSysError?: QuotaSysErrorLogger,
): {quota: number; clamp: QuotaClamp | null} {
  return saturateDecimalBounded(
    value,
    'QuotaFromDecimal',
    MAX_QUOTA,
    MIN_QUOTA,
    onSysError,
  );
}

/** Policy 3 (Saturating): Rounds a `Decimal` half away from zero and returns the clamped single-request integer quota. */
export function quotaFromDecimal(
  value: Decimal,
  onSysError?: QuotaSysErrorLogger,
): number {
  return quotaFromDecimalChecked(value, onSysError).quota;
}

/** Policy 3 (Strict): Rounds a `Decimal` half away from zero and throws `QuotaClamp` when outside `[MIN_QUOTA, MAX_QUOTA]`. */
export function quotaFromDecimalStrict(
  value: Decimal,
  onSysError?: QuotaSysErrorLogger,
): number {
  return strictQuotaResult(quotaFromDecimalChecked(value, onSysError));
}

/**
 * Policy 4 (Checked): Rounds a wallet/top-up `Decimal` half away from zero and saturates within `[-MAX_WALLET_QUOTA, +MAX_WALLET_QUOTA]`.
 */
export function walletQuotaFromDecimalChecked(
  value: Decimal,
  onSysError?: QuotaSysErrorLogger,
): {quota: number; clamp: QuotaClamp | null} {
  return saturateDecimalBounded(
    value,
    'WalletQuotaFromDecimal',
    MAX_WALLET_QUOTA,
    MIN_WALLET_QUOTA,
    onSysError,
  );
}

/**
 * Policy 4 (Strict): Rounds a wallet/top-up `Decimal` half away from zero and throws `QuotaClamp` outside `±MAX_WALLET_QUOTA`.
 */
export function walletQuotaFromDecimalStrict(
  value: Decimal,
  onSysError?: QuotaSysErrorLogger,
): number {
  return strictQuotaResult(walletQuotaFromDecimalChecked(value, onSysError));
}

/**
 * Policy 4 Ceiling Helper: Applies `ceil()` (`Decimal.ROUND_CEIL`) before strict `±MAX_WALLET_QUOTA` validation
 * for subscription balance purchases (`ROADMAP.md:217`).
 */
export function walletSubscriptionPurchaseQuotaStrict(
  value: Decimal,
  onSysError?: QuotaSysErrorLogger,
): number {
  if (value.isNaN() || !value.isFinite()) {
    return walletQuotaFromDecimalStrict(value, onSysError);
  }
  const ceiled = value.toDecimalPlaces(0, Decimal.ROUND_CEIL);
  return walletQuotaFromDecimalStrict(ceiled, onSysError);
}
