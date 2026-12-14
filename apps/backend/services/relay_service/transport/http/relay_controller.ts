import {
  Router,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import {
  ERROR_CODE_ACCESS_DENIED,
  ERROR_CODE_API_NOT_IMPLEMENTED,
} from '@openrouter/relaykit';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  sendOpenAiError,
  type RelayAuthState,
} from '../../../../framework/security/token_auth_middleware.js';
import {sendRelayNotFound} from '../../../../framework/web/envelopes.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../../../../framework/web/request_context.js';
import {ChannelConstraints} from '../../../channel_service/service/channel_select_service.js';
import type {TokenRow} from '../../../token_service/domain/token.js';
import type {AuthCacheManager} from '../../../user_service/service/auth_cache_service.js';
import type {RequestPluginHooks} from '../../service/http_transport.js';
import type {RelayService} from '../../service/relay_service.js';

function sendRelayNotImplemented(res: Parameters<RequestHandler>[1]): void {
  res.status(501).json({
    error: {
      message: 'API not implemented',
      type: 'new_api_error',
      param: '',
      code: ERROR_CODE_API_NOT_IMPLEMENTED,
    },
  });
}

function buildSyntheticPlaygroundToken(
  userId: number,
  usingGroup: string,
): TokenRow {
  return {
    id: 0,
    userId,
    key: '',
    status: 1,
    name: `playground-${usingGroup}`,
    createdTime: 0,
    accessedTime: 0,
    expiredTime: -1,
    remainQuota: 0,
    unlimitedQuota: true,
    modelLimitsEnabled: false,
    modelLimits: '',
    allowIps: '',
    usedQuota: 0,
    group: usingGroup,
    autoGroups: '[]',
    crossGroupRetry: false,
    allowUserQuotaQuery: false,
    deletedAt: null,
  };
}

/**
 * Phase 3 OpenAI-compatible relay router (`new-api/router/relay-router.go`, `controller/relay.go`, `controller/playground.go`):
 * - `POST /v1/chat/completions`, `POST /v1/completions`, `POST /v1/embeddings`, `POST /v1/moderations`, `POST /v1/rerank`
 * - `POST /pg/chat/completions` (Playground session-authenticated entry point)
 * - All 11 explicit `501 Not Implemented` OpenAI-compatible placeholder routes.
 */
