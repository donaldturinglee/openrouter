import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {Readable} from 'node:stream';
import * as zlib from 'node:zlib';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {sendRelayNotFound} from './envelopes.js';

/** Cache-Version header emitted on web and static responses (`new-api` compatibility). */
export const STATIC_CACHE_VERSION =
  'b688f2fb5be447c25e5aa3bd063087a83db32a288bf6a4f35f2d8db310e40b14';

const EXCLUDED_PRECOMPRESS_EXTENSIONS = new Set([
  '.png',
  '.gif',
  '.jpeg',
  '.jpg',
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

/** Checks whether the client advertised `gzip` support in `Accept-Encoding`. */
export function acceptsGzipEncoding(req: Request): boolean {
  const header = req.header('accept-encoding') ?? '';
  for (const part of header.split(',')) {
    const [tokenRaw, ...params] = part.trim().split(';');
    const token = (tokenRaw ?? '').trim().toLowerCase();
    if (token !== 'gzip') {
      continue;
    }
    const qParam = params
      .map((p) => p.trim())
      .find((p) => p.toLowerCase().startsWith('q='));
    if (qParam) {
      const qVal = Number(qParam.slice(2));
      if (!Number.isNaN(qVal) && qVal <= 0) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/** Returns true for console `/api/*` endpoints that stream SSE or NDJSON and must NEVER be gzip-buffered. */
export function isConsoleSseRoute(req: Request): boolean {
  if (
    req.path === '/api/channel/ollama/pull/stream' ||
    req.path === '/channel/ollama/pull/stream' ||
    req.path === '/api/log/export' ||
    req.path === '/log/export' ||
    req.path === '/api/log/self/export' ||
    req.path === '/log/self/export'
  ) {
    return true;
  }
  const accept = (req.header('accept') ?? '').toLowerCase();
  return accept.includes('text/event-stream');
}

/**
 * Selective response `gzip` middleware used ONLY on non-SSE `/api/*`,
 * `/dashboard/billing/*`, `/v1/dashboard/billing/*`, and dynamic SPA HTML responses.
 * Never mounted globally or on relay/SSE/WS/task/plugin routes.
 */
export function createSelectiveGzipMiddleware(options?: {
  shouldSkip?: (req: Request, res: Response) => boolean;
}): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (
      req.method === 'HEAD' ||
      !acceptsGzipEncoding(req) ||
      options?.shouldSkip?.(req, res)
    ) {
      next();
      return;
    }

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    const sendCompressedBuffer = (rawBuffer: Buffer): Response => {
      const contentType = String(res.getHeader('Content-Type') ?? '');
      if (
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        res.getHeader('Content-Encoding') ||
        contentType.toLowerCase().includes('text/event-stream')
      ) {
        res.setHeader('Content-Length', rawBuffer.byteLength);
        res.end(rawBuffer);
        return res;
      }
      const compressed = zlib.gzipSync(rawBuffer);
      res.setHeader('Content-Encoding', 'gzip');
      res.append('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', compressed.byteLength);
      res.end(compressed);
      return res;
    };

    res.json = ((body: unknown): Response => {
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      const serialized = Buffer.from(JSON.stringify(body), 'utf8');
      return sendCompressedBuffer(serialized);
    }) as typeof res.json;

    res.send = ((body?: unknown): Response => {
      if (body === undefined || body === null) {
        return originalSend(body);
      }
      if (Buffer.isBuffer(body)) {
        return sendCompressedBuffer(body);
      }
      if (typeof body === 'string') {
        if (!res.getHeader('Content-Type')) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
        }
        return sendCompressedBuffer(Buffer.from(body, 'utf8'));
      }
      return originalJson(body);
    }) as typeof res.send;

    next();
  };
}

function decompressBufferSync(
  compressed: Buffer,
  encoding: 'gzip' | 'br' | 'zstd',
  maxOutputBytes: number,
): Buffer {
  const options = {maxOutputLength: maxOutputBytes};
  switch (encoding) {
    case 'gzip':
      return zlib.gunzipSync(compressed, options);
    case 'br':
      return zlib.brotliDecompressSync(compressed, options);
    case 'zstd':
      return zlib.zstdDecompressSync(compressed, options);
    default: {
      const exhaustive: never = encoding;
      throw new Error(`Unsupported encoding: ${String(exhaustive)}`);
    }
  }
}

/**
 * Request decompression and post-decompression size cap middleware (`DecompressRequestMiddleware`)
 * for relay/task/plugin/web routes. Decodes `gzip`, `br`, and `zstd` and caps non-GET bodies at `maxRequestBodyMb`.
 */
export function createDecompressRequestMiddleware(
  maxRequestBodyMb: number,
): RequestHandler {
  const effectiveMb = maxRequestBodyMb <= 0 ? 32 : maxRequestBodyMb;
  const maxBytes = effectiveMb * 1024 * 1024;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      next();
      return;
    }

    const rawEncoding = (req.header('content-encoding') ?? '')
      .trim()
      .toLowerCase();
    const isCompressed =
      rawEncoding === 'gzip' || rawEncoding === 'br' || rawEncoding === 'zstd';

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      if (aborted) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        aborted = true;
        res.status(413).json({
          error: {
            message: `Request body exceeds maximum size of ${effectiveMb} MiB`,
            type: 'invalid_request_error',
            param: '',
            code: 'request_too_large',
          },
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', (err) => {
      if (!aborted) {
        next(err);
      }
    });

    req.on('end', () => {
      if (aborted) {
        return;
      }
      const rawBody = Buffer.concat(chunks);
      let decodedBody: Buffer<ArrayBufferLike> = rawBody;
      if (isCompressed && rawBody.byteLength > 0) {
        try {
          decodedBody = decompressBufferSync(rawBody, rawEncoding, maxBytes);
        } catch (error) {
          const isRangeError =
            error instanceof RangeError ||
            (error &&
              typeof error === 'object' &&
              'code' in error &&
              (error as {code?: string}).code === 'ERR_BUFFER_TOO_LARGE');
          if (isRangeError) {
            res.status(413).json({
              error: {
                message: `Decompressed request body exceeds maximum size of ${effectiveMb} MiB`,
                type: 'invalid_request_error',
                param: '',
                code: 'request_too_large',
              },
            });
            return;
          }
          res.status(400).json({
            error: {
              message: 'Invalid compressed request body',
              type: 'invalid_request_error',
              param: '',
              code: 'invalid_encoding',
            },
          });
          return;
        }
        delete req.headers['content-encoding'];
        req.headers['content-length'] = String(decodedBody.byteLength);
      }

      // Replace the consumed stream state so downstream `express.json()` or raw readers can replay `decodedBody`.
      const replayStream = Readable.from(
        decodedBody.byteLength > 0 ? [decodedBody] : [],
      );
      req.read = replayStream.read.bind(replayStream);
      req.on = replayStream.on.bind(replayStream) as typeof req.on;
      req.once = replayStream.once.bind(replayStream) as typeof req.once;
      req.pipe = replayStream.pipe.bind(replayStream) as typeof req.pipe;
      req[Symbol.asyncIterator] =
        replayStream[Symbol.asyncIterator].bind(replayStream);
      (req as Request & {rawBodyBuffer?: Buffer}).rawBodyBuffer = decodedBody;
      next();
    });
  };
}

