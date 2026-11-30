import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  ChannelType,
} from '../../services/channel_service/domain/channel.js';
import {findChannelById} from '../../services/channel_service/repository/channel_repository.js';
import {ChannelCacheManager} from '../../services/channel_service/service/channel_cache_service.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from '../unit/valkey_lua_test_helper.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

describe('Phase 3 end-to-end backend acceptance criteria', () => {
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
      path.join(os.tmpdir(), 'openrouter-phase3-web-'),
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

  it('verifies OpenAI sync & SSE streaming chat, tool calls, embeddings, moderations, rerank, 429/500 failover, 401 auto-disable & manual-disable preservation, auto-recovery, Playground, and consume logs', async () => {
    const clockMs = 1_755_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);

    const upstreamCalls: Array<{
      url: string;
      authHeader: string | null;
      body: Record<string, unknown>;
    }> = [];
    let primaryMode: 'ok' | '429' | '500' | '401' | 'slow-hang' = 'ok';
    let abortObserved = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('authorization') ?? headers.get('api-key');
      let parsedBody: Record<string, unknown> = {};
      if (typeof init?.body === 'string') {
        parsedBody = JSON.parse(init.body) as Record<string, unknown>;
      } else if (Buffer.isBuffer(init?.body)) {
        parsedBody = JSON.parse(init.body.toString('utf8')) as Record<
          string,
          unknown
        >;
      }
      upstreamCalls.push({url, authHeader, body: parsedBody});

      const isPrimary = url.startsWith('https://primary.openai.test');

      if (isPrimary && primaryMode === 'slow-hang') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortObserved = true;
            reject(new Error('Aborted by client disconnect'));
          });
          // Send SSE header immediately, then hang body read until client disconnects
        });
      }

      if (url.startsWith('https://hang-stream.openai.test')) {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              enc.encode(
                'data: {"id":"c1","object":"chat.completion.chunk","created":1755000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"First "},"finish_reason":null}]}\n\n',
              ),
            );
            ctrl.enqueue(
              enc.encode(
                'data: {"id":"c1","object":"chat.completion.chunk","created":1755000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"Second "},"finish_reason":null}]}\n\n',
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              abortObserved = true;
              try {
                ctrl.close();
              } catch {
                // Already closed
              }
            });
          },
          cancel() {
            abortObserved = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Oneapi-Request-Id': 'up-stream-disconnect-1',
          },
        });
      }

      if (isPrimary && (primaryMode === '429' || primaryMode === '500')) {
        const code = primaryMode === '429' ? 429 : 500;
        return new Response(
          JSON.stringify({
            error: {
              message: `Simulated upstream ${code} transient error`,
              type: 'upstream_error',
              code: `err_${code}`,
            },
          }),
          {status: code, headers: {'Content-Type': 'application/json'}},
        );
      }

      if (isPrimary && primaryMode === '401') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Incorrect API key provided: sk-primary-bad-key-123456',
              type: 'invalid_request_error',
              code: 'invalid_api_key',
            },
          }),
          {status: 401, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Embeddings
      if (url.endsWith('/v1/embeddings')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {object: 'embedding', index: 0, embedding: [0.12, -0.34, 0.56]},
            ],
            model: String(parsedBody.model ?? 'text-embedding-3-small'),
            usage: {prompt_tokens: 6, completion_tokens: 0, total_tokens: 6},
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Oneapi-Request-Id': 'up-emb-001',
            },
          },
        );
      }

      // Moderations (no usage in upstream payload -> backend injects estimated usage)
      if (url.endsWith('/v1/moderations')) {
        return new Response(
          JSON.stringify({
            id: 'modr-1',
            model: String(parsedBody.model ?? 'text-moderation-stable'),
            results: [{flagged: false, categories: {}}],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Rerank
      if (url.endsWith('/v1/rerank')) {
        return new Response(
          JSON.stringify({
            id: 'rerank-1',
            results: [
              {index: 1, relevance_score: 0.98},
              {index: 0, relevance_score: 0.41},
            ],
            usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 18},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Legacy completions
      if (url.endsWith('/v1/completions')) {
        return new Response(
          JSON.stringify({
            id: 'cmpl-1',
            object: 'text_completion',
            created: 1755000000,
            model: String(parsedBody.model ?? 'gpt-3.5-turbo-instruct'),
            choices: [{index: 0, text: ' world!', finish_reason: 'stop'}],
            usage: {prompt_tokens: 4, completion_tokens: 2, total_tokens: 6},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Chat Completions: Streaming vs Sync
      if (parsedBody.stream === true) {
        const encoder = new TextEncoder();
        const wantToolCall = Boolean(
          Array.isArray(parsedBody.tools) && parsedBody.tools.length > 0,
        );
        const largeTextPadding = 'A'.repeat(70_000); // > 64 KiB single JSON line!

        const frames = wantToolCall
          ? [
              `data: ${JSON.stringify({
                id: 'chatcmpl-tool-stream',
                object: 'chat.completion.chunk',
                created: 1755000000,
                model: 'gpt-4o',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_weather_1',
                          type: 'function',
                          function: {
                            name: 'get_weather',
                            arguments: '{"city":"San Francisco"}',
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              })}\n\n`,
              // Deliberately omit upstream `usage` to exercise Tier 3 `tokenkit.estimate + 7 * toolCount`!
              'data: [DONE]\n\n',
            ]
          : [
              `data: ${JSON.stringify({
                id: 'chatcmpl-stream-1',
                object: 'chat.completion.chunk',
                created: 1755000000,
                model: 'gpt-4o',
                choices: [
                  {
                    index: 0,
                    delta: {role: 'assistant', content: 'Hello '},
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({
                id: 'chatcmpl-stream-1',
                object: 'chat.completion.chunk',
                created: 1755000000,
                model: 'gpt-4o',
                choices: [
                  {
                    index: 0,
                    delta: {
                      content: `stream! ${largeTextPadding.slice(0, 12)}`,
                    },
                    finish_reason: 'stop',
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({
                id: 'chatcmpl-stream-1',
                object: 'chat.completion.chunk',
                created: 1755000000,
                model: 'gpt-4o',
                choices: [],
                usage: {
                  prompt_tokens: 12,
                  completion_tokens: 8,
                  total_tokens: 20,
                },
              })}\n\n`,
              'data: [DONE]\n\n',
            ];

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const f of frames) {
              controller.enqueue(encoder.encode(f));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'X-Oneapi-Request-Id': isPrimary
              ? 'up-primary-sse'
              : 'up-backup-sse',
          },
        });
      }

      // Sync Chat Completions
      const hasTools =
        Array.isArray(parsedBody.tools) && parsedBody.tools.length > 0;
      return new Response(
        JSON.stringify({
          id: isPrimary ? 'chatcmpl-primary' : 'chatcmpl-backup',
          object: 'chat.completion',
          created: 1755000000,
          model: String(parsedBody.model ?? 'gpt-4o'),
          choices: [
            {
              index: 0,
              message: hasTools
                ? {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_sync_1',
                        type: 'function',
                        function: {
                          name: 'get_weather',
                          arguments: '{"city":"Tokyo"}',
                        },
                      },
                    ],
                  }
                : {
                    role: 'assistant',
                    content: isPrimary
                      ? 'Reply from primary channel'
                      : 'Reply from backup channel',
                  },
              finish_reason: hasTools ? 'tool_calls' : 'stop',
            },
          ],
          usage: {
            prompt_tokens: 14,
            completion_tokens: 9,
            total_tokens: 23,
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Oneapi-Request-Id': isPrimary
              ? 'up-primary-sync'
              : 'up-backup-sync',
          },
        },
      );
    };

    const config = loadAppConfig({
      SESSION_SECRET: 'phase3-acceptance-session-secret',
      CRYPTO_SECRET: 'phase3-acceptance-crypto-secret',
      FRONTEND_BUILD_DIR: staticBuildDir,
      CRITICAL_RATE_LIMIT: '500',
      GLOBAL_API_RATE_LIMIT: '5000',
      PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'false',
      ERROR_LOG_ENABLED: 'true',
    });

    const optionCenter = new OptionCenter();
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
    });
    await setupManager.checkSetupAtStartup(db);
    await optionCenter.loadFromDatabase(db);

    const channelCache = new ChannelCacheManager({
      db,
      valkey: valkeySim.client,
      memoryCacheEnabled: true,
      syncFrequencySeconds: 60,
      nowSeconds: () => Math.floor(clockMs / 1000),
    });
    await channelCache.initChannelCacheWithSelfHealing();

    const created = createApp({
      config,
      db,
      optionCenter,
      setupManager,
      valkeyClient: valkeySim.client,
      channelCache,
      argon2Overrides: FAST_ARGON2,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });
    const app = created.app;

    try {
      // 1. Initialize root account & login
      const setupRes = await request(app).post('/api/setup').send({
        username: 'rootp3',
        password: 'RootPassword123!',
        confirmPassword: 'RootPassword123!',
        SelfUseModeEnabled: true,
        DemoSiteEnabled: false,
      });
      expect(setupRes.status).toBe(200);

      const loginRes = await request(app).post('/api/user/login').send({
        username: 'rootp3',
        password: 'RootPassword123!',
      });
      expect(loginRes.status).toBe(200);
      const rootBearer = `Bearer ${loginRes.body.data.access_token as string}`;

      // Configure RetryTimes = 2, AutomaticDisableChannelEnabled = true, AutomaticEnableChannelEnabled = true
      for (const [key, value] of [
        ['RetryTimes', '2'],
        ['AutomaticDisableChannelEnabled', 'true'],
        ['AutomaticEnableChannelEnabled', 'true'],
      ] as const) {
        const optRes = await request(app)
          .post('/api/option/')
          .set('Authorization', rootBearer)
          .send({key, value});
        expect(optRes.status).toBe(200);
      }

      // 2. Create Primary (priority 10) & Backup (priority 5) OpenAI channels + Manually Disabled channel
      const primaryCreateRes = await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'Primary-OpenAI',
            type: ChannelType.OpenAI,
            key: 'sk-primary-upstream-secret',
            base_url: 'https://primary.openai.test',
            models:
              'gpt-4o,gpt-3.5-turbo-instruct,text-embedding-3-small,text-moderation-stable,jina-reranker-v2',
            group: 'default',
            priority: 10,
            weight: 10,
            auto_ban: 1,
          },
        });
      expect(primaryCreateRes.status).toBe(200);

      const backupCreateRes = await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'Backup-OpenAI',
            type: ChannelType.OpenAI,
            key: 'sk-backup-upstream-secret',
            base_url: 'https://backup.openai.test',
            models:
              'gpt-4o,gpt-3.5-turbo-instruct,text-embedding-3-small,text-moderation-stable,jina-reranker-v2',
            group: 'default',
            priority: 5,
            weight: 10,
            auto_ban: 1,
          },
        });
      expect(backupCreateRes.status).toBe(200);

      const listChRes = await request(app)
        .get('/api/channel/?p=1&page_size=20')
        .set('Authorization', rootBearer);
      const chItems = listChRes.body.data.items as Array<{
        id: number;
        name: string;
      }>;
      const primaryId = chItems.find((c) => c.name === 'Primary-OpenAI')!.id;
      const backupId = chItems.find((c) => c.name === 'Backup-OpenAI')!.id;

      // Issue relay sk- key
      const createTokRes = await request(app)
        .post('/api/token/')
        .set('Authorization', rootBearer)
        .send({
          name: 'phase3-sdk-key',
          unlimited_quota: true,
          expired_time: -1,
        });
      expect(createTokRes.status).toBe(200);
      const listTokRes = await request(app)
        .get('/api/token/?p=1&page_size=10')
        .set('Authorization', rootBearer);
      const tokenId = (listTokRes.body.data.items as Array<{id: number}>)[0]!
        .id;
      const revealKeyRes = await request(app)
        .post(`/api/token/${tokenId}/key`)
        .set('Authorization', rootBearer);
      const skKey = revealKeyRes.body.data.key as string;
      expect(skKey.startsWith('sk-')).toBe(true);

      // 3. Protocol-aware model lists (`OpenAI`, `Anthropic`, `Gemini`) & 11 `501 Not Implemented` placeholders
      const oaiModels = await request(app)
        .get('/v1/models')
        .set('Authorization', `Bearer ${skKey}`);
      expect(oaiModels.status).toBe(200);
      expect(oaiModels.body.object).toBe('list');

      const claudeModels = await request(app)
        .get('/v1/models')
        .set('x-api-key', skKey)
        .set('anthropic-version', '2023-06-01');
      expect(claudeModels.status).toBe(200);
      expect(claudeModels.body.has_more).toBe(false);
      expect(Array.isArray(claudeModels.body.data)).toBe(true);

      const geminiModelsViaHeader = await request(app)
        .get('/v1/models')
        .set('x-goog-api-key', skKey);
      expect(geminiModelsViaHeader.status).toBe(200);
      expect(Array.isArray(geminiModelsViaHeader.body.models)).toBe(true);

      const retrieveClaudeModel = await request(app)
        .get('/v1/models/gpt-4o')
        .set('x-api-key', skKey)
        .set('anthropic-version', '2023-06-01');
      expect(retrieveClaudeModel.status).toBe(200);
      expect(retrieveClaudeModel.body.type).toBe('model');

      for (const [method, routePath] of [
        ['post', '/v1/images/variations'],
        ['get', '/v1/files'],
        ['post', '/v1/files'],
        ['delete', '/v1/files/file_1'],
        ['get', '/v1/files/file_1/content'],
        ['post', '/v1/fine-tunes'],
        ['get', '/v1/fine-tunes'],
        ['get', '/v1/fine-tunes/ft_1'],
        ['post', '/v1/fine-tunes/ft_1/cancel'],
        ['get', '/v1/fine-tunes/ft_1/events'],
        ['delete', '/v1/models/gpt-4o'],
      ] as const) {
        const res501 = await request(app)
          [method](routePath)
          .set('Authorization', `Bearer ${skKey}`);
        expect(res501.status, `${method} ${routePath}`).toBe(501);
        expect(res501.body.error.code).toBe('api_not_implemented');
      }

      // 4. Sync chat, tool calls, legacy completions, embeddings, moderations (default model), and rerank
      const syncChatRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skKey}`)
        .send({
          model: 'gpt-4o',
          temperature: 0, // explicit zero preserved!
          messages: [{role: 'user', content: 'Hello gateway'}],
        });
      expect(syncChatRes.status).toBe(200);
      expect(syncChatRes.body.choices[0].message.content).toBe(
        'Reply from primary channel',
      );
      expect(upstreamCalls.at(-1)?.body.temperature).toBe(0);

      const syncToolRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skKey}`)
        .send({
          model: 'gpt-4o',
          messages: [{role: 'user', content: 'Weather in Tokyo?'}],
          tools: [
            {
              type: 'function',
              function: {name: 'get_weather', parameters: {type: 'object'}},
            },
          ],
        });
      expect(syncToolRes.status).toBe(200);
      expect(
        syncToolRes.body.choices[0].message.tool_calls[0].function.name,
      ).toBe('get_weather');

      // SSE Streaming chat + SSE tool call (Tier 3 local usage fallback +7 tokens/tool)
      const streamChatRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skKey}`)
        .send({
          model: 'gpt-4o',
          stream: true,
          messages: [{role: 'user', content: 'Stream please'}],
        });
      expect(streamChatRes.status).toBe(200);
      expect(streamChatRes.headers['content-type']).toContain(
        'text/event-stream',
      );
      expect(streamChatRes.headers['content-encoding']).toBeUndefined(); // NEVER gzipped!
      expect(streamChatRes.text).toContain('Hello ');
      expect(streamChatRes.text).toContain('data: [DONE]');

      const streamToolRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skKey}`)
        .send({
          model: 'gpt-4o',
          stream: true,
          messages: [{role: 'user', content: 'Stream tool call'}],
          tools: [{type: 'function', function: {name: 'get_weather'}}],
        });
      expect(streamToolRes.status).toBe(200);
      expect(streamToolRes.text).toContain('get_weather');
      expect(streamToolRes.text).toContain('"usage":'); // Synthetic usage chunk injected!

      const embRes = await request(app)
        .post('/v1/embeddings')
        .set('Authorization', `Bearer ${skKey}`)
        .send({model: 'text-embedding-3-small', input: 'Embed me'});
      expect(embRes.status).toBe(200);
      expect(embRes.body.data[0].embedding).toEqual([0.12, -0.34, 0.56]);

      const modRes = await request(app)
        .post('/v1/moderations')
        .set('Authorization', `Bearer ${skKey}`)
        .send({input: 'Check safety with default model'});
      expect(modRes.status).toBe(200);
      expect(modRes.body.model).toBe('text-moderation-stable');

      const rerankRes = await request(app)
        .post('/v1/rerank')
        .set('Authorization', `Bearer ${skKey}`)
        .send({
          model: 'jina-reranker-v2',
          query: 'best database',
          documents: ['PostgreSQL', 'Flat file'],
        });
      expect(rerankRes.status).toBe(200);
      expect(rerankRes.body.usage.prompt_tokens).toBe(18);

      // 5. Transparent failover on Primary `429` and `500` -> Backup succeeds!
      for (const errMode of ['429', '500'] as const) {
        primaryMode = errMode;
        const failoverRes = await request(app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${skKey}`)
          .send({
            model: 'gpt-4o',
            messages: [{role: 'user', content: `Failover on ${errMode}`}],
          });
        expect(failoverRes.status).toBe(200);
        expect(failoverRes.body.choices[0].message.content).toBe(
          'Reply from backup channel',
        );
      }

      // Primary should STILL be enabled after 429/500 (not disabling codes)
      expect((await findChannelById(db, primaryId, false))?.status).toBe(
        CHANNEL_STATUS_ENABLED,
      );

      // 6. Simulated `401` on Primary -> fails over to Backup AND auto-disables Primary (`status = 3`)!
      primaryMode = '401';
      const autoDisableFailoverRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skKey}`)
        .send({
          model: 'gpt-4o',
          messages: [{role: 'user', content: 'Trigger 401 auto-disable'}],
        });
      expect(autoDisableFailoverRes.status).toBe(200);
      expect(autoDisableFailoverRes.body.choices[0].message.content).toBe(
        'Reply from backup channel',
      );

      // Allow async disable promise to settle
      await new Promise((r) => setTimeout(r, 50));
      expect((await findChannelById(db, primaryId, false))?.status).toBe(
        CHANNEL_STATUS_AUTO_DISABLED,
      );

      // 7. Auto-recovery (`ShouldEnableChannel`): when Primary recovers (`ok`) and `GET /api/channel/test/:id` probes it,
      // it automatically re-enables Primary (`status = 1`)!
      primaryMode = 'ok';
      const probeRecoverRes = await request(app)
        .get(`/api/channel/test/${primaryId}`)
        .set('Authorization', rootBearer);
      expect(probeRecoverRes.status).toBe(200);
      expect(probeRecoverRes.body.success).toBe(true);
      expect((await findChannelById(db, primaryId, false))?.status).toBe(
        CHANNEL_STATUS_ENABLED,
      );

      // 8. Manual disable (`status = 2`) is NEVER overwritten by `401` auto-disable NOR recovered by `ShouldEnableChannel`!
      const manualDisableRes = await request(app)
        .post(`/api/channel/${primaryId}`)
        .set('Authorization', rootBearer)
        .send({id: primaryId, status: CHANNEL_STATUS_MANUALLY_DISABLED});
      expect(manualDisableRes.status).toBe(200);
      expect((await findChannelById(db, primaryId, false))?.status).toBe(
        CHANNEL_STATUS_MANUALLY_DISABLED,
      );

      primaryMode = '401';
      const probeManual401 = await request(app)
        .get(`/api/channel/test/${primaryId}`)
        .set('Authorization', rootBearer);
      expect(probeManual401.status).toBe(200);
      expect(probeManual401.body.success).toBe(false);
      expect((await findChannelById(db, primaryId, false))?.status).toBe(
        CHANNEL_STATUS_MANUALLY_DISABLED,
      );

      primaryMode = 'ok';
      const probeManualOk = await request(app)
        .get(`/api/channel/test/${primaryId}`)
        .set('Authorization', rootBearer);
      expect(probeManualOk.status).toBe(200);
      expect(probeManualOk.body.success).toBe(true);
      expect((await findChannelById(db, primaryId, false))?.status).toBe(
        CHANNEL_STATUS_MANUALLY_DISABLED,
      );

      // 9. Playground (`POST /pg/chat/completions`) with console session `UserAuth`
      const pgStreamRes = await request(app)
        .post('/pg/chat/completions')
        .set('Authorization', rootBearer)
        .send({
          model: 'gpt-4o',
          group: 'default',
          stream: true,
          messages: [{role: 'user', content: 'Playground hello'}],
        });
      expect(pgStreamRes.status).toBe(200);
      expect(pgStreamRes.text).toContain('Hello ');

      // 10. Consume & Error Logs + Role Isolation (`/api/log`, `/api/log/self`, `/api/log/stat`, `/api/log/token`)
      const adminLogsRes = await request(app)
        .get('/api/log?p=1&page_size=50')
        .set('Authorization', rootBearer);
      expect(adminLogsRes.status).toBe(200);
      const adminLogs = adminLogsRes.body.data.items as Array<{
        type: number;
        token_name: string;
        channel_name: string;
        other: string;
      }>;
      expect(adminLogs.length).toBeGreaterThanOrEqual(8);
      // Verify failover retry chain `use_channel` is visible in admin view
      const failoverLog = adminLogs.find((l) =>
        l.other.includes(`"${primaryId}","${backupId}"`),
      );
      expect(failoverLog).toBeDefined();
      expect(adminLogs.some((l) => l.token_name === 'playground-default')).toBe(
        true,
      );

      // User self logs strip `admin_info` and clear `channel_name`!
      const selfLogsRes = await request(app)
        .get('/api/log/self?p=1&page_size=50')
        .set('Authorization', rootBearer);
      expect(selfLogsRes.status).toBe(200);
      const selfLogs = selfLogsRes.body.data.items as Array<{
        channel_name: string;
        other: string;
      }>;
      expect(selfLogs.length).toBeGreaterThan(0);
      for (const sl of selfLogs) {
        expect(sl.channel_name).toBe('');
        expect(sl.other).not.toContain('admin_info');
      }

      const statRes = await request(app)
        .get('/api/log/stat')
        .set('Authorization', rootBearer);
      expect(statRes.status).toBe(200);
      expect(statRes.body.data.rpm).toBeGreaterThan(0);
      expect(statRes.body.data.tpm).toBeGreaterThan(0);

      const tokenLogsRes = await request(app)
        .get('/api/log/token')
        .set('Authorization', `Bearer ${skKey}`);
      expect(tokenLogsRes.status).toBe(200);
      expect(Array.isArray(tokenLogsRes.body.data)).toBe(true);
      expect(tokenLogsRes.body.data.length).toBeGreaterThan(0);

      // 11. Client disconnect during active SSE stream immediately triggers upstream `AbortController.abort()`!
      const hangCreateRes = await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'Hang-Stream-OpenAI',
            type: ChannelType.OpenAI,
            key: 'sk-hang-key',
            base_url: 'https://hang-stream.openai.test',
            models: 'gpt-hang-test',
            group: 'default',
            priority: 20,
            weight: 10,
          },
        });
      expect(hangCreateRes.status).toBe(200);

      const liveServer = http.createServer(app);
      await new Promise<void>((resolve) =>
        liveServer.listen(0, '127.0.0.1', () => resolve()),
      );
      try {
        const addr = liveServer.address() as {port: number};
        await new Promise<void>((resolve, reject) => {
          const clientReq = http.request(
            {
              host: '127.0.0.1',
              port: addr.port,
              path: '/v1/chat/completions',
              method: 'POST',
              headers: {
                Authorization: `Bearer ${skKey}`,
                'Content-Type': 'application/json',
              },
            },
            (clientRes) => {
              expect(clientRes.statusCode).toBe(200);
              clientRes.once('data', () => {
                // Immediately destroy client TCP socket after first SSE chunk arrives!
                clientRes.destroy();
                clientReq.destroy();
                resolve();
              });
            },
          );
          clientReq.on('error', (e) => {
            if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET') {
              reject(e);
            }
          });
          clientReq.write(
            JSON.stringify({
              model: 'gpt-hang-test',
              stream: true,
              messages: [{role: 'user', content: 'abort me'}],
            }),
          );
          clientReq.end();
        });

        await new Promise((r) => setTimeout(r, 80));
        expect(abortObserved).toBe(true);
      } finally {
        liveServer.closeAllConnections();
        await new Promise<void>((resolve) => liveServer.close(() => resolve()));
      }
    } finally {
      created.dispose();
    }
  });
});
