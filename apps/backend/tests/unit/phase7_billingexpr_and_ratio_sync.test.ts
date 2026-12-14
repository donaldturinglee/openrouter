import {describe, expect, it} from 'vitest';

import {BUILTIN_BILLING_EXPR} from '../../services/system_service/service/default_ratios.js';
import {
  formatWaffoCurrencyAmount,
  resolveTopUpCreditQuota,
  validatePaymentRedirectUrl,
} from '../../services/billing_service/service/monetization_service.js';
import {parseUpstreamPricingPayload} from '../../services/billing_service/service/ratio_sync_service.js';
import {
  SMOKE_TEST_SAMPLE_REQUESTS,
  SMOKE_TEST_TOKEN_VECTORS,
  convertExprCostToQuotaChecked,
  evaluateTieredExpr,
  resolveAutoExcludedTokenParams,
  smokeTestTieredExpr,
} from '../../services/billing_service/service/tiered_expr_runtime.js';

describe('Phase 7 unit: billingexpr AST, auto-exclusion, requestRulePatcher, and 4-format ratio_sync', () => {
  it('supports v1: prefix, rejects unknown versions and reserved _trace/_trace_int identifiers', () => {
    const out = evaluateTieredExpr('v1: tier("std", p * 2 + c * 8)', {
      p: 1000,
      c: 500,
      len: 1000,
    });
    expect(out.matchedTier).toBe('std');
    expect(out.rawCost).toBe(6000);

    expect(() => smokeTestTieredExpr('v2: tier("std", p * 2 + c * 8)')).toThrow(
      /Unsupported billing expression version/,
    );

    expect(() => smokeTestTieredExpr('_trace(1, 2, 0)')).toThrow(
      /Reserved identifier "_trace"/,
    );
    expect(() => smokeTestTieredExpr('p * _trace_int(1, 2, 0)')).toThrow(
      /Reserved identifier "_trace_int"/,
    );
  });

  it('rejects invalid fixed() leaves and forbidden factors even inside dead branches on pre-optimization AST', () => {
    // Valid fixed() leaves: fixed(0), image_count factor, request-rule ternary factor
    expect(() => smokeTestTieredExpr('fixed(0)')).not.toThrow();
    expect(() =>
      smokeTestTieredExpr(
        'tier("img", fixed(0.04)) * image_count * (param("quality") == "hd" ? 2 : 1) * (param("size") == "1024x1792" ? 1.5 : 1)',
      ),
    ).not.toThrow();

    // Negative or non-literal fixed() argument
    expect(() => smokeTestTieredExpr('fixed(-0.01)')).toThrow(
      /fixed\(amount\)/,
    );
    expect(() => smokeTestTieredExpr('fixed(p)')).toThrow(/fixed\(amount\)/);

    // Forbidden factors (raw numeric factor, token variable, addition)
    expect(() => smokeTestTieredExpr('fixed(0.04) * 2')).toThrow(/fixed\(\)/);
    expect(() => smokeTestTieredExpr('fixed(0.04) * p')).toThrow(/fixed\(\)/);
    expect(() => smokeTestTieredExpr('fixed(0.04) + 1')).toThrow(/fixed\(\)/);
    expect(() =>
      smokeTestTieredExpr('fixed(0.04) * (p > 100 ? 2 : 1)'),
    ).toThrow(/fixed\(\)/);

    // Dead branch MUST still be rejected on pre-optimization AST (`ROADMAP.md:304, 328`)
    expect(() =>
      smokeTestTieredExpr('0 == 1 ? fixed(0.04) * p : fixed(0.04)'),
    ).toThrow(/fixed\(\)/);
    expect(() => smokeTestTieredExpr('false ? fixed(0.04) : p * 5')).toThrow(
      /fixed\(\)/,
    );
  });

  it('rewrites request-probe rule ternaries and records every detected rule, matched or not', () => {
    const expr =
      '(tier("image", fixed(0.04)) * image_count) * (param("quality") == "hd" ? 2 : 1) * (has(header("X-Tier"), "vip") ? 0.5 : 1)';

    const matchedFirst = evaluateTieredExpr(
      expr,
      {p: 0, c: 0, len: 0, image_count: 3},
      Date.now(),
      {
        body: {quality: 'hd', size: '1024x1024'},
        headers: {'x-tier': 'standard'},
      },
    );
    // $0.04 * 3 * 2 * 1 = $0.24 -> rawCost = 240,000
    expect(matchedFirst.billingUnit).toBe('request');
    expect(matchedFirst.rawCost).toBeCloseTo(240_000, 6);
    expect(matchedFirst.requestRules).toEqual([
      {condition: 'param("quality") == "hd"', factor: 2, matched: true},
      {condition: 'has(header("X-Tier"), "vip")', factor: 0.5, matched: false},
    ]);
  });

  it('switches peak/off-peak tiers by timezone and falls back to UTC on invalid timezone', () => {
    const dsExpr = BUILTIN_BILLING_EXPR['deepseek-v4-pro']!;
    // Wednesday 2026-05-06 02:30:00 UTC == 10:30:00 Asia/Shanghai (Peak: Mon-Fri 09:00-12:00 / 14:00-18:00)
    const peakUtcMs = Date.UTC(2026, 4, 6, 2, 30, 0);
    const peakOut = evaluateTieredExpr(
      dsExpr,
      {p: 1000, c: 500, cr: 0, len: 1000},
      peakUtcMs,
    );
    expect(peakOut.matchedTier).toBe('peak');

    // Wednesday 2026-05-06 04:30:00 UTC == 12:30:00 Asia/Shanghai (Lunch off-peak!)
    const offPeakUtcMs = Date.UTC(2026, 4, 6, 4, 30, 0);
    const offPeakOut = evaluateTieredExpr(
      dsExpr,
      {p: 1000, c: 500, cr: 0, len: 1000},
      offPeakUtcMs,
    );
    expect(offPeakOut.matchedTier).toBe('off_peak');
    expect(peakOut.rawCost).toBeCloseTo(offPeakOut.rawCost * 2, 6);

    // Invalid timezone falls back to UTC cleanly
    const invalidTzOut = evaluateTieredExpr(
      'hour("Invalid/Timezone") == 4 ? 10 : 20',
      {p: 0, c: 0, len: 0},
      offPeakUtcMs,
    );
    expect(invalidTzOut.rawCost).toBe(10);
  });

  it('performs OpenAI & Anthropic AST auto-exclusion (cc12h at 2x, cc1h at 1.6x, unreduced len, and img_cr double subtraction)', () => {
    // 1. OpenAI: cc12h split when referenced vs rolled back into cc at 2x when unreferenced
    const exprWith12h = 'p * 10 + cr * 1 + cc * 12.5 + cc12h * 25 + c * 50';
    const exprWithout12h = 'p * 10 + cr * 1 + cc * 12.5 + c * 50';

    const split12h = resolveAutoExcludedTokenParams(exprWith12h, {
      isClaudeSemantic: false,
      promptTokens: 1000,
      completionTokens: 200,
      cacheReadTokens: 200,
      cacheCreationTokens: 300,
      cacheCreation12hTokens: 100,
    });
    expect(split12h.len).toBe(1000); // Never reduced!
    expect(split12h.p).toBe(500); // 1000 - 200 - 300
    expect(split12h.cr).toBe(200);
    expect(split12h.cc).toBe(200); // 300 - 100
    expect(split12h.cc12h).toBe(100);

    const rolled12h = resolveAutoExcludedTokenParams(exprWithout12h, {
      isClaudeSemantic: false,
      promptTokens: 1000,
      completionTokens: 200,
      cacheReadTokens: 200,
      cacheCreationTokens: 300,
      cacheCreation12hTokens: 100,
    });
    expect(rolled12h.p).toBe(500);
    expect(rolled12h.cc).toBe(400); // 200 + 100 * 2x = 400!
    expect(evaluateTieredExpr(exprWith12h, split12h).rawCost).toBeCloseTo(
      evaluateTieredExpr(exprWithout12h, rolled12h).rawCost,
      6,
    );

    // 2. Anthropic: exclusive input_tokens, len = input + cr + cc + cc1h, cc1h rolled back at 1.6x when unreferenced
    const claudeSplitExpr = 'p * 3 + cr * 0.3 + cc * 3.75 + cc1h * 6 + c * 15';
    const claudeRolledExpr = 'p * 3 + cr * 0.3 + cc * 3.75 + c * 15';
    const claudeBaseOnlyExpr = 'p * 3 + c * 15';

    const claudeSplit = resolveAutoExcludedTokenParams(claudeSplitExpr, {
      isClaudeSemantic: true,
      promptTokens: 500,
      completionTokens: 100,
      cacheReadTokens: 200,
      cacheCreationTokens: 300,
      cacheCreation5mTokens: 200,
      cacheCreation1hTokens: 100,
    });
    expect(claudeSplit.len).toBe(1000); // 500 + 200 + 200 + 100
    expect(claudeSplit.p).toBe(500);
    expect(claudeSplit.cc).toBe(200);
    expect(claudeSplit.cc1h).toBe(100);

    const claudeRolled = resolveAutoExcludedTokenParams(claudeRolledExpr, {
      isClaudeSemantic: true,
      promptTokens: 500,
      completionTokens: 100,
      cacheReadTokens: 200,
      cacheCreationTokens: 300,
      cacheCreation5mTokens: 200,
      cacheCreation1hTokens: 100,
    });
    expect(claudeRolled.cc).toBeCloseTo(360, 6); // 200 + 100 * 1.6 = 360
    expect(
      evaluateTieredExpr(claudeSplitExpr, claudeSplit).rawCost,
    ).toBeCloseTo(
      evaluateTieredExpr(claudeRolledExpr, claudeRolled).rawCost,
      6,
    );

    const claudeAllRolledToP = resolveAutoExcludedTokenParams(
      claudeBaseOnlyExpr,
      {
        isClaudeSemantic: true,
        promptTokens: 500,
        completionTokens: 100,
        cacheReadTokens: 200,
        cacheCreationTokens: 300,
        cacheCreation5mTokens: 200,
        cacheCreation1hTokens: 100,
      },
    );
    expect(claudeAllRolledToP.p).toBe(1000); // 500 + 200 + 300

    // 3. Non-Claude `img_cr` subset consistency double-subtraction from BOTH `cr` and `img`, and fallback on inconsistency
    const imgExpr = BUILTIN_BILLING_EXPR['gpt-image-2']!;
    const consistentImg = resolveAutoExcludedTokenParams(imgExpr, {
      isClaudeSemantic: false,
      promptTokens: 1000,
      completionTokens: 50,
      cacheReadTokens: 300,
      imageInputTokens: 400,
      cachedImageInputTokens: 100,
    });
    expect(consistentImg.img_cr).toBe(100);
    expect(consistentImg.cr).toBe(200); // 300 - 100
    expect(consistentImg.img).toBe(300); // 400 - 100
    expect(consistentImg.p).toBe(400); // 1000 - (200 + 300 + 100) = 400

    // Inconsistent (`img_cr > img`, e.g. img not reported): falls back to aggregate `cr`
    const inconsistentImg = resolveAutoExcludedTokenParams(imgExpr, {
      isClaudeSemantic: false,
      promptTokens: 1000,
      completionTokens: 50,
      cacheReadTokens: 300,
      imageInputTokens: 50,
      cachedImageInputTokens: 100,
    });
    expect(inconsistentImg.img_cr).toBe(0);
    expect(inconsistentImg.cr).toBe(300);
    expect(inconsistentImg.img).toBe(50);
    expect(inconsistentImg.p).toBe(650);
  });

  it('runs 7 smoke vectors x 2 sample requests across every built-in billing expression and verifies both quota unit conversions', () => {
    expect(SMOKE_TEST_TOKEN_VECTORS).toHaveLength(7);
    expect(SMOKE_TEST_SAMPLE_REQUESTS).toHaveLength(2);
    for (const expr of Object.values(BUILTIN_BILLING_EXPR)) {
      expect(() => smokeTestTieredExpr(expr)).not.toThrow();
    }

    // Token/HTTP conversion divides by 1,000,000; task_usd conversion outputs USD directly
    const tokenQuota = convertExprCostToQuotaChecked({
      rawCost: 500_000, // $0.50 per 1M -> $0.50 total
      quotaPerUnit: 500_000,
      groupRatio: 1,
      mode: 'token',
    });
    expect(tokenQuota.quota).toBe(250_000);

    const taskQuota = convertExprCostToQuotaChecked({
      rawCost: 0.5, // $0.50 USD directly
      quotaPerUnit: 500_000,
      groupRatio: 1,
      mode: 'task_usd',
    });
    expect(taskQuota.quota).toBe(250_000);
  });

  it('parses all 4 upstream pricing formats, selects cheapest non-zero models.dev provider, flags 37.5/1.0 low confidence, and verifies gateway helpers', () => {
    const qpu = 500_000;

    // 1. `/api/ratio_config` with low-confidence 37.5 & 1.0
    const rc = parseUpstreamPricingPayload(
      {
        data: {
          model_ratio: {'gpt-4o': 1.25, 'unconfigured-x': 37.5},
          completion_ratio: {'gpt-4o': 4, 'unconfigured-x': 1.0},
        },
      },
      '/api/ratio_config',
      qpu,
    );
    expect(rc.format).toBe('ratio_config');
    expect(rc.models.get('gpt-4o')?.low_confidence).toBe(false);
    expect(rc.models.get('unconfigured-x')?.low_confidence).toBe(true);

    // 2. `/api/pricing`
    const pr = parseUpstreamPricingPayload(
      {
        data: [
          {
            model_name: 'claude-sonnet-4-5',
            quota_type: 0,
            model_ratio: 1.5,
            completion_ratio: 5,
            cache_ratio: 0.1,
          },
          {
            model_name: 'dall-e-3',
            quota_type: 1,
            model_price: 0.04,
          },
        ],
      },
      '/api/pricing',
      qpu,
    );
    expect(pr.format).toBe('pricing');
    expect(pr.models.get('claude-sonnet-4-5')?.cache_ratio).toBe(0.1);
    expect(pr.models.get('dall-e-3')?.model_price).toBe(0.04);

    // 3. OpenRouter `/v1/models`
    const orModels = parseUpstreamPricingPayload(
      {
        data: [
          {
            id: 'openai/gpt-4o',
            pricing: {
              prompt: '0.0000025',
              completion: '0.00001',
              input_cache_read: '0.00000125',
            },
          },
        ],
      },
      '/v1/models',
      qpu,
    );
    expect(orModels.format).toBe('openrouter_models');
    expect(orModels.models.get('openai/gpt-4o')?.model_ratio).toBe(1.25);
    expect(orModels.models.get('openai/gpt-4o')?.completion_ratio).toBe(4);
    expect(orModels.models.get('openai/gpt-4o')?.cache_ratio).toBe(0.5);

    // 4. `models.dev` `/api.json` -> takes cheapest non-zero provider!
    const md = parseUpstreamPricingPayload(
      {
        expensive_provider: {
          models: {
            'deepseek-v3': {
              id: 'deepseek-v3',
              cost: {input: 1.0, output: 2.0},
            },
          },
        },
        zero_free_provider: {
          models: {
            'deepseek-v3': {
              id: 'deepseek-v3',
              cost: {input: 0, output: 0},
            },
          },
        },
        cheapest_paid_provider: {
          models: {
            'deepseek-v3': {
              id: 'deepseek-v3',
              cost: {input: 0.2, output: 0.8},
            },
          },
        },
      },
      '/api.json',
      qpu,
    );
    expect(md.format).toBe('models_dev');
    expect(md.models.get('deepseek-v3')?.provider).toBe(
      'cheapest_paid_provider',
    );
    expect(md.models.get('deepseek-v3')?.model_ratio).toBe(0.1); // $0.20 / 1M * 500,000 / 1M = 0.1
    expect(md.models.get('deepseek-v3')?.completion_ratio).toBe(4);

    // Gateway crediting unit helpers & Waffo zero-decimal formatting
    expect(formatWaffoCurrencyAmount(1234.56, 'JPY')).toBe('1235');
    expect(formatWaffoCurrencyAmount(12.3, 'USD')).toBe('12.30');
    expect(formatWaffoCurrencyAmount(5.5, 'KWD')).toBe('5.500');

    expect(
      resolveTopUpCreditQuota(
        {paymentMethod: 'creem', amount: 2_500_000, money: 5},
        500_000,
      ),
    ).toBe(2_500_000); // Raw quota NOT multiplied by 500,000!
    expect(
      resolveTopUpCreditQuota(
        {paymentMethod: 'stripe', amount: 10, money: 10},
        500_000,
      ),
    ).toBe(5_000_000);

    expect(
      validatePaymentRedirectUrl('/wallet?ok=1', 'https://api.example.com'),
    ).toBe('https://api.example.com/wallet?ok=1');
    expect(() =>
      validatePaymentRedirectUrl(
        'https://evil.attacker.test/steal',
        'https://api.example.com',
      ),
    ).toThrow(/origin must match ServerAddress/);
  });
});
