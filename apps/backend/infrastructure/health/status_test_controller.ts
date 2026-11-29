import {Router, type Request, type Response} from 'express';

import {USER_ROLE} from '../../api/enums/user_role.js';
import type {DatabasePinger} from '../../framework/database/postgresql.js';
import {logText} from '../../framework/i18n/log_text.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendConsoleStatusError,
} from '../../framework/web/envelopes.js';

/** Registers the admin-only `GET /api/status/test` database ping and active-connection stats route. */
export function createStatusTestRouter(deps: {
  pinger: DatabasePinger;
  getActiveConnections: () => number;
  resolveActor: RequestActorResolver;
  onLog?: (message: string) => void;
}): Router {
  const router = Router();
  const requireAdmin = createRoleAuthMiddleware(
    USER_ROLE.ADMIN,
    deps.resolveActor,
  );

  router.get(
    '/status/test',
    requireAdmin,
    async (_req: Request, res: Response): Promise<void> => {
      try {
        await deps.pinger.ping();
        deps.onLog?.(logText('Database pinged successfully'));
        res.status(200).json({
          success: true,
          message: 'Server is running',
          http_stats: {
            active_connections: deps.getActiveConnections(),
          },
        });
      } catch {
        sendConsoleStatusError(
          res,
          503,
          createMessage('Database connection failed'),
        );
      }
    },
  );

  return router;
}
