import * as path from 'node:path';
import {ERROR_CODE_INVALID_REQUEST, NewApiError} from '@openrouter/relaykit';

import {
  quotaRoundStrict,
  type QuotaSysErrorLogger,
} from '../../billing_service/domain/quota_math.js';

/**
 * Pure TypeScript audio container duration parser (`ROADMAP.md:283-284`, `new-api/common/audio.go`).
 * Supports `.mp3`, `.wav`, `.flac`, `.m4a`, `.mp4`, `.ogg`, `.oga`, `.opus`, `.aiff`, `.aif`, `.aifc`, and `.aac`
 * without `ffmpeg`. Explicitly rejects `.webm` (which requires a full EBML parser) with a 400 error.
 */

const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.m4a',
  '.mp4',
  '.ogg',
  '.oga',
  '.opus',
  '.aiff',
  '.aif',
  '.aifc',
  '.aac',
]);

/** Error thrown when an unsupported `.webm` container or malformed audio file is supplied. */
export class AudioDurationParseError extends NewApiError {
  constructor(message: string) {
    super(message, {
      statusCode: 400,
      errorType: 'invalid_request_error',
      errorCode: ERROR_CODE_INVALID_REQUEST,
      skipRetry: true,
      localError: true,
    });
    this.name = 'AudioDurationParseError';
  }
}

/**
 * Converts an audio duration in seconds to billable input tokens (`ROADMAP.md:284`):
 * clamps negative durations to `0` and evaluates `QuotaRound(ceil(duration) / 60 * 1000)`
 * (**1,000 input tokens per minute**, billed downstream at `ModelRatio * GroupRatio`).
 */
export function convertAudioDurationToTokens(
  durationSeconds: number,
  onSysError?: QuotaSysErrorLogger,
): number {
  const clamped = Math.max(
    0,
    Number.isFinite(durationSeconds) ? durationSeconds : 0,
  );
  return quotaRoundStrict((Math.ceil(clamped) / 60) * 1000, onSysError);
}

function skipId3v2Header(buf: Uint8Array): number {
  if (
    buf.length >= 10 &&
    buf[0] === 0x49 && // 'I'
    buf[1] === 0x44 && // 'D'
    buf[2] === 0x33 // '3'
  ) {
    const flags = buf[5]!;
    // Synchsafe 28-bit integer
    const size =
      ((buf[6]! & 0x7f) << 21) |
      ((buf[7]! & 0x7f) << 14) |
      ((buf[8]! & 0x7f) << 7) |
      (buf[9]! & 0x7f);
    const footer = (flags & 0x10) !== 0 ? 10 : 0;
    const next = 10 + size + footer;
    return next <= buf.length ? next : buf.length;
  }
  return 0;
}

function readAscii(buf: Uint8Array, offset: number, length: number): string {
  if (offset + length > buf.length) {
    return '';
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(buf[offset + i]!);
  }
  return out;
}

/** Decodes an 80-bit IEEE 754 extended-precision float used in AIFF/AIFC `COMM` chunks. */
function readIeee80Extended(buf: Uint8Array, offset: number): number {
  if (offset + 10 > buf.length) {
    return 0;
  }
  const view = new DataView(buf.buffer, buf.byteOffset + offset, 10);
  const signAndExp = view.getUint16(0, false);
  const sign = (signAndExp & 0x8000) !== 0 ? -1 : 1;
  const exponent = signAndExp & 0x7fff;
  const hiMantissa = view.getUint32(2, false);
  const loMantissa = view.getUint32(6, false);

  if (exponent === 0 && hiMantissa === 0 && loMantissa === 0) {
    return 0;
  }
  if (exponent === 0x7fff) {
    return Number.NaN;
  }

  const mantissa = hiMantissa * 4294967296 + loMantissa;
  const value = mantissa * Math.pow(2, exponent - 16383 - 63);
  return sign * value;
}

