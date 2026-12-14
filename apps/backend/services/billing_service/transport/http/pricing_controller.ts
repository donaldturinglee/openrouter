import {Router, type Request, type Response} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type AuthenticatedActor,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import type {AuthCacheManager} from '../../../user_service/service/auth_cache_service.js';
import {
  ModelPricingConflictError,
  type ModelPricingChange,
  type PricingCatalogService,
  type PricingValues,
} from '../../service/pricing_catalog_service.js';
import type {
  RatioSyncService,
  RatioSyncUpstreamInput,
} from '../../service/ratio_sync_service.js';
import type {
  RawUsageForAutoExclusion,
  TieredRequestContext,
} from '../../service/tiered_expr_runtime.js';
import type {OptionCenter} from '../../../system_service/service/option_service.js';
import type {PerfMetricsService} from '../../../system_service/service/analytics_and_perf_service.js';
import {createHeaderNavModuleAuthMiddleware} from '../../../system_service/service/ionet_and_peripheral_operations_service.js';

async function resolveOptionalUserGroup(
  req: Request,
  resolveActor: RequestActorResolver,
  authCache: AuthCacheManager,
): Promise<string> {
  try {
    const resolved = await resolveActor(req);
    let actor: AuthenticatedActor | undefined;
    if (resolved && typeof resolved === 'object' && 'kind' in resolved) {
      if (resolved.kind === 'authenticated') {
        actor = resolved.actor;
      }
    } else if (resolved) {
      actor = resolved;
    }
    if (!actor || actor.userId <= 0) {
      return '';
    }
    if (actor.group && actor.group.trim() !== '') {
      return actor.group.trim();
    }
    const cached = await authCache.getUserCache(actor.userId);
    return cached?.group?.trim() ?? '';
  } catch {
    return '';
  }
}

function parseQueryModelArray(req: Request): string[] {
  const raw = req.query.model;
  if (typeof raw === 'string') {
    return raw.trim() !== '' ? [raw.trim()] : [];
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim())
      .filter((s) => s !== '');
  }
  return [];
}

/**
 * Registers Phase 4 pricing & model pricing configuration endpoints:
 * - `GET /api/pricing` (optional auth `TryUserAuth`, 1-minute cache, negative virtual vendor IDs `-1001..-1023`)
 * - `GET /api/ratio_config` (gated by `ExposeRatioEnabled` off by default, 30-second cache)
 * - `GET` & `POST /api/option/model_pricing` (Root-only, SHA-256 `ExpectedVersion` optimistic locking -> `409`)
 * - `GET /api/option/model_pricing/issues`
 * - `POST /api/option/model_pricing/preview`
 * - `POST /api/option/model_pricing/convert`
 * - `POST /api/option/rest_model_ratio`
 */
