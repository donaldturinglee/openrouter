import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {eq, sql} from 'drizzle-orm';
import {drizzle as drizzlePglite} from 'drizzle-orm/pglite';
import {migrate as migratePglite} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {describe, expect, it} from 'vitest';

import type {DatabaseClient} from '../../framework/database/postgresql.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {logs} from '../../services/relay_service/domain/log.js';
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {options} from '../../services/system_service/domain/option.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {runSeparateLogDatabaseMigrations} from '../../services/system_service/service/overload_and_logdb_service.js';
import {SystemTaskScheduler} from '../../services/system_service/service/system_task_and_workers_service.js';
import {auditLogs} from '../../services/user_service/domain/audit_log.js';
import {users} from '../../services/user_service/domain/user.js';
import {matchPatRouteRule} from '../../services/user_service/service/authz_pat_service.js';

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

describe('Phase 10 integration: deduplicated system_tasks scheduler, zero-loss high-concurrency quota_data/perf_metrics, permanent separate-LogDB audit_logs, role-isolated Sankey, and model catalog access', () => {
  it('verifies the full Phase 10 observability, analytics, and task scheduler acceptance matrix', async () => {
    const primaryPglite = new PGlite();
    const separateLogPglite = new PGlite();
    const db = drizzlePglite(primaryPglite) as unknown as DatabaseClient;
    const separateLogDb = drizzlePglite(
      separateLogPglite,
    ) as unknown as DatabaseClient;

    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });
    // Separate LogDB migrates ONLY `logs` and `audit_logs`!
    await runSeparateLogDatabaseMigrations(separateLogDb);

    const logDbTables = await separateLogDb.execute(sql`
        SELECT table_name
          FROM information_schema.tables
         WHERE table_schema = current_schema()
         ORDER BY table_name
      `);
    const logTableNames = logDbTables.rows.map(
      (r) => (r as {table_name: string}).table_name,
    );
    expect(logTableNames).toEqual(['audit_logs', 'logs']);

    const clockMs = Date.UTC(2026, 7, 1, 12, 0, 0);

    const mockFetch: typeof fetch = async (input) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (urlStr.includes('/v1/chat/completions')) {
        return new Response(
          JSON.stringify({
            id: 'chat_p10',
            object: 'chat.completion',
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'OK'},
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 50,
              total_tokens: 150,
              prompt_tokens_details: {cached_tokens: 60},
            },
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      return new Response('{}', {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    };

    const config = loadAppConfig(
      {
        SESSION_SECRET: 'phase10-shared-session-secret-32-chars!!',
        CRYPTO_SECRET: 'phase10-shared-crypto-secret-32-chars!!!',
        DATABASE_URL: 'postgres://local/primary',
        LOG_DATABASE_URL: 'postgres://local/logs',
        MEMORY_CACHE_ENABLED: 'true',
        CRITICAL_RATE_LIMIT: '500',
        GLOBAL_WEB_RATE_LIMIT: '2000',
        GLOBAL_API_RATE_LIMIT: '2000',
      },
      {},
    );
    const retiredKeys = [
      'IonetApiSettingsJson',
      'IonetDeploymentsStateJson',
      'model_deployment.ionet.enabled',
    ];
    await db
      .insert(options)
      .values(retiredKeys.map((key) => ({key, value: 'legacy'})));
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);
    for (const key of retiredKeys) {
      expect(optionCenter.get(key)).toBe('');
      await expect(
        optionCenter.updateSingleOption(db, key, 'true'),
      ).rejects.toThrow();
    }

    const created = createApp({
      config,
      db,
      logDb: separateLogDb,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
      bcryptRounds: 4,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });

    try {
      await createRootAccount(db, {
        username: 'rootp10',
        email: 'rootp10@openrouter.test',
        password: 'RootPassword123!',
        argon2Overrides: FAST_ARGON2,
      });

      const rootLogin = await request(created.app)
        .post('/api/user/login')
        .send({email: 'rootp10@openrouter.test', password: 'RootPassword123!'})
        .expect(200);
      const rootBearer = `Bearer ${rootLogin.body.data.access_token as string}`;

      await request(created.app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'adminp10',
          email: 'adminp10@openrouter.test',
          password: 'AdminPassword123!',
          role: 10,
        })
        .expect(200);
      const [adminUserRow] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'adminp10'));

      await request(created.app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'alicep10',
          email: 'alicep10@openrouter.test',
          password: 'AlicePassword123!',
        })
        .expect(200);

      const adminLogin = await request(created.app)
        .post('/api/user/login')
        .send({
          email: 'adminp10@openrouter.test',
          password: 'AdminPassword123!',
        })
        .expect(200);
      const adminBearer = `Bearer ${adminLogin.body.data.access_token as string}`;

      const aliceLogin = await request(created.app)
        .post('/api/user/login')
        .send({
          email: 'alicep10@openrouter.test',
          password: 'AlicePassword123!',
        })
        .expect(200);
      const aliceBearer = `Bearer ${aliceLogin.body.data.access_token as string}`;

      await request(created.app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'Primary-Channel',
            type: ChannelType.OpenAI,
            key: 'sk-p10-1',
            base_url: 'https://api.openai.test',
            models: 'gpt-4o',
          },
        })
        .expect(200);

      // =====================================================================
      // 1. Concurrent `system_tasks` Deduplication (`active_key`) & Execution
      // =====================================================================
      const scheduler = new SystemTaskScheduler({
        db,
        logDb: separateLogDb,
        optionCenter,
        nowMs: () => clockMs,
      });

      let balanceExecCount = 0;
      scheduler.registerTaskHandler('channel_balance', async (ctx) => {
        balanceExecCount += 1;
        await ctx.reportProgress(50, 'halfway');
        await new Promise((r) => setTimeout(r, 15));
        return {checked: 1};
      });

      const [enq1, enq2] = await Promise.all([
        scheduler.enqueueTask({
          type: 'channel_balance',
          triggerSource: 'scheduled',
        }),
        scheduler.enqueueTask({
          type: 'channel_balance',
          triggerSource: 'manual',
        }),
      ]);
      expect(enq1.task.id).toBe(enq2.task.id);
      expect(enq1.deduplicated !== enq2.deduplicated).toBe(true);

      await Promise.all([
        scheduler.processClaimableTasks(),
        scheduler.processClaimableTasks(),
      ]);
      expect(balanceExecCount).toBe(1);

      const finalTaskRow = await scheduler.getTaskById(enq1.task.id);
      expect(finalTaskRow?.status).toBe('completed');
      expect(finalTaskRow?.activeKey).toBeNull();

      // =====================================================================
      // 2. High-Concurrency Zero-Loss `quota_data` & `perf_metrics` (with Transient DB Error Re-Buffering!)
      // =====================================================================
      created.quotaAnalytics.simulateNextFlushFailures(1);
      created.perfMetricsService.simulateNextFlushFailures(1);

      const CONCURRENCY = 200;
      await Promise.all(
        Array.from({length: CONCURRENCY}, (_, idx) =>
          Promise.resolve().then(() => {
            created.quotaAnalytics.recordQuotaSample({
              userId: adminUserRow!.id,
              username: 'adminp10',
              tokenId: 10,
              tokenName: 'prod-key',
              modelName: idx % 2 === 0 ? 'gpt-4o' : 'claude-sonnet-4-5',
              channelId: 1,
              quota: 1000,
              tokenUsed: 250,
              timestampSeconds: Math.floor(clockMs / 1000) - 7200,
            });
            created.perfMetricsService.recordRelaySample({
              modelName: 'gpt-4o',
              channelId: 1,
              statusCode: 200,
              ttftMs: 120,
              latencyMs: 500,
              outputTokens: 50,
              generationDurationMs: 500,
              timestampSeconds: Math.floor(clockMs / 1000) - 7200,
            });
          }),
        ),
      );

      // First flush hits simulated DB failure -> failed rows are re-buffered! Second flush persists 100% with zero loss!
      await created.quotaAnalytics.flush();
      await created.quotaAnalytics.flush();
      await created.perfMetricsService.flushEndedBuckets({
        includeCurrentPeriod: true,
      });
      await created.perfMetricsService.flushEndedBuckets({
        includeCurrentPeriod: true,
      });

      const dashRes = await request(created.app)
        .get('/api/data')
        .set('Authorization', rootBearer)
        .expect(200);
      expect(dashRes.body.data.summary.total_count).toBe(CONCURRENCY);
      expect(dashRes.body.data.summary.total_quota).toBe(CONCURRENCY * 1000);
      expect(dashRes.body.data.summary.total_tokens).toBe(CONCURRENCY * 250);

      const perfSummaryRes = await request(created.app)
        .get('/api/perf-metrics/summary?model_name=gpt-4o')
        .set('Authorization', adminBearer)
        .expect(200);
      expect(perfSummaryRes.body.data.items[0].total_requests).toBe(
        CONCURRENCY,
      );
      expect(
        perfSummaryRes.body.data.sparklines['gpt-4o'].tps.length,
      ).toBeGreaterThan(0);

      const personalMetrics = () =>
        request(created.app)
          .get('/api/perf-metrics/summary')
          .set('Authorization', aliceBearer)
          .expect(200);
      expect((await personalMetrics()).body.data).toEqual({items: []});

      // Role-Isolated Sankey verification (no `node` layer)!
      created.quotaAnalytics.recordQuotaSample({
        userId: aliceLogin.body.data.user.id as number,
        username: 'alicep10',
        tokenId: 99,
        tokenName: 'alice-secret-tok',
        modelName: 'gpt-4o',
        channelId: 1,
        quota: 500,
        tokenUsed: 100,
      });

      expect((await personalMetrics()).body.data).toEqual({
        items: [
          {
            model_name: 'gpt-4o',
            avg_ttft_ms: expect.any(Number),
            avg_tps: expect.any(Number),
            availability_pct: expect.any(Number),
          },
        ],
      });

      const userSankey = await request(created.app)
        .get('/api/data/self/sankey')
        .set('Authorization', aliceBearer)
        .expect(200);
      expect(userSankey.body.data.layers).toEqual(['token', 'model']);

      const adminSankey = await request(created.app)
        .get('/api/data/sankey')
        .set('Authorization', adminBearer)
        .expect(200);
      expect(adminSankey.body.data.layers).toEqual([
        'user',
        'model',
        'channel',
      ]);

      const rootSankey = await request(created.app)
        .get('/api/data/sankey')
        .set('Authorization', rootBearer)
        .expect(200);
      expect(rootSankey.body.data.layers).toEqual([
        'user',
        'token',
        'model',
        'channel',
      ]);

      // =====================================================================
      // 3. Separate LogDB `log_cleanup` Deletes Expired `logs` While Retaining `audit_logs` Permanently!
      // =====================================================================
      const oldEpoch = Math.floor(clockMs / 1000) - 90 * 86400;
      await separateLogDb.insert(logs).values({
        userId: 1,
        createdAt: oldEpoch,
        type: 2,
        content: 'old consume log',
        username: 'rootp10',
        modelName: 'gpt-4o',
        quota: 100,
      });
      await separateLogDb.insert(auditLogs).values({
        createdAt: oldEpoch,
        category: 'security',
        actorUserId: 1,
        actorUsername: 'rootp10',
        actorRole: 100,
        action: 'security.critical_audit_must_never_expire',
      });

      await request(created.app)
        .post('/api/system-task/log-cleanup')
        .set('Authorization', rootBearer)
        .send({retention_days: 30})
        .expect(200);
      await created.taskScheduler.processClaimableTasks();

      const remainingLogs = await separateLogDb.select().from(logs);
      const remainingAudits = await separateLogDb.select().from(auditLogs);
      expect(remainingLogs.length).toBe(0);
      expect(remainingAudits.length).toBeGreaterThanOrEqual(1);
      expect(
        remainingAudits.some(
          (a) => a.action === 'security.critical_audit_must_never_expire',
        ),
      ).toBe(true);

      // =====================================================================
      // 4. Only administrators may read the model catalog and details.
      for (const path of [
        '/api/pricing',
        '/api/perf-metrics',
        '/api/models',
        '/api/models/',
        '/api/models/search',
        '/api/vendors/',
      ]) {
        await request(created.app).get(path).expect(401);
        await request(created.app)
          .get(path)
          .set('Authorization', aliceBearer)
          .expect(403);
        for (const bearer of [adminBearer, rootBearer]) {
          await request(created.app)
            .get(path)
            .set('Authorization', bearer)
            .expect(200);
        }
      }
      await request(created.app)
        .get('/api/user/models')
        .set('Authorization', aliceBearer)
        .expect(200);
      await request(created.app).get('/api/perf-metrics/summary').expect(401);

      // Retired routes must remain unavailable even to administrators.
      expect(matchPatRouteRule('GET', '/rankings')).toBeNull();
      await request(created.app)
        .get('/api/rankings')
        .set('Authorization', rootBearer)
        .expect(404);
      expect(matchPatRouteRule('GET', '/deployments/settings')).toBeNull();
      expect(
        matchPatRouteRule('POST', '/deployments/example/start'),
      ).toBeNull();
      expect(matchPatRouteRule('DELETE', '/deployments/example')).toBeNull();
      await request(created.app)
        .get('/api/deployments')
        .set('Authorization', rootBearer)
        .expect(404);
      await request(created.app)
        .post('/api/deployments')
        .set('Authorization', rootBearer)
        .send({})
        .expect(404);
      await request(created.app)
        .post('/api/deployments/example/bind-channel')
        .set('Authorization', rootBearer)
        .expect(404);
    } finally {
      created.dispose();
      await primaryPglite.close();
      await separateLogPglite.close();
    }
  }, 60_000);
});
