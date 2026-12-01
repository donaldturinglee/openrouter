import {Decimal} from 'decimal.js';

import {
  CLAUDE_CACHE_CREATION_1H_MULTIPLIER,
  OPENAI_CACHE_CREATION_12H_MULTIPLIER,
} from './quota_math.js';

/** Resolved group ratio and optional `GroupGroupRatio` override (`new-api/types/price_data.go:GroupRatioInfo`). */
export interface GroupRatioInfo {
  groupRatio: number;
  groupSpecialRatio: number;
  hasSpecialRatio: boolean;
}

/** Returns true only when a multiplier ratio is a finite strictly-positive number (`> 0`). */
export function isValidOtherRatio(ratio: number): boolean {
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0;
}

/** Optional initial fields when constructing a `PriceData` instance. */
export interface PriceDataInit {
  freeModel?: boolean;
  modelPrice?: number;
  modelRatio?: number;
  completionRatio?: number;
  cacheRatio?: number;
  cacheCreationRatio?: number;
  cacheCreation5mRatio?: number;
  cacheCreation1hRatio?: number;
  cacheCreation12hRatio?: number;
  imageRatio?: number;
  audioRatio?: number;
  audioCompletionRatio?: number;
  usePrice?: boolean;
  quota?: number;
  quotaToPreConsume?: number;
  groupRatioInfo?: GroupRatioInfo;
}

/**
 * Encapsulated request pricing state (`new-api/types/price_data.go:PriceData`).
 * Keeps `otherRatios` private so writes strictly reject `<= 0`, `NaN`, and `±Infinity`.
 */
export class PriceData {
  freeModel: boolean;
  modelPrice: number;
  modelRatio: number;
  completionRatio: number;
  cacheRatio: number;
  cacheCreationRatio: number;
  cacheCreation5mRatio: number;
  cacheCreation1hRatio: number;
  cacheCreation12hRatio: number;
  imageRatio: number;
  audioRatio: number;
  audioCompletionRatio: number;
  usePrice: boolean;
  quota: number;
  quotaToPreConsume: number;
  groupRatioInfo: GroupRatioInfo;
  private otherRatiosInternal: Map<string, number> | null = null;

  constructor(init: PriceDataInit = {}) {
    const createRatio = init.cacheCreationRatio ?? 1;
    this.freeModel = init.freeModel ?? false;
    this.modelPrice = init.modelPrice ?? -1;
    this.modelRatio = init.modelRatio ?? 1;
    this.completionRatio = init.completionRatio ?? 1;
    this.cacheRatio = init.cacheRatio ?? 1;
    this.cacheCreationRatio = createRatio;
    this.cacheCreation5mRatio = init.cacheCreation5mRatio ?? createRatio;
    this.cacheCreation1hRatio =
      init.cacheCreation1hRatio ??
      createRatio * CLAUDE_CACHE_CREATION_1H_MULTIPLIER;
    this.cacheCreation12hRatio =
      init.cacheCreation12hRatio ??
      createRatio * OPENAI_CACHE_CREATION_12H_MULTIPLIER;
    this.imageRatio = init.imageRatio ?? 1;
    this.audioRatio = init.audioRatio ?? 1;
    this.audioCompletionRatio = init.audioCompletionRatio ?? 1;
    this.usePrice = init.usePrice ?? false;
    this.quota = init.quota ?? 0;
    this.quotaToPreConsume = init.quotaToPreConsume ?? 0;
    this.groupRatioInfo = init.groupRatioInfo ?? {
      groupRatio: 1,
      groupSpecialRatio: -1,
      hasSpecialRatio: false,
    };
  }

  /** Records a multiplier entry if and only if `ratio` is finite and `> 0`. */
  addOtherRatio(key: string, ratio: number): boolean {
    if (!key || !isValidOtherRatio(ratio)) {
      return false;
    }
    if (!this.otherRatiosInternal) {
      this.otherRatiosInternal = new Map<string, number>();
    }
    this.otherRatiosInternal.set(key, ratio);
    return true;
  }

