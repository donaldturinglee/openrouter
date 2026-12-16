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

describe('Phase 7 integration: usage tracking', () => {
  it('verifies usage without balances and retired routes', async () => {
    const pglite = new PGlite();
    const db = drizzlePglite(pglite) as unknown as DatabaseClient;
    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });

    const clockMs = Date.UTC(2026, 4, 6, 10, 0, 0); // Wed 2026-05-06 10:00:00 UTC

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
        'checkin_setting.enabled',
        'quota_setting.trust_quota_usd',
        'QuotaRemindEnabled',
        'grok.violation_deduction_enabled',
      ]) {
        const response = await request(app)
          .post('/api/option/')
          .set('Authorization', rootBearer)
          .send({key, value: 'true'});
        expect(response.body.success).toBe(false);
      }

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
      expect(aliceLogin.body.data.user).not.toHaveProperty('quota');

      const self = await request(app)
        .get('/api/user/self')
        .set('Authorization', aliceBearer)
        .expect(200);
      for (const key of [
        'quota',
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
          unlimited_quota: false,
          remain_quota: 1,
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

      // Legacy token fields and user preferences never limit requests.
      const chat = () =>
        request(app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${aliceSk}`)
          .send({
            model: 'call-1000',
            messages: [{role: 'user', content: 'usage test'}],
          });
      await chat().expect(200);
      const getUsage = async () =>
        (
          await db
            .select({used: users.usedQuota})
            .from(users)
            .where(eq(users.id, aliceId))
        )[0]!.used;
      expect(await getUsage()).toBe(1_000);
      const usage = await db
        .select()
        .from(logs)
        .where(eq(logs.userId, aliceId));
      const charge = usage.find((row) => row.type === LogType.Consume);
      expect(charge?.quota).toBe(1_000);
      expect(charge?.other).not.toMatch(
        /billing_source|billing_preference|subscription/,
      );
      await chat().expect(200);
      expect(await getUsage()).toBe(2_000);
      const tokenUsage = await request(app)
        .get('/api/usage/token/')
        .set('Authorization', `Bearer ${aliceSk}`)
        .expect(200);
      expect(tokenUsage.body.data.total_used).toBe(2_000);
      expect(tokenUsage.body.data).not.toHaveProperty('user_quota');

      const usageBefore = await db
        .select({used: users.usedQuota})
        .from(users)
        .where(eq(users.id, rootUserId));
      for (const path of [
        '/api/user/checkin',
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
        '/api/user/checkin',
        '/api/redemption/',
        '/api/redemption/1',
        `/api/user/${rootUserId}/quota`,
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
          .select({used: users.usedQuota})
          .from(users)
          .where(eq(users.id, rootUserId)),
      ).toEqual(usageBefore);
      await request(app)
        .get('/api/ratio_sync/channels')
        .set('Authorization', rootBearer)
        .expect(404);
      await request(app)
        .post('/api/ratio_sync/fetch')
        .set('Authorization', rootBearer)
        .expect(404);
    } finally {
      created.dispose();
      await pglite.close();
    }
  }, 60_000);
});