function parseWavDuration(buf: Uint8Array): number {
  if (
    buf.length < 12 ||
    readAscii(buf, 0, 4) !== 'RIFF' ||
    readAscii(buf, 8, 4) !== 'WAVE'
  ) {
    throw new AudioDurationParseError('Invalid WAV container header');
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataSize = -1;

  while (offset + 8 <= buf.length) {
    const chunkId = readAscii(buf, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;

    if (
      chunkId === 'fmt ' &&
      chunkSize >= 16 &&
      bodyOffset + 16 <= buf.length
    ) {
      channels = view.getUint16(bodyOffset + 2, true);
      sampleRate = view.getUint32(bodyOffset + 4, true);
      byteRate = view.getUint32(bodyOffset + 8, true);
      bitsPerSample = view.getUint16(bodyOffset + 14, true);
    } else if (chunkId === 'data') {
      const available = Math.max(0, buf.length - bodyOffset);
      dataSize =
        chunkSize === 0xffffffff || chunkSize > available
          ? available
          : chunkSize;
      if (byteRate > 0 || sampleRate > 0) {
        break;
      }
    }

    const padded = chunkSize + (chunkSize % 2);
    if (bodyOffset + padded <= offset) {
      break;
    }
    offset = bodyOffset + padded;
  }

  if (dataSize < 0) {
    throw new AudioDurationParseError('WAV container missing data chunk');
  }
  const effectiveByteRate =
    byteRate > 0
      ? byteRate
      : sampleRate > 0 && channels > 0 && bitsPerSample > 0
        ? (sampleRate * channels * bitsPerSample) / 8
        : 0;
  if (effectiveByteRate <= 0) {
    throw new AudioDurationParseError(
      'WAV container has invalid sample/byte rate',
    );
  }
  return dataSize / effectiveByteRate;
}

function parseAiffDuration(buf: Uint8Array): number {
  const formId = readAscii(buf, 0, 4);
  const formType = readAscii(buf, 8, 4);
  if (
    buf.length < 12 ||
    formId !== 'FORM' ||
    (formType !== 'AIFF' && formType !== 'AIFC')
  ) {
    throw new AudioDurationParseError('Invalid AIFF/AIFC container header');
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const chunkId = readAscii(buf, offset, 4);
    const chunkSize = view.getUint32(offset + 4, false);
    const bodyOffset = offset + 8;

    if (
      chunkId === 'COMM' &&
      chunkSize >= 18 &&
      bodyOffset + 18 <= buf.length
    ) {
      const numSampleFrames = view.getUint32(bodyOffset + 2, false);
      const sampleRate = readIeee80Extended(buf, bodyOffset + 8);
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        throw new AudioDurationParseError(
          'AIFF COMM chunk has invalid sample rate',
        );
      }
      return numSampleFrames / sampleRate;
    }

    const padded = chunkSize + (chunkSize % 2);
    if (bodyOffset + padded <= offset) {
      break;
    }
    offset = bodyOffset + padded;
  }

  throw new AudioDurationParseError('AIFF/AIFC container missing COMM chunk');
}

function parseFlacDuration(buf: Uint8Array): number {
  const start = skipId3v2Header(buf);
  if (start + 4 > buf.length || readAscii(buf, start, 4) !== 'fLaC') {
    throw new AudioDurationParseError('Invalid FLAC stream header');
  }
  let offset = start + 4;

  while (offset + 4 <= buf.length) {
    const headerByte = buf[offset]!;
    const isLast = (headerByte & 0x80) !== 0;
    const blockType = headerByte & 0x7f;
    const blockLen =
      (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!;
    const bodyOffset = offset + 4;

    if (blockType === 0 && blockLen >= 18 && bodyOffset + 18 <= buf.length) {
      // STREAMINFO: bytes 10..17 contain 20-bit sampleRate, 3-bit channels, 5-bit bps, 36-bit totalSamples
      const b10 = buf[bodyOffset + 10]!;
      const b11 = buf[bodyOffset + 11]!;
      const b12 = buf[bodyOffset + 12]!;
      const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);

      const b13 = buf[bodyOffset + 13]!;
      const view = new DataView(
        buf.buffer,
        buf.byteOffset + bodyOffset + 14,
        4,
      );
      const low32 = view.getUint32(0, false);
      const totalSamples = (b13 & 0x0f) * 4294967296 + low32;

      if (sampleRate <= 0) {
        throw new AudioDurationParseError(
          'FLAC STREAMINFO has zero sample rate',
        );
      }
      return totalSamples / sampleRate;
    }

    offset = bodyOffset + blockLen;
    if (isLast) {
      break;
    }
  }

  throw new AudioDurationParseError('FLAC container missing STREAMINFO block');
}

function parseOggDuration(buf: Uint8Array): number {
  if (buf.length < 27 || readAscii(buf, 0, 4) !== 'OggS') {
    throw new AudioDurationParseError('Invalid Ogg container header');
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  let offset = 0;
  let sampleRate = 0;
  let preSkip = 0;
  let lastGranule = -1;

  while (offset + 27 <= buf.length) {
    if (readAscii(buf, offset, 4) !== 'OggS') {
      const nextSync = Buffer.from(
        buf.buffer,
        buf.byteOffset,
        buf.byteLength,
      ).indexOf('OggS', offset + 1, 'ascii');
      if (nextSync === -1) {
        break;
      }
      offset = nextSync;
      continue;
    }

    const granuleLow = view.getUint32(offset + 6, true);
    const granuleHigh = view.getInt32(offset + 10, true);
    const pageSegments = buf[offset + 26]!;
    const segTableEnd = offset + 27 + pageSegments;
    if (segTableEnd > buf.length) {
      break;
    }

    let payloadLen = 0;
    for (let i = 0; i < pageSegments; i += 1) {
      payloadLen += buf[offset + 27 + i]!;
    }
    const payloadStart = segTableEnd;

    if (sampleRate === 0 && payloadStart + 8 <= buf.length) {
      // Opus: "OpusHead" -> granule rate is ALWAYS 48000 Hz per RFC 7845!
      if (
        payloadLen >= 19 &&
        payloadStart + 19 <= buf.length &&
        readAscii(buf, payloadStart, 8) === 'OpusHead'
      ) {
        sampleRate = 48_000;
        preSkip = view.getUint16(payloadStart + 10, true);
      } else if (
        payloadLen >= 16 &&
        payloadStart + 16 <= buf.length &&
        buf[payloadStart] === 0x01 &&
        readAscii(buf, payloadStart + 1, 6) === 'vorbis'
      ) {
        // Vorbis identification header: uint32LE sample_rate at byte 12
        sampleRate = view.getUint32(payloadStart + 12, true);
      } else if (
        payloadLen >= 31 &&
        payloadStart + 31 <= buf.length &&
        buf[payloadStart] === 0x7f &&
        readAscii(buf, payloadStart + 1, 4) === 'FLAC' &&
        readAscii(buf, payloadStart + 9, 4) === 'fLaC'
      ) {
        // Ogg FLAC mapping: STREAMINFO starts at payloadStart + 17
        const si = payloadStart + 17;
        sampleRate =
          (buf[si + 10]! << 12) | (buf[si + 11]! << 4) | (buf[si + 12]! >> 4);
      }
    }

    // Ignore `-1` (`0xFFFFFFFFFFFFFFFF`) continuation granule positions
    if (
      !(granuleHigh === -1 && granuleLow === 0xffffffff) &&
      granuleHigh >= 0
    ) {
      const granule = granuleHigh * 4294967296 + granuleLow;
      if (granule > lastGranule) {
        lastGranule = granule;
      }
    }

    offset = payloadStart + payloadLen;
  }

  if (sampleRate <= 0 || lastGranule < 0) {
    throw new AudioDurationParseError(
      'Unable to determine codec sample rate or granule position from Ogg stream',
    );
  }
  return Math.max(0, lastGranule - preSkip) / sampleRate;
}

function findIsoBmffDuration(
  buf: Uint8Array,
  start: number,
  end: number,
): number | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = start;
  let bestTrackDuration: number | null = null;

  while (offset + 8 <= end) {
    let boxSize = view.getUint32(offset, false);
    const boxType = readAscii(buf, offset + 4, 4);
    let headerSize = 8;

    if (boxSize === 1) {
      if (offset + 16 > end) {
        break;
      }
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      boxSize = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (boxSize === 0) {
      boxSize = end - offset;
    }

    if (boxSize < headerSize || offset + boxSize > end) {
      break;
    }

    const bodyStart = offset + headerSize;
    const boxEnd = offset + boxSize;

    if (boxType === 'mvhd' || boxType === 'mdhd') {
      const version = buf[bodyStart]!;
      if (version === 0 && bodyStart + 20 <= boxEnd) {
        const timescale = view.getUint32(bodyStart + 12, false);
        const duration = view.getUint32(bodyStart + 16, false);
        if (timescale > 0 && duration !== 0xffffffff) {
          const sec = duration / timescale;
          if (boxType === 'mvhd' && sec > 0) {
            return sec;
          }
          if (bestTrackDuration === null || sec > bestTrackDuration) {
            bestTrackDuration = sec;
          }
        }
      } else if (version === 1 && bodyStart + 28 <= boxEnd) {
        const timescale = view.getUint32(bodyStart + 20, false);
        const durHi = view.getUint32(bodyStart + 24, false);
        const durLo = view.getUint32(bodyStart + 28, false);
        const duration = durHi * 4294967296 + durLo;
        if (timescale > 0 && !(durHi === 0xffffffff && durLo === 0xffffffff)) {
          const sec = duration / timescale;
          if (boxType === 'mvhd' && sec > 0) {
            return sec;
          }
          if (bestTrackDuration === null || sec > bestTrackDuration) {
            bestTrackDuration = sec;
          }
        }
      }
    } else if (boxType === 'moov' || boxType === 'trak' || boxType === 'mdia') {
      const inner = findIsoBmffDuration(buf, bodyStart, boxEnd);
      if (inner !== null) {
        if (boxType === 'moov') {
          return inner;
        }
        if (bestTrackDuration === null || inner > bestTrackDuration) {
          bestTrackDuration = inner;
        }
      }
    }

    offset = boxEnd;
  }

  return bestTrackDuration;
}

function parseMp4Duration(buf: Uint8Array): number {
  if (buf.length < 8) {
    throw new AudioDurationParseError('Invalid MP4/M4A container');
  }
  const duration = findIsoBmffDuration(buf, 0, buf.length);
  if (duration === null || !Number.isFinite(duration)) {
    throw new AudioDurationParseError(
      'MP4/M4A container missing valid moov/mvhd/mdhd duration atom',
    );
  }
  return duration;
}

const MPEG_BITRATES_V1_L1 = [
  0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0,
];
const MPEG_BITRATES_V1_L2 = [
  0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0,
];
const MPEG_BITRATES_V1_L3 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const MPEG_BITRATES_V2_L1 = [
  0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0,
];
const MPEG_BITRATES_V2_L2_L3 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];

const MPEG_SAMPLE_RATES: Record<
  number,
  readonly [number, number, number, number]
> = {
  3: [44100, 48000, 32000, 0], // MPEG-1
  2: [22050, 24000, 16000, 0], // MPEG-2
  0: [11025, 12000, 8000, 0], // MPEG-2.5
};

interface MpegFrameHeader {
  readonly versionBits: number;
  readonly layerBits: number;
  readonly bitrateKbps: number;
  readonly sampleRate: number;
  readonly samplesPerFrame: number;
  readonly frameLength: number;
  readonly channelMode: number;
}

function decodeMpegHeaderAt(
  buf: Uint8Array,
  offset: number,
): MpegFrameHeader | null {
  if (offset + 4 > buf.length) {
    return null;
  }
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  const b3 = buf[offset + 3]!;

  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
    return null;
  }
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits === 0) {
    return null;
  }

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;

  const sampleRates = MPEG_SAMPLE_RATES[versionBits];
  const sampleRate = sampleRates ? sampleRates[sampleRateIdx]! : 0;
  if (sampleRate === 0) {
    return null;
  }

  let bitrateKbps: number;
  if (versionBits === 3) {
    // MPEG-1
    bitrateKbps =
      layerBits === 3
        ? MPEG_BITRATES_V1_L1[bitrateIdx]!
        : layerBits === 2
          ? MPEG_BITRATES_V1_L2[bitrateIdx]!
          : MPEG_BITRATES_V1_L3[bitrateIdx]!;
  } else {
    // MPEG-2 / 2.5
    bitrateKbps =
      layerBits === 3
        ? MPEG_BITRATES_V2_L1[bitrateIdx]!
        : MPEG_BITRATES_V2_L2_L3[bitrateIdx]!;
  }
  if (bitrateKbps <= 0) {
    return null;
  }

  let samplesPerFrame: number;
  let frameLength: number;
  if (layerBits === 3) {
    // Layer I
    samplesPerFrame = 384;
    frameLength =
      Math.floor((12 * bitrateKbps * 1000) / sampleRate + padding) * 4;
  } else if (layerBits === 2) {
    // Layer II
    samplesPerFrame = 1152;
    frameLength = Math.floor((144 * bitrateKbps * 1000) / sampleRate + padding);
  } else {
    // Layer III
    samplesPerFrame = versionBits === 3 ? 1152 : 576;
    const coeff = versionBits === 3 ? 144 : 72;
    frameLength = Math.floor(
      (coeff * bitrateKbps * 1000) / sampleRate + padding,
    );
  }

  if (frameLength < 4) {
    return null;
  }

  return {
    versionBits,
    layerBits,
    bitrateKbps,
    sampleRate,
    samplesPerFrame,
    frameLength,
    channelMode,
  };
}

