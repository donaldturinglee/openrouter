import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {buildSelfUserVo} from '../../../../api/vo/user_response.js';
import {
  type AuthenticatedActor,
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
import type {
  AuditLogService,
  AuditQueryFilter,
} from '../../service/audit_log_service.js';
import {
  writeRefreshCookies,
  type IssuedAuthBundle,
} from '../../service/auth_session_service.js';
import type {
  AuthzAndPatService,
  UserRbacOverrideEntry,
} from '../../service/authz_pat_service.js';
import {
  SECURITY_VERIFICATION_SCOPES,
  type MfaPasskeyVerifyService,
} from '../../service/mfa_passkey_verify_service.js';
import type {
  OAuthFlowIntent,
  OauthCallbackOutcome,
  OauthFederationService,
  UpsertCustomOauthProviderInput,
} from '../../service/oauth_federation_service.js';

function noStoreMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private, max-age=0',
  );
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
}

function parsePositiveInt(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) {
    return fallback;
  }
  return Math.trunc(num);
}

function parseAuditFilter(query: Request['query']): AuditQueryFilter {
  return {
    page: parsePositiveInt(query.p ?? query.page, 1),
    pageSize: Math.min(
      100,
      parsePositiveInt(query.page_size ?? query.ps ?? query.size, 20),
    ),
    ...(typeof query.category === 'string' && query.category
      ? {category: query.category}
      : {}),
    ...(typeof query.action === 'string' && query.action
      ? {action: query.action}
      : {}),
    ...(typeof query.status === 'string' && query.status
      ? {status: query.status}
      : {}),
    ...(typeof query.keyword === 'string' && query.keyword
      ? {keyword: query.keyword}
      : {}),
    ...(query.actor_user_id !== undefined && Number(query.actor_user_id) > 0
      ? {actorUserId: Math.trunc(Number(query.actor_user_id))}
      : {}),
    ...(query.target_user_id !== undefined && Number(query.target_user_id) > 0
      ? {targetUserId: Math.trunc(Number(query.target_user_id))}
      : {}),
    ...(query.start_timestamp !== undefined && Number(query.start_timestamp) > 0
      ? {startTimestamp: Math.trunc(Number(query.start_timestamp))}
      : {}),
    ...(query.end_timestamp !== undefined && Number(query.end_timestamp) > 0
      ? {endTimestamp: Math.trunc(Number(query.end_timestamp))}
      : {}),
  };
}

function writeIssuedBundleResponse(
  res: Response,
  bundle: IssuedAuthBundle,
  sessionCookieSecure: boolean,
  extra?: Record<string, unknown>,
): void {
  res.setHeader('Cache-Control', 'no-store');
  writeRefreshCookies(res, {
    refreshToken: bundle.refreshCookieValue,
    sessionExpiresAtSeconds: bundle.sessionExpiresAt,
    secure: sessionCookieSecure,
  });
  sendApiSuccess(res, {
    access_token: bundle.accessToken,
    token_type: 'Bearer',
    access_expires_at: bundle.accessExpiresAt,
    session: bundle.session,
    user: buildSelfUserVo(bundle.user),
    ...extra,
  });
}

function writeOauthOutcomeResponse(
  res: Response,
  outcome: OauthCallbackOutcome,
  sessionCookieSecure: boolean,
): void {
  if (outcome.kind === 'login_success') {
    writeIssuedBundleResponse(res, outcome.bundle, sessionCookieSecure, {
      intent: 'login',
      redirect_path: outcome.redirectPath,
    });
    return;
  }
  if (outcome.kind === 'mfa_required') {
    res.setHeader('Cache-Control', 'no-store');
    sendApiSuccess(res, outcome.challenge);
    return;
  }
  if (outcome.kind === 'bound') {
    sendApiSuccess(res, {
      intent: 'bind',
      provider: outcome.provider,
      external_id: outcome.externalId,
    });
    return;
  }
  sendApiSuccess(res, {
    intent: 'verify',
    provider: outcome.provider,
    oauth_verify_token: outcome.oauth_verify_token,
  });
}

async function tryResolveOptionalActor(
  req: Request,
  resolveActor: RequestActorResolver,
): Promise<AuthenticatedActor | undefined> {
  const existing = getRequestContext(req).actor;
  if (existing) {
    return existing;
  }
  const outcome = await resolveActor(req);
  if (!outcome) {
    return undefined;
  }
  if ('kind' in outcome) {
    return outcome.kind === 'authenticated' ? outcome.actor : undefined;
  }
  return outcome;
}

