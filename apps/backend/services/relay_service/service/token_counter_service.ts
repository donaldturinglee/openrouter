import {
  FILE_TYPE_AUDIO,
  FILE_TYPE_FILE,
  FILE_TYPE_IMAGE,
  FILE_TYPE_VIDEO,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_REALTIME,
  TOKEN_TYPE_TEXT_NUMBER,
  isUrlFileSource,
  type FileMeta,
  type FileSource,
  type FileType,
  type RelayFormat,
  type TokenCountMeta,
} from '@openrouter/relaykit';
import {count, imageNeedsSize, imageTokens} from '@openrouter/tokenkit';

import {RelayMode, type RelayModeValue} from '../domain/relay_mode.js';

export const FLAT_AUDIO_TOKENS = 256;
export const FLAT_VIDEO_TOKENS = 8192;
export const FLAT_FILE_TOKENS = 4096;

export interface HostTokenCounterConfig {
  readonly countToken: boolean;
  readonly getMediaToken: boolean;
  readonly getMediaTokenNotStream: boolean;
  readonly fetchFn?: typeof fetch;
}

export interface CountRequestTokenInput {
  readonly model: string;
  readonly relayFormat: RelayFormat;
  readonly relayMode?: RelayModeValue;
  readonly isStream: boolean;
  readonly meta: TokenCountMeta | null | undefined;
  readonly audioDurationSeconds?: readonly number[];
}

/**
 * Probes pixel dimensions (`width`, `height`) from PNG, GIF, JPEG, WebP, and HEIF/HEIC binary headers
 * without decoding full pixel buffers (`new-api/service/image.go`).
 */
export function probeImageDimensions(
  buf: Uint8Array,
): {width: number; height: number} | null {
  if (buf.length < 10) {
    return null;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + 4-byte len + "IHDR" + uint32BE width + uint32BE height
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
    };
  }

  // GIF87a / GIF89a: "GIF8" + ("7a" | "9a") + uint16LE width + uint16LE height
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return {
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
    };
  }

  // JPEG: FF D8 ... SOF markers (C0..C3, C5..C7, C9..CB, CD..CF)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) {
        break;
      }
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) {
        break;
      }
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > buf.length) {
        break;
      }
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        return {
          height: view.getUint16(offset + 3, false),
          width: view.getUint16(offset + 5, false),
        };
      }
      offset += segLen;
    }
    return null;
  }

  // WebP: "RIFF" <size> "WEBP"
  if (
    buf.length >= 30 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const chunk = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
    if (chunk === 'VP8X') {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return {width: w, height: h};
    }
    if (
      chunk === 'VP8 ' &&
      buf[23] === 0x9d &&
      buf[24] === 0x01 &&
      buf[25] === 0x2a
    ) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const b0 = buf[21]!;
      const b1 = buf[22]!;
      const b2 = buf[23]!;
      const b3 = buf[24]!;
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      };
    }
  }

  // HEIF / HEIC: scan for `ispe` box (`69 73 70 65` + 4-byte version/flags + uint32BE width + uint32BE height)
  if (
    buf.length >= 28 &&
    buf[4] === 0x66 &&
    buf[5] === 0x74 &&
    buf[6] === 0x79 &&
    buf[7] === 0x70
  ) {
    for (let i = 12; i + 16 <= buf.length; i += 1) {
      if (
        buf[i] === 0x69 &&
        buf[i + 1] === 0x73 &&
        buf[i + 2] === 0x70 &&
        buf[i + 3] === 0x65
      ) {
        const boxSize = view.getUint32(i - 4, false);
        if (boxSize >= 20 && i + 16 <= buf.length) {
          return {
            width: view.getUint32(i + 8, false),
            height: view.getUint32(i + 12, false),
          };
        }
      }
    }
  }

  return null;
}

function detectFileTypeFromMimeOrSniff(
  mimeType: string | undefined,
  bytes?: Uint8Array,
): FileType {
  if (mimeType) {
    const lower = mimeType.toLowerCase();
    if (lower.startsWith('image/')) {
      return FILE_TYPE_IMAGE;
    }
    if (lower.startsWith('audio/')) {
      return FILE_TYPE_AUDIO;
    }
    if (lower.startsWith('video/')) {
      return FILE_TYPE_VIDEO;
    }
    if (lower !== 'application/octet-stream') {
      return FILE_TYPE_FILE;
    }
  }
  if (bytes && probeImageDimensions(bytes)) {
    return FILE_TYPE_IMAGE;
  }
  return FILE_TYPE_FILE;
}