function parseMp3Duration(buf: Uint8Array): number {
  const start = skipId3v2Header(buf);
  let end = buf.length;
  // Strip trailing 128-byte ID3v1 tag if present
  if (end - start > 128 && readAscii(buf, end - 128, 3) === 'TAG') {
    end -= 128;
  }

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let firstOffset = -1;
  let firstHdr: MpegFrameHeader | null = null;

  for (let pos = start; pos + 4 <= end; pos += 1) {
    if (buf[pos] !== 0xff) {
      continue;
    }
    const hdr = decodeMpegHeaderAt(buf, pos);
    if (!hdr) {
      continue;
    }
    // Confirm next sync if room exists, or accept single valid frame
    const nextPos = pos + hdr.frameLength;
    if (nextPos + 4 <= end) {
      const nextHdr = decodeMpegHeaderAt(buf, nextPos);
      if (
        !nextHdr &&
        readAscii(buf, pos + 4, 4) !== 'Xing' &&
        readAscii(buf, pos + 36, 4) !== 'Xing' &&
        readAscii(buf, pos + 36, 4) !== 'Info' &&
        readAscii(buf, pos + 36, 4) !== 'VBRI'
      ) {
        // Still allow if close to end of small clip
        if (end - nextPos > 64) {
          continue;
        }
      }
    }
    firstOffset = pos;
    firstHdr = hdr;
    break;
  }

  if (firstOffset === -1 || !firstHdr) {
    throw new AudioDurationParseError(
      'Invalid MP3 stream: no MPEG audio frame found',
    );
  }

  // Check Xing / Info VBR header
  const sideInfoSize =
    firstHdr.versionBits === 3
      ? firstHdr.channelMode === 3
        ? 17
        : 32
      : firstHdr.channelMode === 3
        ? 9
        : 17;
  const xingPos = firstOffset + 4 + sideInfoSize;
  if (xingPos + 12 <= end) {
    const tag = readAscii(buf, xingPos, 4);
    if (tag === 'Xing' || tag === 'Info') {
      const flags = view.getUint32(xingPos + 4, false);
      if ((flags & 0x01) !== 0) {
        const totalFrames = view.getUint32(xingPos + 8, false);
        if (totalFrames > 0) {
          return (totalFrames * firstHdr.samplesPerFrame) / firstHdr.sampleRate;
        }
      }
    }
  }

  // Check Fraunhofer VBRI header at offset + 36
  const vbriPos = firstOffset + 36;
  if (vbriPos + 18 <= end && readAscii(buf, vbriPos, 4) === 'VBRI') {
    const totalFrames = view.getUint32(vbriPos + 14, false);
    if (totalFrames > 0) {
      return (totalFrames * firstHdr.samplesPerFrame) / firstHdr.sampleRate;
    }
  }

  // Walk frames for exact VBR/CBR duration; fall back to CBR byte estimate if truncated mid-frame
  let cursor = firstOffset;
  let totalSamples = 0;
  let walkedFrames = 0;
  while (cursor + 4 <= end) {
    const hdr = decodeMpegHeaderAt(buf, cursor);
    if (!hdr) {
      break;
    }
    totalSamples += hdr.samplesPerFrame;
    walkedFrames += 1;
    cursor += hdr.frameLength;
  }

  if (walkedFrames > 0 && cursor >= end - 16) {
    return totalSamples / firstHdr.sampleRate;
  }

  const audioBytes = Math.max(0, end - firstOffset);
  return (audioBytes * 8) / (firstHdr.bitrateKbps * 1000);
}

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350, 0, 0, 0,
];