/**
 * Registers all Phase 8 enterprise security console endpoints (`GET`, `POST`, `DELETE` only — Rule 6):
 * - Unified `X-Security-Proof` (`GET /api/verify/methods`, `POST /api/verify`)
 * - TOTP 2FA & Backup Codes (`/api/user/2fa/*`, `DELETE /api/user/:id/2fa`)
 * - WebAuthn / Passkeys & Multi-RPID Domain Lock (`/api/user/login/*`, `/api/user/passkey/*`, `/api/option/passkey/domains`)
 * - Authenticated Email Binding & Change (`/api/oauth/email/bind*`)
 * - Federated OAuth/OIDC, Telegram (`410 Gone` legacy routes), WeChat, Custom Providers (`/api/oauth/*`, `/api/custom-oauth-provider/*`)
 * - Scoped `nap_` PATs & RBAC (`/api/user/access_tokens*`, `/api/authz/catalog`, `/api/user/:id/permissions`)
 * - Permanent Separate Audit Logs (`GET /api/audit`, `GET /api/audit/self`)
 */
export function createSecurityRouter(deps: {
  mfaPasskeyService: MfaPasskeyVerifyService;
  oauthService: OauthFederationService;
  authzPatService: AuthzAndPatService;
  auditLogService: AuditLogService;
  resolveActor: RequestActorResolver;
  rateLimiters: RateLimiterSuite;
  sessionCookieSecure: boolean;
  onEmailCodeDelivered?: (delivery: {
    target: 'new' | 'old';
    email: string;
    code: string;
  }) => void;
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

  const requireBrowserSession: RequestHandler = (req, res, next) => {
    const actor = getRequestContext(req).actor;
    if (!actor || actor.isPat || !actor.sessionId) {
      res.status(403).json({
        success: false,
        code: 'AUTH_SESSION_REQUIRED',
        message: 'A browser login session is required for this endpoint',
      });
      return;
    }
    next();
  };

  // ==========================================================================
  // 1. Unified `X-Security-Proof` Step-Up (`GET /api/verify/methods`, `POST /api/verify`)
  // ==========================================================================

  router.get(
    '/verify/methods',
    noStoreMiddleware,
    userAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const scope = typeof req.query.scope === 'string' ? req.query.scope : '';
      const data = await deps.mfaPasskeyService.getAllowedVerifyMethods({
        actor,
        scope,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/verify',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              scope?: unknown;
              method?: unknown;
              code?: unknown;
              password?: unknown;
              passkey_flow_token?: unknown;
              passkey_assertion?: unknown;
              oauth_verify_token?: unknown;
              context?: unknown;
            })
          : {};
      const context =
        body.context &&
        typeof body.context === 'object' &&
        !Array.isArray(body.context)
          ? (body.context as Record<string, unknown>)
          : undefined;

      const issued = await deps.mfaPasskeyService.issueSecurityProof({
        actor,
        scope: typeof body.scope === 'string' ? body.scope : '',
        method: typeof body.method === 'string' ? body.method : '',
        credential: {
          ...(typeof body.code === 'string' ? {code: body.code} : {}),
          ...(typeof body.password === 'string'
            ? {password: body.password}
            : {}),
          ...(typeof body.passkey_flow_token === 'string'
            ? {passkeyFlowToken: body.passkey_flow_token}
            : {}),
          ...(body.passkey_assertion &&
          typeof body.passkey_assertion === 'object'
            ? {
                passkeyAssertion: body.passkey_assertion as Record<
                  string,
                  unknown
                >,
              }
            : {}),
          ...(typeof body.oauth_verify_token === 'string'
            ? {oauthVerifyToken: body.oauth_verify_token}
            : {}),
        },
        ...(context !== undefined ? {context} : {}),
      });
      sendApiSuccess(res, issued);
    },
  );

  // ==========================================================================
  // 2. TOTP 2FA & Backup Codes (`ROADMAP.md:338`)
  // ==========================================================================

  router.get(
    '/user/2fa/status',
    noStoreMiddleware,
    userAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const data = await deps.mfaPasskeyService.getTwoFaStatus(actor.userId);
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/2fa/setup',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const consumedProof = await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope: SECURITY_VERIFICATION_SCOPES.TWO_FA_SETUP,
      });
      const data = await deps.mfaPasskeyService.setupTwoFa({
        actor,
        consumedProof,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/2fa/enable',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {flow_token?: unknown; code?: unknown})
          : {};
      const data = await deps.mfaPasskeyService.enableTwoFa({
        actor,
        flowToken: typeof body.flow_token === 'string' ? body.flow_token : '',
        code: typeof body.code === 'string' ? body.code : '',
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: '2fa.enabled',
        targetUserId: actor.userId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/2fa/disable',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope: SECURITY_VERIFICATION_SCOPES.TWO_FA_DISABLE,
      });
      const data = await deps.mfaPasskeyService.disableTwoFa(actor);
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: '2fa.disabled',
        targetUserId: actor.userId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/2fa/backup_codes',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope:
          SECURITY_VERIFICATION_SCOPES.TWO_FA_BACKUP_CODES_REGENERATE,
      });
      const data = await deps.mfaPasskeyService.regenerateBackupCodes(actor);
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: '2fa.backup_codes_regenerated',
        targetUserId: actor.userId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res, data);
    },
  );

  router.get(
    '/user/2fa/stats',
    noStoreMiddleware,
    adminAuth,
    async (_req, res) => {
      const data = await deps.mfaPasskeyService.getTwoFaStats();
      sendApiSuccess(res, data);
    },
  );

  router.delete(
    '/user/:id/2fa',
    noStoreMiddleware,
    adminAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const targetUserId = Number(req.params.id);
      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user ID'));
        return;
      }
      await deps.mfaPasskeyService.adminResetUserTwoFa({
        actorRole: actor.role,
        targetUserId,
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'admin.user.2fa_reset',
        targetUserId,
        targetType: 'user',
        targetId: targetUserId,
        status: 'success',
        statusCode: 200,
        metadata: {admin_only: true},
      });
      sendApiSuccess(res);
    },
  );

  // ==========================================================================
  // 3. WebAuthn / Passkeys & Second-Factor Login (`ROADMAP.md:339-340`)
  // ==========================================================================

  const handleSecondFactorLogin: RequestHandler = async (req, res) => {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {
            flow_token?: unknown;
            method?: unknown;
            code?: unknown;
            passkey_flow_token?: unknown;
            passkey_assertion?: unknown;
          })
        : {};
    const methodRaw =
      typeof body.method === 'string' ? body.method.trim() : 'totp';
    const method: 'totp' | 'backup_code' | 'passkey' =
      methodRaw === 'passkey'
        ? 'passkey'
        : methodRaw === 'backup_code'
          ? 'backup_code'
          : 'totp';

    const ctx = getRequestContext(req);
    const bundle = await deps.mfaPasskeyService.completeSecondFactorLogin({
      loginFlowToken:
        typeof body.flow_token === 'string' ? body.flow_token : '',
      method,
      ...(typeof body.code === 'string' ? {code: body.code} : {}),
      ...(typeof body.passkey_flow_token === 'string'
        ? {passkeyFlowToken: body.passkey_flow_token}
        : {}),
      ...(body.passkey_assertion && typeof body.passkey_assertion === 'object'
        ? {
            passkeyAssertion: body.passkey_assertion as Record<string, unknown>,
          }
        : {}),
      ip: ctx.clientIp || req.ip || '',
      userAgent: req.header('user-agent') ?? '',
    });
    writeIssuedBundleResponse(res, bundle, deps.sessionCookieSecure);
  };

  router.post(
    '/user/login/verify',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    handleSecondFactorLogin,
  );
  router.post(
    '/user/login/2fa',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    handleSecondFactorLogin,
  );

  const handlePasskeyLoginBegin: RequestHandler = async (_req, res) => {
    const data = await deps.mfaPasskeyService.beginDiscoverablePasskeyLogin();
    sendApiSuccess(res, data);
  };
  router.post(
    '/user/login/passkey/begin',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    handlePasskeyLoginBegin,
  );
  router.post(
    '/user/passkey/login/begin',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    handlePasskeyLoginBegin,
  );

  const handlePasskeyLoginFinish: RequestHandler = async (req, res) => {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {flow_token?: unknown; assertion?: unknown})
        : {};
    const ctx = getRequestContext(req);
    const bundle = await deps.mfaPasskeyService.finishDiscoverablePasskeyLogin({
      flowToken: typeof body.flow_token === 'string' ? body.flow_token : '',
      assertion:
        body.assertion && typeof body.assertion === 'object'
          ? (body.assertion as Record<string, unknown>)
          : {},
      ip: ctx.clientIp || req.ip || '',
      userAgent: req.header('user-agent') ?? '',
    });
    writeIssuedBundleResponse(res, bundle, deps.sessionCookieSecure);
  };
  router.post(
    '/user/login/passkey/finish',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    handlePasskeyLoginFinish,
  );
  router.post(
    '/user/passkey/login/finish',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    handlePasskeyLoginFinish,
  );

  router.post(
    '/user/passkey/register/begin',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope: SECURITY_VERIFICATION_SCOPES.PASSKEY_REGISTER,
      });
      const data = await deps.mfaPasskeyService.beginPasskeyRegistration(actor);
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/passkey/register/finish',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              flow_token?: unknown;
              credential?: unknown;
              display_name?: unknown;
            })
          : {};
      const data = await deps.mfaPasskeyService.finishPasskeyRegistration({
        actor,
        flowToken: typeof body.flow_token === 'string' ? body.flow_token : '',
        credential:
          body.credential && typeof body.credential === 'object'
            ? (body.credential as Record<string, unknown>)
            : {},
        ...(typeof body.display_name === 'string'
          ? {displayName: body.display_name}
          : {}),
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'passkey.registered',
        targetUserId: actor.userId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/passkey/verify/begin',
    noStoreMiddleware,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = await tryResolveOptionalActor(req, deps.resolveActor);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {login_flow_token?: unknown})
          : {};
      const loginFlowToken =
        typeof body.login_flow_token === 'string' ? body.login_flow_token : '';
      if (!actor && !loginFlowToken) {
        res.status(401).json({
          success: false,
          message: 'Authentication or login_flow_token required',
        });
        return;
      }
      const data = await deps.mfaPasskeyService.beginPasskeyVerifyAssertion({
        ...(actor ? {actor} : {}),
        ...(loginFlowToken ? {loginFlowToken} : {}),
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/passkey/verify/finish',
    noStoreMiddleware,
    deps.rateLimiters.critical,
    async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              login_flow_token?: unknown;
              passkey_flow_token?: unknown;
              assertion?: unknown;
            })
          : {};
      const ctx = getRequestContext(req);
      const bundle = await deps.mfaPasskeyService.completeSecondFactorLogin({
        loginFlowToken:
          typeof body.login_flow_token === 'string'
            ? body.login_flow_token
            : '',
        method: 'passkey',
        passkeyFlowToken:
          typeof body.passkey_flow_token === 'string'
            ? body.passkey_flow_token
            : '',
        passkeyAssertion:
          body.assertion && typeof body.assertion === 'object'
            ? (body.assertion as Record<string, unknown>)
            : {},
        ip: ctx.clientIp || req.ip || '',
        userAgent: req.header('user-agent') ?? '',
      });
      writeIssuedBundleResponse(res, bundle, deps.sessionCookieSecure);
    },
  );

  router.get('/user/passkey', noStoreMiddleware, userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const data = await deps.mfaPasskeyService.getUserPasskeyStatus(
      actor.userId,
    );
    sendApiSuccess(res, data);
  });

  router.delete(
    '/user/passkey',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope: SECURITY_VERIFICATION_SCOPES.PASSKEY_DELETE,
      });
      const data = await deps.mfaPasskeyService.deleteSelfPasskey(actor);
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'passkey.deleted',
        targetUserId: actor.userId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res, data);
    },
  );

  router.delete(
    '/user/:id/reset_passkey',
    noStoreMiddleware,
    adminAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const targetUserId = Number(req.params.id);
      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user ID'));
        return;
      }
      await deps.mfaPasskeyService.adminResetUserPasskey({
        actorRole: actor.role,
        targetUserId,
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'admin.user.passkey_reset',
        targetUserId,
        targetType: 'user',
        targetId: targetUserId,
        status: 'success',
        statusCode: 200,
        metadata: {admin_only: true},
      });
      sendApiSuccess(res);
    },
  );

  router.get(
    '/option/passkey/domains',
    noStoreMiddleware,
    rootAuth,
    (_req, res) => {
      sendApiSuccess(
        res,
        deps.mfaPasskeyService.getEffectivePasskeyDomainConfig(),
      );
    },
  );

  router.post(
    '/option/passkey/domains',
    noStoreMiddleware,
    rootAuth,
    async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              server_address?: string;
              rp_id?: string;
              legacy_rp_ids?: string[];
              origins?: string[];
              preview?: boolean;
              removal_confirmation?: string;
            })
          : {};
      const data = await deps.mfaPasskeyService.updatePasskeyDomains(body);
      if (!data.preview) {
        await deps.auditLogService.recordFromRequest(req, {
          category: 'security',
          action: 'option.passkey_domains.updated',
          targetType: 'option',
          targetId: 'passkey.rp_id',
          status: 'success',
          statusCode: 200,
          metadata: {
            effective_rp_id: data.effective_rp_id,
            legacy_rp_ids: data.legacy_rp_ids,
            removed_count: data.removed_count,
          },
        });
      }
      sendApiSuccess(res, data);
    },
  );

  // ==========================================================================
  // 4. Authenticated Email Binding & Change (`ROADMAP.md:342`)
  // ==========================================================================

  router.post(
    '/oauth/email/bind/start',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.emailVerification,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {email?: unknown})
          : {};
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const consumedProof = await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope: SECURITY_VERIFICATION_SCOPES.ACCOUNT_BINDING_BIND,
        expectedContext: {email: email.toLowerCase()},
      });
      const data = await deps.mfaPasskeyService.startEmailBinding({
        actor,
        newEmail: email,
        consumedProof,
        ...(deps.onEmailCodeDelivered
          ? {onDeliverCode: deps.onEmailCodeDelivered}
          : {}),
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/oauth/email/bind/resend',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.emailVerification,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {flow_token?: unknown})
          : {};
      const data = await deps.mfaPasskeyService.resendEmailBindingCode({
        actor,
        flowToken: typeof body.flow_token === 'string' ? body.flow_token : '',
        ...(deps.onEmailCodeDelivered
          ? {onDeliverCode: deps.onEmailCodeDelivered}
          : {}),
      });
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/oauth/email/bind',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              flow_token?: unknown;
              code?: unknown;
              new_code?: unknown;
              old_code?: unknown;
            })
          : {};
      const newCode =
        typeof body.new_code === 'string'
          ? body.new_code
          : typeof body.code === 'string'
            ? body.code
            : '';
      const data = await deps.mfaPasskeyService.confirmEmailBinding({
        actor,
        flowToken: typeof body.flow_token === 'string' ? body.flow_token : '',
        newCode,
        ...(typeof body.old_code === 'string' ? {oldCode: body.old_code} : {}),
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'account.email_bound',
        targetUserId: actor.userId,
        status: 'success',
        statusCode: 200,
        metadata: {email: data.email},
      });
      sendApiSuccess(res, data);
    },
  );

  // ==========================================================================
  // 5. Federated Login, Telegram (`410 Gone`), WeChat, & Custom OAuth/OIDC
  // ==========================================================================

  // Exact 3 legacy unsigned Telegram widget routes MUST return `410 Gone` (`ROADMAP.md:349, 367`)!
  const legacyTelegramGoneHandler: RequestHandler = (_req, res) => {
    res.status(410).json({
      success: false,
      code: 'TELEGRAM_LEGACY_WIDGET_GONE',
      message:
        'Legacy unsigned Telegram widget login/bind has been permanently removed; use OIDC /api/oauth/state + /api/oauth/telegram',
    });
  };
  router.get('/oauth/telegram/login', legacyTelegramGoneHandler);
  router.post('/oauth/telegram/bind/start', legacyTelegramGoneHandler);
  router.get('/oauth/telegram/bind/:flow_token', legacyTelegramGoneHandler);

  // Separate WeChat protocol (`GET /api/oauth/wechat`, `POST /api/oauth/wechat/bind`, `ROADMAP.md:350`)
  router.get(
    '/oauth/wechat',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    async (req, res) => {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const ctx = getRequestContext(req);
      const outcome = await deps.oauthService.loginWithWeChat({
        code,
        ip: ctx.clientIp || req.ip || '',
        userAgent: req.header('user-agent') ?? '',
      });
      writeOauthOutcomeResponse(res, outcome, deps.sessionCookieSecure);
    },
  );

  router.post(
    '/oauth/wechat/bind',
    noStoreMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {code?: unknown})
          : {};
      const code =
        typeof body.code === 'string'
          ? body.code
          : typeof req.query.code === 'string'
            ? req.query.code
            : '';
      const data = await deps.oauthService.bindWeChatToUser({actor, code});
      sendApiSuccess(res, data);
    },
  );

  // Public list of enabled custom OAuth providers
  router.get('/oauth/providers', async (_req, res) => {
    const list = await deps.oauthService.listCustomProviders(false);
    sendApiSuccess(
      res,
      list.map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        icon: p.icon,
      })),
    );
  });

  // Unified OAuth state machine (`POST /api/oauth/state`)
  router.post(
    '/oauth/state',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    async (req, res) => {
      const actor = await tryResolveOptionalActor(req, deps.resolveActor);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {
              provider?: unknown;
              intent?: unknown;
              redirect?: unknown;
            })
          : {};
      const intent = (
        typeof body.intent === 'string' ? body.intent.trim() : 'login'
      ) as OAuthFlowIntent;
      const data = await deps.oauthService.createOauthState({
        provider: typeof body.provider === 'string' ? body.provider : '',
        intent,
        ...(actor ? {actor} : {}),
        ...(typeof body.redirect === 'string'
          ? {redirectPath: body.redirect}
          : {}),
      });
      sendApiSuccess(res, data);
    },
  );

  // Unified OAuth callback (`GET /api/oauth/:provider`)
  router.get(
    '/oauth/:provider',
    deps.rateLimiters.critical,
    noStoreMiddleware,
    async (req, res) => {
      const actor = await tryResolveOptionalActor(req, deps.resolveActor);
      const ctx = getRequestContext(req);
      const outcome = await deps.oauthService.handleOauthCallback({
        provider: String(req.params.provider ?? ''),
        code: typeof req.query.code === 'string' ? req.query.code : '',
        state: typeof req.query.state === 'string' ? req.query.state : '',
        ...(actor ? {actor} : {}),
        ip: ctx.clientIp || req.ip || '',
        userAgent: req.header('user-agent') ?? '',
      });
      writeOauthOutcomeResponse(res, outcome, deps.sessionCookieSecure);
    },
  );

  // Custom OAuth/OIDC provider admin CRUD (`/api/custom-oauth-provider/*`)
  const handleListCustomProviders: RequestHandler = async (_req, res) => {
    const data = await deps.oauthService.listCustomProviders(true);
    sendApiSuccess(res, data);
  };
  router.get('/custom-oauth-provider', rootAuth, handleListCustomProviders);
  router.get('/custom-oauth-provider/', rootAuth, handleListCustomProviders);

  router.post(
    '/custom-oauth-provider/discovery',
    rootAuth,
    async (req, res) => {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {well_known?: unknown; issuer?: unknown})
          : {};
      const url =
        typeof body.well_known === 'string' && body.well_known.trim()
          ? body.well_known
          : typeof body.issuer === 'string'
            ? body.issuer
            : '';
      const data = await deps.oauthService.discoverOidcEndpoints(url);
      sendApiSuccess(res, data);
    },
  );

  const handleCreateCustomProvider: RequestHandler = async (req, res) => {
    const created = await deps.oauthService.createCustomProvider(
      (req.body ?? {}) as UpsertCustomOauthProviderInput,
    );
    sendApiSuccess(res, created);
  };
  router.post('/custom-oauth-provider', rootAuth, handleCreateCustomProvider);
  router.post('/custom-oauth-provider/', rootAuth, handleCreateCustomProvider);

  router.post('/custom-oauth-provider/:id', rootAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      sendApiBusinessError(res, createMessage('Invalid provider ID'));
      return;
    }
    const updated = await deps.oauthService.updateCustomProvider(
      id,
      (req.body ?? {}) as UpsertCustomOauthProviderInput,
    );
    sendApiSuccess(res, updated);
  });

  router.delete('/custom-oauth-provider/:id', rootAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      sendApiBusinessError(res, createMessage('Invalid provider ID'));
      return;
    }
    await deps.oauthService.deleteCustomProvider(id);
    sendApiSuccess(res);
  });

  // Self & admin OAuth binding management
  router.get(
    '/user/oauth/bindings',
    noStoreMiddleware,
    userAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const data = await deps.oauthService.listUserBindings(actor.userId);
      sendApiSuccess(res, data);
    },
  );

  router.delete(
    '/user/oauth/bindings/:provider_id',
    noStoreMiddleware,
    userAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const rawParam = String(req.params.provider_id ?? '').trim();

      if (req.header('x-security-proof')) {
        await deps.mfaPasskeyService.consumeSecurityProof({
          rawProofHeader: req.header('x-security-proof'),
          actor,
          expectedScope: SECURITY_VERIFICATION_SCOPES.ACCOUNT_BINDING_UNBIND,
        });
      }

      if (/^\d+$/.test(rawParam)) {
        await deps.oauthService.unbindCustomOauthProvider({
          targetUserId: actor.userId,
          providerId: Number(rawParam),
          enforceAntiLockout: true,
          actor,
        });
      } else {
        await deps.oauthService.unbindBuiltinIdentity({
          targetUserId: actor.userId,
          bindingType: rawParam,
          enforceAntiLockout: true,
        });
      }

      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'account.oauth_unbound',
        targetUserId: actor.userId,
        targetId: rawParam,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res);
    },
  );

  router.get(
    '/user/:id/oauth/bindings',
    noStoreMiddleware,
    adminAuth,
    async (req, res) => {
      const targetId = Number(req.params.id);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user ID'));
        return;
      }
      const data = await deps.oauthService.listUserBindings(targetId);
      sendApiSuccess(res, data);
    },
  );

  router.delete(
    '/user/:id/bindings/:binding_type',
    noStoreMiddleware,
    adminAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const targetId = Number(req.params.id);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user ID'));
        return;
      }
      const bindingType = String(req.params.binding_type ?? '');
      await deps.oauthService.unbindBuiltinIdentity({
        targetUserId: targetId,
        bindingType,
        enforceAntiLockout: false, // Admin cleanup skips anti-lockout (`ROADMAP.md:351`)!
        actorRole: actor.role,
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'admin.user.binding_removed',
        targetUserId: targetId,
        targetType: 'binding',
        targetId: bindingType,
        status: 'success',
        statusCode: 200,
        metadata: {admin_only: true},
      });
      sendApiSuccess(res);
    },
  );

  router.delete(
    '/user/:id/oauth/bindings/:provider_id',
    noStoreMiddleware,
    adminAuth,
    async (req, res) => {
      const targetId = Number(req.params.id);
      const providerId = Number(req.params.provider_id);
      if (
        !Number.isSafeInteger(targetId) ||
        targetId <= 0 ||
        !Number.isSafeInteger(providerId) ||
        providerId <= 0
      ) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      await deps.oauthService.unbindCustomOauthProvider({
        targetUserId: targetId,
        providerId,
        enforceAntiLockout: false, // Admin cleanup skips anti-lockout (`ROADMAP.md:351`)!
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'admin.user.custom_oauth_removed',
        targetUserId: targetId,
        targetType: 'custom_oauth_binding',
        targetId: providerId,
        status: 'success',
        statusCode: 200,
        metadata: {admin_only: true},
      });
      sendApiSuccess(res);
    },
  );

  // ==========================================================================
  // 6. Personal Access Tokens (`nap_`) & RBAC (`ROADMAP.md:353-355`)
  // ==========================================================================

  router.get(
    '/user/access_tokens/catalog',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const data = await deps.authzPatService.getGrantablePatCatalogForUser({
        userId: actor.userId,
        role: actor.role,
      });
      sendApiSuccess(res, data);
    },
  );

  router.get(
    '/user/access_tokens/scopes',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    (_req, res) => {
      sendApiSuccess(
        res,
        deps.authzPatService.getFlatUnfilteredScopesDictionary(),
      );
    },
  );

  const handleListPats: RequestHandler = async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const items = await deps.authzPatService.listUserPats(actor.userId);
    sendApiSuccess(res, items);
  };
  router.get(
    '/user/access_tokens',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    handleListPats,
  );
  router.get(
    '/user/access_tokens/',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    handleListPats,
  );

  const handleCreatePat: RequestHandler = async (req, res) => {
    const actor = getRequestContext(req).actor!;
    if (req.header('x-security-proof')) {
      await deps.mfaPasskeyService.consumeSecurityProof({
        rawProofHeader: req.header('x-security-proof'),
        actor,
        expectedScope: SECURITY_VERIFICATION_SCOPES.ACCESS_TOKEN_CREATE,
      });
    }
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {
            name?: unknown;
            scopes?: unknown;
            expires_at?: unknown;
          })
        : {};
    const created = await deps.authzPatService.createUserPat({
      user: {userId: actor.userId, role: actor.role},
      name: typeof body.name === 'string' ? body.name : '',
      scopes: body.scopes,
      expiresAt: body.expires_at,
    });
    await deps.auditLogService.recordFromRequest(req, {
      category: 'security',
      action: 'access_token.created',
      targetUserId: actor.userId,
      targetType: 'user_access_token',
      targetId: created.item.id,
      status: 'success',
      statusCode: 200,
      metadata: {
        name: created.item.name,
        token_hint: created.item.token_hint,
        scopes: created.item.scopes,
      },
    });
    sendApiSuccess(res, created);
  };
  router.post(
    '/user/access_tokens',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    handleCreatePat,
  );
  router.post(
    '/user/access_tokens/',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    handleCreatePat,
  );

  router.post(
    '/user/access_tokens/:id',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const patId = Number(req.params.id);
      if (!Number.isSafeInteger(patId) || patId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid token ID'));
        return;
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {name?: unknown; scopes?: unknown})
          : {};

      const existing = await deps.authzPatService.getOwnedPat(
        actor.userId,
        patId,
      );
      const scopesChanging = deps.authzPatService.patUpdateChangesScopes(
        existing,
        body.scopes,
      );

      // Renaming needs NO step-up; changing scopes strictly requires `access_token.update` step-up (`ROADMAP.md:354`)!
      if (scopesChanging) {
        await deps.mfaPasskeyService.consumeSecurityProof({
          rawProofHeader: req.header('x-security-proof'),
          actor,
          expectedScope: SECURITY_VERIFICATION_SCOPES.ACCESS_TOKEN_UPDATE,
          expectedContext: {pat_id: patId},
        });
      }

      const updated = await deps.authzPatService.updateUserPat({
        user: {userId: actor.userId, role: actor.role},
        patId,
        ...(typeof body.name === 'string' ? {name: body.name} : {}),
        ...(body.scopes !== undefined ? {scopes: body.scopes} : {}),
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: scopesChanging
          ? 'access_token.scopes_updated'
          : 'access_token.renamed',
        targetUserId: actor.userId,
        targetType: 'user_access_token',
        targetId: patId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res, updated);
    },
  );

  router.delete(
    '/user/access_tokens/:id',
    noStoreMiddleware,
    userAuth,
    requireBrowserSession,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const patId = Number(req.params.id);
      if (!Number.isSafeInteger(patId) || patId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid token ID'));
        return;
      }
      if (req.header('x-security-proof')) {
        await deps.mfaPasskeyService.consumeSecurityProof({
          rawProofHeader: req.header('x-security-proof'),
          actor,
          expectedScope: SECURITY_VERIFICATION_SCOPES.ACCESS_TOKEN_DELETE,
        });
      }
      await deps.authzPatService.deleteUserPat(actor.userId, patId);
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'access_token.deleted',
        targetUserId: actor.userId,
        targetType: 'user_access_token',
        targetId: patId,
        status: 'success',
        statusCode: 200,
      });
      sendApiSuccess(res);
    },
  );

  // RBAC catalog & per-user admin permission overrides
  router.get(
    '/authz/catalog',
    noStoreMiddleware,
    adminAuth,
    async (_req, res) => {
      sendApiSuccess(res, await deps.authzPatService.getAuthzCatalog());
    },
  );

  router.get(
    '/user/:id/permissions',
    noStoreMiddleware,
    adminAuth,
    async (req, res) => {
      const targetUserId = Number(req.params.id);
      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user ID'));
        return;
      }
      const data =
        await deps.authzPatService.getUserRbacPermissions(targetUserId);
      sendApiSuccess(res, data);
    },
  );

  router.post(
    '/user/:id/permissions',
    noStoreMiddleware,
    rootAuth,
    async (req, res) => {
      const targetUserId = Number(req.params.id);
      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        sendApiBusinessError(res, createMessage('Invalid user ID'));
        return;
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as {overrides?: unknown})
          : {};
      const overrides = Array.isArray(body.overrides)
        ? (body.overrides as UserRbacOverrideEntry[])
        : [];
      const data = await deps.authzPatService.setUserRbacPermissions({
        targetUserId,
        overrides,
      });
      await deps.auditLogService.recordFromRequest(req, {
        category: 'security',
        action: 'authz.user_permissions.updated',
        targetUserId,
        targetType: 'user_rbac',
        targetId: targetUserId,
        status: 'success',
        statusCode: 200,
        metadata: {
          admin_only: true,
          overrides: data.overrides,
        },
      });
      sendApiSuccess(res, data);
    },
  );

  // ==========================================================================
  // 7. Separate Permanent Audit Logs (`GET /api/audit`, `GET /api/audit/self`)
  // ==========================================================================

  router.get(
    '/audit',
    noStoreMiddleware,
    adminAuth,
    deps.authzPatService.createRequirePermissionMiddleware(
      deps.resolveActor,
      'audit',
      'read',
    ),
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const filter = parseAuditFilter(req.query);
      const data = await deps.auditLogService.listAdminAuditLogs({
        callerRole: actor.role,
        filter,
      });
      sendApiSuccess(res, data);
    },
  );

  router.get('/audit/self', noStoreMiddleware, userAuth, async (req, res) => {
    const actor = getRequestContext(req).actor!;
    const filter = parseAuditFilter(req.query);
    const data = await deps.auditLogService.listSelfAuditLogs({
      userId: actor.userId,
      callerRole: actor.role,
      filter,
    });
    sendApiSuccess(res, data);
  });

  return router;
}
