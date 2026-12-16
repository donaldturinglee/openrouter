import {describe, expect, it} from 'vitest';

import {BUILTIN_BILLING_EXPR} from '../../services/system_service/service/default_pricing.js';
import {
  SMOKE_TEST_SAMPLE_REQUESTS,
  SMOKE_TEST_TOKEN_VECTORS,
  convertExprCostToQuotaChecked,
  evaluateTieredExpr,
  resolveAutoExcludedTokenParams,
  smokeTestTieredExpr,
} from '../../services/billing_service/service/tiered_expr_runtime.js';

describe('Phase 7 unit: billing expressions and token accounting', () => {
  it('uses the long context price only above 272k input tokens', () => {
    const expr = BUILTIN_BILLING_EXPR['gpt-6-luna']!;
    for (const [len, input, read, write] of [
      [272000, 0.1, 0.01, 0.125],
      [272001, 0.2, 0.02, 0.25],
    ] as const) {
      const usage = resolveAutoExcludedTokenParams(expr, {
        promptTokens: len,
        completionTokens: 0,
        cacheReadTokens: 100,
        cacheCreationTokens: 40,
        isClaudeSemantic: false,
      });
      const result = evaluateTieredExpr(expr, usage);
      expect(result.rawCost).toBeCloseTo(
        (len - 140) * input + 100 * read + 40 * write,
        6,
      );
    }
  });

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
    expect(() => smokeTestTieredExpr('fixed(0)')).not.toThrow();
    expect(() =>
      smokeTestTieredExpr('tier("img", fixed(0.04)) * image_count'),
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

  it('uses explicit per-image prices for request conditions', () => {
    const expr =
      'param("quality") == "hd" ? fixed(0.08) * image_count : fixed(0.04) * image_count';
    const result = evaluateTieredExpr(
      expr,
      {p: 0, c: 0, len: 0, image_count: 3},
      Date.now(),
      {body: {quality: 'hd'}},
    );
    expect(result.billingUnit).toBe('request');
    expect(result.rawCost).toBeCloseTo(240_000);
    expect(() =>
      smokeTestTieredExpr('fixed(0.04) * (param("quality") == "hd" ? 2 : 1)'),
    ).toThrow(/fixed\(\)/);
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

  it('counts extended writes once at the base write price when the expression omits them', () => {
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
    expect(rolled12h.cc).toBe(300);
    expect(
      evaluateTieredExpr(exprWith12h, split12h).rawCost -
        evaluateTieredExpr(exprWithout12h, rolled12h).rawCost,
    ).toBeCloseTo(1250);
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
    expect(claudeRolled.cc).toBe(300);
    expect(
      evaluateTieredExpr(claudeSplitExpr, claudeSplit).rawCost -
        evaluateTieredExpr(claudeRolledExpr, claudeRolled).rawCost,
    ).toBeCloseTo(225);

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
      mode: 'token',
    });
    expect(tokenQuota.quota).toBe(250_000);

    const taskQuota = convertExprCostToQuotaChecked({
      rawCost: 0.5, // $0.50 USD directly
      quotaPerUnit: 500_000,
      mode: 'task_usd',
    });
    expect(taskQuota.quota).toBe(250_000);
  });
});
