import {PGlite} from '@electric-sql/pglite';
import {Decimal} from 'decimal.js';
import {eq} from 'drizzle-orm';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import {
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
} from '@openrouter/relaykit';
import {describe, expect, it, vi} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {PriceData} from '../../services/billing_service/domain/price_data.js';
import {
  MAX_BOUNDED_REQUEST_TOKENS,
  MAX_QUOTA,
  MAX_WALLET_QUOTA,
  MIN_QUOTA,
  MIN_WALLET_QUOTA,
  QuotaClamp,
  quotaFromDecimalChecked,
  quotaFromDecimalStrict,
  quotaFromFloatChecked,
  quotaFromFloatStrict,
  quotaRoundChecked,
  quotaRoundStrict,
  walletQuotaFromDecimalStrict,
  walletSubscriptionPurchaseQuotaStrict,
} from '../../services/billing_service/domain/quota_math.js';
import {QuotaAccountingStore} from '../../services/billing_service/repository/quota_reserve_repository.js';
import {
  BatchUpdateManager,
  BatchUpdateType,
} from '../../services/billing_service/service/batch_update_service.js';
import {
  BillingSession,
  SubscriptionFunding,
  WalletFunding,
  type BillingRelayContext,
  type SubscriptionProviderHooks,
} from '../../services/billing_service/service/billing_session.js';
import {
  UserNotificationService,
  generateWebhookSignature,
  isQuotaReminderDue,
} from '../../services/billing_service/service/notification_service.js';
import {
  prepareModelPricing,
  resolveBillingModelName,
  resolveExactSecondaryRatios,
  resolveFiveLevelPricingPrecedence,
} from '../../services/billing_service/service/pricing_engine.js';
import {
  boundBillableToolCallCount,
  convertMediaDurationToTokens,
  resolveImageRequestCount,
  resolveTaskDurationSeconds,
  saturateUpstreamDeduction,
  validateRequestBillingMultipliers,
} from '../../services/billing_service/service/request_validation.js';
import {
  calcOpenRouterCacheCreateTokens,
  calculateTextQuotaSummary,
} from '../../services/billing_service/service/text_quota_service.js';
import {
  buildToolPriceIndex,
  calculateToolCallSurcharge,
  getToolPriceForModel,
  isBillableCustomClientTool,
} from '../../services/billing_service/service/tool_pricing.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {TokenCacheManager} from '../../services/token_service/service/token_cache_service.js';
import {users} from '../../services/user_service/domain/user.js';
import {AuthCacheManager} from '../../services/user_service/service/auth_cache_service.js';