function parseAacDuration(buf: Uint8Array): number {
  const start = skipId3v2Header(buf);

  // If AAC is inside an ISO BMFF (M4A) container, delegate to MP4 atom parser
  if (start + 8 <= buf.length && readAscii(buf, start + 4, 4) === 'ftyp') {
    return parseMp4Duration(buf.subarray(start));
  }

  let cursor = start;
  let totalSeconds = 0;
  let frameCount = 0;

  while (cursor + 7 <= buf.length) {
    if (buf[cursor] !== 0xff || (buf[cursor + 1]! & 0xf6) !== 0xf0) {
      break;
    }
    const sfIndex = (buf[cursor + 2]! >> 2) & 0x0f;
    const sampleRate = ADTS_SAMPLE_RATES[sfIndex] ?? 0;
    if (sampleRate <= 0) {
      throw new AudioDurationParseError(
        'Invalid ADTS AAC sampling frequency index',
      );
    }
    const frameLength =
      ((buf[cursor + 3]! & 0x03) << 11) |
      (buf[cursor + 4]! << 3) |
      ((buf[cursor + 5]! >> 5) & 0x07);
    if (frameLength < 7) {
      break;
    }
    const rawDataBlocks = buf[cursor + 6]! & 0x03;
    totalSeconds += ((rawDataBlocks + 1) * 1024) / sampleRate;
    frameCount += 1;
    cursor += frameLength;
  }

  if (frameCount === 0) {
    throw new AudioDurationParseError(
      'Invalid AAC stream: no ADTS frames found',
    );
  }
  return totalSeconds;
}

