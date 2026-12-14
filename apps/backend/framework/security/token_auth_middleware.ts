import * as net from 'node:net';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {USER_ROLE} from '../../api/enums/user_role.js';
import {USER_STATUS} from '../../api/enums/user_status.js';
import {
  ChannelConstraints,
  PIN_RANK_TOKEN,
  containsGroupRatio,
  getUserUsableGroups,
} from '../../services/channel_service/service/channel_select_service.js';
import type {OptionCenter} from '../../services/system_service/service/option_service.js';
import {
  TOKEN_STATUS_DISABLED,
  parseTokenAllowIps,
  parseTokenAutoGroups,
  parseTokenModelLimitsMap,
  type TokenRow,
} from '../../services/token_service/domain/token.js';
import type {TokenCacheManager} from '../../services/token_service/service/token_cache_service.js';
import type {
  AuthCacheManager,
  CachedUserSnapshot,
} from '../../services/user_service/service/auth_cache_service.js';
import {translateBackend} from '../i18n/translator.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../web/request_context.js';
import type {RequestActorResolver} from './auth_middleware.js';

function tRequest(req: Request, key: string): string {
  const lang = getRequestContext(req).acceptLanguage || 'en-US';
  return translateBackend(lang, key);
}

/** Header set when a non-admin user attempts `sk-<key>-<channelId>` channel pinning (`auth.go:728`). */
export const SPECIFIC_CHANNEL_VERSION_HEADER =
  '701e3ae1dc3f7975556d354e0675168d004891c8';

/** Writes an OpenAI-compatible JSON error response (or Anthropic envelope on `/v1/messages*`). */
export function sendOpenAiError(
  res: Response,
  statusCode: number,
  message: string,
  code = '',
  type = 'new_api_error',
): void {
  const rawUrl = res.req?.originalUrl || res.req?.url || '';
  const pathname = rawUrl.split('?')[0] || '';
  if (pathname.startsWith('/v1/messages')) {
    res.status(statusCode).json({
      type: 'error',
      error: {
        type:
          type && type !== 'new_api_error'
            ? type
            : statusCode === 401
              ? 'authentication_error'
              : statusCode === 403
                ? 'permission_error'
                : statusCode === 400
                  ? 'invalid_request_error'
                  : 'new_api_error',
        message,
      },
    });
    return;
  }
  res.status(statusCode).json({
    error: {
      message,
      type,
      param: '',
      code,
    },
  });
}

function normalizeIpLiteral(rawIp: string): {
  address: string;
  family: 'ipv4' | 'ipv6';
} | null {
  let trimmed = rawIp.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4Candidate = trimmed.slice(7);
    if (net.isIPv4(v4Candidate)) {
      trimmed = v4Candidate;
    }
  }
  const version = net.isIP(trimmed);
  if (version === 4) {
    return {address: trimmed, family: 'ipv4'};
  }
  if (version === 6) {
    return {address: trimmed, family: 'ipv6'};
  }
  return null;
}

/**
 * Checks whether `clientIp` matches at least one entry in `allowIps` (exact IPv4/IPv6 or CIDR subnet).
 */
export function checkTokenClientIpAllowed(
  clientIp: string,
  allowIps: readonly string[],
): 'allowed' | 'unresolved' | 'denied' {
  if (allowIps.length === 0) {
    return 'allowed';
  }
  const parsedClient = normalizeIpLiteral(clientIp);
  if (!parsedClient) {
    return 'unresolved';
  }

  const blockList = new net.BlockList();
  for (const rawRule of allowIps) {
    const rule = rawRule.trim();
    if (!rule) {
      continue;
    }
    if (rule.includes('/')) {
      const [addrPart, prefixPart] = rule.split('/', 2);
      const parsedNet = normalizeIpLiteral(addrPart ?? '');
      const prefixNum = Number(prefixPart);
      if (!parsedNet || !Number.isInteger(prefixNum) || prefixNum < 0) {
        continue;
      }
      const maxPrefix = parsedNet.family === 'ipv4' ? 32 : 128;
      if (prefixNum > maxPrefix) {
        continue;
      }
      try {
        blockList.addSubnet(parsedNet.address, prefixNum, parsedNet.family);
      } catch {
        // Ignore malformed subnet rule.
      }
    } else {
      const parsedExact = normalizeIpLiteral(rule);
      if (parsedExact) {
        try {
          blockList.addAddress(parsedExact.address, parsedExact.family);
        } catch {
          // Ignore malformed address rule.
        }
      }
    }
  }

  return blockList.check(parsedClient.address, parsedClient.family)
    ? 'allowed'
    : 'denied';
}

