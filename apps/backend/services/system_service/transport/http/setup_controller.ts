import {
  Router,
  type Request,
  type Response,
  type RequestHandler,
} from 'express';

import {setupRequestSchema} from '../../../../api/dto/setup_request.js';
import type {DatabaseClient} from '../../../../framework/database/postgresql.js';
import {
  createMessage,
  sendApiBusinessError,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import type {SetupManager} from '../../service/setup_service.js';

/** Registers `GET /api/setup` and `POST /api/setup` bootstrap routes. */
export function createSetupRouter(deps: {
  db: DatabaseClient;
  setupManager: SetupManager;
  anonymousBodyLimitMiddleware: RequestHandler;
  jsonBodyParser: RequestHandler;
}): Router {
  const router = Router();

  router.get('/setup', async (_req: Request, res: Response): Promise<void> => {
    const status = await deps.setupManager.getSetupStatus(deps.db);
    res.status(200).json({
      success: true,
      data: status,
    });
  });

  router.post(
    '/setup',
    deps.anonymousBodyLimitMiddleware,
    deps.jsonBodyParser,
    async (req: Request, res: Response): Promise<void> => {
      const parsed = setupRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }

      await deps.setupManager.initializeSystem(deps.db, parsed.data);
      sendApiSuccess(
        res,
        null,
        createMessage('System initialized successfully'),
      );
    },
  );

  return router;
}
