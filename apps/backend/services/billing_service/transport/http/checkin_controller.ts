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
import {sendApiSuccess} from '../../../../framework/web/envelopes.js';
import type {RateLimiterSuite} from '../../../../framework/web/rate_limit.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {CheckinService} from '../../service/checkin_service.js';

export function createCheckinRouter(deps: {
  checkinService: CheckinService;
  resolveActor: RequestActorResolver;
  rateLimiters: RateLimiterSuite;
  turnstileMiddleware: RequestHandler;
}): Router {
  const router = Router();
  const userAuth = createRoleAuthMiddleware(
    USER_ROLE.COMMON,
    deps.resolveActor,
  );

  // --- Daily check-in (`GET` & `POST /api/user/checkin`) ---
  router.get(
    '/user/checkin',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const month =
        typeof req.query.month === 'string' ? req.query.month : undefined;
      const status = await deps.checkinService.getCheckinStatus(
        actor.userId,
        month,
      );
      sendApiSuccess(res, status);
    },
  );

  router.post(
    '/user/checkin',
    userAuth,
    deps.rateLimiters.critical,
    deps.turnstileMiddleware,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const result = await deps.checkinService.performDailyCheckin(
        actor.userId,
      );
      sendApiSuccess(res, result);
    },
  );

  return router;
}
