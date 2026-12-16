import {describe, expect, it} from 'vitest';
import {describeModelTokenPricing} from '../../services/billing_service/service/model_token_pricing.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';

describe('model management token prices', () => {
  it('uses configured prices without a channel and keeps zero distinct from missing', () => {
    const options = new OptionCenter();
    expect(
      describeModelTokenPricing('claude-sonnet-4-5-20250929', options),
    ).toEqual({
      kind: 'tokens',
      cache_write_mode: 'claude_ttl',
      rates: {
        input: 3,
        output: 15,
        cached_input: 0.3,
        write: 3.75,
        extended_write: 6,
      },
    });
    expect(describeModelTokenPricing('gpt-4o', options)).toEqual({
      kind: 'tokens',
      cache_write_mode: 'none',
      rates: {input: 2.5, output: 10, cached_input: 1.25},
    });
    options.applyCommittedOptionMapEntries({
      QuotaPerUnit: '1000000',
      InputPrice: '{"demo":0.125}',
      OutputPrice: '{"demo":0.25}',
      CachedInputPrice: '{"demo":0}',
      CacheWritePrice: '{"demo":0.15625}',
    });
    expect(describeModelTokenPricing('demo', options)).toEqual({
      kind: 'tokens',
      cache_write_mode: 'standard',
      rates: {input: 0.125, output: 0.25, cached_input: 0, write: 0.15625},
    });
  });

  it('uses the catalog rate for standard writes and the 12h rate for OpenAI', () => {
    const options = new OptionCenter();
    expect(describeModelTokenPricing('gpt-5.6-sol', options)).toMatchObject({
      kind: 'tokens',
      cache_write_mode: 'openai_ttl',
      rates: {write: 6.25, extended_write: 12.5},
    });
    expect(describeModelTokenPricing('gpt-6-luna', options)).toEqual({
      kind: 'tokens',
      cache_write_mode: 'openai_ttl',
      rates: {
        input: 0.1,
        output: 0.5,
        cached_input: 0.01,
        write: 0.125,
        extended_write: 0.25,
      },
      long_context: {
        above: 272000,
        rates: {
          input: 0.2,
          output: 0.75,
          cached_input: 0.02,
          write: 0.25,
          extended_write: 0.5,
        },
      },
    });
  });

  it.each([
    ['len <= 200000', false],
    ['200000 < len', true],
    ['len >= 200001', true],
    ['200001 > len', false],
  ])(
    'respects the exact short/long boundary in %s and explicit write prices',
    (condition, reverse) => {
      const options = new OptionCenter();
      const short = 'tier("short", 2*p + 5*c + cr * 0 + 4*cc + 7*cc1h)';
      const long = 'tier("long", 3*p + 6*c + cr * 1 + 8*cc + 11*cc1h)';
      options.applyCommittedOptionMapEntries({
        'billing_setting.billing_mode': JSON.stringify({custom: 'tiered_expr'}),
        'billing_setting.billing_expr': JSON.stringify({
          custom: `v1: ${condition} ? ${reverse ? long : short} : ${reverse ? short : long}`,
        }),
      });
      expect(describeModelTokenPricing('custom', options)).toEqual({
        kind: 'tokens',
        cache_write_mode: 'claude_ttl',
        rates: {
          input: 2,
          output: 5,
          cached_input: 0,
          write: 4,
          extended_write: 7,
        },
        long_context: {
          above: 200000,
          rates: {
            input: 3,
            output: 6,
            cached_input: 1,
            write: 8,
            extended_write: 11,
          },
        },
      });
    },
  );

  it('does not invent context ranges or token costs for other pricing rules', () => {
    const options = new OptionCenter();
    expect(describeModelTokenPricing('deepseek-v4-pro', options)).toEqual({
      kind: 'dynamic',
    });
    expect(describeModelTokenPricing('sora-2', options)).toEqual({
      kind: 'per_request',
    });
    expect(describeModelTokenPricing('deepseek-search', options)).toEqual({
      kind: 'per_request',
    });
    expect(describeModelTokenPricing('model-without-a-price', options)).toEqual(
      {kind: 'unconfigured'},
    );
    options.applyCommittedOptionMapEntries({
      'billing_setting.billing_mode': JSON.stringify({
        nonlinear: 'tiered_expr',
        multi: 'tiered_expr',
      }),
      'billing_setting.billing_expr': JSON.stringify({
        nonlinear: 'p * p',
        multi: 'len <= 100 ? p : len <= 200 ? 2*p : 3*p',
      }),
    });
    expect(describeModelTokenPricing('nonlinear', options)).toEqual({
      kind: 'dynamic',
    });
    expect(describeModelTokenPricing('multi', options)).toEqual({
      kind: 'dynamic',
    });
  });
});