interface CachedStaticAsset {
  raw: Buffer;
  gzipped?: Buffer;
  contentType: string;
}

function injectAnalyticsIntoIndexHtml(
  rawHtml: string,
  options: {
    umamiWebsiteId?: string;
    umamiScriptUrl?: string;
    googleAnalyticsId?: string;
  },
): string {
  let html = rawHtml;
  if (options.umamiWebsiteId) {
    const scriptUrl =
      options.umamiScriptUrl || 'https://analytics.umami.is/script.js';
    const tag = `<script defer src="${scriptUrl}" data-website-id="${options.umamiWebsiteId}"></script>\n`;
    if (html.includes('<!--umami-->')) {
      html = html.replace('<!--umami-->', tag);
    } else {
      html = html.replace('</head>', `${tag}</head>`);
    }
  }
  if (options.googleAnalyticsId) {
    const id = options.googleAnalyticsId;
    const tag = `<script async src="https://www.googletagmanager.com/gtag/js?id=${id}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${id}');</script>\n`;
    if (html.includes('<!--Google Analytics-->')) {
      html = html.replace('<!--Google Analytics-->', tag);
    } else {
      html = html.replace('</head>', `${tag}</head>`);
    }
  }
  return html;
}

function runSubMiddleware(
  handler: RequestHandler,
  req: Request,
  res: Response,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const finish = (passed: boolean) => {
      if (!settled) {
        settled = true;
        resolve(passed);
      }
    };
    res.once('finish', () => finish(false));
    res.once('close', () => finish(false));
    try {
      const maybePromise = handler(req, res, (err?: unknown) => {
        if (err) {
          settled = true;
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        finish(true);
      });
      if (
        maybePromise &&
        typeof (maybePromise as Promise<void>).then === 'function'
      ) {
        (maybePromise as Promise<void>).catch((err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      }
    } catch (error) {
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Creates the frontend static file + SPA fallback middleware with an in-memory gzip cache
 * populated once per static file on its first request (`ServeFrontendFiles`).
 */
export function createFrontendStaticAndSpaHandler(options: {
  buildDir: string;
  isMasterNode: boolean;
  frontendBaseUrl: string;
  umamiWebsiteId?: string;
  umamiScriptUrl?: string;
  googleAnalyticsId?: string;
  staticRateLimit?: RequestHandler;
  webRateLimit?: RequestHandler;
}): RequestHandler {
  const resolvedRoot = path.resolve(options.buildDir);
  const assetCache = new Map<string, Promise<CachedStaticAsset | undefined>>();
  let cachedIndexHtml: Promise<Buffer | undefined> | undefined;

  const loadStaticAsset = (
    relativeUrlPath: string,
  ): Promise<CachedStaticAsset | undefined> => {
    const existing = assetCache.get(relativeUrlPath);
    if (existing) {
      return existing;
    }
    const loader = (async (): Promise<CachedStaticAsset | undefined> => {
      const normalizedRel = path.posix
        .normalize(relativeUrlPath)
        .replace(/^\/+/, '');
      const fullPath = path.resolve(resolvedRoot, normalizedRel);
      if (
        !fullPath.startsWith(`${resolvedRoot}${path.sep}`) &&
        fullPath !== resolvedRoot
      ) {
        return undefined;
      }
      try {
        const stat = await fs.stat(fullPath);
        if (!stat.isFile()) {
          return undefined;
        }
        const raw = await fs.readFile(fullPath);
        const ext = path.extname(fullPath).toLowerCase();
        const contentType =
          MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
        const shouldPrecompress =
          !EXCLUDED_PRECOMPRESS_EXTENSIONS.has(ext) &&
          !relativeUrlPath.endsWith('/index.html');
        const gzipped = shouldPrecompress ? zlib.gzipSync(raw) : undefined;
        return {raw, gzipped, contentType};
      } catch {
        return undefined;
      }
    })();
    assetCache.set(relativeUrlPath, loader);
    return loader;
  };

  const loadIndexHtml = (): Promise<Buffer | undefined> => {
    if (!cachedIndexHtml) {
      cachedIndexHtml = (async (): Promise<Buffer | undefined> => {
        try {
          const raw = await fs.readFile(
            path.join(resolvedRoot, 'index.html'),
            'utf8',
          );
          const injected = injectAnalyticsIntoIndexHtml(raw, {
            umamiWebsiteId: options.umamiWebsiteId,
            umamiScriptUrl: options.umamiScriptUrl,
            googleAnalyticsId: options.googleAnalyticsId,
          });
          return Buffer.from(injected, 'utf8');
        } catch {
          return undefined;
        }
      })();
    }
    return cachedIndexHtml;
  };

  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      // Unmatched API / relay / missing static bundle paths never fall back to index.html.
      if (
        req.path.startsWith('/v1') ||
        req.path.startsWith('/api') ||
        req.path === '/assets' ||
        req.path.startsWith('/assets/')
      ) {
        if (req.path === '/assets' || req.path.startsWith('/assets/')) {
          const asset = await loadStaticAsset(req.path);
          if (asset) {
            if (options.staticRateLimit) {
              const passed = await runSubMiddleware(
                options.staticRateLimit,
                req,
                res,
              );
              if (!passed) {
                return;
              }
            }
            res.setHeader('Cache-Control', 'max-age=604800');
            res.setHeader('Cache-Version', STATIC_CACHE_VERSION);
            res.setHeader('Content-Type', asset.contentType);
            if (asset.gzipped && acceptsGzipEncoding(req)) {
              res.setHeader('Content-Encoding', 'gzip');
              res.append('Vary', 'Accept-Encoding');
              res.setHeader('Content-Length', asset.gzipped.byteLength);
              if (req.method === 'HEAD') {
                res.status(200).end();
              } else {
                res.status(200).end(asset.gzipped);
              }
              return;
            }
            res.setHeader('Content-Length', asset.raw.byteLength);
            if (req.method === 'HEAD') {
              res.status(200).end();
            } else {
              res.status(200).end(asset.raw);
            }
            return;
          }
        }
        sendRelayNotFound(req, res);
        return;
      }

      if (!options.isMasterNode && options.frontendBaseUrl !== '') {
        res.redirect(301, `${options.frontendBaseUrl}${req.originalUrl}`);
        return;
      }

      if (req.path !== '/' && req.path !== '/index.html') {
        const asset = await loadStaticAsset(req.path);
        if (asset) {
          if (options.staticRateLimit) {
            const passed = await runSubMiddleware(
              options.staticRateLimit,
              req,
              res,
            );
            if (!passed) {
              return;
            }
          }
          res.setHeader('Cache-Control', 'max-age=604800');
          res.setHeader('Cache-Version', STATIC_CACHE_VERSION);
          res.setHeader('Content-Type', asset.contentType);
          if (asset.gzipped && acceptsGzipEncoding(req)) {
            res.setHeader('Content-Encoding', 'gzip');
            res.append('Vary', 'Accept-Encoding');
            res.setHeader('Content-Length', asset.gzipped.byteLength);
            if (req.method === 'HEAD') {
              res.status(200).end();
            } else {
              res.status(200).end(asset.gzipped);
            }
            return;
          }
          res.setHeader('Content-Length', asset.raw.byteLength);
          if (req.method === 'HEAD') {
            res.status(200).end();
          } else {
            res.status(200).end(asset.raw);
          }
          return;
        }
      }

      if (options.webRateLimit) {
        const passed = await runSubMiddleware(options.webRateLimit, req, res);
        if (!passed) {
          return;
        }
      }

      const indexBuffer = await loadIndexHtml();
      if (!indexBuffer) {
        sendRelayNotFound(req, res);
        return;
      }

      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Cache-Version', STATIC_CACHE_VERSION);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');

      if (acceptsGzipEncoding(req) && req.method !== 'HEAD') {
        const compressed = zlib.gzipSync(indexBuffer);
        res.setHeader('Content-Encoding', 'gzip');
        res.append('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', compressed.byteLength);
        res.status(200).end(compressed);
        return;
      }

      res.setHeader('Content-Length', indexBuffer.byteLength);
      if (req.method === 'HEAD') {
        res.status(200).end();
      } else {
        res.status(200).end(indexBuffer);
      }
    } catch (error) {
      next(error);
    }
  };
}
