import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type {AddressInfo} from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import WebSocket, {WebSocketServer} from 'ws';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {InMemoryWsChannelPubSubHub} from '../../infrastructure/websocket/websocket_manager.js';
import {createApp} from '../../main.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {ChannelCacheManager} from '../../services/channel_service/service/channel_cache_service.js';
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from '../unit/valkey_lua_test_helper.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

function buildWavBytes(durationSeconds: number, sampleRate = 8000): Buffer {
  const byteRate = sampleRate * 2;
  const dataBytes = Math.round(durationSeconds * byteRate);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function makeSseStreamResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const f of frames) {
        ctrl.enqueue(enc.encode(f));
      }
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {'Content-Type': 'text/event-stream'},
  });
}

describe('Phase 6 end-to-end multimodal (image/audio), Realtime & Responses WebSocket relay, and cluster eviction acceptance', () => {
  let pglite: PGlite;
  let db: DatabaseClient;
  let staticBuildDir: string;

  beforeAll(async () => {
    pglite = new PGlite();
    db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });
    staticBuildDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'openrouter-phase6-web-'),
    );
    await fs.writeFile(
      path.join(staticBuildDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
      'utf8',
    );
  });

  afterAll(async () => {
    await pglite?.close();
    if (staticBuildDir) {
      await fs.rm(staticBuildDir, {recursive: true, force: true});
    }
  });

  it('verifies image JSON/multipart/SSE billing invariants, audio TTS/STT container billing, multi-turn Realtime & Responses WS, and <1s multi-node channel-close eviction', async () => {
    const clockMs = 1_760_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);
    const pubSubHub = new InMemoryWsChannelPubSubHub();

    // Start a real upstream WebSocket server simulating OpenAI `/v1/realtime`
    const upstreamHttp = http.createServer();
    const upstreamWss = new WebSocketServer({server: upstreamHttp});
    upstreamWss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'session.created',
          session: {
            id: 'sess_rt_1',
            input_audio_format: 'pcm16',
            output_audio_format: 'pcm16',
          },
        }),
      );
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.send(data, {binary: true});
          return;
        }
        const msg = JSON.parse(data.toString('utf8')) as {
          type?: string;
          turn_id?: number;
        };
        if (msg.type === 'response.create') {
          ws.send(
            JSON.stringify({
              type: 'response.text.delta',
              delta: `hello turn ${msg.turn_id ?? 1}`,
            }),
          );
          ws.send(
            JSON.stringify({
              type: 'response.done',
              response: {
                id: `resp_rt_${msg.turn_id ?? 1}`,
                status: 'completed',
                usage: {
                  input_tokens: 120,
                  output_tokens: 60,
                  input_token_details: {
                    text_tokens: 20,
                    audio_tokens: 100,
                    cached_tokens: 0,
                  },
                  output_token_details: {
                    text_tokens: 10,
                    audio_tokens: 50,
                  },
                },
              },
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) =>
      upstreamHttp.listen(0, '127.0.0.1', () => resolve()),
    );
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;

    let upstreamFetchHandler: (
      url: string,
      init?: RequestInit,
    ) => Promise<Response> = async () =>
      new Response(JSON.stringify({data: [{url: 'https://img.test/1.png'}]}), {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      });

    const fetchFn: typeof fetch = async (input, init) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return upstreamFetchHandler(urlStr, init);
    };

    const config = loadAppConfig(
      {
        SESSION_SECRET: 'phase6-session-secret-key-32-chars!!',
        CRYPTO_SECRET: 'phase6-crypto-secret-key-32-chars!!!',
        DATABASE_URL: 'postgres://local/test',
        VALKEY_URL: 'redis://127.0.0.1:6379/3',
        STATIC_BUILD_DIR: staticBuildDir,
        MEMORY_CACHE_ENABLED: 'true',
      },
      {},
    );

    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);

    const channelCacheA = new ChannelCacheManager({
      db,
      valkey: valkeySim.client,
      memoryCacheEnabled: true,
    });
    const channelCacheB = new ChannelCacheManager({
      db,
      valkey: valkeySim.client,
      memoryCacheEnabled: true,
    });
    await channelCacheA.initChannelCache();
    await channelCacheB.initChannelCache();

    const nodeA = createApp({
      config,
      db,
      optionCenter,
      valkeyClient: valkeySim.client,
      channelCache: channelCacheA,
      wsPubSubBus: pubSubHub.createNodeBus(),
      argon2Overrides: FAST_ARGON2,
      fetchFn,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });
    const nodeB = createApp({
      config,
      db,
      optionCenter,
      valkeyClient: valkeySim.client,
      channelCache: channelCacheB,
      wsPubSubBus: pubSubHub.createNodeBus(),
      argon2Overrides: FAST_ARGON2,
      fetchFn,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });
    await nodeA.wsManager.start();
    await nodeB.wsManager.start();

    expect(nodeA.wsManager.topic).toBe(
      'openrouter:wsmanager:channel-close:db:3',
    );

    const serverA = http.createServer(nodeA.app);
    const serverB = http.createServer(nodeB.app);
    nodeA.attachWebSockets(serverA);
    nodeB.attachWebSockets(serverB);
    await new Promise<void>((resolve) =>
      serverA.listen(0, '127.0.0.1', () => resolve()),
    );
    await new Promise<void>((resolve) =>
      serverB.listen(0, '127.0.0.1', () => resolve()),
    );
    const portB = (serverB.address() as AddressInfo).port;

    try {
      // 1. Setup root admin & create API key
      await createRootAccount(db, {
        username: 'rootp6',
        email: 'rootp6@openrouter.test',
        password: 'RootPassword123!',
        argon2Overrides: FAST_ARGON2,
      });

      const loginRes = await request(nodeA.app)
        .post('/api/user/login')
        .send({email: 'rootp6@openrouter.test', password: 'RootPassword123!'});
      expect(loginRes.status).toBe(200);
      const rootJwt = loginRes.body.data.access_token as string;

      await request(nodeA.app)
        .post('/api/user/setting')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({
          notify_type: 'email',
          quota_warning_threshold: 500_000,
          accept_unset_model_ratio_model: true,
        })
        .expect(200);

      const createKeyRes = await request(nodeA.app)
        .post('/api/token/')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({
          name: 'phase6-key',
          unlimited_quota: true,
          remain_quota: 0,
        });
      expect(createKeyRes.status).toBe(200);
      const tokenListRes = await request(nodeA.app)
        .get('/api/token/?p=1&page_size=10')
        .set('Authorization', `Bearer ${rootJwt}`);
      const tokenId = tokenListRes.body.data.items[0].id as number;
      const revealRes = await request(nodeA.app)
        .post(`/api/token/${tokenId}/key`)
        .set('Authorization', `Bearer ${rootJwt}`);
      const rawRevealed = revealRes.body.data.key as string;
      const apiKey = rawRevealed.startsWith('sk-')
        ? rawRevealed
        : `sk-${rawRevealed}`;

      // 2. Create channels for Image (OpenAI + ParamOverride raising n=3), Audio, Realtime, and Responses WS
      const addImgChannel = await request(nodeA.app)
        .post('/api/channel/')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({
          type: ChannelType.OpenAI,
          name: 'OpenAI Multimodal & WS',
          key: 'sk-upstream-mm',
          base_url: `http://127.0.0.1:${upstreamPort}`,
          models:
            'dall-e,dall-e-3,gpt-image-1,tts-1,whisper-1,gpt-4o-realtime-preview,gpt-4.1',
          group: 'default',
          param_override: JSON.stringify({
            operations: [
              {
                path: 'n',
                mode: 'set',
                value: 3,
                conditions: [{path: 'model', mode: 'full', value: 'dall-e-3'}],
              },
            ],
          }),
          setting: JSON.stringify({responses_websocket_enabled: true}),
        });
      expect(addImgChannel.status).toBe(200);
      await channelCacheB.initChannelCache();

      const chList = await request(nodeA.app)
        .get('/api/channel/?p=1&page_size=10')
        .set('Authorization', `Bearer ${rootJwt}`);
      const mainChannelId = chList.body.data.items[0].id as number;

      // 3. Image Generations: missing `model` rejected with 400 even when `dall-e` picked the channel
      const missingModelImg = await request(nodeA.app)
        .post('/v1/images/generations')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({prompt: 'a lighthouse'});
      expect(missingModelImg.status).toBe(400);
      expect(missingModelImg.body.error.message).toMatch(/model is required/i);

      // 4. Image Generations: ParamOverride raises `n` from 1 -> 3 (`OutboundImageCount` top-up),
      //    and array response with 2 non-empty URLs + 2 empty objects settles on 2 (never `data.length = 4`!)
      //    (`dall-e-3` price = $0.04 = 20,000 quota per image -> 2 images = 40,000 quota)
      const userBeforeImg = await nodeA.quotaStore.getUserQuota(1, true);
      upstreamFetchHandler = async (_url, init) => {
        const sent = JSON.parse(String(init?.body ?? '{}')) as {n?: number};
        expect(sent.n).toBe(3);
        return new Response(
          JSON.stringify({
            created: 1760000000,
            data: [
              {url: 'https://img.test/a.png'},
              {},
              {revised_prompt: 'empty payload entry'},
              {url: 'https://img.test/b.png'},
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      };

      const imgGenRes = await request(nodeA.app)
        .post('/v1/images/generations')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({model: 'dall-e-3', prompt: 'two lighthouses', n: 1});
      expect(imgGenRes.status).toBe(200);
      const userAfterImg = await nodeA.quotaStore.getUserQuota(1, true);
      expect(userBeforeImg - userAfterImg).toBe(40_000); // 2 * $0.04 * 500,000!

      // 5. Image Generations with `stream: true` over JSON upstream -> re-emits SSE dropping entries without payload
      const imgSseReemit = await request(nodeA.app)
        .post('/v1/images/generations')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({model: 'dall-e-3', prompt: 'sse reemit', n: 1, stream: true});
      expect(imgSseReemit.status).toBe(200);
      expect(imgSseReemit.headers['content-type']).toContain(
        'text/event-stream',
      );
      const emittedDataLines = imgSseReemit.text
        .split('\n')
        .filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'));
      expect(emittedDataLines).toHaveLength(2); // Empty `{}` & prompt-only entries dropped!

      // 6. Real SSE Image stream producing 4 images when 3 were reserved -> charges all 4 (80,000 quota)!
      const userBeforeExtraSse = await nodeA.quotaStore.getUserQuota(1, true);
      upstreamFetchHandler = async () =>
        makeSseStreamResponse([
          `data: ${JSON.stringify({type: 'image_generation.partial_image', partial_image_index: 0, b64_json: 'PARTIAL'})}\n\n`,
          `data: ${JSON.stringify({type: 'image_generation.completed', b64_json: 'IMG1'})}\n\n`,
          `data: ${JSON.stringify({type: 'image_generation.completed', b64_json: 'IMG2'})}\n\n`,
          `data: ${JSON.stringify({type: 'image_generation.completed', b64_json: 'IMG3'})}\n\n`,
          `data: ${JSON.stringify({type: 'image_generation.completed', b64_json: 'IMG4'})}\n\n`,
          'data: [DONE]\n\n',
        ]);

      const realImgSse = await request(nodeA.app)
        .post('/v1/images/generations')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({model: 'dall-e-3', prompt: '4 streamed images', stream: true});
      expect(realImgSse.status).toBe(200);
      const userAfterExtraSse = await nodeA.quotaStore.getUserQuota(1, true);
      expect(userBeforeExtraSse - userAfterExtraSse).toBe(80_000); // 4 * 20,000!

      // 7. `POST /v1/images/edits` with `multipart/form-data`
      upstreamFetchHandler = async (_url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('content-type')).toContain('multipart/form-data');
        return new Response(
          JSON.stringify({
            created: 1760000001,
            data: {b64_json: 'RURJVEVEX0lNQUdF'},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      };
      const editRes = await request(nodeA.app)
        .post('/v1/images/edits')
        .set('Authorization', `Bearer ${apiKey}`)
        .field('model', 'dall-e-3')
        .field('prompt', 'add clouds')
        .attach('image', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), {
          filename: 'input.png',
          contentType: 'image/png',
        });
      expect(editRes.status).toBe(200);

      // 8. Audio Speech (`POST /v1/audio/speech`) & Audio Transcription (`POST /v1/audio/transcriptions`)
      // Missing model on `/v1/audio/speech` rejected with 400
      const speechNoModel = await request(nodeA.app)
        .post('/v1/audio/speech')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({input: 'Hello world', voice: 'alloy'});
      expect(speechNoModel.status).toBe(400);

      // Valid `tts-1` speech (10 Unicode chars * ModelRatio 7.5 = 75 quota; `AudioCompletionRatio['tts-1'] === 0`)
      const wavOut = buildWavBytes(6, 8000);
      upstreamFetchHandler = async () =>
        new Response(wavOut, {
          status: 200,
          headers: {'Content-Type': 'audio/wav'},
        });
      const beforeTts = await nodeA.quotaStore.getUserQuota(1, true);
      const speechRes = await request(nodeA.app)
        .post('/v1/audio/speech')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({model: 'tts-1', input: '你好世界Hello!', voice: 'alloy'});
      expect(speechRes.status).toBe(200);
      expect(speechRes.headers['content-type']).toContain('audio/wav');
      const afterTts = await nodeA.quotaStore.getUserQuota(1, true);
      expect(beforeTts - afterTts).toBe(75); // 10 Unicode codepoints * 7.5!

      // `whisper-1` transcription: 60s WAV -> 1,000 tokens * ModelRatio 15 = 15,000 quota
      upstreamFetchHandler = async () =>
        new Response(JSON.stringify({text: 'transcribed hello'}), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        });
      const wav60 = buildWavBytes(60, 8000);
      const beforeWhisper = await nodeA.quotaStore.getUserQuota(1, true);
      const sttRes = await request(nodeA.app)
        .post('/v1/audio/transcriptions')
        .set('Authorization', `Bearer ${apiKey}`)
        .field('model', 'whisper-1')
        .attach('file', wav60, {
          filename: 'clip60s.wav',
          contentType: 'audio/wav',
        });
      expect(sttRes.status).toBe(200);
      expect(sttRes.body.text).toBe('transcribed hello');
      const afterWhisper = await nodeA.quotaStore.getUserQuota(1, true);
      expect(beforeWhisper - afterWhisper).toBe(15_000);

      // `.webm` transcription rejected with 400
      const webmRes = await request(nodeA.app)
        .post('/v1/audio/transcriptions')
        .set('Authorization', `Bearer ${apiKey}`)
        .field('model', 'whisper-1')
        .attach('file', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 1]), {
          filename: 'clip.webm',
          contentType: 'audio/webm',
        });
      expect(webmRes.status).toBe(400);

      // 9. Realtime WebSocket (`GET /v1/realtime?model=gpt-4o-realtime-preview`) on Node B across 2 turns
      //    Authenticating via `Sec-WebSocket-Protocol: realtime, openai-insecure-api-key.<key>`
      const beforeRealtime = await nodeB.quotaStore.getUserQuota(1, true);
      const rtWs = new WebSocket(
        `ws://127.0.0.1:${portB}/v1/realtime?model=gpt-4o-realtime-preview`,
        ['realtime', `openai-insecure-api-key.${apiKey}`],
      );

      const rtEvents: Array<Record<string, unknown>> = [];
      const rtTurnsComplete = new Promise<void>((resolve) => {
        let doneCount = 0;
        rtWs.on('message', (raw) => {
          const ev = JSON.parse(raw.toString('utf8')) as Record<
            string,
            unknown
          >;
          rtEvents.push(ev);
          if (ev.type === 'session.created') {
            rtWs.send(JSON.stringify({type: 'response.create', turn_id: 1}));
          } else if (ev.type === 'response.done') {
            doneCount += 1;
            if (doneCount === 1) {
              rtWs.send(JSON.stringify({type: 'response.create', turn_id: 2}));
            } else if (doneCount === 2) {
              resolve();
            }
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        rtWs.once('open', () => resolve());
        rtWs.once('error', reject);
      });
      expect(rtWs.protocol).toBe('realtime');
      await rtTurnsComplete;

      // Close Realtime WS cleanly and verify usage across both turns is charged ONCE (no double debit at close!)
      await new Promise<void>((resolve) => {
        rtWs.once('close', () => resolve());
        rtWs.close(1000, 'done');
      });
      // Allow async close settlement queue to flush
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      const afterRealtime = await nodeB.quotaStore.getUserQuota(1, true);
      // Each turn: inText=20, inAudio=100 (audioRatio=8 -> 800), outText=10 (locked compRatio=4 -> 40), outAudio=50 (audioRatio=8 * audioCompRatio=1 -> 400)
      // Per turn weighted tokens = 20 + 800 + 40 + 400 = 1260; 2 turns = 2520 * ModelRatio(2.5) = 6,300 quota (charged once across PreWss + PostWss)!
      expect(beforeRealtime - afterRealtime).toBe(6_300);

      // 10. Responses WebSocket (`GET /v1/responses`) on Node B:
      //     multi-turn, 409 overlap rejection, and <1s cluster-wide eviction when Node A disables the channel!
      let releaseSlowUpstream: (() => void) | null = null;
      let notifySlowStarted: (() => void) | null = null;
      const slowUpstreamEntered = new Promise<void>((resolve) => {
        notifySlowStarted = resolve;
      });
      upstreamFetchHandler = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          input?: string;
        };
        if (body.input === 'slow-turn') {
          notifySlowStarted?.();
          await new Promise<void>((resolve) => {
            releaseSlowUpstream = resolve;
          });
        }
        return makeSseStreamResponse([
          `data: ${JSON.stringify({type: 'response.output_text.delta', delta: 'ok'})}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_ws_1',
              model: 'gpt-4.1',
              status: 'completed',
              usage: {input_tokens: 10, output_tokens: 5, total_tokens: 15},
            },
          })}\n\n`,
        ]);
      };

      const respWs = new WebSocket(`ws://127.0.0.1:${portB}/v1/responses`, [
        'responses',
        `openai-insecure-api-key.${apiKey}`,
      ]);
      await new Promise<void>((resolve, reject) => {
        respWs.once('open', () => resolve());
        respWs.once('error', reject);
      });
      expect(respWs.protocol).toBe('responses');

      const respEvents: Array<Record<string, unknown>> = [];
      respWs.on('message', (raw) => {
        respEvents.push(
          JSON.parse(raw.toString('utf8')) as Record<string, unknown>,
        );
      });

      // Start a slow turn 1 and immediately fire an overlapping `response.create` -> must receive 409!
      respWs.send(
        JSON.stringify({
          type: 'response.create',
          event_id: 'ev_1',
          response: {model: 'gpt-4.1', input: 'slow-turn'},
        }),
      );
      await slowUpstreamEntered;
      respWs.send(
        JSON.stringify({
          type: 'response.create',
          event_id: 'ev_overlap',
          response: {model: 'gpt-4.1', input: 'overlap'},
        }),
      );
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (respEvents.some((e) => e.type === 'error' && e.status === 409)) {
            clearInterval(timer);
            resolve();
          }
        }, 10);
      });
      const conflictEvent = respEvents.find(
        (e) => e.type === 'error' && e.status === 409,
      );
      expect(conflictEvent).toBeDefined();

      // Finish turn 1, then run turn 2 on the same locked connection
      const releaseFn = releaseSlowUpstream as (() => void) | null;
      releaseFn?.();
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (respEvents.some((e) => e.type === 'response.completed')) {
            clearInterval(timer);
            resolve();
          }
        }, 15);
      });

      const completedBeforeTurn2 = respEvents.filter(
        (e) => e.type === 'response.completed',
      ).length;
      respWs.send(
        JSON.stringify({
          type: 'response.create',
          event_id: 'ev_2',
          response: {model: 'gpt-4.1', input: 'fast-turn-2'},
        }),
      );
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (
            respEvents.filter((e) => e.type === 'response.completed').length >
            completedBeforeTurn2
          ) {
            clearInterval(timer);
            resolve();
          }
        }, 15);
      });

      // 11. Cluster-wide eviction (< 1 second): open an additional Realtime WS on Node B,
      //     then disable `mainChannelId` on Node A -> both `respWs` and `rtWs2` on Node B must close within 1s!
      const rtWs2 = new WebSocket(
        `ws://127.0.0.1:${portB}/v1/realtime?model=gpt-4o-realtime-preview`,
        ['realtime', `openai-insecure-api-key.${apiKey}`],
      );
      await new Promise<void>((resolve, reject) => {
        rtWs2.once('open', () => resolve());
        rtWs2.once('error', reject);
      });
      expect(nodeB.wsManager.activeCount()).toBe(2);

      const closePromise = Promise.all([
        new Promise<number>((resolve) =>
          respWs.once('close', (code) => resolve(code)),
        ),
        new Promise<number>((resolve) =>
          rtWs2.once('close', (code) => resolve(code)),
        ),
      ]);

      const evictStartMs = Date.now();
      const disableRes = await request(nodeA.app)
        .post(`/api/channel/${mainChannelId}/status`)
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({status: 2});
      expect(disableRes.status).toBe(200);

      const [respCloseCode, rt2CloseCode] = await closePromise;
      expect(respCloseCode).toBe(1008);
      expect(rt2CloseCode).toBe(1008);
      // Server close callbacks can run after both client close events.
      await expect
        .poll(() => nodeB.wsManager.activeCount(), {
          interval: 10,
          timeout: 1000,
        })
        .toBe(0);
      expect(Date.now() - evictStartMs).toBeLessThan(1000);
    } finally {
      nodeA.dispose();
      nodeB.dispose();
      await Promise.allSettled([
        new Promise<void>((r) => serverA.close(() => r())),
        new Promise<void>((r) => serverB.close(() => r())),
        new Promise<void>((r) => upstreamWss.close(() => r())),
        new Promise<void>((r) => upstreamHttp.close(() => r())),
      ]);
    }
  });
});
