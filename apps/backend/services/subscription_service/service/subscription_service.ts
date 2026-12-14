import * as crypto from 'node:crypto';
import {Decimal} from 'decimal.js';
import {and, asc, desc, eq, gte, inArray, isNull, lte, sql} from 'drizzle-orm';

import {
  HybridCache,
  createJsonCodec,
} from '../../../framework/database/hybrid_cache.js';
import type {
  DatabaseClient,
  DatabaseTransaction,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {
  validateWalletQuota,
  walletSubscriptionPurchaseQuotaStrict,
} from '../../billing_service/domain/quota_math.js';
import {
  InsufficientSubscriptionQuotaError,
  normalizeBillingPreference,
  type BillingPreference,
  type SubscriptionPreConsumeResult,
  type SubscriptionProviderHooks,
} from '../../billing_service/service/billing_session.js';
import {getQuotaPerUnit} from '../../billing_service/service/pricing_engine.js';
import {LogOther, LogType} from '../../relay_service/domain/log.js';
import {insertLogRow} from '../../relay_service/repository/log_repository.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {parseUserSetting, users} from '../../user_service/domain/user.js';
import type {AuthCacheManager} from '../../user_service/service/auth_cache_service.js';
import {
  SUBSCRIPTION_DURATION_UNITS,
  SUBSCRIPTION_PRE_CONSUME_STATUS,
  SUBSCRIPTION_RESET_PERIODS,
  USER_SUBSCRIPTION_STATUS,
  subscriptionOrders,
  subscriptionPlans,
  subscriptionPreConsumeRecords,
  userSubscriptions,
  type SubscriptionDurationUnit,
  type SubscriptionOrderRow,
  type SubscriptionPlanRow,
  type SubscriptionResetPeriod,
  type UserSubscriptionRow,
} from '../domain/subscription.js';

/** `subscriptionPlanCache` TTL: 300 seconds (`ROADMAP.md:310, 418`). */
export const SUBSCRIPTION_PLAN_CACHE_TTL_MS = 300_000;

/** `subscriptionPlanInfoCache` TTL: 120 seconds (`ROADMAP.md:310, 418`). */
export const SUBSCRIPTION_PLAN_INFO_CACHE_TTL_MS = 120_000;

/** Master-only background expiry/reset interval: 1 minute (`ROADMAP.md:312`). */
export const SUBSCRIPTION_SWEEP_INTERVAL_MS = 60_000;

/** Master-only background pre-consume cleanup interval: 30 minutes (`ROADMAP.md:312`). */
export const SUBSCRIPTION_PRE_CONSUME_CLEANUP_INTERVAL_MS = 30 * 60_000;

/** Retention window for `subscription_pre_consume_records`: 7 days (`ROADMAP.md:312`). */
export const SUBSCRIPTION_PRE_CONSUME_RETENTION_SECONDS = 7 * 86_400;

/** Maximum USD plan price (`ROADMAP.md:311`). */
export const MAX_SUBSCRIPTION_PLAN_PRICE_USD = 9_999;

/** Prefix identifying subscription orders on Waffo Pancake (`ROADMAP.md:318`). */
export const WAFFO_PANCAKE_SUB_PREFIX = 'WAFFO_PANCAKE_SUB-';

export const COMPLIANCE_REQUIRED_MESSAGE =
  'Payment, redemption, subscription, and invitation reward features are disabled. The administrator must confirm compliance terms before enabling them.';

export interface UpsertSubscriptionPlanInput {
  readonly title: string;
  readonly subtitle?: string;
  readonly description?: string;
  readonly currency?: string;
  readonly price_amount: number;
  readonly duration_unit: SubscriptionDurationUnit;
  readonly duration_value?: number;
  readonly custom_seconds?: number;
  readonly total_quota: number;
  readonly reset_period?: SubscriptionResetPeriod;
  readonly custom_reset_seconds?: number;
  readonly max_purchase_per_user?: number;
  readonly allow_wallet_overflow?: boolean;
  readonly upgrade_group?: string;
  readonly downgrade_group?: string;
  readonly models?: string | readonly string[];
  readonly sort_order?: number;
  readonly enabled?: boolean;
  readonly creem_product_id?: string;
  readonly waffo_pancake_product_id?: string;
}

class KeyedAsyncMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.tails.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }
}

/** Computes subscription end timestamp from `(startTimeSec, durationUnit, durationValue, customSeconds)`. */
export function computeSubscriptionEndTime(
  startTimeSec: number,
  unit: SubscriptionDurationUnit,
  value: number,
  customSeconds: number,
): number {
  const safeVal = Math.max(1, Math.trunc(value));
  switch (unit) {
    case 'hour':
      return startTimeSec + safeVal * 3_600;
    case 'day':
      return startTimeSec + safeVal * 86_400;
    case 'month': {
      const d = new Date(startTimeSec * 1000);
      d.setUTCMonth(d.getUTCMonth() + safeVal);
      return Math.floor(d.getTime() / 1000);
    }
    case 'year': {
      const d = new Date(startTimeSec * 1000);
      d.setUTCFullYear(d.getUTCFullYear() + safeVal);
      return Math.floor(d.getTime() / 1000);
    }
    case 'custom':
      return startTimeSec + Math.max(1, Math.trunc(customSeconds));
    default:
      return startTimeSec + 30 * 86_400;
  }
}

/**
 * Computes the next periodic quota reset timestamp (`ROADMAP.md:311`):
 * - `never`: `0`
 * - `daily`: next `00:00:00` UTC
 * - `weekly`: next Monday `00:00:00` UTC
 * - `monthly`: 1st of next month `00:00:00` UTC
 * - `custom`: `fromEpochSec + customResetSeconds`
 */
export function computeNextSubscriptionResetTime(
  period: SubscriptionResetPeriod,
  customResetSeconds: number,
  fromEpochSec: number,
): number {
  switch (period) {
    case 'never':
      return 0;
    case 'daily': {
      const d = new Date(fromEpochSec * 1000);
      const next = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate() + 1,
        0,
        0,
        0,
      );
      return Math.floor(next / 1000);
    }
    case 'weekly': {
      // Monday 00:00 UTC (`getUTCDay()`: 0=Sun, 1=Mon, ..., 6=Sat)
      const d = new Date(fromEpochSec * 1000);
      const dayOfWeek = d.getUTCDay();
      const daysUntilNextMonday = dayOfWeek === 0 ? 1 : 8 - dayOfWeek;
      const next = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate() + daysUntilNextMonday,
        0,
        0,
        0,
      );
      return Math.floor(next / 1000);
    }
    case 'monthly': {
      // 1st of next month 00:00 UTC
      const d = new Date(fromEpochSec * 1000);
      const next = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth() + 1,
        1,
        0,
        0,
        0,
      );
      return Math.floor(next / 1000);
    }
    case 'custom':
      return fromEpochSec + Math.max(1, Math.trunc(customResetSeconds));
    default:
      return 0;
  }
}

function advanceResetTimePastNow(
  period: SubscriptionResetPeriod,
  customResetSeconds: number,
  currentNextReset: number,
  nowSec: number,
): number {
  if (period === 'never') {
    return 0;
  }
  if (period === 'custom') {
    const step = Math.max(1, Math.trunc(customResetSeconds));
    if (currentNextReset <= 0) {
      return nowSec + step;
    }
    const elapsedSteps = Math.floor((nowSec - currentNextReset) / step) + 1;
    return currentNextReset + Math.max(1, elapsedSteps) * step;
  }
  return computeNextSubscriptionResetTime(period, customResetSeconds, nowSec);
}

function normalizeModelsCsv(raw?: string | readonly string[]): string {
  if (!raw) {
    return '';
  }
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return Array.from(
    new Set(items.map((s) => String(s).trim()).filter((s) => s !== '')),
  ).join(',');
}

