import * as crypto from 'node:crypto';
import type {Request, Response} from 'express';

import {USER_STATUS} from '../../../api/enums/user_status.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  deriveAuthSigningKey,
  issueAccessToken,
  parseConsoleAccessToken,
  type ActorResolutionOutcome,
  type RequestActorResolver,
} from '../../../framework/security/auth_middleware.js';
import type {AppConfig} from '../../../infrastructure/configuration/application.js';
import type {UserRow} from '../domain/user.js';
import type {UserSessionRow} from '../domain/user_session.js';
import {
  findUserById,
  generateRandomAlphanumeric,
} from '../repository/user_repository.js';
import {
  advanceUserSessionVersion,
  casRotateUserSessionRefresh,
  countActiveSessionsForUser,
  countIssuedSessionsInWindow,
  findActiveOtherUserSessions,
  findAllActiveUserSessions,
  findUserSessionBySid,
  findUserSessionBySidAndUser,
  insertUserSession,
  listActiveUserSessions,
  markAllUserSessionsRevoked,
  markOtherUserSessionsRevoked,
  markUserSessionRevoked,
  markUserSessionRevokedByRefreshHash,
  truncateUtf8Bytes,
} from '../repository/user_session_repository.js';
import {
  UserAuthCachePendingError,
  UserSessionInactiveError,
  type AuthCacheManager,
  type CachedSessionSnapshot,
} from './auth_cache_service.js';

/** HttpOnly refresh-token cookie name (`Path=/api/user/auth; SameSite=Strict`). */
export const REFRESH_COOKIE_NAME = 'openrouter_refresh';

/** Credential-free hint cookie name (`Path=/; HttpOnly=false; SameSite=Strict`). */
export const SESSION_HINT_COOKIE_NAME = 'openrouter_has_session';

/** Absolute 30-day browser session lifetime in seconds (never extended by rotation). */
export const LOGIN_SESSION_TTL_SECONDS = 30 * 24 * 3600;

/** 30-second concurrent refresh replay grace window in seconds. */
export const REFRESH_REPLAY_WINDOW_SECONDS = 30;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Public session view returned in auth bundles and `GET /api/user/sessions`. */
export interface LoginSessionView {
  readonly sid: string;
  readonly current: boolean;
  readonly login_method: string;
  readonly ip: string;
  readonly user_agent: string;
  readonly created_at: number;
  readonly last_active_at: number;
  readonly expires_at: number;
}

/** Issued access + session bundle returned on login and refresh. */
export interface IssuedAuthBundle {
  readonly accessToken: string;
  readonly accessExpiresAt: number;
  readonly refreshCookieValue: string;
  readonly session: LoginSessionView;
  readonly sessionExpiresAt: number;
  readonly user: UserRow;
}

/** Typed control-plane error mapping directly to `new-api` HTTP status codes and `AUTH_*` error codes. */
export class AuthSessionError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly clearCookie: boolean;

  constructor(params: {
    statusCode: number;
    code: string;
    message: string;
    clearCookie?: boolean;
  }) {
    super(params.message);
    this.name = 'AuthSessionError';
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.clearCookie = params.clearCookie ?? false;
  }
}

/** Parses cookies from a raw `Cookie` request header without requiring external middleware. */
export function parseCookiesFromHeader(
  cookieHeader: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const rawName = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!rawName) {
      continue;
    }
    try {
      result[rawName] = decodeURIComponent(rawValue);
    } catch {
      result[rawName] = rawValue;
    }
  }
  return result;
}

/** Parses `<sid>.<secret>` refresh token and validates that `<sid>` is a canonical UUID. */
export function parseRefreshTokenCookie(
  raw: string | undefined,
): {sid: string; secret: string} | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  const dotIndex = trimmed.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== trimmed.lastIndexOf('.')) {
    return undefined;
  }
  const sid = trimmed.slice(0, dotIndex);
  const secret = trimmed.slice(dotIndex + 1);
  if (!UUID_REGEX.test(sid) || secret.length < 32 || secret.length > 128) {
    return undefined;
  }
  return {sid, secret};
}

