import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {Readable} from 'node:stream';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {getRequestContext} from './request_context.js';

/** Directory basename used for spilled request body temporary files. */
export const BODY_CACHE_DIR_NAME = 'new-api-body-cache';

/** Default maximum age (5 minutes) for stale temporary cache files cleaned up at startup. */
export const DEFAULT_STALE_BODY_CACHE_MAX_AGE_MS = 5 * 60 * 1000;

/** Default bounded window chunk size (64 KB) when scanning disk-backed JSON bodies. */
const DISK_JSON_SCAN_CHUNK_BYTES = 64 * 1024;

/** Error thrown when reading from a `BodyStorage` after `close()` was called. */
export class BodyStorageClosedError extends Error {
  constructor(message = 'body storage is closed') {
    super(message);
    this.name = 'BodyStorageClosedError';
  }
}

let trackedDiskCacheBytes = 0;

/** Returns the number of bytes currently tracked in disk-backed body cache files. */
export function getTrackedDiskCacheBytes(): number {
  return trackedDiskCacheBytes;
}

/** Replayable request body storage abstraction (`MemoryBodyStorage` or `DiskBodyStorage`). */
export interface BodyStorage {
  /** Byte length of the stored payload. */
  size(): number;
  /** Whether the payload was spilled to a temporary file on disk. */
  isDisk(): boolean;
  /** Path to the underlying temporary file when `isDisk()` is true; `undefined` otherwise. */
  filePath(): string | undefined;
  /** Returns a read-only `Buffer` view of the stored payload. */
  bytes(): Promise<Buffer>;
  /** Reads a bounded `[offset, offset + length)` window without loading the entire disk file. */
  readWindow(offset: number, length: number): Promise<Buffer>;
  /** Returns an independent `Readable` stream positioned at byte 0 with zero buffer copying. */
  newReader(): Readable;
  /** Releases backing resources (idempotent). */
  close(): Promise<void>;
}

/** In-memory `BodyStorage` backed by an immutable `Buffer` (`newReader()` shares backing memory zero-copy). */
export class MemoryBodyStorage implements BodyStorage {
  private readonly data: Buffer;
  private closed = false;

  constructor(data: Buffer) {
    this.data = data;
  }

  size(): number {
    return this.data.byteLength;
  }

  isDisk(): boolean {
    return false;
  }

  filePath(): string | undefined {
    return undefined;
  }

  async bytes(): Promise<Buffer> {
    if (this.closed) {
      throw new BodyStorageClosedError();
    }
    return this.data;
  }

  async readWindow(offset: number, length: number): Promise<Buffer> {
    if (this.closed) {
      throw new BodyStorageClosedError();
    }
    const start = Math.max(0, Math.min(offset, this.data.byteLength));
    const end = Math.max(start, Math.min(start + length, this.data.byteLength));
    return this.data.subarray(start, end);
  }

