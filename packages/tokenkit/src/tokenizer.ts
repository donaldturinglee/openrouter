import {Tiktoken} from 'js-tiktoken/lite';
import cl100kBase from 'js-tiktoken/ranks/cl100k_base';
import o200kBase from 'js-tiktoken/ranks/o200k_base';

import {estimate} from './estimate.js';
import {FAMILY_OPENAI, modelFamily} from './family.js';

/** Maximum contiguous non-numeric UTF-8 byte run before slicing to avoid quadratic BPE blowup. */
export const MAX_RUN_BYTES = 1024;

let cachedCl100k: Tiktoken | null = null;
let cachedO200k: Tiktoken | null = null;
const cl100kSliceCache = new Map<string, number>();
const o200kSliceCache = new Map<string, number>();
const MAX_SLICE_CACHE_ENTRIES = 128;

function encodeChunkLength(
  encoder: Tiktoken,
  cache: Map<string, number>,
  chunk: string,
): number {
  if (chunk === '') {
    return 0;
  }
  const hit = cache.get(chunk);
  if (hit !== undefined) {
    return hit;
  }
  const len = encoder.encode(chunk, [], []).length;
  if (chunk.length <= MAX_RUN_BYTES * 4) {
    if (cache.size >= MAX_SLICE_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(chunk, len);
  }
  return len;
}

function getCl100kEncoder(): Tiktoken {
  if (!cachedCl100k) {
    cachedCl100k = new Tiktoken(cl100kBase);
  }
  return cachedCl100k;
}

function getO200kEncoder(): Tiktoken {
  if (!cachedO200k) {
    cachedO200k = new Tiktoken(o200kBase);
  }
  return cachedO200k;
}

/** Returns true if an OpenAI model uses legacy `cl100k_base` rather than `o200k_base` (`new-api/tokenkit/tokenizer.go`). */
export function usesCl100k(lowerModel: string): boolean {
  const stripped = lowerModel.startsWith('ft:')
    ? lowerModel.slice(3)
    : lowerModel;
  return (
    stripped === 'gpt-4' ||
    stripped.startsWith('gpt-4-') ||
    stripped.startsWith('gpt-3.5') ||
    stripped.startsWith('gpt-35')
  );
}

type RunClass = 0 | 1 | 2 | 3 | 4; // 0=none, 1=letter, 2=number, 3=space, 4=symbol

const RE_NON_ASCII_LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;
const RE_NON_ASCII_NUMBER = /^\p{N}$/u;
const RE_NON_ASCII_SPACE = /^\p{White_Space}$/u;

function runClassOf(ch: string, cp: number): RunClass {
  if (cp < 0x80) {
    if ((cp >= 0x61 && cp <= 0x7a) || (cp >= 0x41 && cp <= 0x5a)) {
      return 1;
    }
    if (cp >= 0x30 && cp <= 0x39) {
      return 2;
    }
    if (cp === 0x20 || (cp >= 0x09 && cp <= 0x0d)) {
      return 3;
    }
    return 4;
  }
  if (RE_NON_ASCII_LETTER_OR_MARK.test(ch)) {
    return 1;
  }
  if (RE_NON_ASCII_NUMBER.test(ch)) {
    return 2;
  }
  if (RE_NON_ASCII_SPACE.test(ch)) {
    return 3;
  }
  return 4;
}

function utf8ByteLength(cp: number): number {
  if (cp < 0x80) {
    return 1;
  }
  if (cp < 0x800) {
    return 2;
  }
  if (cp < 0x10000) {
    return 3;
  }
  return 4;
}

/**
 * Counts tokens for `text` under `model`:
 * - Uses BPE (`cl100k_base` / `o200k_base`) for `FamilyOpenAI`, cutting contiguous non-numeric runs
 *   at 1024 UTF-8 bytes so separator-free strings stay O(N).
 * - Delegates to `estimate(model, text)` for all non-OpenAI model families.
 */
export function count(model: string, text: string): number {
  if (text === '') {
    return 0;
  }
  const lower = model.toLowerCase();
  if (modelFamily(lower) !== FAMILY_OPENAI) {
    return estimate(lower, text);
  }

  const isCl100k = usesCl100k(lower);
  const encoder = isCl100k ? getCl100kEncoder() : getO200kEncoder();
  const sliceCache = isCl100k ? cl100kSliceCache : o200kSliceCache;

  let total = 0;
  let startUtf16 = 0;
  let utf16Pos = 0;
  let utf8Pos = 0;
  let runClass: RunClass = 0;
  let runStartUtf8 = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const cls = runClassOf(ch, cp);

    if (cls !== runClass) {
      runClass = cls;
      runStartUtf8 = utf8Pos;
    } else if (cls !== 2 && utf8Pos - runStartUtf8 >= MAX_RUN_BYTES) {
      total += encodeChunkLength(
        encoder,
        sliceCache,
        text.slice(startUtf16, utf16Pos),
      );
      startUtf16 = utf16Pos;
      runStartUtf8 = utf8Pos;
    }

    utf16Pos += ch.length;
    utf8Pos += utf8ByteLength(cp);
  }

  total += encodeChunkLength(encoder, sliceCache, text.slice(startUtf16));
  return total;
}
