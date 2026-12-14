import {describe, expect, it} from 'vitest';

import {
  extractMultipartBoundary,
  getFirstMultipartField,
  parseMultipartFormData,
  rebuildMultipartWithFieldOverrides,
} from '../../framework/web/multipart.js';
import {
  buildWsManagerChannelCloseTopic,
  extractValkeyLogicalDb,
} from '../../infrastructure/websocket/websocket_manager.js';
import {
  countImagesInResponsePayload,
  extractOutboundImageCount,
  filterImageEntriesWithPayload,
  resolveStreamImageChargeCount,
  resolveSyncImageChargeCount,
} from '../../services/billing_service/service/image_billing_service.js';
import {
  AudioDurationParseError,
  convertAudioDurationToTokens,
  parseAudioContainerDurationSeconds,
} from '../../services/relay_service/service/audio_container_parser.js';
import {StreamEndReason} from '../../services/relay_service/service/relay_info.js';
import {
  convertRealtimeAudioDurationToTokens,
  realtimeAudioBytesPerSecond,
} from '../../services/relay_service/transport/websocket/websocket_relay_gateway.js';

function makeWavBuffer(durationSeconds: number, sampleRate = 16000): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const dataBytes = Math.round(durationSeconds * byteRate);
  const buf = Buffer.alloc(44 + Math.min(dataBytes, 64));
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE((channels * bitsPerSample) / 8, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  // Write full PCM buffer so bounded data chunk size matches exact duration
  const full = Buffer.alloc(44 + dataBytes);
  buf.copy(full, 0, 0, 44);
  full.writeUInt32LE(dataBytes, 40);
  return full;
}

function writeIeee80SampleRate(sampleRate: number): Buffer {
  // Encode positive integer sampleRate (e.g. 44100) into 80-bit IEEE 754 extended float
  const out = Buffer.alloc(10);
  const exp = Math.floor(Math.log2(sampleRate));
  const biasedExp = 16383 + exp;
  const mantissaHigh = Math.round((sampleRate / Math.pow(2, exp)) * 0x80000000);
  out.writeUInt16BE(biasedExp, 0);
  out.writeUInt32BE(mantissaHigh >>> 0, 2);
  out.writeUInt32BE(0, 6);
  return out;
}

function makeAiffBuffer(
  numFrames: number,
  sampleRate: number,
  formType: 'AIFF' | 'AIFC' = 'AIFF',
): Buffer {
  const commSize = formType === 'AIFC' ? 22 : 18;
  const buf = Buffer.alloc(12 + 8 + commSize);
  buf.write('FORM', 0, 'ascii');
  buf.writeUInt32BE(4 + 8 + commSize, 4);
  buf.write(formType, 8, 'ascii');
  buf.write('COMM', 12, 'ascii');
  buf.writeUInt32BE(commSize, 16);
  buf.writeUInt16BE(2, 20); // 2 channels
  buf.writeUInt32BE(numFrames, 22);
  buf.writeUInt16BE(16, 26); // 16-bit
  writeIeee80SampleRate(sampleRate).copy(buf, 28);
  if (formType === 'AIFC') {
    buf.write('NONE', 38, 'ascii');
  }
  return buf;
}

function makeFlacBuffer(
  totalSamples: number,
  sampleRate: number,
  withId3v2 = false,
): Buffer {
  const id3 = withId3v2
    ? Buffer.from([
        0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0, 0, 0, 0,
      ])
    : Buffer.alloc(0);
  const flac = Buffer.alloc(4 + 4 + 34);
  flac.write('fLaC', 0, 'ascii');
  flac[4] = 0x80; // Last metadata block + type 0 (STREAMINFO)
  flac[5] = 0x00;
  flac[6] = 0x00;
  flac[7] = 34;

  const body = 8;
  // 20-bit sampleRate at bytes 10..12
  flac[body + 10] = (sampleRate >> 12) & 0xff;
  flac[body + 11] = (sampleRate >> 4) & 0xff;
  const hiSamples4 = Math.floor(totalSamples / 4294967296) & 0x0f;
  const loSamples32 = totalSamples >>> 0;
  flac[body + 12] = ((sampleRate & 0x0f) << 4) | 0x02;
  flac[body + 13] = (15 << 4) | hiSamples4;
  flac.writeUInt32BE(loSamples32, body + 14);
  return Buffer.concat([id3, flac]);
}

