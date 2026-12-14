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
import {
  ChannelType,
  channels,
} from '../../services/channel_service/domain/channel.js';
import {TASK_STATUS, tasks} from '../../services/plugin_service/domain/task.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
import {users} from '../../services/user_service/domain/user.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(
  CURRENT_DIR,
  '../../services/user_service/migrations',
);

const FAST_ARGON2 = {
  memory: 64,
  passes: 1,
  parallelism: 1,
};

describe('Phase 9 integration: async tasks, CAS polling settlement & concurrent single-refund guarantee, ?access= HMAC artifact proxy, request-filter/redact sync+SSE, video remix, provider plugin login, and Midjourney', () => {
  it('verifies the full Phase 9 end-to-end acceptance matrix', async () => {
    const pglite = new PGlite();
    const db = drizzlePglite(pglite) as unknown as DatabaseClient;
    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });

    const clockMs = Date.UTC(2026, 6, 15, 10, 0, 0);
    let upstreamTaskCounter = 1;
    let streamReplyMode = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      // 1. Artifact upstream binary stream
      if (urlStr === 'https://cdn.sora.test/artifacts/video_hd.mp4') {
        return new Response(Buffer.from('FAKE_MP4_VIDEO_BYTES_2026'), {
          status: 200,
          headers: {'content-type': 'video/mp4'},
        });
      }

      // 2. Async task upstream submission (`sora`, `doubao`, `sunoapi`, `openai_responses`, `vertex-ai`)
      if (urlStr.includes('/v1/tasks/submit')) {
        const id = `up_task_${upstreamTaskCounter++}`;
        return new Response(
          JSON.stringify({
            task_id: id,
            status: 'SUBMITTED',
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      // 3. Midjourney upstream submission & image
      if (urlStr.includes('/mj/submit/')) {
        const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
        return new Response(
          JSON.stringify({
            code: 1,
            description: 'Submit success',
            result: `mj_${upstreamTaskCounter++}`,
            properties: {receivedPrompt: reqBody.prompt ?? ''},
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      if (urlStr === 'https://cdn.mj.test/art/1.png') {
        return new Response(Buffer.from('PNG_ARTWORK_BYTES'), {
          status: 200,
          headers: {'content-type': 'image/png'},
        });
      }

      // 4. OpenAI chat upstream (for sync & SSE streaming `request-filter` / `request-redact` verification!)
      if (urlStr.includes('/v1/chat/completions')) {
        const reqObj = init?.body
          ? (JSON.parse(String(init.body)) as {
              messages?: Array<{content?: string}>;
            })
          : {};
        const userMsg = reqObj.messages?.[0]?.content ?? '';
        if (streamReplyMode) {
          // Split both a sensitive keyword (`BADSTREAMWORD`) and an API key (`sk-streamsecret999999`) across SSE chunks!
          const sseChunks = [
            `data: ${JSON.stringify({id: 'c1', object: 'chat.completion.chunk', choices: [{index: 0, delta: {role: 'assistant', content: 'Echo(' + userMsg + ') BADST'}}]})}\n\n`,
            `data: ${JSON.stringify({id: 'c1', object: 'chat.completion.chunk', choices: [{index: 0, delta: {content: 'REAMWORD and sk-stream'}}]})}\n\n`,
            `data: ${JSON.stringify({id: 'c1', object: 'chat.completion.chunk', choices: [{index: 0, delta: {content: 'secret999999 done!'}}]})}\n\n`,
            `data: ${JSON.stringify({id: 'c1', object: 'chat.completion.chunk', choices: [{index: 0, delta: {}, finish_reason: 'stop'}], usage: {prompt_tokens: 10, completion_tokens: 12, total_tokens: 22}})}\n\n`,
            'data: [DONE]\n\n',
          ];
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const c of sseChunks) {
                controller.enqueue(encoder.encode(c));
              }
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {'content-type': 'text/event-stream'},
          });
        }

        return new Response(
          JSON.stringify({
            id: 'chatcmpl_p9',
            object: 'chat.completion',
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: `PromptWas(${userMsg}) ReplyLeak: alice@corp.test and BADSTREAMWORD`,
                },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 12,
              total_tokens: 22,
            },
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      return new Response('not found', {status: 404});
    };

    const config = loadAppConfig(
      {
        SESSION_SECRET: 'phase9-session-secret-32-chars-minimum!!',
        CRYPTO_SECRET: 'phase9-crypto-secret-32-chars-minimum!!!',
        DATABASE_URL: 'postgres://local/test',
        MEMORY_CACHE_ENABLED: 'true',
        CRITICAL_RATE_LIMIT: '500',
        GLOBAL_WEB_RATE_LIMIT: '1000',
        GLOBAL_API_RATE_LIMIT: '1000',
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
      bcryptRounds: 4,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });
    const {app} = created;

    try {
      // 1. Setup root & configure task `u()` billing expression (`0.10 USD/sec`) + request plugins
      await request(app)
        .post('/api/setup')
        .send({
          username: 'rootp9',
          password: 'RootPassword123!',
          confirmPassword: 'RootPassword123!',
        })
        .expect(200);

      const loginRes = await request(app)
        .post('/api/user/login')
        .send({username: 'rootp9', password: 'RootPassword123!'})
        .expect(200);
      const rootBearer = `Bearer ${loginRes.body.data.access_token as string}`;

      await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'ServerAddress', value: 'https://gateway.openrouter.test'},
            {
              key: 'billing_setting.plugin_billing_expr',
              value: JSON.stringify({
                'sora::sora-2': 'u("duration") * u("count") * 0.10',
              }),
            },
            {key: 'MjModeClearEnabled', value: 'true'},
            {key: 'MjNotifyEnabled', value: 'true'},
            {key: 'MjForwardUrlEnabled', value: 'false'},
            {key: 'MjActionCheckSuccessEnabled', value: 'true'},
          ],
        })
        .expect(200);

      // Configure `request-filter` (mask `BADSTREAMWORD`, block `FORBIDDEN_PROMPT`) + `request-redact`
      await request(app)
        .post('/api/request_plugin')
        .set('Authorization', rootBearer)
        .send({
          instances: [
            {
              id: 'rf_block',
              pluginKey: 'request-filter',
              enabled: true,
              config: {
                keywords: ['FORBIDDEN_PROMPT'],
                action: 'block',
                applyToReply: false,
              },
            },
            {
              id: 'rf_mask_reply',
              pluginKey: 'request-filter',
              enabled: true,
              config: {
                keywords: ['BADSTREAMWORD'],
                action: 'mask',
                mask: '[MASKED_KW]',
                applyToReply: true,
              },
            },
            {
              id: 'rr_pii',
              pluginKey: 'request-redact',
              enabled: true,
              config: {
                redactApiKeys: true,
                redactEmails: true,
                applyToReply: true,
              },
            },
          ],
        })
        .expect(200);

      // Create channels: OpenAI chat (type 1), Type 60 `new_api` bound to `sora` + `doubao` + `openai_responses`, Type 61 provider plugin, and Midjourney (type 2)
      await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'OpenAI-Chat-P9',
            type: ChannelType.OpenAI,
            key: 'sk-up-chat',
            base_url: 'https://chat.openai.test',
            models: 'gpt-4o',
            group: 'default',
          },
        })
        .expect(200);

      await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'NewAPI-Async-Upstream',
            type: ChannelType.NewAPI,
            key: 'sk-up-newapi',
            base_url: 'https://newapi.upstream.test',
            models: 'sora-2,doubao-seedance-1-0-pro,o3-deep-research,veo-3.1',
            group: 'default',
            setting: JSON.stringify({
              task_plugin_key: 'sora',
              task_extend_plugin_keys: [
                'doubao',
                'openai_responses',
                'vertex-ai',
              ],
            }),
          },
        })
        .expect(200);

      await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'MJ-Proxy-P9',
            type: ChannelType.Midjourney,
            key: 'mj-up-secret',
            base_url: 'https://mj.upstream.test',
            models: 'midjourney',
            group: 'default',
          },
        })
        .expect(200);

      await created.channelCache.initChannelCache();

      // Issue relay API key (`sk-...`)
      await request(app)
        .post('/api/token/')
        .set('Authorization', rootBearer)
        .send({name: 'p9-token', unlimited_quota: true, expired_time: -1})
        .expect(200);
      const tokList = await request(app)
        .get('/api/token/?p=1&page_size=10')
        .set('Authorization', rootBearer);
      const relaySk = (
        await request(app)
          .post(`/api/token/${tokList.body.data.items[0].id as number}/key`)
          .set('Authorization', rootBearer)
      ).body.data.key as string;

      // 2. Verify `request-filter` blocking + `request-redact` in BOTH non-streaming JSON AND SSE streaming responses!
      const blockedChat = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({
          model: 'gpt-4o',
          messages: [{role: 'user', content: 'Please say FORBIDDEN_PROMPT'}],
        });
      expect(blockedChat.status).toBe(400);
      expect(blockedChat.body.error.code).toBe('request_rejected');

      // Non-streaming JSON redaction + masking
      streamReplyMode = false;
      const syncChat = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({
          model: 'gpt-4o',
          messages: [
            {
              role: 'user',
              content: 'Contact bob@example.com with sk-1234567890abcdef',
            },
          ],
        });
      expect(syncChat.status).toBe(200);
      const syncContent = syncChat.body.choices[0].message.content as string;
      expect(syncContent).toContain('[REDACTED_EMAIL]');
      expect(syncContent).toContain('[REDACTED_API_KEY]');
      expect(syncContent).toContain('[MASKED_KW]');
      expect(syncContent).not.toContain('BADSTREAMWORD');
      expect(syncContent).not.toContain('alice@corp.test');

      // SSE streaming redaction + masking across split multi-chunk tokens!
      streamReplyMode = true;
      const sseChat = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({
          model: 'gpt-4o',
          stream: true,
          messages: [{role: 'user', content: 'hi'}],
        });
      expect(sseChat.status).toBe(200);
      expect(sseChat.text).toContain('[MASKED_KW]');
      expect(sseChat.text).toContain('[REDACTED_API_KEY]');
      expect(sseChat.text).not.toContain('BADSTREAMWORD');
      expect(sseChat.text).not.toContain('sk-streamsecret999999');

      // 3. Verify All 11 Built-in Drivers Loaded + Async Task Submission, Second-Pass CAS Settlement, & `?access=` Artifact Proxy!
      const installedRes = await request(app)
        .get('/api/plugin/task')
        .set('Authorization', rootBearer)
        .expect(200);
      const installedKeys = (
        installedRes.body.data as Array<{key: string}>
      ).map((p) => p.key);
      for (const expectedKey of [
        'sora',
        'kling',
        'vidu',
        'sunoapi',
        'alibaba',
        'doubao',
        'google',
        'hailuo',
        'jimeng',
        'vertex-ai',
        'xai',
      ]) {
        expect(installedKeys).toContain(expectedKey);
      }

      const [userBeforeTask] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'rootp9'));
      const startQuota = userBeforeTask!.quota;

      // Submit `sora-2` task with `duration: 5` -> pre-consumes `5 * 1 * 0.10 USD * 500_000 = 250_000` quota!
      const soraSubmit = await request(app)
        .post('/v1/videos')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({model: 'sora-2', prompt: 'cyberpunk skyline', duration: 5});
      expect(soraSubmit.status, JSON.stringify(soraSubmit.body)).toBe(200);
      const videoTaskId = soraSubmit.body.task_id as string;
      expect(soraSubmit.body.quota).toBe(250_000);

      const [userAfterPre] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'rootp9'));
      expect(userAfterPre!.quota).toBe(startQuota - 250_000);

      // Second-pass CAS polling completion with actual `duration: 8` (`8 * 0.10 * 500_000 = 400_000`, delta = `+150_000`)!
      const pollSuccess = await created.taskPluginService.pollSingleTask(
        videoTaskId,
        {
          httpOk: true,
          status: TASK_STATUS.SUCCESS,
          progress: '100%',
          usageFacts: {duration: 8, count: 1},
          artifacts: [
            {
              key: 'main_mp4',
              mimeType: 'video/mp4',
              filename: 'skyline.mp4',
              upstreamUrl: 'https://cdn.sora.test/artifacts/video_hd.mp4',
            },
          ],
        },
      );
      expect(pollSuccess.casWon).toBe(true);
      expect(pollSuccess.settledQuotaDelta).toBe(150_000);

      const [userAfterSettle] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'rootp9'));
      expect(userAfterSettle!.quota).toBe(startQuota - 400_000);

      // Query `GET /v1/videos/:task_id` (`handOffNativeTaskQuery`) & `GET /v1/tasks/:id/artifacts`
      const videoGet = await request(app)
        .get(`/v1/videos/${videoTaskId}`)
        .set('Authorization', `Bearer ${relaySk}`)
        .expect(200);
      expect(videoGet.body.status).toBe('SUCCESS');

      const artList = await request(app)
        .get(`/v1/tasks/${videoTaskId}/artifacts`)
        .set('Authorization', `Bearer ${relaySk}`)
        .expect(200);
      const signedUrl = artList.body.data[0].signed_content_url as string;
      const accessParam = new URL(
        signedUrl,
        'http://localhost',
      ).searchParams.get('access')!;

      // `?access=` HMAC-SHA256 streaming proxy works WITHOUT Authorization header, and rejects tampered tokens!
      const artHead = await request(app)
        .head(`/v1/tasks/${videoTaskId}/artifacts/main_mp4/content`)
        .query({access: accessParam});
      expect(artHead.status).toBe(200);
      expect(artHead.headers['content-type']).toContain('video/mp4');

      const artStream = await request(app)
        .get(`/v1/tasks/${videoTaskId}/artifacts/main_mp4/content`)
        .query({access: accessParam});
      expect(artStream.status).toBe(200);
      expect(Buffer.from(artStream.body).toString('utf8')).toBe(
        'FAKE_MP4_VIDEO_BYTES_2026',
      );

      await request(app)
        .get(`/v1/tasks/${videoTaskId}/artifacts/main_mp4/content`)
        .query({access: `${accessParam.slice(0, -4)}ffff`})
        .expect(403);

      // `POST /v1/videos/:video_id/remix`: locks origin channel & copies `OtherRatios`!
      const remixRes = await request(app)
        .post(`/v1/videos/${videoTaskId}/remix`)
        .set('Authorization', `Bearer ${relaySk}`)
        .send({prompt: 'neon rain remix', duration: 4});
      expect(remixRes.status).toBe(200);
      expect(remixRes.body.remixed_from_video_id).toBe(videoTaskId);

      // 4. Concurrent CAS Polling Failure Refund Guarantee (`ROADMAP.md:390, 399`):
      // Submit a task (`duration: 6` -> `300_000` quota), then launch 5 CONCURRENT pollers reporting `FAILURE`!
      // Exactly ONE poller wins the SQL CAS, `user.quota` is refunded ONCE, `request_count` is NOT decremented, and `task.quota` becomes `0`!
      const [uBeforeFailTask] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'rootp9'));
      const failSubmit = await request(app)
        .post('/v1/tasks/sora')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({model: 'sora-2', prompt: 'will fail', duration: 6})
        .expect(200);
      const failTaskId = failSubmit.body.task_id as string;

      const [uAfterFailSub] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'rootp9'));
      expect(uAfterFailSub!.quota).toBe(uBeforeFailTask!.quota - 300_000);
      const reqCountAfterSub = uAfterFailSub!.requestCount;
      const usedQuotaBeforeSub = uBeforeFailTask!.usedQuota;

      const concurrentPolls = await Promise.all(
        Array.from({length: 5}, () =>
          created.taskPluginService.pollSingleTask(failTaskId, {
            httpOk: true,
            status: TASK_STATUS.FAILURE,
            failReason: 'Upstream moderation failure',
          }),
        ),
      );
      const winners = concurrentPolls.filter((r) => r.casWon);
      expect(winners.length).toBe(1);
      expect(winners[0]!.refundedQuota).toBe(300_000);

      const [uAfterConcurrentRefund] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'rootp9'));
      // Refunded ONCE (never 5x!), `used_quota` reversed, `request_count` preserved!
      expect(uAfterConcurrentRefund!.quota).toBe(uBeforeFailTask!.quota);
      expect(uAfterConcurrentRefund!.usedQuota).toBe(usedQuotaBeforeSub);
      expect(uAfterConcurrentRefund!.requestCount).toBe(reqCountAfterSub);

      const [clearedTaskRow] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.taskId, failTaskId));
      expect(clearedTaskRow!.quota).toBe(0);

      // 5. Native dynamic plugin route (`/{key}/...` literal copy for `doubao` whose route lacks `/doubao` prefix!)
      //    + `:predictLongRunning` + `openai_responses` 4-level concurrency (`token = 2` -> `429 rate_limit_exceeded`)!
      const doubaoNative = await request(app)
        .post('/doubao/contents/generations/tasks')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({model: 'doubao-seedance-1-0-pro', prompt: 'mountain mist'});
      expect(doubaoNative.status).toBe(200);
      expect(doubaoNative.body.platform).toBe('doubao');

      const geminiLongOp = await request(app)
        .post('/v1beta/models/veo-3.1:predictLongRunning')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({instances: [{prompt: 'coral reef'}], resolution: '4k'});
      expect(geminiLongOp.status).toBe(200);
      expect(geminiLongOp.body.name).toMatch(/^operations\/op_/);

      // Hold 2 observation slots on `relaySk` (`OPENAI_RESPONSES_CONCURRENCY_LIMITS.token === 2`) -> 3rd returns 429!
      const bg1 = await request(app)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({
          model: 'o3-deep-research',
          input: 'research 1',
          background: true,
          _hold_observation_ms: 800,
        });
      expect(bg1.status).toBe(200);
      const bg2 = await request(app)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({
          model: 'o3-deep-research',
          input: 'research 2',
          background: true,
          _hold_observation_ms: 800,
        });
      expect(bg2.status).toBe(200);
      const bg3 = await request(app)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${relaySk}`)
        .send({
          model: 'o3-deep-research',
          input: 'research 3',
          background: true,
        });
      expect(bg3.status).toBe(429);
      expect(bg3.body.error.code).toBe('rate_limit_exceeded');

      const getBg1 = await request(app)
        .get(`/v1/responses/${bg1.body.id as string}`)
        .set('Authorization', `Bearer ${relaySk}`);
      expect(getBg1.status).toBe(200);
      expect(getBg1.body.object).toBe('response');

      // 6. Provider Relay Plugin (Type 61) 6-Step Interactive Login via `auth_flows` (`POST /api/channel/plugin_login/callback`)!
      await request(app)
        .post('/api/plugin/task')
        .set('Authorization', rootBearer)
        .send({
          origin: 'manual',
          source: `module.exports = {
              meta: { key: "acme_oauth-relay", version: "1.0.0", relay: { models: ["acme-1"] } },
              login(inp) {
                if (inp.phase === "start") {
                  return { step: "redirect", redirect_url: "https://idp.acme.test/auth?state=" + inp.state };
                }
                return { step: "done", credentials: { access_token: "acme_live_" + inp.code, refresh_token: "acme_ref_1" } };
              }
            };`,
        })
        .expect(200);

      await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'Type61-Plugin-Channel',
            type: ChannelType.TaskPlugin,
            key: 'placeholder',
            base_url: 'https://api.acme.test',
            models: 'acme-1',
            group: 'default',
            setting: JSON.stringify({task_plugin_key: 'acme_oauth-relay'}),
          },
        })
        .expect(200);
      const [type61Ch] = await db
        .select()
        .from(channels)
        .where(eq(channels.name, 'Type61-Plugin-Channel'));

      // Cascading check blocks disabling `acme_oauth-relay` without `force: true` while bound to `Type61-Plugin-Channel`!
      const blockedDisable = await request(app)
        .post('/api/plugin/task/acme_oauth-relay/disable')
        .set('Authorization', rootBearer)
        .send({});
      expect(blockedDisable.status).toBe(409);
      expect(blockedDisable.body.code).toBe('PLUGIN_REFERENCED_BY_CHANNELS');

      const loginStart = await request(app)
        .post(`/api/channel/${type61Ch!.id}/plugin_login`)
        .set('Authorization', rootBearer)
        .send({});
      expect(loginStart.status).toBe(200);
      expect(loginStart.body.data.step).toBe('redirect');

      const loginCb = await request(app)
        .post('/api/channel/plugin_login/callback')
        .set('Authorization', rootBearer)
        .send({
          state: loginStart.body.data.flow_token as string,
          code: 'authcode777',
        });
      expect(loginCb.status).toBe(200);
      expect(loginCb.body.data.channel_id).toBe(type61Ch!.id);

      const credStatus = await request(app)
        .get(`/api/channel/${type61Ch!.id}/plugin_credentials`)
        .set('Authorization', rootBearer)
        .expect(200);
      expect(credStatus.body.data.configured).toBe(true);

      // 7. Midjourney Async Drawing (`mj-api-secret` fallback, `MjModeClearEnabled`, `MjActionCheckSuccessEnabled`, `GET /mj/image/:id` public proxy)!
      const mjImagine = await request(app)
        .post('/turbo/mj/submit/imagine')
        .set('mj-api-secret', relaySk)
        .send({prompt: 'crystal castle --relax --turbo'});
      expect(mjImagine.status).toBe(200);
      const mjTaskId = mjImagine.body.result as string;
      // `MjModeClearEnabled = true` stripped `--relax --turbo`!
      expect(mjImagine.body.properties.receivedPrompt).toBe('crystal castle');

      // `MjActionCheckSuccessEnabled = true` blocks `UPSCALE` before parent task succeeds!
      const prematureAction = await request(app)
        .post('/mj/submit/action')
        .set('mj-api-secret', relaySk)
        .send({taskId: mjTaskId, customId: 'MJ::JOB::upsample::1'});
      expect(prematureAction.status).toBe(400);

      // Complete MJ task via `/mj/notify` webhook -> public `GET /mj/image/:id` proxies bytes without API key!
      await request(app)
        .post('/mj/notify')
        .send({
          id: mjTaskId,
          status: 'SUCCESS',
          progress: '100%',
          imageUrl: 'https://cdn.mj.test/art/1.png',
        })
        .expect(200);

      const publicMjImg = await request(app).get(`/mj/image/${mjTaskId}`);
      expect(publicMjImg.status).toBe(200);
      expect(Buffer.from(publicMjImg.body).toString('utf8')).toBe(
        'PNG_ARTWORK_BYTES',
      );

      const consoleMjLogs = await request(app)
        .get('/api/mj/self')
        .set('Authorization', rootBearer)
        .expect(200);
      expect(consoleMjLogs.body.data.items.length).toBe(1);
    } finally {
      created.dispose();
      await pglite.close();
    }
  }, 60_000);
});
