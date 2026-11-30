import {Router, type Request} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import {ResponseError} from '../../../../framework/web/error_handler.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {LogQueryFilter} from '../../repository/log_repository.js';
import type {LogService} from '../../service/log_service.js';

function parseOptionalInt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined;
  }
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function parsePage(req: Request): {page: number; pageSize: number} {
  const page = Math.max(1, parseOptionalInt(req.query.p) ?? 1);
  const rawSize =
    parseOptionalInt(req.query.page_size) ??
    parseOptionalInt(req.query.ps) ??
    parseOptionalInt(req.query.size) ??
    20;
  const pageSize = Math.min(100, Math.max(1, rawSize));
  return {page, pageSize};
}

function parseLogFilter(req: Request, isAdmin: boolean): LogQueryFilter {
  return {
    type: parseOptionalInt(req.query.type),
    startTimestamp: parseOptionalInt(req.query.start_timestamp),
    endTimestamp: parseOptionalInt(req.query.end_timestamp),
    modelName:
      typeof req.query.model_name === 'string'
        ? req.query.model_name
        : undefined,
    username:
      isAdmin && typeof req.query.username === 'string'
        ? req.query.username
        : undefined,
    tokenName:
      typeof req.query.token_name === 'string'
        ? req.query.token_name
        : undefined,
    channelId: isAdmin ? parseOptionalInt(req.query.channel) : undefined,
    group: typeof req.query.group === 'string' ? req.query.group : undefined,
    requestId:
      typeof req.query.request_id === 'string'
        ? req.query.request_id
        : undefined,
    upstreamRequestId:
      typeof req.query.upstream_request_id === 'string'
        ? req.query.upstream_request_id
        : undefined,
  };
}

/**
 * Console `/api/log*` router (`new-api/controller/log.go`, `router/api-router.go`).
 * Uses `GET` only per Cross-Phase Rule 6.
 */
export function createLogRouter(deps: {
  logService: LogService;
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

  router.get(['/log', '/log/'], adminAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const {page, pageSize} = parsePage(req);
      const filter = parseLogFilter(req, true);
      const data = await deps.logService.listAdminLogs(
        actor,
        filter,
        page,
        pageSize,
      );
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/log/stat', adminAuth, async (req, res, next) => {
    try {
      const filter = parseLogFilter(req, true);
      const data = await deps.logService.getAdminLogStat(filter);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/log/export', adminAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const filter = parseLogFilter(req, true);
      const exported = await deps.logService.exportLogs(actor, filter, false);
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      for (const line of exported.lines) {
        res.write(`${line}\n`);
      }
      res.end(
        `${JSON.stringify({success: true, message: '', data: {count: exported.count}})}\n`,
      );
    } catch (error) {
      next(error);
    }
  });

  router.get('/log/self', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const {page, pageSize} = parsePage(req);
      const filter = parseLogFilter(req, false);
      const data = await deps.logService.listUserLogs(
        actor,
        filter,
        page,
        pageSize,
      );
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/log/self/stat', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const filter = parseLogFilter(req, false);
      const data = await deps.logService.getUserLogStat(actor, filter);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/log/self/export', userAuth, async (req, res, next) => {
    try {
      const actor = getRequestContext(req).actor!;
      const filter = parseLogFilter(req, false);
      const exported = await deps.logService.exportLogs(actor, filter, true);
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      for (const line of exported.lines) {
        res.write(`${line}\n`);
      }
      res.end(
        `${JSON.stringify({success: true, message: '', data: {count: exported.count}})}\n`,
      );
    } catch (error) {
      next(error);
    }
  });

  const handleDeprecatedSearch = () => {
    throw new ResponseError({
      message: createMessage('This API is deprecated'),
    });
  };
  router.get('/log/search', adminAuth, handleDeprecatedSearch);
  router.get('/log/self/search', userAuth, handleDeprecatedSearch);

  return router;
}