function sniffContainerFormat(buf: Uint8Array): string | null {
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return '.webm';
  }
  const afterId3 = skipId3v2Header(buf);
  if (buf.length >= 12) {
    const first4 = readAscii(buf, 0, 4);
    const bytes8To12 = readAscii(buf, 8, 4);
    if (first4 === 'RIFF' && bytes8To12 === 'WAVE') {
      return '.wav';
    }
    if (first4 === 'FORM' && (bytes8To12 === 'AIFF' || bytes8To12 === 'AIFC')) {
      return '.aiff';
    }
  }
  if (afterId3 + 4 <= buf.length && readAscii(buf, afterId3, 4) === 'fLaC') {
    return '.flac';
  }
  if (buf.length >= 4 && readAscii(buf, 0, 4) === 'OggS') {
    return '.ogg';
  }
  if (buf.length >= 8 && readAscii(buf, 4, 4) === 'ftyp') {
    return '.m4a';
  }
  if (
    afterId3 + 7 <= buf.length &&
    buf[afterId3] === 0xff &&
    (buf[afterId3 + 1]! & 0xf6) === 0xf0
  ) {
    return '.aac';
  }
  if (
    afterId3 + 4 <= buf.length &&
    decodeMpegHeaderAt(buf, afterId3) !== null
  ) {
    return '.mp3';
  }
  return null;
}

