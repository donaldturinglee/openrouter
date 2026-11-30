import * as crypto from 'node:crypto';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import type {AppConfig} from '../../infrastructure/configuration/application.js';

/**
 * Normalizes an HTTP/HTTPS browser origin (`scheme://host[:nonDefaultPort]`),
 * rejecting wildcards, `"null"`, credentials, non-empty paths, queries, fragments, and CR/LF.
 */
export function normalizeBrowserOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.toLowerCase() === 'null' ||
    trimmed.includes('*') ||
    trimmed.includes('\r') ||
    trimmed.includes('\n') ||
    trimmed.includes(',')
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  if (parsed.username || parsed.password) {
    return undefined;
  }
  if (
    (parsed.pathname && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  if (!parsed.hostname) {
    return undefined;
  }

  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  const portSuffix =
    parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${portSuffix}`;
}

function extractSingleHeaderValue(
  value: string | string[] | undefined,
): {kind: 'absent'} | {kind: 'invalid'} | {kind: 'present'; value: string} {
  if (value === undefined) {
    return {kind: 'absent'};
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return {kind: 'absent'};
    }
    if (value.length > 1) {
      return {kind: 'invalid'};
    }
    return {kind: 'present', value: value[0]};
  }
  return {kind: 'present', value};
}

function extractRequestBrowserOrigin(req: Request): string | undefined {
  const originHeader = extractSingleHeaderValue(req.headers.origin);
  if (originHeader.kind === 'invalid') {
    return undefined;
  }
  if (originHeader.kind === 'present') {
    return normalizeBrowserOrigin(originHeader.value);
  }

  // Only inspect Referer when Origin is completely absent.
  const refererHeader = extractSingleHeaderValue(req.headers.referer);
  if (refererHeader.kind !== 'present') {
    return undefined;
  }
  const rawReferer = refererHeader.value.trim();
  if (
    !rawReferer ||
    rawReferer.includes('\r') ||
    rawReferer.includes('\n') ||
    rawReferer.includes('*')
  ) {
    return undefined;
  }
  let parsedReferer: URL;
  try {
    parsedReferer = new URL(rawReferer);
  } catch {
    return undefined;
  }
  if (parsedReferer.username || parsedReferer.password || !parsedReferer.host) {
    return undefined;
  }
  return normalizeBrowserOrigin(
    `${parsedReferer.protocol}//${parsedReferer.host}`,
  );
}

function resolveDirectRequestOrigin(req: Request): string | undefined {
  const hostHeader = extractSingleHeaderValue(req.headers.host);
  if (hostHeader.kind !== 'present') {
    return undefined;
  }
  const host = hostHeader.value.trim();
  if (!host) {
    return undefined;
  }
  // Deliberately ignore X-Forwarded-Proto: use direct TLS socket state only.
  const isEncrypted = Boolean(
    (req.socket as {encrypted?: boolean} | undefined)?.encrypted,
  );
  const scheme = isEncrypted ? 'https' : 'http';
  return normalizeBrowserOrigin(`${scheme}://${host}`);
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Protects cookie-authenticated session endpoints (`/api/user/auth/refresh`, `/api/user/auth/logout`)
 * against cross-origin CSRF when `SESSION_COOKIE_SECURE=true`.
 */
export function createSessionCookieOriginGuard(
  config: Pick<AppConfig, 'sessionCookieSecure' | 'sessionCookieTrustedUrls'>,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.sessionCookieSecure) {
      next();
      return;
    }

    const browserOrigin = extractRequestBrowserOrigin(req);
    if (!browserOrigin) {
      res.status(403).json({
        success: false,
        code: 'AUTH_ORIGIN_FORBIDDEN',
        message: 'request origin is not allowed',
      });
      return;
    }

    const candidates: string[] = [...config.sessionCookieTrustedUrls];
    const directOrigin = resolveDirectRequestOrigin(req);
    if (directOrigin) {
      candidates.unshift(directOrigin);
    }

    let matched = false;
    for (const allowed of candidates) {
      if (constantTimeEquals(browserOrigin, allowed)) {
        matched = true;
      }
    }

    if (!matched) {
      res.status(403).json({
        success: false,
        code: 'AUTH_ORIGIN_FORBIDDEN',
        message: 'request origin is not allowed',
      });
      return;
    }

    next();
  };
}
