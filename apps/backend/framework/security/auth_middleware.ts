import * as crypto from 'node:crypto';
import type {NextFunction, Request, RequestHandler, Response} from 'express';
import {SignJWT, jwtVerify} from 'jose';

import {USER_ROLE} from '../../api/enums/user_role.js';
import {USER_STATUS} from '../../api/enums/user_status.js';
import {createMessage, sendConsoleStatusError} from '../web/envelopes.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../web/request_context.js';

/** Identity of an authenticated console actor attached to a request. */
export interface AuthenticatedActor {
  readonly userId: number;
  readonly role: number;
  readonly status: number;
  readonly sessionId?: string;
  readonly language?: string;
}

/** Pluggable actor resolver so Phase 1 can attach live user/session cache verification. */
export type RequestActorResolver = (
  req: Request,
) => Promise<AuthenticatedActor | undefined>;

/** Derives a purpose-isolated HMAC signing key from SESSION_SECRET. */
export function deriveAuthSigningKey(
  sessionSecret: string,
  purpose:
    | 'access'
    | 'refresh'
    | 'refresh-rotate'
    | 'security_proof'
    | 'verification-context',
): Uint8Array {
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`openrouter/auth/${purpose}/v1`)
    .digest();
}

/** Issues a short-lived HS256 console access token for authenticated sessions and integration tests. */
export async function issueAccessToken(
  sessionSecret: string,
  claims: {
    userId: number;
    role: number;
    status?: number;
    sessionId?: string;
    ttlSeconds?: number;
  },
): Promise<string> {
  const key = deriveAuthSigningKey(sessionSecret, 'access');
  const now = Math.floor(Date.now() / 1000);
  const ttl = claims.ttlSeconds ?? 900;
  return new SignJWT({
    role: claims.role,
    status: claims.status ?? USER_STATUS.ENABLED,
    sid: claims.sessionId ?? 'session-0',
    token_use: 'access',
  })
    .setProtectedHeader({alg: 'HS256'})
    .setSubject(String(claims.userId))
    .setIssuer('openrouter')
    .setAudience('openrouter-console')
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(key);
}

/** Creates the default JWT-based actor resolver using the purpose-isolated access signing key. */
export function createDefaultActorResolver(
  sessionSecret: string,
): RequestActorResolver {
  const key = deriveAuthSigningKey(sessionSecret, 'access');

  return async (req: Request): Promise<AuthenticatedActor | undefined> => {
    const authHeader = req.header('authorization')?.trim() ?? '';
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      return undefined;
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      return undefined;
    }

    try {
      const {payload} = await jwtVerify(token, key, {
        issuer: 'openrouter',
        audience: 'openrouter-console',
      });
      if (payload.token_use !== 'access') {
        return undefined;
      }
      const userId = Number(payload.sub);
      const role = Number(payload.role ?? USER_ROLE.GUEST);
      const status = Number(payload.status ?? USER_STATUS.ENABLED);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        return undefined;
      }
      return {
        userId,
        role,
        status,
        sessionId: typeof payload.sid === 'string' ? payload.sid : undefined,
      };
    } catch {
      return undefined;
    }
  };
}

/** Builds a role-enforcing Express middleware (`UserAuth`, `AdminAuth`, `RootAuth`). */
export function createRoleAuthMiddleware(
  minRole: number,
  resolveActor: RequestActorResolver,
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const existing = getRequestContext(req).actor;
    const actor = existing ?? (await resolveActor(req));
    if (!actor) {
      const hasAuthHeader = Boolean(req.header('authorization')?.trim());
      const message = hasAuthHeader
        ? createMessage('Unauthorized, invalid access token')
        : createMessage(
            'Unauthorized, not logged in and no access token provided',
          );
      sendConsoleStatusError(res, 401, message, {
        code: hasAuthHeader ? 'AUTH_UNAUTHORIZED' : 'AUTH_TOKEN_EXPIRED',
      });
      return;
    }

    if (actor.status !== USER_STATUS.ENABLED) {
      sendConsoleStatusError(res, 401, createMessage('User has been banned'), {
        code: 'AUTH_USER_DISABLED',
      });
      return;
    }

    updateRequestContext(req, {
      actor,
      userId: actor.userId,
      userRole: actor.role,
      ...(actor.language
        ? {userSettingLoaded: true, userSettingLanguage: actor.language}
        : {}),
    });

    if (actor.role < minRole) {
      sendConsoleStatusError(
        res,
        403,
        createMessage('Unauthorized, insufficient privileges'),
        {code: 'AUTH_INSUFFICIENT_PRIVILEGE'},
      );
      return;
    }

    next();
  };
}