/** Computes `HMAC(authSigningKey("refresh"), secret)` in lowercase hex. */
export function hashRefreshSecret(
  sessionSecret: string,
  secret: string,
): string {
  const key = deriveAuthSigningKey(sessionSecret, 'refresh');
  return crypto.createHmac('sha256', key).update(secret, 'utf8').digest('hex');
}

/**
 * Derives the deterministic successor refresh secret (`64` lowercase hex chars):
 * `HMAC(authSigningKey("refresh-rotate"), sid + "." + currentSecret)`.
 */
export function deriveNextRefreshSecret(
  sessionSecret: string,
  sid: string,
  currentSecret: string,
): string {
  const key = deriveAuthSigningKey(sessionSecret, 'refresh-rotate');
  return crypto
    .createHmac('sha256', key)
    .update(`${sid}.${currentSecret}`, 'utf8')
    .digest('hex');
}

function timingSafeHexEquals(a: string, b: string): boolean {
  const trimmedA = a.trim();
  const trimmedB = b.trim();
  if (trimmedA.length !== 64 || trimmedB.length !== 64) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(trimmedA, 'utf8'),
    Buffer.from(trimmedB, 'utf8'),
  );
}

/** Writes `openrouter_refresh` and `openrouter_has_session=1` in lockstep using remaining `expiresAt`. */
export function writeRefreshCookies(
  res: Response,
  params: {
    refreshToken: string;
    sessionExpiresAtSeconds: number;
    secure: boolean;
    nowMs?: number;
  },
): void {
  const nowMs = params.nowMs ?? Date.now();
  const expiresDate = new Date(params.sessionExpiresAtSeconds * 1000);
  const maxAgeSeconds = Math.max(
    1,
    Math.floor((expiresDate.getTime() - nowMs) / 1000),
  );

  res.cookie(REFRESH_COOKIE_NAME, params.refreshToken, {
    path: '/api/user/auth',
    httpOnly: true,
    sameSite: 'strict',
    secure: params.secure,
    expires: expiresDate,
    maxAge: maxAgeSeconds * 1000,
  });

  res.cookie(SESSION_HINT_COOKIE_NAME, '1', {
    path: '/',
    httpOnly: false,
    sameSite: 'strict',
    secure: params.secure,
    expires: expiresDate,
    maxAge: maxAgeSeconds * 1000,
  });
}

/** Clears both `openrouter_refresh` and `openrouter_has_session` cookies in lockstep. */
export function clearRefreshCookies(res: Response, secure: boolean): void {
  const expiredDate = new Date(1000);
  res.cookie(REFRESH_COOKIE_NAME, '', {
    path: '/api/user/auth',
    httpOnly: true,
    sameSite: 'strict',
    secure,
    expires: expiredDate,
    maxAge: 0,
  });
  res.cookie(SESSION_HINT_COOKIE_NAME, '', {
    path: '/',
    httpOnly: false,
    sameSite: 'strict',
    secure,
    expires: expiredDate,
    maxAge: 0,
  });
}

function toLoginSessionView(
  row:
    | Pick<
        UserSessionRow,
        | 'sid'
        | 'loginMethod'
        | 'ip'
        | 'userAgent'
        | 'createdAt'
        | 'lastActiveAt'
        | 'expiresAt'
      >
    | CachedSessionSnapshot,
  current: boolean,
): LoginSessionView {
  return {
    sid: row.sid,
    current,
    login_method: row.loginMethod,
    ip: row.ip,
    user_agent: row.userAgent,
    created_at: row.createdAt,
    last_active_at: row.lastActiveAt,
    expires_at: row.expiresAt,
  };
}

/**
 * Implements the server-side session control plane: session issuance limits,
 * deterministic refresh rotation, reuse detection + Valkey tombstones, `X-Auth-Session` checks,
 * and live `RequestActorResolver` validation.
 */