export function createRelayRouter(deps: {
  authCache: AuthCacheManager;
  relayService: RelayService;
  tokenAuthMiddleware: RequestHandler;
  distributeMiddleware: RequestHandler;
  modelRateLimitMiddleware?: RequestHandler;
  resolveActor: RequestActorResolver;
  requestPluginHooks?: RequestPluginHooks;
}): Router {
  const router = Router();
  const userAuth = createRoleAuthMiddleware(
    USER_ROLE.COMMON,
    deps.resolveActor,
  );

  // Bridge console `UserAuth` session to synthetic `RelayAuthState` for `POST /pg/chat/completions`
  const playgroundAuthBridge: RequestHandler = async (req, res, next) => {
    try {
      const ctx = getRequestContext(req);
      const actor = ctx.actor;
      if (!actor) {
        sendOpenAiError(res, 401, 'Unauthorized');
        return;
      }
      // Reject Personal Access Tokens (`nap_` / `pat_`) on `/pg/*` (`controller/playground.go`)
      const authHeader = (req.header('Authorization') ?? '').trim();
      const lowerAuth = authHeader.toLowerCase();
      if (
        actor.isPat ||
        (!actor.sessionId &&
          (lowerAuth.startsWith('bearer pat_') ||
            lowerAuth.startsWith('bearer nap_') ||
            lowerAuth.startsWith('nap_')))
      ) {
        res.status(403).json({
          error: {
            message: 'Access token is not supported for relay requests',
            type: 'new_api_error',
            param: '',
            code: ERROR_CODE_ACCESS_DENIED,
          },
        });
        return;
      }

      const userSnapshot = await deps.authCache.getUserCache(actor.userId);
      if (!userSnapshot || userSnapshot.status !== 1) {
        sendOpenAiError(res, 403, 'User is disabled or does not exist');
        return;
      }

      const baseGroup = userSnapshot.group || 'default';
      const relayAuth: RelayAuthState = {
        token: buildSyntheticPlaygroundToken(userSnapshot.id, baseGroup),
        user: userSnapshot,
        usingGroup: baseGroup,
        tokenAutoGroups: [],
        tokenCrossGroupRetry: false,
        tokenModelLimitsEnabled: false,
        tokenModelLimits: {},
        constraints: new ChannelConstraints(),
      };
      updateRequestContext(req, {relayAuth});
      next();
    } catch (error) {
      next(error);
    }
  };

  // Dispatch `/pg/chat/completions` (`UserAuth`) vs `/v1/chat/completions` (`TokenAuth`)
  router.post('/chat/completions', (req, res, next) => {
    const isPlayground =
      req.baseUrl === '/pg' || (req.originalUrl || req.url).startsWith('/pg/');

    const modelLimitMws: RequestHandler[] = deps.modelRateLimitMiddleware
      ? [deps.modelRateLimitMiddleware]
      : [];
    const chain: RequestHandler[] = isPlayground
      ? [
          userAuth,
          playgroundAuthBridge,
          deps.distributeMiddleware,
          ...modelLimitMws,
        ]
      : [deps.tokenAuthMiddleware, deps.distributeMiddleware, ...modelLimitMws];

    let idx = 0;
    const step = (err?: unknown): void => {
      if (err) {
        next(err);
        return;
      }
      if (idx >= chain.length) {
        void deps.relayService.handleRelayRequest(req, res).catch(next);
        return;
      }
      const mw = chain[idx++]!;
      try {
        mw(req, res, step);
      } catch (syncErr) {
        next(syncErr);
      }
    };
    step();
  });

  // Standard OpenAI `/v1` relay routes
  const v1OnlyGuard: RequestHandler = (req, _res, next) => {
    if (req.baseUrl !== '/v1') {
      next('router');
      return;
    }
    next();
  };

  const runRelayHandler: RequestHandler = (req, res, next) => {
    const dispatch = () => {
      void deps.relayService.handleRelayRequest(req, res).catch(next);
    };
    if (!deps.modelRateLimitMiddleware) {
      dispatch();
      return;
    }
    deps.modelRateLimitMiddleware(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      dispatch();
    });
  };

  router.post(
    '/completions',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/embeddings',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/engines/:model/embeddings',
    v1OnlyGuard,
    (req, _res, next) => {
      const carrier = req as Request & {rawBodyBuffer?: Buffer};
      if (typeof req.params.model === 'string' && carrier.rawBodyBuffer) {
        try {
          const parsed = JSON.parse(
            carrier.rawBodyBuffer.toString('utf8'),
          ) as Record<string, unknown>;
          if (!parsed.model) {
            parsed.model = req.params.model;
            carrier.rawBodyBuffer = Buffer.from(JSON.stringify(parsed), 'utf8');
          }
        } catch {
          // Handled downstream
        }
      }
      next();
    },
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/moderations',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/rerank',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/responses',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    async (req, res, next) => {
      try {
        if (deps.requestPluginHooks?.openAiResponsesBackground) {
          const handled =
            await deps.requestPluginHooks.openAiResponsesBackground(req, res);
          if (handled || res.headersSent) {
            return;
          }
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/responses/compact',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/alpha/search',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/messages',
    v1OnlyGuard,
    (req, _res, next) => {
      const rawBeta = req.headers['anthropic-beta'];
      if (Array.isArray(rawBeta)) {
        req.headers['anthropic-beta'] = rawBeta
          .map((v) => v.trim())
          .filter((v) => v !== '')
          .join(', ');
      }
      next();
    },
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/tools/search',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/tools/fetch',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  const runImageRelayHandler: RequestHandler = async (req, res, next) => {
    try {
      if (deps.requestPluginHooks?.openAiImage) {
        const claimed = await deps.requestPluginHooks.openAiImage(req, res);
        if (claimed || res.headersSent) {
          return;
        }
      }
      await deps.relayService.handleRelayRequest(req, res);
    } catch (err) {
      next(err);
    }
  };

  router.post(
    '/images/generations',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runImageRelayHandler,
  );
  router.post(
    '/images/edits',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runImageRelayHandler,
  );
  router.post(
    '/audio/speech',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/audio/transcriptions',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );
  router.post(
    '/audio/translations',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );

  // Non-upgrade HTTP GET fallback for WebSocket routes (`/v1/realtime`, `/v1/responses`)
  const upgradeRequiredHandler: RequestHandler = (_req, res) => {
    res.setHeader('Upgrade', 'websocket');
    sendOpenAiError(res, 426, 'WebSocket upgrade required', 'upgrade_required');
  };
  router.get('/realtime', v1OnlyGuard, upgradeRequiredHandler);
  router.get('/responses', v1OnlyGuard, upgradeRequiredHandler);

  // Gemini native routes (`POST /v1beta/models/*path` & `POST /v1/models/*path`)
  const v1OrV1BetaGuard: RequestHandler = (req, _res, next) => {
    if (req.baseUrl !== '/v1' && req.baseUrl !== '/v1beta') {
      next('router');
      return;
    }
    next();
  };

  const geminiPreAuthInterceptors: RequestHandler = async (
    req: Request,
    res: Response,
    next,
  ) => {
    try {
      const pathname = (req.originalUrl || req.url).split('?')[0] || req.path;
      if (pathname.startsWith('/v1beta/models/')) {
        if (pathname.endsWith(':countTokens')) {
          sendRelayNotFound(req, res);
          return;
        }
        if (pathname.endsWith(':predictLongRunning')) {
          if (deps.requestPluginHooks?.predictLongRunning) {
            const handled = await deps.requestPluginHooks.predictLongRunning(
              req,
              res,
            );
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
  };

  router.post(
    '/models/*path',
    v1OrV1BetaGuard,
    geminiPreAuthInterceptors,
    deps.tokenAuthMiddleware,
    deps.distributeMiddleware,
    runRelayHandler,
  );

  // Exact 11 `501 Not Implemented` OpenAI-compatible placeholder routes (`ROADMAP.md:184`, `relay-router.go:168-180`)
  const notImplementedHandler: RequestHandler = (_req, res) => {
    sendRelayNotImplemented(res);
  };

  router.post(
    '/images/variations',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.get(
    '/files',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.post(
    '/files',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.delete(
    '/files/:id',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.get(
    '/files/:id/content',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.post(
    '/fine-tunes',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.get(
    '/fine-tunes',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.get(
    '/fine-tunes/:id',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.post(
    '/fine-tunes/:id/cancel',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.get(
    '/fine-tunes/:id/events',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );
  router.delete(
    '/models/:model',
    v1OnlyGuard,
    deps.tokenAuthMiddleware,
    notImplementedHandler,
  );

  return router;
}
