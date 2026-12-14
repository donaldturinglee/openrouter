import {
  ERROR_CODE_INSUFFICIENT_USER_QUOTA,
  ERROR_CODE_MODEL_PRICE_ERROR,
  ERROR_CODE_PRE_CONSUME_TOKEN_QUOTA_FAILED,
  ERROR_CODE_QUERY_DATA_ERROR,
  ERROR_CODE_UPDATE_DATA_ERROR,
  NewApiError,
} from '@openrouter/relaykit';

import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {UserSettingJson} from '../../user_service/domain/user.js';
import type {QuotaClamp} from '../domain/quota_math.js';
import type {QuotaAccountingStore} from '../repository/quota_reserve_repository.js';
import {
  formatQuotaForNotice,
  type UserNotificationService,
} from './notification_service.js';
import {getQuotaPerUnit} from './pricing_engine.js';

/** Billing funding source identifiers (`new-api/service/billing.go`). */
export const BILLING_SOURCE_WALLET = 'wallet';
export const BILLING_SOURCE_SUBSCRIPTION = 'subscription';
export type BillingSourceKind =
  typeof BILLING_SOURCE_WALLET | typeof BILLING_SOURCE_SUBSCRIPTION;

/**Normalized user billing preference (`subscription_first` default). */
export type BillingPreference =
  'subscription_first' | 'wallet_first' | 'subscription_only' | 'wallet_only';

/** Normalizes a raw `users.setting.billing_preference` string (`common.NormalizeBillingPreference`). */
export function normalizeBillingPreference(
  raw?: string | null,
): BillingPreference {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'wallet_only':
      return 'wallet_only';
    case 'subscription_only':
      return 'subscription_only';
    case 'wallet_first':
      return 'wallet_first';
    case 'subscription_first':
    default:
      return 'subscription_first';
  }
}

/** Sentinel error thrown when atomic wallet reservation fails due to insufficient balance. */
export class InsufficientWalletQuotaError extends Error {
  constructor(message = 'wallet quota insufficient') {
    super(message);
    this.name = 'InsufficientWalletQuotaError';
  }
}

/** Sentinel error thrown when subscription reservation fails due to missing/exhausted subscription. */
export class InsufficientSubscriptionQuotaError extends Error {
  constructor(
    message = 'no active subscription or subscription quota insufficient',
  ) {
    super(message);
    this.name = 'InsufficientSubscriptionQuotaError';
  }
}

/** Result returned by `SubscriptionProviderHooks.preConsumeUserSubscription`. */
export interface SubscriptionPreConsumeResult {
  readonly userSubscriptionId: number;
  readonly preConsumed: number;
  readonly amountTotal: number;
  readonly amountUsedAfter: number;
  readonly planId?: number;
  readonly planTitle?: string;
}

/**
 * Pluggable subscription persistence hooks (`Phase 4` contract wired to `Phase 7` SQL tables).
 * Guarantees idempotent `refundSubscriptionPreConsume(requestId)` retried up to 3 attempts (`200ms`, `400ms`).
 */
export interface SubscriptionProviderHooks {
  hasActiveUserSubscription(userId: number): Promise<boolean>;
  userActiveSubscriptionsAllowWalletOverflow(userId: number): Promise<boolean>;
  preConsumeUserSubscription(params: {
    requestId: string;
    userId: number;
    modelName: string;
    amount: number;
  }): Promise<SubscriptionPreConsumeResult>;
  postConsumeUserSubscriptionDelta(
    subscriptionId: number,
    delta: number,
  ): Promise<void>;
  reserveUserSubscriptionDelta?(
    subscriptionId: number,
    delta: number,
  ): Promise<void>;
  refundSubscriptionPreConsume(requestId: string): Promise<void>;
}

/** Request billing context mutated in-place by `BillingSession` (`RelayInfo` subset). */
export interface BillingRelayContext {
  requestId: string;
  userId: number;
  userEmail: string;
  userSetting: UserSettingJson;
  userQuota: number;
  tokenId: number;
  tokenKey: string;
  tokenUnlimited: boolean;
  tokenRemainQuota: number;
  isPlayground: boolean;
  forcePreConsume: boolean;
  isImageRequest: boolean;
  imageRequestCount: number;
  originModelName: string;
  billingModelName: string;
  finalPreConsumedQuota: number;
  billingSource: BillingSourceKind | '';
  subscriptionId: number;
  subscriptionPreConsumed: number;
  subscriptionPostDelta: number;
  subscriptionAmountTotal: number;
  subscriptionAmountUsedAfterPreConsume: number;
  subscriptionPlanId: number;
  subscriptionPlanTitle: string;
  quotaClamp: QuotaClamp | null;
  billing: BillingSession | null;
}

