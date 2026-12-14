import {Router, type Request, type Response} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendApiBusinessError,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {
  SubscriptionService,
  UpsertSubscriptionPlanInput,
} from '../../service/subscription_service.js';

function extractFlatStringMap(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.query)) {
    if (typeof v === 'string') {
      out[k] = v;
    } else if (Array.isArray(v) && typeof v[0] === 'string') {
      out[k] = v[0];
    }
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        out[k] = String(v);
      }
    }
  }
  return out;
}

/**
 * Registers Phase 7 subscription endpoints (`GET`, `POST`, and `DELETE` only — Cross-Phase Rule 6):
 * - Self-service:
 *   - `GET /api/subscription/plans`
 *   - `GET /api/subscription/self`
 *   - `POST /api/subscription/preference`
 *   - `POST /api/subscription/purchase`
 *   - `GET` & `POST /api/subscription/epay/notify`
 *   - `GET /api/subscription/epay/return`
 * - Admin:
 *   - `GET /api/subscription/admin/plans`
 *   - `POST /api/subscription/admin/plans`
 *   - `POST /api/subscription/admin/plans/:id`
 *   - `POST /api/subscription/admin/plans/:id/status` (replaces `PATCH /api/subscription/admin/plans/:id`)
 *   - `DELETE /api/subscription/admin/plans/:id`
 *   - `GET /api/subscription/admin/subscriptions`
 *   - `POST /api/subscription/admin/bind`
 *   - `POST /api/subscription/admin/subscriptions/:id/reset`
 *   - `POST /api/subscription/admin/subscriptions/batch_reset`
 *   - `POST /api/subscription/admin/users/:userId/reset`
 *   - `POST /api/subscription/admin/subscriptions/:id/invalidate`
 *   - `DELETE /api/subscription/admin/subscriptions/:id`
 */
