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
import {DistributedSystemTaskScheduler} from '../../services/system_service/service/node_sync_and_scheduler_service.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {runSeparateLogDatabaseMigrations} from '../../services/system_service/service/overload_and_logdb_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
import {auditLogs} from '../../services/user_service/domain/audit_log.js';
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

describe('Phase 10 integration: two-node <5s 7-topic hot-sync & matching watermarks, two-master leased task scheduler & expired-lease takeover, zero-loss high-concurrency quota_data/perf_metrics, permanent separate-LogDB audit_logs, role-isolated Sankey, HeaderNavModules, and io.net deployments', () => {
  it('verifies the full Phase 10 multi-node HA, observability, and analytics acceptance matrix', async () => {
    const primaryPglite = new PGlite();
    const separateLogPglite = new PGlite();
    const db = drizzlePglite(primaryPglite) as unknown as DatabaseClient;
    const separateLogDb = drizzlePglite(
      separateLogPglite,
    ) as unknown as DatabaseClient;

    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });
    // Separate LogDB migrates ONLY `logs` and `audit_logs` (`ROADMAP.md:413`)!
    await runSeparateLogDatabaseMigrations(separateLogDb, true);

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

    let clockMs = Date.UTC(2026, 7, 1, 12, 0, 0);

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
                message: {role: 'assistant', content: 'HA OK'},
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

    const sharedEnv = {
      SESSION_SECRET: 'phase10-shared-session-secret-32-chars!!',
      CRYPTO_SECRET: 'phase10-shared-crypto-secret-32-chars!!!',
      DATABASE_URL: 'postgres://local/primary',
      LOG_DATABASE_URL: 'postgres://local/logs',
      MEMORY_CACHE_ENABLED: 'true',
      CRITICAL_RATE_LIMIT: '500',
      GLOBAL_WEB_RATE_LIMIT: '2000',
      GLOBAL_API_RATE_LIMIT: '2000',
    };

    // --- Spin up TWO Cluster Nodes sharing `db` & `separateLogDb` (`node-a-master` & `node-b-slave`) ---
    const configA = loadAppConfig(
      {...sharedEnv, NODE_TYPE: 'master', NODE_NAME: 'node-a-master'},
      {},
    );
    const optionCenterA = new OptionCenter();
    const setupManagerA = new SetupManager({
      version: configA.version,
      optionCenter: optionCenterA,
    });
    await setupManagerA.checkSetupAtStartup(db);
    await optionCenterA.loadFromDatabase(db);

    const nodeA = createApp({
      config: configA,
      db,
      logDb: separateLogDb,
      optionCenter: optionCenterA,
      setupManager: setupManagerA,
      argon2Overrides: FAST_ARGON2,
      bcryptRounds: 4,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });

    const configB = loadAppConfig(
      {
        ...sharedEnv,
        NODE_TYPE: 'slave',
        NODE_NAME: 'node-b-slave',
        FRONTEND_BASE_URL: 'https://console.master.test',
      },
      {},
    );
    const optionCenterB = new OptionCenter();
    const setupManagerB = new SetupManager({
      version: configB.version,
      optionCenter: optionCenterB,
    });
    await setupManagerB.checkSetupAtStartup(db);
    await optionCenterB.loadFromDatabase(db);

    const nodeB = createApp({
      config: configB,
      db,
      logDb: separateLogDb,
      optionCenter: optionCenterB,
      setupManager: setupManagerB,
      argon2Overrides: FAST_ARGON2,
      bcryptRounds: 4,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });

    try {
      await nodeA.clusterSync.readStartupSyncRevisions();
      await nodeB.clusterSync.readStartupSyncRevisions();

      // Slave node `FRONTEND_BASE_URL` 301 redirect (`ROADMAP.md:424`)
      const slaveSpaRedirect = await request(nodeB.app).get('/dashboard');
      expect(slaveSpaRedirect.status).toBe(301);
      expect(slaveSpaRedirect.headers.location).toBe(
        'https://console.master.test/dashboard',
      );

      // Setup Root on Node A + register Admin & Common user for RBAC & role-isolated Sankey tests
      await request(nodeA.app)
        .post('/api/setup')
        .send({
          username: 'rootp10',
          password: 'RootPassword123!',
          confirmPassword: 'RootPassword123!',
        })
        .expect(200);
      await setupManagerB.checkSetupAtStartup(db);

      const rootLogin = await request(nodeA.app)
        .post('/api/user/login')
        .send({username: 'rootp10', password: 'RootPassword123!'})
        .expect(200);
      const rootBearer = `Bearer ${rootLogin.body.data.access_token as string}`;

      await request(nodeA.app)
        .post('/api/user/register')
        .send({
          username: 'adminp10',
          password: 'AdminPassword123!',
          password2: 'AdminPassword123!',
        })
        .expect(200);
      const [adminUserRow] = await db
        .select()
        .from(users)
        .where(eq(users.username, 'adminp10'));
      await db
        .update(users)
        .set({role: 10})
        .where(eq(users.id, adminUserRow!.id));

      await request(nodeA.app)
        .post('/api/user/register')
        .send({
          username: 'alicep10',
          password: 'AlicePassword123!',
          password2: 'AlicePassword123!',
        })
        .expect(200);

      const adminLogin = await request(nodeA.app)
        .post('/api/user/login')
        .send({username: 'adminp10', password: 'AdminPassword123!'})
        .expect(200);
      const adminBearer = `Bearer ${adminLogin.body.data.access_token as string}`;

      const aliceLogin = await request(nodeA.app)
        .post('/api/user/login')
        .send({username: 'alicep10', password: 'AlicePassword123!'})
        .expect(200);
      const aliceBearer = `Bearer ${aliceLogin.body.data.access_token as string}`;

      // =====================================================================
      // 1. Two-Node Cluster Hot-Sync (<5s) & Matching Watermarks (`ROADMAP.md:439`)
      //    Mutate pricing, channels, permissions, custom OAuth provider (FOR UPDATE), and plugin on Node A ->
      //    Node B hot-syncs on its 3s tick and `/api/system-info/sync` shows `converged: true` & matching watermarks!
      // =====================================================================

      // (a) Node A updates model pricing (`gpt-4o` ModelPrice = 0.05)
      const snapBefore = await request(nodeA.app)
        .get('/api/option/model_pricing?model=gpt-4o')
        .set('Authorization', rootBearer)
        .expect(200);
      const ver =
        snapBefore.body.data.entries[0]?.version ??
        snapBefore.body.data.empty_version;
      await request(nodeA.app)
        .post('/api/option/model_pricing')
        .set('Authorization', rootBearer)
        .send({
          changes: [
            {
              model_name: 'gpt-4o',
              expected_version: ver,
              values: {ModelPrice: 0.05},
            },
          ],
        })
        .expect(200);

      // (b) Node A adds a channel
      await request(nodeA.app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'HA-Synced-Channel',
            type: ChannelType.OpenAI,
            key: 'sk-ha-1',
            base_url: 'https://api.openai.test',
            models: 'gpt-4o',
            group: 'default',
          },
        })
        .expect(200);

      // (c) Node A updates Admin RBAC permission override (deny `channel:write`)
      await request(nodeA.app)
        .post(`/api/user/${adminUserRow!.id}/permissions`)
        .set('Authorization', rootBearer)
        .send({
          overrides: [{resource: 'channel', action: 'write', effect: 'deny'}],
        })
        .expect(200);

      // (d) Node A creates a Custom OAuth Provider (transactional `FOR UPDATE` bump on `sync_oauth_providers`!)
      await request(nodeA.app)
        .post('/api/custom-oauth-provider')
        .set('Authorization', rootBearer)
        .send({
          slug: 'corp-sso',
          name: 'Corp SSO',
          client_id: 'cid_corp',
          client_secret: 'csec_corp',
          authorization_endpoint: 'https://sso.corp.test/authorize',
          token_endpoint: 'https://sso.corp.test/token',
          userinfo_endpoint: 'https://sso.corp.test/userinfo',
        })
        .expect(200);

      // (e) Node A installs a custom task plugin with dynamic route `/acme_ha/v1/jobs`
      await request(nodeA.app)
        .post('/api/plugin/task')
        .set('Authorization', rootBearer)
        .send({
          origin: 'manual',
          source: `module.exports = {
              meta: {
                key: "acme_ha",
                version: "1.0.0",
                models: ["acme-ha-1"],
                routes: [{ method: "POST", path: "/acme_ha/v1/jobs", action: "generate" }]
              },
              submit(inp) { return { payload: inp.body }; }
            };`,
        })
        .expect(200);

      // Trigger Node B's 3-second sync bus tick (< 5s SLA!) -> reloads options, channels, authz, oauth_providers, plugins, models!
      const syncStartMs = performance.now();
      const bSyncTick = await nodeB.clusterSync.pollSyncBusTick();
      const syncElapsedMs = performance.now() - syncStartMs;
      expect(syncElapsedMs).toBeLessThan(5000);
      expect(bSyncTick.reloadedTopics).toEqual(
        expect.arrayContaining([
          'options',
          'channels',
          'authz',
          'oauth_providers',
          'plugins',
          'models',
        ]),
      );
      // Master finishes converged sync tasks
      await nodeA.clusterSync.finishAppliedSyncTasks();

      // Verify Node B hot-synced all 5 changes!
      expect(optionCenterB.get('ModelPrice')).toContain('0.05');
      const bOauthList = await nodeB.oauthService.listCustomProviders();
      expect(bOauthList.some((p) => p.slug === 'corp-sso')).toBe(true);
      expect(
        nodeB.taskPluginService.currentRoutingGeneration.pluginsByKey.has(
          'acme_ha',
        ),
      ).toBe(true);
      // Node B enforces the synced RBAC deny override on `adminp10`!
      const deniedOnNodeB = await nodeB.authzPatService.actorHasPermission(
        {
          userId: adminUserRow!.id,
          username: 'adminp10',
          role: 10,
          status: 1,
          group: 'default',
        },
        'channel',
        'write',
      );
      expect(deniedOnNodeB).toBe(false);

      // Verify `/api/system-info/sync` shows `converged: true` and matching watermarks on both nodes!
      const clusterSyncRes = await request(nodeA.app)
        .get('/api/system-info/sync')
        .set('Authorization', rootBearer)
        .expect(200);
      expect(clusterSyncRes.body.data.converged).toBe(true);
      expect(clusterSyncRes.body.data.online_nodes).toBe(2);
      const revA = clusterSyncRes.body.data.nodes.find(
        (n: {node_name: string}) => n.node_name === 'node-a-master',
      ).sync_revisions;
      const revB = clusterSyncRes.body.data.nodes.find(
        (n: {node_name: string}) => n.node_name === 'node-b-slave',
      ).sync_revisions;
      expect(revB.options).toBe(revA.options);
      expect(revB.channels).toBe(revA.channels);
      expect(revB.authz).toBe(revA.authz);
      expect(revB.oauth_providers).toBe(revA.oauth_providers);
      expect(revB.plugins).toBe(revA.plugins);
      expect(revB.models).toBe(revA.models);

      // =====================================================================
      // 2. Two-Master Concurrent Distributed Scheduler & Expired-Lease Safe Takeover (`ROADMAP.md:439`)
      // =====================================================================
      const schedulerM1 = new DistributedSystemTaskScheduler({
        db,
        logDb: separateLogDb,
        optionCenter: optionCenterA,
        nodeName: 'master-1',
        isMasterNode: true,
        leaseDurationSeconds: 60,
        nowMs: () => clockMs,
      });
      const schedulerM2 = new DistributedSystemTaskScheduler({
        db,
        logDb: separateLogDb,
        optionCenter: optionCenterA,
        nodeName: 'master-2',
        isMasterNode: true,
        leaseDurationSeconds: 60,
        nowMs: () => clockMs,
      });

      let balanceExecCount = 0;
      schedulerM1.registerTaskHandler('channel_balance', async () => {
        balanceExecCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return {by: 'master-1'};
      });
      schedulerM2.registerTaskHandler('channel_balance', async () => {
        balanceExecCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return {by: 'master-2'};
      });

      // Both masters enqueue & claim concurrently -> deduplicated by `active_key`, runs on ONLY ONE master!
      const [enq1, enq2] = await Promise.all([
        schedulerM1.enqueueTask({
          type: 'channel_balance',
          triggerSource: 'scheduled',
        }),
        schedulerM2.enqueueTask({
          type: 'channel_balance',
          triggerSource: 'scheduled',
        }),
      ]);
      expect(enq1.task.id).toBe(enq2.task.id);
      expect(enq1.deduplicated !== enq2.deduplicated).toBe(true);

      await Promise.all([
        schedulerM1.processClaimableTasks(),
        schedulerM2.processClaimableTasks(),
      ]);
      expect(balanceExecCount).toBe(1);

      // Simulate crashed lease holder on `model_update`: Master 1 acquires lease & stalls beyond 60s -> Master 2 safely takes over!
      let releaseStalledMaster1!: () => void;
      const stalledPromise = new Promise<void>((res) => {
        releaseStalledMaster1 = res;
      });
      let takeoverExecutedByM2 = false;

      schedulerM1.registerTaskHandler('model_update', async (ctx) => {
        await stalledPromise;
        // By the time Master 1 unfreezes, its lease fence was lost to Master 2!
        const ok = await ctx.reportProgress(50, 'late write from stalled M1');
        expect(ok).toBe(false);
        return {by: 'stalled-m1'};
      });
      schedulerM2.registerTaskHandler('model_update', async () => {
        takeoverExecutedByM2 = true;
        return {by: 'takeover-m2'};
      });

      const {task: leaseTask} = await schedulerM1.enqueueTask({
        type: 'model_update',
        triggerSource: 'scheduled',
      });
      const m1Execution = schedulerM1.tryClaimAndExecuteTask(leaseTask, {
        suppressAutoRenewal: true,
      });
      // Wait 20ms so Master 1 holds the running lease
      await new Promise((r) => setTimeout(r, 20));

      // While lease is active (`+30s < 60s`), Master 2 CANNOT claim it!
      clockMs += 30_000;
      expect(await schedulerM2.processClaimableTasks()).toBe(0);

      // Advance past 60s lease expiry (`+35s => +65s > 60s`) -> Master 2 safely takes over and completes!
      clockMs += 35_000;
      expect(await schedulerM2.processClaimableTasks()).toBe(1);
      expect(takeoverExecutedByM2).toBe(true);

      // Unfreeze stalled Master 1 -> its SQL lease fence rejects stale completion!
      releaseStalledMaster1();
      const m1Out = await m1Execution;
      expect(m1Out.completed).toBe(false);

      const finalTaskRow = await schedulerM2.getTaskById(leaseTask.id);
      expect(finalTaskRow?.status).toBe('completed');
      expect(finalTaskRow?.ownerNode).toBe('master-2');

      // =====================================================================
      // 3. High-Concurrency Zero-Loss `quota_data` & `perf_metrics` (with Transient DB Error Re-Buffering!)
      // =====================================================================
      nodeA.quotaAnalytics.simulateNextFlushFailures(1);
      nodeA.perfMetricsService.simulateNextFlushFailures(1);

      const CONCURRENCY = 200;
      await Promise.all(
        Array.from({length: CONCURRENCY}, (_, idx) =>
          Promise.resolve().then(() => {
            nodeA.quotaAnalytics.recordQuotaSample({
              userId: adminUserRow!.id,
              username: 'adminp10',
              tokenId: 10,
              tokenName: 'prod-key',
              modelName: idx % 2 === 0 ? 'gpt-4o' : 'claude-sonnet-4-5',
              group: 'default',
              channelId: 1,
              nodeName: 'node-a-master',
              quota: 1000,
              tokenUsed: 250,
              timestampSeconds: Math.floor(clockMs / 1000) - 7200,
            });
            nodeA.perfMetricsService.recordRelaySample({
              modelName: 'gpt-4o',
              group: 'default',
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
      await nodeA.quotaAnalytics.flush();
      await nodeA.quotaAnalytics.flush();
      await nodeA.perfMetricsService.flushEndedBuckets({
        includeCurrentPeriod: true,
      });
      await nodeA.perfMetricsService.flushEndedBuckets({
        includeCurrentPeriod: true,
      });

      const dashRes = await request(nodeA.app)
        .get('/api/data')
        .set('Authorization', rootBearer)
        .expect(200);
      expect(dashRes.body.data.summary.total_count).toBe(CONCURRENCY);
      expect(dashRes.body.data.summary.total_quota).toBe(CONCURRENCY * 1000);
      expect(dashRes.body.data.summary.total_tokens).toBe(CONCURRENCY * 250);

      const perfSummaryRes = await request(nodeA.app)
        .get('/api/perf-metrics/summary?model_name=gpt-4o')
        .expect(200);
      expect(perfSummaryRes.body.data.items[0].total_requests).toBe(
        CONCURRENCY,
      );
      expect(
        perfSummaryRes.body.data.sparklines['gpt-4o'].tps.length,
      ).toBeGreaterThan(0);

      // Role-Isolated Sankey verification (`ROADMAP.md:411`)!
      nodeA.quotaAnalytics.recordQuotaSample({
        userId: aliceLogin.body.data.user.id as number,
        username: 'alicep10',
        tokenId: 99,
        tokenName: 'alice-secret-tok',
        modelName: 'gpt-4o',
        group: 'default',
        channelId: 1,
        nodeName: 'node-a-master',
        quota: 500,
        tokenUsed: 100,
      });

      const userSankey = await request(nodeA.app)
        .get('/api/data/self/sankey')
        .set('Authorization', aliceBearer)
        .expect(200);
      expect(userSankey.body.data.layers).toEqual(['token', 'group', 'model']);

      const adminSankey = await request(nodeA.app)
        .get('/api/data/sankey')
        .set('Authorization', adminBearer)
        .expect(200);
      // Admin NEVER sees `token` or `node`!
      expect(adminSankey.body.data.layers).toEqual([
        'user',
        'group',
        'model',
        'channel',
      ]);

      const rootSankey = await request(nodeA.app)
        .get('/api/data/sankey')
        .set('Authorization', rootBearer)
        .expect(200);
      expect(rootSankey.body.data.layers).toEqual([
        'user',
        'node',
        'token',
        'group',
        'model',
        'channel',
      ]);

      // =====================================================================
      // 4. Separate LogDB `log_cleanup` Deletes Expired `logs` While Retaining `audit_logs` Permanently!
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

      await request(nodeA.app)
        .post('/api/system-task/log-cleanup')
        .set('Authorization', rootBearer)
        .send({retention_days: 30})
        .expect(200);
      await nodeA.taskScheduler.processClaimableTasks();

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
      // 5. `HeaderNavModules` Gating & `io.net` GPU Model Deployment Channel Binding (`ROADMAP.md:424`)
      // =====================================================================
      await request(nodeA.app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {
              key: 'HeaderNavModules',
              value: JSON.stringify({
                pricing: {enabled: false},
                rankings: {enabled: true, requireAuth: true},
              }),
            },
          ],
        })
        .expect(200);

      // Disabled `/api/pricing` returns 403 anonymously & to non-root, but 200 to Root with Authorization header!
      await request(nodeA.app).get('/api/pricing').expect(403);
      await request(nodeA.app)
        .get('/api/pricing')
        .set('Authorization', aliceBearer)
        .expect(403);
      await request(nodeA.app)
        .get('/api/pricing')
        .set('Authorization', rootBearer)
        .expect(200);

      // `/api/perf-metrics` under `HeaderNavModulePublicOrUserAuth("pricing")` degrades to 401 login-only (NEVER 403!)
      await request(nodeA.app).get('/api/perf-metrics').expect(401);
      await request(nodeA.app)
        .get('/api/perf-metrics')
        .set('Authorization', aliceBearer)
        .expect(200);

      // `rankings` with `requireAuth: true` returns 401 anonymously and 200 to signed-in user
      await request(nodeA.app).get('/api/rankings').expect(401);
      const rankRes = await request(nodeA.app)
        .get('/api/rankings')
        .set('Authorization', aliceBearer)
        .expect(200);
      expect(rankRes.body.data.items.length).toBeGreaterThan(0);

      // `io.net` deployment create + bind to channel
      const depRes = await request(nodeA.app)
        .post('/api/deployments')
        .set('Authorization', rootBearer)
        .send({
          name: 'llama-70b-ha',
          model_name: 'llama-3.3-70b',
          hardware_id: 'h100-80gb',
          engine: 'vllm',
        })
        .expect(200);
      const depId = depRes.body.data.id as string;

      const bindRes = await request(nodeA.app)
        .post(`/api/deployments/${depId}/bind-channel`)
        .set('Authorization', rootBearer)
        .expect(200);
      expect(bindRes.body.data.channel_id).toBeGreaterThan(0);
    } finally {
      nodeA.dispose();
      nodeB.dispose();
      await primaryPglite.close();
      await separateLogPglite.close();
    }
  }, 90_000);
});
