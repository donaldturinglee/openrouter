import {Tiktoken} from 'js-tiktoken/lite';
import cl100kBase from 'js-tiktoken/ranks/cl100k_base';
import o200kBase from 'js-tiktoken/ranks/o200k_base';
import {describe, expect, it} from 'vitest';

import {
  FAMILY_CLAUDE,
  FAMILY_CLAUDE47,
  FAMILY_GEMINI,
  FAMILY_OPENAI,
  FAMILY_UNKNOWN,
  count,
  estimate,
  estimateFamily,
  imageNeedsSize,
  imageTokens,
  modelFamily,
  type Family,
} from '../src/index.js';

describe('@openrouter/tokenkit', () => {
  it('classifies model families identically to new-api tokenkit.ModelFamily', () => {
    const cases: ReadonlyArray<readonly [string, Family]> = [
      ['claude-3-5-sonnet-20240620', FAMILY_CLAUDE],
      ['claude-sonnet-4-20250514', FAMILY_CLAUDE],
      ['claude-sonnet-4-5-20250929', FAMILY_CLAUDE],
      ['claude-haiku-4-5', FAMILY_CLAUDE],
      ['claude-sonnet-4-6', FAMILY_CLAUDE],
      ['claude-opus-4-7', FAMILY_CLAUDE47],
      ['claude-opus-4-7@20260416', FAMILY_CLAUDE47],
      ['us.anthropic.claude-opus-4-7-v1:0', FAMILY_CLAUDE47],
      ['claude-sonnet-5', FAMILY_CLAUDE47],
      ['claude-fable-5-1', FAMILY_CLAUDE47],
      ['Claude-Opus-5-5', FAMILY_CLAUDE47],
      ['claude-mythos-preview', FAMILY_CLAUDE47],
      ['gemini-3.7-flash', FAMILY_GEMINI],
      ['gpt-5.6-sol', FAMILY_OPENAI],
      ['gpt-6-astra', FAMILY_OPENAI],
      ['o3-mini', FAMILY_OPENAI],
      ['deepseek-v4', FAMILY_UNKNOWN],
    ];

    for (const [model, expected] of cases) {
      expect(modelFamily(model), model).toBe(expected);
    }
  });

  it('uses distinct per-family lexical estimator weights', () => {
    const text =
      'func main() {\n\tfmt.Println("统计 token", 42)\n}\nSee https://example.com/a?b=1';
    expect(estimateFamily(FAMILY_CLAUDE, text)).not.toBe(
      estimateFamily(FAMILY_CLAUDE47, text),
    );
    expect(estimate('claude-haiku-4-5', text)).toBe(
      estimateFamily(FAMILY_CLAUDE, text),
    );
    expect(estimate('claude-sonnet-5', text)).toBe(
      estimateFamily(FAMILY_CLAUDE47, text),
    );
    expect(estimate('deepseek-v4', text)).toBe(
      estimateFamily(FAMILY_UNKNOWN, text),
    );
    expect(estimateFamily('other', text)).toBe(
      estimateFamily(FAMILY_UNKNOWN, text),
    );
    expect(estimate('claude-sonnet-5', '')).toBe(0);
  });

  it('counts OpenAI models via cl100k_base/o200k_base BPE and slices 1024-byte non-numeric runs linearly', () => {
    const o200kEnc = new Tiktoken(o200kBase);
    const cl100kEnc = new Tiktoken(cl100kBase);
    const text =
      '大语言模型按 token 计费；Large language models bill by token. 🙂';
    const o200k = o200kEnc.encode(text, [], []).length;
    const cl100k = cl100kEnc.encode(text, [], []).length;
    expect(o200k).not.toBe(cl100k);

    expect(count('gpt-5.6-sol', text)).toBe(o200k);
    expect(count('gpt-6-astra', text)).toBe(o200k);
    expect(count('gpt-4o-mini', text)).toBe(o200k);
    expect(count('gpt-4', text)).toBe(cl100k);
    expect(count('gpt-3.5-turbo', text)).toBe(cl100k);
    expect(count('claude-sonnet-5', text)).toBe(
      estimate('claude-sonnet-5', text),
    );

    const ordinary =
      'func main() {\n\tfmt.Println("统计 token，按模型计费。", 42)\n}\n| a | b |\n|---|---|\n'.repeat(
        40,
      );
    expect(count('gpt-5.6-sol', ordinary)).toBe(
      o200kEnc.encode(ordinary, [], []).length,
    );

    // Deterministic CJK run > 1024 bytes (~1800 UTF-8 bytes), long ASCII word, long spaces, long symbols
    let seed = 12345;
    let cjk = '';
    for (let i = 0; i < 600; i += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      cjk += String.fromCodePoint(0x4e00 + (seed % (0x9fa5 - 0x4e00)));
    }
    for (const sample of [
      cjk,
      'token'.repeat(320),
      `a${' '.repeat(1600)}b`,
      '='.repeat(1600),
    ]) {
      const exact = o200kEnc.encode(sample, [], []).length;
      const got = count('gpt-5.6-sol', sample);
      expect(Math.abs(got - exact) / exact).toBeLessThanOrEqual(0.005);
    }

    // Verify linear O(N) performance on 50,000-byte separator-free runs
    const t0 = Date.now();
    const hugeCount = count('gpt-5.6-sol', '='.repeat(50_000));
    expect(hugeCount).toBeGreaterThan(700);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('matches upstream image token counts and anti-spoofing caps across all model families', () => {
    const cases: ReadonlyArray<
      readonly [string, number, number, string, number]
    > = [
      ['gpt-5.6-luna', 200, 200, '', 59],
      ['gpt-5.6-luna', 1000, 1000, '', 1229],
      ['gpt-5.6-luna', 1000, 1000, 'auto', 1229],
      ['gpt-5.6-luna', 1000, 1000, 'original', 1229],
      ['gpt-5.6-luna', 1000, 1000, 'high', 692],
      ['gpt-5.6-luna', 1000, 1000, 'low', 308],
      ['gpt-5.6-luna', 200, 200, 'high', 59],
      ['gpt-5.6-luna', 2048, 2048, '', 4916],
      ['gpt-5.6-luna', 2048, 2048, 'high', 692],
      ['gpt-5.6-luna', 3840, 2160, '', 9793],
      ['gpt-5.6-luna', 3840, 2160, 'high', 1239],
      ['gpt-5.6-luna', 3840, 2160, 'low', 173],
      ['gpt-5.6-luna', 600, 3000, '', 2144],
      ['gpt-5.6-luna', 600, 3000, 'high', 999],
      ['gpt-5.6-luna', 600, 3000, 'low', 77],
      ['gpt-5.6-luna', 8000, 500, '', 4801],
      ['gpt-5.6-luna', 8000, 500, 'high', 308],
      ['gpt-5.6-luna', 8000, 500, 'low', 20],
      ['gpt-5.6-luna', 3000, 2000, 'high', 1066],
      ['gpt-5.6-luna', 1170, 2532, 'high', 1498],
      ['gpt-5.6-luna', 1600, 1200, 'high', 922],
      ['gpt-5.5', 8000, 500, '', 2708],
      ['gpt-5.5', 3840, 2160, '', 9793],
      ['gpt-5.5', 2048, 2048, 'high', 692],
      ['gpt-6-astra', 1024, 1024, 'high', 1229],
      ['gpt-6-astra', 2048, 2048, 'high', 3001],
      ['gpt-6-astra', 3840, 2160, 'high', 2765],
      ['gpt-6-astra', 1170, 2532, 'high', 2305],
      ['gpt-6-astra', 3000, 2000, 'high', 2881],
      ['gpt-6-astra', 2048, 2048, '', 4916],
      ['gpt-6-astra', 3840, 2160, '', 9793],
      ['gpt-6-astra', 600, 3000, '', 2144],
      ['gpt-6-astra', 3840, 2160, 'low', 173],
      ['gpt-4o', 1000, 1000, '', 85 + 170 * 4],
      ['gpt-4o', 1000, 1000, 'low', 85],
      ['gpt-5.1', 200, 200, 'high', 70 + 140],
      ['claude-haiku-4-5', 200, 200, '', 68],
      ['claude-haiku-4-5', 1000, 1000, '', 1300],
      ['claude-haiku-4-5', 1092, 1092, '', 1525],
      ['claude-haiku-4-5', 1920, 1080, '', 1564],
      ['claude-haiku-4-5', 1075, 1520, '', 1555],
      ['claude-haiku-4-5', 2000, 1500, '', 1568],
      ['claude-haiku-4-5', 3840, 2160, '', 1564],
      ['claude-haiku-4-5', 4096, 512, '', 396],
      ['claude-sonnet-5', 200, 200, '', 67],
      ['claude-sonnet-5', 1000, 1000, '', 1299],
      ['claude-sonnet-5', 1092, 1092, '', 1524],
      ['claude-sonnet-5', 1920, 1080, '', 2694],
      ['claude-sonnet-5', 1075, 1520, '', 2148],
      ['claude-sonnet-5', 2000, 1500, '', 3891],
      ['claude-sonnet-5', 3840, 2160, '', 4787],
      ['claude-sonnet-5', 4096, 512, '', 1107],
      ['gemini-2.5-flash', 384, 384, '', 258],
      ['gemini-2.5-flash', 385, 385, '', 1290],
      ['gemini-2.5-flash', 769, 769, '', 1290],
      ['gemini-2.5-flash', 1536, 768, '', 1806],
      ['gemini-2.5-flash', 1537, 768, '', 2322],
      ['gemini-2.5-flash', 1920, 1080, '', 1806],
      ['gemini-2.5-flash', 2000, 2000, '', 2580],
      ['gemini-2.5-flash', 2304, 768, '', 2838],
      ['gemini-2.5-flash', 3000, 1000, '', 2838],
      ['gemini-2.5-flash', 2500, 2500, '', 3354],
      ['gemini-2.5-flash', 4000, 3000, '', 3354],
      ['gemini-3.7-flash', 1000, 1000, '', 1120],
      ['gemini-3.7-flash', 1000, 1000, 'MEDIA_RESOLUTION_LOW', 280],
      ['gemini-3.7-flash', 1000, 1000, 'media_resolution_medium', 560],
      ['gemini-3.7-flash', 3840, 2160, 'MEDIA_RESOLUTION_ULTRA_HIGH', 2240],
      ['gemini-3.7-flash', 1000, 1000, 'low', 1120],
      ['gpt-5.6-sol', 0, 0, '', 1229],
      ['claude-opus-4-7', 0, 0, '', 37 * 37 + 3],
      ['gemini-2.5-flash', -1, 0, '', 1290],
      ['deepseek-v4', 1000, 1000, '', 520],
    ];

    for (const [model, width, height, detail, want] of cases) {
      expect(
        imageTokens(model, {width, height, detail}),
        `${model} ${width}x${height} detail=${detail}`,
      ).toBe(want);
    }

    const huge = 1 << 30;
    expect(imageTokens('gpt-5.6-sol', {width: huge, height: huge})).toBe(36001);
    expect(imageTokens('claude-sonnet-4-6', {width: huge, height: huge})).toBe(
      39 * 39 + 4,
    );
    expect(imageTokens('claude-opus-5-5', {width: huge, height: huge})).toBe(
      69 * 69 + 3,
    );
    expect(imageTokens('gemini-2.5-pro', {width: huge, height: huge})).toBe(
      13 * 258,
    );

    expect(imageNeedsSize('gpt-5.6-sol', 'low')).toBe(true);
    expect(imageNeedsSize('gpt-4o', 'high')).toBe(true);
    expect(imageNeedsSize('gpt-4o', 'low')).toBe(false);
    expect(imageNeedsSize('claude-haiku-4-5', '')).toBe(true);
    expect(imageNeedsSize('gemini-2.5-flash', '')).toBe(true);
    expect(imageNeedsSize('gemini-3.7-flash', '')).toBe(false);
    expect(imageNeedsSize('deepseek-v4', '')).toBe(false);
  });
});