/** Funding source strategy (`WalletFunding` or `SubscriptionFunding`). */
export interface FundingSource {
  source(): BillingSourceKind;
  preConsume(amount: number): Promise<void>;
  settle(delta: number): Promise<void>;
  refund(): Promise<void>;
}

/** Wallet funding strategy (`new-api/service/funding_source.go:WalletFunding`). */
export class WalletFunding implements FundingSource {
  consumed = 0;

  constructor(
    readonly userId: number,
    private readonly store: QuotaAccountingStore,
  ) {}

  source(): BillingSourceKind {
    return BILLING_SOURCE_WALLET;
  }

  async preConsume(amount: number): Promise<void> {
    if (amount <= 0) {
      return;
    }
    const reserved = await this.store.tryReserveUserQuota(this.userId, amount);
    if (!reserved) {
      throw new InsufficientWalletQuotaError();
    }
    this.consumed += amount;
  }

  async settle(delta: number): Promise<void> {
    if (delta === 0) {
      return;
    }
    if (delta > 0) {
      await this.store.decreaseUserQuota(this.userId, delta, false);
      return;
    }
    await this.store.increaseUserQuota(this.userId, -delta, false);
  }

  async refund(): Promise<void> {
    if (this.consumed <= 0) {
      return;
    }
    // CRITICAL (`ROADMAP.md:227`): Wallet `increaseUserQuota` is NOT idempotent (`quota += N`)
    // and MUST NEVER be retried!
    await this.store.increaseUserQuota(this.userId, this.consumed, false);
  }
}