function makeOggPage(
  granuleLow: number,
  granuleHigh: number,
  payload: Buffer,
): Buffer {
  const segCount = Math.max(1, Math.ceil(payload.length / 255));
  const header = Buffer.alloc(27 + segCount);
  header.write('OggS', 0, 'ascii');
  header[4] = 0; // version
  header[5] = granuleLow === 0 && granuleHigh === 0 ? 0x02 : 0x04;
  header.writeUInt32LE(granuleLow >>> 0, 6);
  header.writeInt32LE(granuleHigh, 10);
  header.writeUInt32LE(1, 14); // serial
  header.writeUInt32LE(granuleLow === 0 ? 0 : 1, 18); // page seq
  header[26] = segCount;
  let rem = payload.length;
  for (let i = 0; i < segCount; i += 1) {
    const chunk = Math.min(255, rem);
    header[27 + i] = chunk;
    rem -= chunk;
  }
  return Buffer.concat([header, payload]);
}

function makeOggOpusBuffer(durationSeconds: number, preSkip = 312): Buffer {
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 'ascii');
  opusHead[8] = 1;
  opusHead[9] = 2;
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(16000, 12); // Original input sample rate (must be ignored in favor of 48kHz!)
  const page1 = makeOggPage(0, 0, opusHead);
  const granule = Math.round(durationSeconds * 48_000) + preSkip;
  const page2 = makeOggPage(granule >>> 0, 0, Buffer.from([0, 1, 2, 3]));
  return Buffer.concat([page1, page2]);
}

function makeOggVorbisBuffer(
  durationSeconds: number,
  sampleRate = 44100,
): Buffer {
  const vorbisId = Buffer.alloc(30);
  vorbisId[0] = 0x01;
  vorbisId.write('vorbis', 1, 'ascii');
  vorbisId.writeUInt32LE(0, 7);
  vorbisId[11] = 2; // channels
  vorbisId.writeUInt32LE(sampleRate, 12);
  const page1 = makeOggPage(0, 0, vorbisId);
  const granule = Math.round(durationSeconds * sampleRate);
  const page2 = makeOggPage(granule >>> 0, 0, Buffer.from([1, 2, 3]));
  return Buffer.concat([page1, page2]);
}

function makeMp4MvhdBuffer(
  durationSeconds: number,
  timescale = 1000,
  v1 = false,
): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('M4A ', 8, 'ascii');

  const ticks = Math.round(durationSeconds * timescale);
  const mvhdBodyLen = v1 ? 32 : 24;
  const mvhd = Buffer.alloc(8 + mvhdBodyLen);
  mvhd.writeUInt32BE(8 + mvhdBodyLen, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd[8] = v1 ? 1 : 0;
  if (!v1) {
    mvhd.writeUInt32BE(timescale, 8 + 12);
    mvhd.writeUInt32BE(ticks >>> 0, 8 + 16);
  } else {
    mvhd.writeUInt32BE(timescale, 8 + 20);
    mvhd.writeUInt32BE(Math.floor(ticks / 4294967296), 8 + 24);
    mvhd.writeUInt32BE(ticks >>> 0, 8 + 28);
  }

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(8 + mvhd.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, moov]);
}

