import * as crypto from 'node:crypto';
import {Decimal} from 'decimal.js';
import {
  and,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';

import type {
  DatabaseClient,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {LogOther, LogType} from '../../relay_service/domain/log.js';
import {insertLogRow} from '../../relay_service/repository/log_repository.js';
import {
  COMPLIANCE_REQUIRED_MESSAGE,
  WAFFO_PANCAKE_SUB_PREFIX,
  type SubscriptionCheckoutGatewayHook,
  type SubscriptionService,
} from '../../subscription_service/service/subscription_service.js';
import type {
  SubscriptionOrderRow,
  SubscriptionPlanRow,
} from '../../subscription_service/domain/subscription.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {users} from '../../user_service/domain/user.js';
import type {AuthCacheManager} from '../../user_service/service/auth_cache_service.js';
import {
  REDEMPTION_STATUS,
  TOP_UP_STATUS,
  checkins,
  redemptions,
  topUps,
  type CheckinRow,
  type RedemptionRow,
  type TopUpGateway,
  type TopUpRow,
} from '../domain/monetization.js';
import {
  MAX_WALLET_QUOTA,
  validateWalletQuota,
  walletQuotaFromDecimalStrict,
} from '../domain/quota_math.js';
import {WalletQuotaLimitExceededError} from '../repository/quota_reserve_repository.js';
import {getQuotaPerUnit} from './pricing_engine.js';

/** Maximum Stripe single top-up units (`ROADMAP.md:318`). */
export const MAX_STRIPE_TOP_UP_AMOUNT = 10_000;

/** User top-up history visibility window: 30 days (`ROADMAP.md:320`). */
export const USER_TOP_UP_HISTORY_WINDOW_SECONDS = 30 * 86_400;

/** Maximum match count returned on keyword searches of top-ups (`ROADMAP.md:320`). */
export const TOP_UP_SEARCH_MATCH_CAP = 10_000;

/** Maximum redemption codes created in a single batch (`ROADMAP.md:321`). */
export const MAX_REDEMPTION_BATCH_CREATE = 100;

/** Maximum redemption codes soft-deleted in a single batch (`ROADMAP.md:321`). */
export const MAX_REDEMPTION_BATCH_DELETE = 1_000;

/** Uniform failure message returned on any invalid/used/expired/disabled redemption attempt (`ROADMAP.md:321`). */
export const UNIFORM_REDEMPTION_FAILURE_MESSAGE =
  'Invalid or unavailable redemption code';

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD',
  'IQD',
  'JOD',
  'KWD',
  'OMR',
  'TND',
]);