async function refundWithRetry(
  fn: () => Promise<void>,
  sleepFn: (ms: number) => Promise<void>,
): Promise<void> {
  const maxAttempts = 3;
  let lastError: unknown;
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await fn();
      return;
    } catch (err) {
      lastError = err;
    }
    if (i < maxAttempts - 1) {
      await sleepFn(200 * (i + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Subscription funding strategy (`new-api/service/funding_source.go:SubscriptionFunding`). */
export class SubscriptionFunding implements FundingSource {
  subscriptionId = 0;
  preConsumed = 0;
  amountTotal = 0;
  amountUsedAfter = 0;
  planId = 0;
  planTitle = '';
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(
    private readonly params: {
      requestId: string;
      userId: number;
      modelName: string;
      amount: number;
      hooks: SubscriptionProviderHooks;
      sleepFn?: (ms: number) => Promise<void>;
    },
  ) {
    this.sleepFn =
      params.sleepFn ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  source(): BillingSourceKind {
    return BILLING_SOURCE_SUBSCRIPTION;
  }

  async preConsume(_ignoredAmount: number): Promise<void> {
    const res = await this.params.hooks.preConsumeUserSubscription({
      requestId: this.params.requestId,
      userId: this.params.userId,
      modelName: this.params.modelName,
      amount: this.params.amount,
    });
    this.subscriptionId = res.userSubscriptionId;
    this.preConsumed = res.preConsumed;
    this.amountTotal = res.amountTotal;
    this.amountUsedAfter = res.amountUsedAfter;
    this.planId = res.planId ?? 0;
    this.planTitle = res.planTitle ?? '';
  }

  async settle(delta: number): Promise<void> {
    if (delta === 0) {
      return;
    }
    await this.params.hooks.postConsumeUserSubscriptionDelta(
      this.subscriptionId,
      delta,
    );
  }

  async reserveDelta(delta: number): Promise<void> {
    if (delta <= 0) {
      return;
    }
    if (this.params.hooks.reserveUserSubscriptionDelta) {
      await this.params.hooks.reserveUserSubscriptionDelta(
        this.subscriptionId,
        delta,
      );
      return;
    }
    await this.settle(delta);
  }

  async refund(): Promise<void> {
    if (this.preConsumed <= 0) {
      return;
    }
    await refundWithRetry(
      () =>
        this.params.hooks.refundSubscriptionPreConsume(this.params.requestId),
      this.sleepFn,
    );
  }
}

class SessionMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Shared dependencies for creating and settling `BillingSession` instances. */
export interface BillingSessionDeps {
  readonly store: QuotaAccountingStore;
  readonly optionCenter: OptionCenter;
  readonly notificationService?: UserNotificationService;
  readonly subscriptionHooks?: SubscriptionProviderHooks;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly onLog?: (line: string) => void;
}

/**
 * Two-phase request billing session (`new-api/service/billing_session.go`).
 * Enforces:
 * - `preConsume`: deducts `token -> funding source` (with compensating `increaseTokenQuota` if funding fails).
 * - `reserve` / `reserveBeforeSubmit`: deducts `funding source -> token` (clearing `trusted` when `requireAvailableQuota` applies).
 * - `settle`: settles funding source first under lock (`fundingSettled = true`), then token, preventing double refunds.
 * - `refund`: idempotent, never retrying wallet `increaseUserQuota`.
 */
export class BillingSession {
  private preConsumedQuota = 0;
  private tokenConsumed = 0;
  private extraReserved = 0;
  private trusted = false;
  private fundingSettled = false;
  private settled = false;
  private refunded = false;
  private readonly mutex = new SessionMutex();

  constructor(
    private readonly relayInfo: BillingRelayContext,
    private readonly funding: FundingSource,
    private readonly deps: BillingSessionDeps,
  ) {}

  /** Returns the quota currently pre-consumed by this session (`0` when `trusted`). */
  getPreConsumedQuota(): number {
    return this.preConsumedQuota;
  }

  /** Reports whether this session bypassed pre-consumption via `TrustQuotaUSD`. */
  isTrusted(): boolean {
    return this.trusted;
  }

  /** Reports whether the session still holds an unsettled/unrefunded reservation. */
  needsRefund(): boolean {
    return this.needsRefundUnlocked();
  }

  private needsRefundUnlocked(): boolean {
    if (this.settled || this.refunded || this.fundingSettled) {
      return false;
    }
    if (this.tokenConsumed > 0) {
      return true;
    }
    if (
      this.funding instanceof SubscriptionFunding &&
      this.funding.preConsumed > 0
    ) {
      return true;
    }
    if (this.funding instanceof WalletFunding && this.funding.consumed > 0) {
      return true;
    }
    return false;
  }

  private shouldTrust(): boolean {
    if (this.relayInfo.forcePreConsume) {
      return false;
    }
    const trustQuotaUsd = this.deps.optionCenter.getFloat(
      'quota_setting.trust_quota_usd',
      10,
    );
    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const trustQuota = trustQuotaUsd * quotaPerUnit;
    if (!Number.isFinite(trustQuota) || trustQuota <= 0) {
      return false;
    }

    const tokenTrusted =
      this.relayInfo.isPlayground ||
      this.relayInfo.tokenUnlimited ||
      this.relayInfo.tokenRemainQuota > trustQuota;
    if (!tokenTrusted) {
      return false;
    }

    if (this.funding.source() === BILLING_SOURCE_WALLET) {
      return this.relayInfo.userQuota > trustQuota;
    }
    // Subscriptions NEVER use the trust bypass (`billing_session.go:351`).
    return false;
  }

  private syncRelayInfo(): void {
    this.relayInfo.finalPreConsumedQuota = this.preConsumedQuota;
    this.relayInfo.billingSource = this.funding.source();
    if (this.funding instanceof SubscriptionFunding) {
      this.relayInfo.subscriptionId = this.funding.subscriptionId;
      this.relayInfo.subscriptionPreConsumed =
        this.funding.preConsumed + this.extraReserved;
      this.relayInfo.subscriptionPostDelta = 0;
      this.relayInfo.subscriptionAmountTotal = this.funding.amountTotal;
      this.relayInfo.subscriptionAmountUsedAfterPreConsume =
        this.funding.amountUsedAfter + this.extraReserved;
      this.relayInfo.subscriptionPlanId = this.funding.planId;
      this.relayInfo.subscriptionPlanTitle = this.funding.planTitle;
    } else {
      this.relayInfo.subscriptionId = 0;
      this.relayInfo.subscriptionPreConsumed = 0;
    }
  }

  private async preConsumeTokenQuota(quota: number): Promise<void> {
    if (quota < 0) {
      throw new Error('quota cannot be negative');
    }
    if (quota === 0 || this.relayInfo.isPlayground) {
      return;
    }
    const reserved = await this.deps.store.tryReserveTokenQuota(
      this.relayInfo.tokenId,
      this.relayInfo.tokenKey,
      quota,
      this.relayInfo.tokenUnlimited,
    );
    if (!reserved) {
      const needed = formatQuotaForNotice(quota, this.deps.optionCenter);
      const remain = Math.max(0, this.relayInfo.tokenRemainQuota);
      const remainStr = formatQuotaForNotice(remain, this.deps.optionCenter);
      throw new Error(
        `token quota is not enough, token remain quota: ${remainStr}, need quota: ${needed}`,
      );
    }
  }

  /**
   * Initial pre-consumption (`token -> funding source`):
   * rolls back token quota with `increaseTokenQuota` if funding reservation fails.
   */
  async executeInitialPreConsume(quota: number): Promise<void> {
    let effectiveQuota = quota;

    if (this.shouldTrust()) {
      this.trusted = true;
      effectiveQuota = 0;
    }

    // Step 1: Deduct token quota first (skipped on Playground or `effectiveQuota === 0`)
    if (effectiveQuota > 0 && !this.relayInfo.isPlayground) {
      try {
        await this.preConsumeTokenQuota(effectiveQuota);
      } catch (err) {
        throw new NewApiError(
          err instanceof Error ? err.message : String(err),
          {
            statusCode: 403,
            errorType: 'new_api_error',
            errorCode: ERROR_CODE_PRE_CONSUME_TOKEN_QUOTA_FAILED,
            skipRetry: true,
            recordErrorLog: false,
          },
        );
      }
      this.tokenConsumed = effectiveQuota;
    }

    // Step 2: Deduct funding source (wallet or subscription)
    try {
      await this.funding.preConsume(effectiveQuota);
    } catch (fundingErr) {
      // Compensate token deduction (`billing_session.go:231-237`)
      if (this.tokenConsumed > 0 && !this.relayInfo.isPlayground) {
        try {
          await this.deps.store.increaseTokenQuota(
            this.relayInfo.tokenId,
            this.relayInfo.tokenKey,
            this.tokenConsumed,
          );
        } catch (rollbackErr) {
          this.deps.onLog?.(
            `[SYS_ERR] error rolling back token quota (userId=${this.relayInfo.userId}, tokenId=${this.relayInfo.tokenId}, amount=${this.tokenConsumed}): ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          );
        }
        this.tokenConsumed = 0;
      }

      if (fundingErr instanceof InsufficientWalletQuotaError) {
        let latestQuota: number;
        try {
          latestQuota = await this.deps.store.getUserQuota(
            this.relayInfo.userId,
            false,
          );
        } catch {
          latestQuota = 0;
        }
        const remStr = formatQuotaForNotice(
          latestQuota,
          this.deps.optionCenter,
        );
        throw new NewApiError(
          `Insufficient user quota (remaining: ${remStr})`,
          {
            statusCode: 403,
            errorType: 'new_api_error',
            errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
            skipRetry: true,
            recordErrorLog: false,
          },
        );
      }

      if (fundingErr instanceof InsufficientSubscriptionQuotaError) {
        throw new NewApiError(fundingErr.message, {
          statusCode: 403,
          errorType: 'new_api_error',
          errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
          skipRetry: true,
          recordErrorLog: false,
        });
      }

      throw new NewApiError(
        fundingErr instanceof Error ? fundingErr.message : String(fundingErr),
        {
          statusCode: 500,
          errorType: 'new_api_error',
          errorCode: ERROR_CODE_UPDATE_DATA_ERROR,
          skipRetry: true,
        },
      );
    }

    this.preConsumedQuota = effectiveQuota;
    this.syncRelayInfo();
  }

  /**
   * Raises reservation to `targetQuota` (`funding source -> token`).
   * Automatically upgrades `requireAvailableQuota = true` (clearing `trusted`) for image requests!
   */
  async reserve(targetQuota: number): Promise<void> {
    await this.reserveInternal(targetQuota, false);
  }

  /**
   * Raises reservation before upstream submission (`requireAvailableQuota = true`),
   * clearing `trusted` and failing with HTTP 403 on insufficient wallet balance.
   */
  async reserveBeforeSubmit(targetQuota: number): Promise<void> {
    await this.reserveInternal(targetQuota, true);
  }

  private async reserveInternal(
    targetQuota: number,
    explicitRequireAvailable: boolean,
  ): Promise<void> {
    await this.mutex.runExclusive(async () => {
      const requireAvailableQuota =
        explicitRequireAvailable ||
        this.relayInfo.isImageRequest ||
        this.relayInfo.imageRequestCount > 0;

      if (
        this.settled ||
        this.refunded ||
        (this.trusted && !requireAvailableQuota)
      ) {
        return;
      }

      if (targetQuota <= this.preConsumedQuota) {
        if (requireAvailableQuota && this.trusted) {
          this.trusted = false;
          this.syncRelayInfo();
        }
        return;
      }

      const delta = targetQuota - this.preConsumedQuota;
      if (delta <= 0) {
        return;
      }

      // Deduct funding source FIRST, then token (`ROADMAP.md:226`)
      await this.reserveFunding(delta, requireAvailableQuota);
      try {
        await this.reserveToken(delta);
      } catch (tokenErr) {
        await this.rollbackFundingReserve(delta);
        throw tokenErr;
      }

      this.preConsumedQuota += delta;
      if (!this.relayInfo.isPlayground) {
        this.tokenConsumed += delta;
      }
      this.extraReserved += delta;
      if (requireAvailableQuota) {
        this.trusted = false;
      }
      this.syncRelayInfo();
    });
  }

  private async reserveFunding(
    delta: number,
    requireAvailableQuota: boolean,
  ): Promise<void> {
    if (this.funding instanceof WalletFunding) {
      if (requireAvailableQuota) {
        try {
          await this.funding.preConsume(delta);
          return;
        } catch (err) {
          if (err instanceof InsufficientWalletQuotaError) {
            throw new NewApiError(err.message, {
              statusCode: 403,
              errorType: 'new_api_error',
              errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
              skipRetry: true,
              recordErrorLog: false,
            });
          }
          throw new NewApiError(
            err instanceof Error ? err.message : String(err),
            {
              statusCode: 500,
              errorType: 'new_api_error',
              errorCode: ERROR_CODE_UPDATE_DATA_ERROR,
              skipRetry: true,
            },
          );
        }
      }
      try {
        await this.deps.store.decreaseUserQuota(
          this.funding.userId,
          delta,
          false,
        );
        this.funding.consumed += delta;
        return;
      } catch (err) {
        throw new NewApiError(
          err instanceof Error ? err.message : String(err),
          {
            statusCode: 500,
            errorType: 'new_api_error',
            errorCode: ERROR_CODE_UPDATE_DATA_ERROR,
            skipRetry: true,
          },
        );
      }
    }

    if (this.funding instanceof SubscriptionFunding) {
      try {
        await this.funding.reserveDelta(delta);
        return;
      } catch (err) {
        throw new NewApiError(
          err instanceof Error ? err.message : String(err),
          {
            statusCode: 403,
            errorType: 'new_api_error',
            errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
            skipRetry: true,
            recordErrorLog: false,
          },
        );
      }
    }

    throw new NewApiError('unsupported funding source', {
      statusCode: 500,
      errorCode: ERROR_CODE_UPDATE_DATA_ERROR,
      skipRetry: true,
    });
  }

  private async rollbackFundingReserve(delta: number): Promise<void> {
    if (this.funding instanceof WalletFunding) {
      try {
        await this.deps.store.increaseUserQuota(
          this.funding.userId,
          delta,
          false,
        );
        this.funding.consumed -= delta;
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] error rolling back wallet funding reserve: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    if (this.funding instanceof SubscriptionFunding) {
      try {
        await this.funding.settle(-delta);
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] error rolling back subscription funding reserve: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private async reserveToken(delta: number): Promise<void> {
    if (delta <= 0 || this.relayInfo.isPlayground) {
      return;
    }
    try {
      await this.preConsumeTokenQuota(delta);
    } catch (err) {
      throw new NewApiError(err instanceof Error ? err.message : String(err), {
        statusCode: 403,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_PRE_CONSUME_TOKEN_QUOTA_FAILED,
        skipRetry: true,
        recordErrorLog: false,
      });
    }
  }

  /**
   * Settles the session against `actualQuota` under the session mutex (`billing_session.go:Settle`):
   * commits `funding.settle(delta)` and sets `fundingSettled = true` BEFORE adjusting token quota
   * so a failed token adjustment can never trigger a double wallet refund.
   */
  async settle(actualQuota: number): Promise<void> {
    await this.mutex.runExclusive(async () => {
      if (this.settled) {
        return;
      }
      const delta = actualQuota - this.preConsumedQuota;
      if (delta === 0) {
        this.settled = true;
        return;
      }

      if (!this.fundingSettled) {
        await this.funding.settle(delta);
        this.fundingSettled = true;
      }

      let tokenErr: unknown = null;
      if (!this.relayInfo.isPlayground && this.relayInfo.tokenId > 0) {
        try {
          if (delta > 0) {
            await this.deps.store.decreaseTokenQuota(
              this.relayInfo.tokenId,
              this.relayInfo.tokenKey,
              delta,
            );
          } else {
            await this.deps.store.increaseTokenQuota(
              this.relayInfo.tokenId,
              this.relayInfo.tokenKey,
              -delta,
            );
          }
        } catch (err) {
          tokenErr = err;
          this.deps.onLog?.(
            `[SYS_ERR] error adjusting token quota after funding settled (userId=${this.relayInfo.userId}, tokenId=${this.relayInfo.tokenId}, delta=${delta}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (this.funding.source() === BILLING_SOURCE_SUBSCRIPTION) {
        this.relayInfo.subscriptionPostDelta += delta;
      }
      this.settled = true;

      if (tokenErr !== null) {
        throw tokenErr instanceof Error
          ? tokenErr
          : new Error(String(tokenErr));
      }
    });
  }

  /**
   * Idempotently refunds all pre-consumed quota after a failed request (`billing_session.go:Refund`).
   * Never refunds a settled or `fundingSettled` session.
   */
  async refund(): Promise<void> {
    let shouldRun = false;
    let tokenId = 0;
    let tokenKey = '';
    let isPlayground = false;
    let tokenConsumed = 0;
    let extraReserved = 0;
    let subscriptionId = 0;

    await this.mutex.runExclusive(() => {
      if (this.settled || this.refunded || !this.needsRefundUnlocked()) {
        return;
      }
      this.refunded = true;
      shouldRun = true;
      tokenId = this.relayInfo.tokenId;
      tokenKey = this.relayInfo.tokenKey;
      isPlayground = this.relayInfo.isPlayground;
      tokenConsumed = this.tokenConsumed;
      extraReserved = this.extraReserved;
      subscriptionId = this.relayInfo.subscriptionId;
    });

    if (!shouldRun) {
      return;
    }

    try {
      await this.funding.refund();
    } catch (err) {
      this.deps.onLog?.(
        `[SYS_ERR] error refunding billing source: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (
      extraReserved > 0 &&
      this.funding.source() === BILLING_SOURCE_SUBSCRIPTION &&
      subscriptionId > 0 &&
      this.deps.subscriptionHooks
    ) {
      try {
        await this.deps.subscriptionHooks.postConsumeUserSubscriptionDelta(
          subscriptionId,
          -extraReserved,
        );
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] error refunding subscription extra reserved quota: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (tokenConsumed > 0 && !isPlayground && tokenId > 0) {
      try {
        await this.deps.store.increaseTokenQuota(
          tokenId,
          tokenKey,
          tokenConsumed,
        );
      } catch (err) {
        this.deps.onLog?.(
          `[SYS_ERR] error refunding token quota: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
}

/**
 * Factory creating a `BillingSession` according to the user's `billing_preference`
 * (`subscription_first` / `wallet_first` / `subscription_only` / `wallet_only`) and
 * enforcing `userQuota > 0 && userQuota >= preConsumedQuota` on wallet paths (`billing_session.go:NewBillingSession`).
 */
export async function createBillingSession(
  relayInfo: BillingRelayContext,
  preConsumedQuota: number,
  deps: BillingSessionDeps,
): Promise<BillingSession> {
  const pref = normalizeBillingPreference(
    relayInfo.userSetting.billing_preference,
  );

  const tryWallet = async (): Promise<BillingSession> => {
    let userQuota: number;
    try {
      userQuota = await deps.store.getUserQuota(relayInfo.userId, false);
    } catch (err) {
      throw new NewApiError(err instanceof Error ? err.message : String(err), {
        statusCode: 500,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_QUERY_DATA_ERROR,
        skipRetry: true,
      });
    }

    if (userQuota <= 0) {
      const rem = formatQuotaForNotice(userQuota, deps.optionCenter);
      throw new NewApiError(`Insufficient user quota (remaining: ${rem})`, {
        statusCode: 403,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
        skipRetry: true,
        recordErrorLog: false,
      });
    }
    if (userQuota - preConsumedQuota < 0) {
      const rem = formatQuotaForNotice(userQuota, deps.optionCenter);
      const req = formatQuotaForNotice(preConsumedQuota, deps.optionCenter);
      throw new NewApiError(
        `Pre-consume quota insufficient (remaining: ${rem}, required: ${req})`,
        {
          statusCode: 403,
          errorType: 'new_api_error',
          errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
          skipRetry: true,
          recordErrorLog: false,
        },
      );
    }

    relayInfo.userQuota = userQuota;
    const funding = new WalletFunding(relayInfo.userId, deps.store);
    const session = new BillingSession(relayInfo, funding, deps);
    await session.executeInitialPreConsume(preConsumedQuota);
    return session;
  };

  const trySubscription = async (): Promise<BillingSession> => {
    if (!deps.subscriptionHooks) {
      throw new NewApiError('No active subscription available', {
        statusCode: 403,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
        skipRetry: true,
        recordErrorLog: false,
      });
    }
    const subConsume = preConsumedQuota <= 0 ? 1 : preConsumedQuota;
    const funding = new SubscriptionFunding({
      requestId: relayInfo.requestId,
      userId: relayInfo.userId,
      modelName: relayInfo.billingModelName || relayInfo.originModelName,
      amount: subConsume,
      hooks: deps.subscriptionHooks,
      sleepFn: deps.sleepFn,
    });
    const session = new BillingSession(relayInfo, funding, deps);
    await session.executeInitialPreConsume(subConsume);
    return session;
  };

  switch (pref) {
    case 'subscription_only':
      return trySubscription();

    case 'wallet_only':
      return tryWallet();

    case 'wallet_first': {
      try {
        return await tryWallet();
      } catch (err) {
        if (
          err instanceof NewApiError &&
          err.errorCode === ERROR_CODE_INSUFFICIENT_USER_QUOTA &&
          deps.subscriptionHooks
        ) {
          return trySubscription();
        }
        throw err;
      }
    }

    case 'subscription_first':
    default: {
      if (!deps.subscriptionHooks) {
        return tryWallet();
      }
      let hasSub: boolean;
      try {
        hasSub = await deps.subscriptionHooks.hasActiveUserSubscription(
          relayInfo.userId,
        );
      } catch (err) {
        throw new NewApiError(
          err instanceof Error ? err.message : String(err),
          {
            statusCode: 500,
            errorType: 'new_api_error',
            errorCode: ERROR_CODE_QUERY_DATA_ERROR,
            skipRetry: true,
          },
        );
      }
      if (!hasSub) {
        return tryWallet();
      }

      try {
        return await trySubscription();
      } catch (err) {
        if (
          err instanceof NewApiError &&
          err.errorCode === ERROR_CODE_INSUFFICIENT_USER_QUOTA
        ) {
          let allowOverflow: boolean;
          try {
            allowOverflow =
              await deps.subscriptionHooks.userActiveSubscriptionsAllowWalletOverflow(
                relayInfo.userId,
              );
          } catch (overflowErr) {
            throw new NewApiError(
              overflowErr instanceof Error
                ? overflowErr.message
                : String(overflowErr),
              {
                statusCode: 500,
                errorType: 'new_api_error',
                errorCode: ERROR_CODE_QUERY_DATA_ERROR,
                skipRetry: true,
              },
            );
          }
          if (allowOverflow) {
            return tryWallet();
          }
        }
        throw err;
      }
    }
  }
}

/**
 * Unified pre-consumption entry point (`new-api/service/billing.go:PreConsumeBilling`).
 * Rejects saturated `quotaClamp` or negative pre-consume with HTTP 400 `model_price_error`.
 */
export async function preConsumeBilling(
  preConsumedQuota: number,
  relayInfo: BillingRelayContext,
  deps: BillingSessionDeps,
): Promise<void> {
  if (relayInfo.quotaClamp !== null) {
    throw new NewApiError(relayInfo.quotaClamp.message, {
      statusCode: 400,
      errorType: 'new_api_error',
      errorCode: ERROR_CODE_MODEL_PRICE_ERROR,
      skipRetry: true,
      localError: true,
    });
  }
  if (preConsumedQuota < 0) {
    throw new NewApiError(
      `pre-consume quota cannot be negative: ${preConsumedQuota}`,
      {
        statusCode: 400,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_MODEL_PRICE_ERROR,
        skipRetry: true,
        localError: true,
      },
    );
  }
  if (relayInfo.billing !== null) {
    await relayInfo.billing.reserveBeforeSubmit(preConsumedQuota);
    return;
  }
  const session = await createBillingSession(relayInfo, preConsumedQuota, deps);
  relayInfo.billing = session;
}

/**
 * Unified post-settlement entry point (`new-api/service/billing.go:SettleBilling`),
 * settling the `BillingSession` and triggering low-balance alerts when due.
 */
export async function settleBilling(
  relayInfo: BillingRelayContext,
  actualQuota: number,
  deps: BillingSessionDeps,
): Promise<void> {
  if (relayInfo.billing !== null) {
    const preConsumed = relayInfo.billing.getPreConsumedQuota();
    await relayInfo.billing.settle(actualQuota);

    if (actualQuota !== 0 && deps.notificationService) {
      if (relayInfo.billingSource === BILLING_SOURCE_SUBSCRIPTION) {
        if (
          relayInfo.subscriptionId > 0 &&
          relayInfo.subscriptionAmountTotal > 0
        ) {
          const usedBefore =
            relayInfo.subscriptionAmountUsedAfterPreConsume -
            relayInfo.subscriptionPreConsumed;
          const usedAfter =
            relayInfo.subscriptionAmountUsedAfterPreConsume +
            relayInfo.subscriptionPostDelta;
          await deps.notificationService.checkAndSendQuotaNotify({
            userId: relayInfo.userId,
            userEmail: relayInfo.userEmail,
            userSetting: relayInfo.userSetting,
            beforeQuota: relayInfo.subscriptionAmountTotal - usedBefore,
            afterQuota: relayInfo.subscriptionAmountTotal - usedAfter,
            isSubscription: true,
          });
        }
      } else {
        const delta = actualQuota - preConsumed;
        const afterQuota = relayInfo.userQuota - (delta + preConsumed);
        await deps.notificationService.checkAndSendQuotaNotify({
          userId: relayInfo.userId,
          userEmail: relayInfo.userEmail,
          userSetting: relayInfo.userSetting,
          beforeQuota: relayInfo.userQuota,
          afterQuota,
          isSubscription: false,
        });
      }
    }
    return;
  }

  // Fallback direct post-consume when `FreeModel` skipped `BillingSession` creation
  const quotaDelta = actualQuota - relayInfo.finalPreConsumedQuota;
  if (quotaDelta === 0) {
    return;
  }
  if (quotaDelta > 0) {
    await deps.store.decreaseUserQuota(relayInfo.userId, quotaDelta, false);
    if (!relayInfo.isPlayground && relayInfo.tokenId > 0) {
      await deps.store.decreaseTokenQuota(
        relayInfo.tokenId,
        relayInfo.tokenKey,
        quotaDelta,
      );
    }
  } else {
    await deps.store.increaseUserQuota(relayInfo.userId, -quotaDelta, false);
    if (!relayInfo.isPlayground && relayInfo.tokenId > 0) {
      await deps.store.increaseTokenQuota(
        relayInfo.tokenId,
        relayInfo.tokenKey,
        -quotaDelta,
      );
    }
  }
}