function subscriptionAllowsModel(
  modelsCsv: string,
  modelName: string,
): boolean {
  const trimmed = modelsCsv.trim();
  if (!trimmed || !modelName.trim()) {
    return true;
  }
  const allowed = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.length === 0) {
    return true;
  }
  return allowed.includes(modelName.trim());
}

export interface SubscriptionCheckoutGatewayHook {
  createSubscriptionCheckout(params: {
    order: SubscriptionOrderRow;
    plan: SubscriptionPlanRow;
    paymentMethod: 'epay' | 'stripe' | 'creem' | 'waffo_pancake';
    subPaymentType?: string;
    successUrl?: string;
    cancelUrl?: string;
  }): Promise<Record<string, unknown>>;
}

export interface SubscriptionServiceDeps {
  readonly db: DatabaseClient;
  readonly logDb?: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly authCache: AuthCacheManager;
  readonly valkey?: ValkeyClientLike;
  readonly isMasterNode?: boolean;
  readonly nowSeconds?: () => number;
  readonly onLog?: (line: string) => void;
}

/**
 * Subscription plan management, user subscription lifecycle, periodic quota resets,
 * `SubscriptionProviderHooks`, and master-only background sweepers (`ROADMAP.md:309-313`).
 */
export class SubscriptionService implements SubscriptionProviderHooks {
  private readonly nowSeconds: () => number;
  private readonly logDb: DatabaseClient;
  readonly subscriptionPlanCache: HybridCache<SubscriptionPlanRow[]>;
  readonly subscriptionPlanInfoCache: HybridCache<SubscriptionPlanRow[]>;
  private readonly orderMutex = new KeyedAsyncMutex();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private gatewayHook?: SubscriptionCheckoutGatewayHook;

  constructor(private readonly deps: SubscriptionServiceDeps) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.logDb = deps.logDb ?? deps.db;

