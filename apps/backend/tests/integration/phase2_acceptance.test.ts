import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import {Router} from 'express';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {SPECIFIC_CHANNEL_VERSION_HEADER} from '../../framework/security/token_auth_middleware.js';
import {getRequestContext} from '../../framework/web/request_context.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
} from '../../services/channel_service/domain/channel.js';
import {ChannelCacheManager} from '../../services/channel_service/service/channel_cache_service.js';
import {
  ChannelConstraints,
  RetryParam,
  selectChannelForRequest,
} from '../../services/channel_service/service/channel_select_service.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
import {deriveTokenCacheKey} from '../../services/token_service/service/token_cache_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from '../unit/valkey_lua_test_helper.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

describe('Phase 2 end-to-end backend acceptance criteria', () => {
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
      path.join(os.tmpdir(), 'openrouter-phase2-web-'),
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

  it('verifies priority fallback, mixed-zero & all-zero weight distributions, auto group cascade, cross-group retry, model_mapping cycles, sk-<key>-<channelId> isolation, /dashboard/billing/*, /api/usage/token/, and metadata/vendor invariants', async () => {
    let clockMs = 1_750_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);
    const cryptoSecret = 'phase2-acceptance-crypto-secret';

    const config = loadAppConfig({
      SESSION_SECRET: 'phase2-acceptance-session-secret',
      CRYPTO_SECRET: cryptoSecret,
      FRONTEND_BUILD_DIR: staticBuildDir,
      CRITICAL_RATE_LIMIT: '500',
      GLOBAL_API_RATE_LIMIT: '5000',
      PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'false',
    });

    const optionCenter = new OptionCenter();
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
    });
    await setupManager.checkSetupAtStartup(db);
    await optionCenter.loadFromDatabase(db);

    // Deterministic RNG queue when non-empty; otherwise uniform deterministic sequence
    const rngQueue: number[] = [];
    let rngCounter = 0;
    const randomIntFn = (maxExclusive: number): number => {
      if (rngQueue.length > 0) {
        return rngQueue.shift()! % maxExclusive;
      }
      const val = rngCounter % maxExclusive;
      rngCounter += 1;
      return val;
    };

    const channelCache = new ChannelCacheManager({
      db,
      valkey: valkeySim.client,
      memoryCacheEnabled: true,
      randomIntFn,
      nowSeconds: () => Math.floor(clockMs / 1000),
    });

    // Attach a probe relay route using the real `tokenAuthMiddleware` + `distributeMiddleware`
    const probeRelayRouter = Router();
    const created = createApp({
      config,
      db,
      optionCenter,
      setupManager,
      valkeyClient: valkeySim.client,
      channelCache,
      randomIntFn,
      argon2Overrides: FAST_ARGON2,
      nowMs: () => clockMs,
      silentAccessLogs: true,
      extraRelayRouter: probeRelayRouter,
      fetchFn: async (url) => {
        const u = String(url);
        if (u.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({
              data: [{id: 'gpt-4o'}, {id: 'gpt-4.1-mini'}],
            }),
            {status: 200},
          );
        }
        return new Response(JSON.stringify({id: 'chatcmpl-test'}), {
          status: 200,
        });
      },
    });
    const {app, tokenAuthMiddleware, distributeMiddleware} = created;

    probeRelayRouter.post(
      '/chat/completions',
      tokenAuthMiddleware,
      distributeMiddleware,
      (req, res) => {
        const selected = getRequestContext(req).selectedChannel;
        res.status(200).json({
          selected_channel_id: selected?.channelId,
          selected_channel_name: selected?.channelName,
          selected_group: selected?.selectedGroup,
          upstream_model: selected?.upstreamModelName,
          is_model_mapped: selected?.isModelMapped,
          api_key: selected?.apiKey,
          multi_key_index: selected?.multiKeyIndex,
        });
      },
    );

    // 1. Setup root admin & create regular user
    await request(app)
      .post('/api/setup')
      .send({
        username: 'rootp2',
        password: 'RootPassword123!',
        confirmPassword: 'RootPassword123!',
      })
      .expect(200);

    const rootLogin = await request(app)
      .post('/api/user/login')
      .send({username: 'rootp2', password: 'RootPassword123!'})
      .expect(200);
    const rootJwt = rootLogin.body.data.access_token as string;

    // Configure AutoGroups = ["vip", "default"] and RetryTimes = 1
    await request(app)
      .post('/api/option/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({key: 'AutoGroups', value: JSON.stringify(['vip', 'default'])})
      .expect(200);
    await request(app)
      .post('/api/option/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({key: 'RetryTimes', value: '1'})
      .expect(200);

    await request(app)
      .post('/api/user/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        username: 'alicep2',
        password: 'AlicePassword123!',
        role: 1,
        group: 'default',
      })
      .expect(200);

    const aliceLogin = await request(app)
      .post('/api/user/login')
      .send({username: 'alicep2', password: 'AlicePassword123!'})
      .expect(200);
    const aliceJwt = aliceLogin.body.data.access_token as string;
    const aliceId = aliceLogin.body.data.user.id as number;

    // 2. Create channels across priorities, weights, multi-key polling, and chained/cyclic model_mapping
    // Channel 1: group "default", priority 10, weight 0 (multi-key polling with 3 keys)
    await request(app)
      .post('/api/channel/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        mode: 'multi_to_single',
        multi_key_mode: 'polling',
        channel: {
          type: 1,
          name: 'def-p10-multikey',
          key: 'rk-key0\nrk-key1\nrk-key2',
          group: 'default',
          models: 'gpt-4o,chain-alias',
          priority: 10,
          weight: 0,
          model_mapping: JSON.stringify({
            'chain-alias': 'mid-hop',
            'mid-hop': 'gpt-4o-2024-11-20',
          }),
        },
      })
      .expect(200);

    // Channel 2 & 3 & 4: group "default", priority 5, mixed-zero weights [0, 1, 2]
    for (const [name, weight] of [
      ['def-p5-w0', 0],
      ['def-p5-w1', 1],
      ['def-p5-w2', 2],
    ] as const) {
      await request(app)
        .post('/api/channel/')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({
          channel: {
            type: 1,
            name,
            key: `sk-${name}`,
            group: 'default',
            models: 'gpt-4o,mixed-tier-model',
            priority: 5,
            weight,
          },
        })
        .expect(200);
    }

    // Channel 5 & 6: group "default", priority 1, all-zero weights [0, 0]
    for (const name of ['def-p1-zeroA', 'def-p1-zeroB']) {
      await request(app)
        .post('/api/channel/')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({
          channel: {
            type: 1,
            name,
            key: `sk-${name}`,
            group: 'default',
            models: 'all-zero-model',
            priority: 1,
            weight: 0,
          },
        })
        .expect(200);
    }

    // Channel 7: group "vip", priority 20 -> p20; Channel 8: group "vip", priority 10 -> p10 (for cross-group retry)
    await request(app)
      .post('/api/channel/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        channel: {
          type: 1,
          name: 'vip-p20',
          key: 'sk-vip-p20',
          group: 'vip',
          models: 'gpt-4o',
          priority: 20,
          weight: 1,
        },
      })
      .expect(200);
    await request(app)
      .post('/api/channel/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        channel: {
          type: 1,
          name: 'vip-p10',
          key: 'sk-vip-p10',
          group: 'vip',
          models: 'gpt-4o',
          priority: 10,
          weight: 1,
        },
      })
      .expect(200);

    // Channel 9: cyclic model_mapping (`cycle-a -> cycle-b -> cycle-a`)
    await request(app)
      .post('/api/channel/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        channel: {
          type: 1,
          name: 'cyclic-channel',
          key: 'sk-cyclic',
          group: 'default',
          models: 'cycle-a',
          priority: 10,
          weight: 1,
          model_mapping: JSON.stringify({
            'cycle-a': 'cycle-b',
            'cycle-b': 'cycle-a',
          }),
        },
      })
      .expect(200);

    const channelListRes = await request(app)
      .get('/api/channel/?page_size=50')
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    const channelItems = channelListRes.body.data.items as Array<{
      id: number;
      name: string;
      key: string;
    }>;
    // Channel list MUST omit `key`!
    expect(channelItems.every((c) => c.key === '')).toBe(true);
    const chByName = new Map(channelItems.map((c) => [c.name, c.id]));
    const ch1Id = chByName.get('def-p10-multikey')!;
    const ch2ZeroId = chByName.get('def-p5-w0')!;
    const ch3W1Id = chByName.get('def-p5-w1')!;
    const ch4W2Id = chByName.get('def-p5-w2')!;
    const chVipP20Id = chByName.get('vip-p20')!;
    const chVipP10Id = chByName.get('vip-p10')!;

    // 3. Priority fallback + mixed-zero weight distribution + all-zero weight distribution
    // Mixed-zero tier (`[0, 1, 2]` -> totalWeight = (0+1+2)*100 = 300; `0`-weight channel NEVER picked!)
    const mixedPicked = new Set<number>();
    for (const r of [0, 50, 99, 100, 199, 299]) {
      rngQueue.push(r);
      const picked = await channelCache.getRandomSatisfiedChannel(
        'default',
        'mixed-tier-model',
        0,
      );
      expect(picked).toBeDefined();
      mixedPicked.add(picked!.row.id);
    }
    expect(mixedPicked.has(ch2ZeroId)).toBe(false);
    expect(mixedPicked.has(ch3W1Id)).toBe(true);
    expect(mixedPicked.has(ch4W2Id)).toBe(true);

    // All-zero tier (`[0, 0]` -> totalWeight = 200; r=50 picks first, r=150 picks second!)
    rngQueue.push(50, 150);
    const z1 = await channelCache.getRandomSatisfiedChannel(
      'default',
      'all-zero-model',
      0,
    );
    const z2 = await channelCache.getRandomSatisfiedChannel(
      'default',
      'all-zero-model',
      0,
    );
    expect(z1?.row.id).not.toBe(z2?.row.id);

    // Priority fallback on `gpt-4o` in `default`: retry=0 -> priority 10 (`ch1Id`), retry=1 -> priority 5 (`ch3W1Id`/`ch4W2Id`)
    const pTier0 = await channelCache.getRandomSatisfiedChannel(
      'default',
      'gpt-4o',
      0,
    );
    expect(pTier0?.row.id).toBe(ch1Id);
    rngQueue.push(0);
    const pTier1 = await channelCache.getRandomSatisfiedChannel(
      'default',
      'gpt-4o',
      1,
    );
    expect([ch3W1Id, ch4W2Id]).toContain(pTier1?.row.id);

    // 4. Auto group cascade + cross-group retry resetting retry budget
    const retryParam = new RetryParam({
      tokenGroup: 'auto',
      userGroup: 'default',
      modelName: 'gpt-4o',
      requestPath: '/v1/chat/completions',
      retry: 0,
      tokenAutoGroups: ['vip', 'default'],
      tokenCrossGroupRetry: true,
    });
    const constraints = new ChannelConstraints();

    // Attempt 0 (`retry=0`): picks `vip` highest priority (`vip-p20`)
    const sel0 = await selectChannelForRequest({
      channelCache,
      optionCenter,
      constraints,
      modelName: 'gpt-4o',
      retryParam,
    });
    expect(sel0.ok && sel0.channel.row.id).toBe(chVipP20Id);
    expect(sel0.ok && sel0.selectedGroup).toBe('vip');

    // Simulate failure -> `increaseRetry()` -> `retry=1` (`>= RetryTimes=1`):
    // picks `vip` second priority (`vip-p10`) AND prepares switch to `default` with reset retry budget!
    retryParam.increaseRetry();
    const sel1 = await selectChannelForRequest({
      channelCache,
      optionCenter,
      constraints,
      modelName: 'gpt-4o',
      retryParam,
    });
    expect(sel1.ok && sel1.channel.row.id).toBe(chVipP10Id);
    expect(sel1.ok && sel1.selectedGroup).toBe('vip');

    // Simulate second failure -> `increaseRetry()` consumes `resetNextTry` so `retry` stays `0` on `default`!
    retryParam.increaseRetry();
    expect(retryParam.getRetry()).toBe(0);
    const sel2 = await selectChannelForRequest({
      channelCache,
      optionCenter,
      constraints,
      modelName: 'gpt-4o',
      retryParam,
    });
    expect(sel2.ok && sel2.channel.row.id).toBe(ch1Id);
    expect(sel2.ok && sel2.selectedGroup).toBe('default');

    // 5. Create tokens for root & alice; verify masking, reveal, multi-key polling survival across reloads,
    //    chained & cyclic model_mapping, and `sk-<key>-<channelId>` permission isolation!
    await request(app)
      .post('/api/token/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        name: 'root-auto-token',
        group: 'auto',
        auto_groups: ['vip', 'default'],
        cross_group_retry: true,
        unlimited_quota: false,
        remain_quota: 1_000_000,
        allow_user_quota_query: true,
      })
      .expect(200);

    const rootTokensList = await request(app)
      .get('/api/token/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    const rootTokenMasked = rootTokensList.body.data.items[0] as {
      id: number;
      key: string;
    };
    expect(rootTokenMasked.key).toContain('**********');

    const rootReveal = await request(app)
      .post(`/api/token/${rootTokenMasked.id}/key`)
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    const rootSk = rootReveal.body.data.key as string;
    expect(rootSk.startsWith('sk-')).toBe(true);

    // Create Alice's limited token (`allow_user_quota_query = false`, model allowlist = `gpt-4o`)
    await request(app)
      .post('/api/token/')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({
        name: 'alice-restricted-token',
        group: 'default',
        unlimited_quota: false,
        remain_quota: 250_000,
        model_limits_enabled: true,
        model_limits: 'gpt-4o,chain-alias,cycle-a',
        allow_user_quota_query: false,
      })
      .expect(200);

    const aliceTokensList = await request(app)
      .get('/api/token/')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .expect(200);
    const aliceTokenId = aliceTokensList.body.data.items[0].id as number;
    const aliceReveal = await request(app)
      .post(`/api/token/${aliceTokenId}/key`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .expect(200);
    const aliceSk = aliceReveal.body.data.key as string;

    // Non-admin pinning `sk-<key>-<channelId>` MUST return 403 + `specific_channel_version` header!
    const nonAdminPinRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}-${ch3W1Id}`)
      .send({model: 'gpt-4o'})
      .expect(403);
    expect(nonAdminPinRes.headers['specific_channel_version']).toBe(
      SPECIFIC_CHANNEL_VERSION_HEADER,
    );

    // Admin pinning `sk-<key>-<channelId>` succeeds and selects exact channel (`ch3W1Id`)!
    const adminPinRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${rootSk}-${ch3W1Id}`)
      .send({model: 'gpt-4o'})
      .expect(200);
    expect(adminPinRes.body.selected_channel_id).toBe(ch3W1Id);

    // Duplicate top-level `"model"` key in JSON body is rejected with 400!
    const dupModelRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}`)
      .set('Content-Type', 'application/json')
      .send('{"model":"gpt-4o","model":"gpt-4o-mini"}')
      .expect(400);
    expect(dupModelRes.body.error.message).toContain(
      'model must be provided once',
    );

    // Multi-key polling rotation + cursor preservation across `initChannelCache()` reloads + chained `model_mapping`!
    const call1 = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}`)
      .send({model: 'chain-alias'})
      .expect(200);
    expect(call1.body.selected_channel_id).toBe(ch1Id);
    expect(call1.body.upstream_model).toBe('gpt-4o-2024-11-20');
    expect(call1.body.api_key).toBe('rk-key0');

    // Reload channel cache -> polling cursor (`1`) MUST survive!
    await channelCache.initChannelCache();

    const call2 = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}`)
      .send({model: 'chain-alias'})
      .expect(200);
    expect(call2.body.api_key).toBe('rk-key1');

    // Failing 2 of 3 keys keeps channel enabled; failing the 3rd key auto-disables the whole channel!
    await channelCache.updateChannelOrKeyStatus({
      channelId: ch1Id,
      usingKey: 'rk-key0',
      status: CHANNEL_STATUS_AUTO_DISABLED,
      reason: '401 invalid key',
    });
    await channelCache.updateChannelOrKeyStatus({
      channelId: ch1Id,
      usingKey: 'rk-key1',
      status: CHANNEL_STATUS_AUTO_DISABLED,
      reason: '401 invalid key',
    });
    expect((await channelCache.cacheGetChannel(ch1Id))?.row.status).toBe(
      CHANNEL_STATUS_ENABLED,
    );
    await channelCache.updateChannelOrKeyStatus({
      channelId: ch1Id,
      usingKey: 'rk-key2',
      status: CHANNEL_STATUS_AUTO_DISABLED,
      reason: '401 invalid key',
    });
    expect((await channelCache.cacheGetChannel(ch1Id))?.row.status).toBe(
      CHANNEL_STATUS_AUTO_DISABLED,
    );

    // Cyclic `model_mapping` (`cycle-a -> cycle-b -> cycle-a`) is caught and rejected cleanly!
    const cycleRes = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}`)
      .send({model: 'cycle-a'})
      .expect(500);
    expect(cycleRes.body.error.code).toBe('model_mapping_contains_cycle');

    // 6. `TokenAuth` credential extraction precedence on `/v1/models` (`x-goog-api-key` > `?key=` > `x-api-key` > `Authorization`)
    const modelsPrecedenceRes = await request(app)
      .get('/v1/models?key=sk-invalidquerykey')
      .set('Authorization', 'Bearer sk-invalidauthheader')
      .set('x-api-key', 'sk-invalidxapikey')
      .set('x-goog-api-key', rootSk)
      .expect(200);
    expect(Array.isArray(modelsPrecedenceRes.body.models)).toBe(true);
    expect(modelsPrecedenceRes.body.nextPageToken).toBeNull();

    // 7. `/dashboard/billing/{subscription,usage}` & `/v1/dashboard/billing/{subscription,usage}` & `/api/usage/token/`
    const subRes1 = await request(app)
      .get('/dashboard/billing/subscription')
      .set('Authorization', `Bearer ${rootSk}`)
      .expect(200);
    expect(subRes1.body.object).toBe('billing_subscription');
    expect(subRes1.body.hard_limit_usd).toBeCloseTo(2.0); // 1_000_000 / 500_000 = $2.00

    const usageRes1 = await request(app)
      .get('/v1/dashboard/billing/usage')
      .set('Authorization', `Bearer ${rootSk}`)
      .expect(200);
    expect(usageRes1.body.object).toBe('list');
    expect(usageRes1.body.total_usage).toBe(0);

    // `/api/usage/token/` honors `allow_user_quota_query`:
    // - rootToken (`true`) includes `user_quota`
    // - aliceToken (`false`) omits `user_quota`!
    const rootUsageToken = await request(app)
      .get('/api/usage/token/')
      .set('Authorization', `Bearer ${rootSk}`)
      .expect(200);
    expect(rootUsageToken.body.code).toBe(true);
    expect(rootUsageToken.body.data.user_quota).toBeDefined();

    const aliceUsageToken = await request(app)
      .get('/api/usage/token/')
      .set('Authorization', `Bearer ${aliceSk}`)
      .expect(200);
    expect(aliceUsageToken.body.code).toBe(true);
    expect(aliceUsageToken.body.data.user_quota).toBeUndefined();

    // Expired token is blocked by `TokenAuth` (`401`), but ALLOWED by `TokenAuthReadOnly` (`/api/usage/token/`)!
    await request(app)
      .post(`/api/token/${aliceTokenId}`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({
        name: 'alice-expired-token',
        expired_time: Math.floor(clockMs / 1000) - 100,
        remain_quota: 250_000,
        unlimited_quota: false,
      })
      .expect(200);

    await request(app)
      .get('/dashboard/billing/subscription')
      .set('Authorization', `Bearer ${aliceSk}`)
      .expect(401);

    const expiredReadOnly = await request(app)
      .get('/api/usage/token/')
      .set('Authorization', `Bearer ${aliceSk}`)
      .expect(200);
    expect(expiredReadOnly.body.data.name).toBe('alice-expired-token');

    // Banning Alice invalidates all of Alice's cached Valkey token entries AND blocks `TokenAuthReadOnly` (`403`)!
    const aliceRawKey = aliceSk.slice(3);
    expect(
      valkeySim.hashes.has(deriveTokenCacheKey(cryptoSecret, aliceRawKey)),
    ).toBe(false); // fenced by recent update; advance past fence and populate cache first:
    clockMs += 11_000;
    await request(app)
      .get('/api/usage/token/')
      .set('Authorization', `Bearer ${aliceSk}`)
      .expect(200);
    expect(
      valkeySim.hashes.has(deriveTokenCacheKey(cryptoSecret, aliceRawKey)),
    ).toBe(true);

    await request(app)
      .post('/api/user/manage')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({id: aliceId, action: 'disable'})
      .expect(200);

    expect(
      valkeySim.hashes.has(deriveTokenCacheKey(cryptoSecret, aliceRawKey)),
    ).toBe(false);
    await request(app)
      .get('/api/usage/token/')
      .set('Authorization', `Bearer ${aliceSk}`)
      .expect(403);

    // 8. Vendors (`409 VENDOR_REFERENCED` + bulk merge), `/api/models` vs `/api/models/`, official sync, and prefill groups!
    const v1Res = await request(app)
      .post('/api/vendors/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({name: 'CustomVendorA', icon: 'OpenAI'})
      .expect(200);
    const v2Res = await request(app)
      .post('/api/vendors/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({name: 'CustomVendorB', icon: 'OpenAI'})
      .expect(200);
    const v1Id = v1Res.body.data.id as number;
    const v2Id = v2Res.body.data.id as number;

    await request(app)
      .post('/api/models/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        model_name: 'gpt-4o',
        vendor_id: v1Id,
        tags: 'Chat,Vision',
        supported_endpoints: ['openai'],
      })
      .expect(200);

    // Deleting referenced vendor `v1Id` MUST fail with `409 VENDOR_REFERENCED`!
    const delRefVendor = await request(app)
      .delete(`/api/vendors/${v1Id}`)
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(409);
    expect(delRefVendor.body.code).toBe('VENDOR_REFERENCED');

    // Merge `v1Id` into `v2Id` via preview -> snapshot -> apply!
    const mergePreview = await request(app)
      .post('/api/vendors/operations/preview')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        action: 'merge',
        target_vendor_id: v2Id,
        source_vendor_ids: [v1Id],
      })
      .expect(200);
    await request(app)
      .post('/api/vendors/operations')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        action: 'merge',
        target_vendor_id: v2Id,
        source_vendor_ids: [v1Id],
        snapshot: mergePreview.body.data.snapshot,
      })
      .expect(200);

    // Express 5 `/api/models` (no slash -> channel map) vs `/api/models/` (with slash -> paginated metadata + SquareState)!
    const dashModels = await request(app)
      .get('/api/models')
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    expect(Array.isArray(dashModels.body.data['1'])).toBe(true);

    const adminModelsMeta = await request(app)
      .get('/api/models/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    const gpt4oMeta = (
      adminModelsMeta.body.data.items as Array<{
        model_name: string;
        vendor_id: number;
        square_state: string;
      }>
    ).find((m) => m.model_name === 'gpt-4o');
    expect(gpt4oMeta?.vendor_id).toBe(v2Id);
    expect(gpt4oMeta?.square_state).toBe('visible');

    // Prefill group partial unique index `uk_prefill_name WHERE deleted_at IS NULL` allows reusing soft-deleted name!
    const pg1 = await request(app)
      .post('/api/prefill_group')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({name: 'CoreTags', type: 'tag', items: ['Chat', 'Tools']})
      .expect(200);
    await request(app)
      .delete(`/api/prefill_group/${pg1.body.data.id}`)
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    await request(app)
      .post('/api/prefill_group')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({name: 'CoreTags', type: 'tag', items: ['Chat', 'Vision']})
      .expect(200);

    created.dispose();
  });
});
