import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {getRequestContext} from './request_context.js';

/** Directory basename used for spilled request body temporary files. */
export const BODY_CACHE_DIR_NAME = 'new-api-body-cache';

/** Default maximum age (5 minutes) for stale temporary cache files cleaned up at startup. */
export const DEFAULT_STALE_BODY_CACHE_MAX_AGE_MS = 5 * 60 * 1000;

let trackedDiskCacheBytes = 0;

/** Returns the number of bytes currently tracked in disk-backed body cache files. */
export function getTrackedDiskCacheBytes(): number {
  return trackedDiskCacheBytes;
}

/** Registers a temporary file on `req` so `bodyStorageCleanupMiddleware` removes it when the response finishes. */
export function registerRequestTempFile(
  req: Request,
  filePath: string,
  sizeBytes = 0,
): void {
  getRequestContext(req).bodyTempFiles.push(filePath);
  if (sizeBytes > 0) {
    trackedDiskCacheBytes += sizeBytes;
  }
}

/**
 * Middleware (`BodyStorageCleanup`) that removes any request-scoped temporary body cache files
 * once the HTTP response finishes or closes.
 */
export function createBodyStorageCleanupMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      const files = getRequestContext(req).bodyTempFiles.splice(0);
      for (const filePath of files) {
        void (async () => {
          try {
            const stat = await fs.stat(filePath);
            await fs.unlink(filePath);
            trackedDiskCacheBytes = Math.max(
              0,
              trackedDiskCacheBytes - stat.size,
            );
          } catch {
            // Already removed or inaccessible.
          }
        })();
      }
    };

    res.once('finish', cleanup);
    res.once('close', cleanup);
    next();
  };
}

/**
 * Removes temporary files older than `maxAgeMs` (default 5 minutes) inside `<baseCachePath>/new-api-body-cache`
 * at server startup (`CleanupOldCacheFiles`).
 */
export async function cleanupOldCacheFiles(
  baseCachePath = '',
  maxAgeMs = DEFAULT_STALE_BODY_CACHE_MAX_AGE_MS,
  nowMs = Date.now(),
): Promise<number> {
  const rootDir = baseCachePath.trim() !== '' ? baseCachePath : os.tmpdir();
  const targetDir = path.join(rootDir, BODY_CACHE_DIR_NAME);

  let entries;
  try {
    entries = await fs.readdir(targetDir, {withFileTypes: true});
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as {code?: string}).code === 'ENOENT'
    ) {
      return 0;
    }
    throw error;
  }

  let removedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const fullPath = path.join(targetDir, entry.name);
    try {
      const stat = await fs.stat(fullPath);
      if (nowMs - stat.mtimeMs > maxAgeMs) {
        await fs.unlink(fullPath);
        trackedDiskCacheBytes = Math.max(0, trackedDiskCacheBytes - stat.size);
        removedCount += 1;
      }
    } catch {
      // Ignore files removed concurrently.
    }
  }

  return removedCount;
}