export class AuthSessionService {
  private readonly db: DatabaseClient;
  private readonly authCache: AuthCacheManager;
  private readonly config: Pick<
    AppConfig,
    | 'sessionSecret'
    | 'sessionCookieSecure'
    | 'userSessionActiveLimit'
    | 'userSessionIssuanceLimit'
    | 'userSessionIssuanceWindowSeconds'
  >;
  private readonly nowSeconds: () => number;

  constructor(deps: {
    db: DatabaseClient;
    authCache: AuthCacheManager;
    config: Pick<
      AppConfig,
      | 'sessionSecret'
      | 'sessionCookieSecure'
      | 'userSessionActiveLimit'
      | 'userSessionIssuanceLimit'
      | 'userSessionIssuanceWindowSeconds'
    >;
    nowSeconds?: () => number;
  }) {
    this.db = deps.db;
    this.authCache = deps.authCache;
    this.config = deps.config;
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Creates the production `RequestActorResolver` that validates internal HS256 JWTs
   * against live `GetUserSessionCached(sid)` and `GetUserCache(userId)`.
   */
  createActorResolver(): RequestActorResolver {
    return async (req: Request): Promise<ActorResolutionOutcome> => {
      const now = this.nowSeconds();
      const parsed = await parseConsoleAccessToken(
        this.config.sessionSecret,
        req.header('authorization'),
        now,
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
        // Both 'invalid_internal' and unknown 'external' (until Phase 8 PATs) fail closed with 401.
        return {
          kind: 'rejected',
          statusCode: 401,
          code: 'AUTH_UNAUTHORIZED',
          message: 'Unauthorized, invalid access token',
        };
      }

      const {claims} = parsed;

      try {
        const session = await this.authCache.getUserSessionCached(claims.sid);
        if (
          !session ||
          session.userId !== claims.userId ||
          session.status !== 'active' ||
          session.revokedAt !== 0 ||
          session.expiresAt <= now ||
          session.version !== claims.sv ||
          session.userAuthVersion !== claims.uv
        ) {
          return {
            kind: 'rejected',
            statusCode: 401,
            code: 'AUTH_SESSION_REVOKED',
            message: 'Unauthorized, not logged in and no access token provided',
          };
        }

        const user = await this.authCache.getUserCache(claims.userId);
        if (
          !user ||
          user.authVersion !== claims.uv ||
          user.status !== USER_STATUS.ENABLED
        ) {
          return {
            kind: 'rejected',
            statusCode: 401,
            code: 'AUTH_SESSION_REVOKED',
            message: 'Unauthorized, not logged in and no access token provided',
          };
        }

        return {
          kind: 'authenticated',
          actor: {
            userId: user.id,
            username: user.username,
            role: user.role,
            status: user.status,
            group: user.group,
            email: user.email,
            setting: user.setting,
            sessionId: session.sid,
            authVersion: user.authVersion,
            sessionVersion: session.version,
            language:
              typeof user.parsedSetting.language === 'string'
                ? user.parsedSetting.language
                : undefined,
          },
        };
      } catch (error) {
        if (
          error instanceof UserSessionInactiveError ||
          error instanceof UserAuthCachePendingError
        ) {
          return {
            kind: 'rejected',
            statusCode: 401,
            code: 'AUTH_SESSION_REVOKED',
            message: 'Unauthorized, not logged in and no access token provided',
          };
        }
        return {
          kind: 'rejected',
          statusCode: 500,
          code: 'AUTH_INTERNAL_ERROR',
          message: 'Internal Server Error',
        };
      }
    };
  }

  /**
   * Issues a new 30-day browser session + 15-minute access JWT after enforcing
   * `USER_SESSION_ACTIVE_LIMIT` (`409`) and `USER_SESSION_ISSUANCE_LIMIT` (`429`).
   */
  async createLoginSession(params: {
    user: UserRow;
    loginMethod: string;
    ip: string;
    userAgent: string;
  }): Promise<IssuedAuthBundle> {
    const now = this.nowSeconds();

    let activeCount: number;
    let issuanceCount: number;
    try {
      [activeCount, issuanceCount] = await Promise.all([
        countActiveSessionsForUser(this.db, params.user.id, now),
        countIssuedSessionsInWindow(
          this.db,
          params.user.id,
          now - this.config.userSessionIssuanceWindowSeconds,
        ),
      ]);
    } catch {
      throw new AuthSessionError({
        statusCode: 500,
        code: 'AUTH_INTERNAL_ERROR',
        message: 'Internal Server Error',
      });
    }

    if (activeCount >= this.config.userSessionActiveLimit) {
      throw new AuthSessionError({
        statusCode: 409,
        code: 'AUTH_SESSION_LIMIT',
        message: 'Conflict',
      });
    }
    if (issuanceCount >= this.config.userSessionIssuanceLimit) {
      throw new AuthSessionError({
        statusCode: 429,
        code: 'AUTH_SESSION_ISSUANCE_LIMIT',
        message: 'Too Many Requests',
      });
    }

    const sid = crypto.randomUUID();
    const secret = generateRandomAlphanumeric(64);
    const refreshHash = hashRefreshSecret(this.config.sessionSecret, secret);
    const expiresAt = now + LOGIN_SESSION_TTL_SECONDS;

    const inserted = await insertUserSession(this.db, {
      sid,
      userId: params.user.id,
      version: 1,
      userAuthVersion: params.user.authVersion,
      status: 'active',
      refreshHash,
      previousRefreshHash: '',
      previousValidUntil: 0,
      loginMethod: params.loginMethod,
      ip: params.ip,
      userAgent: params.userAgent,
      createdAt: now,
      lastActiveAt: now,
      expiresAt,
      revokedAt: 0,
      revokedReason: '',
    });

    await this.authCache.writeActiveSessionCache(inserted);
    await this.authCache.publishUserAuthCache(params.user.id, true);

    const accessExpiresAt = now + ACCESS_TOKEN_TTL_SECONDS;
    const accessToken = await issueAccessToken(this.config.sessionSecret, {
      userId: params.user.id,
      sessionId: inserted.sid,
      userAuthVersion: inserted.userAuthVersion,
      sessionVersion: inserted.version,
      ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      nowSeconds: now,
    });

    return {
      accessToken,
      accessExpiresAt,
      refreshCookieValue: `${sid}.${secret}`,
      session: toLoginSessionView(inserted, true),
      sessionExpiresAt: inserted.expiresAt,
      user: params.user,
    };
  }

  /**
   * Rotates a refresh cookie deterministically (`30s` race replay window returns the same successor
   * secret; replay outside `30s` writes a Valkey deny tombstone and revokes the session family).
   */
  async refreshLoginSession(params: {
    rawRefreshCookie: string | undefined;
    expectedSidHeader: string | undefined;
    ip: string;
    userAgent: string;
  }): Promise<IssuedAuthBundle> {
    const parsedCookie = parseRefreshTokenCookie(params.rawRefreshCookie);
    if (!parsedCookie) {
      throw new AuthSessionError({
        statusCode: 401,
        code: 'AUTH_UNAUTHORIZED',
        message: 'Unauthorized',
        clearCookie: true,
      });
    }

    const expectedSid = params.expectedSidHeader?.trim() ?? '';
    if (expectedSid !== '' && expectedSid !== parsedCookie.sid) {
      // Mismatch MUST return 409 WITHOUT clearing cookies or mutating session state!
      throw new AuthSessionError({
        statusCode: 409,
        code: 'AUTH_SESSION_MISMATCH',
        message: 'Conflict',
        clearCookie: false,
      });
    }

    let cachedSession: CachedSessionSnapshot | undefined;
    try {
      cachedSession = await this.authCache.getUserSessionCached(
        parsedCookie.sid,
      );
    } catch (error) {
      if (error instanceof UserSessionInactiveError) {
        throw new AuthSessionError({
          statusCode: 401,
          code: 'AUTH_SESSION_REVOKED',
          message: 'Unauthorized',
          clearCookie: true,
        });
      }
      throw new AuthSessionError({
        statusCode: 500,
        code: 'AUTH_INTERNAL_ERROR',
        message: 'Internal Server Error',
      });
    }

    if (!cachedSession) {
      throw new AuthSessionError({
        statusCode: 401,
        code: 'AUTH_UNAUTHORIZED',
        message: 'Unauthorized',
        clearCookie: true,
      });
    }

    let cachedUser;
    try {
      cachedUser = await this.authCache.getUserCache(cachedSession.userId);
    } catch (error) {
      if (error instanceof UserAuthCachePendingError) {
        throw new AuthSessionError({
          statusCode: 401,
          code: 'AUTH_SESSION_REVOKED',
          message: 'Unauthorized',
          clearCookie: true,
        });
      }
      throw new AuthSessionError({
        statusCode: 500,
        code: 'AUTH_INTERNAL_ERROR',
        message: 'Internal Server Error',
      });
    }

    const currentUser = await findUserById(this.db, cachedSession.userId);
    if (
      !cachedUser ||
      !currentUser ||
      cachedUser.status !== USER_STATUS.ENABLED ||
      currentUser.status !== USER_STATUS.ENABLED ||
      cachedUser.authVersion !== cachedSession.userAuthVersion ||
      currentUser.authVersion !== cachedSession.userAuthVersion
    ) {
      await this.revokeSessionBySid(
        cachedSession.userId,
        cachedSession.sid,
        'user_security_changed',
      );
      throw new AuthSessionError({
        statusCode: 401,
        code: 'AUTH_SESSION_REVOKED',
        message: 'Unauthorized',
        clearCookie: true,
      });
    }

    const presentedHash = hashRefreshSecret(
      this.config.sessionSecret,
      parsedCookie.secret,
    );
    const nextSecret = deriveNextRefreshSecret(
      this.config.sessionSecret,
      parsedCookie.sid,
      parsedCookie.secret,
    );
    const nextHash = hashRefreshSecret(this.config.sessionSecret, nextSecret);

    for (let attempt = 0; attempt < 3; attempt++) {
      const attemptNow = this.nowSeconds();
      const row = await findUserSessionBySidAndUser(
        this.db,
        parsedCookie.sid,
        currentUser.id,
      );
      if (
        !row ||
        row.status !== 'active' ||
        row.revokedAt !== 0 ||
        row.expiresAt <= attemptNow ||
        row.userAuthVersion !== currentUser.authVersion
      ) {
        throw new AuthSessionError({
          statusCode: 401,
          code: 'AUTH_SESSION_REVOKED',
          message: 'Unauthorized',
          clearCookie: true,
        });
      }

      // Case A: Matches active `refresh_hash` -> CAS rotate to `nextHash`.
      if (timingSafeHexEquals(row.refreshHash, presentedHash)) {
        const rotated = await casRotateUserSessionRefresh(this.db, {
          sid: row.sid,
          userId: currentUser.id,
          expectedRefreshHash: row.refreshHash,
          nextRefreshHash: nextHash,
          previousValidUntil: attemptNow + REFRESH_REPLAY_WINDOW_SECONDS,
          nowSeconds: attemptNow,
          ip: params.ip,
          userAgent: params.userAgent,
        });
        if (!rotated) {
          continue;
        }

        await this.authCache.writeActiveSessionCache(rotated);
        const accessExpiresAt = attemptNow + ACCESS_TOKEN_TTL_SECONDS;
        const accessToken = await issueAccessToken(this.config.sessionSecret, {
          userId: currentUser.id,
          sessionId: rotated.sid,
          userAuthVersion: rotated.userAuthVersion,
          sessionVersion: rotated.version,
          ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
          nowSeconds: attemptNow,
        });

        return {
          accessToken,
          accessExpiresAt,
          refreshCookieValue: `${rotated.sid}.${nextSecret}`,
          session: toLoginSessionView(rotated, true),
          sessionExpiresAt: rotated.expiresAt,
          user: currentUser,
        };
      }

      // Case B: Matches `previous_refresh_hash`.
      if (
        row.previousRefreshHash.trim() !== '' &&
        timingSafeHexEquals(row.previousRefreshHash, presentedHash)
      ) {
        if (attemptNow <= row.previousValidUntil) {
          // Within 30s concurrent race window: verify deterministic successor matches and re-emit!
          if (!timingSafeHexEquals(row.refreshHash, nextHash)) {
            throw new AuthSessionError({
              statusCode: 409,
              code: 'AUTH_REFRESH_RACE',
              message: 'Conflict',
              clearCookie: false,
            });
          }

          const accessExpiresAt = attemptNow + ACCESS_TOKEN_TTL_SECONDS;
          const accessToken = await issueAccessToken(
            this.config.sessionSecret,
            {
              userId: currentUser.id,
              sessionId: row.sid,
              userAuthVersion: row.userAuthVersion,
              sessionVersion: row.version,
              ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
              nowSeconds: attemptNow,
            },
          );

          const viewRow: UserSessionRow = {
            ...row,
            ip: params.ip ? truncateUtf8Bytes(params.ip, 64) : row.ip,
            userAgent: params.userAgent
              ? truncateUtf8Bytes(params.userAgent, 512)
              : row.userAgent,
          };

          return {
            accessToken,
            accessExpiresAt,
            refreshCookieValue: `${row.sid}.${nextSecret}`,
            session: toLoginSessionView(viewRow, true),
            sessionExpiresAt: row.expiresAt,
            user: currentUser,
          };
        }

        // Outside 30s window -> REFRESH TOKEN REUSE DETECTED!
        // Write Valkey deny tombstone FIRST (fail closed if Valkey errors), then revoke in DB.
        try {
          await this.authCache.writeSessionDenyTombstone(
            row,
            'revoking',
            attemptNow,
            'refresh_reuse',
          );
        } catch {
          throw new AuthSessionError({
            statusCode: 500,
            code: 'AUTH_INTERNAL_ERROR',
            message: 'Internal Server Error',
          });
        }

        const revokedRow = await markUserSessionRevoked(this.db, {
          sid: row.sid,
          userId: currentUser.id,
          reason: 'refresh_reuse',
          nowSeconds: attemptNow,
        });
        await this.authCache.writeSessionDenyTombstone(
          revokedRow ?? row,
          'revoked',
          attemptNow,
          'refresh_reuse',
        );

        throw new AuthSessionError({
          statusCode: 401,
          code: 'AUTH_SESSION_REVOKED',
          message: 'Unauthorized',
          clearCookie: true,
        });
      }

      // Case C: Unknown or older refresh secret -> reject WITHOUT revoking the active session.
      throw new AuthSessionError({
        statusCode: 401,
        code: 'AUTH_UNAUTHORIZED',
        message: 'Unauthorized',
        clearCookie: true,
      });
    }

    throw new AuthSessionError({
      statusCode: 409,
      code: 'AUTH_REFRESH_RACE',
      message: 'Conflict',
      clearCookie: false,
    });
  }

  /**
   * Handles `POST /api/user/auth/logout`, enforcing `X-Auth-Session` mismatch checks
   * and supporting both Bearer access token logout and refresh-cookie-only logout.
   */
  async logoutSession(params: {
    rawAuthorizationHeader: string | undefined;
    rawRefreshCookie: string | undefined;
    expectedSidHeader: string | undefined;
  }): Promise<{
    revokedSid?: string;
    cookieCleared: boolean;
    includeData: boolean;
  }> {
    const expectedSid = params.expectedSidHeader?.trim() ?? '';
    const parsedCookie = parseRefreshTokenCookie(params.rawRefreshCookie);

    if (
      expectedSid !== '' &&
      parsedCookie &&
      parsedCookie.sid !== expectedSid
    ) {
      throw new AuthSessionError({
        statusCode: 409,
        code: 'AUTH_SESSION_MISMATCH',
        message: 'Conflict',
        clearCookie: false,
      });
    }

    const parsedAccess = await parseConsoleAccessToken(
      this.config.sessionSecret,
      params.rawAuthorizationHeader,
      this.nowSeconds(),
    );

    if (parsedAccess.kind === 'valid') {
      const {claims} = parsedAccess;
      if (expectedSid !== '' && expectedSid !== claims.sid) {
        throw new AuthSessionError({
          statusCode: 409,
          code: 'AUTH_SESSION_MISMATCH',
          message: 'Conflict',
          clearCookie: false,
        });
      }

      await this.revokeSessionBySid(claims.userId, claims.sid, 'logout');
      let cookieCleared = false;
      if (parsedCookie && parsedCookie.sid === claims.sid) {
        await this.revokeByRefreshCookie(parsedCookie, 'logout');
        cookieCleared = true;
      } else if (!parsedCookie) {
        cookieCleared = true;
      }

      return {
        revokedSid: claims.sid,
        cookieCleared,
        includeData: true,
      };
    }

    if (!parsedCookie) {
      return {cookieCleared: true, includeData: false};
    }

    await this.revokeByRefreshCookie(parsedCookie, 'logout');
    return {cookieCleared: true, includeData: false};
  }

  private async revokeByRefreshCookie(
    parsedCookie: {sid: string; secret: string},
    reason: string,
  ): Promise<void> {
    const now = this.nowSeconds();
    const row = await findUserSessionBySid(this.db, parsedCookie.sid);
    if (!row || row.status !== 'active') {
      return;
    }
    const presentedHash = hashRefreshSecret(
      this.config.sessionSecret,
      parsedCookie.secret,
    );
    const matchesCurrent = timingSafeHexEquals(row.refreshHash, presentedHash);
    const matchesPrev =
      row.previousRefreshHash.trim() !== '' &&
      attemptWithinWindow(now, row.previousValidUntil) &&
      timingSafeHexEquals(row.previousRefreshHash, presentedHash);
    if (!matchesCurrent && !matchesPrev) {
      return;
    }

    await this.authCache.writeSessionDenyTombstone(
      row,
      'revoking',
      now,
      reason,
    );
    const revoked = await markUserSessionRevokedByRefreshHash(this.db, {
      sid: parsedCookie.sid,
      presentedHash,
      reason,
      nowSeconds: now,
    });
    await this.authCache.writeSessionDenyTombstone(
      revoked ?? row,
      'revoked',
      now,
      reason,
    );
  }

  /** Revokes a single session by `(userId, sid)` with two-phase `'revoking'` -> `'revoked'` tombstones. */
  async revokeSessionBySid(
    userId: number,
    sid: string,
    reason: string,
  ): Promise<boolean> {
    const now = this.nowSeconds();
    const existing = await findUserSessionBySidAndUser(this.db, sid, userId);
    if (
      !existing ||
      existing.status !== 'active' ||
      existing.revokedAt !== 0 ||
      existing.expiresAt <= now
    ) {
      return false;
    }

    await this.authCache.writeSessionDenyTombstone(
      existing,
      'revoking',
      now,
      reason,
    );
    const revoked = await markUserSessionRevoked(this.db, {
      sid,
      userId,
      reason,
      nowSeconds: now,
    });
    await this.authCache.writeSessionDenyTombstone(
      revoked ?? existing,
      'revoked',
      now,
      reason,
    );
    return Boolean(revoked);
  }

  /** Revokes all active sessions of `userId` except `keepSid` (writing Valkey tombstones first). */
  async revokeOtherSessions(
    userId: number,
    keepSid: string,
    reason: string,
  ): Promise<number> {
    const now = this.nowSeconds();
    const targets = await findActiveOtherUserSessions(
      this.db,
      userId,
      keepSid,
      now,
    );
    if (targets.length === 0) {
      return 0;
    }

    await Promise.all(
      targets.map((row) =>
        this.authCache.writeSessionDenyTombstone(row, 'revoking', now, reason),
      ),
    );
    const revokedRows = await markOtherUserSessionsRevoked(this.db, {
      userId,
      keepSid,
      reason,
      nowSeconds: now,
    });
    await Promise.all(
      (revokedRows.length > 0 ? revokedRows : targets).map((row) =>
        this.authCache.writeSessionDenyTombstone(row, 'revoked', now, reason),
      ),
    );
    return revokedRows.length;
  }

  /** Revokes every active session of `userId` (writing Valkey tombstones first). */
  async revokeAllSessions(userId: number, reason: string): Promise<number> {
    const now = this.nowSeconds();
    const targets = await findAllActiveUserSessions(this.db, userId, now);
    if (targets.length === 0) {
      return 0;
    }

    await Promise.all(
      targets.map((row) =>
        this.authCache.writeSessionDenyTombstone(row, 'revoking', now, reason),
      ),
    );
    const revokedRows = await markAllUserSessionsRevoked(this.db, {
      userId,
      reason,
      nowSeconds: now,
    });
    await Promise.all(
      (revokedRows.length > 0 ? revokedRows : targets).map((row) =>
        this.authCache.writeSessionDenyTombstone(row, 'revoked', now, reason),
      ),
    );
    return revokedRows.length;
  }

  /** Lists up to 100 active sessions at `userAuthVersion` with `currentSid` first. */
  async listSessions(params: {
    userId: number;
    userAuthVersion: number;
    currentSid: string;
  }): Promise<LoginSessionView[]> {
    const now = this.nowSeconds();
    const rows = await listActiveUserSessions(this.db, {
      userId: params.userId,
      userAuthVersion: params.userAuthVersion,
      currentSid: params.currentSid,
      nowSeconds: now,
      limit: 100,
    });
    return rows.map((row) =>
      toLoginSessionView(row, row.sid === params.currentSid),
    );
  }

  /**
   * Advances the caller's current browser session to `newUserAuthVersion` (`sv + 1`),
   * revokes all other sessions, and issues a fresh 15-minute access token.
   */
  async advanceCurrentSessionToUserVersion(params: {
    userId: number;
    sid: string;
    newUserAuthVersion: number;
    reason: string;
  }): Promise<{
    accessToken: string;
    accessExpiresAt: number;
    session: LoginSessionView;
  }> {
    const now = this.nowSeconds();
    const updated = await advanceUserSessionVersion(this.db, {
      sid: params.sid,
      userId: params.userId,
      newUserAuthVersion: params.newUserAuthVersion,
      nowSeconds: now,
    });
    if (!updated) {
      throw new AuthSessionError({
        statusCode: 401,
        code: 'AUTH_SESSION_REVOKED',
        message: 'Unauthorized',
      });
    }

    await this.authCache.writeActiveSessionCache(updated);
    await this.revokeOtherSessions(params.userId, params.sid, params.reason);

    const accessExpiresAt = now + ACCESS_TOKEN_TTL_SECONDS;
    const accessToken = await issueAccessToken(this.config.sessionSecret, {
      userId: params.userId,
      sessionId: updated.sid,
      userAuthVersion: updated.userAuthVersion,
      sessionVersion: updated.version,
      ttlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      nowSeconds: now,
    });

    return {
      accessToken,
      accessExpiresAt,
      session: toLoginSessionView(updated, true),
    };
  }
}

function attemptWithinWindow(nowSec: number, validUntilSec: number): boolean {
  return validUntilSec > 0 && nowSec <= validUntilSec;
}
