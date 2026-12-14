import {
  Router,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  sendOpenAiError,
  type RelayAuthState,
} from '../../../../framework/security/token_auth_middleware.js';
import {sendApiSuccess} from '../../../../framework/web/envelopes.js';
import {ResponseError} from '../../../../framework/web/error_handler.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import {options} from '../../../system_service/domain/option.js';
import type {OptionCenter} from '../../../system_service/service/option_service.js';
import type {AuthzAndPatService} from '../../../user_service/service/authz_pat_service.js';
import {PluginValidationError} from '../../service/aho_corasick_and_utils.js';
import type {AsyncTaskAndPluginService} from '../../service/async_task_and_plugin_service.js';
import {
  PluginSandboxError,
  type JsPluginSandboxPool,
  type PluginHookKind,
  type PluginSurfaceCategory,
} from '../../service/js_plugin_sandbox.js';
import type {MidjourneyService} from '../../service/midjourney_service.js';
import {
  BUILTIN_REQUEST_PLUGINS,
  type RequestPluginInstanceConfig,
  type RequestPluginPipelineService,
} from '../../service/request_plugin_pipeline.js';

function extractFlatHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') {
      out[k.toLowerCase()] = v;
    } else if (Array.isArray(v) && v.length > 0) {
      out[k.toLowerCase()] = v.join(', ');
    }
  }
  return out;
}

function parseJsonBodyRecord(req: Request): Record<string, unknown> {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  const carrier = req as Request & {rawBodyBuffer?: Buffer};
  if (carrier.rawBodyBuffer && carrier.rawBodyBuffer.byteLength > 0) {
    try {
      const parsed = JSON.parse(
        carrier.rawBodyBuffer.toString('utf8'),
      ) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Return empty
    }
  }
  return {};
}

function formatPublicTaskResponse(row: {
  taskId: string;
  platform: string;
  action: string;
  model: string;
  status: string;
  failReason: string;
  submitTime: number;
  startTime: number;
  finishTime: number;
  progress: string;
  quota: number;
  data: string;
}): Record<string, unknown> {
  let parsedData: unknown;
  try {
    parsedData = JSON.parse(row.data || '{}');
  } catch {
    parsedData = {};
  }
  return {
    task_id: row.taskId,
    id: row.taskId,
    platform: row.platform,
    action: row.action,
    model: row.model,
    status: row.status,
    fail_reason: row.failReason,
    submit_time: row.submitTime,
    start_time: row.startTime,
    finish_time: row.finishTime,
    progress: row.progress,
    quota: row.quota,
    data: parsedData,
  };
}

// ============================================================================
// 1. Console `/api/*` Router (`GET`, `POST`, `DELETE` only — Rule 6!)
// ============================================================================