function extractApiKeyFromWsSubprotocol(
  headerVal: string | string[] | undefined,
): string | undefined {
  const joined = Array.isArray(headerVal)
    ? headerVal.join(',')
    : (headerVal ?? '');
  if (!joined) {
    return undefined;
  }
  const prefix = 'openai-insecure-api-key.';
  for (const part of joined.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const key = trimmed.slice(prefix.length);
      if (key !== '') {
        return key;
      }
    }
  }
  return undefined;
}

function stripBearerPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith('bearer ') && trimmed.length >= 7) {
    return trimmed.slice(7).trim();
  }
  return trimmed;
}

function isGeminiOrModelsPath(pathname: string): boolean {
  return (
    pathname === '/v1/models' ||
    pathname.startsWith('/v1/models/') ||
    pathname.startsWith('/v1beta/models') ||
    pathname.startsWith('/v1beta/openai/models')
  );
}

function isAnthropicXApiKeyPath(pathname: string): boolean {
  return pathname.includes('/v1/messages') || pathname.includes('/v1/models');
}

/**
 * Extracts a relay `sk-` credential following `new-api/middleware/auth.go:536-577` precedence:
 * 1. `x-goog-api-key` (only `/v1/models`, `/v1/models/*`, `/v1beta/models*`, `/v1beta/openai/models*`)
 * 2. `?key=` (same 4 paths)
 * 3. `x-api-key` (paths containing `/v1/messages` or `/v1/models`)
 * 4. `Sec-WebSocket-Protocol: openai-insecure-api-key.<key>`
 * 5. `Authorization`
 * 6. `mj-api-secret` (when effective `Authorization` is empty or `'midjourney-proxy'`)
 */
export function extractRelayTokenCredential(req: Request): {
  rawKey: string;
  parts: string[];
} {
  const fullPath = req.originalUrl.split('?')[0] || req.path;
  let effectiveAuth = req.header('Authorization') ?? '';

  // 4. WS subprotocol overrides `Authorization`
  const wsKey = extractApiKeyFromWsSubprotocol(
    req.headers['sec-websocket-protocol'],
  );
  if (wsKey) {
    effectiveAuth = `Bearer ${wsKey}`;
  }

  // 3. `x-api-key` overrides WS / `Authorization` on `/v1/messages` or `/v1/models`
  if (isAnthropicXApiKeyPath(fullPath)) {
    const xApiKey = (req.header('x-api-key') ?? '').trim();
    if (xApiKey !== '') {
      effectiveAuth = `Bearer ${xApiKey}`;
    }
  }

  // 2 & 1. `?key=` then `x-goog-api-key` override earlier headers on Gemini/models paths
  if (isGeminiOrModelsPath(fullPath)) {
    const queryKey =
      typeof req.query.key === 'string' ? req.query.key.trim() : '';
    if (queryKey !== '') {
      effectiveAuth = `Bearer ${queryKey}`;
    }
    const xGoogKey = (req.header('x-goog-api-key') ?? '').trim();
    if (xGoogKey !== '') {
      effectiveAuth = `Bearer ${xGoogKey}`;
    }
  }

  let candidate = stripBearerPrefix(effectiveAuth);
  if (candidate === '' || candidate === 'midjourney-proxy') {
    const mjSecret = stripBearerPrefix(req.header('mj-api-secret') ?? '');
    candidate = mjSecret;
  }

  const withoutSk = candidate.startsWith('sk-')
    ? candidate.slice(3)
    : candidate;
  if (!withoutSk) {
    return {rawKey: '', parts: []};
  }
  const parts = withoutSk.split('-');
  return {
    rawKey: parts[0] ?? '',
    parts,
  };
}

/** Verified relay token + owner state attached to `RequestContextState.relayAuth`. */
export interface RelayAuthState {
  readonly token: TokenRow;
  readonly user: CachedUserSnapshot;
  usingGroup: string;
  readonly tokenModelLimitsEnabled: boolean;
  readonly tokenModelLimits: Record<string, boolean>;
  readonly tokenAutoGroups: string[];
  readonly tokenCrossGroupRetry: boolean;
  readonly constraints: ChannelConstraints;
}

/** Dependencies required to construct `TokenAuth`, `TokenAuthReadOnly`, and `TokenOrUserAuth`. */
export interface TokenAuthMiddlewareDeps {
  tokenCache: TokenCacheManager;
  authCache: AuthCacheManager;
  optionCenter: OptionCenter;
  resolveActor?: RequestActorResolver;
  onLogError?: (message: string) => void;
}