/** Rounds half away from zero (`new-api/common/quota_math.go:QuotaRound`). */
function roundHalfAwayFromZero(x: number): number {
  if (!Number.isFinite(x) || x === 0) {
    return 0;
  }
  return x > 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

async function loadFileSourceBytes(
  source: FileSource,
  fetchFn: typeof fetch,
): Promise<{bytes: Uint8Array; mimeType: string}> {
  if (source.base64Data) {
    return {
      bytes: Buffer.from(source.base64Data, 'base64'),
      mimeType: source.mimeType ?? '',
    };
  }
  if (!source.url) {
    throw new Error('file source is empty');
  }
  const resp = await fetchFn(source.url, {method: 'GET', redirect: 'manual'});
  if (!resp.ok) {
    throw new Error(`failed to fetch media URL: HTTP ${resp.status}`);
  }
  const arr = await resp.arrayBuffer();
  return {
    bytes: new Uint8Array(arr),
    mimeType: (resp.headers.get('content-type') ?? '').split(';')[0]!.trim(),
  };
}

/**
 * Counts prompt tokens for a protocol-parsed request (`new-api/service/token_counter.go:CountRequestToken`).
 * Always runs regardless of `CountToken` (used directly by utility endpoints like `/v1/messages/count_tokens`).
 */
export async function countRequestToken(
  input: CountRequestTokenInput,
  config: HostTokenCounterConfig,
): Promise<number> {
  const {model, relayFormat, relayMode, isStream, meta} = input;
  if (!meta) {
    throw new Error('token count meta is nil');
  }
  if (relayFormat === RELAY_FORMAT_OPENAI_REALTIME) {
    return 0;
  }

  if (
    relayMode === RelayMode.AudioTranscription ||
    relayMode === RelayMode.AudioTranslation
  ) {
    let whisperTokens = 0;
    for (const rawDur of input.audioDurationSeconds ?? []) {
      const clamped = Math.max(0, Number.isFinite(rawDur) ? rawDur : 0);
      whisperTokens += roundHalfAwayFromZero((Math.ceil(clamped) / 60) * 1000);
    }
    return whisperTokens;
  }

  let total = 0;
  if (meta.tokenType === TOKEN_TYPE_TEXT_NUMBER) {
    // Unicode codepoint count (`utf8.RuneCountInString`), NOT UTF-16 code units!
    total += Array.from(meta.combineText).length;
  } else {
    total += count(model, meta.combineText);
  }

  // OpenAI chat framing overhead (`+8*tools + 3*messages + 3*names + 3`) applies ONLY to `RelayFormatOpenAI`
  if (relayFormat === RELAY_FORMAT_OPENAI) {
    total += meta.toolsCount * 8;
    total += meta.messagesCount * 3;
    total += meta.nameCount * 3;
    total += 3;
  }

  const fetchFn = config.fetchFn ?? fetch;
  let shouldFetchFiles = true;
  if (relayFormat === RELAY_FORMAT_GEMINI) {
    shouldFetchFiles = false;
  }
  if (!config.getMediaToken) {
    shouldFetchFiles = false;
  }
  if (!config.getMediaTokenNotStream && !isStream) {
    shouldFetchFiles = false;
  }

  const loadedBytesCache = new WeakMap<FileMeta, Uint8Array>();

  // Pass 1: resolve unknown `fileType` or remote URL media when `shouldFetchFiles` is enabled
  for (const file of meta.files) {
    if (!file.source) {
      continue;
    }
    if (
      file.fileType === '' ||
      (isUrlFileSource(file.source) && shouldFetchFiles)
    ) {
      try {
        const loaded = await loadFileSourceBytes(file.source, fetchFn);
        loadedBytesCache.set(file, loaded.bytes);
        if (file.fileType === '') {
          file.fileType = detectFileTypeFromMimeOrSniff(
            loaded.mimeType,
            loaded.bytes,
          );
        }
      } catch (err) {
        if (shouldFetchFiles) {
          throw err;
        }
        continue;
      }
    }
  }

  // Pass 2: per-attachment token calculation
  const measureImages =
    config.getMediaToken && (isStream || config.getMediaTokenNotStream);

  for (const file of meta.files) {
    switch (file.fileType) {
      case FILE_TYPE_IMAGE: {
        const detail = file.detail ?? '';
        if (!measureImages || !imageNeedsSize(model, detail) || !file.source) {
          total += imageTokens(model, {detail});
          break;
        }
        if (isUrlFileSource(file.source) && !shouldFetchFiles) {
          total += imageTokens(model, {detail});
          break;
        }
        let bytes = loadedBytesCache.get(file);
        if (!bytes) {
          try {
            const loaded = await loadFileSourceBytes(file.source, fetchFn);
            bytes = loaded.bytes;
          } catch {
            bytes = undefined;
          }
        }
        const dims = bytes ? probeImageDimensions(bytes) : null;
        total += imageTokens(model, {
          width: dims?.width ?? 0,
          height: dims?.height ?? 0,
          detail,
        });
        break;
      }
      case FILE_TYPE_AUDIO:
        total += FLAT_AUDIO_TOKENS;
        break;
      case FILE_TYPE_VIDEO:
        total += FLAT_VIDEO_TOKENS;
        break;
      case FILE_TYPE_FILE:
      default:
        total += FLAT_FILE_TOKENS;
        break;
    }
  }

  return total;
}

/**
 * Estimates prompt tokens for relay pre-consumption (`new-api/service/token_counter.go:EstimateRequestToken`).
 * Immediately returns `0` when `CountToken` is turned off.
 */
export async function estimateRequestToken(
  input: CountRequestTokenInput,
  config: HostTokenCounterConfig,
): Promise<number> {
  if (!config.countToken) {
    return 0;
  }
  return countRequestToken(input, config);
}
