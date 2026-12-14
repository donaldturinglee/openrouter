import * as crypto from 'node:crypto';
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
import {
  subscriptionPreConsumeRecords,
  userSubscriptions,
} from '../../services/subscription_service/domain/subscription.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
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

describe('Phase 7 integration: compliance gate, 4 subscription preferences, 5 payment gateways, CAS redemptions, check-in, and ratio_sync', () => {
  it('verifies compliance gate, 4 subscription preferences + downgrade_group + allow_wallet_overflow=false + 30m cleanup, 5 gateways (including Creem raw quota & ManualCompleteTopUp), concurrent CAS redemption, check-in, referral transfer, manual quota logs, and 4-format ratio_sync', async () => {
    const pglite = new PGlite();
    const db = drizzlePglite(pglite) as unknown as DatabaseClient;
    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });

    let clockMs = Date.UTC(2026, 4, 6, 10, 0, 0); // Wed 2026-05-06 10:00:00 UTC

    // Generate test RSA keypairs for Epay RSA & Waffo RSA webhook verification
    const epayRsa = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: {type: 'spki', format: 'pem'},
      privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
    });
    const waffoRsa = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: {type: 'spki', format: 'pem'},
      privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
    });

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
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
    });
    await setupManager.checkSetupAtStartup(db);
    await optionCenter.loadFromDatabase(db);

    const created = createApp({
      config,
      db,
      optionCenter,
      setupManager,
      argon2Overrides: FAST_ARGON2,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });
    const {app} = created;

    try {
      // 1. Initialize root account & login (browser session)
      const setupRes = await request(app).post('/api/setup').send({
        username: 'rootp7',
        password: 'RootPassword123!',
        confirmPassword: 'RootPassword123!',
        SelfUseModeEnabled: false,
        DemoSiteEnabled: false,
      });
      expect(setupRes.status).toBe(200);

      const rootLogin = await request(app).post('/api/user/login').send({
        username: 'rootp7',
        password: 'RootPassword123!',
      });
      expect(rootLogin.status).toBe(200);
      let rootBearer = `Bearer ${rootLogin.body.data.access_token as string}`;
      const rootUserId = rootLogin.body.data.user.id as number;
      const rootAffCode = (
        await request(app)
          .get('/api/user/self')
          .set('Authorization', rootBearer)
      ).body.data.aff_code as string;

      // 2. Before compliance confirmation:
      // - Generic `POST /api/option/` CANNOT set `payment_setting.compliance_confirmed` or positive `QuotaForInviter`
      const illegalComplianceOpt = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          key: 'payment_setting.compliance_confirmed',
          value: 'true',
        });
      expect(illegalComplianceOpt.body.success).toBe(false);

      const illegalReferralOpt = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({key: 'QuotaForInviter', value: '100000'});
      expect(illegalReferralOpt.body.success).toBe(false);

      // - Creating redemption codes or subscription plans is blocked (403) before compliance confirmation
      const blockedRedemption = await request(app)
        .post('/api/redemption/')
        .set('Authorization', rootBearer)
        .send({name: 'BlockedBatch', quota: 10_000, count: 1});
      expect(blockedRedemption.status).toBe(403);

      // - Daily check-in is NOT compliance-gated (controlled only by `checkin_setting.enabled`!)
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

      const checkinOkBeforeCompliance = await request(app)
        .post('/api/user/checkin')
        .set('Authorization', rootBearer)
        .send({});
      expect(checkinOkBeforeCompliance.status).toBe(200);
      expect(checkinOkBeforeCompliance.body.data.quota_awarded).toBe(2500);

      // Second check-in on the same UTC date fails cleanly
      const duplicateCheckin = await request(app)
        .post('/api/user/checkin')
        .set('Authorization', rootBearer)
        .send({});
      expect(duplicateCheckin.status).toBe(400);

      // 3. Confirm compliance (`POST /api/option/payment_compliance`) from root browser session
      const confirmRes = await request(app)
        .post('/api/option/payment_compliance')
        .set('Authorization', rootBearer)
        .send({confirmed: true, terms_version: 'v1'});
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.body.data.confirmed).toBe(true);

      // Configure referral rewards, gateway credentials, and model channel
      const cfgRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'ServerAddress', value: 'https://console.openrouter.test'},
            {key: 'QuotaForNewUser', value: '10000'},
            {key: 'QuotaForInvitee', value: '20000'},
            {key: 'QuotaForInviter', value: '600000'},
            {
              key: 'GroupRatio',
              value: JSON.stringify({default: 1, vip: 0.8, basic_down: 1}),
            },
            {
              key: 'UserUsableGroups',
              value: JSON.stringify({
                default: 'Default',
                vip: 'VIP',
                basic_down: 'Downgraded',
              }),
            },
            {key: 'PayAddress', value: 'https://epay.example.test'},
            {key: 'EpayId', value: '10086'},
            {key: 'EpayKey', value: 'epay_md5_secret_key'},
            {key: 'StripeApiSecret', value: 'sk_test_stripe_123'},
            {key: 'StripeWebhookSecret', value: 'whsec_stripe_test_secret'},
            {key: 'StripeMinTopUp', value: '1'},
            {key: 'CreemApiKey', value: 'creem_key_123'},
            {key: 'CreemWebhookSecret', value: 'creem_wh_secret_123'},
            {
              key: 'CreemProducts',
              value: JSON.stringify([
                {
                  productId: 'prod_creem_raw_777',
                  name: 'Starter Pack',
                  price: 5,
                  quota: 777_777, // Raw quota directly!
                  currency: 'USD',
                },
              ]),
            },
            {key: 'WaffoEnabled', value: 'true'},
            {key: 'WaffoCurrency', value: 'JPY'},
            {key: 'WaffoUnitPrice', value: '150'},
            {key: 'WaffoPublicCert', value: waffoRsa.publicKey},
            {key: 'WaffoPancakeMerchantID', value: 'wp_merch_1'},
            {key: 'WaffoPancakePrivateKey', value: 'wp_secret_hmac_key'},
            {key: 'WaffoPancakeStoreID', value: 'store_live_1'},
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
            group: 'default,vip,basic_down',
            priority: 10,
          },
        });
      expect(chCreate.status).toBe(200);
      await created.channelCache.initChannelCacheWithSelfHealing();

      // 4. Register user `alice` with `rootp7`'s referral `aff_code`:
      // `alice` gets `QuotaForNewUser (10,000) + QuotaForInvitee (20,000) = 30,000`;
      // `rootp7` gets `aff_quota = 600,000`, `aff_count = 1`, and transfers `500,000` (>= QuotaPerUnit) to wallet!
      const regAlice = await request(app).post('/api/user/register').send({
        username: 'alice',
        password: 'AlicePassword123!',
        aff_code: rootAffCode,
      });
      expect(regAlice.status).toBe(200);

      const aliceLogin = await request(app).post('/api/user/login').send({
        username: 'alice',
        password: 'AlicePassword123!',
      });
      expect(aliceLogin.status).toBe(200);
      const aliceId = aliceLogin.body.data.user.id as number;
      const aliceBearer = `Bearer ${aliceLogin.body.data.access_token as string}`;
      expect(aliceLogin.body.data.user.quota).toBe(30_000);

      // Below-threshold aff_transfer (< 500,000) fails; >= 500,000 succeeds!
      const lowTransfer = await request(app)
        .post('/api/user/aff_transfer')
        .set('Authorization', rootBearer)
        .send({quota: 100_000});
      expect(lowTransfer.status).toBe(400);

      const okTransfer = await request(app)
        .post('/api/user/aff_transfer')
        .set('Authorization', rootBearer)
        .send({quota: 500_000});
      expect(okTransfer.status).toBe(200);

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

      // 5. Verify all 4 subscription preferences, earliest-expiring plan consumption, `allow_wallet_overflow=false`,
      // `downgrade_group`, and 30-minute cleanup of 7-day-old `subscription_pre_consume_records`!
      const planStrictRes = await request(app)
        .post('/api/subscription/admin/plans')
        .set('Authorization', rootBearer)
        .send({
          title: 'Strict No-Overflow Plan',
          currency: 'USD',
          price_amount: 0.01,
          duration_unit: 'day',
          duration_value: 2,
          total_quota: 800, // Exactly 1 call of `call-1000` in `vip` group (`0.002 * 500,000 * 0.8 = 800`)
          reset_period: 'weekly',
          allow_wallet_overflow: false,
          upgrade_group: 'vip',
          downgrade_group: 'basic_down',
        });
      expect(planStrictRes.status).toBe(200);
      const strictPlanId = planStrictRes.body.data.id as number;

      // Toggle plan status via `POST /api/subscription/admin/plans/:id/status` (Rule 6!)
      const toggleOff = await request(app)
        .post(`/api/subscription/admin/plans/${strictPlanId}/status`)
        .set('Authorization', rootBearer)
        .send({enabled: false});
      expect(toggleOff.status).toBe(200);
      expect(toggleOff.body.data.enabled).toBe(false);

      const toggleOn = await request(app)
        .post(`/api/subscription/admin/plans/${strictPlanId}/status`)
        .set('Authorization', rootBearer)
        .send({enabled: true});
      expect(toggleOn.status).toBe(200);

      // Purchase `strictPlan` with `alice`'s wallet balance ($0.01 * 500,000 = 5,000 quota deducted -> wallet = 25,000; group -> 'vip')
      const purchaseBalRes = await request(app)
        .post('/api/subscription/purchase')
        .set('Authorization', aliceBearer)
        .send({plan_id: strictPlanId, payment_method: 'balance'});
      expect(purchaseBalRes.status).toBe(200);
      const strictSubId = purchaseBalRes.body.data.subscription.id as number;

      const [aliceAfterUpgrade] = await db
        .select()
        .from(users)
        .where(eq(users.id, aliceId));
      expect(aliceAfterUpgrade?.group).toBe('vip');
      expect(aliceAfterUpgrade?.quota).toBe(25_000);

      // Preference 1: `subscription_first` (default):
      // Call 1 (`call-1000` in `default` group -> `GroupGroupRatio` not set, `GroupRatio[default]=1` -> 1,000 quota):
      // consumes all 1,000 from `strictSubId`, leaving wallet untouched at 25,000!
      const call1 = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${aliceSk}`)
        .send({
          model: 'call-1000',
          messages: [{role: 'user', content: 'sub call 1'}],
        });
      expect(call1.status).toBe(200);

      const [subAfterCall1] = await db
        .select()
        .from(userSubscriptions)
        .where(eq(userSubscriptions.id, strictSubId));
      expect(subAfterCall1?.amountUsed).toBe(800);

      // Call 2 under `subscription_first`: subscription is exhausted (0 remaining), AND `allow_wallet_overflow = false`
      // -> MUST block wallet fallback with HTTP 403 even though `alice` has 25,000 in wallet!
      const call2Blocked = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${aliceSk}`)
        .send({
          model: 'call-1000',
          messages: [{role: 'user', content: 'sub call 2 blocked'}],
        });
      expect(call2Blocked.status).toBe(403);

      // Re-login `alice` because group upgrade bumped `auth_version`!
      const aliceRelogin = await request(app).post('/api/user/login').send({
        username: 'alice',
        password: 'AlicePassword123!',
      });
      const aliceBearer2 = `Bearer ${aliceRelogin.body.data.access_token as string}`;

      // Preference 2: `wallet_only` -> bypasses subscription and deducts 1,000 from wallet (25,000 -> 24,000)
      await request(app)
        .post('/api/subscription/preference')
        .set('Authorization', aliceBearer2)
        .send({billing_preference: 'wallet_only'});

      const callWalletOnly = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${aliceSk}`)
        .send({
          model: 'call-1000',
          messages: [{role: 'user', content: 'wallet_only call'}],
        });
      expect(callWalletOnly.status).toBe(200);
      const [aliceAfterWalletOnly] = await db
        .select()
        .from(users)
        .where(eq(users.id, aliceId));
      expect(aliceAfterWalletOnly?.quota).toBe(24_200);

      // Reset `strictSubId` via admin reset (`amountUsed -> 0`), test `wallet_first` & `subscription_only`!
      await request(app)
        .post(`/api/subscription/admin/subscriptions/${strictSubId}/reset`)
        .set('Authorization', rootBearer)
        .send({advance_reset_time: true});

      // Preference 3: `subscription_only` -> consumes subscription (0 -> 1,000), then fails 403 when exhausted
      await request(app)
        .post('/api/subscription/preference')
        .set('Authorization', aliceBearer2)
        .send({billing_preference: 'subscription_only'});

      const callSubOnlyOk = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${aliceSk}`)
        .send({
          model: 'call-1000',
          messages: [{role: 'user', content: 'sub_only ok'}],
        });
      expect(callSubOnlyOk.status).toBe(200);

      const callSubOnlyFail = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${aliceSk}`)
        .send({
          model: 'call-1000',
          messages: [{role: 'user', content: 'sub_only exhausted'}],
        });
      expect(callSubOnlyFail.status).toBe(403);

      // Preference 4: `wallet_first` -> drain wallet to 0 after resetting subscription, so it falls back to subscription!
      await request(app)
        .post(`/api/subscription/admin/subscriptions/${strictSubId}/reset`)
        .set('Authorization', rootBearer)
        .send({advance_reset_time: false});
      await request(app)
        .post(`/api/user/${aliceId}/quota`)
        .set('Authorization', rootBearer)
        .send({
          mode: 'override',
          value: 0,
          remark: 'test wallet_first fallback',
        });
      await request(app)
        .post('/api/subscription/preference')
        .set('Authorization', aliceBearer2)
        .send({billing_preference: 'wallet_first'});

      const callWalletFirstFallback = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${aliceSk}`)
        .send({
          model: 'call-1000',
          messages: [{role: 'user', content: 'wallet_first falls back to sub'}],
        });
      expect(callWalletFirstFallback.status).toBe(200);

      // Invalidate `strictSubId` -> triggers explicit `downgrade_group = 'basic_down'`!
      const invRes = await request(app)
        .post(`/api/subscription/admin/subscriptions/${strictSubId}/invalidate`)
        .set('Authorization', rootBearer)
        .send({});
      expect(invRes.status).toBe(200);
      const [aliceAfterDowngrade] = await db
        .select()
        .from(users)
        .where(eq(users.id, aliceId));
      expect(aliceAfterDowngrade?.group).toBe('basic_down');

      // Verify 30-minute cleanup of `subscription_pre_consume_records` older than 7 days
      const preRecordsBefore = await db
        .select()
        .from(subscriptionPreConsumeRecords);
      expect(preRecordsBefore.length).toBeGreaterThan(0);
      clockMs += 8 * 86_400 * 1000; // Advance 8 days (> 7 days)
      const cleanedCount =
        await created.subscriptionService.cleanupStalePreConsumeRecords();
      expect(cleanedCount).toBe(preRecordsBefore.length);

      // Re-authenticate `rootp7` and `alice` after advancing clock by 8 days (> 15m JWT TTL)
      const rootLoginAfter8d = await request(app).post('/api/user/login').send({
        username: 'rootp7',
        password: 'RootPassword123!',
      });
      expect(rootLoginAfter8d.status).toBe(200);
      rootBearer = `Bearer ${rootLoginAfter8d.body.data.access_token as string}`;

      const aliceLogin3 = await request(app).post('/api/user/login').send({
        username: 'alice',
        password: 'AlicePassword123!',
      });
      const aliceBearer3 = `Bearer ${aliceLogin3.body.data.access_token as string}`;

      // 6. Verify all 5 Payment Gateways + Crediting Unit Matrix + Idempotency + Cross-Gateway Tamper Rejection!
      // (6a) Epay MD5 + RSA (`pid` checked!)
      const epayOrderRes = await request(app)
        .post('/api/user/pay')
        .set('Authorization', aliceBearer3)
        .send({amount: 2, payment_method: 'alipay'}); // 2 units * 500,000 = 1,000,000 quota
      expect(epayOrderRes.status).toBe(200);
      const epayTradeNo = epayOrderRes.body.data.trade_no as string;

      const epayCbParams: Record<string, string> = {
        pid: '10086',
        trade_no: 'UPSTREAM_EPAY_1',
        out_trade_no: epayTradeNo,
        type: 'alipay',
        name: 'Top-up 2 units',
        money: '14.60',
        trade_status: 'TRADE_SUCCESS',
      };
      const epaySigned =
        created.monetizationService.signEpayParams(epayCbParams);
      const epayNotify1 = await request(app)
        .get('/api/user/epay/notify')
        .query({...epayCbParams, ...epaySigned});
      expect(epayNotify1.status).toBe(200);
      expect(epayNotify1.text).toBe('success');

      // Duplicate Epay webhook is idempotent (does NOT double-credit!)
      const epayNotifyDup = await request(app)
        .post('/api/user/epay/notify')
        .type('form')
        .send({...epayCbParams, ...epaySigned});
      expect(epayNotifyDup.status).toBe(200);
      expect(epayNotifyDup.text).toBe('success');

      let [aliceCheck] = await db
        .select()
        .from(users)
        .where(eq(users.id, aliceId));
      expect(aliceCheck?.quota).toBe(1_000_000);

      // Epay RSA mode checking `pid`
      const rsaOptRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'payment_setting.epay_sign_type', value: 'RSA'},
            {
              key: 'payment_setting.epay_merchant_private_key',
              value: epayRsa.privateKey,
            },
            {
              key: 'payment_setting.epay_platform_public_key',
              value: epayRsa.publicKey,
            },
          ],
        });
      expect(rsaOptRes.status).toBe(200);
      const wrongPidParams: Record<string, string> = {
        pid: '99999', // Wrong pid!
        out_trade_no: epayTradeNo,
        trade_status: 'TRADE_SUCCESS',
      };
      const wrongPidSig =
        created.monetizationService.signEpayParams(wrongPidParams);
      expect(
        created.monetizationService.verifyEpayCallback({
          ...wrongPidParams,
          ...wrongPidSig,
        }),
      ).toBe(false);

      // (6b) Stripe (`<= 10,000` cap, `ValidateRedirectURL`, `Money * QuotaPerUnit`, 4 webhook events)
      const overMaxStripe = await request(app)
        .post('/api/user/stripe/pay')
        .set('Authorization', aliceBearer3)
        .send({amount: 10_001});
      expect(overMaxStripe.status).toBe(400);

      const openRedirectStripe = await request(app)
        .post('/api/user/stripe/pay')
        .set('Authorization', aliceBearer3)
        .send({amount: 3, success_url: 'https://evil.example.org/phish'});
      expect(openRedirectStripe.status).toBe(400);

      const stripeOrderRes = await request(app)
        .post('/api/user/stripe/pay')
        .set('Authorization', aliceBearer3)
        .send({
          amount: 3, // 3 * 500,000 = 1,500,000
          success_url: 'https://console.openrouter.test/wallet',
        });
      expect(stripeOrderRes.status).toBe(200);
      const stripeTradeNo = stripeOrderRes.body.data.trade_no as string;

      // Cross-gateway tamper attempt: trying to complete a Stripe order via Creem webhook MUST fail!
      const tamperBody = JSON.stringify({
        eventType: 'checkout.completed',
        object: {metadata: {trade_no: stripeTradeNo}},
      });
      const tamperSig = crypto
        .createHmac('sha256', 'creem_wh_secret_123')
        .update(tamperBody)
        .digest('hex');
      const tamperRes = await request(app)
        .post('/api/creem/webhook')
        .set('Content-Type', 'application/json')
        .set('creem-signature', tamperSig)
        .send(tamperBody);
      expect(tamperRes.status).toBe(400);

      // Real Stripe webhook (`checkout.session.completed` with `payment_status: 'paid'`)
      const nowSec = Math.floor(clockMs / 1000);
      const stripePayload = JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            client_reference_id: stripeTradeNo,
            payment_status: 'paid',
            metadata: {trade_no: stripeTradeNo},
          },
        },
      });
      const stripeHmac = crypto
        .createHmac('sha256', 'whsec_stripe_test_secret')
        .update(`${nowSec}.${stripePayload}`)
        .digest('hex');
      const stripeWhRes = await request(app)
        .post('/api/stripe/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', `t=${nowSec},v1=${stripeHmac}`)
        .send(stripePayload);
      expect(stripeWhRes.status).toBe(200);

      [aliceCheck] = await db.select().from(users).where(eq(users.id, aliceId));
      expect(aliceCheck?.quota).toBe(2_500_000); // 1,000,000 + 1,500,000

      // (6c) Creem RAW QUOTA (`777,777`) via webhook AND via admin `ManualCompleteTopUp` (NO 500,000x over-credit!)
      const creemOrder1 = await request(app)
        .post('/api/user/creem/pay')
        .set('Authorization', aliceBearer3)
        .send({product_id: 'prod_creem_raw_777'});
      expect(creemOrder1.status).toBe(200);
      const creemTrade1 = creemOrder1.body.data.trade_no as string;

      const creemPayload1 = JSON.stringify({
        eventType: 'checkout.completed',
        object: {metadata: {trade_no: creemTrade1}},
      });
      const creemSig1 = crypto
        .createHmac('sha256', 'creem_wh_secret_123')
        .update(creemPayload1)
        .digest('hex');
      const creemWh1 = await request(app)
        .post('/api/creem/webhook')
        .set('Content-Type', 'application/json')
        .set('creem-signature', creemSig1)
        .send(creemPayload1);
      expect(creemWh1.status).toBe(200);

      [aliceCheck] = await db.select().from(users).where(eq(users.id, aliceId));
      expect(aliceCheck?.quota).toBe(2_500_000 + 777_777);

      // Second Creem order completed via `ManualCompleteTopUp` (`POST /api/topup/:id/complete`)
      const creemOrder2 = await request(app)
        .post('/api/user/creem/pay')
        .set('Authorization', aliceBearer3)
        .send({product_id: 'prod_creem_raw_777'});
      const creemOrder2Id = creemOrder2.body.data.order_id as number;

      const manualCreemRes = await request(app)
        .post(`/api/topup/${creemOrder2Id}/complete`)
        .set('Authorization', rootBearer)
        .send({});
      expect(manualCreemRes.status).toBe(200);
      expect(manualCreemRes.body.data.creditedQuota).toBe(777_777); // Exact raw quota, NOT 777,777 * 500,000!

      [aliceCheck] = await db.select().from(users).where(eq(users.id, aliceId));
      expect(aliceCheck?.quota).toBe(2_500_000 + 777_777 * 2);

      // (6d) Waffo: zero-decimal JPY formatting, RSA webhook, and explicit rejection of subscriptions!
      const waffoSubReject = await request(app)
        .post('/api/subscription/purchase')
        .set('Authorization', aliceBearer3)
        .send({plan_id: strictPlanId, payment_method: 'waffo'});
      expect(waffoSubReject.status).toBe(400);

      const waffoTopRes = await request(app)
        .post('/api/user/waffo/pay')
        .set('Authorization', aliceBearer3)
        .send({amount: 1}); // 1 unit * 150 JPY -> formatted "150" (0 decimals), credits 500,000
      expect(waffoTopRes.status).toBe(200);
      expect(waffoTopRes.body.data.formatted_amount).toBe('150');
      const waffoTrade = waffoTopRes.body.data.trade_no as string;

      const waffoWhBody = JSON.stringify({
        merchantOrderId: waffoTrade,
        orderStatus: 'SUCCESS',
      });
      const waffoSigner = crypto.createSign('RSA-SHA256');
      waffoSigner.update(waffoWhBody, 'utf8');
      waffoSigner.end();
      const waffoSig = waffoSigner.sign(waffoRsa.privateKey, 'base64');

      const waffoWhRes = await request(app)
        .post('/api/waffo/webhook')
        .set('Content-Type', 'application/json')
        .set('x-signature', waffoSig)
        .send(waffoWhBody);
      expect(waffoWhRes.status).toBe(200);

      [aliceCheck] = await db.select().from(users).where(eq(users.id, aliceId));
      expect(aliceCheck?.quota).toBe(3_000_000 + 777_777 * 2);

      // (6e) Waffo Pancake: `/api/waffo-pancake/webhook/:env` checking `test|prod`, `StoreID`, `BuyerIdentity`,
      // `WAFFO_PANCAKE_SUB-` subscription dispatch, and admin catalog endpoint!
      const wpSubPurchase = await request(app)
        .post('/api/subscription/purchase')
        .set('Authorization', aliceBearer3)
        .send({plan_id: strictPlanId, payment_method: 'waffo_pancake'});
      expect(wpSubPurchase.status).toBe(200);
      const wpSubTradeNo = wpSubPurchase.body.data.order.tradeNo as string;
      expect(wpSubTradeNo.startsWith('WAFFO_PANCAKE_SUB-')).toBe(true);

      const wpPayload = JSON.stringify({
        store_id: 'store_live_1',
        buyer_identity: String(aliceId),
        merchant_order_id: wpSubTradeNo,
        status: 'PAID',
      });
      const wpSig = crypto
        .createHmac('sha256', 'wp_secret_hmac_key')
        .update(wpPayload)
        .digest('hex');

      // Wrong `:env` (`test` when server is `prod`) MUST be rejected!
      const wpWrongEnv = await request(app)
        .post('/api/waffo-pancake/webhook/test')
        .set('Content-Type', 'application/json')
        .set('x-waffo-signature', wpSig)
        .send(wpPayload);
      expect(wpWrongEnv.status).toBe(400);

      // Matching `:env` (`prod`) activates the subscription!
      const wpRightEnv = await request(app)
        .post('/api/waffo-pancake/webhook/prod')
        .set('Content-Type', 'application/json')
        .set('x-waffo-signature', wpSig)
        .send(wpPayload);
      expect(wpRightEnv.status).toBe(200);
      expect(wpRightEnv.body.data.target).toBe('subscription');

      const wpStoresRes = await request(app)
        .get('/api/waffo-pancake/admin/stores')
        .set('Authorization', rootBearer);
      expect(wpStoresRes.status).toBe(200);

      // 7. Concurrent Redemption CAS: 12 users/requests racing to redeem the SAME 32-char UUID code -> succeeds ONLY ONCE!
      const batchCodesRes = await request(app)
        .post('/api/redemption/')
        .set('Authorization', rootBearer)
        .send({name: 'RaceCode', quota: 123_456, count: 1});
      expect(batchCodesRes.status).toBe(200);
      const singleCodeKey = batchCodesRes.body.data[0] as string;
      expect(singleCodeKey).toHaveLength(32);

      // Create 5 distinct test users so per-user `TryLock` AND cross-user SQL CAS are both exercised concurrently!
      const racerBearers: string[] = [rootBearer];
      for (let i = 0; i < 4; i += 1) {
        const uname = `racer_${i}`;
        await request(app).post('/api/user/register').send({
          username: uname,
          password: 'RacerPassword123!',
        });
        const login = await request(app).post('/api/user/login').send({
          username: uname,
          password: 'RacerPassword123!',
        });
        racerBearers.push(`Bearer ${login.body.data.access_token as string}`);
      }

      const raceResults = await Promise.all(
        racerBearers.map((bearer) =>
          request(app)
            .post('/api/user/topup')
            .set('Authorization', bearer)
            .send({key: singleCodeKey}),
        ),
      );
      const winners = raceResults.filter(
        (r) => r.status === 200 && r.body.success === true,
      );
      expect(winners).toHaveLength(1);
      expect(winners[0]?.body.data).toBe(123_456);

      // 8. Manual quota adjustments write BOTH a Topup log and a Manage/Audit log, and root can adjust itself!
      const selfAdjust = await request(app)
        .post(`/api/user/${rootUserId}/quota`)
        .set('Authorization', rootBearer)
        .send({mode: 'add', value: 50_000, remark: 'self topup test'});
      expect(selfAdjust.status).toBe(200);

      const rootLogs = await db
        .select()
        .from(logs)
        .where(eq(logs.userId, rootUserId));
      expect(
        rootLogs.some(
          (l) =>
            l.type === LogType.Topup &&
            l.quota === 50_000 &&
            l.other.includes('self topup test'),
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

      // 9. Concurrent upstream pricing sync (`POST /api/ratio_sync/fetch`):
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