function makeMp3CbrBuffer(frameCount: number): Buffer {
  // MPEG-1 Layer III, 128 kbps (idx 9), 44100 Hz (idx 0), padding=0, stereo (0) -> frameLength = floor(144 * 128000 / 44100) = 417 bytes, 1152 samples/frame
  const frameLen = 417;
  const frames: Buffer[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const f = Buffer.alloc(frameLen);
    f[0] = 0xff;
    f[1] = 0xfb; // sync + MPEG-1 (11) + Layer III (01) + no CRC (1)
    f[2] = 0x90; // bitrateIdx=9 (128kbps), srIdx=0 (44100Hz), pad=0
    f[3] = 0x00;
    frames.push(f);
  }
  return Buffer.concat(frames);
}

function makeAdtsAacBuffer(frameCount: number): Buffer {
  // ADTS MPEG-4 AAC LC, 44100 Hz (sfIndex = 4), 2 channels, frameLength = 32 bytes, 0 extra blocks (1024 samples/frame)
  const frameLen = 32;
  const frames: Buffer[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const f = Buffer.alloc(frameLen);
    f[0] = 0xff;
    f[1] = 0xf1;
    f[2] = (1 << 6) | (4 << 2) | 0; // LC + sfIndex=4 (44100)
    f[3] = (2 << 6) | ((frameLen >> 11) & 0x03);
    f[4] = (frameLen >> 3) & 0xff;
    f[5] = ((frameLen & 0x07) << 5) | 0x1f;
    f[6] = 0xfc; // raw_data_blocks = 0 -> 1024 samples
    frames.push(f);
  }
  return Buffer.concat(frames);
}

