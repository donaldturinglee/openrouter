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

/** Sentinel error thrown when atomic wallet reservation fails due to insufficient balance. */
export class InsufficientWalletQuotaError extends Error {
  constructor(message = 'wallet quota insufficient') {
    super(message);
    this.name = 'InsufficientWalletQuotaError';
  }
}

/** Request billing context mutated in-place by `BillingSession` (`RelayInfo` subset). */
export interface BillingRelayContext {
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
  finalPreConsumedQuota: number;
  quotaClamp: QuotaClamp | null;
  billing: BillingSession | null;
}

/** Wallet funding strategy (`new-api/service/funding_source.go:WalletFunding`). */
export class WalletFunding {
  consumed = 0;

  constructor(
    readonly userId: number,
    private readonly store: QuotaAccountingStore,
  ) {}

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
  private trusted = false;
  private fundingSettled = false;
  private settled = false;
  private refunded = false;
  private readonly mutex = new SessionMutex();

  constructor(
    private readonly relayInfo: BillingRelayContext,
    private readonly funding: WalletFunding,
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
    return this.tokenConsumed > 0 || this.funding.consumed > 0;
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
    return tokenTrusted && this.relayInfo.userQuota > trustQuota;
  }

  private syncRelayInfo(): void {
    this.relayInfo.finalPreConsumedQuota = this.preConsumedQuota;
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

    // Step 2: Reserve wallet quota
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
    try {
      if (requireAvailableQuota) {
        await this.funding.preConsume(delta);
      } else {
        await this.deps.store.decreaseUserQuota(
          this.funding.userId,
          delta,
          false,
        );
        this.funding.consumed += delta;
      }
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
      throw new NewApiError(err instanceof Error ? err.message : String(err), {
        statusCode: 500,
        errorType: 'new_api_error',
        errorCode: ERROR_CODE_UPDATE_DATA_ERROR,
        skipRetry: true,
      });
    }
  }

  private async rollbackFundingReserve(delta: number): Promise<void> {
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

/** Check the wallet balance before reserving user and token quota. */
export async function createBillingSession(
  relayInfo: BillingRelayContext,
  preConsumedQuota: number,
  deps: BillingSessionDeps,
): Promise<BillingSession> {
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
    await relayInfo.billing.settle(actualQuota);

    if (actualQuota !== 0 && deps.notificationService) {
      await deps.notificationService.checkAndSendQuotaNotify({
        userId: relayInfo.userId,
        userEmail: relayInfo.userEmail,
        userSetting: relayInfo.userSetting,
        beforeQuota: relayInfo.userQuota,
        afterQuota: relayInfo.userQuota - actualQuota,
      });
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
