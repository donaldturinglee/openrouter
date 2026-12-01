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
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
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

  it('verifies 50-way concurrent low-balance pre-consumption (Valkey Lua + DB-only), CacheMAC preservation, error refunds, abandoned SSE partial settlement, multiplier 400s, MaxInt32 saturation audit, Grok violation fee, and pricing/model_pricing endpoints', async () => {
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
            model: 'high-ratio-model',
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
    const setupManager = new SetupManager({
      version: 'v0.4.0-test',
      optionCenter,
    });
    await setupManager.checkSetupAtStartup(db);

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
      setupManager,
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
      const setupRes = await request(app).post('/api/setup').send({
        username: 'rootp4',
        password: 'RootPassword123!',
        confirmPassword: 'RootPassword123!',
        SelfUseModeEnabled: false,
        DemoSiteEnabled: false,
      });
      expect(setupRes.status).toBe(200);

      const loginRes = await request(app).post('/api/user/login').send({
        username: 'rootp4',
        password: 'RootPassword123!',
      });
      expect(loginRes.status).toBe(200);
      const rootBearer = `Bearer ${loginRes.body.data.access_token as string}`;

      // Configure model prices & retry policy:
      // - `fixed-call-model`: $0.002 per call = 1,000 quota
      // - `high-ratio-model`: ModelRatio = 50 (so 500M completion tokens overflows MaxInt32!)
      // - `grok-3`: ModelRatio = 1.5
      // - `disabled-meta-model`: ModelRatio = 1.0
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
              key: 'ModelRatio',
              value: JSON.stringify({
                'gpt-4o': 1.25,
                'high-ratio-model': 50,
                'grok-3': 1.5,
                'disabled-meta-model': 1.0,
              }),
            },
            {
              key: 'GroupRatio',
              value: JSON.stringify({default: 1, vip: 0.8, enterprise: 0.5}),
            },
            {
              key: 'GroupGroupRatio',
              value: JSON.stringify({vip: {default: 0.75}}),
            },
            {
              key: 'UserUsableGroups',
              value: JSON.stringify({
                default: 'Default Group',
                vip: 'VIP Group',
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
            'fixed-call-model,gpt-4o,high-ratio-model,disabled-meta-model',
          group: 'default,vip,enterprise',
          priority: 20,
        },
        {
          name: 'Primary-Grok',
          type: ChannelType.Xai,
          key: 'sk-xai-prim',
          base_url: 'https://primary.xai.test',
          models: 'grok-3',
          group: 'default',
          priority: 20,
        },
        {
          name: 'Backup-Grok',
          type: ChannelType.Xai,
          key: 'sk-xai-back',
          base_url: 'https://backup.xai.test',
          models: 'grok-3',
          group: 'default',
          priority: 10,
        },
        {
          name: 'Abandon-Stream',
          type: ChannelType.OpenAI,
          key: 'sk-abandon',
          base_url: 'https://stream-abandon.openai.test',
          models: 'gpt-4o-abandon',
          group: 'default',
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
          key: 'ModelRatio',
          value: JSON.stringify({
            'gpt-4o': 1.25,
            'gpt-4o-abandon': 1.25,
            'high-ratio-model': 50,
            'grok-3': 1.5,
            'disabled-meta-model': 1.0,
          }),
        });

      await channelCache.initChannelCacheWithSelfHealing();

      // Create a low-balance user (`quota = 3,000` -> can afford AT MOST 3 calls of `fixed-call-model` @ 1,000 quota each!)
      const createUserRes = await request(app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'lowbal',
          password: 'LowBalPassword123!',
          display_name: 'Low Balance User',
        });
      expect(createUserRes.status).toBe(200);

      const userLogin = await request(app).post('/api/user/login').send({
        username: 'lowbal',
        password: 'LowBalPassword123!',
      });
      expect(userLogin.status).toBe(200);
      const lowUserId = userLogin.body.data.user.id as number;
      const lowUserBearer = `Bearer ${userLogin.body.data.access_token as string}`;

      await db.update(users).set({quota: 3_000}).where(eq(users.id, lowUserId));
      await created.authCache.invalidateUserCache(lowUserId);

      // Issue a limited API token (`remain_quota = 50,000`) for `lowbal`
      const tokCreate = await request(app)
        .post('/api/token/')
        .set('Authorization', lowUserBearer)
        .send({
          name: 'lowbal-key',
          remain_quota: 50_000,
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

      // 2. 50 concurrent requests against `quota = 3,000` in Valkey Lua mode NEVER oversell!
      upstreamMode = 'hold-concurrent';
      const pending50 = Array.from({length: 50}, () =>
        request(app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${lowSk}`)
          .send({
            model: 'fixed-call-model',
            messages: [{role: 'user', content: 'compete'}],
          }),
      );
      // Let all 50 hit pre-consumption while the barrier holds the 3 winners in-flight, then release!
      await new Promise((r) => setTimeout(r, 80));
      releaseConcurrentBarrier();
      const results50 = await Promise.all(pending50);

      const okCountValkey = results50.filter((r) => r.status === 200).length;
      const rejectedCountValkey = results50.filter(
        (r) =>
          r.status === 403 && r.body?.error?.code === 'insufficient_user_quota',
      ).length;
      expect(okCountValkey).toBe(3);
      expect(rejectedCountValkey).toBe(47);

      const [lowUserAfterValkey] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      expect(lowUserAfterValkey?.quota).toBe(0); // Never negative!

      // 3. Verify `CacheMAC` STILL verifies on both `AuthCacheManager` and `TokenCacheManager` after Valkey Lua `HINCRBY`!
      const verifiedUserSnap = await created.authCache.getUserCache(lowUserId);
      expect(verifiedUserSnap).toBeDefined();
      expect(verifiedUserSnap?.quota).toBe(0);

      const verifiedTokenSnap =
        await created.tokenCache.getCachedTokenByKey(rawLowKey);
      expect(verifiedTokenSnap).toBeDefined();
      expect(verifiedTokenSnap?.remainQuota).toBe(47_000);
      expect(verifiedTokenSnap?.usedQuota).toBe(3_000);

      // 4. Also verify 50 concurrent requests in DB-only mode (no Valkey) NEVER oversell!
      const dbOnlyApp = createApp({
        config,
        db,
        optionCenter,
        setupManager,
        valkeyClient: undefined,
        argon2Overrides: FAST_ARGON2,
        fetchFn: mockFetch,
        nowMs: () => clockMs,
        silentAccessLogs: true,
      });
      await dbOnlyApp.channelCache.initChannelCacheWithSelfHealing();
      try {
        await db
          .update(users)
          .set({quota: 2_000})
          .where(eq(users.id, lowUserId));
        concurrentBarrierPromise = new Promise<void>((resolve) => {
          releaseConcurrentBarrier = resolve;
        });
        upstreamMode = 'hold-concurrent';
        const pendingDb50 = Array.from({length: 50}, () =>
          request(dbOnlyApp.app)
            .post('/v1/chat/completions')
            .set('Authorization', `Bearer ${lowSk}`)
            .send({
              model: 'fixed-call-model',
              messages: [{role: 'user', content: 'compete db'}],
            }),
        );
        await new Promise((r) => setTimeout(r, 80));
        releaseConcurrentBarrier();
        const resDb50 = await Promise.all(pendingDb50);
        expect(resDb50.filter((r) => r.status === 200).length).toBe(2);
        expect(resDb50.filter((r) => r.status === 403).length).toBe(48);
        const [afterDbOnly] = await db
          .select()
          .from(users)
          .where(eq(users.id, lowUserId));
        expect(afterDbOnly?.quota).toBe(0);
      } finally {
        dbOnlyApp.dispose();
      }

      // Top up `lowbal` to `200,000` (`$0.40`, still below TrustQuotaUSD `$10`) and resync Valkey cache
      await db
        .update(users)
        .set({quota: 200_000})
        .where(eq(users.id, lowUserId));
      await created.authCache.invalidateUserCache(lowUserId);
      await created.tokenCache.invalidateTokenCacheForMutation(rawLowKey);
      // Wait or advance past token fence? Better: issue a fresh key `lowSk2` so there's zero fence wait!
      const tok2Create = await request(app)
        .post('/api/token/')
        .set('Authorization', lowUserBearer)
        .send({
          name: 'lowbal-key-2',
          remain_quota: 200_000,
          unlimited_quota: false,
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

      // 5. Upstream 500 error refunds 100% of reservation!
      upstreamMode = 'fail-500';
      const failRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${lowSk2}`)
        .send({
          model: 'fixed-call-model',
          messages: [{role: 'user', content: 'will fail 500'}],
        });
      expect(failRes.status).toBe(500);

      const [userAfterRefund] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      const [tokAfterRefund] = await db
        .select()
        .from(tokens)
        .where(eq(tokens.id, tok2Id));
      expect(userAfterRefund?.quota).toBe(200_000);
      expect(tokAfterRefund?.remainQuota).toBe(200_000);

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
      expect(userAfterAbandon!.quota).toBeLessThan(200_000);
      const quotaAfterAbandon = userAfterAbandon!.quota;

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
          remain_quota: 0,
          unlimited_quota: true,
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
          model: 'high-ratio-model',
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
      ).find((item) => item.model_name === 'high-ratio-model');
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
      ).find((item) => item.model_name === 'high-ratio-model');
      expect(overflowSelfLog?.other).not.toContain('quota_saturation');

      // 9. Grok violation markers (`SAFETY_CHECK_TYPE` & `Content violates usage guidelines`):
      // normalize to `violation_fee.grok.csam` in `error.type` and `error.code`, skip backup channel retries,
      // refund reservation, charge $0.05 (25,000 quota), and record consume log with `other.violation_fee = true`!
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

      // 2 violation fees * 25,000 quota ($0.05 * 500,000) = 50,000 deducted after full reservation refund!
      const [userAfterViolations] = await db
        .select()
        .from(users)
        .where(eq(users.id, lowUserId));
      expect(userAfterViolations?.quota).toBe(quotaAfterAbandon - 50_000);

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
      expect(violationLog).toBeDefined();
      expect(violationLog?.quota).toBe(25_000);

      // 10. Playground (`POST /pg/chat/completions`) bills user wallet while skipping token deduction!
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
          group: 'default',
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
      expect(tokAfterPg?.remainQuota).toBe(tokBeforePg!.remainQuota); // Token untouched!
      expect(userAfterPg?.quota).toBe(userBeforePg!.quota - 1_000); // User wallet billed 1,000!

      // 11. Pricing catalog (`GET /api/pricing`), negative virtual vendor IDs, disabled metadata exclusion,
      // `GroupGroupRatio`, `GET /api/ratio_config`, and `POST /api/option/model_pricing` SHA-256 optimistic locking!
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

      // Set `lowbal` group to `vip` to verify `GroupGroupRatio['vip']['default'] = 0.75` and `enterprise` filtering!
      await db.update(users).set({group: 'vip'}).where(eq(users.id, lowUserId));
      await created.authCache.invalidateUserCache(lowUserId);

      const pricingRes = await request(app)
        .get('/api/pricing')
        .set('Authorization', lowUserBearer);
      expect(pricingRes.status).toBe(200);
      expect(pricingRes.body.success).toBe(true);
      const pricingModels = pricingRes.body.data as Array<{
        model_name: string;
        vendor_id?: number;
        enable_groups: string[];
      }>;
      expect(
        pricingModels.some((m) => m.model_name === 'disabled-meta-model'),
      ).toBe(false);

      const gpt4oEntry = pricingModels.find((m) => m.model_name === 'gpt-4o');
      expect(gpt4oEntry?.vendor_id).toBe(DEFAULT_VENDOR_DISPLAY_IDS.OpenAI); // -1012
      expect(gpt4oEntry?.enable_groups).not.toContain('enterprise'); // Filtered out of caller's usable groups!
      expect(pricingRes.body.group_ratio.default).toBe(0.75); // GroupGroupRatio applied!

      // Virtual vendors NEVER written to `vendors` table in PostgreSQL!
      const dbVendors = await db.select().from(vendors);
      expect(dbVendors.length).toBe(0);

      // `GET /api/ratio_config` returns 403 when `ExposeRatioEnabled = false`, 200 when `true`
      const ratioForbidden = await request(app).get('/api/ratio_config');
      expect(ratioForbidden.status).toBe(403);

      await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({key: 'ExposeRatioEnabled', value: 'true'});

      const ratioOk = await request(app).get('/api/ratio_config');
      expect(ratioOk.status).toBe(200);
      expect(ratioOk.body.data.model_ratio['gpt-4o']).toBe(1.25);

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
          pricing: {'billing_setting.billing_mode': 'ratio', ModelRatio: 2.0},
        });
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.data.effective.ModelRatio).toBe(2.0);

      const convertRes = await request(app)
        .post('/api/option/model_pricing/convert')
        .set('Authorization', rootBearer)
        .send({
          model_name: 'gpt-4o',
          pricing: {'billing_setting.billing_mode': 'ratio', ModelRatio: 2.0},
        });
      expect(convertRes.status).toBe(200);
      expect(convertRes.body.data.expression).toContain('tier("base"');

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
                'billing_setting.billing_mode': 'ratio',
                ModelRatio: 2.0,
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
                'billing_setting.billing_mode': 'ratio',
                ModelRatio: 3.0,
              },
            },
          ],
        });
      expect(updatePricingConflict.status).toBe(409);

      // `POST /api/option/rest_model_ratio` resets `ModelRatio` back to built-in defaults
      const resetRatioRes = await request(app)
        .post('/api/option/rest_model_ratio')
        .set('Authorization', rootBearer);
      expect(resetRatioRes.status).toBe(200);
    } finally {
      created.dispose();
      await pglite.close();
    }
  });
});
