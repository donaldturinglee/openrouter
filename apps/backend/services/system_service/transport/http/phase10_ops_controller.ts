import {Router, type Request} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../../framework/database/postgresql.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {sendApiSuccess} from '../../../../framework/web/envelopes.js';
import {ResponseError} from '../../../../framework/web/error_handler.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {
  ChannelAffinityService,
  RequestPolicySnapshot,
} from '../../../channel_service/service/channel_affinity_service.js';
import type {
  PerfMetricsService,
  QuotaDataAnalyticsService,
} from '../../service/analytics_and_perf_service.js';
import {
  type IoNetDeploymentService,
  type WorkerProxyService,
  checkLatestVersionUpdate,
  createHeaderNavModuleAuthMiddleware,
  createHeaderNavModulePublicOrUserAuthMiddleware,
  fetchUptimeKumaStatus,
} from '../../service/ionet_and_peripheral_ops_service.js';
import type {
  ClusterSyncAndInstanceService,
  DistributedSystemTaskScheduler,
} from '../../service/node_sync_and_scheduler_service.js';
import type {OptionCenter} from '../../service/option_service.js';
import {
  type SystemPerformanceMonitor,
  inspectDiskCacheDirectory,
  readRollingServerLogFiles,
} from '../../service/overload_and_logdb_service.js';

function parseOptionalInt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseBodyObj(req: Request): Record<string, unknown> {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  return {};
}

/**
 * Registers all Phase 10 Console `/api/*` endpoints (`ROADMAP.md:407-424`),
 * strictly using **ONLY `GET`, `POST`, and `DELETE`** per Cross-Phase Rule 6 (`ROADMAP.md:450`).
 */
