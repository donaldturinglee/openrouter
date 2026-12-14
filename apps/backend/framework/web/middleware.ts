import * as crypto from 'node:crypto';
import cors from 'cors';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {
  resolveClientIp,
  type TrustedProxiesPolicy,
} from '../../infrastructure/configuration/trusted_proxies.js';
import {parseAcceptLanguageHeader} from '../i18n/translator.js';
import {
  getRequestContext,
  updateRequestContext,
  type RouteTag,
} from './request_context.js';

/** Response and request trace header name (`X-Oneapi-Request-Id`). */
export const REQUEST_ID_HEADER = 'X-Oneapi-Request-Id';

/** Response header carrying the server version (`X-New-Api-Version`). */
export const NEW_API_VERSION_HEADER = 'X-New-Api-Version';

const REQUEST_ID_PREFIX = crypto
  .createHash('sha256')
  .update(import.meta.url)
  .digest('hex')
  .slice(0, 8);

const ALPHANUMERIC =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function randomAlphanumeric(length: number): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHANUMERIC[bytes[i] % ALPHANUMERIC.length];
  }
  return out;
}

/** Generates a 39-character request trace ID matching new-api's UTC timestamp + prefix + random format. */
export function generateRequestId(now = new Date()): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  const utcStamp = [
    now.getUTCFullYear(),
    pad2(now.getUTCMonth() + 1),
    pad2(now.getUTCDate()),
    pad2(now.getUTCHours()),
    pad2(now.getUTCMinutes()),
    pad2(now.getUTCSeconds()),
  ].join('');
  const subsecondNs = `${pad3(now.getUTCMilliseconds())}${String(
    Math.floor(Number(process.hrtime.bigint() % 1_000_000n)),
  ).padStart(6, '0')}`;
  return `${utcStamp}${subsecondNs}${REQUEST_ID_PREFIX}${randomAlphanumeric(8)}`;
}

/** Middleware resolving `clientIp` from TCP peer + `TRUSTED_PROXIES` policy. */
export function createTrustedProxiesMiddleware(
  policy: TrustedProxiesPolicy,
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const clientIp = resolveClientIp(
      req.socket?.remoteAddress,
      req.headers['x-forwarded-for'],
      req.headers['x-real-ip'],
      policy,
    );
    updateRequestContext(req, {clientIp});
    next();
  };
}

/** Middleware assigning `X-Oneapi-Request-Id` to the request context and response headers. */
export function createRequestIdMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const id = generateRequestId();
    updateRequestContext(req, {requestId: id});
    res.setHeader(REQUEST_ID_HEADER, id);
    next();
  };
}

/** Middleware setting `X-New-Api-Version` on every response. */
export function createVersionHeaderMiddleware(version: string): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader(NEW_API_VERSION_HEADER, version);
    next();
  };
}

/** Middleware negotiating the request's `Accept-Language` tag into the request context. */
export function createI18nMiddleware(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const parsed = parseAcceptLanguageHeader(req.header('accept-language'));
    updateRequestContext(req, {acceptLanguage: parsed});
    next();
  };
}

const SENSITIVE_QUERY_KEYS = new Set([
  'key',
  'api_key',
  'api-key',
  'apikey',
  'x-api-key',
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'authorization',
  'auth',
  'client_secret',
  'secret',
  'password',
  'passwd',
  'signature',
  'sig',
  'awsaccesskeyid',
  'x-amz-credential',
  'x-amz-security-token',
  'x-amz-signature',
]);

/** Returns true if a query parameter name carries credentials or signatures and must be masked in logs. */
export function isSensitiveQueryKey(rawKey: string): boolean {
  const key = rawKey.trim().toLowerCase();
  if (SENSITIVE_QUERY_KEYS.has(key)) {
    return true;
  }
  return (
    key.includes('token') || key.includes('secret') || key.includes('signature')
  );
}

function isTaskArtifactContentPath(pathname: string): boolean {
  return (
    /^\/v1\/tasks\/[^/]+\/artifacts\/[^/]+\/content$/.test(pathname) ||
    /^\/v1\/videos\/[^/]+\/content$/.test(pathname)
  );
}

/**
 * Formats and redacts a request URL (`pathname + search`) for access logs:
 * - OAuth routes (`/api/oauth/*`, `/oauth/*`) strip the entire query string.
 * - Sensitive query parameters (`key`, `token`, `secret`, `password`, `signature`, etc.) are replaced with `***masked***`.
 */
export function sanitizeRequestUrlForLog(rawOriginalUrl: string): string {
  const qIndex = rawOriginalUrl.indexOf('?');
  const pathname =
    qIndex === -1 ? rawOriginalUrl : rawOriginalUrl.slice(0, qIndex);
  if (pathname.startsWith('/api/oauth/') || pathname.startsWith('/oauth/')) {
    return pathname;
  }
  if (qIndex === -1) {
    return pathname;
  }
  const rawQuery = rawOriginalUrl.slice(qIndex + 1);
  if (rawQuery === '') {
    return pathname;
  }

  const params = new URLSearchParams(rawQuery);
  const redactedParts: string[] = [];
  for (const [key, value] of params.entries()) {
    const encodedKey = encodeURIComponent(key);
    if (isSensitiveQueryKey(key)) {
      redactedParts.push(`${encodedKey}=***masked***`);
    } else {
      redactedParts.push(`${encodedKey}=${encodeURIComponent(value)}`);
    }
  }

  return redactedParts.length > 0
    ? `${pathname}?${redactedParts.join('&')}`
    : pathname;
}

