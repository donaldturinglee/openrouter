import {Router, type Request, type Response} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {sendApiSuccess} from '../../../../framework/web/envelopes.js';
import {
  ModelPricingConflictError,
  type ModelPricingChange,
  type PricingCatalogService,
  type PricingValues,
} from '../../service/pricing_catalog_service.js';
import type {
  RawUsageForAutoExclusion,
  TieredRequestContext,
} from '../../service/tiered_expr_runtime.js';
import type {PerfMetricsService} from '../../../system_service/service/analytics_and_perf_service.js';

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
 * - `GET /api/pricing` (Admin-only, 1-minute cache, negative virtual vendor IDs `-1001..-1023`)
 * - `GET` & `POST /api/option/model_pricing` (Root-only, SHA-256 `ExpectedVersion` optimistic locking -> `409`)
 * - `GET /api/option/model_pricing/issues`
 * - `POST /api/option/model_pricing/preview`
 */
export function createPricingRouter(deps: {
  pricingService: PricingCatalogService;
  resolveActor: RequestActorResolver;
  perfMetricsService?: PerfMetricsService;
}): Router {
  const router = Router();
  const requireRoot = createRoleAuthMiddleware(
    USER_ROLE.ROOT,
    deps.resolveActor,
  );
  const requireAdmin = createRoleAuthMiddleware(
    USER_ROLE.ADMIN,
    deps.resolveActor,
  );

  router.get(
    '/pricing',
    requireAdmin,
    async (_req: Request, res: Response): Promise<void> => {
      const payload = await deps.pricingService.getPricingResponse();
      if (deps.perfMetricsService) {
        const sparklines =
          await deps.perfMetricsService.queryPricingSparklinesLast7Days();
        res.status(200).json({...payload, sparklines});
        return;
      }
      res.status(200).json(payload);
    },
  );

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
    '/option/model_pricing/simulate',
    requireRoot,
    (req: Request, res: Response): void => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              expression?: unknown;
              usage?: Partial<RawUsageForAutoExclusion>;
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

  return router;
}
