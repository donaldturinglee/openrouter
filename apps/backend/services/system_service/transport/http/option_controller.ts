import {Router, type Request, type Response} from 'express';

import {optionUpdateRequestSchema} from '../../../../api/dto/option_request.js';
import {USER_ROLE} from '../../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../../framework/database/postgresql.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendApiSuccess,
  sendConsoleStatusError,
} from '../../../../framework/web/envelopes.js';
import type {OptionCenter} from '../../service/option_service.js';

/** Registers root-only `GET /api/option/` and `POST /api/option/` routes. */
export function createOptionRouter(deps: {
  db: DatabaseClient;
  optionCenter: OptionCenter;
  resolveActor: RequestActorResolver;
}): Router {
  const router = Router();
  const requireRoot = createRoleAuthMiddleware(
    USER_ROLE.ROOT,
    deps.resolveActor,
  );

  router.get('/option', requireRoot, (_req: Request, res: Response): void => {
    sendApiSuccess(res, deps.optionCenter.listVisibleOptions());
  });
  router.get('/option/', requireRoot, (_req: Request, res: Response): void => {
    sendApiSuccess(res, deps.optionCenter.listVisibleOptions());
  });

  const handleUpdate = async (req: Request, res: Response): Promise<void> => {
    const parsed = optionUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendConsoleStatusError(res, 400, createMessage('Invalid parameters'));
      return;
    }

    if ('options' in parsed.data) {
      const entries = Array.isArray(parsed.data.options)
        ? parsed.data.options
        : Object.entries(parsed.data.options).map(([key, value]) => ({
            key,
            value,
          }));
      await deps.optionCenter.updateOptionsBatch(deps.db, entries);
      sendApiSuccess(res);
      return;
    }

    await deps.optionCenter.updateSingleOption(
      deps.db,
      parsed.data.key,
      parsed.data.value,
    );
    sendApiSuccess(res);
  };

  router.post('/option', requireRoot, handleUpdate);
  router.post('/option/', requireRoot, handleUpdate);

  return router;
}