describe('Phase 4 unit: quota_math, PriceData, bounds, 5-level precedence, legacy formulas, batch persistence, notifications, and BillingSession', () => {
  it('enforces all 4 rounding conversions (Strict & Checked) across positive, negative (-0.5 -> -1), NaN, ±Infinity, Int32, and Wallet safe-int bounds', () => {
    // 1. Truncate toward zero (`quotaFromFloat*`)
    expect(quotaFromFloatStrict(1.999)).toBe(1);
    expect(quotaFromFloatStrict(-1.999)).toBe(-1);
    expect(quotaFromFloatStrict(-0.9)).toBe(0);

    const floatNan = quotaFromFloatChecked(Number.NaN);
    expect(floatNan.quota).toBe(0);
    expect(floatNan.clamp?.kind).toBe('nan');
    expect(() => quotaFromFloatStrict(Number.NaN)).toThrow(QuotaClamp);

    const floatOver = quotaFromFloatChecked(MAX_QUOTA + 100);
    expect(floatOver.quota).toBe(MAX_QUOTA);
    expect(floatOver.clamp?.kind).toBe('overflow');

    const floatUnder = quotaFromFloatChecked(MIN_QUOTA - 100);
    expect(floatUnder.quota).toBe(MIN_QUOTA);
    expect(floatUnder.clamp?.kind).toBe('underflow');

    // 2. Round half away from zero (`quotaRound*`) - NEVER JS Math.round(-0.5) === -0!
    expect(quotaRoundStrict(0.5)).toBe(1);
    expect(quotaRoundStrict(-0.5)).toBe(-1);
    expect(quotaRoundStrict(2.5)).toBe(3);
    expect(quotaRoundStrict(-2.5)).toBe(-3);
    expect(quotaRoundStrict(0.5 - Number.EPSILON / 4)).toBe(0);
    expect(quotaRoundStrict(-0.5 + Number.EPSILON / 4)).toBe(0);

    const roundInf = quotaRoundChecked(Number.POSITIVE_INFINITY);
    expect(roundInf.quota).toBe(MAX_QUOTA);
    expect(roundInf.clamp?.auditMap()).toMatchObject({
      op: 'QuotaRound',
      kind: 'overflow',
      clamped: MAX_QUOTA,
    });
    expect(() => quotaRoundStrict(Number.NEGATIVE_INFINITY)).toThrow(
      QuotaClamp,
    );

    // 3. Decimal half-away-from-zero (`quotaFromDecimal*`)
    expect(quotaFromDecimalStrict(new Decimal('0.5'))).toBe(1);
    expect(quotaFromDecimalStrict(new Decimal('-0.5'))).toBe(-1);
    expect(quotaFromDecimalStrict(new Decimal('-2.5'))).toBe(-3);
    const decOver = quotaFromDecimalChecked(new Decimal('999999999999'));
    expect(decOver.quota).toBe(MAX_QUOTA);
    expect(decOver.clamp?.kind).toBe('overflow');

    // 4. 64-bit safe wallet domain (`walletQuotaFromDecimalStrict` & subscription ceiling)
    expect(
      walletQuotaFromDecimalStrict(new Decimal(String(MAX_WALLET_QUOTA))),
    ).toBe(MAX_WALLET_QUOTA);
    expect(
      walletQuotaFromDecimalStrict(new Decimal(String(MIN_WALLET_QUOTA))),
    ).toBe(MIN_WALLET_QUOTA);
    expect(() =>
      walletQuotaFromDecimalStrict(
        new Decimal(String(MAX_WALLET_QUOTA)).add(1),
      ),
    ).toThrow(QuotaClamp);
    expect(
      walletSubscriptionPurchaseQuotaStrict(new Decimal('500000.0001')),
    ).toBe(500_001);
  });

  it('encapsulates PriceData.otherRatios rejecting <= 0, NaN, and ±Infinity', () => {
    const pd = new PriceData({modelPrice: 0.04, usePrice: true});
    expect(pd.addOtherRatio('zero', 0)).toBe(false);
    expect(pd.addOtherRatio('neg', -2)).toBe(false);
    expect(pd.addOtherRatio('nan', Number.NaN)).toBe(false);
    expect(pd.addOtherRatio('inf', Number.POSITIVE_INFINITY)).toBe(false);
    expect(pd.addOtherRatio('ninf', Number.NEGATIVE_INFINITY)).toBe(false);
    expect(pd.otherRatios()).toBeNull();
    expect(pd.otherRatioMultiplier()).toBe(1);

    expect(pd.addOtherRatio('quality_hd', 2)).toBe(true);
    expect(pd.addOtherRatio('n', 3)).toBe(true);
    expect(pd.otherRatios()).toEqual({quality_hd: 2, n: 3});
    expect(pd.otherRatioMultiplier()).toBe(6);
  });

  it('bounds user-controlled request multipliers, tool counts, media durations, and upstream deductions', () => {
    expect(() =>
      validateRequestBillingMultipliers({
        max_tokens: MAX_BOUNDED_REQUEST_TOKENS + 1,
      }),
    ).toThrow();
    expect(() =>
      validateRequestBillingMultipliers({
        min_tokens: -1,
      }),
    ).toThrow();
    expect(() =>
      validateRequestBillingMultipliers({
        generationConfig: {maxOutputTokens: MAX_BOUNDED_REQUEST_TOKENS + 5},
      }),
    ).toThrow();

    // Image `n`: absent or `0` -> `1`, max `128`; `parameters.n`: `0` rejected!
    expect(resolveImageRequestCount(undefined)).toBe(1);
    expect(resolveImageRequestCount(0)).toBe(1);
    expect(resolveImageRequestCount(128)).toBe(128);
    expect(() => resolveImageRequestCount(-1)).toThrow();
    expect(() => resolveImageRequestCount(129)).toThrow();
    expect(() => resolveImageRequestCount(undefined, 0)).toThrow();
    expect(resolveImageRequestCount(undefined, 4)).toBe(4);

    // Task `seconds`: `[0, 3600]`, `-1` reserves model longest duration
    expect(resolveTaskDurationSeconds(0)).toBe(0);
    expect(
      resolveTaskDurationSeconds(-1, {
        allowAutoNegativeOne: true,
        longestModelDurationSeconds: 15,
      }),
    ).toBe(15);
    expect(() => resolveTaskDurationSeconds(-1)).toThrow();
    expect(() => resolveTaskDurationSeconds(3601)).toThrow();

    // Tool call count capped at 10,000
    let clampedToolRaw = 0;
    expect(
      boundBillableToolCallCount(25_000, (raw) => {
        clampedToolRaw = raw;
      }),
    ).toBe(10_000);
    expect(clampedToolRaw).toBe(25_000);

    // Media duration & upstream deduction saturation
    expect(convertMediaDurationToTokens(-10)).toEqual({tokens: 0, clamp: null});
    expect(convertMediaDurationToTokens(30)).toEqual({
      tokens: 500,
      clamp: null,
    });
    const infDur = convertMediaDurationToTokens(Number.POSITIVE_INFINITY);
    expect(infDur.tokens).toBe(MAX_QUOTA);
    expect(infDur.clamp?.kind).toBe('overflow');

    const satUp = saturateUpstreamDeduction(1e20);
    expect(satUp.deduction).toBe(MAX_QUOTA);
    expect(satUp.clamp?.kind).toBe('overflow');
  });

  it('evaluates 5-level pricing precedence, resolveBillingModelName, and exact-key secondary ratio rules', async () => {
    const pglite = new PGlite();
    const db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    try {
      const oc = new OptionCenter();

      // Level 4: built-in `tiered_expr` model (`gpt-6-astra`) when no admin legacy override exists
      const l4 = resolveFiveLevelPricingPrecedence('gpt-6-astra', oc, false);
      expect(l4.level).toBe(4);
      expect(l4.mode).toBe('tiered_expr');

      // Admin configures legacy `ModelRatio` on `gpt-6-astra` -> Level 3 overrides Level 4!
      await oc.updateSingleOption(
        db,
        'ModelRatio',
        JSON.stringify({'gpt-6-astra': 2.5}),
      );
      const l3Override = resolveFiveLevelPricingPrecedence(
        'gpt-6-astra',
        oc,
        false,
      );
      expect(l3Override.level).toBe(3);
      expect(l3Override.mode).toBe('usage_ratio');

      // Explicit `billing_mode === 'tiered_expr'` -> Level 1 wins over everything!
      await oc.updateSingleOption(
        db,
        'billing_setting.billing_mode',
        JSON.stringify({'gpt-6-astra': 'tiered_expr'}),
      );
      const l1 = resolveFiveLevelPricingPrecedence('gpt-6-astra', oc, false);
      expect(l1.level).toBe(1);
      expect(l1.mode).toBe('tiered_expr');

      // Level 2: `ModelPrice` fixed price beats `ModelRatio`
      await oc.updateSingleOption(
        db,
        'ModelPrice',
        JSON.stringify({'custom-fixed-model': 0.08}),
      );
      await oc.updateSingleOption(
        db,
        'ModelRatio',
        JSON.stringify({'custom-fixed-model': 5}),
      );
      const l2 = resolveFiveLevelPricingPrecedence(
        'custom-fixed-model',
        oc,
        false,
      );
      expect(l2.level).toBe(2);
      expect(l2.mode).toBe('fixed_price');

      // Level 5: Unconfigured model rejects with 400 when `SelfUseModeEnabled=false` & `acceptUnset=false`,
      // and falls back to `37.5` when `acceptUnset=true` or `SelfUseModeEnabled=true`!
      expect(
        resolveFiveLevelPricingPrecedence('totally-unknown-llm', oc, false)
          .mode,
      ).toBe('unconfigured');
      expect(() =>
        prepareModelPricing({
          originModelName: 'totally-unknown-llm',
          userGroup: 'default',
          usingGroup: 'default',
          promptTokens: 100,
          relayFormat: RELAY_FORMAT_OPENAI,
          optionCenter: oc,
        }),
      ).toThrow(/Model price not configured/);

      const l5Accept = resolveFiveLevelPricingPrecedence(
        'totally-unknown-llm',
        oc,
        true,
      );
      expect(l5Accept).toMatchObject({
        level: 5,
        mode: 'unset_fallback_ratio',
        modelRatio: 37.5,
      });

      // `resolveBillingModelName` canonicalizes `@effort`/`@thinking`, DeepSeek V4 suffixes, gizmo & gemini `-thinking-`
      await oc.updateSingleOption(
        db,
        'ModelRatio',
        JSON.stringify({
          'my-reasoner@thinking:on': 8,
          'deepseek-v4': 1.5,
        }),
      );
      expect(resolveBillingModelName('my-reasoner@effort:high', oc)).toBe(
        'my-reasoner@thinking:on',
      );
      expect(resolveBillingModelName('deepseek-v4-high', oc)).toBe(
        'deepseek-v4',
      );

      // `formatMatchingModelName` is NEVER applied to `CacheRatio`, `CreateCacheRatio`, or `ImageRatio`!
      await oc.updateSingleOption(
        db,
        'CacheRatio',
        JSON.stringify({
          'gemini-2.5-pro': 0.25,
          'gpt-4o-gizmo-*': 0.1,
        }),
      );
      const secProThinking = resolveExactSecondaryRatios(
        'gemini-2.5-pro-thinking-1024',
        oc,
      );
      expect(secProThinking.cacheRatio).toBe(1.0); // Did NOT match `gemini-2.5-pro` via `formatMatchingModelName`!
      const secGizmo = resolveExactSecondaryRatios('gpt-4o-gizmo-g-12345', oc);
      expect(secGizmo.cacheRatio).toBe(1.0);
    } finally {
      await pglite.close();
    }
  });

  it('computes legacy usage formulas: Claude 5m/1h cache, OpenAI 12h cache, OpenRouter cost back-calc, audio, tool surcharges, and min-1 rule', () => {
    const oc = new OptionCenter();

    // 1. Official locked CompletionRatio (`gpt-5` locked to 8, while `thirdparty/gpt-5` honors custom ratio)
    oc.applyCommittedOptionMapEntries({
      CompletionRatio: JSON.stringify({
        'gpt-5': 99,
        'thirdparty/gpt-5': 2,
      }),
      ModelRatio: JSON.stringify({
        'gpt-5': 0.625,
        'thirdparty/gpt-5': 0.625,
      }),
    });
    const officialPrepared = prepareModelPricing({
      originModelName: 'gpt-5',
      userGroup: 'default',
      usingGroup: 'default',
      promptTokens: 100,
      relayFormat: RELAY_FORMAT_OPENAI,
      optionCenter: oc,
    });
    expect(officialPrepared.priceData.completionRatio).toBe(8);

    const thirdPartyPrepared = prepareModelPricing({
      originModelName: 'thirdparty/gpt-5',
      userGroup: 'default',
      usingGroup: 'default',
      promptTokens: 100,
      relayFormat: RELAY_FORMAT_OPENAI,
      optionCenter: oc,
    });
    expect(thirdPartyPrepared.priceData.completionRatio).toBe(2);

    // 2. Claude 5m (`1x`) & 1h (`1.6x`) cache creation (does NOT subtract cache tokens from `prompt_tokens`!)
    const claudePd = new PriceData({
      modelRatio: 1.5,
      completionRatio: 5,
      cacheRatio: 0.1,
      cacheCreationRatio: 1.25,
      cacheCreation5mRatio: 1.25,
      cacheCreation1hRatio: 1.25 * 1.6,
      cacheCreation12hRatio: 1.25 * 2,
      groupRatioInfo: {
        groupRatio: 1,
        groupSpecialRatio: -1,
        hasSpecialRatio: false,
      },
    });
    const claudeSum = calculateTextQuotaSummary({
      billingModelName: 'claude-sonnet-4-5-20250929',
      priceData: claudePd,
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 200,
        total_tokens: 1200,
        prompt_tokens_details: {
          cached_tokens: 500,
          cached_creation_tokens: 300,
        },
        claude_cache_creation_5_m_tokens: 100,
        claude_cache_creation_1_h_tokens: 200,
      },
      estimatePromptTokens: 1000,
      finalRequestRelayFormat: RELAY_FORMAT_CLAUDE,
      channelType: ChannelType.Anthropic,
      isResponsesMode: false,
      optionCenter: oc,
    });
    // base=1000 + cacheRead=500*0.1(50) + 5m=100*1.25(125) + 1h=200*2.0(400) + comp=200*5(1000) = 2575 * 1.5 = 3862.5 -> 3863!
    expect(claudeSum.quota).toBe(3863);

    // 3. Non-Claude OpenAI 12h (`2x`) cache creation + `baseTokens` subtraction clamped `>= 0`
    const oaiSum = calculateTextQuotaSummary({
      billingModelName: 'gpt-4o',
      priceData: claudePd,
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
        prompt_tokens_details: {
          cached_tokens: 400,
          cached_creation_tokens: 300,
          cache_write_tokens_details: {ttl_12h_tokens: 200},
        },
      },
      estimatePromptTokens: 1000,
      finalRequestRelayFormat: RELAY_FORMAT_OPENAI,
      channelType: ChannelType.OpenAI,
      isResponsesMode: false,
      optionCenter: oc,
    });
    // Non-Claude subtracts 400+300 from 1000 -> base=300 + read=400*0.1(40) + write_std=100*1.25(125) + write_12h=200*2.5(500) + comp=100*5(500) = 1465 * 1.5 = 2197.5 -> 2198!
    expect(oaiSum.quota).toBe(2198);

    // 4. OpenRouter Claude `usage.cost` back-calculation
    const orPd = new PriceData({
      modelRatio: 1.5, // $3/1M at 500_000/USD -> $0.000003/tok
      completionRatio: 5,
      cacheRatio: 0.1,
      cacheCreationRatio: 1.25, // $0.00000375/tok -> diff = $0.00000075/tok
    });
    const backCalc = calcOpenRouterCacheCreateTokens(
      {
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
        // 800 base ($0.0024) + 200 cache create ($0.00075) + 100 comp ($0.0015) = $0.00465
        cost: 0.00465,
      },
      orPd,
      500_000,
    );
    expect(backCalc).toBe(200);

    // 5. Gemini input audio `$/1M` (`gemini-2.5-flash` = `$1.00/1M`) + output audio
    const geminiPd = new PriceData({
      modelRatio: 0.15,
      completionRatio: 4,
      audioRatio: 2,
      audioCompletionRatio: 3,
      groupRatioInfo: {
        groupRatio: 1,
        groupSpecialRatio: -1,
        hasSpecialRatio: false,
      },
    });
    const geminiSum = calculateTextQuotaSummary({
      billingModelName: 'gemini-2.5-flash',
      priceData: geminiPd,
      usage: {
        prompt_tokens: 2000,
        completion_tokens: 100,
        total_tokens: 2100,
        prompt_tokens_details: {audio_tokens: 1000},
        completion_tokens_details: {audio_tokens: 50},
      },
      estimatePromptTokens: 2000,
      finalRequestRelayFormat: RELAY_FORMAT_GEMINI,
      channelType: ChannelType.Gemini,
      isResponsesMode: false,
      optionCenter: oc,
    });
    expect(geminiSum.audioInputPrice).toBe(1.0);
    // base=1000*0.15(150) + textOut=50*4*0.15(30) + audioOut=50*2*3*0.15(45) + geminiAudioIn=(1.0/1e6)*1000*500000(500) = 725
    expect(geminiSum.quota).toBe(725);

    // 6. Minimum `1` quota on legacy non-zero usage vs NEVER minimum `1` on `tiered_expr`!
    const tinyPd = new PriceData({
      modelRatio: 0.0001,
      completionRatio: 1,
      groupRatioInfo: {
        groupRatio: 1,
        groupSpecialRatio: -1,
        hasSpecialRatio: false,
      },
    });
    const legacyTiny = calculateTextQuotaSummary({
      billingModelName: 'tiny-legacy',
      priceData: tinyPd,
      usage: {prompt_tokens: 1, completion_tokens: 0, total_tokens: 1},
      estimatePromptTokens: 1,
      finalRequestRelayFormat: RELAY_FORMAT_OPENAI,
      channelType: ChannelType.OpenAI,
      isResponsesMode: false,
      optionCenter: oc,
    });
    expect(legacyTiny.quota).toBe(1);

    const tieredTiny = calculateTextQuotaSummary({
      billingModelName: 'tiny-tiered',
      priceData: tinyPd,
      tieredSnapshot: {
        billingMode: 'tiered_expr',
        modelName: 'tiny-tiered',
        exprString: 'tier("base", p * 0.00001)',
        exprHash: 'abc',
        quotaPerUnit: 500_000,
        groupRatio: 1,
        preConsumeMultiplier: 1,
        estimatedPromptTokens: 1,
        estimatedQuotaBeforeGroup: 0,
        estimatedQuotaAfterGroup: 0,
        estimatedTier: 'base',
        estimatedBillingUnit: 'token',
      },
      usage: {prompt_tokens: 1, completion_tokens: 0, total_tokens: 1},
      estimatePromptTokens: 1,
      finalRequestRelayFormat: RELAY_FORMAT_OPENAI,
      channelType: ChannelType.OpenAI,
      isResponsesMode: false,
      optionCenter: oc,
    });
    expect(tieredTiny.quota).toBe(0);

    // 7. Tool pricing: longest `tool:model_prefix*`, terminal `0`, custom vs reserved/built-in guard,
    // `*-search-preview` auto 1 call, and added AFTER `OtherRatios`!
    const toolIdx = buildToolPriceIndex({
      'web_search:gpt-4o*': 20,
      'web_search:gpt-4o-mini*': 5,
      'google_search:gemini-2.5*': 0,
      my_paid_fn: 10,
      web_fetch: 50,
    });
    expect(
      getToolPriceForModel(toolIdx, 'web_search', 'gpt-4o-mini-2024'),
    ).toBe(5);
    expect(getToolPriceForModel(toolIdx, 'web_search', 'gpt-4o-2024')).toBe(20);
    expect(
      getToolPriceForModel(toolIdx, 'google_search', 'gemini-2.5-pro'),
    ).toBe(0); // Terminal 0 does NOT fall back to default 14!

    expect(isBillableCustomClientTool(toolIdx, 'my_paid_fn', 'gpt-4o')).toBe(
      true,
    );
    // Reserved hosted (`web_fetch`, `code_execution`, `tool_search`) & built-in (`web_search`) NEVER bill as client tools!
    expect(isBillableCustomClientTool(toolIdx, 'web_fetch', 'gpt-4o')).toBe(
      false,
    );
    expect(
      isBillableCustomClientTool(toolIdx, 'code_execution', 'gpt-4o'),
    ).toBe(false);
    expect(isBillableCustomClientTool(toolIdx, 'tool_search', 'gpt-4o')).toBe(
      false,
    );
    expect(isBillableCustomClientTool(toolIdx, 'web_search', 'gpt-4o')).toBe(
      false,
    );

    const searchPreviewSurcharge = calculateToolCallSurcharge({
      toolIndex: toolIdx,
      builtInToolCounts: {},
      isResponsesMode: false,
      billingModelName: 'gpt-4o-search-preview',
      groupRatio: 1,
      quotaPerUnit: 500_000,
    });
    // Built-in `web_search_preview:gpt-4o*` = $25/1K -> 1 call = $0.025 = 12,500 quota
    expect(searchPreviewSurcharge.surchargeQuota.toNumber()).toBe(12_500);

    // Verify ToolCallSurchargeQuota is added AFTER `OtherRatios` (not multiplied by `OtherRatios`)!
    oc.applyCommittedOptionMapEntries({
      'tool_price_setting.prices': JSON.stringify({my_paid_fn: 10}), // $0.01/call = 5,000 quota
    });
    const fixedWithOther = new PriceData({
      modelPrice: 0.02, // 10,000 quota
      usePrice: true,
      groupRatioInfo: {
        groupRatio: 1,
        groupSpecialRatio: -1,
        hasSpecialRatio: false,
      },
    });
    fixedWithOther.addOtherRatio('hd', 3); // Scales 10,000 -> 30,000, NOT the 5,000 tool surcharge!
    const fixedToolSum = calculateTextQuotaSummary({
      billingModelName: 'gpt-4o',
      priceData: fixedWithOther,
      usage: {prompt_tokens: 10, completion_tokens: 10, total_tokens: 20},
      estimatePromptTokens: 10,
      finalRequestRelayFormat: RELAY_FORMAT_OPENAI,
      channelType: ChannelType.OpenAI,
      isResponsesMode: false,
      builtInToolCounts: {my_paid_fn: 1},
      optionCenter: oc,
    });
    expect(fixedToolSum.quota).toBe(35_000);
  });

  it('merges user buckets in BatchUpdateManager, throttles multi-channel notifications, and enforces BillingSession double-refund & retry invariants', async () => {
    const pglite = new PGlite();
    const db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    try {
      const [insertedUser] = await db
        .insert(users)
        .values({
          username: 'batchu',
          password: 'pw',
          displayName: 'Batch User',
          role: 1,
          status: 1,
          email: 'batchu@example.com',
          quota: 100_000,
          usedQuota: 0,
          requestCount: 0,
          group: 'default',
          affCode: 'b123',
          setting: {},
        })
        .returning();
      const userId = insertedUser!.id;

      // 1. BatchUpdateManager saturates buckets and merges user updates into 1 row write
      const batchMgr = new BatchUpdateManager({
        db,
        enabled: true,
        intervalSeconds: 60,
      });
      batchMgr.addRecord(BatchUpdateType.UserQuota, userId, -15_000);
      batchMgr.addRecord(BatchUpdateType.UsedQuota, userId, 15_000);
      batchMgr.addRecord(BatchUpdateType.RequestCount, userId, 1);
      batchMgr.addRecord(BatchUpdateType.RequestCount, userId, 1);
      await batchMgr.dispose();

      const [afterBatch] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId));
      expect(afterBatch?.quota).toBe(85_000);
      expect(afterBatch?.usedQuota).toBe(15_000);
      expect(afterBatch?.requestCount).toBe(2);

      // 2. Multi-channel UserNotificationService: webhook HMAC, bark, gotify priority, and 2-per-10m throttling
      const oc = new OptionCenter();
      const outboundRequests: Array<{
        url: string;
        headers: Headers;
        bodyText: string;
      }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        outboundRequests.push({
          url,
          headers: new Headers(init?.headers),
          bodyText: typeof init?.body === 'string' ? init.body : '',
        });
        return new Response('ok', {status: 200});
      };

      let nowMs = 1_760_000_000_000;
      const notifySvc = new UserNotificationService({
        db,
        optionCenter: oc,
        fetchFn: mockFetch,
        nowMs: () => nowMs,
      });

      expect(
        isQuotaReminderDue(oc, {quota_warning_threshold: 500}, 600, 499),
      ).toBe(true);
      expect(
        isQuotaReminderDue(oc, {quota_warning_threshold: 500}, 400, 300),
      ).toBe(false); // Already below threshold before!

      for (const chType of ['webhook', 'bark', 'gotify'] as const) {
        nowMs += 15 * 60 * 1000; // Advance past 10m throttle window per channel test
        await notifySvc.notifyUser(
          userId,
          'batchu@example.com',
          {
            notify_type: chType,
            webhook_url: 'https://hooks.example.test/receive',
            webhook_secret: 'whsec_test_123',
            bark_url: 'https://bark.example.test/devkey/{{title}}/{{value}}',
            gotify_url: 'https://gotify.example.test',
            gotify_token: 'gtok_123',
            gotify_priority: 8,
          },
          {
            type: 'quota_exceed',
            title: 'Low Balance',
            content: 'Remaining: {{value}}',
            values: ['$0.10'],
          },
        );
      }

      expect(outboundRequests.length).toBe(3);
      // Verify Webhook HMAC signature
      const whReq = outboundRequests[0]!;
      expect(whReq.headers.get('X-Webhook-Signature')).toBe(
        generateWebhookSignature('whsec_test_123', whReq.bodyText),
      );
      // Verify Bark URL interpolation
      expect(outboundRequests[1]!.url).toContain('Low%20Balance');
      // Verify Gotify priority
      expect(JSON.parse(outboundRequests[2]!.bodyText).priority).toBe(8);

      // Verify `NOTIFY_LIMIT_COUNT = 2` within 10 minutes
      nowMs += 15 * 60 * 1000;
      expect(
        await notifySvc.checkNotificationLimit(userId, 'quota_exceed'),
      ).toBe(true);
      expect(
        await notifySvc.checkNotificationLimit(userId, 'quota_exceed'),
      ).toBe(true);
      expect(
        await notifySvc.checkNotificationLimit(userId, 'quota_exceed'),
      ).toBe(false); // 3rd blocked!

      // 3. BillingSession: wallet refund is NEVER retried on transient DB error; subscription refund retries 3x (`200ms`, `400ms`)
      const authCache = new AuthCacheManager({
        db,
        sessionSecret: 's'.repeat(32),
        cryptoSecret: 'c'.repeat(32),
        syncFrequencySeconds: 60,
        memoryCacheEnabled: false,
      });
      const tokenCache = new TokenCacheManager({
        db,
        cryptoSecret: 'c'.repeat(32),
      });
      const store = new QuotaAccountingStore({
        db,
        cryptoSecret: 'c'.repeat(32),
        authCache,
        tokenCache,
      });

      const walletFunding = new WalletFunding(userId, store);
      walletFunding.consumed = 500;
      let increaseCalls = 0;
      vi.spyOn(store, 'increaseUserQuota').mockImplementationOnce(async () => {
        increaseCalls += 1;
        throw new Error('simulated transient DB failure');
      });
      await expect(walletFunding.refund()).rejects.toThrow(
        'simulated transient DB failure',
      );
      expect(increaseCalls).toBe(1); // Strictly 1 call, NEVER retried!
      vi.restoreAllMocks();

      const sleepDelays: number[] = [];
      let subRefundAttempts = 0;
      const subHooks: SubscriptionProviderHooks = {
        hasActiveUserSubscription: async () => true,
        userActiveSubscriptionsAllowWalletOverflow: async () => false,
        preConsumeUserSubscription: async () => ({
          userSubscriptionId: 7,
          preConsumed: 300,
          amountTotal: 10_000,
          amountUsedAfter: 300,
        }),
        postConsumeUserSubscriptionDelta: async () => undefined,
        refundSubscriptionPreConsume: async () => {
          subRefundAttempts += 1;
          if (subRefundAttempts < 3) {
            throw new Error('transient sub lock timeout');
          }
        },
      };
      const subFunding = new SubscriptionFunding({
        requestId: 'req-sub-retry',
        userId,
        modelName: 'gpt-4o',
        amount: 300,
        hooks: subHooks,
        sleepFn: async (ms) => {
          sleepDelays.push(ms);
        },
      });
      await subFunding.preConsume(300);
      await subFunding.refund();
      expect(subRefundAttempts).toBe(3);
      expect(sleepDelays).toEqual([200, 400]);

      // Verify `fundingSettled = true` prevents double refund if token adjustment throws during `settle()`!
      const dummyCtx: BillingRelayContext = {
        requestId: 'req-no-double-refund',
        userId,
        userEmail: 'batchu@example.com',
        userSetting: {},
        userQuota: 85_000,
        tokenId: 999_999,
        tokenKey: 'missing-tok',
        tokenUnlimited: false,
        tokenRemainQuota: 50_000,
        isPlayground: false,
        forcePreConsume: true,
        isImageRequest: false,
        imageRequestCount: 1,
        originModelName: 'gpt-4o',
        billingModelName: 'gpt-4o',
        finalPreConsumedQuota: 0,
        billingSource: '',
        subscriptionId: 0,
        subscriptionPreConsumed: 0,
        subscriptionPostDelta: 0,
        subscriptionAmountTotal: 0,
        subscriptionAmountUsedAfterPreConsume: 0,
        subscriptionPlanId: 0,
        subscriptionPlanTitle: '',
        quotaClamp: null,
        billing: null,
      };
      const wf2 = new WalletFunding(userId, store);
      wf2.consumed = 1_000;
      const session = new BillingSession(dummyCtx, wf2, {
        store,
        optionCenter: oc,
      });
      vi.spyOn(store, 'decreaseTokenQuota').mockRejectedValueOnce(
        new Error('token update failed after funding settled'),
      );
      await expect(session.settle(1_200)).rejects.toThrow(
        'token update failed after funding settled',
      );
      expect(session.needsRefund()).toBe(false); // `fundingSettled` is true -> `refund()` is a safe no-op!
      const refundSpy = vi.spyOn(wf2, 'refund');
      await session.refund();
      expect(refundSpy).not.toHaveBeenCalled();
    } finally {
      await pglite.close();
    }
  });
});
