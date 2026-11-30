import {
  FAMILY_CLAUDE,
  FAMILY_CLAUDE47,
  FAMILY_GEMINI,
  FAMILY_OPENAI,
  FAMILY_UNKNOWN,
  modelFamily,
  type Family,
} from './family.js';

interface LexicalWeights {
  readonly word: number;
  readonly number: number;
  readonly cjk: number;
  readonly symbol: number;
  readonly mathSymbol: number;
  readonly urlDelim: number;
  readonly atSign: number;
  readonly emoji: number;
  readonly newline: number;
  readonly space: number;
}

const FAMILY_WEIGHTS: Readonly<Record<Family, LexicalWeights>> = {
  [FAMILY_GEMINI]: {
    word: 0.89,
    number: 2.42,
    cjk: 0.93,
    symbol: 0.65,
    mathSymbol: 1.05,
    urlDelim: 1.3,
    atSign: 2.5,
    emoji: 1.08,
    newline: 1.28,
    space: 0,
  },
  [FAMILY_CLAUDE]: {
    word: 1.24,
    number: 1.53,
    cjk: 1.38,
    symbol: 0.66,
    mathSymbol: 4.52,
    urlDelim: 0.74,
    atSign: 2.82,
    emoji: 2.6,
    newline: 1.19,
    space: 0.14,
  },
  [FAMILY_CLAUDE47]: {
    word: 1.52,
    number: 1.77,
    cjk: 1.4,
    symbol: 0.89,
    mathSymbol: 4.52,
    urlDelim: 1.45,
    atSign: 2.82,
    emoji: 2.6,
    newline: 1.38,
    space: 0.21,
  },
  [FAMILY_OPENAI]: {
    word: 0.75,
    number: 1.86,
    cjk: 0.96,
    symbol: 0.6,
    mathSymbol: 2.68,
    urlDelim: 0.77,
    atSign: 2.0,
    emoji: 2.12,
    newline: 0.95,
    space: 0.17,
  },
  [FAMILY_UNKNOWN]: {
    word: 1.02,
    number: 1.55,
    cjk: 0.85,
    symbol: 0.4,
    mathSymbol: 2.68,
    urlDelim: 1.0,
    atSign: 2.0,
    emoji: 2.12,
    newline: 0.5,
    space: 0.42,
  },
};

const RE_WHITESPACE = /^\p{White_Space}$/u;
const RE_HAN = /^\p{Script=Han}$/u;
const RE_LETTER = /^\p{L}$/u;
const RE_NUMBER = /^\p{N}$/u;

const MATH_SYMBOL_SET = new Set<number>(
  Array.from(
    '∑∫∂√∞≤≥≠≈±×÷∈∉∋∌⊂⊃⊆⊇∪∩∧∨¬∀∃∄∅∆∇∝∟∠∡∢°′″‴⁺⁻⁼⁽⁾ⁿ₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎²³¹⁴⁵⁶⁷⁸⁹⁰',
    (ch) => ch.codePointAt(0)!,
  ),
);

const URL_DELIM_SET = new Set<number>(
  Array.from('/:?&=;#%', (ch) => ch.codePointAt(0)!),
);

function isUnicodeSpace(ch: string, cp: number): boolean {
  if (cp < 0x80) {
    return cp === 0x20 || (cp >= 0x09 && cp <= 0x0d);
  }
  return RE_WHITESPACE.test(ch);
}

function isCjk(ch: string, cp: number): boolean {
  if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7a3)) {
    return true;
  }
  if (cp < 0x2e80) {
    return false;
  }
  return RE_HAN.test(ch);
}

function isEmoji(cp: number): boolean {
  return (
    (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    (cp >= 0x2600 && cp <= 0x26ff) ||
    (cp >= 0x2700 && cp <= 0x27bf) ||
    (cp >= 0x1fa00 && cp <= 0x1faff)
  );
}

function isUnicodeLetter(ch: string, cp: number): boolean {
  if (cp < 0x80) {
    return (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
  }
  return RE_LETTER.test(ch);
}

function isUnicodeNumber(ch: string, cp: number): boolean {
  if (cp < 0x80) {
    return cp >= 0x30 && cp <= 0x39;
  }
  return RE_NUMBER.test(ch);
}

function isMathSymbol(cp: number): boolean {
  return (
    MATH_SYMBOL_SET.has(cp) ||
    (cp >= 0x2200 && cp <= 0x22ff) ||
    (cp >= 0x2a00 && cp <= 0x2aff) ||
    (cp >= 0x1d400 && cp <= 0x1d7ff)
  );
}

type RunState = 0 | 1 | 2; // 0 = none, 1 = latin, 2 = number

/**
 * Fast 10-feature Unicode lexical token estimator for a specific `Family`
 * (`new-api/tokenkit.EstimateFamily`, calibrated to 2.9%–5.3% MAE).
 */
export function estimateFamily(family: Family | string, text: string): number {
  if (text === '') {
    return 0;
  }
  const w =
    (FAMILY_WEIGHTS as Record<string, LexicalWeights | undefined>)[family] ??
    FAMILY_WEIGHTS[FAMILY_UNKNOWN];

  let current: RunState = 0;
  let total = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;

    if (isUnicodeSpace(ch, cp)) {
      current = 0;
      if (cp === 0x0a || cp === 0x09) {
        total += w.newline;
      } else {
        total += w.space;
      }
      continue;
    }

    if (isCjk(ch, cp)) {
      current = 0;
      total += w.cjk;
      continue;
    }

    if (isEmoji(cp)) {
      current = 0;
      total += w.emoji;
      continue;
    }

    const isNum = isUnicodeNumber(ch, cp);
    if (isNum || isUnicodeLetter(ch, cp)) {
      const next: RunState = isNum ? 2 : 1;
      if (current !== next) {
        total += next === 2 ? w.number : w.word;
        current = next;
      }
      continue;
    }

    current = 0;
    if (isMathSymbol(cp)) {
      total += w.mathSymbol;
    } else if (cp === 0x40) {
      total += w.atSign;
    } else if (URL_DELIM_SET.has(cp)) {
      total += w.urlDelim;
    } else {
      total += w.symbol;
    }
  }

  return Math.ceil(total);
}

/** Fast 10-feature Unicode lexical token estimator resolved by model name (`new-api/tokenkit.Estimate`). */
export function estimate(model: string, text: string): number {
  if (text === '') {
    return 0;
  }
  return estimateFamily(modelFamily(model), text);
}