/** Formats multi-currency amounts for Waffo, respecting zero-decimal & 3-decimal ISO 4217 currencies (`ROADMAP.md:318`). */
export function formatWaffoCurrencyAmount(
  amount: number | Decimal,
  currencyRaw: string,
): string {
  const currency = currencyRaw.trim().toUpperCase() || 'USD';
  const dec = amount instanceof Decimal ? amount : new Decimal(amount);
  if (ZERO_DECIMAL_CURRENCIES.has(currency)) {
    return dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  }
  if (THREE_DECIMAL_CURRENCIES.has(currency)) {
    return dec.toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toFixed(3);
  }
  return dec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

/**
 * Validates Stripe/gateway `success_url` and `cancel_url` against open redirects (`ValidateRedirectURL`, `ROADMAP.md:318`).
 */
export function validatePaymentRedirectUrl(
  rawUrl: string | undefined,
  serverAddress: string,
): string {
  const trimmed = (rawUrl ?? '').trim();
  const baseAddr = serverAddress.trim() || 'http://localhost:3000';
  let baseOrigin: string;
  try {
    baseOrigin = new URL(baseAddr).origin;
  } catch {
    baseOrigin = 'http://localhost:3000';
  }

  if (!trimmed) {
    return `${baseOrigin}/wallet`;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return `${baseOrigin}${trimmed}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ResponseError({
      statusCode: 400,
      message: 'Invalid redirect URL',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ResponseError({
      statusCode: 400,
      message: 'Redirect URL must use http or https',
    });
  }
  if (parsed.origin !== baseOrigin) {
    throw new ResponseError({
      statusCode: 400,
      message: 'Redirect URL origin must match ServerAddress',
    });
  }
  return parsed.toString();
}

/**
 * Resolves exact wallet quota to credit for a `top_ups` order (`ROADMAP.md:318`):
 * - `creem`: `topUp.amount` stores raw quota directly -> NEVER multiply by `QuotaPerUnit` (both webhook & `ManualCompleteTopUp`)!
 * - `stripe`: credits `topUp.money * QuotaPerUnit`.
 * - `epay`, `waffo`, `waffo_pancake`: credits `topUp.amount * QuotaPerUnit`.
 */
export function resolveTopUpCreditQuota(
  topUp: Pick<TopUpRow, 'paymentMethod' | 'amount' | 'money'>,
  quotaPerUnit: number,
): number {
  if (topUp.paymentMethod === 'creem') {
    const quota = walletQuotaFromDecimalStrict(new Decimal(topUp.amount));
    if (quota <= 0) {
      throw new Error('Creem top-up quota must be positive');
    }
    return quota;
  }
  if (topUp.paymentMethod === 'stripe') {
    const quota = walletQuotaFromDecimalStrict(
      new Decimal(topUp.money).mul(new Decimal(quotaPerUnit)),
    );
    if (quota <= 0) {
      throw new Error('Stripe top-up quota must be positive');
    }
    return quota;
  }
  const quota = walletQuotaFromDecimalStrict(
    new Decimal(topUp.amount).mul(new Decimal(quotaPerUnit)),
  );
  if (quota <= 0) {
    throw new Error('Top-up quota must be positive');
  }
  return quota;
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

export interface CreemProductConfig {
  readonly productId: string;
  readonly name: string;
  readonly price: number;
  readonly quota: number;
  readonly currency?: string;
}

export interface MonetizationServiceDeps {
  readonly db: DatabaseClient;
  readonly logDb?: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly authCache: AuthCacheManager;
  readonly subscriptionService: SubscriptionService;
  readonly fetchFn?: typeof fetch;
  readonly nowSeconds?: () => number;
  readonly randomIntFn?: (minInclusive: number, maxInclusive: number) => number;
  readonly jitterSleepFn?: (ms: number) => Promise<void>;
  readonly onLog?: (line: string) => void;
}

function buildCanonicalEpayQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function normalizePemKey(
  raw: string,
  kind: 'PRIVATE KEY' | 'PUBLIC KEY' | 'CERTIFICATE',
): string {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return trimmed;
  }
  return `-----BEGIN ${kind}-----\n${trimmed}\n-----END ${kind}-----`;
}

function safeTimingEqualHex(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA.length === 0 || normA.length !== normB.length) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(normA, 'utf8'),
    Buffer.from(normB, 'utf8'),
  );
}

/**
 * Phase 7 monetization engine:
 * - Compliance gate enforcement
 * - 5 wallet payment gateways (Epay, Stripe, Creem, Waffo, Waffo Pancake) + subscription checkout/webhooks
 * - Redemption codes with per-user `TryLock`, random jitter, uniform anti-enumeration error, and SQL CAS
 * - Referral reward transfers (`>= QuotaPerUnit`)
 * - Daily check-in (`checkins` unique `(user_id, checkin_date)`, independent of compliance gate)
 */
export class MonetizationService implements SubscriptionCheckoutGatewayHook {
  private readonly nowSeconds: () => number;
  private readonly logDb: DatabaseClient;
  private readonly fetchFn: typeof fetch;
  private readonly randomIntFn: (min: number, max: number) => number;
  private readonly jitterSleepFn: (ms: number) => Promise<void>;
  private readonly orderMutex = new KeyedAsyncMutex();
  private readonly activeRedeemUsers = new Set<number>();

  constructor(private readonly deps: MonetizationServiceDeps) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.logDb = deps.logDb ?? deps.db;
    this.fetchFn = deps.fetchFn ?? globalThis.fetch;
    this.randomIntFn =
      deps.randomIntFn ??
      ((min, max) => (max <= min ? min : crypto.randomInt(min, max + 1)));
    this.jitterSleepFn =
      deps.jitterSleepFn ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    deps.subscriptionService.setGatewayHook(this);
  }

  private assertComplianceConfirmed(): void {
    if (!this.deps.optionCenter.isPaymentComplianceConfirmed()) {
      throw new ResponseError({
        statusCode: 403,
        message: COMPLIANCE_REQUIRED_MESSAGE,
      });
    }
  }

  /**
   * Scales user-submitted top-up input units in `TOKENS` display mode (`ROADMAP.md:320`):
   * divides by `QuotaPerUnit` before storing so `amount * QuotaPerUnit` does not double-scale.
   */
  private normalizeSubmittedUnits(rawInputAmount: number): number {
    if (!Number.isFinite(rawInputAmount) || rawInputAmount <= 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Top-up amount must be greater than 0',
      });
    }
    const displayType = this.deps.optionCenter.get(
      'general_setting.quota_display_type',
    );
    if (displayType === 'TOKENS') {
      const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
      const scaled = new Decimal(rawInputAmount)
        .div(new Decimal(quotaPerUnit))
        .toDecimalPlaces(0, Decimal.ROUND_FLOOR)
        .toNumber();
      if (scaled <= 0) {
        throw new ResponseError({
          statusCode: 400,
          message: `Top-up token amount must be at least ${quotaPerUnit}`,
        });
      }
      return scaled;
    }
    const intUnits = Math.trunc(rawInputAmount);
    if (intUnits <= 0 || intUnits !== rawInputAmount) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Top-up amount must be a positive integer',
      });
    }
    return intUnits;
  }

  private resolveAmountDiscountFactor(units: number): number {
    const raw = this.deps.optionCenter.get('payment_setting.amount_discount');
    if (!raw.trim()) {
      return 1;
    }
    try {
      const map = JSON.parse(raw) as Record<string, unknown>;
      let bestThreshold = -1;
      let factor = 1;
      for (const [k, v] of Object.entries(map)) {
        const threshold = Number(k);
        const discount = Number(v);
        if (
          Number.isFinite(threshold) &&
          Number.isFinite(discount) &&
          discount > 0 &&
          units >= threshold &&
          threshold > bestThreshold
        ) {
          bestThreshold = threshold;
          factor = discount;
        }
      }
      return factor;
    } catch {
      return 1;
    }
  }

  private resolveTopupGroupRatio(userGroup: string): number {
    const raw = this.deps.optionCenter.get('TopupGroupRatio');
    if (!raw.trim()) {
      return 1;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const v = parsed[userGroup];
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 1;
    } catch {
      return 1;
    }
  }

  /** Returns public top-up methods, discount tiers, presets, and Creem products (`GET /api/user/topup/info`). */
  getTopUpInfo(): Record<string, unknown> {
    const oc = this.deps.optionCenter;
    let amountOptions: number[] = [10, 20, 50, 100, 200, 500];
    try {
      const parsed = JSON.parse(
        oc.get('payment_setting.amount_options'),
      ) as unknown;
      if (Array.isArray(parsed)) {
        amountOptions = parsed
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > 0);
      }
    } catch {
      // Keep defaults
    }

    let amountDiscount: Record<string, number> = {};
    try {
      const parsed = JSON.parse(
        oc.get('payment_setting.amount_discount'),
      ) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        amountDiscount = parsed as Record<string, number>;
      }
    } catch {
      // Ignore
    }

    let payMethods: unknown[] = [];
    try {
      const parsed = JSON.parse(oc.get('PayMethods')) as unknown;
      if (Array.isArray(parsed)) {
        payMethods = parsed;
      }
    } catch {
      // Ignore
    }

    return {
      compliance_confirmed: oc.isPaymentComplianceConfirmed(),
      enable_epay:
        oc.get('PayAddress').trim() !== '' && oc.get('EpayId').trim() !== '',
      enable_stripe: oc.get('StripeApiSecret').trim() !== '',
      enable_creem: oc.get('CreemApiKey').trim() !== '',
      enable_waffo: oc.getBool('WaffoEnabled', false),
      enable_waffo_pancake:
        oc.get('WaffoPancakeMerchantID').trim() !== '' &&
        oc.get('WaffoPancakeStoreID').trim() !== '',
      min_topup: oc.getInt('MinTopUp', 1),
      stripe_min_topup: oc.getInt('StripeMinTopUp', 1),
      waffo_min_topup: oc.getInt('WaffoMinTopUp', 1),
      waffo_pancake_min_topup: oc.getInt('WaffoPancakeMinTopUp', 1),
      price: oc.getFloat('Price', 7.3),
      stripe_unit_price: oc.getFloat('StripeUnitPrice', 8),
      waffo_unit_price: oc.getFloat('WaffoUnitPrice', 1),
      waffo_currency: oc.get('WaffoCurrency') || 'USD',
      waffo_pancake_unit_price: oc.getFloat('WaffoPancakeUnitPrice', 1),
      amount_options: amountOptions,
      amount_discount: amountDiscount,
      pay_methods: payMethods,
      creem_products: this.parseCreemProducts(),
    };
  }

  private parseCreemProducts(): CreemProductConfig[] {
    const raw = this.deps.optionCenter.get('CreemProducts');
    if (!raw.trim()) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === 'object' && !Array.isArray(item)),
        )
        .map((item) => ({
          productId: String(item.productId ?? item.product_id ?? '').trim(),
          name: String(item.name ?? '').trim(),
          price: Number(item.price ?? 0),
          quota: Math.trunc(Number(item.quota ?? 0)),
          currency:
            typeof item.currency === 'string' && item.currency.trim()
              ? item.currency.trim().toUpperCase()
              : 'USD',
        }))
        .filter((p) => p.productId !== '' && p.quota > 0 && p.price >= 0);
    } catch {
      return [];
    }
  }

  // =========================================================================
  // Epay Signature & Verification (`MD5` and `RSA` checking `pid`)
  // =========================================================================

  signEpayParams(params: Record<string, string>): {
    sign: string;
    sign_type: 'MD5' | 'RSA';
  } {
    const signType =
      this.deps.optionCenter.get('payment_setting.epay_sign_type') === 'RSA'
        ? 'RSA'
        : 'MD5';
    const canonical = buildCanonicalEpayQuery(params);

    if (signType === 'RSA') {
      const privRaw = this.deps.optionCenter.get(
        'payment_setting.epay_merchant_private_key',
      );
      if (!privRaw.trim()) {
        throw new ResponseError({
          statusCode: 500,
          message: 'Epay RSA merchant private key is not configured',
        });
      }
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(canonical, 'utf8');
      signer.end();
      const sign = signer.sign(
        normalizePemKey(privRaw, 'PRIVATE KEY'),
        'base64',
      );
      return {sign, sign_type: 'RSA'};
    }

    const epayKey = this.deps.optionCenter.get('EpayKey');
    const sign = crypto
      .createHash('md5')
      .update(`${canonical}${epayKey}`, 'utf8')
      .digest('hex');
    return {sign, sign_type: 'MD5'};
  }

  /**
   * Verifies Epay callback parameters (`MD5` or `RSA`), enforcing `pid === EpayId` on RSA (`ROADMAP.md:318`).
   */
  verifyEpayCallback(params: Record<string, string>): boolean {
    const expectedPid = this.deps.optionCenter.get('EpayId').trim();
    const receivedSign = (params.sign ?? '').trim();
    if (!expectedPid || !receivedSign) {
      return false;
    }

    const configuredSignType =
      this.deps.optionCenter.get('payment_setting.epay_sign_type') === 'RSA'
        ? 'RSA'
        : 'MD5';
    const canonical = buildCanonicalEpayQuery(params);

    if (configuredSignType === 'RSA') {
      // Explicit `pid` verification required on RSA (`ROADMAP.md:318`)!
      if ((params.pid ?? '').trim() !== expectedPid) {
        return false;
      }
      const pubRaw = this.deps.optionCenter.get(
        'payment_setting.epay_platform_public_key',
      );
      if (!pubRaw.trim()) {
        return false;
      }
      try {
        const verifier = crypto.createVerify('RSA-SHA256');
        verifier.update(canonical, 'utf8');
        verifier.end();
        const pem = pubRaw.includes('CERTIFICATE')
          ? normalizePemKey(pubRaw, 'CERTIFICATE')
          : normalizePemKey(pubRaw, 'PUBLIC KEY');
        return verifier.verify(pem, Buffer.from(receivedSign, 'base64'));
      } catch {
        return false;
      }
    }

    if (params.pid !== undefined && params.pid.trim() !== expectedPid) {
      return false;
    }
    const epayKey = this.deps.optionCenter.get('EpayKey');
    if (!epayKey) {
      return false;
    }
    const expectedMd5 = crypto
      .createHash('md5')
      .update(`${canonical}${epayKey}`, 'utf8')
      .digest('hex');
    return safeTimingEqualHex(receivedSign, expectedMd5);
  }

  // =========================================================================
  // Subscription External Checkout Bridge (`SubscriptionCheckoutGatewayHook`)
  // =========================================================================

  async createSubscriptionCheckout(params: {
    order: SubscriptionOrderRow;
    plan: SubscriptionPlanRow;
    paymentMethod: 'epay' | 'stripe' | 'creem' | 'waffo_pancake';
    subPaymentType?: string;
    successUrl?: string;
    cancelUrl?: string;
  }): Promise<Record<string, unknown>> {
    const oc = this.deps.optionCenter;
    const serverAddr = oc.get('ServerAddress') || 'http://localhost:3000';
    const callbackBase =
      oc.get('CustomCallbackAddress').trim() || serverAddr.trim();

    switch (params.paymentMethod) {
      case 'epay': {
        const epayId = oc.get('EpayId').trim();
        const payAddress = oc.get('PayAddress').trim();
        if (!epayId || !payAddress) {
          throw new ResponseError({
            statusCode: 400,
            message: 'Epay is not configured',
          });
        }
        const rate = oc.getFloat('Price', 7.3);
        const cnyMoney = new Decimal(params.plan.priceAmount)
          .mul(new Decimal(rate))
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toFixed(2);
        const epayParams: Record<string, string> = {
          pid: epayId,
          type: params.subPaymentType?.trim() || 'alipay',
          out_trade_no: params.order.tradeNo,
          notify_url: `${callbackBase.replace(/\/+$/, '')}/api/subscription/epay/notify`,
          return_url: `${serverAddr.replace(/\/+$/, '')}/api/subscription/epay/return`,
          name: params.plan.title,
          money: cnyMoney,
        };
        const signed = this.signEpayParams(epayParams);
        return {
          url: `${payAddress.replace(/\/+$/, '')}/submit.php`,
          params: {...epayParams, ...signed},
          trade_no: params.order.tradeNo,
        };
      }

      case 'stripe': {
        const successUrl = validatePaymentRedirectUrl(
          params.successUrl,
          serverAddr,
        );
        const cancelUrl = validatePaymentRedirectUrl(
          params.cancelUrl,
          serverAddr,
        );
        return {
          trade_no: params.order.tradeNo,
          checkout_url: `https://checkout.stripe.com/pay/${params.order.tradeNo}`,
          success_url: successUrl,
          cancel_url: cancelUrl,
        };
      }

      case 'creem': {
        return {
          trade_no: params.order.tradeNo,
          product_id: params.plan.creemProductId || `plan_${params.plan.id}`,
          checkout_url: `https://www.creem.io/payment/${params.order.tradeNo}`,
        };
      }

      case 'waffo_pancake': {
        const storeId = oc.get('WaffoPancakeStoreID').trim();
        if (!storeId) {
          throw new ResponseError({
            statusCode: 400,
            message: 'Waffo Pancake StoreID is not configured',
          });
        }
        return {
          trade_no: params.order.tradeNo,
          store_id: storeId,
          product_id:
            params.plan.waffoPancakeProductId ||
            oc.get('WaffoPancakeProductID').trim(),
          buyer_identity: String(params.order.userId),
          checkout_url: `https://checkout.waffo.com/pancake/${params.order.tradeNo}`,
        };
      }
    }
  }

  // =========================================================================
  // Wallet Top-Up Order Creation Across 5 Gateways (`ROADMAP.md:318`)
  // =========================================================================

  /** 1. Epay wallet top-up (`POST /api/user/pay`). */
  async createEpayTopUp(params: {
    userId: number;
    userGroup: string;
    rawAmount: number;
    paymentType: string;
  }): Promise<Record<string, unknown>> {
    this.assertComplianceConfirmed();
    const oc = this.deps.optionCenter;
    const epayId = oc.get('EpayId').trim();
    const payAddress = oc.get('PayAddress').trim();
    if (!epayId || !payAddress) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Epay is not configured',
      });
    }

    const units = this.normalizeSubmittedUnits(params.rawAmount);
    const minTopUp = oc.getInt('MinTopUp', 1);
    if (units < minTopUp) {
      throw new ResponseError({
        statusCode: 400,
        message: `Top-up amount must be at least ${minTopUp}`,
      });
    }

    const quotaPerUnit = getQuotaPerUnit(oc);
    // Pre-validate that crediting will fit inside `MAX_WALLET_QUOTA`
    walletQuotaFromDecimalStrict(
      new Decimal(units).mul(new Decimal(quotaPerUnit)),
    );

    const pricePerUnit = oc.getFloat('Price', 7.3);
    const discount = this.resolveAmountDiscountFactor(units);
    const groupRatio = this.resolveTopupGroupRatio(params.userGroup);
    const payMoneyDec = new Decimal(units)
      .mul(new Decimal(pricePerUnit))
      .mul(new Decimal(discount))
      .mul(new Decimal(groupRatio))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    const nowSec = this.nowSeconds();
    const tradeNo = `EPAY_${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

    const [created] = await this.deps.db
      .insert(topUps)
      .values({
        userId: params.userId,
        amount: units,
        money: payMoneyDec.toNumber(),
        currency: 'CNY',
        tradeNo,
        paymentMethod: 'epay',
        subPaymentType: params.paymentType.trim() || 'alipay',
        createTime: nowSec,
        status: TOP_UP_STATUS.PENDING,
      })
      .returning();

    const serverAddr = oc.get('ServerAddress') || 'http://localhost:3000';
    const callbackBase =
      oc.get('CustomCallbackAddress').trim() || serverAddr.trim();
    const epayParams: Record<string, string> = {
      pid: epayId,
      type: params.paymentType.trim() || 'alipay',
      out_trade_no: tradeNo,
      notify_url: `${callbackBase.replace(/\/+$/, '')}/api/user/epay/notify`,
      return_url: `${serverAddr.replace(/\/+$/, '')}/wallet`,
      name: `Top-up ${units} units`,
      money: payMoneyDec.toFixed(2),
    };
    const signed = this.signEpayParams(epayParams);

    return {
      order_id: created!.id,
      trade_no: tradeNo,
      amount: units,
      money: payMoneyDec.toNumber(),
      url: `${payAddress.replace(/\/+$/, '')}/submit.php`,
      params: {...epayParams, ...signed},
    };
  }

  /** 2. Stripe wallet top-up (`POST /api/user/stripe/pay`, maximum `10,000`, `ValidateRedirectURL`). */
  async createStripeTopUp(params: {
    userId: number;
    userGroup: string;
    rawAmount: number;
    successUrl?: string;
    cancelUrl?: string;
  }): Promise<Record<string, unknown>> {
    this.assertComplianceConfirmed();
    const oc = this.deps.optionCenter;
    if (!oc.get('StripeApiSecret').trim()) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Stripe is not configured',
      });
    }

    const units = this.normalizeSubmittedUnits(params.rawAmount);
    const minTopUp = oc.getInt('StripeMinTopUp', 1);
    if (units < minTopUp) {
      throw new ResponseError({
        statusCode: 400,
        message: `Stripe top-up amount must be at least ${minTopUp}`,
      });
    }
    if (units > MAX_STRIPE_TOP_UP_AMOUNT) {
      throw new ResponseError({
        statusCode: 400,
        message: `Stripe top-up amount cannot exceed ${MAX_STRIPE_TOP_UP_AMOUNT}`,
      });
    }

    const serverAddr = oc.get('ServerAddress') || 'http://localhost:3000';
    const validSuccessUrl = validatePaymentRedirectUrl(
      params.successUrl,
      serverAddr,
    );
    const validCancelUrl = validatePaymentRedirectUrl(
      params.cancelUrl,
      serverAddr,
    );

    const quotaPerUnit = getQuotaPerUnit(oc);
    // Stripe credits `Money * QuotaPerUnit` (`ROADMAP.md:318`), where `money` records purchased USD units!
    walletQuotaFromDecimalStrict(
      new Decimal(units).mul(new Decimal(quotaPerUnit)),
    );

    const unitCharge = oc.getFloat('StripeUnitPrice', 1);
    const discount = this.resolveAmountDiscountFactor(units);
    const groupRatio = this.resolveTopupGroupRatio(params.userGroup);
    const chargedTotal = new Decimal(units)
      .mul(new Decimal(unitCharge))
      .mul(new Decimal(discount))
      .mul(new Decimal(groupRatio))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      .toNumber();

    const nowSec = this.nowSeconds();
    const tradeNo = `STRIPE_${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

    const [created] = await this.deps.db
      .insert(topUps)
      .values({
        userId: params.userId,
        amount: units,
        money: units,
        currency: 'USD',
        tradeNo,
        paymentMethod: 'stripe',
        createTime: nowSec,
        status: TOP_UP_STATUS.PENDING,
        other: JSON.stringify({
          charged_amount: chargedTotal,
          success_url: validSuccessUrl,
          cancel_url: validCancelUrl,
        }),
      })
      .returning();

    return {
      order_id: created!.id,
      trade_no: tradeNo,
      amount: units,
      money: units,
      charged_amount: chargedTotal,
      pay_link: `https://checkout.stripe.com/pay/${tradeNo}`,
      success_url: validSuccessUrl,
      cancel_url: validCancelUrl,
    };
  }

  /**
   * 3. Creem wallet top-up (`POST /api/user/creem/pay`).
   * CRITICAL (`ROADMAP.md:318`): `topUp.amount` stores RAW QUOTA directly (`product.quota`)
   * and is NEVER multiplied by `QuotaPerUnit`!
   */
  async createCreemTopUp(params: {
    userId: number;
    productId: string;
  }): Promise<Record<string, unknown>> {
    this.assertComplianceConfirmed();
    const oc = this.deps.optionCenter;
    if (!oc.get('CreemApiKey').trim()) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Creem is not configured',
      });
    }
    const products = this.parseCreemProducts();
    const product = products.find(
      (p) => p.productId === params.productId.trim(),
    );
    if (!product) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Creem product not found',
      });
    }
    validateWalletQuota(product.quota);

    const nowSec = this.nowSeconds();
    const tradeNo = `CREEM_${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

    const [created] = await this.deps.db
      .insert(topUps)
      .values({
        userId: params.userId,
        amount: product.quota, // RAW QUOTA stored directly!
        money: product.price,
        currency: product.currency ?? 'USD',
        tradeNo,
        paymentMethod: 'creem',
        createTime: nowSec,
        status: TOP_UP_STATUS.PENDING,
        other: JSON.stringify({
          product_id: product.productId,
          product_name: product.name,
          test_mode: oc.getBool('CreemTestMode', false),
        }),
      })
      .returning();

    return {
      order_id: created!.id,
      trade_no: tradeNo,
      product_id: product.productId,
      raw_quota: product.quota,
      money: product.price,
      currency: product.currency ?? 'USD',
      checkout_url: `https://www.creem.io/payment/${tradeNo}`,
    };
  }

  /**
   * 4. Waffo wallet top-up (`POST /api/user/waffo/pay`).
   * Multi-currency, zero-decimal formatting, wallet top-ups ONLY (`ROADMAP.md:318`).
   */
  async createWaffoTopUp(params: {
    userId: number;
    userGroup: string;
    rawAmount: number;
    payMethodType?: string;
  }): Promise<Record<string, unknown>> {
    this.assertComplianceConfirmed();
    const oc = this.deps.optionCenter;
    if (!oc.getBool('WaffoEnabled', false)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo payment gateway is not enabled',
      });
    }

    const units = this.normalizeSubmittedUnits(params.rawAmount);
    const minTopUp = oc.getInt('WaffoMinTopUp', 1);
    if (units < minTopUp) {
      throw new ResponseError({
        statusCode: 400,
        message: `Waffo top-up amount must be at least ${minTopUp}`,
      });
    }

    const quotaPerUnit = getQuotaPerUnit(oc);
    walletQuotaFromDecimalStrict(
      new Decimal(units).mul(new Decimal(quotaPerUnit)),
    );

    const currency = (oc.get('WaffoCurrency') || 'USD').trim().toUpperCase();
    const unitPrice = oc.getFloat('WaffoUnitPrice', 1);
    const discount = this.resolveAmountDiscountFactor(units);
    const groupRatio = this.resolveTopupGroupRatio(params.userGroup);
    const rawMoneyDec = new Decimal(units)
      .mul(new Decimal(unitPrice))
      .mul(new Decimal(discount))
      .mul(new Decimal(groupRatio));
    const formattedMoney = formatWaffoCurrencyAmount(rawMoneyDec, currency);

    const nowSec = this.nowSeconds();
    const tradeNo = `WAFFO_${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

    const [created] = await this.deps.db
      .insert(topUps)
      .values({
        userId: params.userId,
        amount: units,
        money: Number(formattedMoney),
        currency,
        tradeNo,
        paymentMethod: 'waffo',
        subPaymentType: params.payMethodType?.trim() ?? 'CREDITCARD',
        createTime: nowSec,
        status: TOP_UP_STATUS.PENDING,
        other: JSON.stringify({formatted_amount: formattedMoney}),
      })
      .returning();

    return {
      order_id: created!.id,
      trade_no: tradeNo,
      amount: units,
      currency,
      formatted_amount: formattedMoney,
      checkout_url: `https://pay.waffo.com/checkout/${tradeNo}`,
    };
  }

  /** 5. Waffo Pancake wallet top-up (`POST /api/user/waffo-pancake/pay`). */
  async createWaffoPancakeTopUp(params: {
    userId: number;
    userGroup: string;
    rawAmount: number;
  }): Promise<Record<string, unknown>> {
    this.assertComplianceConfirmed();
    const oc = this.deps.optionCenter;
    const merchantId = oc.get('WaffoPancakeMerchantID').trim();
    const storeId = oc.get('WaffoPancakeStoreID').trim();
    if (!merchantId || !storeId) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo Pancake is not configured',
      });
    }

    const units = this.normalizeSubmittedUnits(params.rawAmount);
    const minTopUp = oc.getInt('WaffoPancakeMinTopUp', 1);
    if (units < minTopUp) {
      throw new ResponseError({
        statusCode: 400,
        message: `Waffo Pancake top-up amount must be at least ${minTopUp}`,
      });
    }

    const quotaPerUnit = getQuotaPerUnit(oc);
    walletQuotaFromDecimalStrict(
      new Decimal(units).mul(new Decimal(quotaPerUnit)),
    );

    const unitPrice = oc.getFloat('WaffoPancakeUnitPrice', 1);
    const discount = this.resolveAmountDiscountFactor(units);
    const groupRatio = this.resolveTopupGroupRatio(params.userGroup);
    const moneyDec = new Decimal(units)
      .mul(new Decimal(unitPrice))
      .mul(new Decimal(discount))
      .mul(new Decimal(groupRatio))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    const nowSec = this.nowSeconds();
    const tradeNo = `WAFFO_PANCAKE_TOP_${nowSec}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

    const [created] = await this.deps.db
      .insert(topUps)
      .values({
        userId: params.userId,
        amount: units,
        money: moneyDec.toNumber(),
        currency: 'USD',
        tradeNo,
        paymentMethod: 'waffo_pancake',
        createTime: nowSec,
        status: TOP_UP_STATUS.PENDING,
        other: JSON.stringify({
          store_id: storeId,
          buyer_identity: String(params.userId),
        }),
      })
      .returning();

    return {
      order_id: created!.id,
      trade_no: tradeNo,
      amount: units,
      money: moneyDec.toNumber(),
      store_id: storeId,
      buyer_identity: String(params.userId),
      checkout_url: `https://checkout.waffo.com/pancake/${tradeNo}`,
    };
  }

  // =========================================================================
  // Atomic Overflow-Safe Top-Up Crediting (`creditTopUpQuota`) & Manual Completion
  // =========================================================================

  private async creditTopUpOrderInTx(
    tx: QueryExecutor,
    order: TopUpRow,
    nowSec: number,
    _isManualAdmin: boolean,
  ): Promise<{creditedQuota: number; username: string}> {
    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const creditQuota = resolveTopUpCreditQuota(order, quotaPerUnit);
    validateWalletQuota(creditQuota);

    // Lock user row with `FOR UPDATE` and enforce `user.quota + creditQuota <= MAX_WALLET_QUOTA`
    const userRaw = await tx.execute(
      sql`SELECT id, username, quota FROM users WHERE id = ${order.userId} AND deleted_at IS NULL FOR UPDATE`,
    );
    const userRows = (
      Array.isArray(userRaw)
        ? userRaw
        : ((userRaw as {rows?: unknown[]}).rows ?? [])
    ) as Array<{id: number; username: string; quota: number}>;
    const lockedUser = userRows[0];
    if (!lockedUser) {
      throw new ResponseError({
        statusCode: 404,
        message: 'User does not exist',
      });
    }
    if (Number(lockedUser.quota) > MAX_WALLET_QUOTA - creditQuota) {
      throw new WalletQuotaLimitExceededError();
    }

    await tx
      .update(users)
      .set({
        quota: sql`${users.quota} + ${creditQuota}`,
      })
      .where(eq(users.id, order.userId));

    await tx
      .update(topUps)
      .set({
        status: TOP_UP_STATUS.SUCCESS,
        completeTime: nowSec,
      })
      .where(eq(topUps.id, order.id));

    return {
      creditedQuota: creditQuota,
      username: String(lockedUser.username),
    };
  }

  /**
   * Completes a pending wallet `top_ups` order via webhook callback:
   * enforces per-order mutex + `FOR UPDATE` + cross-gateway tamper check + overflow-safe `creditTopUpQuota`.
   */
  async completeTopUpFromGateway(params: {
    tradeNo: string;
    expectedGateway: TopUpGateway;
    expectedBuyerId?: number;
  }): Promise<{
    alreadyCompleted: boolean;
    creditedQuota: number;
    order: TopUpRow;
  }> {
    this.assertComplianceConfirmed();
    const tradeNo = params.tradeNo.trim();
    if (!tradeNo) {
      throw new ResponseError({statusCode: 400, message: 'Missing trade_no'});
    }

    return this.orderMutex.runExclusive(tradeNo, async () => {
      const nowSec = this.nowSeconds();
      let username = '';
      let creditedQuota = 0;

      const outcome = await this.deps.db.transaction(async (tx) => {
        const raw = await tx.execute(
          sql`SELECT id FROM top_ups WHERE trade_no = ${tradeNo} FOR UPDATE`,
        );
        const rows = Array.isArray(raw)
          ? raw
          : ((raw as {rows?: unknown[]}).rows ?? []);
        if (rows.length === 0) {
          throw new ResponseError({
            statusCode: 404,
            message: 'Top-up order not found',
          });
        }

        const [order] = await tx
          .select()
          .from(topUps)
          .where(eq(topUps.tradeNo, tradeNo));
        if (!order) {
          throw new ResponseError({
            statusCode: 404,
            message: 'Top-up order not found',
          });
        }

        // Cross-gateway tamper check (`ROADMAP.md:317`)!
        if (order.paymentMethod !== params.expectedGateway) {
          throw new ResponseError({
            statusCode: 400,
            message: `Cross-gateway callback mismatch: order uses ${order.paymentMethod}, got ${params.expectedGateway}`,
          });
        }

        if (
          params.expectedBuyerId !== undefined &&
          order.userId !== params.expectedBuyerId
        ) {
          throw new ResponseError({
            statusCode: 400,
            message: 'BuyerIdentity does not match top-up order owner',
          });
        }

        if (order.status === TOP_UP_STATUS.SUCCESS) {
          return {alreadyCompleted: true, order};
        }
        if (order.status !== TOP_UP_STATUS.PENDING) {
          throw new ResponseError({
            statusCode: 400,
            message: `Top-up order cannot be completed from status "${order.status}"`,
          });
        }

        const res = await this.creditTopUpOrderInTx(tx, order, nowSec, false);
        creditedQuota = res.creditedQuota;
        username = res.username;

        const [updated] = await tx
          .select()
          .from(topUps)
          .where(eq(topUps.id, order.id));
        return {alreadyCompleted: false, order: updated!};
      });

      if (!outcome.alreadyCompleted && creditedQuota > 0) {
        await this.deps.authCache.applyUserQuotaDelta(
          outcome.order.userId,
          creditedQuota,
        );
        const other = new LogOther();
        other.setPublic('payment_method', outcome.order.paymentMethod);
        other.setPublic('trade_no', outcome.order.tradeNo);
        const content = other.setContent([
          {
            key: 'Online top-up via {{gateway}} ({{tradeNo}})',
            params: {
              gateway: outcome.order.paymentMethod,
              tradeNo: outcome.order.tradeNo,
            },
          },
        ]);
        await insertLogRow(this.logDb, {
          userId: outcome.order.userId,
          createdAt: nowSec,
          type: LogType.Topup,
          content,
          username,
          quota: creditedQuota,
          other: other.jsonString(),
        });
      }

      return {
        alreadyCompleted: outcome.alreadyCompleted,
        creditedQuota,
        order: outcome.order,
      };
    });
  }

  /** Marks a pending wallet top-up order as `'failed'` or `'closed'` (e.g. Stripe async failure/expiry). */
  async failOrCloseTopUpOrder(params: {
    tradeNo: string;
    expectedGateway: TopUpGateway;
    nextStatus: 'failed' | 'closed';
  }): Promise<void> {
    const tradeNo = params.tradeNo.trim();
    if (!tradeNo) {
      return;
    }
    await this.orderMutex.runExclusive(tradeNo, async () => {
      await this.deps.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM top_ups WHERE trade_no = ${tradeNo} FOR UPDATE`,
        );
        await tx
          .update(topUps)
          .set({
            status: params.nextStatus,
            completeTime: this.nowSeconds(),
          })
          .where(
            and(
              eq(topUps.tradeNo, tradeNo),
              eq(topUps.paymentMethod, params.expectedGateway),
              eq(topUps.status, TOP_UP_STATUS.PENDING),
            ),
          );
      });
    });
  }

  /**
   * Admin manual completion of a pending top-up order (`ManualCompleteTopUp`, `POST /api/topup/:id/complete`).
   * Uses `resolveTopUpCreditQuota` so **Creem** credits raw `topUp.amount` directly (fixing `new-api`'s 500,000× over-credit bug, `ROADMAP.md:318`)!
   */
  async manualCompleteTopUp(params: {
    topUpId: number;
    adminUserId: number;
    adminUsername: string;
  }): Promise<{
    alreadyCompleted: boolean;
    creditedQuota: number;
    order: TopUpRow;
  }> {
    this.assertComplianceConfirmed();

    const [initial] = await this.deps.db
      .select({tradeNo: topUps.tradeNo})
      .from(topUps)
      .where(eq(topUps.id, params.topUpId));
    if (!initial) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Top-up order not found',
      });
    }

    return this.orderMutex.runExclusive(initial.tradeNo, async () => {
      const nowSec = this.nowSeconds();
      let username = '';
      let creditedQuota = 0;

      const outcome = await this.deps.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM top_ups WHERE id = ${params.topUpId} FOR UPDATE`,
        );
        const [order] = await tx
          .select()
          .from(topUps)
          .where(eq(topUps.id, params.topUpId));
        if (!order) {
          throw new ResponseError({
            statusCode: 404,
            message: 'Top-up order not found',
          });
        }
        if (order.status === TOP_UP_STATUS.SUCCESS) {
          return {alreadyCompleted: true, order};
        }
        if (order.status !== TOP_UP_STATUS.PENDING) {
          throw new ResponseError({
            statusCode: 400,
            message: `Top-up order cannot be manually completed from status "${order.status}"`,
          });
        }

        const res = await this.creditTopUpOrderInTx(tx, order, nowSec, true);
        creditedQuota = res.creditedQuota;
        username = res.username;

        const [updated] = await tx
          .select()
          .from(topUps)
          .where(eq(topUps.id, order.id));
        return {alreadyCompleted: false, order: updated!};
      });

      if (!outcome.alreadyCompleted && creditedQuota > 0) {
        await this.deps.authCache.applyUserQuotaDelta(
          outcome.order.userId,
          creditedQuota,
        );
        const other = new LogOther();
        other.setPublic('payment_method', outcome.order.paymentMethod);
        other.setPublic('trade_no', outcome.order.tradeNo);
        other.setAudit('manual_completed_by_id', params.adminUserId);
        other.setAudit('manual_completed_by', params.adminUsername);
        const content = other.setContent([
          {
            key: 'Admin {{admin}} manually completed {{gateway}} top-up {{tradeNo}}',
            params: {
              admin: params.adminUsername,
              gateway: outcome.order.paymentMethod,
              tradeNo: outcome.order.tradeNo,
            },
          },
        ]);
        await insertLogRow(this.logDb, {
          userId: outcome.order.userId,
          createdAt: nowSec,
          type: LogType.Topup,
          content,
          username,
          quota: creditedQuota,
          other: other.jsonString(),
        });
      }

      return {
        alreadyCompleted: outcome.alreadyCompleted,
        creditedQuota,
        order: outcome.order,
      };
    });
  }

  // =========================================================================
  // Webhook Signature Verification & Dispatchers (Stripe, Creem, Waffo, Waffo Pancake)
  // =========================================================================

  /** Verifies Stripe `Stripe-Signature` (`t=...,v1=...`) and handles all 4 checkout session event types (`ROADMAP.md:318`). */
  async handleStripeWebhook(params: {
    rawBody: string;
    signatureHeader: string;
  }): Promise<{handled: boolean; eventType: string}> {
    this.assertComplianceConfirmed();
    const secret = this.deps.optionCenter.get('StripeWebhookSecret').trim();
    if (!secret) {
      throw new ResponseError({
        statusCode: 400,
        message: 'StripeWebhookSecret is not configured',
      });
    }

    const parts = params.signatureHeader.split(',').map((s) => s.trim());
    const tPart = parts.find((p) => p.startsWith('t='))?.slice(2) ?? '';
    const v1Sigs = parts
      .filter((p) => p.startsWith('v1='))
      .map((p) => p.slice(3));
    const ts = Number(tPart);
    if (!tPart || !Number.isFinite(ts) || v1Sigs.length === 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Malformed Stripe-Signature header',
      });
    }
    const nowSec = this.nowSeconds();
    if (Math.abs(nowSec - ts) > 300) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Stripe-Signature timestamp outside tolerance window',
      });
    }

    const expectedHmac = crypto
      .createHmac('sha256', secret)
      .update(`${tPart}.${params.rawBody}`, 'utf8')
      .digest('hex');
    if (!v1Sigs.some((sig) => safeTimingEqualHex(sig, expectedHmac))) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid Stripe-Signature',
      });
    }

    const event = JSON.parse(params.rawBody) as {
      type?: string;
      data?: {
        object?: {
          client_reference_id?: string;
          payment_status?: string;
          metadata?: Record<string, string>;
        };
      };
    };

    const eventType = event.type ?? '';
    const sessionObj = event.data?.object ?? {};
    const tradeNo = (
      sessionObj.metadata?.trade_no ??
      sessionObj.client_reference_id ??
      ''
    ).trim();
    const isSub =
      sessionObj.metadata?.order_kind === 'subscription' ||
      tradeNo.startsWith('SUB_');

    if (!tradeNo) {
      return {handled: false, eventType};
    }

    switch (eventType) {
      case 'checkout.session.completed': {
        // Only credit immediately if `payment_status === 'paid'`; deferred async methods wait for `async_payment_succeeded`.
        if (sessionObj.payment_status && sessionObj.payment_status !== 'paid') {
          return {handled: true, eventType};
        }
        if (isSub) {
          await this.deps.subscriptionService.completeSubscriptionOrderByTradeNo(
            {
              tradeNo,
              expectedGateway: 'stripe',
            },
          );
        } else {
          await this.completeTopUpFromGateway({
            tradeNo,
            expectedGateway: 'stripe',
          });
        }
        return {handled: true, eventType};
      }

      case 'checkout.session.async_payment_succeeded': {
        if (isSub) {
          await this.deps.subscriptionService.completeSubscriptionOrderByTradeNo(
            {
              tradeNo,
              expectedGateway: 'stripe',
            },
          );
        } else {
          await this.completeTopUpFromGateway({
            tradeNo,
            expectedGateway: 'stripe',
          });
        }
        return {handled: true, eventType};
      }

      case 'checkout.session.async_payment_failed': {
        if (isSub) {
          await this.deps.subscriptionService.failOrCloseSubscriptionOrderByTradeNo(
            {
              tradeNo,
              expectedGateway: 'stripe',
              nextStatus: 'failed',
            },
          );
        } else {
          await this.failOrCloseTopUpOrder({
            tradeNo,
            expectedGateway: 'stripe',
            nextStatus: 'failed',
          });
        }
        return {handled: true, eventType};
      }

      case 'checkout.session.expired': {
        if (isSub) {
          await this.deps.subscriptionService.failOrCloseSubscriptionOrderByTradeNo(
            {
              tradeNo,
              expectedGateway: 'stripe',
              nextStatus: 'closed',
            },
          );
        } else {
          await this.failOrCloseTopUpOrder({
            tradeNo,
            expectedGateway: 'stripe',
            nextStatus: 'closed',
          });
        }
        return {handled: true, eventType};
      }

      default:
        return {handled: false, eventType};
    }
  }

  /** Verifies Creem HMAC-SHA256 `creem-signature` and completes raw-quota top-up or subscription (`ROADMAP.md:318`). */
  async handleCreemWebhook(params: {
    rawBody: string;
    signatureHeader: string;
  }): Promise<{handled: boolean}> {
    this.assertComplianceConfirmed();
    const secret = this.deps.optionCenter.get('CreemWebhookSecret').trim();
    if (!secret) {
      throw new ResponseError({
        statusCode: 400,
        message: 'CreemWebhookSecret is not configured',
      });
    }
    const expected = crypto
      .createHmac('sha256', secret)
      .update(params.rawBody, 'utf8')
      .digest('hex');
    if (!safeTimingEqualHex(params.signatureHeader, expected)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid Creem webhook signature',
      });
    }

    const payload = JSON.parse(params.rawBody) as {
      eventType?: string;
      type?: string;
      object?: {
        request_id?: string;
        metadata?: Record<string, string>;
      };
    };
    const eventType = payload.eventType ?? payload.type ?? '';
    if (eventType !== 'checkout.completed') {
      return {handled: false};
    }
    const tradeNo = (
      payload.object?.metadata?.trade_no ??
      payload.object?.request_id ??
      ''
    ).trim();
    if (!tradeNo) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing trade_no in Creem webhook',
      });
    }

    if (tradeNo.startsWith('SUB_')) {
      await this.deps.subscriptionService.completeSubscriptionOrderByTradeNo({
        tradeNo,
        expectedGateway: 'creem',
      });
    } else {
      await this.completeTopUpFromGateway({
        tradeNo,
        expectedGateway: 'creem',
      });
    }
    return {handled: true};
  }

  /** Verifies Waffo RSA-SHA256 signature and completes wallet top-up (`ROADMAP.md:318` — no subscriptions on Waffo!). */
  async handleWaffoWebhook(params: {
    rawBody: string;
    signatureHeader: string;
  }): Promise<{handled: boolean}> {
    this.assertComplianceConfirmed();
    const oc = this.deps.optionCenter;
    const isSandbox = oc.getBool('WaffoSandbox', false);
    const pubCertRaw = isSandbox
      ? oc.get('WaffoSandboxPublicCert')
      : oc.get('WaffoPublicCert');
    if (!pubCertRaw.trim() || !params.signatureHeader.trim()) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo public certificate or signature missing',
      });
    }

    let verified: boolean;
    try {
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(params.rawBody, 'utf8');
      verifier.end();
      const pem = pubCertRaw.includes('CERTIFICATE')
        ? normalizePemKey(pubCertRaw, 'CERTIFICATE')
        : normalizePemKey(pubCertRaw, 'PUBLIC KEY');
      verified = verifier.verify(
        pem,
        Buffer.from(params.signatureHeader.trim(), 'base64'),
      );
    } catch {
      verified = false;
    }
    if (!verified) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid Waffo webhook signature',
      });
    }

    const body = JSON.parse(params.rawBody) as {
      orderStatus?: string;
      status?: string;
      merchantOrderId?: string;
      trade_no?: string;
    };
    const tradeNo = (body.merchantOrderId ?? body.trade_no ?? '').trim();
    if (!tradeNo) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing merchantOrderId in Waffo webhook',
      });
    }
    if (
      tradeNo.startsWith('SUB_') ||
      tradeNo.startsWith(WAFFO_PANCAKE_SUB_PREFIX)
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo supports wallet top-ups only',
      });
    }

    const st = (body.orderStatus ?? body.status ?? '').toUpperCase();
    if (st === 'SUCCESS' || st === 'PAID' || st === 'COMPLETED') {
      await this.completeTopUpFromGateway({
        tradeNo,
        expectedGateway: 'waffo',
      });
      return {handled: true};
    }
    return {handled: false};
  }

  /**
   * Handles `POST /api/waffo-pancake/webhook/:env` (`ROADMAP.md:318`):
   * - Validates `:env` is `'test'` or `'prod'` and matches current sandbox/prod configuration.
   * - Verifies HMAC-SHA256 signature with `WaffoPancakePrivateKey`.
   * - Checks `StoreID === WaffoPancakeStoreID` and `BuyerIdentity` against the order's `userId`.
   * - Dispatches subscriptions by the `WAFFO_PANCAKE_SUB-` prefix, and wallet top-ups otherwise!
   */
  async handleWaffoPancakeWebhook(params: {
    env: string;
    rawBody: string;
    signatureHeader: string;
  }): Promise<{handled: boolean; target: 'subscription' | 'wallet'}> {
    this.assertComplianceConfirmed();
    const env = params.env.trim().toLowerCase();
    if (env !== 'test' && env !== 'prod') {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Invalid Waffo Pancake webhook environment (expected test or prod)',
      });
    }

    const oc = this.deps.optionCenter;
    const expectedEnv = oc.getBool('WaffoSandbox', false) ? 'test' : 'prod';
    if (env !== expectedEnv) {
      throw new ResponseError({
        statusCode: 400,
        message: `Waffo Pancake environment mismatch: webhook is "${env}", server is in "${expectedEnv}" mode`,
      });
    }

    const secretKey = oc.get('WaffoPancakePrivateKey').trim();
    const configuredStoreId = oc.get('WaffoPancakeStoreID').trim();
    if (!secretKey || !configuredStoreId) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo Pancake credentials or StoreID not configured',
      });
    }

    const expectedHmac = crypto
      .createHmac('sha256', secretKey)
      .update(params.rawBody, 'utf8')
      .digest('hex');
    if (!safeTimingEqualHex(params.signatureHeader, expectedHmac)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid Waffo Pancake webhook signature',
      });
    }

    const payload = JSON.parse(params.rawBody) as {
      store_id?: string;
      storeId?: string;
      buyer_identity?: string;
      buyerIdentity?: string;
      merchant_order_id?: string;
      trade_no?: string;
      status?: string;
    };

    const incomingStoreId = (payload.store_id ?? payload.storeId ?? '').trim();
    if (incomingStoreId !== configuredStoreId) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo Pancake StoreID mismatch',
      });
    }

    const buyerRaw = (
      payload.buyer_identity ??
      payload.buyerIdentity ??
      ''
    ).trim();
    const buyerId = Number(buyerRaw);
    if (!buyerRaw || !Number.isSafeInteger(buyerId) || buyerId <= 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid Waffo Pancake BuyerIdentity',
      });
    }

    const tradeNo = (
      payload.merchant_order_id ??
      payload.trade_no ??
      ''
    ).trim();
    if (!tradeNo) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing trade_no in Waffo Pancake webhook',
      });
    }

    const statusUpper = (payload.status ?? 'PAID').toUpperCase();
    if (
      statusUpper !== 'PAID' &&
      statusUpper !== 'SUCCESS' &&
      statusUpper !== 'COMPLETED'
    ) {
      return {
        handled: false,
        target: tradeNo.startsWith(WAFFO_PANCAKE_SUB_PREFIX)
          ? 'subscription'
          : 'wallet',
      };
    }

    if (tradeNo.startsWith(WAFFO_PANCAKE_SUB_PREFIX)) {
      await this.deps.subscriptionService.completeSubscriptionOrderByTradeNo({
        tradeNo,
        expectedGateway: 'waffo_pancake',
        expectedBuyerId: buyerId,
      });
      return {handled: true, target: 'subscription'};
    }

    await this.completeTopUpFromGateway({
      tradeNo,
      expectedGateway: 'waffo_pancake',
      expectedBuyerId: buyerId,
    });
    return {handled: true, target: 'wallet'};
  }

  /** Proxies the 5 Waffo Pancake admin catalog endpoints (`ROADMAP.md:318`). */
  async callWaffoPancakeAdminCatalog(params: {
    method: 'GET' | 'POST' | 'DELETE';
    path: string;
    body?: unknown;
  }): Promise<unknown> {
    const oc = this.deps.optionCenter;
    const merchantId = oc.get('WaffoPancakeMerchantID').trim();
    const privateKey = oc.get('WaffoPancakePrivateKey').trim();
    if (!merchantId || !privateKey) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Waffo Pancake merchant credentials are not configured',
      });
    }
    const isSandbox = oc.getBool('WaffoSandbox', false);
    const apiBase = isSandbox
      ? 'https://api-sandbox.waffo.com/pancake/v1'
      : 'https://api.waffo.com/pancake/v1';
    const url = `${apiBase}${params.path}`;
    const bodyText =
      params.body !== undefined ? JSON.stringify(params.body) : undefined;
    const sig = crypto
      .createHmac('sha256', privateKey)
      .update(`${params.method}:${params.path}:${bodyText ?? ''}`, 'utf8')
      .digest('hex');

    const resp = await this.fetchFn(url, {
      method: params.method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Merchant-Id': merchantId,
        'X-Signature': sig,
      },
      ...(bodyText !== undefined ? {body: bodyText} : {}),
    });

    const text = await resp.text();
    if (!resp.ok) {
      throw new ResponseError({
        statusCode: resp.status,
        message:
          text || `Waffo Pancake catalog request failed (${resp.status})`,
      });
    }
    try {
      return text ? (JSON.parse(text) as unknown) : {};
    } catch {
      return {raw: text};
    }
  }

  // =========================================================================
  // Top-Up History & Keyword Search (`30-day` user limit + `10,000` match cap)
  // =========================================================================

  async listUserTopUps(params: {
    userId: number;
    page: number;
    pageSize: number;
    keyword?: string;
  }): Promise<{
    items: TopUpRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(100, Math.max(1, params.pageSize));
    // Users may view ONLY the last 30 days of their own top-up history (`ROADMAP.md:320`)!
    const minCreateTime =
      this.nowSeconds() - USER_TOP_UP_HISTORY_WINDOW_SECONDS;

    const conditions: SQL[] = [
      eq(topUps.userId, params.userId),
      gte(topUps.createTime, minCreateTime),
    ];
    const kw = (params.keyword ?? '').trim();
    if (kw !== '') {
      conditions.push(
        or(
          ilike(topUps.tradeNo, `%${kw}%`),
          ilike(topUps.paymentMethod, `%${kw}%`),
          ilike(topUps.status, `%${kw}%`),
        )!,
      );
    }
    const whereExpr = and(...conditions)!;

    let total: number;
    if (kw !== '') {
      // Cap keyword search match count at `10,000` (`ROADMAP.md:320`)
      const cappedIds = await this.deps.db
        .select({id: topUps.id})
        .from(topUps)
        .where(whereExpr)
        .limit(TOP_UP_SEARCH_MATCH_CAP);
      total = cappedIds.length;
    } else {
      const countRes = await this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(topUps)
        .where(whereExpr);
      total = Number(countRes[0]?.count ?? 0);
    }

    const items = await this.deps.db
      .select()
      .from(topUps)
      .where(whereExpr)
      .orderBy(desc(topUps.createTime), desc(topUps.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    return {items, total, page, page_size: pageSize};
  }

  async adminListTopUps(params: {
    page: number;
    pageSize: number;
    keyword?: string;
    status?: string;
    paymentMethod?: string;
  }): Promise<{
    items: TopUpRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(100, Math.max(1, params.pageSize));
    const conditions: SQL[] = [];

    if (params.status && params.status.trim() !== '') {
      conditions.push(eq(topUps.status, params.status.trim()));
    }
    if (params.paymentMethod && params.paymentMethod.trim() !== '') {
      conditions.push(eq(topUps.paymentMethod, params.paymentMethod.trim()));
    }
    const kw = (params.keyword ?? '').trim();
    if (kw !== '') {
      const numId = Number(kw);
      if (Number.isSafeInteger(numId) && numId > 0) {
        conditions.push(
          or(
            eq(topUps.userId, numId),
            ilike(topUps.tradeNo, `%${kw}%`),
            ilike(topUps.paymentMethod, `%${kw}%`),
          )!,
        );
      } else {
        conditions.push(
          or(
            ilike(topUps.tradeNo, `%${kw}%`),
            ilike(topUps.paymentMethod, `%${kw}%`),
          )!,
        );
      }
    }

    const whereExpr = conditions.length > 0 ? and(...conditions) : undefined;

    let total: number;
    if (kw !== '') {
      const q = this.deps.db.select({id: topUps.id}).from(topUps);
      const capped = whereExpr
        ? await q.where(whereExpr).limit(TOP_UP_SEARCH_MATCH_CAP)
        : await q.limit(TOP_UP_SEARCH_MATCH_CAP);
      total = capped.length;
    } else {
      const q = this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(topUps);
      const countRes = whereExpr ? await q.where(whereExpr) : await q;
      total = Number(countRes[0]?.count ?? 0);
    }

    const baseSelect = this.deps.db.select().from(topUps);
    const items = await (whereExpr ? baseSelect.where(whereExpr) : baseSelect)
      .orderBy(desc(topUps.createTime), desc(topUps.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    return {items, total, page, page_size: pageSize};
  }

  // =========================================================================
  // Redemption Codes (`redemptions`, `ROADMAP.md:321`)
  // =========================================================================

  async createRedemptionsBatch(params: {
    creatorUserId: number;
    name: string;
    quota: number;
    count: number;
    expiredTime?: number;
  }): Promise<{keys: string[]; items: RedemptionRow[]}> {
    this.assertComplianceConfirmed();
    const trimmedName = params.name.trim();
    const nameLen = Array.from(trimmedName).length;
    if (nameLen < 1 || nameLen > 20) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Redemption code name must be 1 to 20 characters',
      });
    }
    const count = Math.trunc(params.count);
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > MAX_REDEMPTION_BATCH_CREATE
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: `Batch creation count must be between 1 and ${MAX_REDEMPTION_BATCH_CREATE}`,
      });
    }
    const quota = Math.trunc(params.quota);
    if (!Number.isSafeInteger(quota) || quota <= 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Redemption quota must be a positive integer',
      });
    }
    validateWalletQuota(quota);

    const nowSec = this.nowSeconds();
    const expiredTime = Math.max(0, Math.trunc(params.expiredTime ?? 0));
    if (expiredTime > 0 && expiredTime <= nowSec) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Redemption expiration time must be in the future',
      });
    }

    const rowsToInsert = Array.from({length: count}, () => ({
      userId: params.creatorUserId,
      key: crypto.randomUUID().replaceAll('-', '').toLowerCase(),
      status: REDEMPTION_STATUS.ENABLED,
      name: trimmedName,
      quota,
      createdTime: nowSec,
      redeemedTime: 0,
      usedUserId: 0,
      expiredTime,
    }));

    const inserted = await this.deps.db
      .insert(redemptions)
      .values(rowsToInsert)
      .returning();

    return {
      keys: inserted.map((r) => r.key),
      items: inserted,
    };
  }

  async listRedemptions(params: {
    page: number;
    pageSize: number;
    keyword?: string;
  }): Promise<{
    items: RedemptionRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(100, Math.max(1, params.pageSize));
    const conditions: SQL[] = [isNull(redemptions.deletedAt)];
    const kw = (params.keyword ?? '').trim();
    if (kw !== '') {
      const maybeId = Number(kw);
      if (Number.isSafeInteger(maybeId) && maybeId > 0) {
        conditions.push(
          or(
            eq(redemptions.id, maybeId),
            ilike(redemptions.name, `%${kw}%`),
            ilike(redemptions.key, `%${kw}%`),
          )!,
        );
      } else {
        conditions.push(
          or(
            ilike(redemptions.name, `%${kw}%`),
            ilike(redemptions.key, `%${kw}%`),
          )!,
        );
      }
    }
    const whereExpr = and(...conditions)!;

    const countRows = await this.deps.db
      .select({count: sql<number>`count(*)::int`})
      .from(redemptions)
      .where(whereExpr);
    const total = Number(countRows[0]?.count ?? 0);

    const items = await this.deps.db
      .select()
      .from(redemptions)
      .where(whereExpr)
      .orderBy(desc(redemptions.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    return {items, total, page, page_size: pageSize};
  }

  async getRedemptionById(id: number): Promise<RedemptionRow> {
    const [row] = await this.deps.db
      .select()
      .from(redemptions)
      .where(and(eq(redemptions.id, id), isNull(redemptions.deletedAt)));
    if (!row) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Redemption code not found',
      });
    }
    return row;
  }

  async updateRedemption(
    id: number,
    patch: {
      name?: string;
      quota?: number;
      status?: number;
      expired_time?: number;
    },
  ): Promise<RedemptionRow> {
    const existing = await this.getRedemptionById(id);
    if (existing.status === REDEMPTION_STATUS.USED) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Used redemption codes cannot be modified',
      });
    }

    let nextName = existing.name;
    if (patch.name !== undefined) {
      nextName = patch.name.trim();
      const len = Array.from(nextName).length;
      if (len < 1 || len > 20) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Redemption code name must be 1 to 20 characters',
        });
      }
    }

    let nextQuota = existing.quota;
    if (patch.quota !== undefined) {
      nextQuota = Math.trunc(patch.quota);
      if (nextQuota <= 0) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Redemption quota must be positive',
        });
      }
      validateWalletQuota(nextQuota);
    }

    let nextStatus = existing.status;
    if (patch.status !== undefined) {
      if (
        patch.status !== REDEMPTION_STATUS.ENABLED &&
        patch.status !== REDEMPTION_STATUS.DISABLED
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Invalid redemption status',
        });
      }
      nextStatus = patch.status;
    }

    const nextExpiredTime =
      patch.expired_time !== undefined
        ? Math.max(0, Math.trunc(patch.expired_time))
        : existing.expiredTime;

    const [updated] = await this.deps.db
      .update(redemptions)
      .set({
        name: nextName,
        quota: nextQuota,
        status: nextStatus,
        expiredTime: nextExpiredTime,
      })
      .where(and(eq(redemptions.id, id), isNull(redemptions.deletedAt)))
      .returning();

    return updated!;
  }

  async softDeleteRedemptionsBatch(ids: readonly number[]): Promise<number> {
    if (ids.length === 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'No redemption IDs specified',
      });
    }
    if (ids.length > MAX_REDEMPTION_BATCH_DELETE) {
      throw new ResponseError({
        statusCode: 400,
        message: `Cannot delete more than ${MAX_REDEMPTION_BATCH_DELETE} redemption codes per batch`,
      });
    }
    const deletedAt = new Date(this.nowSeconds() * 1000);
    const updated = await this.deps.db
      .update(redemptions)
      .set({deletedAt})
      .where(
        and(inArray(redemptions.id, [...ids]), isNull(redemptions.deletedAt)),
      )
      .returning({id: redemptions.id});
    return updated.length;
  }

  /**
   * Redeems a 32-char code (`POST /api/user/topup`, `ROADMAP.md:321, 328`):
   * - Compliance-gated.
   * - Per-user in-process `TryLock` (rejects overlapping redemption requests by the same user).
   * - Atomic SQL CAS (`WHERE key = ? AND deleted_at IS NULL AND status = 1 AND (expired_time = 0 OR expired_time >= now)`)
   *   so concurrent redemptions of the same code across any number of users succeed AT MOST ONCE!
   * - Random jitter + uniform failure message against code enumeration.
   */
  async redeemCode(params: {
    userId: number;
    rawKey: string;
  }): Promise<{quota: number}> {
    this.assertComplianceConfirmed();

    if (this.activeRedeemUsers.has(params.userId)) {
      throw new ResponseError({
        statusCode: 429,
        message: 'Another redemption request is already in progress',
      });
    }
    this.activeRedeemUsers.add(params.userId);

    try {
      const normalizedKey = params.rawKey.trim().toLowerCase();
      if (!/^[0-9a-f]{32}$/.test(normalizedKey)) {
        await this.jitterSleepFn(this.randomIntFn(5, 25));
        throw new ResponseError({
          statusCode: 400,
          message: UNIFORM_REDEMPTION_FAILURE_MESSAGE,
        });
      }

      const nowSec = this.nowSeconds();
      let awardedQuota = 0;
      let codeName = '';
      let username = '';

      try {
        await this.deps.db.transaction(async (tx) => {
          const casRaw = await tx.execute(
            sql`UPDATE redemptions
                SET status = ${REDEMPTION_STATUS.USED},
                    used_user_id = ${params.userId},
                    redeemed_time = ${nowSec}
                WHERE key = ${normalizedKey}
                  AND deleted_at IS NULL
                  AND status = ${REDEMPTION_STATUS.ENABLED}
                  AND (expired_time = 0 OR expired_time >= ${nowSec})
                RETURNING id, name, quota`,
          );
          const casRows = (
            Array.isArray(casRaw)
              ? casRaw
              : ((casRaw as {rows?: unknown[]}).rows ?? [])
          ) as Array<{id: number; name: string; quota: number}>;

          if (casRows.length !== 1) {
            throw new Error('REDEMPTION_CAS_FAILED');
          }

          const won = casRows[0]!;
          awardedQuota = Number(won.quota);
          codeName = String(won.name);
          validateWalletQuota(awardedQuota);

          const updatedUsers = await tx
            .update(users)
            .set({
              quota: sql`${users.quota} + ${awardedQuota}`,
            })
            .where(
              and(
                eq(users.id, params.userId),
                isNull(users.deletedAt),
                lte(users.quota, MAX_WALLET_QUOTA - awardedQuota),
              ),
            )
            .returning({username: users.username});

          if (updatedUsers.length !== 1) {
            throw new WalletQuotaLimitExceededError();
          }
          username = updatedUsers[0]!.username;
        });
      } catch (err) {
        if (err instanceof WalletQuotaLimitExceededError) {
          throw new ResponseError({
            statusCode: 400,
            message: err.message,
          });
        }
        await this.jitterSleepFn(this.randomIntFn(5, 25));
        throw new ResponseError({
          statusCode: 400,
          message: UNIFORM_REDEMPTION_FAILURE_MESSAGE,
        });
      }

      await this.deps.authCache.applyUserQuotaDelta(
        params.userId,
        awardedQuota,
      );

      const other = new LogOther();
      other.setPublic('redemption_name', codeName);
      const content = other.setContent([
        {
          key: 'Redeemed code {{name}}',
          params: {name: codeName},
        },
      ]);
      await insertLogRow(this.logDb, {
        userId: params.userId,
        createdAt: nowSec,
        type: LogType.Topup,
        content,
        username,
        quota: awardedQuota,
        other: other.jsonString(),
      });

      return {quota: awardedQuota};
    } finally {
      this.activeRedeemUsers.delete(params.userId);
    }
  }

  // =========================================================================
  // Referral Reward Transfer (`POST /api/user/aff_transfer`, `ROADMAP.md:321`)
  // =========================================================================

  async transferAffiliateQuota(params: {
    userId: number;
    transferQuota: number;
  }): Promise<{transferred_quota: number}> {
    this.assertComplianceConfirmed();

    const quota = Math.trunc(params.transferQuota);
    const minThreshold = Math.ceil(getQuotaPerUnit(this.deps.optionCenter));
    if (!Number.isSafeInteger(quota) || quota < minThreshold) {
      throw new ResponseError({
        statusCode: 400,
        message: `Transfer quota must be at least ${minThreshold}`,
      });
    }
    validateWalletQuota(quota);

    const nowSec = this.nowSeconds();
    let username = '';

    await this.deps.db.transaction(async (tx) => {
      const raw = await tx.execute(
        sql`SELECT username, quota, aff_quota FROM users WHERE id = ${params.userId} AND deleted_at IS NULL FOR UPDATE`,
      );
      const rows = (
        Array.isArray(raw) ? raw : ((raw as {rows?: unknown[]}).rows ?? [])
      ) as Array<{username: string; quota: number; aff_quota: number}>;
      const user = rows[0];
      if (!user) {
        throw new ResponseError({
          statusCode: 404,
          message: 'User does not exist',
        });
      }
      if (Number(user.aff_quota) < quota) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Insufficient referral reward balance',
        });
      }
      if (Number(user.quota) > MAX_WALLET_QUOTA - quota) {
        throw new ResponseError({
          statusCode: 400,
          message: `wallet quota exceeds ${MAX_WALLET_QUOTA}`,
        });
      }
      username = String(user.username);

      await tx
        .update(users)
        .set({
          affQuota: sql`${users.affQuota} - ${quota}`,
          quota: sql`${users.quota} + ${quota}`,
        })
        .where(eq(users.id, params.userId));
    });

    await this.deps.authCache.applyUserQuotaDelta(params.userId, quota);

    const other = new LogOther();
    const content = other.setContent([
      {
        key: 'Transferred referral reward quota',
      },
    ]);
    await insertLogRow(this.logDb, {
      userId: params.userId,
      createdAt: nowSec,
      type: LogType.Topup,
      content,
      username,
      quota,
      other: other.jsonString(),
    });

    return {transferred_quota: quota};
  }

  // =========================================================================
  // Daily Check-In (`checkins`, NOT compliance-gated, `ROADMAP.md:315, 321`)
  // =========================================================================

  private currentUtcDateString(): string {
    return new Date(this.nowSeconds() * 1000).toISOString().slice(0, 10);
  }

  async getCheckinStatus(
    userId: number,
    monthPrefix?: string,
  ): Promise<{
    enabled: boolean;
    min_quota: number;
    max_quota: number;
    today: string;
    checked_in_today: boolean;
    today_quota: number;
    total_checkins: number;
    records: CheckinRow[];
  }> {
    const oc = this.deps.optionCenter;
    const enabled = oc.getBool('checkin_setting.enabled', false);
    const minQuota = Math.max(0, oc.getInt('checkin_setting.min_quota', 1_000));
    const maxQuota = Math.max(
      minQuota,
      oc.getInt('checkin_setting.max_quota', 10_000),
    );
    const today = this.currentUtcDateString();
    const targetMonth =
      monthPrefix && /^\d{4}-\d{2}$/.test(monthPrefix.trim())
        ? monthPrefix.trim()
        : today.slice(0, 7);

    const allUserRows = await this.deps.db
      .select()
      .from(checkins)
      .where(eq(checkins.userId, userId))
      .orderBy(desc(checkins.checkinDate));

    const todayRow = allUserRows.find((r) => r.checkinDate === today);
    const monthRecords = allUserRows.filter((r) =>
      r.checkinDate.startsWith(targetMonth),
    );

    return {
      enabled,
      min_quota: minQuota,
      max_quota: maxQuota,
      today,
      checked_in_today: Boolean(todayRow),
      today_quota: todayRow?.quotaAwarded ?? 0,
      total_checkins: allUserRows.length,
      records: monthRecords,
    };
  }

  /** Performs daily check-in (`POST /api/user/checkin`, controlled by `checkin_setting.enabled` + `TurnstileCheck`). */
  async performDailyCheckin(userId: number): Promise<{
    checkin_date: string;
    quota_awarded: number;
  }> {
    const oc = this.deps.optionCenter;
    if (!oc.getBool('checkin_setting.enabled', false)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Daily check-in is not enabled',
      });
    }

    const minQuota = Math.max(0, oc.getInt('checkin_setting.min_quota', 1_000));
    const maxQuota = Math.max(
      minQuota,
      oc.getInt('checkin_setting.max_quota', 10_000),
    );
    const awarded = this.randomIntFn(minQuota, maxQuota);
    if (awarded > 0) {
      validateWalletQuota(awarded);
    }

    const nowSec = this.nowSeconds();
    const today = this.currentUtcDateString();
    let username = '';

    await this.deps.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(checkins)
        .values({
          userId,
          checkinDate: today,
          quotaAwarded: awarded,
          createdAt: nowSec,
        })
        .onConflictDoNothing({
          target: [checkins.userId, checkins.checkinDate],
        })
        .returning({id: checkins.id});

      if (inserted.length !== 1) {
        throw new ResponseError({
          statusCode: 400,
          message: 'You have already checked in today',
        });
      }

      const updated = await tx
        .update(users)
        .set({
          quota: sql`${users.quota} + ${awarded}`,
        })
        .where(
          and(
            eq(users.id, userId),
            isNull(users.deletedAt),
            lte(users.quota, MAX_WALLET_QUOTA - awarded),
          ),
        )
        .returning({username: users.username});

      if (updated.length !== 1) {
        throw new ResponseError({
          statusCode: 400,
          message: `wallet quota exceeds ${MAX_WALLET_QUOTA}`,
        });
      }
      username = updated[0]!.username;
    });

    if (awarded > 0) {
      await this.deps.authCache.applyUserQuotaDelta(userId, awarded);
    }

    const other = new LogOther();
    other.setPublic('checkin_date', today);
    const content = other.setContent([
      {
        key: 'Daily check-in reward ({{date}})',
        params: {date: today},
      },
    ]);
    await insertLogRow(this.logDb, {
      userId,
      createdAt: nowSec,
      type: LogType.Topup,
      content,
      username,
      quota: awarded,
      other: other.jsonString(),
    });

    return {
      checkin_date: today,
      quota_awarded: awarded,
    };
  }
}