export function createPricingRouter(deps: {
  pricingService: PricingCatalogService;
  ratioSyncService?: RatioSyncService;
  authCache: AuthCacheManager;
  resolveActor: RequestActorResolver;
  optionCenter?: OptionCenter;
  perfMetricsService?: PerfMetricsService;
}): Router {
  const router = Router();
  const requireRoot = createRoleAuthMiddleware(
    USER_ROLE.ROOT,
    deps.resolveActor,
  );
  const pricingNavGuard = deps.optionCenter
    ? createHeaderNavModuleAuthMiddleware({
        moduleKey: 'pricing',
        optionCenter: deps.optionCenter,
        resolveActor: deps.resolveActor,
      })
    : (_req: Request, _res: Response, next: () => void) => next();

  router.get(
    '/pricing',
    pricingNavGuard,
    async (req: Request, res: Response): Promise<void> => {
      const userGroup = await resolveOptionalUserGroup(
        req,
        deps.resolveActor,
        deps.authCache,
      );
      const payload = await deps.pricingService.getPricingResponse(userGroup);
      if (deps.perfMetricsService) {
        const sparklines =
          await deps.perfMetricsService.queryPricingSparklinesLast7Days();
        res.status(200).json({...payload, sparklines});
        return;
      }
      res.status(200).json(payload);
    },
  );

  router.get('/ratio_config', (_req: Request, res: Response): void => {
    const data = deps.pricingService.getExposedRatioConfig();
    sendApiSuccess(res, data);
  });

  router.get(
    '/option/model_pricing',
    requireRoot,
    async (req: Request, res: Response): Promise<void> => {
      const models = parseQueryModelArray(req);
      const snapshot =
        await deps.pricingService.getModelPricingSnapshot(models);
      sendApiSuccess(res, snapshot);
    },
  );

  router.post(
    '/option/model_pricing',
    requireRoot,
    async (req: Request, res: Response): Promise<void> => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {changes?: unknown})
          : null;
      if (!body || !Array.isArray(body.changes)) {
        res
          .status(400)
          .json({success: false, message: 'changes array is required'});
        return;
      }
      try {
        const updatedModels = await deps.pricingService.updateModelPricing(
          body.changes as ModelPricingChange[],
        );
        sendApiSuccess(res, {updated_models: updatedModels});
      } catch (err) {
        const status = err instanceof ModelPricingConflictError ? 409 : 400;
        res.status(status).json({
          success: false,
          message: err instanceof Error ? err.message : 'Invalid parameters',
        });
      }
    },
  );

  router.get(
    '/option/model_pricing/issues',
    requireRoot,
    async (_req: Request, res: Response): Promise<void> => {
      const issues = await deps.pricingService.getModelPricingIssues();
      sendApiSuccess(res, issues);
    },
  );

  router.post(
    '/option/model_pricing/preview',
    requireRoot,
    async (req: Request, res: Response): Promise<void> => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {model_name?: unknown; pricing?: unknown})
          : null;
      const modelName =
        typeof body?.model_name === 'string' ? body.model_name : '';
      try {
        const preview = await deps.pricingService.previewModelPricing(
          modelName,
          body?.pricing as PricingValues | undefined,
        );
        sendApiSuccess(res, preview);
      } catch (err) {
        res.status(400).json({
          success: false,
          message: err instanceof Error ? err.message : 'Invalid parameters',
        });
      }
    },
  );

  router.post(
    '/option/model_pricing/convert',
    requireRoot,
    async (req: Request, res: Response): Promise<void> => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {model_name?: unknown; pricing?: unknown})
          : null;
      const modelName =
        typeof body?.model_name === 'string' ? body.model_name : '';
      try {
        const conversion =
          await deps.pricingService.previewModelPricingConversion(
            modelName,
            body?.pricing as PricingValues | undefined,
          );
        sendApiSuccess(res, conversion);
      } catch (err) {
        res.status(400).json({
          success: false,
          message: err instanceof Error ? err.message : 'Invalid parameters',
        });
      }
    },
  );

  router.post(
    '/option/rest_model_ratio',
    requireRoot,
    async (_req: Request, res: Response): Promise<void> => {
      await deps.pricingService.resetModelRatio();
      sendApiSuccess(res, null, createMessage('Model ratios reset'));
    },
  );

  router.post(
    '/option/model_pricing/simulate',
    requireRoot,
    (req: Request, res: Response): void => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              expression?: unknown;
              usage?: Partial<RawUsageForAutoExclusion>;
              group_ratio?: unknown;
              now_ms?: unknown;
              request_body?: unknown;
              request_headers?: unknown;
            })
          : null;
      const expression =
        typeof body?.expression === 'string' ? body.expression : '';
      const rawUsage = body?.usage ?? {};
      const usage: RawUsageForAutoExclusion = {
        isClaudeSemantic: Boolean(rawUsage.isClaudeSemantic),
        promptTokens: Number(rawUsage.promptTokens ?? 0),
        completionTokens: Number(rawUsage.completionTokens ?? 0),
        cacheReadTokens: Number(rawUsage.cacheReadTokens ?? 0),
        cacheCreationTokens: Number(rawUsage.cacheCreationTokens ?? 0),
        cacheCreation5mTokens: Number(rawUsage.cacheCreation5mTokens ?? 0),
        cacheCreation1hTokens: Number(rawUsage.cacheCreation1hTokens ?? 0),
        cacheCreation12hTokens: Number(rawUsage.cacheCreation12hTokens ?? 0),
        imageInputTokens: Number(rawUsage.imageInputTokens ?? 0),
        cachedImageInputTokens: Number(rawUsage.cachedImageInputTokens ?? 0),
        imageOutputTokens: Number(rawUsage.imageOutputTokens ?? 0),
        audioInputTokens: Number(rawUsage.audioInputTokens ?? 0),
        audioOutputTokens: Number(rawUsage.audioOutputTokens ?? 0),
        imageCount:
          rawUsage.imageCount !== undefined ? Number(rawUsage.imageCount) : 1,
      };
      const requestContext: TieredRequestContext = {
        body: body?.request_body,
        headers:
          body?.request_headers &&
          typeof body.request_headers === 'object' &&
          !Array.isArray(body.request_headers)
            ? (body.request_headers as Record<string, string>)
            : undefined,
      };
      try {
        const result = deps.pricingService.simulateModelPricing({
          expression,
          usage,
          groupRatio:
            typeof body?.group_ratio === 'number' ? body.group_ratio : 1,
          nowMs: typeof body?.now_ms === 'number' ? body.now_ms : undefined,
          requestContext,
        });
        sendApiSuccess(res, result);
      } catch (err) {
        res.status(400).json({
          success: false,
          message: err instanceof Error ? err.message : 'Invalid parameters',
        });
      }
    },
  );

  if (deps.ratioSyncService) {
    const ratioSync = deps.ratioSyncService;
    router.get(
      '/ratio_sync/channels',
      requireRoot,
      async (_req: Request, res: Response): Promise<void> => {
        const channels = await ratioSync.listSyncableChannels();
        sendApiSuccess(res, channels);
      },
    );

    router.post(
      '/ratio_sync/fetch',
      requireRoot,
      async (req: Request, res: Response): Promise<void> => {
        const body =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as {
                channel_ids?: unknown;
                upstreams?: unknown;
                endpoint?: unknown;
                timeout?: unknown;
              })
            : {};
        const channelIds = Array.isArray(body.channel_ids)
          ? body.channel_ids
              .map((n) => Number(n))
              .filter((n) => Number.isSafeInteger(n))
          : [];
        const upstreams = Array.isArray(body.upstreams)
          ? (body.upstreams as RatioSyncUpstreamInput[])
          : [];
        const endpoint =
          typeof body.endpoint === 'string' ? body.endpoint : undefined;
        const timeoutSeconds =
          typeof body.timeout === 'number' && Number.isFinite(body.timeout)
            ? body.timeout
            : undefined;

        try {
          const outcome = await ratioSync.fetchAndCompareUpstreams({
            channelIds,
            upstreams,
            endpoint,
            timeoutSeconds,
          });
          sendApiSuccess(res, outcome);
        } catch (err) {
          res.status(400).json({
            success: false,
            message:
              err instanceof Error
                ? err.message
                : 'Failed to sync upstream pricing',
          });
        }
      },
    );
  }

  return router;
}
