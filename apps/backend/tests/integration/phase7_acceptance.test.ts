import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {eq} from 'drizzle-orm';
import {drizzle as drizzlePglite} from 'drizzle-orm/pglite';
import {migrate as migratePglite} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {describe, expect, it} from 'vitest';

import type {DatabaseClient} from '../../framework/database/postgresql.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {logs, LogType} from '../../services/relay_service/domain/log.js';
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {users} from '../../services/user_service/domain/user.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(
  CURRENT_DIR,
  '../../services/user_service/migrations',
);

const FAST_ARGON2 = {
  memoryCost: 4096,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
};

describe('Phase 7 integration: wallet quota and pricing sync', () => {
  it('verifies check-ins, wallet charges, removed routes, manual adjustments, audit logs and ratio sync', async () => {
    const pglite = new PGlite();
    const db = drizzlePglite(pglite) as unknown as DatabaseClient;
    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });

    const clockMs = Date.UTC(2026, 4, 6, 10, 0, 0); // Wed 2026-05-06 10:00:00 UTC

    let transportFailAttempts = 0;
    let non200CallCount = 0;

    const mockFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();

      // Upstream Chat Completions mock
      if (urlStr.includes('upstream.openai.test')) {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-p7',
            object: 'chat.completion',
            created: Math.floor(clockMs / 1000),
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'ok'},
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 250,
              total_tokens: 1250,
            },
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      // Upstream Price Sync mocks
      if (urlStr === 'https://models.dev/api.json') {
        return new Response(
          JSON.stringify({
            expensive: {
              models: {
                'sync-model': {
                  id: 'sync-model',
                  cost: {input: 4.0, output: 12.0},
                },
              },
            },
            cheapest: {
              models: {
                'sync-model': {
                  id: 'sync-model',
                  cost: {input: 2.0, output: 6.0},
                },
              },
            },
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      if (urlStr === 'https://flaky.upstream.test/api/ratio_config') {
        transportFailAttempts += 1;
        if (transportFailAttempts < 3) {
          throw new TypeError('simulated ECONNRESET');
        }
        return new Response(
          JSON.stringify({
            data: {
              model_ratio: {'fallback-suspect': 37.5, 'gpt-image-2': 99},
              completion_ratio: {'fallback-suspect': 1.0, 'gpt-image-2': 2},
            },
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      if (urlStr === 'https://non200.upstream.test/api/pricing') {
        non200CallCount += 1;
        return new Response('Forbidden', {status: 403});
      }
      if (urlStr.startsWith('https://api.waffo.com/pancake/v1/stores')) {
        return new Response(
          JSON.stringify({stores: [{id: 'store_live_1', name: 'Main Store'}]}),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      return new Response('not found', {status: 404});
    };

    const config = loadAppConfig(
      {
        SESSION_SECRET: 'phase7-session-secret-32-chars-minimum!!',
        CRYPTO_SECRET: 'phase7-crypto-secret-32-chars-minimum!!!',
        DATABASE_URL: 'postgres://local/test',
        MEMORY_CACHE_ENABLED: 'true',
      },
      {},
    );
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);

    const created = createApp({
      config,
      db,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });
    const {app} = created;

    try {
      // 1. Initialize root account & login (browser session)
      await createRootAccount(db, {
        username: 'rootp7',
        email: 'rootp7@openrouter.test',
        password: 'RootPassword123!',
        argon2Overrides: FAST_ARGON2,
      });

      const rootLogin = await request(app).post('/api/user/login').send({
        email: 'rootp7@openrouter.test',
        password: 'RootPassword123!',
      });
      expect(rootLogin.status).toBe(200);
      const rootBearer = `Bearer ${rootLogin.body.data.access_token as string}`;
      const rootUserId = rootLogin.body.data.user.id as number;

      for (const key of [
        'payment_setting.compliance_confirmed',
        'PayAddress',
        'StripeApiSecret',
        'TopupGroupRatio',
        'QuotaForInviter',
        'QuotaForInvitee',
      ]) {
        const response = await request(app)
          .post('/api/option/')
          .set('Authorization', rootBearer)
          .send({key, value: 'true'});
        expect(response.body.success).toBe(false);
      }

      // Daily check-in only requires the check-in settings.
      await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'checkin_setting.enabled', value: 'true'},
            {key: 'checkin_setting.min_quota', value: '2500'},
            {key: 'checkin_setting.max_quota', value: '2500'},
          ],
        });

      const checkinOk = await request(app)
        .post('/api/user/checkin')
        .set('Authorization', rootBearer)
        .send({});
      expect(checkinOk.status).toBe(200);
      expect(checkinOk.body.data.quota_awarded).toBe(2500);

      // Second check-in on the same UTC date fails cleanly
      const duplicateCheckin = await request(app)
        .post('/api/user/checkin')
        .set('Authorization', rootBearer)
        .send({});
      expect(duplicateCheckin.status).toBe(400);

      // Configure wallet usage pricing
      const cfgRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {
              key: 'ModelPrice',
              value: JSON.stringify({'call-1000': 0.002}), // 0.002 * 500,000 = 1,000 quota per call
            },
          ],
        });
      expect(cfgRes.status).toBe(200);

      const chCreate = await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'OpenAI-P7',
            type: ChannelType.OpenAI,
            key: 'sk-upstream-p7',
            base_url: 'https://upstream.openai.test',
            models: 'call-1000,gpt-4o',
            priority: 10,
          },
        });
      expect(chCreate.status).toBe(200);
      await created.channelCache.initChannelCacheWithSelfHealing();

      const added = await request(app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'alice',
          email: 'alice@openrouter.test',
          password: 'AlicePassword123!',
        });

      expect(added.body.success).toBe(true);
      await db
        .update(users)
        .set({
          quota: 30_000,
          setting: {billing_preference: 'subscription_only'},
        })
        .where(eq(users.username, 'alice'));
      const aliceLogin = await request(app).post('/api/user/login').send({
        email: 'alice@openrouter.test',
        password: 'AlicePassword123!',
      });
      expect(aliceLogin.status).toBe(200);
      const aliceId = aliceLogin.body.data.user.id as number;
      const aliceBearer = `Bearer ${aliceLogin.body.data.access_token as string}`;
      expect(aliceLogin.body.data.user.quota).toBe(30_000);

      const self = await request(app)
        .get('/api/user/self')
        .set('Authorization', aliceBearer)
        .expect(200);
      for (const key of [
        'aff_code',
        'aff_count',
        'aff_quota',
        'aff_history_quota',
        'inviter_id',
      ]) {
        expect(aliceLogin.body.data.user).not.toHaveProperty(key);
        expect(self.body.data).not.toHaveProperty(key);
      }
      await request(app)
        .post('/api/user/aff_transfer')
        .set('Authorization', aliceBearer)
        .send({quota: 500_000})
        .expect(404);

      // Issue API token for `alice`
      await request(app)
        .post('/api/token/')
        .set('Authorization', aliceBearer)
        .send({
          name: 'alice-key',
          unlimited_quota: true,
          expired_time: -1,
        });
      const aliceTokList = await request(app)
        .get('/api/token/?p=1&size=10')
        .set('Authorization', aliceBearer);
      const aliceTokId = aliceTokList.body.data.items[0].id as number;
      const aliceSk = (
        await request(app)
          .post(`/api/token/${aliceTokId}/key`)
          .set('Authorization', aliceBearer)
      ).body.data.key as string;

      // Each call uses the wallet even if an old session still carries a preference.
      const chat = () =>
        request(app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${aliceSk}`)
          .send({
            model: 'call-1000',
            messages: [{role: 'user', content: 'wallet test'}],
          });
      await chat().expect(200);
      const wallet = async () =>
        (
          await db
            .select({quota: users.quota})
            .from(users)
            .where(eq(users.id, aliceId))
        )[0]!.quota;
      expect(await wallet()).toBe(29_000);
      const usage = await db
        .select()
        .from(logs)
        .where(eq(logs.userId, aliceId));
      const charge = usage.find((row) => row.type === LogType.Consume);
      expect(charge?.quota).toBe(1_000);
      expect(JSON.parse(charge!.other)).toMatchObject({
        billing_source: 'wallet',
      });
      expect(charge?.other).not.toMatch(/billing_preference|subscription/);

      await request(app)
        .post(`/api/user/${aliceId}/quota`)
        .set('Authorization', rootBearer)
        .send({mode: 'override', value: 500, remark: 'insufficient quota test'})
        .expect(200);
      await chat().expect(403);
      expect(await wallet()).toBe(500);

      // Calls to retired routes must not change balances.
      const balanceBefore = await db
        .select({quota: users.quota})
        .from(users)
        .where(eq(users.id, rootUserId));
      for (const path of [
        '/api/redemption/',
        '/api/redemption/search',
        '/api/redemption/1',
        '/api/user/topup/info',
        '/api/user/topup/self',
        '/api/user/epay/notify',
        '/api/topup',
        '/api/subscription/self',
        '/api/subscription/admin/plans',
        '/api/subscription/admin/subscriptions',
        '/api/subscription/plans',
        '/api/subscription/epay/notify',
        '/api/subscription/epay/return',
        '/api/waffo-pancake/admin/stores',
        '/api/waffo-pancake/admin/products',
      ]) {
        await request(app)
          .get(path)
          .set('Authorization', rootBearer)
          .expect(404);
      }
      for (const path of [
        '/api/redemption/',
        '/api/redemption/1',
        '/api/redemption/batch_delete',
        '/api/user/topup',
        '/api/user/pay',
        '/api/user/epay/notify',
        '/api/user/stripe/pay',
        '/api/user/creem/pay',
        '/api/user/waffo/pay',
        '/api/user/waffo-pancake/pay',
        '/api/stripe/webhook',
        '/api/creem/webhook',
        '/api/waffo/webhook',
        '/api/waffo-pancake/webhook/live',
        '/api/waffo-pancake/admin/products',
        '/api/option/payment_compliance',
        '/api/subscription/preference',
        '/api/subscription/admin/plans',
        '/api/subscription/admin/plans/1',
        '/api/subscription/admin/plans/1/status',
        '/api/subscription/admin/bind',
        '/api/subscription/admin/subscriptions/1/reset',
        '/api/subscription/admin/subscriptions/batch_reset',
        '/api/subscription/admin/users/1/reset',
        '/api/subscription/admin/subscriptions/1/invalidate',
        '/api/subscription/purchase',
        '/api/subscription/epay/notify',
        '/api/topup/1/complete',
      ]) {
        await request(app)
          .post(path)
          .set('Authorization', rootBearer)
          .send({key: '0'.repeat(32)})
          .expect(404);
      }
      for (const path of [
        '/api/redemption/1',
        '/api/subscription/admin/plans/1',
        '/api/subscription/admin/subscriptions/1',
      ]) {
        await request(app)
          .delete(path)
          .set('Authorization', rootBearer)
          .expect(404);
      }
      expect(
        await db
          .select({quota: users.quota})
          .from(users)
          .where(eq(users.id, rootUserId)),
      ).toEqual(balanceBefore);
      // Manual quota adjustments write both quota and audit log entries.
      const selfAdjust = await request(app)
        .post(`/api/user/${rootUserId}/quota`)
        .set('Authorization', rootBearer)
        .send({
          mode: 'add',
          value: 50_000,
          remark: 'self quota adjustment test',
        });
      expect(selfAdjust.status).toBe(200);

      const rootLogs = await db
        .select()
        .from(logs)
        .where(eq(logs.userId, rootUserId));
      expect(
        rootLogs.some(
          (l) =>
            l.type === LogType.QuotaAdjustment &&
            l.quota === 50_000 &&
            l.other.includes('self quota adjustment test'),
        ),
      ).toBe(true);
      expect(
        rootLogs.some(
          (l) =>
            l.type === LogType.Manage &&
            l.quota === 50_000 &&
            l.other.includes('manual_quota_adjustment'),
        ),
      ).toBe(true);

      // Concurrent upstream pricing sync (`POST /api/ratio_sync/fetch`):
      // - preset `-100` (`models.dev` cheapest provider)
      // - flaky transport retries 3 times (`transportFailAttempts === 3`), `gpt-image-2` (`tiered_expr`) suppresses legacy numeric diffs, and `37.5 / 1.0` is flagged `low_confidence: true`
      // - non-200 (`403`) is NEVER retried (`non200CallCount === 1`)
      // - preset `-101` (`OpenRouter` without Bearer key) fails with missing Bearer key message!
      const syncRes = await request(app)
        .post('/api/ratio_sync/fetch')
        .set('Authorization', rootBearer)
        .send({
          channel_ids: [-100, -101],
          upstreams: [
            {
              name: 'FlakySource',
              base_url: 'https://flaky.upstream.test',
              endpoint: '/api/ratio_config',
            },
            {
              name: 'Non200Source',
              base_url: 'https://non200.upstream.test',
              endpoint: '/api/pricing',
            },
          ],
        });
      expect(syncRes.status).toBe(200);
      expect(transportFailAttempts).toBe(3);
      expect(non200CallCount).toBe(1);

      const syncItems = syncRes.body.data.items as Array<{
        model_name: string;
        low_confidence: boolean;
        suppressed_by_tiered_expr: boolean;
        diffs: unknown[];
      }>;
      const lowConfItem = syncItems.find(
        (i) => i.model_name === 'fallback-suspect',
      );
      expect(lowConfItem?.low_confidence).toBe(true);

      const suppressedTieredItem = syncItems.find(
        (i) => i.model_name === 'gpt-image-2',
      );
      expect(suppressedTieredItem?.suppressed_by_tiered_expr).toBe(true);
      expect(suppressedTieredItem?.diffs).toHaveLength(0);

      const testResults = syncRes.body.data.test_results as Array<{
        id: number;
        status: string;
        error?: string;
      }>;
      const orPresetRes = testResults.find((r) => r.id === -101);
      expect(orPresetRes?.status).toBe('error');
      expect(orPresetRes?.error).toContain('Bearer');
    } finally {
      created.dispose();
      await pglite.close();
    }
  }, 60_000);
});
