import * as crypto from 'node:crypto';
import type {NextFunction, Request, RequestHandler, Response} from 'express';
import {SignJWT, decodeJwt, errors as joseErrors, jwtVerify} from 'jose';

import {USER_ROLE} from '../../api/enums/user_role.js';
import {USER_STATUS} from '../../api/enums/user_status.js';
import {createMessage, sendConsoleStatusError} from '../web/envelopes.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../web/request_context.js';

/** Console `Auth-Version` compatibility header emitted on authenticated console responses. */
export const CONSOLE_AUTH_VERSION_HEADER = '864b7076dbcd0a3c01b5520316720ebf';

/** JWT issuer for internal console tokens. */
export const INTERNAL_JWT_ISSUER = 'openrouter';

/** JWT audience for internal console tokens. */
export const INTERNAL_JWT_AUDIENCE = 'openrouter-console';

/** Default 15-minute access JWT lifetime in seconds. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/** Purpose domains strictly isolated when deriving HMAC keys from `SESSION_SECRET`. */
export type AuthSigningKeyPurpose =
  | 'access'
  | 'refresh'
  | 'refresh-rotate'
  | 'security_proof'
  | 'verification-context';

/** Identity of an authenticated console actor attached to a request. */
export interface AuthenticatedActor {
  readonly userId: number;
  readonly username?: string;
  readonly role: number;
  readonly status: number;
  readonly group?: string;
  readonly email?: string;
  readonly setting?: string;
  readonly sessionId?: string;
  readonly authVersion?: number;
  readonly sessionVersion?: number;
  readonly language?: string;
  readonly isPat?: boolean;
  readonly patId?: number;
  readonly patScopes?: readonly string[];
}

/** Structured result when resolving a request's actor so specific auth error codes propagate cleanly. */
export type ActorResolutionOutcome =
  | {readonly kind: 'authenticated'; readonly actor: AuthenticatedActor}
  | {readonly kind: 'anonymous'}
  | {
      readonly kind: 'rejected';
      readonly statusCode: number;
      readonly code: string;
      readonly message: string;
    };

/** Pluggable actor resolver returning either an `AuthenticatedActor`, `undefined`, or a detailed `ActorResolutionOutcome`. */
export type RequestActorResolver = (
  req: Request,
) => Promise<AuthenticatedActor | ActorResolutionOutcome | undefined>;

/** Verified claims carried inside an internal HS256 console access JWT (`role`/`status`/`group` never trusted). */
export interface VerifiedAccessTokenClaims {
  readonly userId: number;
  readonly sid: string;
  readonly uv: number;
  readonly sv: number;
  readonly jti: string;
  readonly exp: number;
}

/** Outcome of pre-signature inspection + HS256 verification of an `Authorization` header. */
export type ParsedAccessTokenResult =
  | {readonly kind: 'none'}
  | {readonly kind: 'external'; readonly rawToken: string}
  | {readonly kind: 'expired'}
  | {readonly kind: 'invalid_internal'}
  | {readonly kind: 'valid'; readonly claims: VerifiedAccessTokenClaims};

/** Derives a purpose-isolated HMAC signing key from `SESSION_SECRET`. */
export function deriveAuthSigningKey(
  sessionSecret: string,
  purpose: AuthSigningKeyPurpose,
): Uint8Array {
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`openrouter/auth/${purpose}/v1`)
    .digest();
}

/** Extracts a single token from `Authorization: Bearer <token>` or bare `<token>`. */
export function extractAuthorizationToken(
  rawHeader: string | undefined,
): string | undefined {
  const trimmed = rawHeader?.trim() ?? '';
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.toLowerCase().startsWith('bearer ')) {
    const bearer = trimmed.slice(7).trim();
    return bearer && !/\s/.test(bearer) ? bearer : undefined;
  }
  if (!/\s/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function isInternalJwtPayload(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return false;
  }
  try {
    const decoded = decodeJwt(token);
    const audMatches = Array.isArray(decoded.aud)
      ? decoded.aud.includes(INTERNAL_JWT_AUDIENCE)
      : decoded.aud === INTERNAL_JWT_AUDIENCE;
    const tokenUse = decoded.token_use;
    return (
      decoded.iss === INTERNAL_JWT_ISSUER &&
      audMatches &&
      (tokenUse === 'access' || tokenUse === 'security_proof')
    );
  } catch {
    return false;
  }
}

/**
 * Issues a 15-minute HS256 access JWT carrying `sub`, `sid`, `uv`, `sv`, and `jti`
 * (never embedding or trusting `role`, `status`, or `group` permissions).
 */
export async function issueAccessToken(
  sessionSecret: string,
  claims: {
    userId: number;
    sessionId?: string;
    userAuthVersion?: number;
    sessionVersion?: number;
    ttlSeconds?: number;
    nowSeconds?: number;
  },
): Promise<string> {
  const key = deriveAuthSigningKey(sessionSecret, 'access');
  const now = claims.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = claims.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
  const sid = claims.sessionId ?? 'session-0';
  const uv = claims.userAuthVersion ?? 1;
  const sv = claims.sessionVersion ?? 1;

  return new SignJWT({
    sid,
    uv,
    sv,
    token_use: 'access',
  })
    .setProtectedHeader({alg: 'HS256'})
    .setSubject(String(claims.userId))
    .setJti(crypto.randomUUID())
    .setIssuer(INTERNAL_JWT_ISSUER)
    .setAudience(INTERNAL_JWT_AUDIENCE)
    .setIssuedAt(now)
    .setNotBefore(now - 5)
    .setExpirationTime(now + ttl)
    .sign(key);
}

/**
 * Inspects `iss`/`aud`/`token_use` BEFORE signature verification so an invalid or expired
 * internal JWT never falls through to PAT or API-key authentication, then verifies HS256 claims.
 */
