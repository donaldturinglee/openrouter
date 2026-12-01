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
  authCache: AuthCacheManager;
  resolveActor: RequestActorResolver;
}): Router {
  const router = Router();
  const requireRoot = createRoleAuthMiddleware(
    USER_ROLE.ROOT,
    deps.resolveActor,
  );

  router.get('/pricing', async (req: Request, res: Response): Promise<void> => {
    const userGroup = await resolveOptionalUserGroup(
      req,
      deps.resolveActor,
      deps.authCache,
    );
    const payload = await deps.pricingService.getPricingResponse(userGroup);
    res.status(200).json(payload);
  });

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

  return router;
}