  /** Replaces all stored multiplier ratios, ignoring invalid (`<= 0`, `NaN`, `±Infinity`) entries. */
  replaceOtherRatios(
    ratios: Readonly<Record<string, number>> | null | undefined,
  ): boolean {
    this.otherRatiosInternal = null;
    if (!ratios) {
      return false;
    }
    let added = false;
    for (const [key, ratio] of Object.entries(ratios)) {
      if (this.addOtherRatio(key, ratio)) {
        added = true;
      }
    }
    return added;
  }

  /** Reports whether `key` holds a valid positive multiplier. */
  hasOtherRatio(key: string): boolean {
    if (!this.otherRatiosInternal) {
      return false;
    }
    const ratio = this.otherRatiosInternal.get(key);
    return ratio !== undefined && isValidOtherRatio(ratio);
  }

  /** Returns a defensive copy of valid multiplier entries, or `null` when none exist. */
  otherRatios(): Record<string, number> | null {
    if (!this.otherRatiosInternal || this.otherRatiosInternal.size === 0) {
      return null;
    }
    const out: Record<string, number> = {};
    let count = 0;
    for (const [key, ratio] of this.otherRatiosInternal.entries()) {
      if (isValidOtherRatio(ratio)) {
        out[key] = ratio;
        count += 1;
      }
    }
    return count > 0 ? out : null;
  }

  /** Computes the combined floating-point product of all valid `otherRatios`. */
  otherRatioMultiplier(): number {
    if (!this.otherRatiosInternal) {
      return 1;
    }
    let multiplier = 1;
    for (const ratio of this.otherRatiosInternal.values()) {
      if (isValidOtherRatio(ratio) && ratio !== 1) {
        multiplier *= ratio;
      }
    }
    return multiplier;
  }

  /** Scales a floating-point quota value by all valid `otherRatios`. */
  applyOtherRatiosToFloat(value: number): number {
    return value * this.otherRatioMultiplier();
  }

  /** Scales a `Decimal` quota value sequentially by each valid `otherRatios` entry. */
  applyOtherRatiosToDecimal(value: Decimal): Decimal {
    if (!this.otherRatiosInternal) {
      return value;
    }
    let current = value;
    for (const ratio of this.otherRatiosInternal.values()) {
      if (isValidOtherRatio(ratio) && ratio !== 1) {
        current = current.mul(new Decimal(ratio));
      }
    }
    return current;
  }

  /** Divides out all valid `otherRatios` from a floating-point value. */
  removeOtherRatiosFromFloat(value: number): number {
    if (!this.otherRatiosInternal) {
      return value;
    }
    let current = value;
    for (const ratio of this.otherRatiosInternal.values()) {
      if (isValidOtherRatio(ratio) && ratio !== 1) {
        current /= ratio;
      }
    }
    return current;
  }

  /** Renders a human-readable diagnostic summary matching `PriceData.ToSetting()`. */
  toSetting(): string {
    return `ModelPrice: ${this.modelPrice}, ModelRatio: ${this.modelRatio}, CompletionRatio: ${this.completionRatio}, CacheRatio: ${this.cacheRatio}, GroupRatio: ${this.groupRatioInfo.groupRatio}, UsePrice: ${this.usePrice}, CacheCreationRatio: ${this.cacheCreationRatio}, CacheCreation5mRatio: ${this.cacheCreation5mRatio}, CacheCreation1hRatio: ${this.cacheCreation1hRatio}, CacheCreation12hRatio: ${this.cacheCreation12hRatio}, QuotaToPreConsume: ${this.quotaToPreConsume}, ImageRatio: ${this.imageRatio}, AudioRatio: ${this.audioRatio}, AudioCompletionRatio: ${this.audioCompletionRatio}`;
  }
}
