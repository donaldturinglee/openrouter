import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  resolveBillingModelName,
  resolveModelPricing,
} from './pricing_engine.js';
import {
  describeTokenTiers,
  exprUsesFixedPricing,
  type TokenRates,
} from './tiered_expr_runtime.js';

export type CacheWriteMode = 'none' | 'standard' | 'claude_ttl' | 'openai_ttl';

/** USD per million tokens. Missing fields have no separately configured price. */
interface ModelRates {
  input?: number;
  output?: number;
  cached_input?: number;
  write?: number;
  extended_write?: number;
}
export type ModelTokenPricing =
  | {kind: 'unconfigured' | 'per_request' | 'dynamic'}
  | {
      kind: 'tokens';
      cache_write_mode: CacheWriteMode;
      rates: ModelRates;
      long_context?: {above: number; rates: ModelRates};
    };

function describeTiers(
  model: string,
  rates: TokenRates,
  long?: {above: number; rates: TokenRates},
): ModelTokenPricing {
  const mode: CacheWriteMode =
    rates.cc1h !== undefined || long?.rates.cc1h !== undefined
      ? 'claude_ttl'
      : rates.cc12h !== undefined || long?.rates.cc12h !== undefined
        ? 'openai_ttl'
        : rates.cc === undefined && long?.rates.cc === undefined
          ? 'none'
          : model.toLowerCase().includes('claude')
            ? 'claude_ttl'
            : 'standard';
  const display = (r: TokenRates): ModelRates => ({
    input: r.p,
    output: r.c,
    cached_input: r.cr,
    write: r.cc,
    extended_write: mode === 'claude_ttl' ? r.cc1h : r.cc12h,
  });
  return {
    kind: 'tokens',
    cache_write_mode: mode,
    rates: display(rates),
    ...(long
      ? {long_context: {above: long.above, rates: display(long.rates)}}
      : {}),
  };
}

export function describeModelTokenPricing(
  model: string,
  options: OptionCenter,
): ModelTokenPricing {
  const name = resolveBillingModelName(model, options);
  const pricing = resolveModelPricing(name, options);
  if (pricing.mode === 'unconfigured') return {kind: 'unconfigured'};
  if (pricing.mode === 'fixed_price') return {kind: 'per_request'};
  if (pricing.mode === 'tiered_expr') {
    try {
      if (exprUsesFixedPricing(pricing.expr)) return {kind: 'per_request'};
      const tiers = describeTokenTiers(pricing.expr);
      if (tiers) return describeTiers(name, tiers.rates, tiers.long);
    } catch {
      // Invalid custom expressions must not break the management list.
    }
    return {kind: 'dynamic'};
  }
  const p = pricing.prices;
  return describeTiers(name, {
    p: p.InputPrice,
    c: p.OutputPrice,
    cr: p.CachedInputPrice,
    cc: p.CacheWritePrice,
    cc1h: p.CacheWrite1hPrice,
    cc12h: p.CacheWrite12hPrice,
  });
}