/**
 * Access logging middleware with `?access=` capability extraction on artifact content paths
 * and sensitive query parameter redaction.
 */
export function createAccessLoggerMiddleware(options?: {
  writeLine?: (line: string) => void;
  silent?: boolean;
}): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startedAt = performance.now();

    // Pop `?access=` out of URL before route handlers or loggers see it on artifact content paths.
    if (isTaskArtifactContentPath(req.path) && req.url.includes('?')) {
      const qIdx = req.url.indexOf('?');
      const pathname = req.url.slice(0, qIdx);
      const searchParams = new URLSearchParams(req.url.slice(qIdx + 1));
      const accessValues = searchParams.getAll('access');
      if (accessValues.length === 1 && accessValues[0].length <= 128) {
        updateRequestContext(req, {taskArtifactAccessToken: accessValues[0]});
      }
      searchParams.delete('access');
      const remaining = searchParams.toString();
      const cleanedUrl = remaining ? `${pathname}?${remaining}` : pathname;
      req.url = cleanedUrl;
      req.originalUrl = cleanedUrl;
    }

    res.once('finish', () => {
      if (options?.silent) {
        return;
      }
      const ctx = getRequestContext(req);
      const elapsedMs = (performance.now() - startedAt).toFixed(2);
      const sanitizedUrl = sanitizeRequestUrlForLog(req.url || req.originalUrl);
      const timestamp = new Date()
        .toISOString()
        .replace('T', ' - ')
        .slice(0, 21)
        .replaceAll('-', '/');
      const line = `[HTTP] ${timestamp} | ${ctx.routeTag} | ${ctx.requestId} | ${String(res.statusCode).padStart(3, ' ')} | ${elapsedMs.padStart(8, ' ')}ms | ${ctx.clientIp.padStart(15, ' ')} | ${req.method.padEnd(7, ' ')} ${sanitizedUrl}`;
      if (options?.writeLine) {
        options.writeLine(line);
      } else {
        process.stdout.write(`${line}\n`);
      }
    });

    next();
  };
}

/** Tags a route group (`api`, `old_api`, `relay`, `web`) on the request context. */
export function createRouteTagMiddleware(tag: RouteTag): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    updateRequestContext(req, {routeTag: tag});
    next();
  };
}

/** Creates the permissive CORS middleware mounted on relay, billing compat, and SPA routes. */
export function createRelayCorsMiddleware(): RequestHandler {
  return cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: '*',
  });
}

/** Tracks active in-flight connections (`StatsMiddleware`), skipping `/api/*` and billing compat routes. */
export interface ActiveConnectionsTracker {
  readonly middleware: RequestHandler;
  getActiveConnections(): number;
  increment(): void;
  decrement(): void;
}

/** Creates an atomic active-connections counter (`StatsMiddleware`). */
export function createStatsTracker(): ActiveConnectionsTracker {
  let activeConnections = 0;

  const middleware: RequestHandler = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    activeConnections += 1;
    let decremented = false;
    const decrement = (): void => {
      if (decremented) {
        return;
      }
      decremented = true;
      activeConnections = Math.max(0, activeConnections - 1);
    };
    res.once('finish', decrement);
    res.once('close', decrement);
    next();
  };

  return {
    middleware,
    getActiveConnections(): number {
      return activeConnections;
    },
    increment(): void {
      activeConnections += 1;
    },
    decrement(): void {
      activeConnections = Math.max(0, activeConnections - 1);
    },
  };
}

/**
 * Enforces `ANONYMOUS_REQUEST_BODY_LIMIT_KB` (default `512 KB` -> HTTP `413`) on unauthenticated POST endpoints
 * such as `POST /api/user/login` before JSON body parsing buffers the stream.
 */
export function createAnonymousBodyLimitMiddleware(
  limitKb: number,
): RequestHandler {
  if (limitKb <= 0) {
    return (_req, _res, next) => {
      next();
    };
  }
  const maxBytes = limitKb * 1024;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      next();
      return;
    }

    const declaredLength = req.header('content-length');
    if (declaredLength && /^\d+$/.test(declaredLength.trim())) {
      if (Number(declaredLength.trim()) > maxBytes) {
        res.status(413).end();
        return;
      }
    }

    let seenBytes = 0;
    let rejected = false;
    const onData = (chunk: Buffer): void => {
      seenBytes += chunk.byteLength;
      if (seenBytes > maxBytes && !rejected) {
        rejected = true;
        req.removeListener('data', onData);
        res.status(413).end();
      }
    };
    req.on('data', onData);
    res.once('finish', () => {
      req.removeListener('data', onData);
    });
    next();
  };
}