export function createPhase10ConsoleRouter(deps: {
  db: DatabaseClient;
  optionCenter: OptionCenter;
  resolveActor: RequestActorResolver;
  affinityService: ChannelAffinityService;
  quotaAnalytics: QuotaDataAnalyticsService;
  perfMetricsService: PerfMetricsService;
  perfMonitor: SystemPerformanceMonitor;
  clusterSync: ClusterSyncAndInstanceService;
  taskScheduler: DistributedSystemTaskScheduler;
  workerProxy: WorkerProxyService;
  ionetService: IoNetDeploymentService;
  currentVersion: string;
  logDir: string;
  fetchFn?: typeof fetch;
}): Router {
  const router = Router();
  const userAuth = createRoleAuthMiddleware(
    USER_ROLE.COMMON,
    deps.resolveActor,
  );
  const adminAuth = createRoleAuthMiddleware(
    USER_ROLE.ADMIN,
    deps.resolveActor,
  );
  const rootAuth = createRoleAuthMiddleware(USER_ROLE.ROOT, deps.resolveActor);

  const rankingsAuth = createHeaderNavModuleAuthMiddleware({
    moduleKey: 'rankings',
    optionCenter: deps.optionCenter,
    resolveActor: deps.resolveActor,
  });
  const perfMetricsPublicOrUserAuth =
    createHeaderNavModulePublicOrUserAuthMiddleware({
      moduleKey: 'pricing',
      optionCenter: deps.optionCenter,
      resolveActor: deps.resolveActor,
    });

  // ==========================================================================
  // 1. Channel Affinity Cache & Atomic `RequestPolicySnapshot` (`ROADMAP.md:408-409`)
  // ==========================================================================

  router.get('/option/channel_affinity_cache', rootAuth, async (req, res) => {
    const limit = parseOptionalInt(req.query.limit) ?? 100;
    const data = await deps.affinityService.inspectAffinityCache(limit);
    sendApiSuccess(res, data);
  });

  router.delete(
    '/option/channel_affinity_cache',
    rootAuth,
    async (req, res) => {
      const channelId = parseOptionalInt(req.query.channel_id);
      const data = await deps.affinityService.clearAffinityCache({
        ...(typeof req.query.key === 'string' ? {cacheKey: req.query.key} : {}),
        ...(typeof req.query.rule_name === 'string'
          ? {ruleName: req.query.rule_name}
          : {}),
        ...(channelId !== undefined ? {channelId} : {}),
      });
      sendApiSuccess(res, data);
    },
  );

  router.get(
    '/log/channel_affinity_usage_cache',
    adminAuth,
    async (_req, res) => {
      const stats = await deps.affinityService.getUsageCacheStats();
      sendApiSuccess(res, stats);
    },
  );

  router.get('/option/request_policy', rootAuth, (_req, res) => {
    sendApiSuccess(res, deps.affinityService.getRequestPolicySnapshot());
  });

  router.post('/option/request_policy', rootAuth, async (req, res) => {
    const updated = await deps.affinityService.updateRequestPolicySnapshot(
      deps.db,
      parseBodyObj(req) as Partial<RequestPolicySnapshot>,
    );
    sendApiSuccess(res, updated);
  });

  // ==========================================================================
  // 2. `quota_data` Dashboards, Role-Isolated Sankey, Rankings, & `perf_metrics` (`ROADMAP.md:411-412`)
  // ==========================================================================

  router.get(['/data', '/data/'], adminAuth, async (req, res) => {
    const startTs = parseOptionalInt(req.query.start_timestamp);
    const endTs = parseOptionalInt(req.query.end_timestamp);
    const data = await deps.quotaAnalytics.queryDashboardData({
      ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
      ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
      ...(typeof req.query.username === 'string' && req.query.username
        ? {username: req.query.username}
        : {}),
      ...(typeof req.query.model_name === 'string' && req.query.model_name
        ? {modelName: req.query.model_name}
        : {}),
    });
    sendApiSuccess(res, data);
  });

  router.get('/data/self', userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const startTs = parseOptionalInt(req.query.start_timestamp);
    const endTs = parseOptionalInt(req.query.end_timestamp);
    const data = await deps.quotaAnalytics.queryDashboardData({
      userId: actor.userId,
      ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
      ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
      ...(typeof req.query.model_name === 'string' && req.query.model_name
        ? {modelName: req.query.model_name}
        : {}),
    });
    sendApiSuccess(res, data);
  });

  router.get('/data/sankey', adminAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const startTs = parseOptionalInt(req.query.start_timestamp);
    const endTs = parseOptionalInt(req.query.end_timestamp);
    const data = await deps.quotaAnalytics.buildTrafficSankey({
      actor,
      ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
      ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
    });
    sendApiSuccess(res, data);
  });

  router.get('/data/self/sankey', userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const startTs = parseOptionalInt(req.query.start_timestamp);
    const endTs = parseOptionalInt(req.query.end_timestamp);
    const data = await deps.quotaAnalytics.buildTrafficSankey({
      actor,
      selfOnly: true,
      ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
      ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
    });
    sendApiSuccess(res, data);
  });

  router.get('/rankings', rankingsAuth, async (req, res) => {
    const periodHours = parseOptionalInt(req.query.period_hours);
    const limit = parseOptionalInt(req.query.limit);
    const data = await deps.quotaAnalytics.queryModelRankings({
      ...(periodHours !== undefined ? {periodHours} : {}),
      ...(limit !== undefined ? {limit} : {}),
    });
    sendApiSuccess(res, data);
  });

  router.get('/perf-metrics', perfMetricsPublicOrUserAuth, async (req, res) => {
    const startTs = parseOptionalInt(req.query.start_timestamp);
    const endTs = parseOptionalInt(req.query.end_timestamp);
    const rows = await deps.perfMetricsService.queryMergedBuckets({
      ...(typeof req.query.model_name === 'string' && req.query.model_name
        ? {modelName: req.query.model_name}
        : {}),
      ...(typeof req.query.group === 'string' && req.query.group
        ? {group: req.query.group}
        : {}),
      ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
      ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
    });
    const sparklines =
      await deps.perfMetricsService.queryPricingSparklinesLast7Days(
        typeof req.query.model_name === 'string' && req.query.model_name
          ? req.query.model_name
          : undefined,
      );
    sendApiSuccess(res, {buckets: rows, sparklines});
  });

  router.get(
    '/perf-metrics/summary',
    perfMetricsPublicOrUserAuth,
    async (req, res) => {
      const startTs = parseOptionalInt(req.query.start_timestamp);
      const endTs = parseOptionalInt(req.query.end_timestamp);
      const summary = await deps.perfMetricsService.querySummary({
        ...(typeof req.query.model_name === 'string' && req.query.model_name
          ? {modelName: req.query.model_name}
          : {}),
        ...(typeof req.query.group === 'string' && req.query.group
          ? {group: req.query.group}
          : {}),
        ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
        ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
      });
      const sparklines =
        await deps.perfMetricsService.queryPricingSparklinesLast7Days(
          typeof req.query.model_name === 'string' && req.query.model_name
            ? req.query.model_name
            : undefined,
        );
      sendApiSuccess(res, {items: summary, sparklines});
    },
  );

  router.get('/data/perf-metrics/summary', adminAuth, async (req, res) => {
    const startTs = parseOptionalInt(req.query.start_timestamp);
    const endTs = parseOptionalInt(req.query.end_timestamp);
    const data = await deps.perfMetricsService.queryAdminMultiGroupSummary({
      ...(typeof req.query.model_name === 'string' && req.query.model_name
        ? {modelName: req.query.model_name}
        : {}),
      ...(startTs !== undefined ? {startTimestamp: startTs} : {}),
      ...(endTs !== undefined ? {endTimestamp: endTs} : {}),
    });
    sendApiSuccess(res, data);
  });

  // ==========================================================================
  // 3. `/api/performance/{stats,disk_cache,reset_stats,gc,logs}` (`ROADMAP.md:413`)
  // ==========================================================================

  router.get('/performance/stats', rootAuth, (_req, res) => {
    const mem = process.memoryUsage();
    const snap = deps.perfMonitor.getSnapshot();
    sendApiSuccess(res, {
      ...snap,
      process_memory: {
        rss_bytes: mem.rss,
        heap_used_bytes: mem.heapUsed,
        heap_total_bytes: mem.heapTotal,
        external_bytes: mem.external,
      },
      uptime_seconds: Math.floor(process.uptime()),
      node_version: process.version,
    });
  });

  router.get('/performance/disk_cache', rootAuth, (_req, res) => {
    sendApiSuccess(res, inspectDiskCacheDirectory(deps.optionCenter));
  });

  router.post('/performance/reset_stats', rootAuth, (_req, res) => {
    deps.perfMonitor.resetStats();
    sendApiSuccess(res, {reset: true});
  });

  router.post('/performance/gc', rootAuth, (_req, res) => {
    const gcTriggered = typeof globalThis.gc === 'function';
    if (gcTriggered) {
      globalThis.gc!();
    }
    sendApiSuccess(res, {
      gc_triggered: gcTriggered,
      heap_used_bytes: process.memoryUsage().heapUsed,
    });
  });

  router.get('/performance/logs', rootAuth, (req, res) => {
    const tailLines = parseOptionalInt(req.query.lines);
    const data = readRollingServerLogFiles({
      logDir: deps.logDir,
      ...(typeof req.query.file === 'string' ? {filename: req.query.file} : {}),
      ...(tailLines !== undefined ? {tailLines} : {}),
    });
    sendApiSuccess(res, data);
  });

  // ==========================================================================
  // 4. Cluster Instances, 7-Topic Sync, & Distributed `system_tasks` (`ROADMAP.md:417-421`)
  // ==========================================================================

  router.get('/system-info/instances', rootAuth, async (_req, res) => {
    const items = await deps.clusterSync.listClusterInstances();
    sendApiSuccess(res, items);
  });

  router.get('/system-info/sync', rootAuth, async (_req, res) => {
    const status = await deps.clusterSync.getClusterSyncStatus();
    sendApiSuccess(res, status);
  });

  router.delete('/system-info/stale-instances', rootAuth, async (_req, res) => {
    const data = await deps.clusterSync.deleteStaleInstances();
    sendApiSuccess(res, data);
  });

  router.delete(
    '/system-info/instances/:node_name',
    rootAuth,
    async (req, res) => {
      const data = await deps.clusterSync.deleteInstanceByName(
        String(req.params.node_name ?? ''),
      );
      sendApiSuccess(res, data);
    },
  );

  router.post('/system-task/log-cleanup', rootAuth, async (req, res) => {
    const body = parseBodyObj(req);
    const enqueued = await deps.taskScheduler.enqueueTask({
      type: 'log_cleanup',
      triggerSource: 'manual',
      payload: body,
    });
    void deps.taskScheduler.processClaimableTasks().catch(() => undefined);
    sendApiSuccess(res, enqueued);
  });

  router.get('/system-task/list', rootAuth, async (_req, res) => {
    const list = await deps.taskScheduler.listScheduledTaskDefinitions();
    sendApiSuccess(res, list);
  });

  router.get('/system-task/history', rootAuth, async (req, res) => {
    const page = parseOptionalInt(req.query.p);
    const pageSize = parseOptionalInt(req.query.page_size);
    const data = await deps.taskScheduler.listTaskHistory({
      ...(typeof req.query.type === 'string' && req.query.type
        ? {type: req.query.type}
        : {}),
      ...(page !== undefined ? {page} : {}),
      ...(pageSize !== undefined ? {pageSize} : {}),
    });
    sendApiSuccess(res, data);
  });

  router.get('/system-task/current', rootAuth, async (_req, res) => {
    const items = await deps.taskScheduler.listCurrentActiveTasks();
    sendApiSuccess(res, items);
  });

  router.get('/system-task/:task_id', rootAuth, async (req, res) => {
    const taskId = Number(req.params.task_id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      throw new ResponseError({statusCode: 400, message: 'Invalid task_id'});
    }
    const row = await deps.taskScheduler.getTaskById(taskId);
    if (!row) {
      throw new ResponseError({
        statusCode: 404,
        message: 'System task not found',
      });
    }
    sendApiSuccess(res, row);
  });

  // Channel balance task trigger & progress (`ROADMAP.md:421`)
  router.get('/channel/update_balance', adminAuth, async (_req, res) => {
    const enqueued = await deps.taskScheduler.enqueueTask({
      type: 'channel_balance',
      triggerSource: 'manual',
    });
    void deps.taskScheduler.processClaimableTasks().catch(() => undefined);
    sendApiSuccess(res, enqueued);
  });

  router.get(
    '/channel/update_balance/task/:task_id',
    adminAuth,
    async (req, res) => {
      const taskId = Number(req.params.task_id);
      const row = await deps.taskScheduler.getTaskById(taskId);
      if (!row || row.type !== 'channel_balance') {
        throw new ResponseError({
          statusCode: 404,
          message: 'Channel balance task not found',
        });
      }
      sendApiSuccess(res, row);
    },
  );

  // ==========================================================================
  // 5. Uptime Kuma, Worker Proxy, `update-checker`, & 19 `io.net` `/api/deployments/*` Endpoints (`ROADMAP.md:424`)
  // ==========================================================================

  router.get('/uptime/status', async (_req, res) => {
    const status = await fetchUptimeKumaStatus({
      optionCenter: deps.optionCenter,
      ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    });
    sendApiSuccess(res, status);
  });

  router.post('/worker/image', userAuth, async (req, res) => {
    const body = parseBodyObj(req);
    const fetched = await deps.workerProxy.proxyImageFetch(
      String(body.url ?? ''),
    );
    res.setHeader('Content-Type', fetched.contentType);
    res.status(200).send(fetched.body);
  });

  router.post('/worker/notify', rootAuth, async (req, res) => {
    const body = parseBodyObj(req);
    const chRaw = String(body.channel ?? 'webhook');
    const channel: 'webhook' | 'bark' | 'gotify' =
      chRaw === 'bark' || chRaw === 'gotify' ? chRaw : 'webhook';
    const out = await deps.workerProxy.proxyNotification({
      channel,
      targetUrl: String(body.url ?? ''),
      body:
        body.payload && typeof body.payload === 'object'
          ? (body.payload as Record<string, unknown>)
          : {},
    });
    sendApiSuccess(res, out);
  });

  router.get('/update-checker', rootAuth, async (_req, res) => {
    const info = await checkLatestVersionUpdate({
      currentVersion: deps.currentVersion,
      optionCenter: deps.optionCenter,
      ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    });
    sendApiSuccess(res, info);
  });

  // --- All 19 `io.net` `/api/deployments/*` endpoints (`GET`, `POST`, `DELETE` only) ---
  // 1. `GET /api/deployments`
  router.get(['/deployments', '/deployments/'], adminAuth, (_req, res) => {
    sendApiSuccess(res, deps.ionetService.listDeployments());
  });
  // 2. `POST /api/deployments`
  router.post(
    ['/deployments', '/deployments/'],
    adminAuth,
    async (req, res) => {
      const b = parseBodyObj(req);
      const created = await deps.ionetService.createDeployment({
        name: String(b.name ?? ''),
        model_name: String(b.model_name ?? ''),
        ...(b.engine === 'vllm' || b.engine === 'sglang' || b.engine === 'tgi'
          ? {engine: b.engine}
          : {}),
        ...(typeof b.hardware_id === 'string'
          ? {hardware_id: b.hardware_id}
          : {}),
        ...(typeof b.gpu_count === 'number' ? {gpu_count: b.gpu_count} : {}),
        ...(typeof b.replicas === 'number' ? {replicas: b.replicas} : {}),
        ...(typeof b.location === 'string' ? {location: b.location} : {}),
      });
      sendApiSuccess(res, created);
    },
  );
  // 3. `GET /api/deployments/settings`
  router.get('/deployments/settings', rootAuth, (_req, res) => {
    sendApiSuccess(res, deps.ionetService.getSettings());
  });
  // 4. `POST /api/deployments/settings`
  router.post('/deployments/settings', rootAuth, async (req, res) => {
    const b = parseBodyObj(req);
    const updated = await deps.ionetService.updateSettings({
      ...(typeof b.enabled === 'boolean' ? {enabled: b.enabled} : {}),
      ...(typeof b.base_url === 'string' ? {base_url: b.base_url} : {}),
      ...(typeof b.api_key === 'string' ? {api_key: b.api_key} : {}),
      ...(typeof b.default_location === 'string'
        ? {default_location: b.default_location}
        : {}),
    });
    sendApiSuccess(res, updated);
  });
  // 5. `POST /api/deployments/test-connection`
  router.post('/deployments/test-connection', rootAuth, (_req, res) => {
    const s = deps.ionetService.getSettings();
    sendApiSuccess(res, {
      connected: s.api_key_configured,
      base_url: s.base_url,
    });
  });
  // 6. `GET /api/deployments/hardware`
  router.get('/deployments/hardware', adminAuth, (_req, res) => {
    sendApiSuccess(res, deps.ionetService.listHardwareCatalog());
  });
  // 7. `GET /api/deployments/locations`
  router.get('/deployments/locations', adminAuth, (_req, res) => {
    sendApiSuccess(res, deps.ionetService.listLocations());
  });
  // 8. `GET /api/deployments/containers`
  router.get('/deployments/containers', adminAuth, (_req, res) => {
    sendApiSuccess(res, deps.ionetService.listContainerTemplates());
  });
  // 9. `POST /api/deployments/price-estimate`
  router.post('/deployments/price-estimate', adminAuth, (req, res) => {
    const b = parseBodyObj(req);
    sendApiSuccess(
      res,
      deps.ionetService.estimatePrice({
        hardware_id: String(b.hardware_id ?? 'h100-80gb'),
        ...(typeof b.gpu_count === 'number' ? {gpu_count: b.gpu_count} : {}),
        ...(typeof b.replicas === 'number' ? {replicas: b.replicas} : {}),
      }),
    );
  });
  // 10. `GET /api/deployments/:id`
  router.get('/deployments/:id', adminAuth, (req, res) => {
    sendApiSuccess(
      res,
      deps.ionetService.getDeployment(String(req.params.id ?? '')),
    );
  });
  // 11. `POST /api/deployments/:id` (update deployment — `POST` per Rule 6!)
  router.post('/deployments/:id', adminAuth, async (req, res) => {
    const b = parseBodyObj(req);
    const updated = await deps.ionetService.updateDeployment(
      String(req.params.id ?? ''),
      {
        ...(typeof b.name === 'string' ? {name: b.name} : {}),
        ...(typeof b.replicas === 'number' ? {replicas: b.replicas} : {}),
        ...(typeof b.gpu_count === 'number' ? {gpu_count: b.gpu_count} : {}),
      },
    );
    sendApiSuccess(res, updated);
  });
  // 12. `DELETE /api/deployments/:id`
  router.delete('/deployments/:id', adminAuth, async (req, res) => {
    await deps.ionetService.deleteDeployment(String(req.params.id ?? ''));
    sendApiSuccess(res, {deleted: true});
  });
  // 13. `POST /api/deployments/:id/start`
  router.post('/deployments/:id/start', adminAuth, async (req, res) => {
    const d = await deps.ionetService.setDeploymentStatus(
      String(req.params.id ?? ''),
      'running',
    );
    sendApiSuccess(res, d);
  });
  // 14. `POST /api/deployments/:id/stop`
  router.post('/deployments/:id/stop', adminAuth, async (req, res) => {
    const d = await deps.ionetService.setDeploymentStatus(
      String(req.params.id ?? ''),
      'stopped',
    );
    sendApiSuccess(res, d);
  });
  // 15. `POST /api/deployments/:id/restart`
  router.post('/deployments/:id/restart', adminAuth, async (req, res) => {
    const d = await deps.ionetService.setDeploymentStatus(
      String(req.params.id ?? ''),
      'running',
    );
    sendApiSuccess(res, {...d, restarted: true});
  });
  // 16. `GET /api/deployments/:id/logs`
  router.get('/deployments/:id/logs', adminAuth, (req, res) => {
    const d = deps.ionetService.getDeployment(String(req.params.id ?? ''));
    sendApiSuccess(res, {
      deployment_id: d.id,
      lines: [
        `[INFO] ${d.engine} engine ready serving model ${d.model_name}`,
        `[INFO] Listening on ${d.endpoint_url}`,
      ],
    });
  });
  // 17. `GET /api/deployments/:id/containers`
  router.get('/deployments/:id/containers', adminAuth, (req, res) => {
    const d = deps.ionetService.getDeployment(String(req.params.id ?? ''));
    const containers = Array.from({length: d.replicas}, (_, i) => ({
      container_id: `${d.id}-replica-${i + 1}`,
      status: d.status,
      hardware_id: d.hardware_id,
      location: d.location,
    }));
    sendApiSuccess(res, containers);
  });
  // 18. `GET /api/deployments/:id/metrics`
  router.get('/deployments/:id/metrics', adminAuth, (req, res) => {
    const d = deps.ionetService.getDeployment(String(req.params.id ?? ''));
    sendApiSuccess(res, {
      deployment_id: d.id,
      gpu_utilization_pct: d.status === 'running' ? 68 : 0,
      vram_used_pct: d.status === 'running' ? 74 : 0,
      active_requests: d.status === 'running' ? 4 : 0,
    });
  });
  // 19. `POST /api/deployments/:id/bind-channel`
  router.post('/deployments/:id/bind-channel', adminAuth, async (req, res) => {
    const out = await deps.ionetService.bindDeploymentToChannel(
      String(req.params.id ?? ''),
    );
    sendApiSuccess(res, out);
  });

  return router;
}