export async function parseConsoleAccessToken(
  sessionSecret: string,
  rawAuthorizationHeader: string | undefined,
  nowSeconds?: number,
): Promise<ParsedAccessTokenResult> {
  const trimmedHeader = rawAuthorizationHeader?.trim() ?? '';
  if (!trimmedHeader) {
    return {kind: 'none'};
  }
  const token = extractAuthorizationToken(trimmedHeader);
  if (!token) {
    return {kind: 'invalid_internal'};
  }

  const looksInternal = isInternalJwtPayload(token);
  if (!looksInternal) {
    return {kind: 'external', rawToken: token};
  }

  const key = deriveAuthSigningKey(sessionSecret, 'access');
  try {
    const {payload, protectedHeader} = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      issuer: INTERNAL_JWT_ISSUER,
      audience: INTERNAL_JWT_AUDIENCE,
      clockTolerance: 5,
      ...(nowSeconds !== undefined
        ? {currentDate: new Date(nowSeconds * 1000)}
        : {}),
    });

    if (
      protectedHeader.alg !== 'HS256' ||
      payload.token_use !== 'access' ||
      typeof payload.sid !== 'string' ||
      payload.sid.trim() === '' ||
      typeof payload.jti !== 'string' ||
      payload.jti.trim() === '' ||
      typeof payload.iat !== 'number' ||
      typeof payload.nbf !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return {kind: 'invalid_internal'};
    }

    const userId = Number(payload.sub);
    const uv = Number(payload.uv);
    const sv = Number(payload.sv);
    if (
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !Number.isSafeInteger(uv) ||
      uv <= 0 ||
      !Number.isSafeInteger(sv) ||
      sv <= 0
    ) {
      return {kind: 'invalid_internal'};
    }

    return {
      kind: 'valid',
      claims: {
        userId,
        sid: payload.sid,
        uv,
        sv,
        jti: payload.jti,
        exp: payload.exp,
      },
    };
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      return {kind: 'expired'};
    }
    return {kind: 'invalid_internal'};
  }
}

/**
 * Fallback stateless actor resolver for unit tests without a database; production `createApp`
 * wires the live `AuthSessionService.createActorResolver()` checking `user_sessions` and `user:<id>`.
 */
export function createDefaultActorResolver(
  sessionSecret: string,
): RequestActorResolver {
  return async (req: Request): Promise<ActorResolutionOutcome> => {
    const parsed = await parseConsoleAccessToken(
      sessionSecret,
      req.header('authorization'),
    );
    if (parsed.kind === 'none') {
      return {kind: 'anonymous'};
    }
    if (parsed.kind === 'expired') {
      return {
        kind: 'rejected',
        statusCode: 401,
        code: 'AUTH_TOKEN_EXPIRED',
        message: 'Unauthorized, access token has expired',
      };
    }
    if (parsed.kind !== 'valid') {
      return {
        kind: 'rejected',
        statusCode: 401,
        code: 'AUTH_UNAUTHORIZED',
        message: 'Unauthorized, invalid access token',
      };
    }
    return {
      kind: 'authenticated',
      actor: {
        userId: parsed.claims.userId,
        role: USER_ROLE.GUEST,
        status: USER_STATUS.ENABLED,
        sessionId: parsed.claims.sid,
        authVersion: parsed.claims.uv,
        sessionVersion: parsed.claims.sv,
      },
    };
  };
}

function isValidRoleValue(role: number): boolean {
  return (
    role === USER_ROLE.GUEST ||
    role === USER_ROLE.COMMON ||
    role === USER_ROLE.ADMIN ||
    role === USER_ROLE.ROOT
  );
}

function normalizeResolution(
  resolved: AuthenticatedActor | ActorResolutionOutcome | undefined,
  hasAuthHeader: boolean,
): ActorResolutionOutcome {
  if (!resolved) {
    return hasAuthHeader
      ? {
          kind: 'rejected',
          statusCode: 401,
          code: 'AUTH_UNAUTHORIZED',
          message: 'Unauthorized, invalid access token',
        }
      : {kind: 'anonymous'};
  }
  if ('kind' in resolved) {
    return resolved;
  }
  return {kind: 'authenticated', actor: resolved};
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
    const hasAuthHeader = Boolean(req.header('authorization')?.trim());

    const outcome: ActorResolutionOutcome = existing
      ? {kind: 'authenticated', actor: existing}
      : normalizeResolution(await resolveActor(req), hasAuthHeader);

    if (outcome.kind === 'anonymous') {
      sendConsoleStatusError(
        res,
        401,
        createMessage(
          'Unauthorized, not logged in and no access token provided',
        ),
        {code: 'AUTH_TOKEN_EXPIRED'},
      );
      return;
    }

    if (outcome.kind === 'rejected') {
      sendConsoleStatusError(
        res,
        outcome.statusCode,
        createMessage(outcome.message),
        {
          code: outcome.code,
        },
      );
      return;
    }

    const {actor} = outcome;
    if (actor.status !== USER_STATUS.ENABLED) {
      sendConsoleStatusError(res, 401, createMessage('User has been banned'), {
        code: 'AUTH_USER_DISABLED',
      });
      return;
    }

    if (
      (actor.username !== undefined && actor.username.trim() === '') ||
      !isValidRoleValue(actor.role)
    ) {
      sendConsoleStatusError(
        res,
        401,
        createMessage('Unauthorized, invalid user info'),
        {code: 'AUTH_USER_INVALID'},
      );
      return;
    }

    updateRequestContext(req, {
      actor,
      userId: actor.userId,
      userRole: actor.role,
      ...(actor.language !== undefined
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

    res.setHeader('Auth-Version', CONSOLE_AUTH_VERSION_HEADER);
    next();
  };
}
