import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {eq} from 'drizzle-orm';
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
import {MAX_QUOTA} from '../../services/billing_service/domain/quota_math.js';
import {DEFAULT_VENDOR_DISPLAY_IDS} from '../../services/billing_service/service/pricing_catalog_service.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {vendors} from '../../services/channel_service/domain/vendor.js';
import {ChannelCacheManager} from '../../services/channel_service/service/channel_cache_service.js';
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {tokens} from '../../services/token_service/domain/token.js';
import {users} from '../../services/user_service/domain/user.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from '../unit/valkey_lua_test_helper.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

describe('Phase 4 end-to-end backend acceptance criteria', () => {
  let staticBuildDir: string;

  beforeAll(async () => {
    staticBuildDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'openrouter-phase4-web-'),
    );
    await fs.writeFile(
      path.join(staticBuildDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
      'utf8',
    );
  });

  afterAll(async () => {
    if (staticBuildDir) {
      await fs.rm(staticBuildDir, {recursive: true, force: true});
    }
  });

  it('counts concurrent requests with or without Valkey, handles failed and partial requests, and preserves pricing and safety validation', async () => {
    const pglite = new PGlite();
    const db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    const clockMs = 1_765_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);
    const logLines: string[] = [];

    let upstreamMode:
      | 'normal'
      | 'hold-concurrent'
      | 'fail-500'
      | 'overflow-usage'
      | 'grok-safety-1'
      | 'grok-safety-2' = 'normal';
    let backupAttempts = 0;

    let releaseConcurrentBarrier!: () => void;
    let concurrentBarrierPromise = new Promise<void>((resolve) => {
      releaseConcurrentBarrier = resolve;
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('https://backup.xai.test')) {
        backupAttempts += 1;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-backup',
            object: 'chat.completion',
            created: 1765000000,
            model: 'grok-3',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'backup'},
                finish_reason: 'stop',
              },
            ],
            usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      if (url.startsWith('https://stream-abandon.openai.test')) {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              enc.encode(
                'data: {"id":"c1","object":"chat.completion.chunk","created":1765000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"Partial output chunk one "},"finish_reason":null}]}\n\n',
              ),
            );
            ctrl.enqueue(
              enc.encode(
                'data: {"id":"c1","object":"chat.completion.chunk","created":1765000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"and chunk two"},"finish_reason":null}]}\n\n',
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              try {
                ctrl.close();
              } catch {
                // Ignore already closed
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {'Content-Type': 'text/event-stream'},
        });
      }

      if (upstreamMode === 'hold-concurrent') {
        await concurrentBarrierPromise;
      } else if (upstreamMode === 'fail-500') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Upstream internal failure',
              type: 'server_error',
              code: 'upstream_500',
            },
          }),
          {status: 500, headers: {'Content-Type': 'application/json'}},
        );
      } else if (upstreamMode === 'overflow-usage') {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-overflow',
            object: 'chat.completion',
            created: 1765000000,
            model: 'high-price-model',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'huge'},
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 500_000_000,
              total_tokens: 500_000_100,
            },
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      } else if (
        upstreamMode === 'grok-safety-1' ||
        upstreamMode === 'grok-safety-2'
      ) {
        const msg =
          upstreamMode === 'grok-safety-1'
            ? 'Failed check: SAFETY_CHECK_TYPE_CSAM'
            : 'Content violates usage guidelines for safety';
        return new Response(
          JSON.stringify({
            error: {
              message: msg,
              type: 'invalid_request_error',
              code: 'content_policy_violation',
            },
          }),
          {status: 400, headers: {'Content-Type': 'application/json'}},
        );
      }

      return new Response(
        JSON.stringify({
          id: 'chatcmpl-ok',
          object: 'chat.completion',
          created: 1765000000,
          model: 'fixed-call-model',
          choices: [
            {
              index: 0,
              message: {role: 'assistant', content: 'ok'},
              finish_reason: 'stop',
            },
          ],
          usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15},
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    };

    const config = loadAppConfig({
      DATABASE_URL: 'postgres://pglite/phase4',
      SESSION_SECRET: 'phase4-session-secret-0123456789abcdef',
      CRYPTO_SECRET: 'phase4-crypto-secret-0123456789abcdef0',
      PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'false',
      FRONTEND_BUILD_DIR: staticBuildDir,
      MEMORY_CACHE_ENABLED: 'true',
      ERROR_LOG_ENABLED: 'true',
      GLOBAL_API_RATE_LIMIT: '10000',
      GLOBAL_WEB_RATE_LIMIT: '10000',
      CRITICAL_RATE_LIMIT: '10000',
    });

    const optionCenter = new OptionCenter();

    const channelCache = new ChannelCacheManager({
      db,
      valkey: valkeySim.client,
      memoryCacheEnabled: true,
      syncFrequencySeconds: 60,
    });

    const created = createApp({
      config,
      db,
      optionCenter,
      valkeyClient: valkeySim.client,
      channelCache,
      argon2Overrides: FAST_ARGON2,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
      writeLogLine: (line) => logLines.push(line),
    });

    try {
      const {app} = created;

      // 1. Setup root user & sign in
      await createRootAccount(db, {
        username: 'rootp4',
        email: 'rootp4@openrouter.test',
        password: 'RootPassword123!',
        argon2Overrides: FAST_ARGON2,
      });

      const loginRes = await request(app).post('/api/user/login').send({
        email: 'rootp4@openrouter.test',
        password: 'RootPassword123!',
      });
      expect(loginRes.status).toBe(200);
      const rootBearer = `Bearer ${loginRes.body.data.access_token as string}`;

      // Configure model prices & retry policy:
      // - `fixed-call-model`: $0.002 per call = 1,000 quota
      const optRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {
              key: 'ModelPrice',
              value: JSON.stringify({'fixed-call-model': 0.002}),
            },
            {
              key: 'InputPrice',
              value: JSON.stringify({
                'gpt-4o': 2.5,
                'high-price-model': 100,
                'grok-3': 3,
                'disabled-meta-model': 2,
              }),
            },
            {
              key: 'OutputPrice',
              value: JSON.stringify({
                'gpt-4o': 10,
                'high-price-model': 100,
                'grok-3': 3,
                'disabled-meta-model': 2,
                'gpt-4o-abandon': 10,
              }),
            },
            {key: 'RetryTimes', value: '2'},
          ],
        });
      expect(optRes.status).toBe(200);

      // Create channels: Primary OpenAI/xAI, Backup xAI, and Stream-Abandon channel
      for (const ch of [
        {
          name: 'Primary-General',
          type: ChannelType.OpenAI,
          key: 'sk-prim-p4',
          base_url: 'https://primary.openai.test',
          models:
            'fixed-call-model,gpt-4o,high-price-model,disabled-meta-model',
          priority: 20,
        },
        {
          name: 'Primary-Grok',
          type: ChannelType.Xai,
          key: 'sk-xai-prim',
          base_url: 'https://primary.xai.test',
          models: 'grok-3',
          priority: 20,
        },
        {
          name: 'Backup-Grok',
          type: ChannelType.Xai,
          key: 'sk-xai-back',
          base_url: 'https://backup.xai.test',
          models: 'grok-3',
          priority: 10,
        },
        {
          name: 'Abandon-Stream',
          type: ChannelType.OpenAI,
          key: 'sk-abandon',
          base_url: 'https://stream-abandon.openai.test',
          models: 'gpt-4o-abandon',
          priority: 20,
        },
      ]) {
        const cRes = await request(app)
          .post('/api/channel/')
          .set('Authorization', rootBearer)
          .send({mode: 'single', channel: ch});
        expect(cRes.status).toBe(200);
      }

      await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          key: 'InputPrice',
          value: JSON.stringify({
            'gpt-4o': 2.5,
            'gpt-4o-abandon': 2.5,
            'high-price-model': 100,
            'grok-3': 3,
            'disabled-meta-model': 2,
          }),
        });

      await channelCache.initChannelCacheWithSelfHealing();

      const createUserRes = await request(app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'lowbal',
          email: 'lowbal@openrouter.test',
          password: 'LowBalPassword123!',
          display_name: 'Low Balance User',
        });
      expect(createUserRes.status).toBe(200);

      const userLogin = await request(app).post('/api/user/login').send({
        email: 'lowbal@openrouter.test',
        password: 'LowBalPassword123!',
      });
      expect(userLogin.status).toBe(200);
      const lowUserId = userLogin.body.data.user.id as number;
      const lowUserBearer = `Bearer ${userLogin.body.data.access_token as string}`;

      const tokCreate = await request(app)
        .post('/api/token/')
        .set('Authorization', lowUserBearer)
        .send({
          name: 'lowbal-key',
          remain_quota: 0,
          unlimited_quota: false,
          expired_time: -1,
        });
      expect(tokCreate.status).toBe(200);

      const tokList = await request(app)
        .get('/api/token/?p=1&size=10')
        .set('Authorization', lowUserBearer);
      const tokId = tokList.body.data.items[0].id as number;
      const tokKeyRes = await request(app)
        .post(`/api/token/${tokId}/key`)
        .set('Authorization', lowUserBearer);
      const rawLowKey = (tokKeyRes.body.data.key as string).replace(/^sk-/, '');
      const lowSk = `sk-${rawLowKey}`;

      upstreamMode = 'hold-concurrent';
      const pending50 = Promise.all(
        Array.from({length: 50}, () =>
          request(app)
            .post('/v1/chat/completions')
            .set('Authorization', `Bearer ${lowSk}`)
            .send({
              model: 'fixed-call-model',
              messages: [{role: 'user', content: 'compete'}],
            }),
        ),
      );
      await new Promise((r) => setTimeout(r, 80));
      releaseConcurrentBarrier();
      const results50 = await pending50;

      const okCountValkey = results50.filter((r) => r.status === 200).length;

      expect(okCountValkey).toBe(50);
      const [lowUserAfterValkey] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      expect(lowUserAfterValkey?.usedQuota).toBe(50_000);
      expect(lowUserAfterValkey?.requestCount).toBe(50);

      const verifiedUserSnap = await created.authCache.getUserCache(lowUserId);
      expect(verifiedUserSnap).toBeDefined();
      expect(verifiedUserSnap).not.toHaveProperty('quota');

      const verifiedTokenSnap =
        await created.tokenCache.getCachedTokenByKey(rawLowKey);
      expect(verifiedTokenSnap).toBeDefined();
      const dbOnlyApp = createApp({
        config,
        db,
        optionCenter,
        valkeyClient: undefined,
        argon2Overrides: FAST_ARGON2,
        fetchFn: mockFetch,
        nowMs: () => clockMs,
        silentAccessLogs: true,
      });
      await dbOnlyApp.channelCache.initChannelCacheWithSelfHealing();
      try {
        concurrentBarrierPromise = new Promise<void>((resolve) => {
          releaseConcurrentBarrier = resolve;
        });
        upstreamMode = 'hold-concurrent';
        const pendingDb50 = Promise.all(
          Array.from({length: 50}, () =>
            request(dbOnlyApp.app)
              .post('/v1/chat/completions')
              .set('Authorization', `Bearer ${lowSk}`)
              .send({
                model: 'fixed-call-model',
                messages: [{role: 'user', content: 'compete db'}],
              }),
          ),
        );
        await new Promise((r) => setTimeout(r, 80));
        releaseConcurrentBarrier();
        const resDb50 = await pendingDb50;
        expect(resDb50.filter((r) => r.status === 200).length).toBe(50);
        const [afterDbOnly] = await db
          .select()
          .from(users)
          .where(eq(users.id, lowUserId));
        expect(afterDbOnly?.usedQuota).toBe(100_000);
        expect(afterDbOnly?.requestCount).toBe(100);
      } finally {
        dbOnlyApp.dispose();
      }

      const tok2Create = await request(app)
        .post('/api/token/')
        .set('Authorization', lowUserBearer)
        .send({
          name: 'lowbal-key-2',
          expired_time: -1,
        });
      expect(tok2Create.status).toBe(200);
      const tok2List = await request(app)
        .get('/api/token/?p=1&size=10')
        .set('Authorization', lowUserBearer);
      const tok2Id = (
        tok2List.body.data.items as Array<{id: number; name: string}>
      ).find((t) => t.name === 'lowbal-key-2')!.id;
      const tok2KeyRes = await request(app)
        .post(`/api/token/${tok2Id}/key`)
        .set('Authorization', lowUserBearer);
      const rawKey2 = (tok2KeyRes.body.data.key as string).replace(/^sk-/, '');
      const lowSk2 = `sk-${rawKey2}`;

      // 5. Failed requests leave usage unchanged.
      upstreamMode = 'fail-500';
      const failRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${lowSk2}`)
        .send({
          model: 'fixed-call-model',
          messages: [{role: 'user', content: 'will fail 500'}],
        });
      expect(failRes.status).toBe(500);

      const [userAfterFailure] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      const [tokAfterFailure] = await db
        .select()
        .from(tokens)
        .where(eq(tokens.id, tok2Id));
      expect(userAfterFailure?.usedQuota).toBe(100_000);
      expect(tokAfterFailure?.usedQuota).toBe(0);

      // 6. Client-abandoned SSE stream settles on partial usage produced so far!
      upstreamMode = 'normal';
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
                Authorization: `Bearer ${lowSk2}`,
                'Content-Type': 'application/json',
              },
            },
            (clientRes) => {
              expect(clientRes.statusCode).toBe(200);
              clientRes.once('data', () => {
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
              model: 'gpt-4o-abandon',
              stream: true,
              messages: [{role: 'user', content: 'abandon me mid-stream'}],
            }),
          );
          clientReq.end();
        });
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const checkLogs = await request(app)
            .get('/api/log?p=1&page_size=20')
            .set('Authorization', rootBearer);
          const items = (checkLogs.body?.data?.items ?? []) as Array<{
            model_name: string;
          }>;
          if (items.some((item) => item.model_name === 'gpt-4o-abandon')) {
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
      } finally {
        liveServer.closeAllConnections();
        await new Promise<void>((resolve) => liveServer.close(() => resolve()));
      }

      const [userAfterAbandon] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      expect(userAfterAbandon!.usedQuota).toBeGreaterThan(100_000);
      const quotaAfterAbandon = userAfterAbandon!.usedQuota;

      // 7. Out-of-range multipliers (`max_tokens`, `min_tokens`, `n`) return HTTP 400!
      for (const badBody of [
        {
          model: 'gpt-4o',
          max_tokens: 1_073_741_824,
          messages: [{role: 'user', content: 'hi'}],
        },
        {
          model: 'gpt-4o',
          min_tokens: -5,
          messages: [{role: 'user', content: 'hi'}],
        },
        {
          model: 'gpt-4o',
          n: 129,
          messages: [{role: 'user', content: 'hi'}],
        },
        {
          model: 'gpt-4o',
          n: 0,
          messages: [{role: 'user', content: 'hi'}],
        },
      ]) {
        const badRes = await request(app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${lowSk2}`)
          .send(badBody);
        expect(badRes.status).toBe(400);
      }

      // 8. Large settlement overflow clamps at `MaxInt32` (`2,147,483,647`), writes `other.admin_info.quota_saturation`,
      // logs `[SYS_ERR]` + `[WARN] [request_id=...]`, and strips `admin_info` on `/api/log/self`!
      // Create a root key for the overflow test
      const rootTokCreate = await request(app)
        .post('/api/token/')
        .set('Authorization', rootBearer)
        .send({
          name: 'root-overflow-key',
          expired_time: -1,
        });
      expect(rootTokCreate.status).toBe(200);
      const rootTokList = await request(app)
        .get('/api/token/?p=1&size=10')
        .set('Authorization', rootBearer);
      const rootTokId = rootTokList.body.data.items[0].id as number;
      const rootTokKeyRes = await request(app)
        .post(`/api/token/${rootTokId}/key`)
        .set('Authorization', rootBearer);
      const rootSk = rootTokKeyRes.body.data.key as string;

      upstreamMode = 'overflow-usage';
      const overflowRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${rootSk}`)
        .send({
          model: 'high-price-model',
          messages: [{role: 'user', content: 'trigger settlement clamp'}],
        });
      expect(overflowRes.status).toBe(200);

      expect(
        logLines.some((l) => l.includes('[SYS_ERR]') && l.includes('overflow')),
      ).toBe(true);
      expect(
        logLines.some((l) =>
          l.includes(
            'quota saturation on consume log: op=QuotaFromDecimal kind=overflow',
          ),
        ),
      ).toBe(true);

      const adminLogRes = await request(app)
        .get('/api/log?p=1&page_size=10')
        .set('Authorization', rootBearer);
      const overflowAdminLog = (
        adminLogRes.body.data.items as Array<{
          model_name: string;
          quota: number;
          other: string;
        }>
      ).find((item) => item.model_name === 'high-price-model');
      expect(overflowAdminLog).toBeDefined();
      expect(overflowAdminLog?.quota).toBe(MAX_QUOTA);
      const parsedAdminOther = JSON.parse(overflowAdminLog!.other) as {
        admin_info?: {quota_saturation?: Record<string, unknown>};
      };
      expect(parsedAdminOther.admin_info?.quota_saturation).toMatchObject({
        op: 'QuotaFromDecimal',
        kind: 'overflow',
        clamped: MAX_QUOTA,
      });

      const selfLogRes = await request(app)
        .get('/api/log/self?p=1&page_size=10')
        .set('Authorization', rootBearer);
      const overflowSelfLog = (
        selfLogRes.body.data.items as Array<{model_name: string; other: string}>
      ).find((item) => item.model_name === 'high-price-model');
      expect(overflowSelfLog?.other).not.toContain('quota_saturation');

      // 9. Grok violation markers (`SAFETY_CHECK_TYPE` & `Content violates usage guidelines`):
      // normalize to `violation_fee.grok.csam` in `error.type` and `error.code`, skip backup channel retries,
      backupAttempts = 0;
      upstreamMode = 'grok-safety-1';
      const grokRes1 = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${lowSk2}`)
        .send({
          model: 'grok-3',
          messages: [{role: 'user', content: 'unsafe prompt 1'}],
        });
      expect(grokRes1.status).toBe(400);
      expect(grokRes1.body.error.type).toBe('violation_fee.grok.csam');
      expect(grokRes1.body.error.code).toBe('violation_fee.grok.csam');
      expect(backupAttempts).toBe(0); // Backup channel skipped!

      upstreamMode = 'grok-safety-2';
      const grokRes2 = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${lowSk2}`)
        .send({
          model: 'grok-3',
          messages: [{role: 'user', content: 'unsafe prompt 2'}],
        });
      expect(grokRes2.status).toBe(400);
      expect(grokRes2.body.error.type).toBe('violation_fee.grok.csam');
      expect(grokRes2.body.error.code).toBe('violation_fee.grok.csam');
      expect(backupAttempts).toBe(0);

      const [userAfterViolations] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      expect(userAfterViolations?.usedQuota).toBe(quotaAfterAbandon);

      const violationLogsRes = await request(app)
        .get('/api/log?p=1&page_size=20')
        .set('Authorization', rootBearer);
      const violationLog = (
        violationLogsRes.body.data.items as Array<{
          model_name: string;
          quota: number;
          other: string;
        }>
      ).find(
        (l) =>
          l.model_name === 'grok-3' && l.other.includes('"violation_fee":true'),
      );
      expect(violationLog).toBeUndefined();

      // 10. Playground (`POST /pg/chat/completions`) counts usage only for the user.
      upstreamMode = 'normal';
      const [tokBeforePg] = await db
        .select()
        .from(tokens)
        .where(eq(tokens.id, tok2Id));
      const [userBeforePg] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      const pgRes = await request(app)
        .post('/pg/chat/completions')
        .set('Authorization', lowUserBearer)
        .send({
          model: 'fixed-call-model',
          messages: [{role: 'user', content: 'playground call'}],
        });
      expect(pgRes.status).toBe(200);
      const [tokAfterPg] = await db
        .select()
        .from(tokens)
        .where(eq(tokens.id, tok2Id));
      const [userAfterPg] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      expect(tokAfterPg?.usedQuota).toBe(tokBeforePg!.usedQuota); // Token untouched!
      expect(userAfterPg?.usedQuota).toBe(userBeforePg!.usedQuota + 1_000);

      // 11. Pricing catalog (`GET /api/pricing`), negative virtual vendor IDs, disabled metadata exclusion,
      // Create a disabled metadata row for `disabled-meta-model` -> must be skipped in `/api/pricing`!
      const createDisabledMeta = await request(app)
        .post('/api/models/')
        .set('Authorization', rootBearer)
        .send({
          model_name: 'disabled-meta-model',
          description: 'Should be hidden',
          status: 2,
          name_rule: 0,
        });
      expect(createDisabledMeta.status).toBe(200);

      const pricingRes = await request(app)
        .get('/api/pricing')
        .set('Authorization', rootBearer);
      expect(pricingRes.status).toBe(200);
      expect(pricingRes.body.success).toBe(true);
      const pricingModels = pricingRes.body.data as Array<{
        model_name: string;
        vendor_id?: number;
      }>;
      expect(
        pricingModels.some((m) => m.model_name === 'disabled-meta-model'),
      ).toBe(false);

      const gpt4oEntry = pricingModels.find((m) => m.model_name === 'gpt-4o');
      expect(gpt4oEntry?.vendor_id).toBe(DEFAULT_VENDOR_DISPLAY_IDS.OpenAI); // -1012
      expect(gpt4oEntry).not.toHaveProperty('enable_groups');
      expect(pricingRes.body).not.toHaveProperty('group_ratio');
      expect(pricingRes.body).not.toHaveProperty('usable_group');
      expect(pricingRes.body).not.toHaveProperty('auto_groups');

      // Virtual vendors NEVER written to `vendors` table in PostgreSQL!
      const dbVendors = await db.select().from(vendors);
      expect(dbVendors.length).toBe(0);

      expect(gpt4oEntry).toMatchObject({input_price: 2.5, output_price: 10});
      expect(gpt4oEntry).not.toHaveProperty('model_ratio');
      await request(app).get('/api/ratio_config').expect(404);
      await request(app)
        .post('/api/option/rest_model_ratio')
        .set('Authorization', rootBearer)
        .expect(404);
      await request(app)
        .post('/api/option/model_pricing/convert')
        .set('Authorization', rootBearer)
        .expect(404);

      // `GET` & `POST /api/option/model_pricing` optimistic locking (`200` then `409` on stale `expected_version`!)
      const snapRes = await request(app)
        .get('/api/option/model_pricing?model=gpt-4o')
        .set('Authorization', rootBearer);
      expect(snapRes.status).toBe(200);
      const initialVersion = snapRes.body.data.entries[0].version as string;
      expect(initialVersion).toHaveLength(64);

      const previewRes = await request(app)
        .post('/api/option/model_pricing/preview')
        .set('Authorization', rootBearer)
        .send({
          model_name: 'gpt-4o',
          pricing: {
            'billing_setting.billing_mode': 'unit_price',
            InputPrice: 4,
            OutputPrice: 10,
          },
        });
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.data.effective).toMatchObject({
        InputPrice: 4,
        OutputPrice: 10,
      });

      const issuesRes = await request(app)
        .get('/api/option/model_pricing/issues')
        .set('Authorization', rootBearer);
      expect(issuesRes.status).toBe(200);
      expect(Array.isArray(issuesRes.body.data)).toBe(true);

      const updatePricingOk = await request(app)
        .post('/api/option/model_pricing')
        .set('Authorization', rootBearer)
        .send({
          changes: [
            {
              model_name: 'gpt-4o',
              expected_version: initialVersion,
              pricing: {
                'billing_setting.billing_mode': 'unit_price',
                InputPrice: 4,
                OutputPrice: 10,
              },
            },
          ],
        });
      expect(updatePricingOk.status).toBe(200);

      // Re-submitting with stale `initialVersion` MUST fail with `409 Conflict`!
      const updatePricingConflict = await request(app)
        .post('/api/option/model_pricing')
        .set('Authorization', rootBearer)
        .send({
          changes: [
            {
              model_name: 'gpt-4o',
              expected_version: initialVersion,
              pricing: {
                'billing_setting.billing_mode': 'unit_price',
                InputPrice: 6,
                OutputPrice: 10,
              },
            },
          ],
        });
      expect(updatePricingConflict.status).toBe(409);

      const updated = await request(app)
        .get('/api/pricing')
        .set('Authorization', rootBearer);
      expect(
        updated.body.data.find(
          (row: {model_name: string}) => row.model_name === 'gpt-4o',
        ),
      ).toMatchObject({input_price: 4, output_price: 10});
    } finally {
      created.dispose();
      await pglite.close();
    }
  });
});
