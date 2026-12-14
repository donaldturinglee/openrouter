/** Pure ES2024 utility helpers for `@openrouter/relaykit` without host or Node runtime globals. */

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table: number[] = Array.from({length: 128}, () => -1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  // Support URL-safe base64 characters as well.
  table['-'.charCodeAt(0)] = 62;
  table['_'.charCodeAt(0)] = 63;
  return table;
})();

/** Decodes a base64 string into bytes, returning `null` if malformed. */
export function decodeBase64Bytes(raw: string): Uint8Array | null {
  const cleaned = raw.replace(/\s+/g, '');
  if (cleaned === '') {
    return new Uint8Array(0);
  }
  let end = cleaned.length;
  let pad = 0;
  if (cleaned.endsWith('==')) {
    pad = 2;
    end -= 2;
  } else if (cleaned.endsWith('=')) {
    pad = 1;
    end -= 1;
  }
  if ((end + pad) % 4 === 1) {
    return null;
  }

  const outLen = Math.floor((end * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  let acc = 0;
  let bits = 0;

  for (let i = 0; i < end; i += 1) {
    const code = cleaned.charCodeAt(i);
    const val = code < 128 ? BASE64_LOOKUP[code]! : -1;
    if (val < 0) {
      return null;
    }
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx] = (acc >> bits) & 0xff;
      outIdx += 1;
    }
  }

  return out;
}

/** Encodes raw bytes into standard padded Base64. */
export function encodeBase64Bytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;

    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += hasB1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += hasB2 ? BASE64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

/** Encodes a UTF-8 JavaScript string into bytes. */
export function encodeUtf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (cp <= 0x7f) {
      bytes.push(cp);
    } else if (cp <= 0x7ff) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      bytes.push(
        0xe0 | (cp >> 12),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/** Strictly decodes UTF-8 bytes into a string, returning `null` if invalid UTF-8 (`utf8.Valid`). */
export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 <= 0x7f) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= bytes.length) {
        return null;
      }
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) {
        return null;
      }
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      i += 2;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= bytes.length) {
        return null;
      }
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return null;
      }
      if (b0 === 0xe0 && b1 < 0xa0) {
        return null;
      }
      if (b0 === 0xed && b1 >= 0xa0) {
        return null;
      }
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
      );
      i += 3;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= bytes.length) {
        return null;
      }
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if (
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b3 & 0xc0) !== 0x80
      ) {
        return null;
      }
      if (b0 === 0xf0 && b1 < 0x90) {
        return null;
      }
      if (b0 === 0xf4 && b1 >= 0x90) {
        return null;
      }
      const cp =
        ((b0 & 0x07) << 18) |
        ((b1 & 0x3f) << 12) |
        ((b2 & 0x3f) << 6) |
        (b3 & 0x3f);
      const adjusted = cp - 0x10000;
      out += String.fromCharCode(
        0xd800 + (adjusted >> 10),
        0xdc00 + (adjusted & 0x3ff),
      );
      i += 4;
      continue;
    }
    return null;
  }
  return out;
}

/** Strips parameters (`; charset=...`) and lowercases a MIME type string. */
export function normalizeMimeType(mimeType: string | undefined): string {
  if (!mimeType) {
    return '';
  }
  const semi = mimeType.indexOf(';');
  const bare = (semi === -1 ? mimeType : mimeType.slice(0, semi))
    .trim()
    .toLowerCase();
  if (bare === 'image/jpg') {
    return 'image/jpeg';
  }
  return bare;
}

/** Returns true when `mimeType` is `text/*` or `application/json` (`relaymedia.IsTextMimeType`). */
export function isTextMimeType(mimeType: string | undefined): boolean {
  const media = normalizeMimeType(mimeType);
  return media.startsWith('text/') || media === 'application/json';
}

/** Decodes base64-encoded UTF-8 text attachments inside `relaykit` (`relaymedia.DecodeText`). */
export function decodeBase64Text(base64Data: string): string | null {
  const bytes = decodeBase64Bytes(base64Data.trim());
  if (!bytes) {
    return null;
  }
  return decodeUtf8Strict(bytes);
}

/** Generates a 32-character lowercase hex identifier matching Go UUID hex normalization. */
export function generateHexId(): string {
  let out = '';
  for (let i = 0; i < 32; i += 1) {
    const nibble = Math.floor(Math.random() * 16);
    out += nibble.toString(16);
  }
  return out;
}

/** Returns the current Unix timestamp in integer seconds. */
export function unixNowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Type guard checking for a non-null, non-array plain object. */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** Deep-clones JSON-compatible values without depending on DOM/Node `structuredClone`. */
export function deepCloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepCloneValue(item)) as unknown as T;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepCloneValue(v);
  }
  return out as T;
}

/** Counts Unicode code points (runes) in `text`. */
export function runeLength(text: string): number {
  return Array.from(text).length;
}

/** Slices `text` by Unicode code point indices `[startRune, endRune)`. */
export function runeSlice(
  text: string,
  startRune: number,
  endRune?: number,
): string {
  const runes = Array.from(text);
  return runes.slice(startRune, endRune).join('');
}

/** Converts a UTF-8 byte offset within `text` to its Unicode code point (rune) index. */
export function utf8ByteOffsetToRuneIndex(
  text: string,
  byteOffset: number,
): number {
  if (byteOffset <= 0) {
    return 0;
  }
  let bytesSeen = 0;
  let runeIdx = 0;
  for (const ch of text) {
    if (bytesSeen >= byteOffset) {
      return runeIdx;
    }
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) {
      bytesSeen += 1;
    } else if (cp <= 0x7ff) {
      bytesSeen += 2;
    } else if (cp <= 0xffff) {
      bytesSeen += 3;
    } else {
      bytesSeen += 4;
    }
    runeIdx += 1;
  }
  return runeIdx;
}
