import {Router, type Request, type Response} from 'express';

import type {DatabaseClient} from '../../../../framework/database/postgresql.js';
import {
  createTokenAuthMiddleware,
  type TokenAuthMiddlewareDeps,
} from '../../../../framework/security/token_auth_middleware.js';
import {sendRelayNotFound} from '../../../../framework/web/envelopes.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {OptionCenter} from '../../../system_service/service/option_service.js';
import {listDistinctEnabledModels} from '../../repository/ability_repository.js';
import {
  getRequestAutoGroups,
  tokenModelLimitAllows,
} from '../../service/channel_select_service.js';

function sendGeminiModelsResponse(
  res: Response,
  modelNames: readonly string[],
): void {
  res.status(200).json({
    models: modelNames.map((id) => ({
      name: `models/${id}`,
      baseModelId: null,
      version: null,
      displayName: id,
      description: null,
      inputTokenLimit: null,
      outputTokenLimit: null,
      supportedGenerationMethods: null,
      thinking: null,
      temperature: null,
      maxTemperature: null,
      topP: null,
      topK: null,
    })),
    nextPageToken: null,
  });
}

/**
 * Protocol-aware relay model discovery router (`ROADMAP.md:181`, `new-api/router/relay-router.go` & `controller/model.go`):
 * - `GET /v1/models` (Anthropic format for `x-api-key` + `anthropic-version`, Gemini format for `x-goog-api-key`/`?key=`, OpenAI format by default)
 * - `GET /v1/models/:model` (Anthropic/OpenAI)
 * - `GET /v1beta/models` (Gemini format)
 * - `GET /v1beta/openai/models` (OpenAI format)
 */
export function createRelayModelsRouter(deps: {
  db: DatabaseClient;
  optionCenter: OptionCenter;
  tokenAuthDeps: TokenAuthMiddlewareDeps;
  predictLongRunningHook?: (
    req: Request,
    res: Response,
  ) => Promise<boolean> | boolean;
}): Router {
  const router = Router();
  const tokenAuth = createTokenAuthMiddleware(deps.tokenAuthDeps);

  // Pre-auth `/v1beta/*` interceptors (`relay-router.go:197-210`):
  // `:countTokens` returns 404 immediately; `:predictLongRunning` delegates to Phase 9 plugin dispatcher (404 until registered).
  router.use(async (req, res, next) => {
    try {
      const pathname = (req.originalUrl || req.url).split('?')[0] || req.path;
      if (pathname.startsWith('/v1beta/')) {
        if (pathname.endsWith(':countTokens')) {
          sendRelayNotFound(req, res);
          return;
        }
        if (pathname.endsWith(':predictLongRunning')) {
          if (deps.predictLongRunningHook) {
            const handled = await deps.predictLongRunningHook(req, res);
            if (handled || res.headersSent) {
              return;
            }
          }
          sendRelayNotFound(req, res);
          return;
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  });

  const loadAuthorizedModels = async (
    req: Parameters<typeof getRequestContext>[0],
  ): Promise<string[]> => {
    const relayAuth = getRequestContext(req).relayAuth!;
    const ownerGroups =
      relayAuth.usingGroup === 'auto'
        ? getRequestAutoGroups(
            deps.optionCenter,
            relayAuth.user.group || 'default',
            relayAuth.tokenAutoGroups,
          )
        : [relayAuth.usingGroup];

    const enabledModels = await listDistinctEnabledModels(deps.db, ownerGroups);
    if (!relayAuth.tokenModelLimitsEnabled) {
      return enabledModels;
    }
    return enabledModels.filter((m) =>
      tokenModelLimitAllows(relayAuth.tokenModelLimits, m),
    );
  };

  router.get(
    ['/models', '/openai/models'],
    tokenAuth,
    async (req, res, next) => {
      try {
        const fullPath = req.originalUrl.split('?')[0] || req.path;
        const modelNames = await loadAuthorizedModels(req);

        // `/v1beta/openai/models` -> always OpenAI format
        if (fullPath.startsWith('/v1beta/openai/models')) {
          res.status(200).json({
            success: true,
            object: 'list',
            data: modelNames.map((id) => ({
              id,
              object: 'model',
              created: 1626777600,
              owned_by: 'custom',
              supported_endpoint_types: ['openai'],
            })),
          });
          return;
        }

        // `/v1beta/models` -> always Gemini format
        if (fullPath.startsWith('/v1beta/models')) {
          sendGeminiModelsResponse(res, modelNames);
          return;
        }

        // `/v1/models`:
        // 1) `x-api-key` + `anthropic-version` -> Anthropic format
        if (req.header('x-api-key') && req.header('anthropic-version')) {
          const items = modelNames.map((id) => ({
            id,
            created_at: '2021-07-20T10:40:00Z',
            display_name: id,
            type: 'model',
          }));
          res.status(200).json({
            data: items,
            first_id: items[0]?.id ?? '',
            has_more: false,
            last_id: items[items.length - 1]?.id ?? '',
          });
          return;
        }

        // 2) `x-goog-api-key` or `?key=` -> Gemini format
        if (
          req.header('x-goog-api-key') ||
          (typeof req.query.key === 'string' && req.query.key !== '')
        ) {
          sendGeminiModelsResponse(res, modelNames);
          return;
        }

        // 3) Default -> OpenAI format
        res.status(200).json({
          success: true,
          object: 'list',
          data: modelNames.map((id) => ({
            id,
            object: 'model',
            created: 1626777600,
            owned_by: 'custom',
            supported_endpoint_types: ['openai'],
          })),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/models/:model', tokenAuth, async (req, res, next) => {
    try {
      const targetModel = String(req.params.model ?? '');
      const modelNames = await loadAuthorizedModels(req);
      if (!modelNames.includes(targetModel)) {
        res.status(200).json({
          error: {
            message: `The model '${targetModel}' does not exist`,
            type: 'invalid_request_error',
            param: 'model',
            code: 'model_not_found',
          },
        });
        return;
      }

      if (req.header('x-api-key') && req.header('anthropic-version')) {
        res.status(200).json({
          id: targetModel,
          created_at: '2021-07-20T10:40:00Z',
          display_name: targetModel,
          type: 'model',
        });
        return;
      }

      res.status(200).json({
        id: targetModel,
        object: 'model',
        created: 1626777600,
        owned_by: 'custom',
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
