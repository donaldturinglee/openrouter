import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import {
  adminCreateUserRequestSchema,
  adminManageUserRequestSchema,
  adminUpdateUserRequestSchema,
  loginUserRequestSchema,
  registerUserRequestSchema,
  resetPasswordRequestSchema,
  updateSelfRequestSchema,
  updateUserSettingRequestSchema,
} from '../../../../api/dto/user_request.js';
import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {buildSelfUserVo} from '../../../../api/vo/user_response.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import type {PasswordTransportCrypto} from '../../../../framework/security/password_transport_crypto.js';
import {
  createMessage,
  sendApiBusinessError,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import type {RateLimiterSuite} from '../../../../framework/web/rate_limit.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import {
  AuthSessionError,
  REFRESH_COOKIE_NAME,
  clearRefreshCookies,
  parseCookiesFromHeader,
  parseRefreshTokenCookie,
  writeRefreshCookies,
  type AuthSessionService,
} from '../../service/auth_session_service.js';
import type {UserService} from '../../service/user_service.js';

function disableCacheMiddleware(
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

function setAuthNoStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

function parsePageParams(query: Request['query']): {
  page: number;
  pageSize: number;
  sortBy?: string;
  sortOrder?: string;
} {
  const rawPage = Number(query.p ?? query.page ?? 1);
  const rawSize = Number(query.page_size ?? query.ps ?? query.size ?? 10);
  const page =
    Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : 1;
  const pageSize =
    Number.isFinite(rawSize) && rawSize >= 1
      ? Math.min(100, Math.trunc(rawSize))
      : 10;
  const sortBy = typeof query.sort_by === 'string' ? query.sort_by : undefined;
  const sortOrder =
    typeof query.sort_order === 'string' ? query.sort_order : undefined;
  return {page, pageSize, sortBy, sortOrder};
}

function writeAuthControlPlaneError(
  res: Response,
  error: unknown,
  sessionCookieSecure: boolean,
  onLogError?: (message: string) => void,
): void {
  setAuthNoStore(res);
  if (error instanceof AuthSessionError) {
    if (error.clearCookie) {
      clearRefreshCookies(res, sessionCookieSecure);
    }
    res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
    return;
  }

  onLogError?.(
    `[AUTH] unexpected session error: ${error instanceof Error ? error.message : String(error)}`,
  );
  res.status(500).json({
    success: false,
    code: 'AUTH_INTERNAL_ERROR',
    message: 'Internal Server Error',
  });
}

/**
 * Mounts unauthenticated POST user routes (`register`, `login`, `reset`) BEFORE `standardJsonParser`
 * so `AnonymousRequestBodyLimit` (`512 KB` -> `413`) runs prior to JSON buffering.
 */
export function createAnonymousUserPostRouter(deps: {
  userService: UserService;
  rateLimiters: RateLimiterSuite;
  turnstileMiddleware: RequestHandler;
  anonymousBodyLimitMiddleware: RequestHandler;
  jsonBodyParser: RequestHandler;
  sessionCookieSecure: boolean;
  onLogError?: (message: string) => void;
}): Router {
  const router = Router();

  router.post(
    '/user/reset',
    deps.rateLimiters.critical,
    deps.anonymousBodyLimitMiddleware,
    deps.jsonBodyParser,
    async (req, res) => {
      const parsed = resetPasswordRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      const generatedPassword = await deps.userService.resetPasswordWithToken(
        parsed.data,
      );
      sendApiSuccess(res, generatedPassword);
    },
  );

  router.post(
    '/user/register',
    deps.rateLimiters.critical,
    deps.anonymousBodyLimitMiddleware,
    deps.jsonBodyParser,
    deps.turnstileMiddleware,
    async (req, res) => {
      const parsed = registerUserRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      await deps.userService.registerUser(parsed.data);
      sendApiSuccess(res);
    },
  );

  router.post(
    '/user/login',
    deps.rateLimiters.critical,
    disableCacheMiddleware,
    deps.anonymousBodyLimitMiddleware,
    deps.jsonBodyParser,
    deps.turnstileMiddleware,
    async (req, res) => {
      const parsed = loginUserRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      const ctx = getRequestContext(req);
      try {
        const loginOutcome = await deps.userService.loginUser({
          dto: parsed.data,
          ip: ctx.clientIp || req.ip || '',
          userAgent: req.header('user-agent') ?? '',
        });

        setAuthNoStore(res);
        if ('mfa_required' in loginOutcome) {
          sendApiSuccess(res, loginOutcome);
          return;
        }

        writeRefreshCookies(res, {
          refreshToken: loginOutcome.refreshCookieValue,
          sessionExpiresAtSeconds: loginOutcome.sessionExpiresAt,
          secure: deps.sessionCookieSecure,
        });

        sendApiSuccess(res, {
          access_token: loginOutcome.accessToken,
          token_type: 'Bearer',
          access_expires_at: loginOutcome.accessExpiresAt,
          session: loginOutcome.session,
          user: buildSelfUserVo(loginOutcome.user),
        });
      } catch (error) {
        if (error instanceof AuthSessionError) {
          writeAuthControlPlaneError(
            res,
            error,
            deps.sessionCookieSecure,
            deps.onLogError,
          );
          return;
        }
        throw error;
      }
    },
  );

  return router;
}

/**
 * Mounts all remaining Phase 1 verification, session control-plane, self-profile,
 * session management, group catalog, and admin `/api/user/*` endpoints.
 */
export function createUserAndSessionRouter(deps: {
  userService: UserService;
  authSession: AuthSessionService;
  passwordCrypto: PasswordTransportCrypto;
  resolveActor: RequestActorResolver;
  rateLimiters: RateLimiterSuite;
  turnstileMiddleware: RequestHandler;
  originGuardMiddleware: RequestHandler;
  sessionCookieSecure: boolean;
  onLogError?: (message: string) => void;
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

  const requireBrowserSession: RequestHandler = (req, res, next) => {
    const actor = getRequestContext(req).actor;
    if (!actor?.sessionId || actor.isPat) {
      res.status(403).json({
        success: false,
        code: 'AUTH_SESSION_REQUIRED',
        message: 'a dashboard login session is required',
      });
      return;
    }
    next();
  };

  // --- Email verification & password reset request ---
  router.get(
    '/verification',
    deps.rateLimiters.emailVerification,
    deps.turnstileMiddleware,
    async (req, res) => {
      const email = typeof req.query.email === 'string' ? req.query.email : '';
      await deps.userService.sendRegistrationVerificationCode(
        email,
        getRequestContext(req).acceptLanguage,
      );
      sendApiSuccess(res);
    },
  );

  router.get(
    '/reset_password',
    deps.rateLimiters.critical,
    deps.turnstileMiddleware,
    async (req, res) => {
      const email = typeof req.query.email === 'string' ? req.query.email : '';
      await deps.userService.sendPasswordResetLink(
        email,
        getRequestContext(req).acceptLanguage,
      );
      sendApiSuccess(res);
    },
  );

  // --- Login encryption public key ---
  router.get(
    '/user/login/encryption-key',
    disableCacheMiddleware,
    (_req, res) => {
      try {
        const info = deps.passwordCrypto.getPublicKeyInfo();
        sendApiSuccess(res, info);
      } catch {
        sendApiBusinessError(
          res,
          createMessage('Database error, please contact the administrator'),
        );
      }
    },
  );

  // --- Refresh & Logout control plane ---
  router.post(
    '/user/auth/refresh',
    deps.originGuardMiddleware,
    deps.rateLimiters.critical,
    disableCacheMiddleware,
    async (req, res) => {
      const cookies = parseCookiesFromHeader(req.header('cookie'));
      const rawRefresh = cookies[REFRESH_COOKIE_NAME];
      const expectedSid = req.header('x-auth-session');
      const ctx = getRequestContext(req);

      try {
        const bundle = await deps.authSession.refreshLoginSession({
          rawRefreshCookie: rawRefresh,
          expectedSidHeader: expectedSid,
          ip: ctx.clientIp || req.ip || '',
          userAgent: req.header('user-agent') ?? '',
        });

        setAuthNoStore(res);
        writeRefreshCookies(res, {
          refreshToken: bundle.refreshCookieValue,
          sessionExpiresAtSeconds: bundle.sessionExpiresAt,
          secure: deps.sessionCookieSecure,
        });

        sendApiSuccess(res, {
          access_token: bundle.accessToken,
          token_type: 'Bearer',
          access_expires_at: bundle.accessExpiresAt,
          session: bundle.session,
          user: buildSelfUserVo(bundle.user),
        });
      } catch (error) {
        writeAuthControlPlaneError(
          res,
          error,
          deps.sessionCookieSecure,
          deps.onLogError,
        );
      }
    },
  );

  router.post(
    '/user/auth/logout',
    deps.originGuardMiddleware,
    deps.rateLimiters.critical,
    disableCacheMiddleware,
    async (req, res) => {
      const cookies = parseCookiesFromHeader(req.header('cookie'));
      const rawRefresh = cookies[REFRESH_COOKIE_NAME];
      const expectedSid = req.header('x-auth-session');

      try {
        const result = await deps.authSession.logoutSession({
          rawAuthorizationHeader: req.header('authorization'),
          rawRefreshCookie: rawRefresh,
          expectedSidHeader: expectedSid,
        });

        setAuthNoStore(res);
        if (result.cookieCleared) {
          clearRefreshCookies(res, deps.sessionCookieSecure);
        }

        if (result.includeData) {
          sendApiSuccess(res, {
            revoked_sid: result.revokedSid,
            cookie_cleared: result.cookieCleared,
          });
        } else {
          sendApiSuccess(res);
        }
      } catch (error) {
        writeAuthControlPlaneError(
          res,
          error,
          deps.sessionCookieSecure,
          deps.onLogError,
        );
      }
    },
  );

  // --- Group catalogs ---
  router.get('/user/groups', (_req, res) => {
    sendApiSuccess(res, deps.userService.resolveConfiguredGroups());
  });

  router.get(
    '/user/self/groups',
    disableCacheMiddleware,
    userAuth,
    async (req, res, next) => {
      try {
        const actor = getRequestContext(req).actor!;
        const groups = await deps.userService.resolveUserSelfGroups(
          actor.userId,
        );
        sendApiSuccess(res, groups);
      } catch (error) {
        next(error);
      }
    },
  );

  const handleAdminGroups: RequestHandler = (_req, res) => {
    sendApiSuccess(
      res,
      Object.keys(deps.userService.resolveConfiguredGroups()),
    );
  };
  router.get('/group', adminAuth, handleAdminGroups);
  router.get('/group/', adminAuth, handleAdminGroups);

  // --- Active browser session management ---
  router.get(
    '/user/sessions',
    disableCacheMiddleware,
    userAuth,
    requireBrowserSession,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const sessions = await deps.authSession.listSessions({
        userId: actor.userId,
        userAuthVersion: actor.authVersion ?? 1,
        currentSid: actor.sessionId!,
      });
      sendApiSuccess(res, sessions);
    },
  );

  router.post(
    '/user/sessions/revoke-others',
    disableCacheMiddleware,
    userAuth,
    requireBrowserSession,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const revokedCount = await deps.authSession.revokeOtherSessions(
        actor.userId,
        actor.sessionId!,
        'user_revoked_others',
      );
      sendApiSuccess(res, {revoked_count: revokedCount});
    },
  );

  router.delete(
    '/user/sessions/:sid',
    disableCacheMiddleware,
    userAuth,
    requireBrowserSession,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const targetSid = String(req.params.sid ?? '').trim();
      if (!targetSid) {
        res.status(400).json({
          success: false,
          code: 'AUTH_SESSION_ID_REQUIRED',
          message: 'session id is required',
        });
        return;
      }

      const revoked = await deps.authSession.revokeSessionBySid(
        actor.userId,
        targetSid,
        'user_revoked',
      );
      if (!revoked) {
        res.status(404).json({
          success: false,
          code: 'AUTH_SESSION_NOT_FOUND',
          message: 'session not found',
        });
        return;
      }

      const cookies = parseCookiesFromHeader(req.header('cookie'));
      const parsedCookie = parseRefreshTokenCookie(
        cookies[REFRESH_COOKIE_NAME],
      );
      if (parsedCookie && parsedCookie.sid === targetSid) {
        clearRefreshCookies(res, deps.sessionCookieSecure);
      }

      sendApiSuccess(res, {
        revoked_sid: targetSid,
        current: targetSid === actor.sessionId,
      });
    },
  );

  // --- Self profile, password change, settings, aff code, and self-deletion ---
  router.get(
    '/user/self',
    disableCacheMiddleware,
    userAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const selfVo = await deps.userService.getSelf(actor.userId);
      sendApiSuccess(res, selfVo);
    },
  );

  router.post(
    '/user/self',
    disableCacheMiddleware,
    userAuth,
    deps.rateLimiters.critical,
    async (req, res) => {
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const parsed = updateSelfRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }

      const ctx = getRequestContext(req);
      const secProof = req.header('x-security-proof');
      const outcome = await deps.userService.updateSelf({
        actor: ctx.actor!,
        dto: parsed.data,
        rawBody,
        acceptLanguageHeader: ctx.acceptLanguage,
        ...(secProof !== undefined ? {securityProofHeader: secProof} : {}),
      });

      if (outcome.kind === 'setting_updated') {
        sendApiSuccess(res, null, createMessage('Update successful'));
        return;
      }
      if (outcome.kind === 'password_changed') {
        setAuthNoStore(res);
        sendApiSuccess(res, {
          ...(outcome.accessToken !== undefined
            ? {
                access_token: outcome.accessToken,
                token_type: 'Bearer',
                access_expires_at: outcome.accessExpiresAt,
                session: outcome.session,
              }
            : {}),
          has_password: true,
          notification_warning: outcome.notificationWarning,
        });
        return;
      }
      sendApiSuccess(res);
    },
  );

  router.post(
    '/user/setting',
    disableCacheMiddleware,
    userAuth,
    async (req, res) => {
      const parsed = updateUserSettingRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendApiBusinessError(res, createMessage('Invalid parameters'));
        return;
      }
      const actor = getRequestContext(req).actor!;
      await deps.userService.updateUserSetting(actor, parsed.data);
      sendApiSuccess(res, null, createMessage('Settings updated'));
    },
  );

  router.delete(
    '/user/self',
    disableCacheMiddleware,
    userAuth,
    async (req, res) => {
      setAuthNoStore(res);
      const actor = getRequestContext(req).actor!;
      await deps.userService.deleteSelf(actor);
      clearRefreshCookies(res, deps.sessionCookieSecure);
      sendApiSuccess(res, {});
    },
  );

  router.get(
    '/user/aff',
    disableCacheMiddleware,
    userAuth,
    async (req, res) => {
      const actor = getRequestContext(req).actor!;
      const code = await deps.userService.getSelfAffCode(actor.userId);
      sendApiSuccess(res, code);
    },
  );

  // --- Admin `/api/user/*` CRUD ---
  const handleAdminListUsers: RequestHandler = async (req, res) => {
    const pageInfo = parsePageParams(req.query);
    const data = await deps.userService.adminListUsers(pageInfo);
    sendApiSuccess(res, data);
  };
  router.get('/user', adminAuth, handleAdminListUsers);
  router.get('/user/', adminAuth, handleAdminListUsers);

  router.get(
    '/user/search',
    adminAuth,
    deps.rateLimiters.search,
    async (req, res) => {
      const pageInfo = parsePageParams(req.query);
      const keyword =
        typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
      const group =
        typeof req.query.group === 'string' ? req.query.group : undefined;
      const role =
        typeof req.query.role === 'string' && req.query.role.trim() !== ''
          ? Number(req.query.role)
          : undefined;
      const status =
        typeof req.query.status === 'string' && req.query.status.trim() !== ''
          ? Number(req.query.status)
          : undefined;

      const data = await deps.userService.adminSearchUsers({
        ...pageInfo,
        keyword,
        group,
        role,
        status,
      });
      sendApiSuccess(res, data);
    },
  );

  router.post('/user/manage', adminAuth, async (req, res) => {
    const parsed = adminManageUserRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const ctx = getRequestContext(req);
    const actor = ctx.actor!;
    const result = await deps.userService.adminManageUser(
      actor.role,
      parsed.data,
      {
        userId: actor.userId,
        username: actor.username ?? '',
        ip: ctx.clientIp || req.ip || '',
      },
    );
    if (result) {
      sendApiSuccess(res, result);
    } else {
      sendApiSuccess(res);
    }
  });

  router.post('/user/:id/quota', adminAuth, async (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {
            mode?: unknown;
            value?: unknown;
            quota?: unknown;
            remark?: unknown;
          })
        : {};
    const mode =
      body.mode === 'add' ||
      body.mode === 'subtract' ||
      body.mode === 'override'
        ? body.mode
        : 'add';
    const rawValue =
      body.value !== undefined ? Number(body.value) : Number(body.quota);
    const ctx = getRequestContext(req);
    const actor = ctx.actor!;
    const result = await deps.userService.adminAdjustUserQuota({
      myRole: actor.role,
      targetId,
      modeRaw: mode,
      valueRaw: rawValue,
      ...(typeof body.remark === 'string' ? {remark: body.remark} : {}),
      operator: {
        userId: actor.userId,
        username: actor.username ?? '',
        ip: ctx.clientIp || req.ip || '',
      },
    });
    sendApiSuccess(res, result);
  });

  const handleAdminCreateUser: RequestHandler = async (req, res) => {
    const parsed = adminCreateUserRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const actor = getRequestContext(req).actor!;
    await deps.userService.adminCreateUser(actor.role, parsed.data);
    sendApiSuccess(res);
  };
  router.post('/user', adminAuth, handleAdminCreateUser);
  router.post('/user/', adminAuth, handleAdminCreateUser);

  router.get('/user/:id', adminAuth, async (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const actor = getRequestContext(req).actor!;
    const userVo = await deps.userService.adminGetUser(actor.role, targetId);
    sendApiSuccess(res, userVo);
  });

  router.post('/user/:id', adminAuth, async (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const parsed = adminUpdateUserRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const actor = getRequestContext(req).actor!;
    await deps.userService.adminUpdateUser(actor.role, targetId, parsed.data);
    sendApiSuccess(res);
  });

  router.delete('/user/:id', adminAuth, async (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      sendApiBusinessError(res, createMessage('Invalid parameters'));
      return;
    }
    const actor = getRequestContext(req).actor!;
    await deps.userService.adminHardDeleteUser(actor.role, targetId);
    sendApiSuccess(res);
  });

  return router;
}