/**
 * Parses the duration in seconds from raw audio container bytes.
 *
 * - Explicitly rejects `.webm` / EBML streams (`ROADMAP.md:283`).
 * - Supports `.mp3`, `.wav`, `.flac`, `.m4a`, `.mp4`, `.ogg`, `.oga`, `.opus`, `.aiff`, `.aif`, `.aifc`, `.aac`.
 */
export function parseAudioContainerDurationSeconds(
  rawBytes: Uint8Array,
  fileNameOrMime = '',
): number {
  const lowerHint = fileNameOrMime.trim().toLowerCase();
  const ext = path.extname(lowerHint);

  if (
    ext === '.webm' ||
    lowerHint.includes('audio/webm') ||
    lowerHint.includes('video/webm') ||
    (rawBytes.length >= 4 &&
      rawBytes[0] === 0x1a &&
      rawBytes[1] === 0x45 &&
      rawBytes[2] === 0xdf &&
      rawBytes[3] === 0xa3)
  ) {
    throw new AudioDurationParseError(
      'Unsupported audio format: .webm requires a full EBML parser and is not supported',
    );
  }

  let effectiveExt = SUPPORTED_AUDIO_EXTENSIONS.has(ext) ? ext : '';
  if (!effectiveExt) {
    if (lowerHint.includes('audio/wav') || lowerHint.includes('audio/x-wav')) {
      effectiveExt = '.wav';
    } else if (lowerHint.includes('audio/flac')) {
      effectiveExt = '.flac';
    } else if (
      lowerHint.includes('audio/ogg') ||
      lowerHint.includes('audio/opus')
    ) {
      effectiveExt = '.ogg';
    } else if (
      lowerHint.includes('audio/mp4') ||
      lowerHint.includes('audio/m4a') ||
      lowerHint.includes('audio/x-m4a')
    ) {
      effectiveExt = '.m4a';
    } else if (
      lowerHint.includes('audio/aiff') ||
      lowerHint.includes('audio/x-aiff')
    ) {
      effectiveExt = '.aiff';
    } else if (lowerHint.includes('audio/aac')) {
      effectiveExt = '.aac';
    } else if (
      lowerHint.includes('audio/mpeg') ||
      lowerHint.includes('audio/mp3')
    ) {
      effectiveExt = '.mp3';
    } else {
      effectiveExt = sniffContainerFormat(rawBytes) ?? '';
    }
  }

  if (!effectiveExt || !SUPPORTED_AUDIO_EXTENSIONS.has(effectiveExt)) {
    throw new AudioDurationParseError(
      `Unsupported audio container format${ext ? `: ${ext}` : ''}`,
    );
  }

  let duration: number;
  switch (effectiveExt) {
    case '.wav':
      duration = parseWavDuration(rawBytes);
      break;
    case '.aiff':
    case '.aif':
    case '.aifc':
      duration = parseAiffDuration(rawBytes);
      break;
    case '.flac':
      duration = parseFlacDuration(rawBytes);
      break;
    case '.ogg':
    case '.oga':
    case '.opus':
      duration = parseOggDuration(rawBytes);
      break;
    case '.m4a':
    case '.mp4':
      duration = parseMp4Duration(rawBytes);
      break;
    case '.aac':
      duration = parseAacDuration(rawBytes);
      break;
    case '.mp3':
    default:
      duration = parseMp3Duration(rawBytes);
      break;
  }

  return Math.max(0, Number.isFinite(duration) ? duration : 0);
}
