import {
  FAMILY_CLAUDE,
  FAMILY_CLAUDE47,
  FAMILY_GEMINI,
  FAMILY_OPENAI,
  FAMILY_UNKNOWN,
  modelFamily,
  modelVersion,
} from './family.js';

/** Image dimensions and detail level supplied to `imageTokens` (`new-api/tokenkit/image.go`). */
export interface ImageSpec {
  readonly width?: number;
  readonly height?: number;
  readonly detail?: string;
}

export const UNKNOWN_IMAGE_SIDE = 1024;
export const MAX_IMAGE_SIDE = 65535;
export const MAX_IMAGE_PATCHES = 30000;
export const UNKNOWN_FAMILY_IMAGE_TOKENS = 520;

function ceilDiv(a: number, b: number): number {
  return Math.floor((a + b - 1) / b);
}

/** Banker's rounding (round half to even), matching Go `math.RoundToEven`. */
function roundToEven(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) {
    return floor;
  }
  if (diff > 0.5) {
    return floor + 1;
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

function fitWithin(w: number, h: number, limit: number): [number, number] {
  if (w <= limit && h <= limit) {
    return [w, h];
  }
  if (w >= h) {
    return [limit, Math.max(Math.trunc((h * limit) / w), 1)];
  }
  return [Math.max(Math.trunc((w * limit) / h), 1), limit];
}

function shrinkShortSide(
  w: number,
  h: number,
  limit: number,
): [number, number] {
  if (Math.min(w, h) <= limit) {
    return [w, h];
  }
  if (w <= h) {
    return [limit, Math.max(Math.trunc((h * limit) / w), 1)];
  }
  return [Math.max(Math.trunc((w * limit) / h), 1), limit];
}

interface OpenAIImageRule {
  readonly baseTokens?: number;
  readonly tileTokens?: number;
  readonly lowDetail?: boolean;
  readonly multiplier?: number;
  readonly maxSide?: number;
  readonly shortSide?: number;
  readonly budget?: number;
}

function normalizeOpenAIDetail(
  detail: string | undefined,
): 'low' | 'high' | 'original' | 'auto' {
  const lower = (detail ?? '').toLowerCase();
  if (lower === 'low' || lower === 'high' || lower === 'original') {
    return lower;
  }
  return 'auto';
}

function openAIImageRuleFor(
  model: string,
  detailRaw: string | undefined,
): OpenAIImageRule {
  const lower = model.toLowerCase();
  const detail = normalizeOpenAIDetail(detailRaw);
  const {major, minor, ok: isGpt} = modelVersion(lower, 'gpt-');

  if (isGpt && major >= 6) {
    if (detail === 'low') {
      return {multiplier: 1.2, maxSide: 512};
    }
    if (detail === 'high') {
      return {multiplier: 1.2, maxSide: 2048, budget: 2500};
    }
    return {multiplier: 1.2};
  }

  if (isGpt && major === 5 && minor >= 5) {
    if (detail === 'low') {
      return {multiplier: 1.2, maxSide: 512};
    }
    if (detail === 'high') {
      return {multiplier: 1.2, maxSide: 2048, shortSide: 768};
    }
    if (minor === 5) {
      return {multiplier: 1.2, maxSide: 6000, budget: 10000};
    }
    return {multiplier: 1.2};
  }

  if (isGpt && major === 5 && minor === 4) {
    if (detail === 'low') {
      return {multiplier: 1.2, maxSide: 2048, budget: 6144};
    }
    if (detail === 'original') {
      return {multiplier: 1.2, maxSide: 6000, budget: 10000};
    }
    return {multiplier: 1.2, maxSide: 2048, budget: 2500};
  }

  if (isGpt && major === 5 && minor >= 2) {
    return {multiplier: 1.2, maxSide: 2048, budget: 6144};
  }

  if (isGpt && major === 5 && minor === 0 && lower.includes('nano')) {
    return {multiplier: 1.5, budget: 1536};
  }

  if (isGpt && major === 5 && minor === 0 && lower.includes('mini')) {
    return {multiplier: 1.2, budget: 1536};
  }

  if (isGpt && major === 5) {
    return {baseTokens: 70, tileTokens: 140, lowDetail: detail === 'low'};
  }

  if (isGpt && major === 4 && minor === 1 && lower.includes('mini')) {
    return {multiplier: 1.62, maxSide: 2048, budget: 6144};
  }

  if (isGpt && major === 4 && minor === 1 && lower.includes('nano')) {
    return {multiplier: 2.46, budget: 1536};
  }

  if (lower.includes('4o-mini')) {
    return {baseTokens: 2833, tileTokens: 5667, lowDetail: detail === 'low'};
  }

  if (lower.includes('o4-mini')) {
    return {multiplier: 1.72, budget: 1536};
  }

  if (!isGpt && (lower.includes('o1') || lower.includes('o3'))) {
    return {baseTokens: 75, tileTokens: 150, lowDetail: detail === 'low'};
  }

  return {baseTokens: 85, tileTokens: 170, lowDetail: detail === 'low'};
}

function evalOpenAIImageRule(
  rule: OpenAIImageRule,
  width: number,
  height: number,
): number {
  let w = width;
  let h = height;

  if (rule.tileTokens && rule.tileTokens > 0) {
    const base = rule.baseTokens ?? 0;
    if (rule.lowDetail) {
      return base;
    }
    [w, h] = fitWithin(w, h, 2048);
    [w, h] = shrinkShortSide(w, h, 768);
    return base + rule.tileTokens * ceilDiv(w, 512) * ceilDiv(h, 512);
  }

  if (rule.maxSide && rule.maxSide > 0) {
    [w, h] = fitWithin(w, h, rule.maxSide);
  }

  let patches = ceilDiv(w, 32) * ceilDiv(h, 32);
  const short = Math.min(w, h);
  const long = Math.max(w, h);

  if (rule.shortSide && rule.shortSide > 0 && short > rule.shortSide) {
    patches =
      ceilDiv(rule.shortSide, 32) * ceilDiv(long * rule.shortSide, short * 32);
  }

  if (rule.budget && rule.budget > 0 && patches > rule.budget) {
    let shrink = Math.sqrt((32 * 32 * rule.budget) / (w * h));
    const scaledW = (w * shrink) / 32;
    const scaledH = (h * shrink) / 32;
    shrink *= Math.min(
      Math.floor(scaledW) / scaledW,
      Math.floor(scaledH) / scaledH,
    );
    w = Math.max(Math.trunc(w * shrink), 1);
    h = Math.max(Math.trunc(h * shrink), 1);
    patches = ceilDiv(w, 32) * ceilDiv(h, 32);
  }

  patches = Math.min(patches, MAX_IMAGE_PATCHES);
  // Match Go's `float64(float32(r.multiplier))` IEEE-754 single-precision multiplier exactly.
  const f32Multiplier = Math.fround(rule.multiplier ?? 1);
  return Math.ceil(patches * f32Multiplier);
}

function claudeImageFits(
  w: number,
  h: number,
  maxEdge: number,
  maxTokens: number,
): boolean {
  const patchesW = ceilDiv(w, 28);
  const patchesH = ceilDiv(h, 28);
  return (
    patchesW * 28 <= maxEdge &&
    patchesH * 28 <= maxEdge &&
    patchesW * patchesH <= maxTokens
  );
}

function claudeResizedSize(
  width: number,
  height: number,
  maxEdge: number,
  maxTokens: number,
): [number, number] {
  if (claudeImageFits(width, height, maxEdge, maxTokens)) {
    return [width, height];
  }
  if (height > width) {
    const [rh, rw] = claudeResizedSize(height, width, maxEdge, maxTokens);
    return [rw, rh];
  }

  const aspectRatio = width / height;
  let lo = 1;
  let hi = width;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const short = Math.max(roundToEven(mid / aspectRatio), 1);
    if (claudeImageFits(mid, short, maxEdge, maxTokens)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return [lo, Math.max(roundToEven(lo / aspectRatio), 1)];
}

function geminiUsesMediaResolution(model: string): boolean {
  const {major, ok} = modelVersion(model.toLowerCase(), 'gemini-');
  return !ok || major >= 3;
}

function geminiMediaResolutionTokens(detail: string | undefined): number {
  const lower = (detail ?? '').toLowerCase();
  const prefix = 'media_resolution_';
  if (!lower.startsWith(prefix)) {
    return 1120;
  }
  const level = lower.slice(prefix.length);
  switch (level) {
    case 'low':
      return 280;
    case 'medium':
      return 560;
    case 'ultra_high':
      return 2240;
    default:
      return 1120;
  }
}

function geminiTileImageTokens(w: number, h: number): number {
  if (w <= 384 && h <= 384) {
    return 258;
  }
  const tile = Math.min(
    Math.max(Math.trunc((Math.min(w, h) * 2) / 3), 256),
    768,
  );
  const tiles = Math.min(ceilDiv(w, tile) * ceilDiv(h, tile), 12);
  return (tiles + 1) * 258;
}

/**
 * Computes prompt tokens for an image attachment under `model`, enforcing anti-spoofing caps
 * (`maxImageSide=65535`, `maxImagePatches=30000`, and `520` flat tokens for unknown families).
 */
export function imageTokens(model: string, img: ImageSpec = {}): number {
  let w = img.width ?? 0;
  let h = img.height ?? 0;
  if (w <= 0 || h <= 0) {
    w = UNKNOWN_IMAGE_SIDE;
    h = UNKNOWN_IMAGE_SIDE;
  }
  if (w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) {
    [w, h] = fitWithin(w, h, MAX_IMAGE_SIDE);
  }

  switch (modelFamily(model)) {
    case FAMILY_OPENAI:
      return evalOpenAIImageRule(openAIImageRuleFor(model, img.detail), w, h);
    case FAMILY_CLAUDE: {
      const [rw, rh] = claudeResizedSize(w, h, 1568, 1568);
      return ceilDiv(rw, 28) * ceilDiv(rh, 28) + 4;
    }
    case FAMILY_CLAUDE47: {
      const [rw, rh] = claudeResizedSize(w, h, 2576, 4784);
      return ceilDiv(rw, 28) * ceilDiv(rh, 28) + 3;
    }
    case FAMILY_GEMINI:
      return geminiUsesMediaResolution(model)
        ? geminiMediaResolutionTokens(img.detail)
        : geminiTileImageTokens(w, h);
    case FAMILY_UNKNOWN:
    default:
      return UNKNOWN_FAMILY_IMAGE_TOKENS;
  }
}

/**
 * Reports whether `imageTokens` depends on the actual pixel dimensions of an image
 * (`new-api/tokenkit.ImageNeedsSize`).
 */
export function imageNeedsSize(model: string, detail = ''): boolean {
  switch (modelFamily(model)) {
    case FAMILY_OPENAI: {
      const rule = openAIImageRuleFor(model, detail);
      return !rule.tileTokens || rule.tileTokens === 0 || !rule.lowDetail;
    }
    case FAMILY_CLAUDE:
    case FAMILY_CLAUDE47:
      return true;
    case FAMILY_GEMINI:
      return !geminiUsesMediaResolution(model);
    case FAMILY_UNKNOWN:
    default:
      return false;
  }
}
