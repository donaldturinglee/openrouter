import express, {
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
import {
  createMessage,
  sendApiBusinessError,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import type {RateLimiterSuite} from '../../../../framework/web/rate_limit.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {MonetizationService} from '../../service/monetization_service.js';

type RequestWithRawBody = Request & {rawBody?: string};

function readWebhookRawBody(req: Request): string {
  const withRaw = req as RequestWithRawBody;
  if (typeof withRaw.rawBody === 'string') {
    return withRaw.rawBody;
  }
  if (typeof req.body === 'string') {
    return req.body;
  }
  if (Buffer.isBuffer(req.body)) {
    return req.body.toString('utf8');
  }
  return JSON.stringify(req.body ?? {});
}

function extractEpayCallbackMap(req: Request): Record<string, string> {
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
 * Registers Phase 7 monetization routes (`GET`, `POST`, and `DELETE` only — Cross-Phase Rule 6):
 * - Top-up info, 5 wallet gateways, & history:
 *   - `GET /api/user/topup/info`
 *   - `GET /api/user/topup/self` (last 30 days, keyword search match count capped at 10,000)
 *   - `POST /api/user/pay` (Epay)
 *   - `GET` & `POST /api/user/epay/notify` (MD5 / RSA `pid`-verified callback)
 *   - `POST /api/user/stripe/pay` & `POST /api/stripe/webhook` (4 event types + `ValidateRedirectURL`)
 *   - `POST /api/user/creem/pay` & `POST /api/creem/webhook` (raw quota directly!)
 *   - `POST /api/user/waffo/pay` & `POST /api/waffo/webhook` (multi-currency, wallet only)
 *   - `POST /api/user/waffo-pancake/pay` & `POST /api/waffo-pancake/webhook/:env` (`test|prod`, `StoreID`, `BuyerIdentity`, `WAFFO_PANCAKE_SUB-`)
 *   - `GET /api/topup` & `POST /api/topup/:id/complete` (`ManualCompleteTopUp` fixing Creem 500,000× bug)
 * - 5 Waffo Pancake admin catalog endpoints:
 *   - `GET /api/waffo-pancake/admin/stores`
 *   - `GET /api/waffo-pancake/admin/products`
 *   - `POST /api/waffo-pancake/admin/products`
 *   - `POST /api/waffo-pancake/admin/products/:id`
 *   - `DELETE /api/waffo-pancake/admin/products/:id`
 * - Redemption codes:
 *   - `POST /api/user/topup` (redeem code)
 *   - `GET /api/redemption`, `GET /api/redemption/search`, `GET /api/redemption/:id`
 *   - `POST /api/redemption`, `POST /api/redemption/:id`, `DELETE /api/redemption/:id`, `POST /api/redemption/batch_delete`
 * - Referral reward transfer & daily check-in:
 *   - `POST /api/user/aff_transfer`
 *   - `GET /api/user/checkin` & `POST /api/user/checkin` (`TurnstileCheck`)
 */
export function createMonetizationRouter(deps: {
  monetizationService: MonetizationService;
  resolveActor: RequestActorResolver;
  rateLimiters: RateLimiterSuite;
  turnstileMiddleware: RequestHandler;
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
  const rootAuth = createRoleAuthMiddleware(USER_ROLE.ROOT, deps.resolveActor);
  const urlencodedParser = express.urlencoded({extended: false});

  // --- Top-up info & user history ---
  router.get(
    '/user/topup/info',
    userAuth,
    (_req: Request, res: Response): void => {
      sendApiSuccess(res, deps.monetizationService.getTopUpInfo());
    },
  );

  router.get(
    '/user/topup/self',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const page = Math.max(1, Number(req.query.p ?? req.query.page ?? 1) || 1);
      const pageSize = Math.min(
        100,
        Math.max(1, Number(req.query.page_size ?? req.query.size ?? 10) || 10),
      );
      const keyword =
        typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
      const data = await deps.monetizationService.listUserTopUps({
        userId: actor.userId,
        page,
        pageSize,
        keyword,
      });
      sendApiSuccess(res, data);
    },
  );

  // --- 1. Epay wallet top-up & GET/POST callback ---
  router.post(
    '/user/pay',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {amount?: unknown; payment_method?: unknown})
          : {};
      const data = await deps.monetizationService.createEpayTopUp({
        userId: actor.userId,
        userGroup: actor.group || 'default',
        rawAmount: Number(body.amount),
        paymentType:
          typeof body.payment_method === 'string'
            ? body.payment_method
            : 'alipay',
      });
      sendApiSuccess(res, data);
    },
  );

  const handleEpayTopUpNotify = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const params = extractEpayCallbackMap(req);
    if (!deps.monetizationService.verifyEpayCallback(params)) {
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
      await deps.monetizationService.completeTopUpFromGateway({
        tradeNo,
        expectedGateway: 'epay',
      });
      res.status(200).type('text/plain').send('success');
    } catch {
      res.status(400).type('text/plain').send('fail');
    }
  };

  router.get('/user/epay/notify', handleEpayTopUpNotify);
  router.post('/user/epay/notify', urlencodedParser, handleEpayTopUpNotify);

  // --- 2. Stripe wallet top-up & webhook ---
  router.post(
    '/user/stripe/pay',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              amount?: unknown;
              success_url?: unknown;
              cancel_url?: unknown;
            })
          : {};
      const data = await deps.monetizationService.createStripeTopUp({
        userId: actor.userId,
        userGroup: actor.group || 'default',
        rawAmount: Number(body.amount),
        successUrl:
          typeof body.success_url === 'string' ? body.success_url : undefined,
        cancelUrl:
          typeof body.cancel_url === 'string' ? body.cancel_url : undefined,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/stripe/webhook',
    async (req: Request, res: Response): Promise<void> => {
      const sig = req.header('stripe-signature') ?? '';
      const rawBody = readWebhookRawBody(req);
      const outcome = await deps.monetizationService.handleStripeWebhook({
        rawBody,
        signatureHeader: sig,
      });
      sendApiSuccess(res, outcome);
    },
  );

  // --- 3. Creem wallet top-up & webhook ---
  router.post(
    '/user/creem/pay',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {product_id?: unknown; productId?: unknown})
          : {};
      const productId = String(body.product_id ?? body.productId ?? '');
      const data = await deps.monetizationService.createCreemTopUp({
        userId: actor.userId,
        productId,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/creem/webhook',
    async (req: Request, res: Response): Promise<void> => {
      const sig =
        req.header('creem-signature') ?? req.header('x-creem-signature') ?? '';
      const rawBody = readWebhookRawBody(req);
      const outcome = await deps.monetizationService.handleCreemWebhook({
        rawBody,
        signatureHeader: sig,
      });
      sendApiSuccess(res, outcome);
    },
  );

  // --- 4. Waffo wallet top-up & webhook ---
  router.post(
    '/user/waffo/pay',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {amount?: unknown; pay_method_type?: unknown})
          : {};
      const data = await deps.monetizationService.createWaffoTopUp({
        userId: actor.userId,
        userGroup: actor.group || 'default',
        rawAmount: Number(body.amount),
        payMethodType:
          typeof body.pay_method_type === 'string'
            ? body.pay_method_type
            : undefined,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/waffo/webhook',
    async (req: Request, res: Response): Promise<void> => {
      const sig =
        req.header('x-signature') ?? req.header('waffo-signature') ?? '';
      const rawBody = readWebhookRawBody(req);
      const outcome = await deps.monetizationService.handleWaffoWebhook({
        rawBody,
        signatureHeader: sig,
      });
      sendApiSuccess(res, outcome);
    },
  );

  // --- 5. Waffo Pancake wallet top-up, `:env` webhook, & 5 admin catalog endpoints ---
  router.post(
    '/user/waffo-pancake/pay',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {amount?: unknown})
          : {};
      const data = await deps.monetizationService.createWaffoPancakeTopUp({
        userId: actor.userId,
        userGroup: actor.group || 'default',
        rawAmount: Number(body.amount),
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/waffo-pancake/webhook/:env',
    async (req: Request, res: Response): Promise<void> => {
      const env = String(req.params.env ?? '');
      const sig =
        req.header('x-waffo-signature') ?? req.header('x-signature') ?? '';
      const rawBody = readWebhookRawBody(req);
      const outcome = await deps.monetizationService.handleWaffoPancakeWebhook({
        env,
        rawBody,
        signatureHeader: sig,
      });
      sendApiSuccess(res, outcome);
    },
  );

  router.get(
    '/waffo-pancake/admin/stores',
    rootAuth,
    async (_req: Request, res: Response): Promise<void> => {
      const data = await deps.monetizationService.callWaffoPancakeAdminCatalog({
        method: 'GET',
        path: '/stores',
      });
      sendApiSuccess(res, data);
    },
  );

  router.get(
    '/waffo-pancake/admin/products',
    rootAuth,
    async (_req: Request, res: Response): Promise<void> => {
      const data = await deps.monetizationService.callWaffoPancakeAdminCatalog({
        method: 'GET',
        path: '/products',
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/waffo-pancake/admin/products',
    rootAuth,
    async (req: Request, res: Response): Promise<void> => {
      const data = await deps.monetizationService.callWaffoPancakeAdminCatalog({
        method: 'POST',
        path: '/products',
        body: req.body,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/waffo-pancake/admin/products/:id',
    rootAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = encodeURIComponent(String(req.params.id ?? '').trim());
      const data = await deps.monetizationService.callWaffoPancakeAdminCatalog({
        method: 'POST',
        path: `/products/${id}`,
        body: req.body,
      });
      sendApiSuccess(res, data);
    },
  );

  router.delete(
    '/waffo-pancake/admin/products/:id',
    rootAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = encodeURIComponent(String(req.params.id ?? '').trim());
      const data = await deps.monetizationService.callWaffoPancakeAdminCatalog({
        method: 'DELETE',
        path: `/products/${id}`,
      });
      sendApiSuccess(res, data);
    },
  );

  // --- Admin Top-Up Management & `ManualCompleteTopUp` ---
  router.get(
    '/topup',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const page = Math.max(1, Number(req.query.p ?? req.query.page ?? 1) || 1);
      const pageSize = Math.min(
        100,
        Math.max(1, Number(req.query.page_size ?? req.query.size ?? 10) || 10),
      );
      const keyword =
        typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
      const status =
        typeof req.query.status === 'string' ? req.query.status : undefined;
      const paymentMethod =
        typeof req.query.payment_method === 'string'
          ? req.query.payment_method
          : undefined;

      const data = await deps.monetizationService.adminListTopUps({
        page,
        pageSize,
        keyword,
        status,
        paymentMethod,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/topup/:id/complete',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const topUpId = Number(req.params.id);
      if (!Number.isSafeInteger(topUpId) || topUpId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid top-up id'));
        return;
      }
      const actor = getRequestContext(req).actor!;
      const outcome = await deps.monetizationService.manualCompleteTopUp({
        topUpId,
        adminUserId: actor.userId,
        adminUsername: actor.username ?? '',
      });
      sendApiSuccess(res, outcome);
    },
  );

  // --- Redemption Codes (self redeem + admin CRUD) ---
  router.post(
    '/user/topup',
    userAuth,
    deps.rateLimiters.critical,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {key?: unknown})
          : {};
      const key = typeof body.key === 'string' ? body.key : '';
      const outcome = await deps.monetizationService.redeemCode({
        userId: actor.userId,
        rawKey: key,
      });
      sendApiSuccess(res, outcome.quota);
    },
  );

  const handleListRedemptions: RequestHandler = async (req, res) => {
    const page = Math.max(1, Number(req.query.p ?? req.query.page ?? 1) || 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number(req.query.page_size ?? req.query.size ?? 10) || 10),
    );
    const keyword =
      typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
    const data = await deps.monetizationService.listRedemptions({
      page,
      pageSize,
      keyword,
    });
    sendApiSuccess(res, data);
  };

  router.get('/redemption', adminAuth, handleListRedemptions);
  router.get('/redemption/', adminAuth, handleListRedemptions);
  router.get(
    '/redemption/search',
    adminAuth,
    deps.rateLimiters.search,
    handleListRedemptions,
  );

  router.get(
    '/redemption/:id',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        sendApiBusinessError(res, createMessage('Invalid redemption id'));
        return;
      }
      const row = await deps.monetizationService.getRedemptionById(id);
      sendApiSuccess(res, row);
    },
  );

  const handleCreateRedemptions: RequestHandler = async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {
            name?: unknown;
            quota?: unknown;
            count?: unknown;
            expired_time?: unknown;
          })
        : {};
    const outcome = await deps.monetizationService.createRedemptionsBatch({
      creatorUserId: actor.userId,
      name: typeof body.name === 'string' ? body.name : '',
      quota: Number(body.quota ?? 0),
      count: Number(body.count ?? 1),
      expiredTime:
        body.expired_time !== undefined ? Number(body.expired_time) : 0,
    });
    sendApiSuccess(res, outcome.keys);
  };
  router.post('/redemption', adminAuth, handleCreateRedemptions);
  router.post('/redemption/', adminAuth, handleCreateRedemptions);

  router.post(
    '/redemption/batch_delete',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {ids?: unknown})
          : {};
      const ids = Array.isArray(body.ids)
        ? body.ids
            .map((n) => Number(n))
            .filter((n) => Number.isSafeInteger(n) && n > 0)
        : [];
      const deletedCount =
        await deps.monetizationService.softDeleteRedemptionsBatch(ids);
      sendApiSuccess(res, {deleted_count: deletedCount});
    },
  );

  router.post(
    '/redemption/:id',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        sendApiBusinessError(res, createMessage('Invalid redemption id'));
        return;
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              name?: string;
              quota?: number;
              status?: number;
              expired_time?: number;
            })
          : {};
      const updated = await deps.monetizationService.updateRedemption(id, body);
      sendApiSuccess(res, updated);
    },
  );

  router.delete(
    '/redemption/:id',
    adminAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        sendApiBusinessError(res, createMessage('Invalid redemption id'));
        return;
      }
      await deps.monetizationService.softDeleteRedemptionsBatch([id]);
      sendApiSuccess(res);
    },
  );

  // --- Referral reward transfer (`POST /api/user/aff_transfer`) ---
  router.post(
    '/user/aff_transfer',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {quota?: unknown})
          : {};
      const outcome = await deps.monetizationService.transferAffiliateQuota({
        userId: actor.userId,
        transferQuota: Number(body.quota ?? 0),
      });
      sendApiSuccess(res, outcome);
    },
  );

  // --- Daily check-in (`GET` & `POST /api/user/checkin`, NOT compliance-gated) ---
  router.get(
    '/user/checkin',
    userAuth,
    async (req: Request, res: Response): Promise<void> => {
      const actor = getRequestContext(req).actor!;
      const month =
        typeof req.query.month === 'string' ? req.query.month : undefined;
      const status = await deps.monetizationService.getCheckinStatus(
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
      const result = await deps.monetizationService.performDailyCheckin(
        actor.userId,
      );
      sendApiSuccess(res, result);
    },
  );

  return router;
}