export function createPluginAndTaskConsoleRouter(deps: {
  taskPluginService: AsyncTaskAndPluginService;
  requestPipeline: RequestPluginPipelineService;
  midjourneyService: MidjourneyService;
  sandboxPool: JsPluginSandboxPool;
  optionCenter: OptionCenter;
  db: Parameters<OptionCenter['updateSingleOption']>[0];
  authzPatService: AuthzAndPatService;
  resolveActor: RequestActorResolver;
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

  // --- Task & Relay JS Plugin Management (`/api/plugin/task/*`) ---
  router.get('/plugin/task', rootAuth, async (_req, res) => {
    const list = await deps.taskPluginService.listInstalledPlugins();
    sendApiSuccess(res, list);
  });

  router.post('/plugin/task', rootAuth, async (req, res) => {
    try {
      const body = parseJsonBodyRecord(req);
      const installed = await deps.taskPluginService.uploadOrInstallPlugin({
        source: String(body.source ?? ''),
        ...(typeof body.icon === 'string' ? {icon: body.icon} : {}),
        origin:
          body.origin === 'official' ||
          body.origin === 'github' ||
          body.origin === 'community' ||
          body.origin === 'third_party'
            ? body.origin
            : 'manual',
        ...(typeof body.expected_sha256 === 'string'
          ? {expectedSha256: body.expected_sha256}
          : {}),
        ...(typeof body.readme === 'string' ? {readme: body.readme} : {}),
        ...(typeof body.changelog === 'string'
          ? {changelog: body.changelog}
          : {}),
        ...(typeof body.remark === 'string' ? {remark: body.remark} : {}),
        enabled: body.enabled !== false,
      });
      sendApiSuccess(res, installed);
    } catch (err) {
      if (err instanceof PluginValidationError) {
        throw new ResponseError({
          statusCode: 400,
          code: err.code,
          message: err.message,
        });
      }
      if (err instanceof PluginSandboxError) {
        throw new ResponseError({
          statusCode: 400,
          code: `PLUGIN_SANDBOX_${err.kind.toUpperCase()}`,
          message: err.message,
        });
      }
      throw err;
    }
  });

  router.get('/plugin/task/marketplace', rootAuth, async (_req, res) => {
    const catalog = await deps.taskPluginService.fetchMarketplaceCatalog();
    sendApiSuccess(res, catalog);
  });

  router.post(
    '/plugin/task/marketplace/install',
    rootAuth,
    async (req, res) => {
      try {
        const body = parseJsonBodyRecord(req);
        const installed = await deps.taskPluginService.uploadOrInstallPlugin({
          source: String(body.source ?? ''),
          ...(typeof body.icon === 'string' ? {icon: body.icon} : {}),
          origin:
            body.origin === 'official' ||
            body.origin === 'github' ||
            body.origin === 'community' ||
            body.origin === 'third_party'
              ? body.origin
              : 'community',
          ...(typeof body.sha256 === 'string'
            ? {expectedSha256: body.sha256}
            : {}),
          ...(typeof body.readme === 'string' ? {readme: body.readme} : {}),
          ...(typeof body.changelog === 'string'
            ? {changelog: body.changelog}
            : {}),
        });
        sendApiSuccess(res, installed);
      } catch (err) {
        if (err instanceof PluginValidationError) {
          throw new ResponseError({
            statusCode: 400,
            code: err.code,
            message: err.message,
          });
        }
        throw err;
      }
    },
  );

  router.post('/plugin/task/sandbox', rootAuth, async (req, res) => {
    try {
      const body = parseJsonBodyRecord(req);
      const source = String(body.source ?? '');
      const hook = String(body.hook ?? 'submit') as PluginHookKind;
      const category = (
        body.category === 'provider_relay' ||
        body.category === 'request_processing'
          ? body.category
          : 'task_driver'
      ) as PluginSurfaceCategory;
      const inspected = await deps.sandboxPool.inspectAndValidatePlugin({
        source,
      });
      const out = await deps.sandboxPool.executeHook({
        pluginKey: inspected.meta.key,
        source,
        hook,
        category,
        input: body.input ?? {},
        context:
          body.context && typeof body.context === 'object'
            ? (body.context as Record<string, unknown>)
            : {},
        ...(typeof body.channel_base_url === 'string'
          ? {channelBaseUrl: body.channel_base_url}
          : {}),
        ...(inspected.meta.allowedHosts
          ? {declaredAllowedHosts: inspected.meta.allowedHosts}
          : {}),
        ...(inspected.meta.requiredCapabilities
          ? {capabilities: inspected.meta.requiredCapabilities}
          : {}),
      });
      sendApiSuccess(res, {
        meta: inspected.meta,
        hooks: inspected.hooks,
        output: out.result,
        logs: out.logs,
        fetch_calls: out.fetchCallCount,
      });
    } catch (err) {
      if (err instanceof PluginValidationError) {
        throw new ResponseError({
          statusCode: 400,
          code: err.code,
          message: err.message,
        });
      }
      if (err instanceof PluginSandboxError) {
        throw new ResponseError({
          statusCode: 400,
          code: `PLUGIN_SANDBOX_${err.kind.toUpperCase()}`,
          message: err.message,
        });
      }
      throw err;
    }
  });

  router.get('/plugin/task/:key/icon', userAuth, async (req, res) => {
    const key = String(req.params.key ?? '');
    if (deps.taskPluginService.currentRoutingGeneration.generation === 0) {
      await deps.taskPluginService.reloadRoutingGeneration();
    }
    const plugin =
      deps.taskPluginService.currentRoutingGeneration.pluginsByKey.get(key);
    if (!plugin || !plugin.icon) {
      res.status(404).end();
      return;
    }
    sendApiSuccess(res, {key: plugin.key, icon: plugin.icon});
  });

  router.post('/plugin/task/:key/enable', rootAuth, async (req, res) => {
    await deps.taskPluginService.setPluginEnabled({
      key: String(req.params.key ?? ''),
      enabled: true,
    });
    sendApiSuccess(res, {enabled: true});
  });

  router.post('/plugin/task/:key/disable', rootAuth, async (req, res) => {
    const body = parseJsonBodyRecord(req);
    await deps.taskPluginService.setPluginEnabled({
      key: String(req.params.key ?? ''),
      enabled: false,
      force: Boolean(body.force),
    });
    sendApiSuccess(res, {enabled: false});
  });

  router.delete('/plugin/task/:key', rootAuth, async (req, res) => {
    const force = req.query.force === 'true';
    await deps.taskPluginService.deletePlugin(
      String(req.params.key ?? ''),
      force,
    );
    sendApiSuccess(res, null);
  });

  // Channel binding options (`GET /api/task_plugin_options`, `ROADMAP.md:385`)
  router.get('/task_plugin_options', adminAuth, async (_req, res) => {
    const list = await deps.taskPluginService.listInstalledPlugins();
    sendApiSuccess(
      res,
      list
        .filter((p) => p.enabled && p.active)
        .map((p) => ({
          key: p.key,
          name: p.name,
          version: p.version,
          models: p.meta.models ?? [],
          upstreams: p.meta.upstreams ?? [],
          has_relay: Boolean(p.meta.relay),
        })),
    );
  });

  // --- 6-Stage Request-Processing Plugins (`/api/request_plugin/*`, `ROADMAP.md:385, 395`) ---
  router.get('/request_plugin', rootAuth, async (_req, res) => {
    const instances = deps.requestPipeline.getConfiguredInstances();
    sendApiSuccess(res, {
      catalog: BUILTIN_REQUEST_PLUGINS,
      instances,
      report_pool: deps.requestPipeline.reportPool.stats,
    });
  });

  router.post('/request_plugin', rootAuth, async (req, res) => {
    const body = parseJsonBodyRecord(req);
    const instances = Array.isArray(body.instances) ? body.instances : [];
    const serialized = JSON.stringify(instances);
    await deps.db
      .insert(options)
      .values({key: 'request_plugin_setting.instances', value: serialized})
      .onConflictDoUpdate({
        target: options.key,
        set: {value: serialized},
      });
    deps.optionCenter.applyCommittedOptionMapEntries({
      'request_plugin_setting.instances': serialized,
    });
    sendApiSuccess(res, {
      instances: deps.requestPipeline.getConfiguredInstances(),
    });
  });

  router.post('/request_plugin/dry_run', rootAuth, async (req, res) => {
    const body = parseJsonBodyRecord(req);
    const stageRaw = String(body.stage ?? 'ingress');
    const stage =
      stageRaw === 'outbound' ||
      stageRaw === 'egress' ||
      stageRaw === 'late_ingress'
        ? stageRaw
        : 'ingress';
    const sampleBody =
      body.sample_body && typeof body.sample_body === 'object'
        ? body.sample_body
        : {model: 'gpt-4o', messages: [{role: 'user', content: 'test'}]};
    const sampleHeaders =
      body.sample_headers && typeof body.sample_headers === 'object'
        ? (body.sample_headers as Record<string, string>)
        : {};
    const instancesOverride = Array.isArray(body.instances)
      ? (body.instances as RequestPluginInstanceConfig[])
      : undefined;

    try {
      const out = await deps.requestPipeline.runBodyStage({
        stage,
        stageGuard:
          stage === 'outbound'
            ? 'outbound'
            : stage === 'egress'
              ? 'unrestricted'
              : 'ingress',
        rawBodyJson: JSON.stringify(sampleBody),
        headers: sampleHeaders,
        ...(typeof body.user_group === 'string'
          ? {userGroup: body.user_group}
          : {}),
        ...(typeof body.channel_id === 'number'
          ? {channelId: body.channel_id}
          : {}),
        ...(instancesOverride ? {instancesOverride} : {}),
      });
      sendApiSuccess(res, {
        accepted: true,
        patched_body: JSON.parse(out.rawBodyJson) as unknown,
        patched_headers: out.headers,
        traces: out.traces,
      });
    } catch (err) {
      sendApiSuccess(res, {
        accepted: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // --- Console Task Logs (`GET /api/task`, `GET /api/task/self`, `GET /api/task/:key/artifacts`) ---
  router.get('/task/self', userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const page = Number(req.query.p ?? 1);
    const pageSize = Number(req.query.page_size ?? 20);
    const status =
      typeof req.query.status === 'string' ? req.query.status : undefined;
    const platform =
      typeof req.query.platform === 'string' ? req.query.platform : undefined;
    const taskId =
      typeof req.query.task_id === 'string' ? req.query.task_id : undefined;

    const data = await deps.taskPluginService.listTasks({
      userId: actor.userId,
      ...(platform ? {platform} : {}),
      ...(status ? {status} : {}),
      ...(taskId ? {taskId} : {}),
      page,
      pageSize,
    });
    sendApiSuccess(res, {
      ...data,
      items: data.items.map((r) => formatPublicTaskResponse(r)),
    });
  });

  router.get('/task', adminAuth, async (req, res) => {
    const page = Number(req.query.p ?? 1);
    const pageSize = Number(req.query.page_size ?? 20);
    const status =
      typeof req.query.status === 'string' ? req.query.status : undefined;
    const platform =
      typeof req.query.platform === 'string' ? req.query.platform : undefined;
    const taskId =
      typeof req.query.task_id === 'string' ? req.query.task_id : undefined;

    const data = await deps.taskPluginService.listTasks({
      ...(platform ? {platform} : {}),
      ...(status ? {status} : {}),
      ...(taskId ? {taskId} : {}),
      page,
      pageSize,
    });
    sendApiSuccess(res, {
      ...data,
      items: data.items.map((r) => ({
        ...formatPublicTaskResponse(r),
        user_id: r.userId,
        channel_id: r.channelId,
      })),
    });
  });

  router.get('/task/:key/artifacts', userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const taskId = String(req.params.key ?? '');
    const row = await deps.taskPluginService.getTaskByPublicId(
      taskId,
      actor.role >= USER_ROLE.ADMIN ? undefined : actor.userId,
    );
    if (!row) {
      throw new ResponseError({statusCode: 404, message: 'Task not found'});
    }
    sendApiSuccess(res, deps.taskPluginService.extractTaskArtifacts(row));
  });

  // --- Console Midjourney Drawing Logs (`GET /api/mj`, `GET /api/mj/self`) ---
  router.get('/mj/self', userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const data = await deps.midjourneyService.queryConsoleMjLogs({
      userId: actor.userId,
      ...(typeof req.query.mj_id === 'string' ? {mjId: req.query.mj_id} : {}),
      ...(typeof req.query.status === 'string'
        ? {status: req.query.status}
        : {}),
      page: Number(req.query.p ?? 1),
      pageSize: Number(req.query.page_size ?? 20),
    });
    sendApiSuccess(res, {
      ...data,
      items: data.items.map((r) => deps.midjourneyService.formatMjTaskDto(r)),
    });
  });

  router.get('/mj', adminAuth, async (req, res) => {
    const data = await deps.midjourneyService.queryConsoleMjLogs({
      ...(typeof req.query.mj_id === 'string' ? {mjId: req.query.mj_id} : {}),
      ...(typeof req.query.status === 'string'
        ? {status: req.query.status}
        : {}),
      page: Number(req.query.p ?? 1),
      pageSize: Number(req.query.page_size ?? 20),
    });
    sendApiSuccess(res, {
      ...data,
      items: data.items.map((r) => ({
        ...deps.midjourneyService.formatMjTaskDto(r),
        user_id: r.userId,
        channel_id: r.channelId,
      })),
    });
  });

  // --- Provider Plugin Interactive 6-Step Login (`/api/channel/:id/plugin_login*`, `ROADMAP.md:391`) ---
  const requirePluginBindAuth: RequestHandler = async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor;
      if (!actor) {
        res.status(401).json({success: false, message: 'Unauthorized'});
        return;
      }
      const allowed = await deps.authzPatService.actorHasPermission(
        actor,
        'task_plugin',
        'bind',
      );
      if (!allowed) {
        res.status(403).json({
          success: false,
          code: 'INSUFFICIENT_PERMISSIONS',
          message: 'Missing required RBAC permission "task_plugin:bind"',
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  router.post(
    '/channel/plugin_login/callback',
    adminAuth,
    requirePluginBindAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body = parseJsonBodyRecord(req);
      const done = await deps.taskPluginService.completePluginLoginCallback({
        state: String(body.state ?? ''),
        code: String(body.code ?? ''),
        userId: actor.userId,
      });
      sendApiSuccess(res, done);
    },
  );

  router.post(
    '/channel/:id/plugin_login',
    adminAuth,
    requirePluginBindAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body = parseJsonBodyRecord(req);
      const started = await deps.taskPluginService.startChannelPluginLogin({
        channelId: Number(req.params.id),
        userId: actor.userId,
        ...(typeof body.plugin_key === 'string'
          ? {pluginKey: body.plugin_key}
          : {}),
        input: body,
      });
      sendApiSuccess(res, started);
    },
  );

  router.post(
    '/channel/:id/plugin_login/continue',
    adminAuth,
    requirePluginBindAuth,
    async (req, res) => {
      const body = parseJsonBodyRecord(req);
      const nextStep = await deps.taskPluginService.continueChannelPluginLogin({
        channelId: Number(req.params.id),
        input: body,
      });
      sendApiSuccess(res, nextStep);
    },
  );

  router.get(
    '/channel/:id/plugin_credentials',
    adminAuth,
    requirePluginBindAuth,
    async (req, res) => {
      const status =
        await deps.taskPluginService.getChannelPluginCredentialsStatus(
          Number(req.params.id),
        );
      sendApiSuccess(res, status);
    },
  );

  return router;
}

// ============================================================================
// 2. Relay `/v1/*` Async Task, Artifact Proxy, Video/Responses Bridges, & Dynamic Routes
// ============================================================================

export function createRelayTaskRouter(deps: {
  taskPluginService: AsyncTaskAndPluginService;
  tokenAuthMiddleware: RequestHandler;
}): Router {
  const router = Router();

  const requireRelayAuth = (
    req: Request,
    res: Response,
  ): RelayAuthState | null => {
    const ra = getRequestContext(req).relayAuth;
    if (!ra) {
      sendOpenAiError(res, 401, 'Invalid or missing API token');
      return null;
    }
    return ra;
  };

  /**
   * `TokenOrTaskArtifactAccessAuth` (`ROADMAP.md:387, 399`):
   * Accepts a valid time-limited HMAC-SHA256 `?access=...` query signature OR falls back to `TokenAuth` owning the task!
   */
  const serveArtifactContent = async (
    req: Request,
    res: Response,
    taskId: string,
    artifactKey: string,
  ) => {
    const poppedAccess = getRequestContext(req).taskArtifactAccessToken;
    const rawAccess =
      typeof poppedAccess === 'string' && poppedAccess.trim() !== ''
        ? poppedAccess.trim()
        : typeof req.query.access === 'string'
          ? req.query.access.trim()
          : '';

    if (rawAccess) {
      const validHmac = deps.taskPluginService.verifyArtifactAccessToken({
        taskId,
        artifactKey,
        accessToken: rawAccess,
      });
      if (!validHmac) {
        sendOpenAiError(
          res,
          403,
          'Invalid or expired artifact access signature',
          'invalid_artifact_access',
        );
        return;
      }
    } else {
      // Fall back to `TokenAuth` and verify task ownership!
      await new Promise<void>((resolve, reject) => {
        deps.tokenAuthMiddleware(req, res, (err?: unknown) => {
          if (err) reject(err);
          else resolve();
        });
      });
      if (res.headersSent) return;
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const owned = await deps.taskPluginService.getTaskByPublicId(
        taskId,
        ra.user.id,
      );
      if (!owned) {
        sendOpenAiError(res, 404, 'Task not found');
        return;
      }
    }

    const content = await deps.taskPluginService.resolveArtifactContentStream({
      taskId,
      artifactKey,
    });
    res.setHeader('Content-Type', content.contentType);
    res.setHeader('Content-Length', String(content.contentLength));
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (content.filename) {
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${content.filename.replace(/["\r\n]/g, '_')}"`,
      );
    }
    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }
    res.status(200).send(content.body);
  };

  // --- Generic `/v1/tasks/*` (`ROADMAP.md:387`) ---
  router.post('/v1/tasks/:key', deps.tokenAuthMiddleware, async (req, res) => {
    const ra = requireRelayAuth(req, res);
    if (!ra) return;
    const out = await deps.taskPluginService.submitAsyncTask({
      pluginKey: String(req.params.key ?? ''),
      relayAuth: ra,
      body: parseJsonBodyRecord(req),
      headers: extractFlatHeaders(req),
    });
    if (out.sseEvents) {
      res.setHeader('Content-Type', 'text/event-stream');
      for (const ev of out.sseEvents) {
        if (ev.event) res.write(`event: ${ev.event}\n`);
        res.write(`data: ${JSON.stringify(ev.data)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (out.directResult !== undefined) {
      res.status(200).json(out.directResult);
      return;
    }
    res.status(200).json(formatPublicTaskResponse(out.task!));
  });

  router.get('/v1/tasks/:key', deps.tokenAuthMiddleware, async (req, res) => {
    const ra = requireRelayAuth(req, res);
    if (!ra) return;
    const row = await deps.taskPluginService.getTaskByPublicId(
      String(req.params.key ?? ''),
      ra.user.id,
    );
    if (!row) {
      sendOpenAiError(res, 404, 'Task not found');
      return;
    }
    res.status(200).json({
      ...formatPublicTaskResponse(row),
      artifacts: deps.taskPluginService.extractTaskArtifacts(row),
    });
  });

  router.get(
    '/v1/tasks/:key/artifacts',
    deps.tokenAuthMiddleware,
    async (req, res) => {
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const row = await deps.taskPluginService.getTaskByPublicId(
        String(req.params.key ?? ''),
        ra.user.id,
      );
      if (!row) {
        sendOpenAiError(res, 404, 'Task not found');
        return;
      }
      res.status(200).json({
        object: 'list',
        data: deps.taskPluginService.extractTaskArtifacts(row),
      });
    },
  );

  router.get(
    '/v1/tasks/:key/artifacts/:artifact_key/content',
    async (req, res) => {
      await serveArtifactContent(
        req,
        res,
        String(req.params.key ?? ''),
        String(req.params.artifact_key ?? ''),
      );
    },
  );
  router.head(
    '/v1/tasks/:key/artifacts/:artifact_key/content',
    async (req, res) => {
      await serveArtifactContent(
        req,
        res,
        String(req.params.key ?? ''),
        String(req.params.artifact_key ?? ''),
      );
    },
  );

  // --- Host Protocol Bridge: `openai_responses` (`GET /v1/responses/:response_id`, `ROADMAP.md:388`) ---
  router.get(
    '/v1/responses/:response_id',
    deps.tokenAuthMiddleware,
    async (req, res) => {
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const row = await deps.taskPluginService.getTaskByPublicId(
        String(req.params.response_id ?? ''),
        ra.user.id,
      );
      if (!row) {
        sendOpenAiError(res, 404, 'Response task not found');
        return;
      }
      res.status(200).json({
        id: row.taskId,
        object: 'response',
        model: row.model,
        status:
          row.status === 'SUCCESS'
            ? 'completed'
            : row.status === 'FAILURE'
              ? 'failed'
              : 'in_progress',
        output: formatPublicTaskResponse(row).data,
      });
    },
  );

  // --- Video Compatibility Surface (`/v1/videos*` & `/v1/video/generations*`, `ROADMAP.md:388`) ---
  const resolveVideoDriverKey = async (model: string): Promise<string> => {
    if (deps.taskPluginService.currentRoutingGeneration.generation === 0) {
      await deps.taskPluginService.reloadRoutingGeneration();
    }
    const matched =
      deps.taskPluginService.currentRoutingGeneration.pluginsByModel.get(model);
    return matched?.key ?? 'sora';
  };

  router.post('/v1/videos', deps.tokenAuthMiddleware, async (req, res) => {
    const ra = requireRelayAuth(req, res);
    if (!ra) return;
    const body = parseJsonBodyRecord(req);
    const pluginKey = await resolveVideoDriverKey(
      String(body.model ?? 'sora-2'),
    );
    const out = await deps.taskPluginService.submitAsyncTask({
      pluginKey,
      relayAuth: ra,
      body,
      headers: extractFlatHeaders(req),
      taskIdPrefix: 'video',
    });
    res.status(200).json(formatPublicTaskResponse(out.task!));
  });

  // `GET /v1/videos/:task_id`: `handOffNativeTaskQuery` first (`ROADMAP.md:388`)!
  router.get(
    '/v1/videos/:task_id',
    deps.tokenAuthMiddleware,
    async (req, res) => {
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const taskId = String(req.params.task_id ?? '');
      const nativeRow = await deps.taskPluginService.getTaskByPublicId(
        taskId,
        ra.user.id,
      );
      if (!nativeRow) {
        sendOpenAiError(res, 404, 'Video task not found');
        return;
      }
      res.status(200).json({
        ...formatPublicTaskResponse(nativeRow),
        object: 'video',
      });
    },
  );

  router.get('/v1/videos/:task_id/content', async (req, res) => {
    const taskId = String(req.params.task_id ?? '');
    await serveArtifactContent(req, res, taskId, 'default');
  });
  router.head('/v1/videos/:task_id/content', async (req, res) => {
    const taskId = String(req.params.task_id ?? '');
    await serveArtifactContent(req, res, taskId, 'default');
  });

  // `POST /v1/videos/:video_id/remix`: `ResolveOriginTask` locks channel & copies `OtherRatios` (`ROADMAP.md:388`)!
  router.post(
    '/v1/videos/:video_id/remix',
    deps.tokenAuthMiddleware,
    async (req, res) => {
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const originInfo = await deps.taskPluginService.resolveOriginTaskForRemix(
        {
          originTaskId: String(req.params.video_id ?? ''),
          userId: ra.user.id,
        },
      );
      const body = parseJsonBodyRecord(req);
      if (!body.model) {
        body.model = originInfo.originTask.model;
      }
      const out = await deps.taskPluginService.submitAsyncTask({
        pluginKey: originInfo.originTask.platform,
        relayAuth: ra,
        body,
        headers: extractFlatHeaders(req),
        action: 'remix',
        taskIdPrefix: 'video',
        lockedChannelId: originInfo.lockedChannelId,
        inheritedOtherRatios: originInfo.inheritedOtherRatios,
      });
      res.status(200).json({
        ...formatPublicTaskResponse(out.task!),
        remixed_from_video_id: originInfo.originTask.taskId,
        locked_channel_id: originInfo.lockedChannelId,
      });
    },
  );

  router.post(
    '/v1/video/generations',
    deps.tokenAuthMiddleware,
    async (req, res) => {
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const body = parseJsonBodyRecord(req);
      const pluginKey = await resolveVideoDriverKey(
        String(body.model ?? 'sora-2'),
      );
      const out = await deps.taskPluginService.submitAsyncTask({
        pluginKey,
        relayAuth: ra,
        body,
        headers: extractFlatHeaders(req),
        taskIdPrefix: 'video',
      });
      res.status(200).json(formatPublicTaskResponse(out.task!));
    },
  );

  router.get(
    '/v1/video/generations/:task_id',
    deps.tokenAuthMiddleware,
    async (req, res) => {
      const ra = requireRelayAuth(req, res);
      if (!ra) return;
      const row = await deps.taskPluginService.getTaskByPublicId(
        String(req.params.task_id ?? ''),
        ra.user.id,
      );
      if (!row) {
        sendOpenAiError(res, 404, 'Video generation task not found');
        return;
      }
      res.status(200).json(formatPublicTaskResponse(row));
    },
  );

  // --- Dynamic Native Plugin Routes (`RoutingGeneration.dynamicRoutes`, `ROADMAP.md:389`) ---
  router.use(async (req, res, next) => {
    try {
      if (deps.taskPluginService.currentRoutingGeneration.generation === 0) {
        await deps.taskPluginService.reloadRoutingGeneration();
      }
      const snap = deps.taskPluginService.currentRoutingGeneration;
      const upperMethod = req.method.toUpperCase();
      const pathname = (req.originalUrl || req.url).split('?')[0] || req.path;

      const matched = snap.dynamicRoutes.find(
        (rt) => rt.method === upperMethod && rt.regex.test(pathname),
      );
      if (!matched) {
        next();
        return;
      }

      await new Promise<void>((resolve, reject) => {
        deps.tokenAuthMiddleware(req, res, (err?: unknown) => {
          if (err) reject(err);
          else resolve();
        });
      });
      if (res.headersSent) return;
      const ra = requireRelayAuth(req, res);
      if (!ra) return;

      const execMatch = matched.regex.exec(pathname);
      const extractedParams: Record<string, string> = {};
      if (execMatch) {
        matched.paramNames.forEach((name, idx) => {
          extractedParams[name] = decodeURIComponent(execMatch[idx + 1] ?? '');
        });
      }

      if (matched.action === 'query' || upperMethod === 'GET') {
        const lookupId =
          extractedParams.task_id ??
          extractedParams.id ??
          String(req.query.task_id ?? '');
        const row = await deps.taskPluginService.getTaskByPublicId(
          lookupId,
          ra.user.id,
        );
        if (!row) {
          sendOpenAiError(res, 404, 'Task not found');
          return;
        }
        res.status(200).json(formatPublicTaskResponse(row));
        return;
      }

      const out = await deps.taskPluginService.submitAsyncTask({
        pluginKey: matched.pluginKey,
        relayAuth: ra,
        body: {...parseJsonBodyRecord(req), ...extractedParams},
        headers: extractFlatHeaders(req),
        action: matched.action,
      });

      if (out.sseEvents) {
        res.setHeader('Content-Type', 'text/event-stream');
        for (const ev of out.sseEvents) {
          if (ev.event) res.write(`event: ${ev.event}\n`);
          res.write(`data: ${JSON.stringify(ev.data)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (out.directResult !== undefined) {
        res.status(200).json(out.directResult);
        return;
      }
      res.status(200).json(formatPublicTaskResponse(out.task!));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

// ============================================================================
// 3. Midjourney `/mj/*` & `/:mode/mj/*` Router (All 16 Endpoints, `ROADMAP.md:392`)
// ============================================================================

export function createMidjourneyRouter(deps: {
  midjourneyService: MidjourneyService;
  optionCenter: OptionCenter;
  tokenAuthMiddleware: RequestHandler;
  fetchFn?: typeof fetch;
}): Router {
  const router = Router();
  const fetchImpl = deps.fetchFn ?? globalThis.fetch;

  /**
   * `TokenAuth` with fallback to `mj-api-secret` header (`ROADMAP.md:392`)!
   */
  const mjTokenAuth: RequestHandler = (req, res, next) => {
    const mjSecret = req.header('mj-api-secret')?.trim();
    if (!req.header('Authorization') && mjSecret) {
      req.headers.authorization = mjSecret.toLowerCase().startsWith('bearer ')
        ? mjSecret
        : `Bearer ${mjSecret}`;
    }
    deps.tokenAuthMiddleware(req, res, next);
  };

  const registerMjSuite = (prefix: string, fixedMode?: string) => {
    // 1. Public `GET /mj/image/:id` (NO key required, `ROADMAP.md:392`!)
    router.get(`${prefix}/image/:id`, async (req, res) => {
      const row = await deps.midjourneyService.getMjTaskById(
        String(req.params.id ?? ''),
      );
      if (!row || !row.imageUrl) {
        res.status(404).json({code: 404, description: 'Image not found'});
        return;
      }
      if (deps.optionCenter.getBool('MjForwardUrlEnabled', true)) {
        res.redirect(302, row.imageUrl);
        return;
      }
      const upstreamResp = await fetchImpl(row.imageUrl, {redirect: 'manual'});
      if (!upstreamResp.ok) {
        res
          .status(502)
          .json({code: 502, description: 'Upstream image unavailable'});
        return;
      }
      res.setHeader(
        'Content-Type',
        upstreamResp.headers.get('content-type') || 'image/png',
      );
      res.status(200).send(Buffer.from(await upstreamResp.arrayBuffer()));
    });

    // Optional notify webhook (`POST /mj/notify`)
    router.post(`${prefix}/notify`, async (req, res) => {
      const body = parseJsonBodyRecord(req);
      const updated = await deps.midjourneyService.handleNotifyWebhook({
        id: String(body.id ?? ''),
        ...(typeof body.status === 'string' ? {status: body.status} : {}),
        ...(typeof body.progress === 'string' ? {progress: body.progress} : {}),
        ...(typeof body.imageUrl === 'string' ? {imageUrl: body.imageUrl} : {}),
        ...(typeof body.videoUrl === 'string' ? {videoUrl: body.videoUrl} : {}),
        ...(typeof body.failReason === 'string'
          ? {failReason: body.failReason}
          : {}),
        ...(Array.isArray(body.buttons) ? {buttons: body.buttons} : {}),
      });
      res.status(200).json({code: 1, updated});
    });

    const submitRoutes: Array<{
      subPath: string;
      action: string;
      upstream: string;
    }> = [
      {
        subPath: '/submit/imagine',
        action: 'IMAGINE',
        upstream: '/mj/submit/imagine',
      },
      {
        subPath: '/submit/change',
        action: 'VARIATION',
        upstream: '/mj/submit/change',
      },
      {
        subPath: '/submit/simple-change',
        action: 'VARIATION',
        upstream: '/mj/submit/simple-change',
      },
      {
        subPath: '/submit/action',
        action: 'UPSCALE',
        upstream: '/mj/submit/action',
      },
      {subPath: '/submit/modal', action: 'MODAL', upstream: '/mj/submit/modal'},
      {
        subPath: '/submit/shorten',
        action: 'SHORTEN',
        upstream: '/mj/submit/shorten',
      },
      {
        subPath: '/submit/describe',
        action: 'DESCRIBE',
        upstream: '/mj/submit/describe',
      },
      {subPath: '/submit/blend', action: 'BLEND', upstream: '/mj/submit/blend'},
      {subPath: '/submit/edits', action: 'EDITS', upstream: '/mj/submit/edits'},
      {subPath: '/submit/video', action: 'VIDEO', upstream: '/mj/submit/video'},
      {
        subPath: '/submit/upload-discord-images',
        action: 'UPLOAD',
        upstream: '/mj/submit/upload-discord-images',
      },
      {
        subPath: '/insight-face/swap',
        action: 'SWAP_FACE',
        upstream: '/mj/insight-face/swap',
      },
    ];

    for (const sr of submitRoutes) {
      router.post(`${prefix}${sr.subPath}`, mjTokenAuth, async (req, res) => {
        const ra = getRequestContext(req).relayAuth;
        if (!ra) {
          res.status(401).json({code: 401, description: 'Unauthorized'});
          return;
        }
        const mode =
          fixedMode ??
          (typeof req.params.mode === 'string' ? req.params.mode : 'fast');
        const out = await deps.midjourneyService.submitMjAction({
          relayAuth: ra,
          action: sr.action,
          upstreamSubPath: sr.upstream,
          mode,
          body: parseJsonBodyRecord(req),
          headers: extractFlatHeaders(req),
        });
        res.status(200).json(out);
      });
    }

    router.get(`${prefix}/task/:id/fetch`, mjTokenAuth, async (req, res) => {
      const ra = getRequestContext(req).relayAuth!;
      const row = await deps.midjourneyService.getMjTaskById(
        String(req.params.id ?? ''),
        ra.user.id,
      );
      if (!row) {
        res.status(404).json({code: 404, description: 'Task not found'});
        return;
      }
      res.status(200).json(deps.midjourneyService.formatMjTaskDto(row));
    });

    router.get(
      `${prefix}/task/:id/image-seed`,
      mjTokenAuth,
      async (req, res) => {
        const ra = getRequestContext(req).relayAuth!;
        const row = await deps.midjourneyService.getMjTaskById(
          String(req.params.id ?? ''),
          ra.user.id,
        );
        if (!row) {
          res.status(404).json({code: 404, description: 'Task not found'});
          return;
        }
        res.status(200).json({
          code: 1,
          description: 'Success',
          result: `seed_${row.mjId}`,
        });
      },
    );

    router.post(
      `${prefix}/task/list-by-condition`,
      mjTokenAuth,
      async (req, res) => {
        const ra = getRequestContext(req).relayAuth!;
        const body = parseJsonBodyRecord(req);
        const ids = Array.isArray(body.ids)
          ? body.ids.map((x) => String(x))
          : [];
        const items = await deps.midjourneyService.listMjTasksByIds({
          ids,
          userId: ra.user.id,
        });
        res.status(200).json(items);
      },
    );
  };

  registerMjSuite('/mj');
  registerMjSuite('/fast/mj', 'fast');
  registerMjSuite('/relax/mj', 'relax');
  registerMjSuite('/turbo/mj', 'turbo');

  return router;
}
