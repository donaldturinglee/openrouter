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
import {describe, expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {PriceData} from '../../services/billing_service/domain/price_data.js';
import {
  calculateImageSettlementQuota,
  extractImageResponseUsage,
} from '../../services/billing_service/service/image_billing_service.js';
import {
  computeTaskQuota,
  resolveTaskPricingPlan,
} from '../../services/task_service/service/task_billing.js';
import {
  MAX_BOUNDED_REQUEST_TOKENS,
  MAX_QUOTA,
  MIN_QUOTA,
  QuotaClamp,
  quotaFromDecimalChecked,
  quotaFromDecimalStrict,
  quotaFromFloatChecked,
  quotaFromFloatStrict,
  quotaRoundChecked,
  quotaRoundStrict,
} from '../../services/billing_service/domain/quota_math.js';
import {
  BatchUpdateManager,
  BatchUpdateType,
} from '../../services/billing_service/service/batch_update_service.js';
import {
  UserNotificationService,
  generateWebhookSignature,
} from '../../services/billing_service/service/notification_service.js';
import {
  prepareModelPricing,
  resolveBillingModelName,
  resolveModelPricing,
} from '../../services/billing_service/service/pricing_engine.js';
import {
  boundBillableToolCallCount,
  convertMediaDurationToTokens,
  resolveImageRequestCount,
  resolveTaskDurationSeconds,
  saturateUpstreamDeduction,
  validateRequestQuantities,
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
import {users} from '../../services/user_service/domain/user.js';
import {insertUser} from '../../services/user_service/repository/user_repository.js';

describe('Phase 4 unit: pricing, usage, persistence and notifications', () => {
  it('enforces all 3 rounding conversions (Strict & Checked) across positive, negative (-0.5 -> -1), NaN, ±Infinity, and Int32 bounds', () => {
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
  });

  it('freezes independent token prices when a request starts, including zero', () => {
    const prices = {InputPrice: 0, OutputPrice: 2};
    const pd = new PriceData({prices});
    prices.OutputPrice = 9;
    expect(pd.prices).toEqual({InputPrice: 0, OutputPrice: 2});
    expect(pd.freeModel).toBe(false);
    expect(
      new PriceData({prices: {InputPrice: 0, OutputPrice: 0}}).freeModel,
    ).toBe(true);
  });

  it('bounds request quantities, tool counts, media durations, and upstream deductions', () => {
    expect(() =>
      validateRequestQuantities({
        max_tokens: MAX_BOUNDED_REQUEST_TOKENS + 1,
      }),
    ).toThrow();
    expect(() =>
      validateRequestQuantities({
        min_tokens: -1,
      }),
    ).toThrow();
    expect(() =>
      validateRequestQuantities({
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

  it('resolves explicit and built-in expressions, per-request and unit prices, and model aliases', async () => {
    const pglite = new PGlite();
    const db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    try {
      const oc = new OptionCenter();

      await expect(
        oc.updateSingleOption(db, 'ModelRatio', '{}'),
      ).rejects.toThrow();
      await expect(
        oc.updateSingleOption(db, 'ExposeRatioEnabled', 'true'),
      ).rejects.toThrow();
      await expect(
        oc.updateSingleOption(db, 'InputPrice', '{"bad":-1}'),
      ).rejects.toThrow();
      const model = 'gpt-6-astra';
      expect(resolveModelPricing(model, oc).mode).toBe('tiered_expr');
      await oc.updateSingleOption(
        db,
        'InputPrice',
        JSON.stringify({[model]: 4}),
      );
      await oc.updateSingleOption(
        db,
        'OutputPrice',
        JSON.stringify({[model]: 9}),
      );
      expect(resolveModelPricing(model, oc)).toMatchObject({
        mode: 'unit_price',
        prices: {InputPrice: 4, OutputPrice: 9},
      });
      await oc.updateSingleOption(
        db,
        'ModelPrice',
        JSON.stringify({[model]: 0.01}),
      );
      expect(resolveModelPricing(model, oc)).toEqual({
        mode: 'fixed_price',
        modelPrice: 0.01,
      });
      await oc.updateSingleOption(
        db,
        'billing_setting.billing_mode',
        JSON.stringify({[model]: 'tiered_expr'}),
      );
      expect(resolveModelPricing(model, oc).mode).toBe('tiered_expr');
      expect(resolveModelPricing('missing', oc)).toEqual({
        mode: 'unconfigured',
      });
      expect(() =>
        prepareModelPricing({
          originModelName: 'missing',
          promptTokens: 1,
          relayFormat: RELAY_FORMAT_OPENAI,
          optionCenter: oc,
        }),
      ).toThrow(/price not configured/);
      await oc.updateSingleOption(
        db,
        'InputPrice',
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
    } finally {
      await pglite.close();
    }
  });

  it('settles direct unit prices, cache durations, audio, tool surcharges, and small costs', () => {
    const oc = new OptionCenter();

    oc.applyCommittedOptionMapEntries({
      InputPrice: JSON.stringify({'gpt-5': 1.25, 'thirdparty/gpt-5': 1.25}),
      OutputPrice: JSON.stringify({'gpt-5': 99, 'thirdparty/gpt-5': 2}),
    });
    const officialPrepared = prepareModelPricing({
      originModelName: 'gpt-5',
      promptTokens: 100,
      relayFormat: RELAY_FORMAT_OPENAI,
      optionCenter: oc,
    });
    expect(officialPrepared.priceData.prices.OutputPrice).toBe(99);

    const thirdPartyPrepared = prepareModelPricing({
      originModelName: 'thirdparty/gpt-5',
      promptTokens: 100,
      relayFormat: RELAY_FORMAT_OPENAI,
      optionCenter: oc,
    });
    expect(thirdPartyPrepared.priceData.prices.OutputPrice).toBe(2);
    const claudePd = new PriceData({
      prices: {
        InputPrice: 3,
        OutputPrice: 15,
        CachedInputPrice: 0.3,
        CacheWritePrice: 3.75,
        CacheWrite1hPrice: 6,
        CacheWrite12hPrice: 7.5,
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
    expect(claudeSum.quota).toBe(3863);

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
    expect(oaiSum.quota).toBe(2198);

    // 4. OpenRouter Claude `usage.cost` back-calculation
    const orPd = new PriceData({
      prices: {
        InputPrice: 3,
        OutputPrice: 15,
        CachedInputPrice: 0.3,
        CacheWritePrice: 3.75,
      },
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
    );
    expect(backCalc).toBe(200);

    // 5. Gemini input audio `$/1M` (`gemini-2.5-flash` = `$1.00/1M`) + output audio
    const geminiPd = new PriceData({
      prices: {
        InputPrice: 0.3,
        OutputPrice: 1.2,
        AudioInputPrice: 1,
        AudioOutputPrice: 1.8,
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
    expect(geminiSum.quota).toBe(725);

    const tinyPd = new PriceData({
      prices: {InputPrice: 0.0002, OutputPrice: 0.0002},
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
        estimatedPromptTokens: 1,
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
      quotaPerUnit: 500_000,
    });
    // Built-in `web_search_preview:gpt-4o*` = $25/1K -> 1 call = $0.025 = 12,500 quota
    expect(searchPreviewSurcharge.surchargeQuota.toNumber()).toBe(12_500);

    oc.applyCommittedOptionMapEntries({
      'tool_price_setting.prices': JSON.stringify({my_paid_fn: 10}), // $0.01/call = 5,000 quota
    });
    const perRequest = new PriceData({
      modelPrice: 0.02, // 10,000 quota
    });
    const fixedToolSum = calculateTextQuotaSummary({
      billingModelName: 'gpt-4o',
      priceData: perRequest,
      usage: {prompt_tokens: 10, completion_tokens: 10, total_tokens: 20},
      estimatePromptTokens: 10,
      finalRequestRelayFormat: RELAY_FORMAT_OPENAI,
      channelType: ChannelType.OpenAI,
      isResponsesMode: false,
      builtInToolCounts: {my_paid_fn: 1},
      optionCenter: oc,
    });
    expect(fixedToolSum.quota).toBe(15_000);
  });

  it('preserves a zero input price and settles cached and output tokens at independent USD prices', () => {
    const optionCenter = new OptionCenter();
    const priceData = new PriceData({
      prices: {InputPrice: 0, CachedInputPrice: 0.25, OutputPrice: 1.75},
    });
    for (const unit of [500_000, 1_000_000]) {
      optionCenter.applyCommittedOptionMapEntries({QuotaPerUnit: String(unit)});
      const result = calculateTextQuotaSummary({
        optionCenter,
        priceData,
        billingModelName: 'direct',
        usage: {
          prompt_tokens: 800_000,
          completion_tokens: 200_000,
          total_tokens: 1_000_000,
          prompt_tokens_details: {cached_tokens: 400_000},
        },
        estimatePromptTokens: 800_000,
        finalRequestRelayFormat: RELAY_FORMAT_OPENAI,
        channelType: ChannelType.OpenAI,
        isResponsesMode: false,
      });
      expect(result.quota / unit).toBe(0.45);
    }
  });

  it('counts a batch of images once for provider totals and charges each delivered image for fixed prices', () => {
    const optionCenter = new OptionCenter();
    const usage = extractImageResponseUsage(
      {
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          input_tokens_details: {
            image_tokens: 60,
            cached_tokens: 30,
            cached_tokens_details: {image_tokens: 10},
          },
        },
      },
      0,
    );
    const request = {
      usage,
      optionCenter,
      chargedImageCount: 3,
      tieredSnapshot: null,
    };
    const priceData = new PriceData({
      prices: {
        InputPrice: 2,
        ImageInputPrice: 4,
        OutputPrice: 6,
        CachedInputPrice: 0,
      },
    });
    // 20 uncached text, 50 uncached image, 30 cached and 20 output tokens.
    expect(calculateImageSettlementQuota({...request, priceData}).quota).toBe(
      180,
    );
    expect(
      calculateImageSettlementQuota({
        ...request,
        priceData: new PriceData({modelPrice: 0.04}),
      }).quota,
    ).toBe(60_000);
  });

  it('counts video outputs once for both direct pricing and task usage expressions', () => {
    const optionCenter = new OptionCenter();
    const plan = resolveTaskPricingPlan({
      optionCenter,
      driverKey: 'video',
      clientModel: 'sora-2',
      mappedModel: 'sora-2',
    });
    const request = {usageFacts: {count: 3}, quotaPerUnit: 500_000};
    expect(computeTaskQuota({...request, plan}).quota).toBe(450_000);
    expect(
      computeTaskQuota({
        ...request,
        plan: {
          sourceLevel: 'driver_client_model',
          exprString: 'u("count") * 0.3',
          baseUsd: 0,
        },
      }).quota,
    ).toBe(450_000);
  });

  it('merges user buckets in BatchUpdateManager and throttles multi-channel notifications', async () => {
    const pglite = new PGlite();
    const db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    try {
      const insertedUser = await insertUser(db, {
        username: 'batchu',
        passwordHash: 'pw',
        displayName: 'Batch User',
        email: 'batchu@example.com',
      });
      const userId = insertedUser!.id;

      // 1. BatchUpdateManager saturates buckets and merges user updates into 1 row write
      const batchMgr = new BatchUpdateManager({
        db,
        enabled: true,
        intervalSeconds: 60,
      });
      batchMgr.addRecord(BatchUpdateType.UsedQuota, userId, 15_000);
      batchMgr.addRecord(BatchUpdateType.RequestCount, userId, 1);
      batchMgr.addRecord(BatchUpdateType.RequestCount, userId, 1);
      await batchMgr.dispose();

      const [afterBatch] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId));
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
            type: 'channel_update',
            title: 'Channel update',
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
      expect(outboundRequests[1]!.url).toContain('Channel%20update');
      // Verify Gotify priority
      expect(JSON.parse(outboundRequests[2]!.bodyText).priority).toBe(8);

      // Verify `NOTIFY_LIMIT_COUNT = 2` within 10 minutes
      nowMs += 15 * 60 * 1000;
      expect(
        await notifySvc.checkNotificationLimit(userId, 'channel_update'),
      ).toBe(true);
      expect(
        await notifySvc.checkNotificationLimit(userId, 'channel_update'),
      ).toBe(true);
      expect(
        await notifySvc.checkNotificationLimit(userId, 'channel_update'),
      ).toBe(false); // 3rd blocked!
    } finally {
      await pglite.close();
    }
  });
});