export function createSubscriptionRouter(deps: {
  subscriptionService: SubscriptionService;
  resolveActor: RequestActorResolver;
  verifyEpayCallback?: (params: Record<string, string>) => boolean;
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

  // --- Self-service endpoints ---
  router.get(
    '/subscription/plans',
    userAuth,
    async (_req: Request, res: Response): Promise<void> => {
      const plans = await deps.subscriptionService.listEnabledPlans();
      sendApiSuccess(res, plans);
    },
  );

  router.get(
    '/subscription/self',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const overview =
        await deps.subscriptionService.getSelfSubscriptionsOverview(
          actor.userId,
        );
      sendApiSuccess(res, overview);
    },
  );

  router.post(
    '/subscription/preference',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {billing_preference?: unknown})
          : {};
      const pref = await deps.subscriptionService.updateUserBillingPreference(
        actor.userId,
        typeof body.billing_preference === 'string'
          ? body.billing_preference
          : '',
      );
      sendApiSuccess(res, {billing_preference: pref});
    },
  );

  router.post(
    '/subscription/purchase',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              plan_id?: unknown;
              payment_method?: unknown;
              sub_payment_type?: unknown;
              success_url?: unknown;
              cancel_url?: unknown;
            })
          : {};
      const planId = Number(body.plan_id);
      if (!Number.isSafeInteger(planId) || planId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid plan_id'));
        return;
      }
      const outcome = await deps.subscriptionService.purchaseSubscription({
        userId: actor.userId,
        planId,
        paymentMethod:
          typeof body.payment_method === 'string'
            ? body.payment_method
            : 'balance',
        subPaymentType:
          typeof body.sub_payment_type === 'string'
            ? body.sub_payment_type
            : undefined,
        successUrl:
          typeof body.success_url === 'string' ? body.success_url : undefined,
        cancelUrl:
          typeof body.cancel_url === 'string' ? body.cancel_url : undefined,
      });
      sendApiSuccess(res, outcome);
    },
  );

  // --- Epay subscription callback & return endpoints (`ROADMAP.md:319`) ---
  const handleEpaySubscriptionNotify = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const params = extractFlatStringMap(req);
    if (!deps.verifyEpayCallback || !deps.verifyEpayCallback(params)) {
      res.status(400).type('text/plain').send('fail');
      return;
    }
    if (params.trade_status !== 'TRADE_SUCCESS') {
      res.status(200).type('text/plain').send('fail');
      return;
    }
    const tradeNo = (params.out_trade_no ?? '').trim();
    if (!tradeNo) {
      res.status(400).type('text/plain').send('fail');
      return;
    }
    try {
      await deps.subscriptionService.completeSubscriptionOrderByTradeNo({
        tradeNo,
        expectedGateway: 'epay',
      });
      res.status(200).type('text/plain').send('success');
    } catch {
      res.status(400).type('text/plain').send('fail');
    }
  };

  router.get('/subscription/epay/notify', handleEpaySubscriptionNotify);
  router.post('/subscription/epay/notify', handleEpaySubscriptionNotify);

  router.get(
    '/subscription/epay/return',
    async (req: Request, res: Response): Promise<void> => {
      const params = extractFlatStringMap(req);
      if (!deps.verifyEpayCallback || !deps.verifyEpayCallback(params)) {
        res.status(400).json({
          success: false,
          message: 'Invalid Epay return signature',
        });
        return;
      }
      const tradeNo = (params.out_trade_no ?? '').trim();
      if (params.trade_status === 'TRADE_SUCCESS' && tradeNo) {
        await deps.subscriptionService.completeSubscriptionOrderByTradeNo({
          tradeNo,
          expectedGateway: 'epay',
        });
      }
      sendApiSuccess(res, {
        trade_no: tradeNo,
        trade_status: params.trade_status ?? '',
      });
    },
  );

  // --- Admin plan CRUD ---
  router.get(
    '/subscription/admin/plans',
    adminAuth,
    async (_req: Request, res: Response): Promise<void> => {
      const plans = await deps.subscriptionService.listAllPlans();
      sendApiSuccess(res, plans);
    },
  );

  router.post(
    '/subscription/admin/plans',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const created = await deps.subscriptionService.createPlan(
        (req.body ?? {}) as UpsertSubscriptionPlanInput,
      );
      sendApiSuccess(res, created);
    },
  );

  router.post(
    '/subscription/admin/plans/:id',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const planId = Number(req.params.id);
      if (!Number.isSafeInteger(planId) || planId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid plan id'));
        return;
      }
      const updated = await deps.subscriptionService.updatePlan(
        planId,
        (req.body ?? {}) as UpsertSubscriptionPlanInput,
      );
      sendApiSuccess(res, updated);
    },
  );

  router.post(
    '/subscription/admin/plans/:id/status',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const planId = Number(req.params.id);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {enabled?: unknown})
          : {};
      if (
        !Number.isSafeInteger(planId) ||
        planId <= 0 ||
        typeof body.enabled !== 'boolean'
      ) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      const updated = await deps.subscriptionService.updatePlanStatus(
        planId,
        body.enabled,
      );
      sendApiSuccess(res, updated);
    },
  );

  router.delete(
    '/subscription/admin/plans/:id',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const planId = Number(req.params.id);
      if (!Number.isSafeInteger(planId) || planId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid plan id'));
        return;
      }
      await deps.subscriptionService.deletePlan(planId);
      sendApiSuccess(res);
    },
  );

  // --- Admin user subscription management ---
  router.get(
    '/subscription/admin/subscriptions',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const page = Math.max(1, Number(req.query.p ?? req.query.page ?? 1) || 1);
      const pageSize = Math.min(
        100,
        Math.max(1, Number(req.query.page_size ?? req.query.size ?? 10) || 10),
      );
      const userId = req.query.user_id ? Number(req.query.user_id) : undefined;
      const planId = req.query.plan_id ? Number(req.query.plan_id) : undefined;
      const status =
        typeof req.query.status === 'string' ? req.query.status : undefined;

      const list = await deps.subscriptionService.adminListSubscriptions({
        page,
        pageSize,
        userId,
        planId,
        status,
      });
      sendApiSuccess(res, list);
    },
  );

  router.post(
    '/subscription/admin/bind',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {user_id?: unknown; plan_id?: unknown})
          : {};
      const userId = Number(body.user_id);
      const planId = Number(body.plan_id);
      if (
        !Number.isSafeInteger(userId) ||
        userId <= 0 ||
        !Number.isSafeInteger(planId) ||
        planId <= 0
      ) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      const sub = await deps.subscriptionService.adminBindPlanToUser({
        userId,
        planId,
      });
      sendApiSuccess(res, sub);
    },
  );

  router.post(
    '/subscription/admin/subscriptions/:id/reset',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const subId = Number(req.params.id);
      if (!Number.isSafeInteger(subId) || subId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid subscription id'));
        return;
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {advance_reset_time?: unknown})
          : {};
      const resetCount = await deps.subscriptionService.adminResetSubscriptions(
        {
          subscriptionIds: [subId],
          advanceResetTime: Boolean(body.advance_reset_time),
        },
      );
      sendApiSuccess(res, {reset_count: resetCount});
    },
  );

  router.post(
    '/subscription/admin/subscriptions/batch_reset',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              subscription_ids?: unknown;
              user_id?: unknown;
              advance_reset_time?: unknown;
            })
          : {};
      const ids = Array.isArray(body.subscription_ids)
        ? body.subscription_ids
            .map((n) => Number(n))
            .filter((n) => Number.isSafeInteger(n) && n > 0)
        : undefined;
      const userId =
        body.user_id !== undefined ? Number(body.user_id) : undefined;
      const resetCount = await deps.subscriptionService.adminResetSubscriptions(
        {
          subscriptionIds: ids,
          userId:
            userId !== undefined && Number.isSafeInteger(userId) && userId > 0
              ? userId
              : undefined,
          advanceResetTime: Boolean(body.advance_reset_time),
        },
      );
      sendApiSuccess(res, {reset_count: resetCount});
    },
  );

  router.post(
    '/subscription/admin/users/:userId/reset',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const userId = Number(req.params.userId);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user id'));
        return;
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {advance_reset_time?: unknown})
          : {};
      const resetCount = await deps.subscriptionService.adminResetSubscriptions(
        {
          userId,
          advanceResetTime: Boolean(body.advance_reset_time),
        },
      );
      sendApiSuccess(res, {reset_count: resetCount});
    },
  );

  router.post(
    '/subscription/admin/subscriptions/:id/invalidate',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const subId = Number(req.params.id);
      if (!Number.isSafeInteger(subId) || subId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid subscription id'));
        return;
      }
      const updated =
        await deps.subscriptionService.adminInvalidateSubscription(subId);
      sendApiSuccess(res, updated);
    },
  );

  router.delete(
    '/subscription/admin/subscriptions/:id',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const subId = Number(req.params.id);
      if (!Number.isSafeInteger(subId) || subId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid subscription id'));
        return;
      }
      await deps.subscriptionService.adminDeleteSubscription(subId);
      sendApiSuccess(res);
    },
  );

  return router;
}