describe('Phase 6 unit: audio container duration parser, multipart form parser, image billing rules, and wsmanager helpers', () => {
  it('parses audio durations across .wav, .aiff/.aif/.aifc, .flac, .ogg/.oga, .opus, .m4a/.mp4, .mp3, and .aac, and rejects .webm', () => {
    // 1. WAV (90 seconds -> 1,500 tokens)
    const wav90 = makeWavBuffer(90, 8000);
    expect(parseAudioContainerDurationSeconds(wav90, 'sample.wav')).toBeCloseTo(
      90,
      2,
    );
    expect(convertAudioDurationToTokens(90)).toBe(1500);

    // 2. AIFF / AIFC (132,300 frames @ 44,100 Hz = 3.0s -> ceil(3)/60*1000 = 50 tokens)
    const aiff3 = makeAiffBuffer(132_300, 44_100, 'AIFF');
    const aifc6 = makeAiffBuffer(264_600, 44_100, 'AIFC');
    expect(parseAudioContainerDurationSeconds(aiff3, 'clip.aiff')).toBeCloseTo(
      3,
      2,
    );
    expect(parseAudioContainerDurationSeconds(aiff3, 'clip.aif')).toBeCloseTo(
      3,
      2,
    );
    expect(parseAudioContainerDurationSeconds(aifc6, 'clip.aifc')).toBeCloseTo(
      6,
      2,
    );
    expect(convertAudioDurationToTokens(3)).toBe(50);

    // 3. FLAC with prepended ID3v2 (48,000 Hz * 120s = 5,760,000 samples -> 2,000 tokens)
    const flac120 = makeFlacBuffer(5_760_000, 48_000, true);
    expect(
      parseAudioContainerDurationSeconds(flac120, 'speech.flac'),
    ).toBeCloseTo(120, 2);
    expect(convertAudioDurationToTokens(120)).toBe(2000);

    // 4. Ogg Opus (fixed 48kHz granule rate minus preSkip) & Ogg Vorbis
    const opus45 = makeOggOpusBuffer(45, 312);
    expect(
      parseAudioContainerDurationSeconds(opus45, 'voice.opus'),
    ).toBeCloseTo(45, 2);
    expect(convertAudioDurationToTokens(45)).toBe(750);

    const ogg30 = makeOggVorbisBuffer(30, 44_100);
    expect(parseAudioContainerDurationSeconds(ogg30, 'music.ogg')).toBeCloseTo(
      30,
      2,
    );
    expect(parseAudioContainerDurationSeconds(ogg30, 'music.oga')).toBeCloseTo(
      30,
      2,
    );

    // 5. MP4 / M4A (mvhd v0 & v1 64-bit)
    const m4a75 = makeMp4MvhdBuffer(75.2, 1000, false);
    const mp4v1 = makeMp4MvhdBuffer(180, 48_000, true);
    expect(parseAudioContainerDurationSeconds(m4a75, 'memo.m4a')).toBeCloseTo(
      75.2,
      2,
    );
    expect(convertAudioDurationToTokens(75.2)).toBe(
      convertAudioDurationToTokens(76),
    );
    expect(parseAudioContainerDurationSeconds(mp4v1, 'video.mp4')).toBeCloseTo(
      180,
      2,
    );

    // 6. MP3 CBR frames (200 frames * 1152 / 44100 = 5.224s -> ceil(5.224)=6s -> 100 tokens)
    const mp3 = makeMp3CbrBuffer(200);
    const mp3Dur = parseAudioContainerDurationSeconds(mp3, 'track.mp3');
    expect(mp3Dur).toBeCloseTo((200 * 1152) / 44_100, 2);
    expect(convertAudioDurationToTokens(mp3Dur)).toBe(100);

    // 7. AAC ADTS frames (100 frames * 1024 / 44100 = 2.322s -> ceil=3s -> 50 tokens)
    const aac = makeAdtsAacBuffer(100);
    const aacDur = parseAudioContainerDurationSeconds(aac, 'clip.aac');
    expect(aacDur).toBeCloseTo((100 * 1024) / 44_100, 2);
    expect(convertAudioDurationToTokens(aacDur)).toBe(50);

    // 8. Negative duration clamped to 0
    expect(convertAudioDurationToTokens(-12.5)).toBe(0);

    // 9. Explicit `.webm` / EBML rejection (`ROADMAP.md:283`)
    const ebmlBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]);
    expect(() =>
      parseAudioContainerDurationSeconds(ebmlBytes, 'recording.webm'),
    ).toThrow(AudioDurationParseError);
    expect(() =>
      parseAudioContainerDurationSeconds(ebmlBytes, 'recording.ogg'),
    ).toThrow(/\.webm/);
  });

  it('parses and rebuilds RFC 7578 multipart/form-data preserving binary files byte-for-byte', () => {
    const boundary = '----OpenRouterFormBoundary7MA4YWxkTrZu0gW';
    const contentType = `multipart/form-data; boundary="${boundary}"`;
    expect(extractMultipartBoundary(contentType)).toBe(boundary);

    const binaryPayload = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00, 0xff,
    ]);
    const rawForm = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-image-1\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="group"\r\n\r\nvip\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nEdit the sky\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="sky.png"\r\nContent-Type: image/png\r\n\r\n`,
        'utf8',
      ),
      binaryPayload,
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ]);

    const parsed = parseMultipartFormData(rawForm, contentType);
    expect(getFirstMultipartField(parsed, 'model')).toBe('gpt-image-1');
    expect(getFirstMultipartField(parsed, 'group')).toBe('vip');
    expect(getFirstMultipartField(parsed, 'prompt')).toBe('Edit the sky');
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]?.fileName).toBe('sky.png');
    expect(Buffer.compare(parsed.files[0]!.data, binaryPayload)).toBe(0);

    const rebuilt = rebuildMultipartWithFieldOverrides(parsed, {
      model: 'gpt-image-1-upstream',
      group: null,
    });
    const reparsed = parseMultipartFormData(rebuilt.body, rebuilt.contentType);
    expect(getFirstMultipartField(reparsed, 'model')).toBe(
      'gpt-image-1-upstream',
    );
    expect(getFirstMultipartField(reparsed, 'group')).toBeUndefined();
    expect(Buffer.compare(reparsed.files[0]!.data, binaryPayload)).toBe(0);
  });

  it('enforces all 4 OutboundImageCount fields, payload counting invariants, SSE re-emit filtering, and stream disconnect billing', () => {
    // 1. OutboundImageCount across all 4 provider schemas
    expect(
      extractOutboundImageCount({
        outboundBody: JSON.stringify({
          instances: [{prompt: 'cat'}],
          parameters: {sampleCount: 3},
        }),
      }),
    ).toBe(3);
    // Imagen without sampleCount defaults to 4 (`ROADMAP.md:279`)
    expect(
      extractOutboundImageCount({
        outboundBody: JSON.stringify({instances: [{prompt: 'cat'}]}),
      }),
    ).toBe(4);
    expect(
      extractOutboundImageCount({
        outboundBody: JSON.stringify({
          input: {prompt: 'cat', num_outputs: 2},
        }),
      }),
    ).toBe(2);
    expect(
      extractOutboundImageCount({
        outboundBody: JSON.stringify({prompt: 'cat', batch_size: 4}),
      }),
    ).toBe(4);
    expect(
      extractOutboundImageCount({
        outboundBody: JSON.stringify({prompt: 'cat', n: 5}),
      }),
    ).toBe(5);
    expect(
      extractOutboundImageCount({
        outboundBody: JSON.stringify({prompt: 'cat', n: 0}),
      }),
    ).toBe(1);

    // 2. Payload-based settlement (`object` vs `array`, never `data.length`)
    expect(
      countImagesInResponsePayload({data: {url: 'https://img.example/1.png'}}),
    ).toBe(1);
    expect(countImagesInResponsePayload({data: {url: '   '}})).toBe(0);
    expect(
      countImagesInResponsePayload({
        data: [
          {url: 'https://img.example/1.png'},
          {},
          {revised_prompt: 'only prompt, no payload'},
          {b64_json: 'AAAA'},
          {url: 'https://img.example/2.png'},
        ],
      }),
    ).toBe(2); // max(2 urls, 1 b64) = 2, NOT data.length (5)!

    expect(resolveSyncImageChargeCount({data: []}, 3)).toBe(3);
    expect(
      filterImageEntriesWithPayload([
        {url: 'https://img.example/1.png'},
        {revised_prompt: 'dropped'},
        {b64_json: 'BBBB'},
      ]),
    ).toHaveLength(2);

    // 3. Stream disconnect & extra output rules (`ROADMAP.md:280`)
    expect(
      resolveStreamImageChargeCount({
        producedCount: 4,
        reservedCount: 2,
        endReason: StreamEndReason.ClientGone,
      }),
    ).toBe(4);
    expect(
      resolveStreamImageChargeCount({
        producedCount: 1,
        reservedCount: 3,
        endReason: StreamEndReason.ClientGone,
      }),
    ).toBe(3);
    expect(
      resolveStreamImageChargeCount({
        producedCount: 1,
        reservedCount: 3,
        endReason: StreamEndReason.Done,
      }),
    ).toBe(1);
  });

  it('extracts Valkey logical DB for wsmanager topics and converts Realtime PCM16/G.711 durations accurately', () => {
    expect(extractValkeyLogicalDb('')).toBe(0);
    expect(extractValkeyLogicalDb('redis://127.0.0.1:6379/5')).toBe(5);
    expect(extractValkeyLogicalDb('valkey://localhost:6379?db=3')).toBe(3);
    expect(buildWsManagerChannelCloseTopic(3)).toBe(
      'openrouter:wsmanager:channel-close:db:3',
    );

    expect(realtimeAudioBytesPerSecond('pcm16')).toBe(48_000);
    expect(realtimeAudioBytesPerSecond('g711_ulaw')).toBe(8_000);
    // 60s input: 60/60 * 100 / 0.06 = 1666.666... -> 1667 tokens
    expect(convertRealtimeAudioDurationToTokens(60, 'input')).toBe(1667);
    // 60s output: 60/60 * 200 / 0.24 = 833.333... -> 833 tokens
    expect(convertRealtimeAudioDurationToTokens(60, 'output')).toBe(833);
  });
});
