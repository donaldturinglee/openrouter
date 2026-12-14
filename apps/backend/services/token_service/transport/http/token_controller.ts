import {Router, type RequestHandler} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  createTokenAuthMiddleware,
  createTokenAuthReadOnlyMiddleware,
  type TokenAuthMiddlewareDeps,
} from '../../../../framework/security/token_auth_middleware.js';
import {
  createMessage,
  sendApiSuccess,
  sendRelayNotFound,
} from '../../../../framework/web/envelopes.js';
import {ResponseError} from '../../../../framework/web/error_handler.js';
import type {RateLimiterSuite} from '../../../../framework/web/rate_limit.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {LogService} from '../../../relay_service/service/log_service.js';
import type {
  TokenService,
  UpsertTokenRequestDto,
} from '../../service/token_service.js';

function parsePositiveInt(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) {
    return fallback;
  }
  return Math.trunc(num);
}

/** Creates the console `/api/token/*`, `/api/usage/token/`, `/api/log/token`, and `/api/user/models` router. */
export function createTokenRouter(deps: {
  tokenService: TokenService;
  logService?: LogService;
  resolveActor: RequestActorResolver;
  rateLimiters: RateLimiterSuite;
  tokenAuthDeps: TokenAuthMiddlewareDeps;
  tokenOperationAuditMiddleware?: RequestHandler;
}): Router {
  const router = Router();
  const userAuth = createRoleAuthMiddleware(
    USER_ROLE.COMMON,
    deps.resolveActor,
  );
  const tokenAuthReadOnly = createTokenAuthReadOnlyMiddleware(
    deps.tokenAuthDeps,
  );
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, private, max-age=0',
    );
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  };

  // Read-only third-party token usage & log endpoints (`TokenAuthReadOnly`)
  router.get(
    ['/usage/token', '/usage/token/'],
    tokenAuthReadOnly,
    async (req, res, next) => {
      try {
        const relayAuth = getRequestContext(req).relayAuth;
        if (!relayAuth) {
          res.status(401).json({success: false, message: 'Invalid token'});
          return;
        }
        const payload = await deps.tokenService.buildTokenUsageResponse(
          relayAuth.token,
        );
        res.status(200).json(payload);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/log/token', tokenAuthReadOnly, async (req, res, next) => {
    try {
      const relayAuth = getRequestContext(req).relayAuth;
      if (!relayAuth || !deps.logService) {
        sendApiSuccess(res, []);
        return;
      }
      const items = await deps.logService.listTokenLogs(relayAuth.token.id);
      sendApiSuccess(res, items);
    } catch (error) {
      next(error);
    }
  });

  // Console user model list (`GET /api/user/models`)
  router.get('/user/models', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const groupFilter =
        typeof req.query.group === 'string' ? req.query.group : undefined;
      const models = await deps.tokenService.listUserAvailableModels(
        actor,
        groupFilter,
      );
      sendApiSuccess(res, models);
    } catch (error) {
      next(error);
    }
  });

  // Console `/api/token/*` (`GET`, `POST`, `DELETE` only per Cross-Phase Rule 6)
  if (deps.tokenOperationAuditMiddleware) {
    router.use('/token', deps.tokenOperationAuditMiddleware);
  }
  router.get(['/token', '/token/'], userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const page = parsePositiveInt(req.query.p, 1);
      const pageSize = parsePositiveInt(req.query.page_size, 20);
      const data = await deps.tokenService.listTokens(actor, page, pageSize);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/token/search', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const page = parsePositiveInt(req.query.p, 1);
      const pageSize = parsePositiveInt(req.query.page_size, 20);
      const keyword =
        typeof req.query.keyword === 'string' ? req.query.keyword : '';
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      const data = await deps.tokenService.searchTokens(actor, {
        keyword,
        token,
        page,
        pageSize,
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/token/auto_groups', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const data = await deps.tokenService.getAutoGroupOptions(actor);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/token/batch/keys',
    userAuth,
    deps.rateLimiters.critical,
    noStore,
    async (req, res, next) => {
      try {
        const actor = getRequestContext(req).actor!;
        const body = (req.body ?? {}) as {ids?: unknown};
        const ids = Array.isArray(body.ids)
          ? body.ids.map((n) => Number(n))
          : [];
        const data = await deps.tokenService.revealTokenKeysBatch(actor, ids);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/token/batch', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const body = (req.body ?? {}) as {ids?: unknown};
      const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)) : [];
      const deletedCount = await deps.tokenService.deleteTokensBatch(
        actor,
        ids,
      );
      sendApiSuccess(res, {deleted: deletedCount});
    } catch (error) {
      next(error);
    }
  });

  router.get('/token/:id', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }
      const data = await deps.tokenService.getToken(actor, id);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/token/:id/key',
    userAuth,
    deps.rateLimiters.critical,
    noStore,
    async (req, res, next) => {
      try {
        const actor = getRequestContext(req).actor!;
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid parameters'),
          });
        }
        const revealed = await deps.tokenService.revealTokenKey(actor, id);
        sendApiSuccess(res, {key: revealed.key});
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(['/token', '/token/'], userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const dto = (req.body ?? {}) as UpsertTokenRequestDto;
      await deps.tokenService.addToken(actor, dto);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  // `POST /api/token/:id` replaces `new-api`'s `PUT /api/token/` (Cross-Phase Rule 6).
  router.post('/token/:id', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }
      const statusOnly =
        String(req.query.status_only ?? '').toLowerCase() === 'true';
      const dto = (req.body ?? {}) as UpsertTokenRequestDto;
      const updated = await deps.tokenService.updateToken(
        actor,
        id,
        dto,
        statusOnly,
      );
      sendApiSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/token/:id', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }
      await deps.tokenService.deleteToken(actor, id);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

/**
 * Creates the OpenAI-compatible billing query sub-router mounted at
 * `/dashboard/billing` and `/v1/dashboard/billing` (`router/dashboard.go`).
 */
export function createBillingCompatHandlers(deps: {
  tokenService: TokenService;
  rateLimiters: RateLimiterSuite;
  tokenAuthDeps: TokenAuthMiddlewareDeps;
}): Router {
  const router = Router();
  const tokenAuth = createTokenAuthMiddleware(deps.tokenAuthDeps);

  router.use(deps.rateLimiters.globalApi);
  router.use(tokenAuth);

  router.get('/subscription', async (req, res, next) => {
    try {
      const relayAuth = getRequestContext(req).relayAuth!;
      const payload = await deps.tokenService.getBillingSubscription(
        relayAuth.token.id,
        relayAuth.user.id,
      );
      res.status(200).json(payload);
    } catch (error) {
      next(error);
    }
  });

  router.get('/usage', async (req, res, next) => {
    try {
      const relayAuth = getRequestContext(req).relayAuth!;
      const payload = await deps.tokenService.getBillingUsage(
        relayAuth.token.id,
        relayAuth.user.id,
      );
      res.status(200).json(payload);
    } catch (error) {
      next(error);
    }
  });

  router.use((req, res) => {
    sendRelayNotFound(req, res);
  });

  return router;
}
