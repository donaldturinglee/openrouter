import {Router} from 'express';

import type {DatabaseClient} from '../../../../framework/database/postgresql.js';
import {
  createTokenAuthMiddleware,
  type TokenAuthMiddlewareDeps,
} from '../../../../framework/security/token_auth_middleware.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {OptionCenter} from '../../../system_service/service/option_service.js';
import {listDistinctEnabledModels} from '../../repository/ability_repository.js';
import {
  getRequestAutoGroups,
  tokenModelLimitAllows,
} from '../../service/channel_select_service.js';

/**
 * Creates the relay model discovery router mounted on `['/v1', '/v1beta', '/pg', '/mj']`
 * (`GET /v1/models`, `GET /v1/models/:model`, `GET /v1beta/models`, `GET /v1beta/openai/models`)
 * guarded by `TokenAuth` (`new-api/controller/model.go`).
 */
export function createRelayModelsRouter(deps: {
  db: DatabaseClient;
  optionCenter: OptionCenter;
  tokenAuthDeps: TokenAuthMiddlewareDeps;
}): Router {
  const router = Router();
  const tokenAuth = createTokenAuthMiddleware(deps.tokenAuthDeps);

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

        // Gemini native `/v1beta/models` envelope
        if (
          fullPath.startsWith('/v1beta/models') &&
          !fullPath.startsWith('/v1beta/openai/models')
        ) {
          res.status(200).json({
            models: modelNames.map((id) => ({
              name: `models/${id}`,
              displayName: id,
            })),
            nextPageToken: null,
          });
          return;
        }

        // Anthropic `/v1/models` envelope when `anthropic-version` header is supplied
        if (req.header('anthropic-version')) {
          const items = modelNames.map((id) => ({
            id,
            created_at: '2021-07-20T12:00:00Z',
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

        // OpenAI `/v1/models` & `/v1beta/openai/models` envelope
        res.status(200).json({
          success: true,
          object: 'list',
          data: modelNames.map((id) => ({
            id,
            object: 'model',
            created: 1626777600,
            owned_by: 'custom',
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