/**
 * Full relay `TokenAuth` middleware (`new-api/middleware/auth.go:534-734`):
 * extracts `sk-` credentials by path precedence, checks status/expiry/quota, enforces IP/CIDR allowlist,
 * verifies owner account status, resolves `usingGroup`, and enforces admin-only `sk-<key>-<channelId>` pinning.
 */
export function createTokenAuthMiddleware(
  deps: TokenAuthMiddlewareDeps,
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const {rawKey, parts} = extractRelayTokenCredential(req);
      if (!rawKey) {
        sendOpenAiError(
          res,
          401,
          tRequest(req, 'No token provided') || 'Invalid token',
        );
        return;
      }

      const validation = await deps.tokenCache.validateUserToken(rawKey);
      if (validation.kind === 'db_error') {
        deps.onLogError?.(
          `[ERROR] TokenAuth database error: ${validation.error instanceof Error ? validation.error.message : String(validation.error)}`,
        );
        sendOpenAiError(
          res,
          500,
          tRequest(req, 'Database error, please contact the administrator'),
        );
        return;
      }
      if (validation.kind === 'invalid') {
        sendOpenAiError(res, 401, tRequest(req, 'Invalid token'));
        return;
      }

      const token = validation.token;
      updateRequestContext(req, {userId: token.userId});

      const allowIps = parseTokenAllowIps(token.allowIps);
      if (allowIps.length > 0) {
        const clientIp = getRequestContext(req).clientIp || req.ip || '';
        const ipCheck = checkTokenClientIpAllowed(clientIp, allowIps);
        if (ipCheck === 'unresolved') {
          sendOpenAiError(
            res,
            403,
            tRequest(req, 'Unable to resolve client IP address'),
          );
          return;
        }
        if (ipCheck === 'denied') {
          sendOpenAiError(
            res,
            403,
            tRequest(
              req,
              'This token is not authorized to access from this IP',
            ),
            'access_denied',
          );
          return;
        }
      }

      let userCache: CachedUserSnapshot | undefined;
      try {
        userCache = await deps.authCache.getUserCache(token.userId);
      } catch (error) {
        deps.onLogError?.(
          `[ERROR] TokenAuth GetUserCache error for user ${token.userId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        sendOpenAiError(
          res,
          500,
          tRequest(req, 'Database error, please contact the administrator'),
        );
        return;
      }

      if (!userCache) {
        sendOpenAiError(res, 401, tRequest(req, 'Invalid token'));
        return;
      }
      if (userCache.status !== USER_STATUS.ENABLED) {
        sendOpenAiError(res, 403, tRequest(req, 'User has been banned'));
        return;
      }

      updateRequestContext(req, {
        userId: userCache.id,
        userRole: userCache.role,
        userSettingLoaded: true,
        userSettingLanguage:
          typeof userCache.parsedSetting.language === 'string'
            ? userCache.parsedSetting.language
            : undefined,
      });

      let usingGroup = userCache.group || 'default';
      if (token.group !== '') {
        const usable = getUserUsableGroups(deps.optionCenter, userCache.group);
        if (!Object.prototype.hasOwnProperty.call(usable, token.group)) {
          sendOpenAiError(
            res,
            403,
            `No permission to use group ${token.group}`,
          );
          return;
        }
        if (
          !containsGroupRatio(deps.optionCenter, token.group) &&
          token.group !== 'auto'
        ) {
          sendOpenAiError(res, 403, `Group ${token.group} has been deprecated`);
          return;
        }
        usingGroup = token.group;
      }

      const constraints =
        getRequestContext(req).relayAuth?.constraints ??
        new ChannelConstraints();

      if (parts.length > 1) {
        if (userCache.role >= USER_ROLE.ADMIN) {
          const suffix = parts[1] ?? '';
          if (!/^-?\d+$/.test(suffix)) {
            sendOpenAiError(res, 400, 'Invalid channel ID');
            return;
          }
          const pinnedChannelId = Number(suffix);
          if (!Number.isSafeInteger(pinnedChannelId)) {
            sendOpenAiError(res, 400, 'Invalid channel ID');
            return;
          }
          constraints.addPin({
            channelId: pinnedChannelId,
            source: 'token',
            rank: PIN_RANK_TOKEN,
            retryMode: 'single_attempt',
          });
        } else {
          res.setHeader(
            'specific_channel_version',
            SPECIFIC_CHANNEL_VERSION_HEADER,
          );
          sendOpenAiError(
            res,
            403,
            'Regular users are not allowed to specify a channel',
          );
          return;
        }
      }

      updateRequestContext(req, {
        relayAuth: {
          token,
          user: userCache,
          usingGroup,
          tokenModelLimitsEnabled: token.modelLimitsEnabled,
          tokenModelLimits: token.modelLimitsEnabled
            ? parseTokenModelLimitsMap(token.modelLimits)
            : {},
          tokenAutoGroups: parseTokenAutoGroups(token.autoGroups),
          tokenCrossGroupRetry: token.crossGroupRetry,
          constraints,
        },
      });
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Permissive `TokenAuthReadOnly` middleware (`new-api/middleware/auth.go:459-532`) for `/api/usage/token/` and `/api/log/token`:
 * allows expired (`3`) and quota-exhausted (`4`) tokens to query their usage, while still blocking
 * disabled tokens (`2`), IP violations (`403`), and deleted (`401`) or banned (`403`) owners.
 */
export function createTokenAuthReadOnlyMiddleware(
  deps: TokenAuthMiddlewareDeps,
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const authHeader = req.header('Authorization') ?? '';
      if (!authHeader.trim()) {
        res.status(401).json({
          success: false,
          message: tRequest(req, 'No token provided'),
        });
        return;
      }

      const stripped = stripBearerPrefix(authHeader);
      const withoutSk = stripped.startsWith('sk-')
        ? stripped.slice(3)
        : stripped;
      const rawKey = withoutSk.split('-')[0] ?? '';
      if (!rawKey) {
        res.status(401).json({
          success: false,
          message: tRequest(req, 'Invalid token'),
        });
        return;
      }

      let token: TokenRow | undefined;
      try {
        token = await deps.tokenCache.getTokenByKey(rawKey, false);
      } catch (error) {
        deps.onLogError?.(
          `[ERROR] TokenAuthReadOnly database error: ${error instanceof Error ? error.message : String(error)}`,
        );
        res.status(500).json({
          success: false,
          message: tRequest(
            req,
            'Database error, please contact the administrator',
          ),
        });
        return;
      }

      if (!token) {
        res.status(401).json({
          success: false,
          message: tRequest(req, 'Invalid token'),
        });
        return;
      }

      if (token.status === TOKEN_STATUS_DISABLED) {
        res.status(401).json({
          success: false,
          message: tRequest(req, 'Token has been disabled'),
        });
        return;
      }

      const allowIps = parseTokenAllowIps(token.allowIps);
      if (allowIps.length > 0) {
        const clientIp = getRequestContext(req).clientIp || req.ip || '';
        const ipCheck = checkTokenClientIpAllowed(clientIp, allowIps);
        if (ipCheck === 'unresolved') {
          res.status(403).json({
            success: false,
            message: tRequest(req, 'Unable to resolve client IP address'),
          });
          return;
        }
        if (ipCheck === 'denied') {
          res.status(403).json({
            success: false,
            message: tRequest(
              req,
              'This token is not authorized to access from this IP',
            ),
          });
          return;
        }
      }

      let userCache: CachedUserSnapshot | undefined;
      try {
        userCache = await deps.authCache.getUserCache(token.userId);
      } catch (error) {
        deps.onLogError?.(
          `[ERROR] TokenAuthReadOnly GetUserCache error for user ${token.userId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        res.status(500).json({
          success: false,
          message: tRequest(
            req,
            'Database error, please contact the administrator',
          ),
        });
        return;
      }

      if (!userCache) {
        res.status(401).json({
          success: false,
          message: tRequest(req, 'Invalid token'),
        });
        return;
      }
      if (userCache.status !== USER_STATUS.ENABLED) {
        res.status(403).json({
          success: false,
          message: tRequest(req, 'User has been banned'),
        });
        return;
      }

      updateRequestContext(req, {
        userId: userCache.id,
        userRole: userCache.role,
        relayAuth: {
          token,
          user: userCache,
          usingGroup: token.group || userCache.group || 'default',
          tokenModelLimitsEnabled: token.modelLimitsEnabled,
          tokenModelLimits: parseTokenModelLimitsMap(token.modelLimits),
          tokenAutoGroups: parseTokenAutoGroups(token.autoGroups),
          tokenCrossGroupRetry: token.crossGroupRetry,
          constraints: new ChannelConstraints(),
        },
      });
      next();
    } catch (error) {
      next(error);
    }
  };
}
