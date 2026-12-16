import {Decimal} from 'decimal.js';
import type {TokenPrices} from '../../system_service/service/default_pricing.js';

/** Per-request USD or independent USD prices per million tokens, frozen at dispatch. */
export class PriceData {
  readonly freeModel: boolean;
  readonly modelPrice: number;
  readonly usePrice: boolean;
  readonly prices: Readonly<TokenPrices>;

  constructor({
    modelPrice,
    prices = {},
  }: {modelPrice?: number; prices?: TokenPrices} = {}) {
    this.modelPrice = modelPrice ?? -1;
    this.usePrice = modelPrice !== undefined;
    this.prices = Object.freeze({...prices});
    const configured = Object.values(prices);
    this.freeModel = this.usePrice
      ? modelPrice === 0
      : configured.length > 0 && configured.every((price) => price === 0);
  }

  /** Counts must be disjoint. A missing specialty rate uses its base price, including a base of zero. */
  quotaForTokens(usage: TokenCounts, quotaPerUnit: number): Decimal {
    const p = this.prices;
    const input = p.InputPrice ?? 0;
    const write = p.CacheWritePrice ?? input;
    const cost = new Decimal(usage.input)
      .mul(input)
      .add(new Decimal(usage.output).mul(p.OutputPrice ?? input))
      .add(new Decimal(usage.cachedInput ?? 0).mul(p.CachedInputPrice ?? input))
      .add(new Decimal(usage.write ?? 0).mul(write))
      .add(new Decimal(usage.write1h ?? 0).mul(p.CacheWrite1hPrice ?? write))
      .add(new Decimal(usage.write12h ?? 0).mul(p.CacheWrite12hPrice ?? write))
      .add(new Decimal(usage.imageInput ?? 0).mul(p.ImageInputPrice ?? input))
      .add(new Decimal(usage.audioInput ?? 0).mul(p.AudioInputPrice ?? input))
      .add(
        new Decimal(usage.audioOutput ?? 0).mul(p.AudioOutputPrice ?? input),
      );
    return cost.mul(quotaPerUnit).div(1_000_000);
  }
}

interface TokenCounts {
  input: number;
  output: number;
  cachedInput?: number;
  write?: number;
  write1h?: number;
  write12h?: number;
  imageInput?: number;
  audioInput?: number;
  audioOutput?: number;
}
