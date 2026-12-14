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
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {OptionCenter} from '../../service/option_service.js';

/** Registers root-only `GET /api/option/`, `POST /api/option/`, and browser-session `POST /api/option/payment_compliance` routes. */
export function createOptionRouter(deps: {
  db: DatabaseClient;
  optionCenter: OptionCenter;
  resolveActor: RequestActorResolver;
  nowSeconds?: () => number;
}): Router {
  const router = Router();
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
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

  router.get(
    '/option/payment_compliance',
    requireRoot,
    (_req: Request, res: Response): void => {
      sendApiSuccess(res, {
        confirmed: deps.optionCenter.isPaymentComplianceConfirmed(),
        terms_version: deps.optionCenter.get(
          'payment_setting.compliance_terms_version',
        ),
        confirmed_at: deps.optionCenter.getInt(
          'payment_setting.compliance_confirmed_at',
          0,
        ),
        confirmed_by: deps.optionCenter.getInt(
          'payment_setting.compliance_confirmed_by',
          0,
        ),
        confirmed_ip: deps.optionCenter.get(
          'payment_setting.compliance_confirmed_ip',
        ),
      });
    },
  );

  router.post(
    '/option/payment_compliance',
    requireRoot,
    async (req: Request, res: Response): Promise<void> => {
      const ctx = getRequestContext(req);
      const actor = ctx.actor;
      // Reject PATs / non-browser tokens (`ROADMAP.md:315`): only a root browser session may confirm compliance.
      if (!actor?.sessionId || actor.sessionId.startsWith('pat:')) {
        res.status(403).json({
          success: false,
          code: 'AUTH_SESSION_REQUIRED',
          message:
            'Payment compliance must be confirmed from a root browser login session',
        });
        return;
      }

      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {confirmed?: unknown; terms_version?: unknown})
          : null;
      if (!body || body.confirmed !== true) {
        sendConsoleStatusError(
          res,
          400,
          createMessage('Compliance confirmation flag is required'),
        );
        return;
      }
      const termsVersion =
        typeof body.terms_version === 'string' && body.terms_version.trim()
          ? body.terms_version.trim()
          : 'v1';
      const result = await deps.optionCenter.confirmPaymentCompliance({
        db: deps.db,
        actorUserId: actor.userId,
        clientIp: ctx.clientIp || req.ip || '',
        confirmedAtSeconds: nowSeconds(),
        termsVersion,
      });
      sendApiSuccess(res, result);
    },
  );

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