  newReader(): Readable {
    if (this.closed) {
      throw new BodyStorageClosedError();
    }
    return Readable.from(this.data, {objectMode: false});
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Disk-backed `BodyStorage` spilled to `<cacheDir>/new-api-body-cache/body-*.tmp`. */
export class DiskBodyStorage implements BodyStorage {
  private readonly targetPath: string;
  private readonly byteLength: number;
  private closed = false;

  constructor(targetPath: string, byteLength: number) {
    this.targetPath = targetPath;
    this.byteLength = byteLength;
  }

  size(): number {
    return this.byteLength;
  }

  isDisk(): boolean {
    return true;
  }

  filePath(): string | undefined {
    return this.targetPath;
  }

  async bytes(): Promise<Buffer> {
    if (this.closed) {
      throw new BodyStorageClosedError();
    }
    return fs.readFile(this.targetPath);
  }

  async readWindow(offset: number, length: number): Promise<Buffer> {
    if (this.closed) {
      throw new BodyStorageClosedError();
    }
    if (length <= 0 || offset >= this.byteLength) {
      return Buffer.alloc(0);
    }
    const clampedLen = Math.min(length, this.byteLength - offset);
    const handle = await fs.open(this.targetPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(clampedLen);
      const {bytesRead} = await handle.read(buf, 0, clampedLen, offset);
      return bytesRead === clampedLen ? buf : buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  newReader(): Readable {
    if (this.closed) {
      throw new BodyStorageClosedError();
    }
    return fsSync.createReadStream(this.targetPath);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await fs.unlink(this.targetPath);
    } catch {
      // Already unlinked.
    }
    trackedDiskCacheBytes = Math.max(
      0,
      trackedDiskCacheBytes - this.byteLength,
    );
  }
}

/** Options controlling whether `createBodyStorage` spills payloads to disk. */
export interface BodyStorageOptions {
  diskCacheEnabled?: boolean;
  diskCacheThresholdMb?: number;
  diskCacheMaxSizeMb?: number;
  diskCachePath?: string;
  req?: Request;
}

const REQUEST_BODY_STORAGE_SYMBOL = Symbol('openrouter.bodyStorage');

type RequestWithBodyStorage = Request & {
  [REQUEST_BODY_STORAGE_SYMBOL]?: BodyStorage;
  rawBody?: Buffer;
  rawBodyBuffer?: Buffer;
};

/**
 * Creates a `BodyStorage` instance: stays in memory unless `diskCacheEnabled` is true,
 * `data.byteLength >= thresholdMb`, and `trackedDiskCacheBytes + size <= maxSizeMb`.
 */
export async function createBodyStorage(
  data: Buffer,
  options: BodyStorageOptions = {},
): Promise<BodyStorage> {
  const diskEnabled = Boolean(options.diskCacheEnabled);
  const thresholdBytes = Math.max(
    0,
    (options.diskCacheThresholdMb ?? 10) * 1024 * 1024,
  );
  const maxBytes = Math.max(
    0,
    (options.diskCacheMaxSizeMb ?? 1024) * 1024 * 1024,
  );

  if (
    diskEnabled &&
    data.byteLength >= thresholdBytes &&
    trackedDiskCacheBytes + data.byteLength <= maxBytes
  ) {
    const rootDir =
      options.diskCachePath && options.diskCachePath.trim() !== ''
        ? options.diskCachePath.trim()
        : os.tmpdir();
    const cacheDir = path.join(rootDir, BODY_CACHE_DIR_NAME);
    await fs.mkdir(cacheDir, {recursive: true});
    const filePath = path.join(cacheDir, `body-${crypto.randomUUID()}.tmp`);
    await fs.writeFile(filePath, data);
    trackedDiskCacheBytes += data.byteLength;

    const storage = new DiskBodyStorage(filePath, data.byteLength);
    if (options.req) {
      getRequestContext(options.req).bodyTempFiles.push(filePath);
      (options.req as RequestWithBodyStorage)[REQUEST_BODY_STORAGE_SYMBOL] =
        storage;
    }
    return storage;
  }

  const memStorage = new MemoryBodyStorage(data);
  if (options.req) {
    (options.req as RequestWithBodyStorage)[REQUEST_BODY_STORAGE_SYMBOL] =
      memStorage;
  }
  return memStorage;
}

/** Reads an incoming Express request body into a reusable `BodyStorage` (returning existing storage on retries). */
export async function getOrLoadRequestBodyStorage(
  req: Request,
  options: Omit<BodyStorageOptions, 'req'> = {},
): Promise<BodyStorage> {
  const carrier = req as RequestWithBodyStorage;
  if (carrier[REQUEST_BODY_STORAGE_SYMBOL]) {
    return carrier[REQUEST_BODY_STORAGE_SYMBOL]!;
  }

  if (Buffer.isBuffer(carrier.rawBodyBuffer)) {
    return createBodyStorage(carrier.rawBodyBuffer, {...options, req});
  }
  if (Buffer.isBuffer(carrier.rawBody)) {
    return createBodyStorage(carrier.rawBody, {...options, req});
  }
  if (Buffer.isBuffer(req.body)) {
    return createBodyStorage(req.body, {...options, req});
  }
  if (typeof req.body === 'string') {
    return createBodyStorage(Buffer.from(req.body, 'utf8'), {...options, req});
  }
  if (req.body !== undefined && req.readableEnded) {
    const serialized = Buffer.from(JSON.stringify(req.body), 'utf8');
    return createBodyStorage(serialized, {...options, req});
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
    );
  }
  const combined = Buffer.concat(chunks);
  return createBodyStorage(combined, {...options, req});
}

/**
 * Streaming JSON top-level `"model"` key counter (`jsonModelKeyCounter` from `new-api/middleware/distributor.go`).
 * Decodes escaped keys via `JSON.parse` so `"\u006dodel"` is counted identically to `"model"`.
 */
export class JsonTopLevelModelKeyCounter {
  private depth = 0;
  private rootObject = false;
  private inString = false;
  private escaped = false;
  private expectingKey = false;
  private isKey = false;
  private readonly keyBuf = Buffer.alloc(48);
  private keyLen = 0;
  count = 0;

  write(chunk: Uint8Array): void {
    for (let i = 0; i < chunk.length; i++) {
      const current = chunk[i];
      if (this.inString) {
        if (this.isKey) {
          if (this.keyLen < this.keyBuf.length) {
            this.keyBuf[this.keyLen] = current;
          }
          this.keyLen += 1;
        }
        if (this.escaped) {
          this.escaped = false;
          continue;
        }
        if (current === 0x5c /* '\\' */) {
          this.escaped = true;
          continue;
        }
        if (current !== 0x22 /* '"' */) {
          continue;
        }
        this.inString = false;
        if (this.isKey) {
          if (this.keyLen <= this.keyBuf.length) {
            try {
              const decoded = JSON.parse(
                this.keyBuf.subarray(0, this.keyLen).toString('utf8'),
              ) as unknown;
              if (decoded === 'model') {
                this.count += 1;
              }
            } catch {
              // Malformed string handled by full JSON validation.
            }
          }
          this.expectingKey = false;
          this.isKey = false;
        }
        continue;
      }

      switch (current) {
        case 0x22 /* '"' */:
          this.inString = true;
          this.isKey = this.rootObject && this.depth === 1 && this.expectingKey;
          if (this.isKey) {
            this.keyBuf[0] = 0x22;
            this.keyLen = 1;
          }
          break;
        case 0x7b /* '{' */:
          this.depth += 1;
          if (this.depth === 1) {
            this.rootObject = true;
            this.expectingKey = true;
          }
          break;
        case 0x5b /* '[' */:
          this.depth += 1;
          break;
        case 0x7d /* '}' */:
        case 0x5d /* ']' */:
          this.depth -= 1;
          break;
        case 0x2c /* ',' */:
          if (this.depth === 1) {
            this.expectingKey = true;
          }
          break;
        default:
          break;
      }
    }
  }
}

/** Counts top-level `"model"` keys across a `Buffer` or `BodyStorage` (using bounded windows on disk). */
export async function countBodyTopLevelModelKeys(
  storage: BodyStorage,
): Promise<number> {
  const counter = new JsonTopLevelModelKeyCounter();
  if (storage.isDisk()) {
    const total = storage.size();
    for (let offset = 0; offset < total; offset += DISK_JSON_SCAN_CHUNK_BYTES) {
      const win = await storage.readWindow(offset, DISK_JSON_SCAN_CHUNK_BYTES);
      if (win.byteLength === 0) {
        break;
      }
      counter.write(win);
    }
    return counter.count;
  }
  const buf = await storage.bytes();
  counter.write(buf);
  return counter.count;
}

/**
 * Extracts requested top-level JSON fields (`ReadBodyJSONFields`), scanning disk-backed payloads
 * through bounded `readWindow` chunks and validating JSON structure.
 * Also enforces that `"model"` is not provided more than once at the top level (`"model must be provided once"`).
 */
export async function readBodyJsonFields(
  storage: BodyStorage,
  fields: readonly string[],
  options: {checkDuplicateModelKey?: boolean} = {},
): Promise<Record<string, unknown>> {
  if (storage.size() === 0) {
    return {};
  }

  if (options.checkDuplicateModelKey) {
    const modelKeyCount = await countBodyTopLevelModelKeys(storage);
    if (modelKeyCount > 1) {
      throw new Error('model must be provided once');
    }
  }

  if (storage.isDisk() && fields.length > 0) {
    // Fast bounded-window scan for top-level scalar fields at the front of large disk-backed JSON payloads
    // (e.g., 20 MB base64 image chat requests where `"model"` is in the first 64 KB), while still validating syntax.
    const extracted = await scanTopLevelScalarFieldsFromDisk(storage, fields);
    if (extracted.valid) {
      return extracted.values;
    }
    throw new Error('invalid JSON request body');
  }

  const rawBytes = await storage.bytes();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    throw new Error('invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(record, field)) {
      out[field] = record[field];
    }
  }
  return out;
}

async function scanTopLevelScalarFieldsFromDisk(
  storage: BodyStorage,
  fields: readonly string[],
): Promise<{valid: boolean; values: Record<string, unknown>}> {
  const wanted = new Set(fields);
  const found: Record<string, unknown> = {};
  const total = storage.size();

  // Stream through bounded windows to capture small top-level scalar values (`"model"`, `"group"`)
  // without holding multi-megabyte string values (like base64 images) in a parsed AST!
  let depth = 0;
  let rootObject = false;
  let inString = false;
  let escaped = false;
  let state: 'expect_key' | 'after_key' | 'expect_val' | 'in_val' =
    'expect_key';
  let currentKey = '';
  let captureBuf: number[] | null = null;
  const maxCaptureBytes = 4096;

  for (let offset = 0; offset < total; offset += DISK_JSON_SCAN_CHUNK_BYTES) {
    const chunk = await storage.readWindow(offset, DISK_JSON_SCAN_CHUNK_BYTES);
    if (chunk.byteLength === 0) {
      break;
    }
    for (let i = 0; i < chunk.byteLength; i++) {
      const b = chunk[i];
      if (inString) {
        if (captureBuf && captureBuf.length < maxCaptureBytes) {
          captureBuf.push(b);
        }
        if (escaped) {
          escaped = false;
          continue;
        }
        if (b === 0x5c) {
          escaped = true;
          continue;
        }
        if (b === 0x22) {
          inString = false;
          if (depth === 1 && state === 'expect_key' && captureBuf) {
            try {
              currentKey = JSON.parse(
                Buffer.from(captureBuf).toString('utf8'),
              ) as string;
            } catch {
              return {valid: false, values: {}};
            }
            captureBuf = null;
            state = 'after_key';
          } else if (depth === 1 && state === 'in_val' && captureBuf) {
            if (wanted.has(currentKey) && !(currentKey in found)) {
              try {
                found[currentKey] = JSON.parse(
                  Buffer.from(captureBuf).toString('utf8'),
                );
              } catch {
                return {valid: false, values: {}};
              }
            }
            captureBuf = null;
            state = 'expect_key';
          }
        }
        continue;
      }

      // Skip ASCII whitespace outside strings
      if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
        continue;
      }

      if (depth === 1 && state === 'after_key') {
        if (b === 0x3a /* ':' */) {
          state = 'expect_val';
          continue;
        }
        return {valid: false, values: {}};
      }

      if (depth === 1 && state === 'expect_val') {
        if (b === 0x22 /* '"' */) {
          inString = true;
          state = 'in_val';
          captureBuf = wanted.has(currentKey) ? [0x22] : null;
          continue;
        }
        if (b === 0x7b /* '{' */ || b === 0x5b /* '[' */) {
          depth += 1;
          state = 'in_val';
          continue;
        }
        state = 'in_val';
        captureBuf = wanted.has(currentKey) ? [b] : null;
        continue;
      }

      if (depth === 1 && state === 'in_val') {
        if (b === 0x2c /* ',' */ || b === 0x7d /* '}' */) {
          if (captureBuf && wanted.has(currentKey) && !(currentKey in found)) {
            try {
              found[currentKey] = JSON.parse(
                Buffer.from(captureBuf).toString('utf8').trim(),
              );
            } catch {
              return {valid: false, values: {}};
            }
          }
          captureBuf = null;
          if (b === 0x2c) {
            state = 'expect_key';
          } else {
            depth -= 1;
          }
          continue;
        }
        if (captureBuf && captureBuf.length < maxCaptureBytes) {
          captureBuf.push(b);
        }
        continue;
      }

      switch (b) {
        case 0x22 /* '"' */:
          inString = true;
          if (rootObject && depth === 1 && state === 'expect_key') {
            captureBuf = [0x22];
          } else {
            captureBuf = null;
          }
          break;
        case 0x7b /* '{' */:
          depth += 1;
          if (depth === 1) {
            rootObject = true;
            state = 'expect_key';
          }
          break;
        case 0x5b /* '[' */:
          depth += 1;
          break;
        case 0x7d /* '}' */:
        case 0x5d /* ']' */:
          depth -= 1;
          if (depth < 0) {
            return {valid: false, values: {}};
          }
          break;
        case 0x2c /* ',' */:
          if (depth === 1) {
            state = 'expect_key';
          }
          break;
        default:
          break;
      }
    }
  }

  if (inString || depth !== 0) {
    return {valid: false, values: {}};
  }
  return {valid: true, values: found};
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
      const carrier = req as RequestWithBodyStorage;
      const attachedStorage = carrier[REQUEST_BODY_STORAGE_SYMBOL];
      carrier[REQUEST_BODY_STORAGE_SYMBOL] = undefined;
      if (attachedStorage) {
        void attachedStorage.close();
      }

      const files = getRequestContext(req).bodyTempFiles.splice(0);
      for (const filePath of files) {
        if (attachedStorage?.filePath() === filePath) {
          continue;
        }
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
