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
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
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

  it('verifies priority fallback, mixed-zero & all-zero weight distributions, model-based retries, model_mapping cycles, sk-<key>-<channelId> isolation, /dashboard/billing/*, /api/usage/token/, and metadata/vendor invariants', async () => {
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
          upstream_model: selected?.upstreamModelName,
          is_model_mapped: selected?.isModelMapped,
          api_key: selected?.apiKey,
        });
      },
    );

    // 1. Setup root admin & create regular user
    await createRootAccount(db, {
      username: 'rootp2',
      email: 'rootp2@openrouter.test',
      password: 'RootPassword123!',
      argon2Overrides: FAST_ARGON2,
    });

    const rootLogin = await request(app)
      .post('/api/user/login')
      .send({email: 'rootp2@openrouter.test', password: 'RootPassword123!'})
      .expect(200);
    const rootJwt = rootLogin.body.data.access_token as string;
    expect(rootLogin.body.data.user).not.toHaveProperty('group');
    for (const retired of [
      '/api/group',
      '/api/user/groups',
      '/api/user/self/groups',
      '/api/token/auto_groups',
    ]) {
      await request(app)
        .get(retired)
        .set('Authorization', `Bearer ${rootJwt}`)
        .expect(404);
    }
    for (const key of [
      'GroupRatio',
      'GroupGroupRatio',
      'AutoGroups',
      'UserUsableGroups',
      'ModelRequestRateLimitGroup',
      'group_ratio_setting.group_ratio',
    ]) {
      const setting = await request(app)
        .post('/api/option/')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({key, value: '{}'});
      expect(setting.body.success).toBe(false);
    }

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
        email: 'alicep2@openrouter.test',
        password: 'AlicePassword123!',
        role: 1,
      })
      .expect(200);

    const aliceLogin = await request(app)
      .post('/api/user/login')
      .send({email: 'alicep2@openrouter.test', password: 'AlicePassword123!'})
      .expect(200);
    const aliceJwt = aliceLogin.body.data.access_token as string;
    const aliceId = aliceLogin.body.data.user.id as number;

    // The keys page loads the available models even when no channels exist.
    const initialModels = await request(app)
      .get('/api/user/models')
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    expect(initialModels.body).toMatchObject({success: true, data: []});

    const userDetails = await request(app)
      .get(`/api/user/${aliceId}`)
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    expect(userDetails.body).toMatchObject({
      success: true,
      data: {id: aliceId},
    });
    await request(app)
      .get(`/api/user/${aliceId}`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .expect(403);

    // Old clients must not silently create a single channel from an unsupported mode.
    const adminPost = (path: string) =>
      request(app)
        .post(path)
        .set('Authorization', 'Bearer ' + rootJwt);
    for (const payload of [
      {mode: 'multi_to_single', channel: {key: 'single-key'}},
      {mode: 'batch', channel: {key: 'single-key'}},
      {mode: 'batch', key: 'one\ntwo'},
      {channel: [{key: 'one'}, {key: 'two'}]},
      {channel: {key: 'one\r\ntwo'}},
      {channel: {key: '["a","b"]'}},
      {channel: {key: ['a', 'b']}},
    ]) {
      await adminPost('/api/channel/').send(payload).expect(400);
    }
    await adminPost('/api/channel/fetch_models')
      .send({key: 'one\ntwo'})
      .expect(400);
    await adminPost('/api/channel/multi_key/manage').send({}).expect(404);
    expect((await pglite.query('SELECT id FROM channels')).rows).toEqual([]);

    // 2. Create channels across priorities, weights, and chained/cyclic model mappings.
    // Channel 1: priority 10, weight 0
    await request(app)
      .post('/api/channel/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        channel: {
          type: 1,
          name: 'def-p10-primary',
          key: 'rk-key0',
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

    expect((await pglite.query('SELECT name FROM channels')).rows).toEqual([
      {name: 'def-p10-primary'},
    ]);
    expect(
      (
        await pglite.query(
          'SELECT model FROM abilities WHERE enabled ORDER BY model',
        )
      ).rows,
    ).toEqual([{model: 'chain-alias'}, {model: 'gpt-4o'}]);

    // Channel 2 & 3 & 4: priority 5, mixed-zero weights [0, 1, 2]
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
            models: 'gpt-4o,mixed-tier-model',
            priority: 5,
            weight,
          },
        })
        .expect(200);
    }

    // Channel 5 & 6: priority 1, all-zero weights [0, 0]
    for (const name of ['def-p1-zeroA', 'def-p1-zeroB']) {
      await request(app)
        .post('/api/channel/')
        .set('Authorization', `Bearer ${rootJwt}`)
        .send({
          channel: {
            type: 1,
            name,
            key: `sk-${name}`,
            models: 'all-zero-model',
            priority: 1,
            weight: 0,
          },
        })
        .expect(200);
    }

    // Channel 7: cyclic model_mapping (`cycle-a -> cycle-b -> cycle-a`)
    await request(app)
      .post('/api/channel/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        channel: {
          type: 1,
          name: 'cyclic-channel',
          key: 'sk-cyclic',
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

    const userModels = await request(app)
      .get('/api/user/models')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .expect(200);
    expect(userModels.body.success).toBe(true);
    expect(userModels.body.data).toContain('gpt-4o');

    // Suggestions combine same-provider defaults and custom models, without exposing keys.
    const catalog = async (type?: number) => {
      const res = await request(app)
        .get('/api/channel/models')
        .query(type === undefined ? {} : {type})
        .set('Authorization', 'Bearer ' + rootJwt)
        .expect(200);
      return (res.body.data as Array<{id: string}>).map((item) => item.id);
    };
    const openai = await catalog(1);
    expect(openai).toEqual(
      expect.arrayContaining(['gpt-6-luna', 'chain-alias']),
    );
    expect(openai).not.toContain('glm-4-plus');
    const zhipu = await catalog(26);
    expect(zhipu).toContain('glm-4-plus');
    expect(zhipu).not.toContain('chain-alias');
    expect(await catalog()).toEqual(
      expect.arrayContaining(['chain-alias', 'glm-4-plus']),
    );
    await request(app)
      .get('/api/channel/models?type=999')
      .set('Authorization', 'Bearer ' + rootJwt)
      .expect(400);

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
    expect(channelItems.every((c) => !('channel_info' in c))).toBe(true);
    const chByName = new Map(channelItems.map((c) => [c.name, c.id]));
    const ch1Id = chByName.get('def-p10-primary')!;
    const ch2ZeroId = chByName.get('def-p5-w0')!;
    const ch3W1Id = chByName.get('def-p5-w1')!;
    const ch4W2Id = chByName.get('def-p5-w2')!;

    // 3. Priority fallback + mixed-zero weight distribution + all-zero weight distribution
    // Mixed-zero tier (`[0, 1, 2]` -> totalWeight = (0+1+2)*100 = 300; `0`-weight channel NEVER picked!)
    const mixedPicked = new Set<number>();
    for (const r of [0, 50, 99, 100, 199, 299]) {
      rngQueue.push(r);
      const picked = await channelCache.getRandomSatisfiedChannel(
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
      'all-zero-model',
      0,
    );
    const z2 = await channelCache.getRandomSatisfiedChannel(
      'all-zero-model',
      0,
    );
    expect(z1?.row.id).not.toBe(z2?.row.id);

    // Priority fallback on `gpt-4o`: retry=0 -> priority 10 (`ch1Id`), retry=1 -> priority 5 (`ch3W1Id`/`ch4W2Id`)
    const pTier0 = await channelCache.getRandomSatisfiedChannel('gpt-4o', 0);
    expect(pTier0?.row.id).toBe(ch1Id);
    rngQueue.push(0);
    const pTier1 = await channelCache.getRandomSatisfiedChannel('gpt-4o', 1);
    expect([ch3W1Id, ch4W2Id]).toContain(pTier1?.row.id);

    const retryParam = new RetryParam({
      modelName: 'gpt-4o',
      requestPath: '/v1/chat/completions',
      retry: 0,
    });
    const constraints = new ChannelConstraints();

    const sel0 = await selectChannelForRequest({
      channelCache,
      constraints,
      modelName: 'gpt-4o',
      retryParam,
    });
    expect(sel0.ok && sel0.channel.row.id).toBe(ch1Id);

    retryParam.increaseRetry();
    const sel1 = await selectChannelForRequest({
      channelCache,
      constraints,
      modelName: 'gpt-4o',
      retryParam,
    });
    expect([ch3W1Id, ch4W2Id]).toContain(sel1.ok && sel1.channel.row.id);
    expect(retryParam.getRetry()).toBe(1);
    expect(sel1).not.toHaveProperty('selectedGroup');

    // 5. Create tokens for root & alice; verify masking, reveal, cache reloads,
    //    chained & cyclic model_mapping, and `sk-<key>-<channelId>` permission isolation!
    await request(app)
      .post('/api/token/')
      .set('Authorization', `Bearer ${rootJwt}`)
      .send({
        name: 'root-token',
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
    expect(rootTokenMasked).not.toHaveProperty('group');
    expect(rootTokenMasked).not.toHaveProperty('auto_groups');
    expect(rootTokenMasked).not.toHaveProperty('cross_group_retry');
    expect(channelItems[0]).not.toHaveProperty('group');

    const rootReveal = await request(app)
      .post(`/api/token/${rootTokenMasked.id}/key`)
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    const rootSk = rootReveal.body.data.key as string;
    expect(rootSk.startsWith('sk-')).toBe(true);

    // Create Alice's token (model allowlist = `gpt-4o`)
    await request(app)
      .post('/api/token/')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({
        name: 'alice-restricted-token',
        model_limits_enabled: true,
        model_limits: 'gpt-4o,chain-alias,cycle-a',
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

    // The channel and its chained mapping survive a cache reload.
    const call1 = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}`)
      .send({model: 'chain-alias'})
      .expect(200);
    expect(call1.body.selected_channel_id).toBe(ch1Id);
    expect(call1.body.upstream_model).toBe('gpt-4o-2024-11-20');
    expect(call1.body.api_key).toBe('rk-key0');

    await channelCache.initChannelCache();

    const call2 = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${aliceSk}`)
      .send({model: 'chain-alias'})
      .expect(200);
    expect(call2.body.api_key).toBe('rk-key0');

    await adminPost('/api/channel/' + ch1Id)
      .send({key: 'one\ntwo'})
      .expect(400);
    expect((await channelCache.cacheGetChannel(ch1Id))?.row.key).toBe(
      'rk-key0',
    );
    await channelCache.updateChannelStatus({
      channelId: ch1Id,
      status: CHANNEL_STATUS_AUTO_DISABLED,
      reason: '401 invalid key',
    });
    expect((await channelCache.cacheGetChannel(ch1Id))?.row.status).toBe(
      CHANNEL_STATUS_AUTO_DISABLED,
    );
    expect((await channelCache.cacheGetChannel(ch3W1Id))?.row.status).toBe(
      CHANNEL_STATUS_ENABLED,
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
    await request(app)
      .get('/dashboard/billing/subscription')
      .set('Authorization', `Bearer ${rootSk}`)
      .expect(404);

    const usageRes1 = await request(app)
      .get('/v1/dashboard/billing/usage')
      .set('Authorization', `Bearer ${rootSk}`)
      .expect(200);
    expect(usageRes1.body.object).toBe('list');
    expect(usageRes1.body.total_usage).toBe(0);

    const rootUsageToken = await request(app)
      .get('/api/usage/token/')
      .set('Authorization', `Bearer ${rootSk}`)
      .expect(200);
    expect(rootUsageToken.body.code).toBe(true);
    expect(rootUsageToken.body.data.user_quota).toBeUndefined();
    expect(rootUsageToken.body.data).not.toHaveProperty('total_available');
    expect(rootUsageToken.body.data).not.toHaveProperty('total_granted');
    expect(rootUsageToken.body.data.total_used).toBe(0);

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
    expect(gpt4oMeta).toMatchObject({
      token_pricing: {
        kind: 'tokens',
        cache_write_mode: 'none',
        rates: {input: 2.5, output: 10, cached_input: 1.25},
      },
    });
    const searched = await request(app)
      .get('/api/models/search?keyword=gpt-4o')
      .set('Authorization', `Bearer ${rootJwt}`)
      .expect(200);
    expect(searched.body.data.items).toContainEqual(gpt4oMeta);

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