    this.subscriptionPlanCache = new HybridCache<SubscriptionPlanRow[]>({
      namespace: 'openrouter:sub_plans_all',
      codec: createJsonCodec<SubscriptionPlanRow[]>(),
      valkey: deps.valkey,
      defaultTtlMs: SUBSCRIPTION_PLAN_CACHE_TTL_MS,
      janitorIntervalMs: 0,
    });
    this.subscriptionPlanInfoCache = new HybridCache<SubscriptionPlanRow[]>({
      namespace: 'openrouter:sub_plans_public',
      codec: createJsonCodec<SubscriptionPlanRow[]>(),
      valkey: deps.valkey,
      defaultTtlMs: SUBSCRIPTION_PLAN_INFO_CACHE_TTL_MS,
      janitorIntervalMs: 0,
    });
  }

  setGatewayHook(hook: SubscriptionCheckoutGatewayHook): void {
    this.gatewayHook = hook;
  }

  /** Starts master-only 1-minute expiry/reset and 30-minute pre-consume cleanup timers (`ROADMAP.md:312`). */
  startBackgroundWorkers(): void {
    if (!this.deps.isMasterNode) {
      return;
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.runExpiryAndResetSweep(300).catch((err) => {
          this.deps.onLog?.(
            `[SUB_ERR] expiry/reset sweep failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, SUBSCRIPTION_SWEEP_INTERVAL_MS);
      this.sweepTimer.unref?.();
    }
    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => {
        void this.cleanupStalePreConsumeRecords().catch((err) => {
          this.deps.onLog?.(
            `[SUB_ERR] pre-consume cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, SUBSCRIPTION_PRE_CONSUME_CLEANUP_INTERVAL_MS);
      this.cleanupTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.subscriptionPlanCache.dispose();
    this.subscriptionPlanInfoCache.dispose();
  }

  async invalidatePlanCaches(): Promise<void> {
    await Promise.all([
      this.subscriptionPlanCache.deleteMany(['all']),
      this.subscriptionPlanInfoCache.deleteMany(['enabled']),
    ]);
  }

  private assertComplianceConfirmed(): void {
    if (!this.deps.optionCenter.isPaymentComplianceConfirmed()) {
      throw new ResponseError({
        statusCode: 403,
        message: COMPLIANCE_REQUIRED_MESSAGE,
      });
    }
  }

  private validatePlanInput(input: UpsertSubscriptionPlanInput): {
    title: string;
    subtitle: string;
    description: string;
    currency: 'USD';
    priceAmount: number;
    durationUnit: SubscriptionDurationUnit;
    durationValue: number;
    customSeconds: number;
    totalQuota: number;
    resetPeriod: SubscriptionResetPeriod;
    customResetSeconds: number;
    maxPurchasePerUser: number;
    allowWalletOverflow: boolean;
    upgradeGroup: string;
    downgradeGroup: string;
    models: string;
    sortOrder: number;
    enabled: boolean;
    creemProductId: string;
    waffoPancakeProductId: string;
  } {
    const title = (input.title ?? '').trim();
    if (!title || Array.from(title).length > 128) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Plan title must be 1 to 128 characters',
      });
    }
    const currency = (input.currency ?? 'USD').trim().toUpperCase();
    if (currency !== 'USD') {
      throw new ResponseError({
        statusCode: 400,
        message: 'Subscription plans only support USD currency',
      });
    }
    const priceAmount = Number(input.price_amount);
    if (
      !Number.isFinite(priceAmount) ||
      priceAmount < 0 ||
      priceAmount > MAX_SUBSCRIPTION_PLAN_PRICE_USD
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: `Plan price_amount must be between 0 and ${MAX_SUBSCRIPTION_PLAN_PRICE_USD} USD`,
      });
    }

    const durationUnit = input.duration_unit;
    if (
      !(SUBSCRIPTION_DURATION_UNITS as readonly string[]).includes(durationUnit)
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid subscription duration_unit',
      });
    }
    const durationValue = Math.max(1, Math.trunc(input.duration_value ?? 1));
    const customSeconds = Math.max(0, Math.trunc(input.custom_seconds ?? 0));
    if (durationUnit === 'custom' && customSeconds <= 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'custom_seconds must be greater than 0 for custom duration',
      });
    }

    const totalQuota = Math.trunc(Number(input.total_quota ?? 0));
    if (!Number.isSafeInteger(totalQuota) || totalQuota < 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'total_quota must be a non-negative integer (0 = unlimited)',
      });
    }
    if (totalQuota > 0) {
      validateWalletQuota(totalQuota);
    }

    const resetPeriod = input.reset_period ?? 'never';
    if (
      !(SUBSCRIPTION_RESET_PERIODS as readonly string[]).includes(resetPeriod)
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid subscription reset_period',
      });
    }
    const customResetSeconds = Math.max(
      0,
      Math.trunc(input.custom_reset_seconds ?? 0),
    );
    if (resetPeriod === 'custom' && customResetSeconds <= 0) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'custom_reset_seconds must be greater than 0 for custom reset_period',
      });
    }

    const maxPurchasePerUser = Math.max(
      0,
      Math.trunc(input.max_purchase_per_user ?? 0),
    );

    return {
      title,
      subtitle: (input.subtitle ?? '').trim().slice(0, 255),
      description: (input.description ?? '').trim(),
      currency: 'USD',
      priceAmount,
      durationUnit,
      durationValue,
      customSeconds,
      totalQuota,
      resetPeriod,
      customResetSeconds,
      maxPurchasePerUser,
      allowWalletOverflow: input.allow_wallet_overflow !== false,
      upgradeGroup: (input.upgrade_group ?? '').trim(),
      downgradeGroup: (input.downgrade_group ?? '').trim(),
      models: normalizeModelsCsv(input.models),
      sortOrder: Math.trunc(input.sort_order ?? 0),
      enabled: input.enabled !== false,
      creemProductId: (input.creem_product_id ?? '').trim(),
      waffoPancakeProductId: (input.waffo_pancake_product_id ?? '').trim(),
    };
  }

  /** Lists all non-deleted plans (cached in `subscriptionPlanCache` for 300s). */
  async listAllPlans(): Promise<SubscriptionPlanRow[]> {
    const cached = await this.subscriptionPlanCache.get('all');
    if (cached.found && cached.value) {
      return cached.value;
    }
    const rows = await this.deps.db
      .select()
      .from(subscriptionPlans)
      .where(isNull(subscriptionPlans.deletedAt))
      .orderBy(asc(subscriptionPlans.sortOrder), asc(subscriptionPlans.id));
    await this.subscriptionPlanCache.setWithTtl(
      'all',
      rows,
      SUBSCRIPTION_PLAN_CACHE_TTL_MS,
    );
    return rows;
  }

  /** Lists enabled public plans (cached in `subscriptionPlanInfoCache` for 120s). */
  async listEnabledPlans(): Promise<SubscriptionPlanRow[]> {
    const cached = await this.subscriptionPlanInfoCache.get('enabled');
    if (cached.found && cached.value) {
      return cached.value;
    }
    const all = await this.listAllPlans();
    const enabled = all.filter((p) => p.enabled);
    await this.subscriptionPlanInfoCache.setWithTtl(
      'enabled',
      enabled,
      SUBSCRIPTION_PLAN_INFO_CACHE_TTL_MS,
    );
    return enabled;
  }

  async createPlan(
    input: UpsertSubscriptionPlanInput,
  ): Promise<SubscriptionPlanRow> {
    this.assertComplianceConfirmed();
    const validated = this.validatePlanInput(input);
    const nowSec = this.nowSeconds();
    const [inserted] = await this.deps.db
      .insert(subscriptionPlans)
      .values({
        ...validated,
        createdAt: nowSec,
        updatedAt: nowSec,
      })
      .returning();
    await this.invalidatePlanCaches();
    return inserted!;
  }

  async updatePlan(
    planId: number,
    input: UpsertSubscriptionPlanInput,
  ): Promise<SubscriptionPlanRow> {
    this.assertComplianceConfirmed();
    const validated = this.validatePlanInput(input);
    const nowSec = this.nowSeconds();
    const [updated] = await this.deps.db
      .update(subscriptionPlans)
      .set({
        ...validated,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(subscriptionPlans.id, planId),
          isNull(subscriptionPlans.deletedAt),
        ),
      )
      .returning();
    if (!updated) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Subscription plan not found',
      });
    }
    await this.invalidatePlanCaches();
    return updated;
  }

  /** `POST /api/subscription/admin/plans/:id/status` (Cross-Phase Rule 6: `POST` instead of `PATCH`). */
  async updatePlanStatus(
    planId: number,
    enabled: boolean,
  ): Promise<SubscriptionPlanRow> {
    this.assertComplianceConfirmed();
    const nowSec = this.nowSeconds();
    const [updated] = await this.deps.db
      .update(subscriptionPlans)
      .set({
        enabled,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(subscriptionPlans.id, planId),
          isNull(subscriptionPlans.deletedAt),
        ),
      )
      .returning();
    if (!updated) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Subscription plan not found',
      });
    }
    await this.invalidatePlanCaches();
    return updated;
  }

  async deletePlan(planId: number): Promise<void> {
    const [updated] = await this.deps.db
      .update(subscriptionPlans)
      .set({
        deletedAt: new Date(this.nowSeconds() * 1000),
        enabled: false,
      })
      .where(
        and(
          eq(subscriptionPlans.id, planId),
          isNull(subscriptionPlans.deletedAt),
        ),
      )
      .returning({id: subscriptionPlans.id});
    if (!updated) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Subscription plan not found',
      });
    }
    await this.invalidatePlanCaches();
  }

  private async lockUserRowInTx(
    tx: QueryExecutor,
    userId: number,
  ): Promise<{
    id: number;
    username: string;
    group: string;
    quota: number;
  } | null> {
    const raw = await tx.execute(
      sql`SELECT id, username, "group", quota FROM users WHERE id = ${userId} AND deleted_at IS NULL FOR UPDATE`,
    );
    const rows = (
      Array.isArray(raw) ? raw : ((raw as {rows?: unknown[]}).rows ?? [])
    ) as Array<{id: number; username: string; group: string; quota: number}>;
    const r = rows[0];
    if (!r) {
      return null;
    }
    return {
      id: Number(r.id),
      username: String(r.username),
      group: String(r.group || 'default'),
      quota: Number(r.quota),
    };
  }

  /**
   * Issues an active `user_subscriptions` row inside an existing transaction and applies `upgrade_group`
   * (`ROADMAP.md:311`). Returns `{subscription, groupChanged}`.
   */
  private async activateUserSubscriptionInTx(
    tx: DatabaseTransaction,
    params: {
      userId: number;
      plan: SubscriptionPlanRow;
      source: 'purchase' | 'admin_bind';
      orderId: number;
      nowSec: number;
    },
  ): Promise<{subscription: UserSubscriptionRow; groupChanged: boolean}> {
    const lockedUser = await this.lockUserRowInTx(tx, params.userId);
    if (!lockedUser) {
      throw new ResponseError({
        statusCode: 404,
        message: 'User does not exist',
      });
    }

    const startTime = params.nowSec;
    const endTime = computeSubscriptionEndTime(
      startTime,
      params.plan.durationUnit as SubscriptionDurationUnit,
      params.plan.durationValue,
      params.plan.customSeconds,
    );
    const resetPeriod = params.plan.resetPeriod as SubscriptionResetPeriod;
    const nextResetTime = computeNextSubscriptionResetTime(
      resetPeriod,
      params.plan.customResetSeconds,
      startTime,
    );

    const prevUserGroup = lockedUser.group || 'default';
    const upgradeGroup = params.plan.upgradeGroup.trim();
    let groupChanged = false;

    if (upgradeGroup !== '' && lockedUser.group !== upgradeGroup) {
      await this.deps.authCache.incrementUserAuthVersionWithFenceInTx(
        tx,
        params.userId,
      );
      await tx
        .update(users)
        .set({group: upgradeGroup})
        .where(eq(users.id, params.userId));
      groupChanged = true;
    }

    const [created] = await tx
      .insert(userSubscriptions)
      .values({
        userId: params.userId,
        planId: params.plan.id,
        planTitleSnapshot: params.plan.title,
        source: params.source,
        orderId: params.orderId,
        status: USER_SUBSCRIPTION_STATUS.ACTIVE,
        startTime,
        endTime,
        amountTotal: params.plan.totalQuota,
        amountUsed: 0,
        resetPeriod,
        customResetSeconds: params.plan.customResetSeconds,
        nextResetTime,
        lastResetTime: startTime,
        resetCount: 0,
        allowWalletOverflow: params.plan.allowWalletOverflow,
        upgradeGroup,
        downgradeGroup: params.plan.downgradeGroup.trim(),
        prevUserGroup,
        modelsSnapshot: params.plan.models,
        createdAt: startTime,
        updatedAt: startTime,
      })
      .returning();

    return {subscription: created!, groupChanged};
  }

  /**
   * Evaluates `downgrade_group` / `prev_user_group` on subscription expiry, cancellation, or deletion (`ROADMAP.md:311`):
   * - Only downgrades when NO other active subscription for `userId` has `upgrade_group != ''`.
   * - Explicit `downgrade_group` applies whatever the user's current group is.
   * - Otherwise returns to `prev_user_group` ONLY if `user.group === sub.upgrade_group`.
   */
  private async applyGroupDowngradeIfEligibleInTx(
    tx: DatabaseTransaction,
    sub: Pick<
      UserSubscriptionRow,
      'id' | 'userId' | 'upgradeGroup' | 'downgradeGroup' | 'prevUserGroup'
    >,
    nowSec: number,
  ): Promise<boolean> {
    const upgradeGroup = sub.upgradeGroup.trim();
    const downgradeGroup = sub.downgradeGroup.trim();
    if (upgradeGroup === '' && downgradeGroup === '') {
      return false;
    }

    const lockedUser = await this.lockUserRowInTx(tx, sub.userId);
    if (!lockedUser) {
      return false;
    }

    // Check if another active subscription still holds a group upgrade.
    const rawOther = await tx.execute(
      sql`SELECT id FROM user_subscriptions
          WHERE user_id = ${sub.userId}
            AND id <> ${sub.id}
            AND status = ${USER_SUBSCRIPTION_STATUS.ACTIVE}
            AND deleted_at IS NULL
            AND end_time > ${nowSec}
            AND upgrade_group <> ''
          LIMIT 1`,
    );
    const otherRows = Array.isArray(rawOther)
      ? rawOther
      : ((rawOther as {rows?: unknown[]}).rows ?? []);
    if (otherRows.length > 0) {
      return false;
    }

    let targetGroup: string | null = null;
    if (downgradeGroup !== '') {
      targetGroup = downgradeGroup;
    } else if (upgradeGroup !== '' && lockedUser.group === upgradeGroup) {
      targetGroup = sub.prevUserGroup.trim() || 'default';
    }

    if (targetGroup === null || targetGroup === lockedUser.group) {
      return false;
    }

    await this.deps.authCache.incrementUserAuthVersionWithFenceInTx(
      tx,
      sub.userId,
    );
    await tx
      .update(users)
      .set({group: targetGroup})
      .where(eq(users.id, sub.userId));
    return true;
  }

  /** Self-service purchase of a subscription plan via `balance` or external gateway (`ROADMAP.md:311, 319`). */
  async purchaseSubscription(params: {
    userId: number;
    planId: number;
    paymentMethod: string;
    subPaymentType?: string;
    successUrl?: string;
    cancelUrl?: string;
  }): Promise<{
    order: SubscriptionOrderRow;
    subscription?: UserSubscriptionRow;
    checkout?: Record<string, unknown>;
  }> {
    this.assertComplianceConfirmed();

    const method = params.paymentMethod.trim().toLowerCase();
    if (method === 'waffo') {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Waffo supports wallet top-ups only and cannot be used for subscriptions',
      });
    }
    if (
      method !== 'balance' &&
      method !== 'epay' &&
      method !== 'stripe' &&
      method !== 'creem' &&
      method !== 'waffo_pancake'
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: `Unsupported subscription payment method: ${params.paymentMethod}`,
      });
    }

    const plans = await this.listEnabledPlans();
    const plan = plans.find((p) => p.id === params.planId);
    if (!plan) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Subscription plan is not available',
      });
    }

    const nowSec = this.nowSeconds();

    // Enforce `max_purchase_per_user` when > 0
    if (plan.maxPurchasePerUser > 0) {
      const existingSubs = await this.deps.db
        .select({id: userSubscriptions.id})
        .from(userSubscriptions)
        .where(
          and(
            eq(userSubscriptions.userId, params.userId),
            eq(userSubscriptions.planId, plan.id),
            isNull(userSubscriptions.deletedAt),
          ),
        );
      if (existingSubs.length >= plan.maxPurchasePerUser) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Purchase limit reached for this subscription plan',
        });
      }
    }

    if (method === 'balance') {
      const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
      const neededQuota = walletSubscriptionPurchaseQuotaStrict(
        new Decimal(plan.priceAmount).mul(new Decimal(quotaPerUnit)),
      );
      const tradeNo = `SUB_BAL_${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

      let createdOrder!: SubscriptionOrderRow;
      let createdSub!: UserSubscriptionRow;
      let groupChanged = false;
      let username = '';

      await this.deps.db.transaction(async (tx) => {
        const lockedUser = await this.lockUserRowInTx(tx, params.userId);
        if (!lockedUser) {
          throw new ResponseError({
            statusCode: 404,
            message: 'User does not exist',
          });
        }
        username = lockedUser.username;

        if (neededQuota > 0) {
          const deducted = await tx
            .update(users)
            .set({
              quota: sql`${users.quota} - ${neededQuota}`,
            })
            .where(
              and(
                eq(users.id, params.userId),
                isNull(users.deletedAt),
                gte(users.quota, neededQuota),
              ),
            )
            .returning({id: users.id});
          if (deducted.length !== 1) {
            throw new ResponseError({
              statusCode: 400,
              message: 'Insufficient wallet balance to purchase subscription',
            });
          }
        }

        const [ord] = await tx
          .insert(subscriptionOrders)
          .values({
            userId: params.userId,
            planId: plan.id,
            tradeNo,
            paymentMethod: 'balance',
            priceAmount: plan.priceAmount,
            currency: 'USD',
            money: plan.priceAmount,
            quotaDeducted: neededQuota,
            status: 'success',
            createTime: nowSec,
            completeTime: nowSec,
          })
          .returning();

        const activated = await this.activateUserSubscriptionInTx(tx, {
          userId: params.userId,
          plan,
          source: 'purchase',
          orderId: ord!.id,
          nowSec,
        });

        const [updatedOrd] = await tx
          .update(subscriptionOrders)
          .set({userSubscriptionId: activated.subscription.id})
          .where(eq(subscriptionOrders.id, ord!.id))
          .returning();

        createdOrder = updatedOrd!;
        createdSub = activated.subscription;
        groupChanged = activated.groupChanged;
      });

      if (groupChanged) {
        await this.deps.authCache.publishUserAuthCache(params.userId, false);
      } else if (neededQuota > 0) {
        await this.deps.authCache.applyUserQuotaDelta(
          params.userId,
          -neededQuota,
        );
      }

      const other = new LogOther();
      const content = other.setContent([
        {
          key: 'Purchased subscription plan {{title}} via wallet balance',
          params: {title: plan.title},
        },
      ]);
      await insertLogRow(this.logDb, {
        userId: params.userId,
        createdAt: nowSec,
        type: LogType.Consume,
        content,
        username,
        quota: neededQuota,
        other: other.jsonString(),
      });

      return {order: createdOrder, subscription: createdSub};
    }

    // External payment gateway order (`epay`, `stripe`, `creem`, `waffo_pancake`)
    const tradePrefix =
      method === 'waffo_pancake' ? WAFFO_PANCAKE_SUB_PREFIX : 'SUB_';
    const tradeNo = `${tradePrefix}${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

    const [pendingOrder] = await this.deps.db
      .insert(subscriptionOrders)
      .values({
        userId: params.userId,
        planId: plan.id,
        tradeNo,
        paymentMethod: method,
        subPaymentType: params.subPaymentType?.trim() ?? '',
        priceAmount: plan.priceAmount,
        currency: 'USD',
        money: plan.priceAmount,
        quotaDeducted: 0,
        status: 'pending',
        createTime: nowSec,
      })
      .returning();

    let checkout: Record<string, unknown> = {
      trade_no: tradeNo,
      payment_method: method,
    };
    if (this.gatewayHook) {
      checkout = await this.gatewayHook.createSubscriptionCheckout({
        order: pendingOrder!,
        plan,
        paymentMethod: method,
        subPaymentType: params.subPaymentType,
        successUrl: params.successUrl,
        cancelUrl: params.cancelUrl,
      });
    }

    return {order: pendingOrder!, checkout};
  }

  /**
   * Completes a pending external-gateway subscription order idempotently (`FOR UPDATE` + order lock + gateway tamper check).
   */
  async completeSubscriptionOrderByTradeNo(params: {
    tradeNo: string;
    expectedGateway: 'epay' | 'stripe' | 'creem' | 'waffo_pancake';
    expectedBuyerId?: number;
  }): Promise<{
    alreadyCompleted: boolean;
    order: SubscriptionOrderRow;
    subscription?: UserSubscriptionRow;
  }> {
    this.assertComplianceConfirmed();
    const trimmedTrade = params.tradeNo.trim();
    if (!trimmedTrade) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing subscription trade_no',
      });
    }

    return this.orderMutex.runExclusive(trimmedTrade, async () => {
      const nowSec = this.nowSeconds();
      let groupChanged = false;
      let targetUserId = 0;

      const outcome = await this.deps.db.transaction(async (tx) => {
        const rawOrder = await tx.execute(
          sql`SELECT * FROM subscription_orders WHERE trade_no = ${trimmedTrade} FOR UPDATE`,
        );
        const orderRows = (
          Array.isArray(rawOrder)
            ? rawOrder
            : ((rawOrder as {rows?: unknown[]}).rows ?? [])
        ) as Array<Record<string, unknown>>;
        if (orderRows.length === 0) {
          throw new ResponseError({
            statusCode: 404,
            message: 'Subscription order not found',
          });
        }
        const [lockedOrder] = await tx
          .select()
          .from(subscriptionOrders)
          .where(eq(subscriptionOrders.tradeNo, trimmedTrade));
        if (!lockedOrder) {
          throw new ResponseError({
            statusCode: 404,
            message: 'Subscription order not found',
          });
        }

        // Cross-gateway tamper check (`ROADMAP.md:317`)
        if (lockedOrder.paymentMethod !== params.expectedGateway) {
          throw new ResponseError({
            statusCode: 400,
            message: `Cross-gateway callback mismatch: order uses ${lockedOrder.paymentMethod}, got ${params.expectedGateway}`,
          });
        }
        if (
          params.expectedBuyerId !== undefined &&
          lockedOrder.userId !== params.expectedBuyerId
        ) {
          throw new ResponseError({
            statusCode: 400,
            message: 'BuyerIdentity does not match subscription order owner',
          });
        }

        if (lockedOrder.status === 'success') {
          return {alreadyCompleted: true, order: lockedOrder};
        }
        if (lockedOrder.status !== 'pending') {
          throw new ResponseError({
            statusCode: 400,
            message: `Subscription order cannot be completed from status "${lockedOrder.status}"`,
          });
        }

        const [plan] = await tx
          .select()
          .from(subscriptionPlans)
          .where(eq(subscriptionPlans.id, lockedOrder.planId));
        if (!plan) {
          throw new ResponseError({
            statusCode: 404,
            message: 'Subscription plan no longer exists',
          });
        }

        const activated = await this.activateUserSubscriptionInTx(tx, {
          userId: lockedOrder.userId,
          plan,
          source: 'purchase',
          orderId: lockedOrder.id,
          nowSec,
        });

        const [updatedOrder] = await tx
          .update(subscriptionOrders)
          .set({
            status: 'success',
            completeTime: nowSec,
            userSubscriptionId: activated.subscription.id,
          })
          .where(eq(subscriptionOrders.id, lockedOrder.id))
          .returning();

        groupChanged = activated.groupChanged;
        targetUserId = lockedOrder.userId;

        return {
          alreadyCompleted: false,
          order: updatedOrder!,
          subscription: activated.subscription,
        };
      });

      if (groupChanged && targetUserId > 0) {
        await this.deps.authCache.publishUserAuthCache(targetUserId, false);
      }

      return outcome;
    });
  }

  /** Marks a pending subscription order as `'failed'` or `'closed'` (e.g. Stripe async failure/expiry). */
  async failOrCloseSubscriptionOrderByTradeNo(params: {
    tradeNo: string;
    expectedGateway: string;
    nextStatus: 'failed' | 'closed';
  }): Promise<void> {
    const trimmed = params.tradeNo.trim();
    if (!trimmed) {
      return;
    }
    await this.orderMutex.runExclusive(trimmed, async () => {
      await this.deps.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM subscription_orders WHERE trade_no = ${trimmed} FOR UPDATE`,
        );
        await tx
          .update(subscriptionOrders)
          .set({
            status: params.nextStatus,
            completeTime: this.nowSeconds(),
          })
          .where(
            and(
              eq(subscriptionOrders.tradeNo, trimmed),
              eq(subscriptionOrders.paymentMethod, params.expectedGateway),
              eq(subscriptionOrders.status, 'pending'),
            ),
          );
      });
    });
  }

  /** Admin direct plan binding (`POST /api/subscription/admin/bind`). */
  async adminBindPlanToUser(params: {
    userId: number;
    planId: number;
  }): Promise<UserSubscriptionRow> {
    this.assertComplianceConfirmed();
    const [plan] = await this.deps.db
      .select()
      .from(subscriptionPlans)
      .where(
        and(
          eq(subscriptionPlans.id, params.planId),
          isNull(subscriptionPlans.deletedAt),
        ),
      );
    if (!plan) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Subscription plan not found',
      });
    }

    const nowSec = this.nowSeconds();
    let groupChanged = false;
    const sub = await this.deps.db.transaction(async (tx) => {
      const activated = await this.activateUserSubscriptionInTx(tx, {
        userId: params.userId,
        plan,
        source: 'admin_bind',
        orderId: 0,
        nowSec,
      });
      groupChanged = activated.groupChanged;
      return activated.subscription;
    });

    if (groupChanged) {
      await this.deps.authCache.publishUserAuthCache(params.userId, false);
    }
    return sub;
  }

  /** Admin reset of one or more user subscriptions (`advance_reset_time` optional, `ROADMAP.md:313`). */
  async adminResetSubscriptions(params: {
    subscriptionIds?: readonly number[];
    userId?: number;
    advanceResetTime?: boolean;
  }): Promise<number> {
    const nowSec = this.nowSeconds();
    const advance = Boolean(params.advanceResetTime);

    return this.deps.db.transaction(async (tx) => {
      let targets: UserSubscriptionRow[];
      if (params.subscriptionIds && params.subscriptionIds.length > 0) {
        targets = await tx
          .select()
          .from(userSubscriptions)
          .where(
            and(
              inArray(userSubscriptions.id, [...params.subscriptionIds]),
              isNull(userSubscriptions.deletedAt),
            ),
          );
      } else if (params.userId && params.userId > 0) {
        targets = await tx
          .select()
          .from(userSubscriptions)
          .where(
            and(
              eq(userSubscriptions.userId, params.userId),
              eq(userSubscriptions.status, USER_SUBSCRIPTION_STATUS.ACTIVE),
              isNull(userSubscriptions.deletedAt),
            ),
          );
      } else {
        throw new ResponseError({
          statusCode: 400,
          message: 'Specify subscription_ids or user_id to reset',
        });
      }

      let count = 0;
      for (const sub of targets) {
        const nextResetTime =
          advance && sub.resetPeriod !== 'never'
            ? computeNextSubscriptionResetTime(
                sub.resetPeriod as SubscriptionResetPeriod,
                sub.customResetSeconds,
                nowSec,
              )
            : sub.nextResetTime;

        await tx
          .update(userSubscriptions)
          .set({
            amountUsed: 0,
            lastResetTime: nowSec,
            resetCount: sub.resetCount + 1,
            nextResetTime,
            updatedAt: nowSec,
          })
          .where(eq(userSubscriptions.id, sub.id));
        count += 1;
      }
      return count;
    });
  }

  /** Admin invalidation (`status = 'cancelled'`, triggering `downgrade_group`, `ROADMAP.md:311, 313`). */
  async adminInvalidateSubscription(
    subscriptionId: number,
  ): Promise<UserSubscriptionRow> {
    const nowSec = this.nowSeconds();
    let groupChanged = false;
    let targetUserId = 0;

    const updated = await this.deps.db.transaction(async (tx) => {
      const raw = await tx.execute(
        sql`SELECT id FROM user_subscriptions WHERE id = ${subscriptionId} AND deleted_at IS NULL FOR UPDATE`,
      );
      const locked = Array.isArray(raw)
        ? raw
        : ((raw as {rows?: unknown[]}).rows ?? []);
      if (locked.length === 0) {
        throw new ResponseError({
          statusCode: 404,
          message: 'User subscription not found',
        });
      }
      const [sub] = await tx
        .select()
        .from(userSubscriptions)
        .where(eq(userSubscriptions.id, subscriptionId));
      if (!sub) {
        throw new ResponseError({
          statusCode: 404,
          message: 'User subscription not found',
        });
      }
      targetUserId = sub.userId;

      const [nextRow] = await tx
        .update(userSubscriptions)
        .set({
          status: USER_SUBSCRIPTION_STATUS.CANCELLED,
          updatedAt: nowSec,
        })
        .where(eq(userSubscriptions.id, subscriptionId))
        .returning();

      if (sub.status === USER_SUBSCRIPTION_STATUS.ACTIVE) {
        groupChanged = await this.applyGroupDowngradeIfEligibleInTx(
          tx,
          sub,
          nowSec,
        );
      }
      return nextRow!;
    });

    if (groupChanged && targetUserId > 0) {
      await this.deps.authCache.publishUserAuthCache(targetUserId, false);
    }
    return updated;
  }

  /** Admin soft-deletion of a user subscription (triggering `downgrade_group`, `ROADMAP.md:311, 313`). */
  async adminDeleteSubscription(subscriptionId: number): Promise<void> {
    const nowSec = this.nowSeconds();
    let groupChanged = false;
    let targetUserId = 0;

    await this.deps.db.transaction(async (tx) => {
      const raw = await tx.execute(
        sql`SELECT id FROM user_subscriptions WHERE id = ${subscriptionId} AND deleted_at IS NULL FOR UPDATE`,
      );
      const locked = Array.isArray(raw)
        ? raw
        : ((raw as {rows?: unknown[]}).rows ?? []);
      if (locked.length === 0) {
        throw new ResponseError({
          statusCode: 404,
          message: 'User subscription not found',
        });
      }
      const [sub] = await tx
        .select()
        .from(userSubscriptions)
        .where(eq(userSubscriptions.id, subscriptionId));
      if (!sub) {
        throw new ResponseError({
          statusCode: 404,
          message: 'User subscription not found',
        });
      }
      targetUserId = sub.userId;

      await tx
        .update(userSubscriptions)
        .set({
          deletedAt: new Date(nowSec * 1000),
          status:
            sub.status === USER_SUBSCRIPTION_STATUS.ACTIVE
              ? USER_SUBSCRIPTION_STATUS.CANCELLED
              : sub.status,
          updatedAt: nowSec,
        })
        .where(eq(userSubscriptions.id, subscriptionId));

      if (sub.status === USER_SUBSCRIPTION_STATUS.ACTIVE) {
        groupChanged = await this.applyGroupDowngradeIfEligibleInTx(
          tx,
          sub,
          nowSec,
        );
      }
    });

    if (groupChanged && targetUserId > 0) {
      await this.deps.authCache.publishUserAuthCache(targetUserId, false);
    }
  }

  /** Updates caller's `users.setting.billing_preference` (`POST /api/subscription/preference`). */
  async updateUserBillingPreference(
    userId: number,
    rawPref: string,
  ): Promise<BillingPreference> {
    const allowed = new Set([
      'subscription_first',
      'wallet_first',
      'subscription_only',
      'wallet_only',
    ]);
    const normalized = rawPref.trim().toLowerCase();
    if (!allowed.has(normalized)) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Invalid billing_preference (expected subscription_first, wallet_first, subscription_only, or wallet_only)',
      });
    }
    const pref = normalizeBillingPreference(normalized);

    const [user] = await this.deps.db
      .select({setting: users.setting})
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)));
    if (!user) {
      throw new ResponseError({
        statusCode: 404,
        message: 'User does not exist',
      });
    }

    const nextSetting = {
      ...parseUserSetting(user.setting),
      billing_preference: pref,
    };
    await this.deps.db
      .update(users)
      .set({setting: nextSetting})
      .where(eq(users.id, userId));
    await this.deps.authCache.publishUserAuthCache(userId, false);
    return pref;
  }

  async getSelfSubscriptionsOverview(userId: number): Promise<{
    billing_preference: BillingPreference;
    subscriptions: UserSubscriptionRow[];
    orders: SubscriptionOrderRow[];
  }> {
    const [user] = await this.deps.db
      .select({setting: users.setting})
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)));
    const pref = normalizeBillingPreference(
      parseUserSetting(user?.setting).billing_preference,
    );

    const subs = await this.deps.db
      .select()
      .from(userSubscriptions)
      .where(
        and(
          eq(userSubscriptions.userId, userId),
          isNull(userSubscriptions.deletedAt),
        ),
      )
      .orderBy(asc(userSubscriptions.endTime), asc(userSubscriptions.id));

    const orders = await this.deps.db
      .select()
      .from(subscriptionOrders)
      .where(eq(subscriptionOrders.userId, userId))
      .orderBy(desc(subscriptionOrders.createTime), desc(subscriptionOrders.id))
      .limit(50);

    return {
      billing_preference: pref,
      subscriptions: subs,
      orders,
    };
  }

  async adminListSubscriptions(params: {
    page: number;
    pageSize: number;
    userId?: number;
    planId?: number;
    status?: string;
  }): Promise<{
    items: Array<UserSubscriptionRow & {username?: string}>;
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(100, Math.max(1, params.pageSize));
    const conditions = [isNull(userSubscriptions.deletedAt)];
    if (params.userId && params.userId > 0) {
      conditions.push(eq(userSubscriptions.userId, params.userId));
    }
    if (params.planId && params.planId > 0) {
      conditions.push(eq(userSubscriptions.planId, params.planId));
    }
    if (params.status && params.status.trim() !== '') {
      conditions.push(eq(userSubscriptions.status, params.status.trim()));
    }
    const whereExpr = and(...conditions);

    const countRows = await this.deps.db
      .select({count: sql<number>`count(*)::int`})
      .from(userSubscriptions)
      .where(whereExpr);
    const total = Number(countRows[0]?.count ?? 0);

    const items = await this.deps.db
      .select()
      .from(userSubscriptions)
      .where(whereExpr)
      .orderBy(desc(userSubscriptions.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    const userIds = Array.from(new Set(items.map((i) => i.userId)));
    const usernameMap = new Map<number, string>();
    if (userIds.length > 0) {
      const uRows = await this.deps.db
        .select({id: users.id, username: users.username})
        .from(users)
        .where(inArray(users.id, userIds));
      for (const u of uRows) {
        usernameMap.set(u.id, u.username);
      }
    }

    return {
      items: items.map((item) => ({
        ...item,
        username: usernameMap.get(item.userId) ?? '',
      })),
      total,
      page,
      page_size: pageSize,
    };
  }

  // =========================================================================
  // `SubscriptionProviderHooks` implementation wired to `BillingSession`
  // =========================================================================

  async hasActiveUserSubscription(userId: number): Promise<boolean> {
    const nowSec = this.nowSeconds();
    const rows = await this.deps.db
      .select({id: userSubscriptions.id, endTime: userSubscriptions.endTime})
      .from(userSubscriptions)
      .where(
        and(
          eq(userSubscriptions.userId, userId),
          eq(userSubscriptions.status, USER_SUBSCRIPTION_STATUS.ACTIVE),
          isNull(userSubscriptions.deletedAt),
        ),
      )
      .limit(5);

    if (rows.some((r) => r.endTime > nowSec)) {
      return true;
    }
    if (rows.length > 0) {
      // Lazily expire overdue active rows so `downgrade_group` applies promptly.
      await this.runExpiryAndResetSweep(50);
    }
    return false;
  }

  async userActiveSubscriptionsAllowWalletOverflow(
    userId: number,
  ): Promise<boolean> {
    const nowSec = this.nowSeconds();
    const rows = await this.deps.db
      .select({
        allowWalletOverflow: userSubscriptions.allowWalletOverflow,
      })
      .from(userSubscriptions)
      .where(
        and(
          eq(userSubscriptions.userId, userId),
          eq(userSubscriptions.status, USER_SUBSCRIPTION_STATUS.ACTIVE),
          isNull(userSubscriptions.deletedAt),
          sql`${userSubscriptions.endTime} > ${nowSec}`,
        ),
      );
    // Any active subscription with `allow_wallet_overflow = false` blocks the wallet fallback (`ROADMAP.md:312`).
    return rows.every((r) => r.allowWalletOverflow);
  }

  /**
   * Atomically pre-consumes subscription quota (`ROADMAP.md:312`):
   * - Idempotent per `request_id` via `unique_sub_pre_consume_request_id`.
   * - Floor of `subConsume = 1`.
   * - Locks user subscriptions with `FOR UPDATE` ordered by `end_time ASC, id ASC` (earliest-expiring first).
   * - Runs lazy expiry (`downgrade_group`) and lazy periodic reset before evaluating balance.
   */
  async preConsumeUserSubscription(params: {
    requestId: string;
    userId: number;
    modelName: string;
    amount: number;
  }): Promise<SubscriptionPreConsumeResult> {
    const subConsume = Math.max(1, Math.trunc(params.amount));
    const reqId =
      params.requestId.trim() || crypto.randomUUID().replaceAll('-', '');
    const nowSec = this.nowSeconds();
    let groupChanged = false;

    try {
      const result = await this.deps.db.transaction(
        async (tx): Promise<SubscriptionPreConsumeResult> => {
          // 1. Idempotency check on `request_id`
          const existingRaw = await tx.execute(
            sql`SELECT user_subscription_id, plan_id, amount
                FROM subscription_pre_consume_records
                WHERE request_id = ${reqId}
                FOR UPDATE`,
          );
          const existingRows = (
            Array.isArray(existingRaw)
              ? existingRaw
              : ((existingRaw as {rows?: unknown[]}).rows ?? [])
          ) as Array<{
            user_subscription_id: number;
            plan_id: number;
            amount: number;
          }>;
          if (existingRows.length > 0) {
            const ex = existingRows[0]!;
            const [subSnap] = await tx
              .select()
              .from(userSubscriptions)
              .where(eq(userSubscriptions.id, Number(ex.user_subscription_id)));
            return {
              userSubscriptionId: Number(ex.user_subscription_id),
              preConsumed: Number(ex.amount),
              amountTotal: subSnap?.amountTotal ?? 0,
              amountUsedAfter: subSnap?.amountUsed ?? Number(ex.amount),
              planId: Number(ex.plan_id),
              planTitle: subSnap?.planTitleSnapshot ?? '',
            };
          }

          // 2. Lock all active subscriptions for `userId` ordered by `end_time ASC, id ASC` (`ROADMAP.md:312`)
          const lockedRaw = await tx.execute(
            sql`SELECT id FROM user_subscriptions
                WHERE user_id = ${params.userId}
                  AND status = ${USER_SUBSCRIPTION_STATUS.ACTIVE}
                  AND deleted_at IS NULL
                ORDER BY end_time ASC, id ASC
                FOR UPDATE`,
          );
          const lockedIds = (
            (Array.isArray(lockedRaw)
              ? lockedRaw
              : ((lockedRaw as {rows?: unknown[]}).rows ?? [])) as Array<{
              id: number;
            }>
          ).map((r) => Number(r.id));

          if (lockedIds.length === 0) {
            throw new InsufficientSubscriptionQuotaError(
              'No active subscription available',
            );
          }

          const subRows = await tx
            .select()
            .from(userSubscriptions)
            .where(inArray(userSubscriptions.id, lockedIds))
            .orderBy(asc(userSubscriptions.endTime), asc(userSubscriptions.id));

          for (const sub of subRows) {
            // Lazy expiry check
            if (sub.endTime <= nowSec) {
              await tx
                .update(userSubscriptions)
                .set({
                  status: USER_SUBSCRIPTION_STATUS.EXPIRED,
                  updatedAt: nowSec,
                })
                .where(eq(userSubscriptions.id, sub.id));
              const downgraded = await this.applyGroupDowngradeIfEligibleInTx(
                tx,
                sub,
                nowSec,
              );
              if (downgraded) {
                groupChanged = true;
              }
              continue;
            }

            // Lazy periodic reset before evaluating request (`ROADMAP.md:312`)
            let currentUsed = sub.amountUsed;
            let currentNextReset = sub.nextResetTime;
            let currentResetCount = sub.resetCount;

            if (
              sub.resetPeriod !== 'never' &&
              currentNextReset > 0 &&
              currentNextReset <= nowSec
            ) {
              currentUsed = 0;
              currentResetCount += 1;
              currentNextReset = advanceResetTimePastNow(
                sub.resetPeriod as SubscriptionResetPeriod,
                sub.customResetSeconds,
                currentNextReset,
                nowSec,
              );
              await tx
                .update(userSubscriptions)
                .set({
                  amountUsed: 0,
                  lastResetTime: nowSec,
                  resetCount: currentResetCount,
                  nextResetTime: currentNextReset,
                  updatedAt: nowSec,
                })
                .where(eq(userSubscriptions.id, sub.id));
            }

            if (
              !subscriptionAllowsModel(sub.modelsSnapshot, params.modelName)
            ) {
              continue;
            }

            // `amountTotal === 0` means unlimited quota!
            const canCover =
              sub.amountTotal === 0 ||
              sub.amountTotal - currentUsed >= subConsume;
            if (!canCover) {
              continue;
            }

            const usedAfter = currentUsed + subConsume;
            await tx
              .update(userSubscriptions)
              .set({
                amountUsed: usedAfter,
                updatedAt: nowSec,
              })
              .where(eq(userSubscriptions.id, sub.id));

            await tx.insert(subscriptionPreConsumeRecords).values({
              requestId: reqId,
              userId: params.userId,
              userSubscriptionId: sub.id,
              planId: sub.planId,
              modelName: params.modelName,
              amount: subConsume,
              status: SUBSCRIPTION_PRE_CONSUME_STATUS.PRE_CONSUMED,
              createdAt: nowSec,
              updatedAt: nowSec,
            });

            return {
              userSubscriptionId: sub.id,
              preConsumed: subConsume,
              amountTotal: sub.amountTotal,
              amountUsedAfter: usedAfter,
              planId: sub.planId,
              planTitle: sub.planTitleSnapshot,
            };
          }

          throw new InsufficientSubscriptionQuotaError(
            'Subscription quota insufficient',
          );
        },
      );

      if (groupChanged) {
        await this.deps.authCache.publishUserAuthCache(params.userId, false);
      }
      return result;
    } catch (err) {
      if (groupChanged) {
        await this.deps.authCache
          .publishUserAuthCache(params.userId, false)
          .catch(() => undefined);
      }
      throw err;
    }
  }

  /** Pre-submission extra reservation on an active subscription (`BillingSession.reserve`). */
  async reserveUserSubscriptionDelta(
    subscriptionId: number,
    delta: number,
  ): Promise<void> {
    if (delta <= 0 || subscriptionId <= 0) {
      return;
    }
    const nowSec = this.nowSeconds();
    await this.deps.db.transaction(async (tx) => {
      const raw = await tx.execute(
        sql`SELECT amount_total, amount_used FROM user_subscriptions WHERE id = ${subscriptionId} FOR UPDATE`,
      );
      const rows = (
        Array.isArray(raw) ? raw : ((raw as {rows?: unknown[]}).rows ?? [])
      ) as Array<{amount_total: number; amount_used: number}>;
      const row = rows[0];
      if (!row) {
        throw new InsufficientSubscriptionQuotaError(
          'Subscription no longer exists',
        );
      }
      const total = Number(row.amount_total);
      const used = Number(row.amount_used);
      if (total > 0 && used + delta > total) {
        throw new InsufficientSubscriptionQuotaError(
          'Subscription quota insufficient for outbound reservation',
        );
      }
      await tx
        .update(userSubscriptions)
        .set({
          amountUsed: used + delta,
          updatedAt: nowSec,
        })
        .where(eq(userSubscriptions.id, subscriptionId));
    });
  }

  /**
   * Post-consumption settlement delta (`ROADMAP.md:312`):
   * NEVER overdraws `AmountTotal` (`Math.min(amountTotal, Math.max(0, amountUsed + delta))`).
   */
  async postConsumeUserSubscriptionDelta(
    subscriptionId: number,
    delta: number,
  ): Promise<void> {
    if (delta === 0 || subscriptionId <= 0) {
      return;
    }
    const nowSec = this.nowSeconds();
    await this.deps.db.transaction(async (tx) => {
      const raw = await tx.execute(
        sql`SELECT amount_total, amount_used FROM user_subscriptions WHERE id = ${subscriptionId} FOR UPDATE`,
      );
      const rows = (
        Array.isArray(raw) ? raw : ((raw as {rows?: unknown[]}).rows ?? [])
      ) as Array<{amount_total: number; amount_used: number}>;
      const row = rows[0];
      if (!row) {
        return;
      }
      const total = Number(row.amount_total);
      const used = Number(row.amount_used);
      let nextUsed = Math.max(0, used + Math.trunc(delta));
      if (total > 0 && nextUsed > total) {
        nextUsed = total;
      }
      await tx
        .update(userSubscriptions)
        .set({
          amountUsed: nextUsed,
          updatedAt: nowSec,
        })
        .where(eq(userSubscriptions.id, subscriptionId));
    });
  }

  /**
   * Idempotent pre-consumption refund (`ROADMAP.md:312`):
   * Locks `subscription_pre_consume_records` by `request_id` and checks `status !== 'refunded'`
   * so retries never refund twice.
   */
  async refundSubscriptionPreConsume(requestId: string): Promise<void> {
    const reqId = requestId.trim();
    if (!reqId) {
      return;
    }
    const nowSec = this.nowSeconds();
    await this.deps.db.transaction(async (tx) => {
      const raw = await tx.execute(
        sql`SELECT id, user_subscription_id, amount, status, created_at
            FROM subscription_pre_consume_records
            WHERE request_id = ${reqId}
            FOR UPDATE`,
      );
      const rows = (
        Array.isArray(raw) ? raw : ((raw as {rows?: unknown[]}).rows ?? [])
      ) as Array<{
        id: number;
        user_subscription_id: number;
        amount: number;
        status: string;
        created_at: number;
      }>;
      const rec = rows[0];
      if (!rec || rec.status === SUBSCRIPTION_PRE_CONSUME_STATUS.REFUNDED) {
        return;
      }

      await tx
        .update(subscriptionPreConsumeRecords)
        .set({
          status: SUBSCRIPTION_PRE_CONSUME_STATUS.REFUNDED,
          updatedAt: nowSec,
        })
        .where(eq(subscriptionPreConsumeRecords.id, Number(rec.id)));

      const subId = Number(rec.user_subscription_id);
      const refundAmt = Number(rec.amount);
      if (subId > 0 && refundAmt > 0) {
        const subRaw = await tx.execute(
          sql`SELECT amount_used, last_reset_time FROM user_subscriptions WHERE id = ${subId} FOR UPDATE`,
        );
        const subRows = (
          Array.isArray(subRaw)
            ? subRaw
            : ((subRaw as {rows?: unknown[]}).rows ?? [])
        ) as Array<{amount_used: number; last_reset_time: number}>;
        const sub = subRows[0];
        // Only deduct from current cycle's `amount_used` if a reset did not happen after pre-consume.
        if (sub && Number(sub.last_reset_time) <= Number(rec.created_at)) {
          const nextUsed = Math.max(0, Number(sub.amount_used) - refundAmt);
          await tx
            .update(userSubscriptions)
            .set({
              amountUsed: nextUsed,
              updatedAt: nowSec,
            })
            .where(eq(userSubscriptions.id, subId));
        }
      }
    });
  }

  // =========================================================================
  // Master-only background workers (`ROADMAP.md:312`)
  // =========================================================================

  /**
   * Master-only 1-minute expiry & periodic reset worker in batches of `batchSize` (default `300`, `ROADMAP.md:312`).
   */
  async runExpiryAndResetSweep(
    batchSize = 300,
  ): Promise<{expiredCount: number; resetCount: number}> {
    const nowSec = this.nowSeconds();
    const safeBatch = Math.max(1, Math.min(1000, batchSize));
    const affectedUsers = new Set<number>();
    let expiredCount = 0;
    let resetCount = 0;

    // 1. Expire due active subscriptions in batch
    await this.deps.db.transaction(async (tx) => {
      const dueExpireRaw = await tx.execute(
        sql`SELECT id FROM user_subscriptions
            WHERE status = ${USER_SUBSCRIPTION_STATUS.ACTIVE}
              AND deleted_at IS NULL
              AND end_time <= ${nowSec}
            ORDER BY end_time ASC, id ASC
            LIMIT ${safeBatch}
            FOR UPDATE SKIP LOCKED`,
      );
      const dueIds = (
        (Array.isArray(dueExpireRaw)
          ? dueExpireRaw
          : ((dueExpireRaw as {rows?: unknown[]}).rows ?? [])) as Array<{
          id: number;
        }>
      ).map((r) => Number(r.id));

      if (dueIds.length > 0) {
        const subs = await tx
          .select()
          .from(userSubscriptions)
          .where(inArray(userSubscriptions.id, dueIds));
        for (const sub of subs) {
          await tx
            .update(userSubscriptions)
            .set({
              status: USER_SUBSCRIPTION_STATUS.EXPIRED,
              updatedAt: nowSec,
            })
            .where(eq(userSubscriptions.id, sub.id));
          expiredCount += 1;
          const downgraded = await this.applyGroupDowngradeIfEligibleInTx(
            tx,
            sub,
            nowSec,
          );
          if (downgraded) {
            affectedUsers.add(sub.userId);
          }
        }
      }

      // 2. Periodic quota resets on active subscriptions in batch
      const dueResetRaw = await tx.execute(
        sql`SELECT id FROM user_subscriptions
            WHERE status = ${USER_SUBSCRIPTION_STATUS.ACTIVE}
              AND deleted_at IS NULL
              AND end_time > ${nowSec}
              AND reset_period <> 'never'
              AND next_reset_time > 0
              AND next_reset_time <= ${nowSec}
            ORDER BY next_reset_time ASC, id ASC
            LIMIT ${safeBatch}
            FOR UPDATE SKIP LOCKED`,
      );
      const resetIds = (
        (Array.isArray(dueResetRaw)
          ? dueResetRaw
          : ((dueResetRaw as {rows?: unknown[]}).rows ?? [])) as Array<{
          id: number;
        }>
      ).map((r) => Number(r.id));

      if (resetIds.length > 0) {
        const subs = await tx
          .select()
          .from(userSubscriptions)
          .where(inArray(userSubscriptions.id, resetIds));
        for (const sub of subs) {
          const nextReset = advanceResetTimePastNow(
            sub.resetPeriod as SubscriptionResetPeriod,
            sub.customResetSeconds,
            sub.nextResetTime,
            nowSec,
          );
          await tx
            .update(userSubscriptions)
            .set({
              amountUsed: 0,
              lastResetTime: nowSec,
              resetCount: sub.resetCount + 1,
              nextResetTime: nextReset,
              updatedAt: nowSec,
            })
            .where(eq(userSubscriptions.id, sub.id));
          resetCount += 1;
        }
      }
    });

    for (const uid of affectedUsers) {
      await this.deps.authCache.publishUserAuthCache(uid, false);
    }

    return {expiredCount, resetCount};
  }

  /**
   * Master-only 30-minute cleanup deleting `subscription_pre_consume_records` not updated for 7 days (`ROADMAP.md:312`).
   */
  async cleanupStalePreConsumeRecords(): Promise<number> {
    const cutoff =
      this.nowSeconds() - SUBSCRIPTION_PRE_CONSUME_RETENTION_SECONDS;
    const deleted = await this.deps.db
      .delete(subscriptionPreConsumeRecords)
      .where(lte(subscriptionPreConsumeRecords.updatedAt, cutoff))
      .returning({id: subscriptionPreConsumeRecords.id});
    return deleted.length;
  }
}
