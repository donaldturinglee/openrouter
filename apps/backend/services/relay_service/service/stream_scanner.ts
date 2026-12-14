import type {Request, Response} from 'express';

import {
  StreamEndReason,
  type RelayInfo,
  type StreamStatus,
} from './relay_info.js';

/** Base per-write deadline (`30s`) + sliding client drain rate (`8 KiB/s`) (`stream_scanner.go`). */
export const STREAM_WRITE_TIMEOUT_MS = 30_000;
export const STREAM_MIN_CLIENT_RATE_BYTES_PER_SEC = 8 * 1024;
export const DEFAULT_PING_INTERVAL_SECONDS = 10;
export const MAX_EARLY_KEEPALIVE_MS = 120 * 60 * 1000;
export const MAX_STREAM_PING_MS = 30 * 60 * 1000;

const SSE_HEADERS_SET_SYMBOL = Symbol('openrouter.sseHeadersSet');
const STREAM_WRITER_SYMBOL = Symbol('openrouter.streamWriter');

function getOrCreateStreamWriter(res: Response): {
  lock: AsyncWriteLock;
  budget: StreamWriteBudget;
} {
  const carrier = res as Response & {
    [STREAM_WRITER_SYMBOL]?: {lock: AsyncWriteLock; budget: StreamWriteBudget};
  };
  if (!carrier[STREAM_WRITER_SYMBOL]) {
    carrier[STREAM_WRITER_SYMBOL] = {
      lock: new AsyncWriteLock(),
      budget: new StreamWriteBudget(),
    };
  }
  return carrier[STREAM_WRITER_SYMBOL];
}

/**
 * Sliding per-write timeout budget (`30s + bytes / 8KiB/s`, `new-api/relay/helper/stream_scanner.go:StreamWriteBudget`).
 * Accumulates back-to-back write sizes when `drainByMs > nowMs` so multi-MB chunks never starve legitimate slow clients,
 * while disconnecting stalled clients once `drainByMs + 30s` elapses.
 */
export class StreamWriteBudget {
  private drainByMs = 0;

  computeTimeoutMs(nowMs: number, byteCount: number): number {
    if (this.drainByMs < nowMs) {
      this.drainByMs = nowMs;
    }
    const transferMs = Math.ceil(
      (Math.max(0, byteCount) * 1000) / STREAM_MIN_CLIENT_RATE_BYTES_PER_SEC,
    );
    this.drainByMs += transferMs;
    return Math.max(1, this.drainByMs + STREAM_WRITE_TIMEOUT_MS - nowMs);
  }
}

/** Simple async mutex ensuring serialized writes between `: PING\n\n` ticks and SSE data frames. */
export class AsyncWriteLock {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Idempotently commits standard SSE headers (`SetEventStreamHeaders`). */
export function setEventStreamHeaders(
  res: Response,
  upstreamHeaders?: Headers,
): void {
  const carrier = res as Response & {[SSE_HEADERS_SET_SYMBOL]?: boolean};
  if (carrier[SSE_HEADERS_SET_SYMBOL]) {
    return;
  }
  carrier[SSE_HEADERS_SET_SYMBOL] = true;

  if (!res.headersSent) {
    if (upstreamHeaders) {
      const reasoningIncluded = upstreamHeaders.get('x-reasoning-included');
      if (reasoningIncluded) {
        res.setHeader('X-Reasoning-Included', reasoningIncluded);
      }
      const codexTurnState = upstreamHeaders.get('x-codex-turn-state');
      if (codexTurnState) {
        res.setHeader('X-Codex-Turn-State', codexTurnState);
      }
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
  }
}

export function hasSseHeadersCommitted(res: Response): boolean {
  const carrier = res as Response & {[SSE_HEADERS_SET_SYMBOL]?: boolean};
  return Boolean(carrier[SSE_HEADERS_SET_SYMBOL]) || res.headersSent;
}

/** Writes raw bytes/string to Express `res` under a sliding `StreamWriteBudget` timeout. */
export async function writeWithStreamBudget(
  res: Response,
  budget: StreamWriteBudget,
  payload: string | Uint8Array,
): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    throw new Error('response stream already closed');
  }
  const byteLen =
    typeof payload === 'string'
      ? Buffer.byteLength(payload, 'utf8')
      : payload.byteLength;
  const timeoutMs = budget.computeTimeoutMs(Date.now(), byteLen);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`stream write timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };

    res.once('error', onError);
    const flushed = res.write(payload, (writeErr) => {
      res.removeListener('error', onError);
      if (writeErr) {
        clearTimeout(timer);
        reject(writeErr);
        return;
      }
      if (flushed) {
        clearTimeout(timer);
        resolve();
      }
    });

    if (!flushed) {
      res.once('drain', () => {
        res.removeListener('error', onError);
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

/** Writes a raw SSE frame (`event: ...\ndata: ...\n\n` or `data: ...\n\n`) under the response's write lock and budget. */
export async function writeSseLine(
  res: Response,
  rawSseText: string,
): Promise<void> {
  const writer = getOrCreateStreamWriter(res);
  await writer.lock.runExclusive(async () => {
    await writeWithStreamBudget(res, writer.budget, rawSseText);
  });
}

/** Writes a protocol-formatted error frame when SSE headers were already sent (e.g. early keepalive). */
export async function writeRelayStreamError(
  res: Response,
  errorPayload: Record<string, unknown>,
  anthropicEnvelope = false,
): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  setEventStreamHeaders(res);
  const writer = getOrCreateStreamWriter(res);
  try {
    await writer.lock.runExclusive(async () => {
      if (anthropicEnvelope) {
        const body = {
          type: 'error',
          error: {
            type:
              typeof errorPayload.type === 'string' && errorPayload.type !== ''
                ? errorPayload.type
                : 'new_api_error',
            message:
              typeof errorPayload.message === 'string'
                ? errorPayload.message
                : 'Stream error',
          },
        };
        await writeWithStreamBudget(
          res,
          writer.budget,
          `event: error\ndata: ${JSON.stringify(body)}\n\n`,
        );
      } else {
        await writeWithStreamBudget(
          res,
          writer.budget,
          `data: ${JSON.stringify({error: errorPayload})}\n\n`,
        );
        await writeWithStreamBudget(res, writer.budget, 'data: [DONE]\n\n');
      }
    });
  } catch {
    // Client already disconnected
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Early pre-stream `: PING\n\n` keepalive controller (`StartStreamKeepAlive`),
 * ticking while waiting for slow upstream TTFT and cleanly draining before business SSE writes begin.
 */
export class EarlyStreamKeepAlive {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly writeLock: AsyncWriteLock;
  private readonly budget: StreamWriteBudget;
  private readonly startedAtMs = Date.now();

  constructor(
    private readonly res: Response,
    pingIntervalSeconds: number,
  ) {
    const writer = getOrCreateStreamWriter(res);
    this.writeLock = writer.lock;
    this.budget = writer.budget;
    const intervalMs =
      (pingIntervalSeconds > 0
        ? pingIntervalSeconds
        : DEFAULT_PING_INTERVAL_SECONDS) * 1000;
    setEventStreamHeaders(res);
    this.timer = setInterval(() => {
      if (
        this.stopped ||
        this.res.writableEnded ||
        this.res.destroyed ||
        Date.now() - this.startedAtMs > MAX_EARLY_KEEPALIVE_MS
      ) {
        void this.stop();
        return;
      }
      void this.writeLock.runExclusive(async () => {
        if (this.stopped || this.res.writableEnded || this.res.destroyed) {
          return;
        }
        try {
          await writeWithStreamBudget(this.res, this.budget, ': PING\n\n');
        } catch {
          this.stopped = true;
          if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
          }
        }
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  /** Stops the early keepalive timer and waits for any in-flight `: PING\n\n` write to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.writeLock.runExclusive(() => undefined);
  }
}

export interface StreamDataController {
  /** Marks the stream as logically completed (`StreamEndReason.Done`). */
  done(): void;
  /** Stops scanning early due to handler decision (`StreamEndReason.HandlerStop`). */
  stop(err?: Error): void;
  /** Records a non-fatal chunk processing error without aborting the stream. */
  recordError(message: string): void;
  /** Writes a serialized SSE `data: <payload>\n\n` frame under the stream's write lock and sliding budget. */
  writeSseData(data: string): Promise<void>;
}

export interface StreamScannerOptions {
  readonly req: Request;
  readonly res: Response;
  readonly upstreamResp: globalThis.Response;
  readonly abortController: AbortController;
  readonly info: RelayInfo;
  readonly maxBufferMb: number;
  readonly streamingTimeoutSeconds: number;
  readonly pingIntervalEnabled: boolean;
  readonly pingIntervalSeconds: number;
  readonly earlyKeepAlive?: EarlyStreamKeepAlive | null;
  readonly onDataLine: (
    data: string,
    ctrl: StreamDataController,
  ) => Promise<void> | void;
}

export interface RawLineStreamScannerOptions {
  readonly res: Response;
  readonly upstreamBody: ReadableStream<Uint8Array> | null;
  readonly info: RelayInfo;
  readonly streamingTimeoutSeconds: number;
  readonly maxBufferMb: number;
  readonly pingEnabled: boolean;
  readonly pingIntervalSeconds: number;
  readonly abortAttempt: () => void;
  readonly onLine: (line: string) => Promise<boolean> | boolean;
}

async function runRawLineStreamScanner(
  opts: RawLineStreamScannerOptions,
): Promise<{
  status: StreamStatus;
  writeSseFrame: (rawSseText: string) => Promise<void>;
}> {
  const {
    res,
    upstreamBody,
    info,
    streamingTimeoutSeconds,
    maxBufferMb,
    pingEnabled,
    pingIntervalSeconds,
    abortAttempt,
    onLine,
  } = opts;

  const writer = getOrCreateStreamWriter(res);
  const maxBufferBytes = Math.max(1, maxBufferMb) * 1024 * 1024;
  const idleTimeoutMs =
    streamingTimeoutSeconds > 0 ? streamingTimeoutSeconds * 1000 : 0;

  const status: StreamStatus = {
    endReason: StreamEndReason.None,
    responseOutcome: '',
    errors: [],
  };

  const writeSseFrame = async (rawSseText: string): Promise<void> => {
    await writer.lock.runExclusive(async () => {
      await writeWithStreamBudget(res, writer.budget, rawSseText);
    });
  };

  const reader = upstreamBody?.getReader();
  if (!reader) {
    status.endReason = StreamEndReason.Eof;
    status.responseOutcome = 'completed';
    info.streamStatus = status;
    return {status, writeSseFrame};
  }

  let handlerStoppedEarly = false;
  let clientDisconnected = false;
  let idleTimedOut = false;
  let pingFailed = false;

  let resolveAbortSignal!: () => void;
  const abortWakeupPromise = new Promise<'aborted'>((resolve) => {
    resolveAbortSignal = () => resolve('aborted');
  });

  const onClientClose = () => {
    if (!res.writableEnded && !handlerStoppedEarly) {
      clientDisconnected = true;
      abortAttempt();
      resolveAbortSignal();
      void reader.cancel().catch(() => undefined);
    }
  };
  const clientSocket = res.socket;
  res.on('close', onClientClose);
  clientSocket?.on('close', onClientClose);

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (idleTimeoutMs <= 0) {
      return;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      abortAttempt();
      resolveAbortSignal();
      void reader.cancel().catch(() => undefined);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const pingStartMs = Date.now();
  if (pingEnabled && !info.disablePing && info.isStream) {
    const intervalMs =
      (pingIntervalSeconds > 0
        ? pingIntervalSeconds
        : DEFAULT_PING_INTERVAL_SECONDS) * 1000;
    pingTimer = setInterval(() => {
      if (
        clientDisconnected ||
        idleTimedOut ||
        handlerStoppedEarly ||
        res.writableEnded ||
        Date.now() - pingStartMs > MAX_STREAM_PING_MS
      ) {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        return;
      }
      void writer.lock.runExclusive(async () => {
        if (res.writableEnded || res.destroyed) {
          return;
        }
        try {
          setEventStreamHeaders(res);
          await writeWithStreamBudget(res, writer.budget, ': PING\n\n');
        } catch (err) {
          pingFailed = true;
          status.endError = err instanceof Error ? err.message : String(err);
          abortAttempt();
          void reader.cancel().catch(() => undefined);
        }
      });
    }, intervalMs);
    pingTimer.unref?.();
  }

  const decoder = new TextDecoder('utf-8');
  let pendingText = '';
  let pendingUtf8Bytes = 0;

  const dispatchRawLine = async (rawLine: string): Promise<boolean> => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() !== '') {
      info.receivedResponseCount += 1;
    }
    const keepGoing = await onLine(line);
    if (!keepGoing) {
      handlerStoppedEarly = true;
      status.endReason = StreamEndReason.Done;
      if (!status.responseOutcome) {
        status.responseOutcome = 'completed';
      }
      return false;
    }
    return true;
  };

  resetIdleTimer();

  try {
    while (true) {
      const readRace = await Promise.race([reader.read(), abortWakeupPromise]);
      if (readRace === 'aborted') {
        break;
      }
      const {done, value} = readRace;
      resetIdleTimer();

      if (done) {
        pendingText += decoder.decode();
        if (pendingText.length > 0) {
          const keepGoing = await dispatchRawLine(pendingText);
          pendingText = '';
          pendingUtf8Bytes = 0;
          if (!keepGoing) {
            break;
          }
        }
        if (status.endReason === StreamEndReason.None) {
          status.endReason = StreamEndReason.Eof;
          if (!status.responseOutcome) {
            status.responseOutcome = 'completed';
          }
        }
        break;
      }

      if (!value || value.byteLength === 0) {
        continue;
      }

      pendingUtf8Bytes += value.byteLength;
      if (pendingUtf8Bytes > maxBufferBytes) {
        status.endReason = StreamEndReason.ScannerError;
        status.responseOutcome = 'failed';
        status.endError = `stream line exceeded ${maxBufferMb} MiB limit`;
        abortAttempt();
        await reader.cancel().catch(() => undefined);
        break;
      }

      pendingText += decoder.decode(value, {stream: true});
      let newlineIdx = pendingText.indexOf('\n');
      let stopNow = false;
      while (newlineIdx !== -1) {
        const line = pendingText.slice(0, newlineIdx);
        pendingText = pendingText.slice(newlineIdx + 1);
        pendingUtf8Bytes = Buffer.byteLength(pendingText, 'utf8');
        const keepGoing = await dispatchRawLine(line);
        if (!keepGoing) {
          stopNow = true;
          break;
        }
        newlineIdx = pendingText.indexOf('\n');
      }
      if (stopNow) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch (err) {
    if (idleTimedOut) {
      status.endReason = StreamEndReason.Timeout;
      status.responseOutcome = 'failed';
      status.endError = `streaming timeout (${streamingTimeoutSeconds}s)`;
    } else if (pingFailed) {
      status.endReason = StreamEndReason.PingFail;
      status.responseOutcome = 'failed';
    } else if (clientDisconnected || res.destroyed || res.writableEnded) {
      status.endReason = StreamEndReason.ClientGone;
      status.responseOutcome = 'cancelled';
    } else if (status.endReason === StreamEndReason.None) {
      const errMsg = err instanceof Error ? err.message : String(err);
      status.endError = errMsg;
      status.errors.push(errMsg);
      status.endReason = errMsg.startsWith('stream write timeout')
        ? StreamEndReason.ClientGone
        : StreamEndReason.ScannerError;
      status.responseOutcome = 'failed';
    }
  } finally {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    if (pingTimer) {
      clearInterval(pingTimer);
    }
    res.removeListener('close', onClientClose);
    clientSocket?.removeListener('close', onClientClose);
  }

  if (idleTimedOut && status.endReason !== StreamEndReason.Done) {
    status.endReason = StreamEndReason.Timeout;
    status.responseOutcome = 'failed';
  } else if (pingFailed && status.endReason !== StreamEndReason.Done) {
    status.endReason = StreamEndReason.PingFail;
    status.responseOutcome = 'failed';
  } else if (clientDisconnected) {
    if (
      handlerStoppedEarly &&
      status.responseOutcome === 'completed' &&
      status.errors.length === 0
    ) {
      status.endReason = StreamEndReason.Done;
    } else {
      status.endReason = StreamEndReason.ClientGone;
      status.responseOutcome = 'cancelled';
    }
  }

  info.streamStatus = status;
  return {status, writeSseFrame};
}

/**
 * Production-grade SSE `StreamScannerHandler` (`new-api/relay/helper/stream_scanner.go`):
 * - Scans arbitrarily long lines up to `maxBufferMb` (`128 MiB` default, never truncating valid large chunks)
 * - Serializes `: PING\n\n` keepalive ticks and `onDataLine` writes under a single `AsyncWriteLock`
 * - Enforces sliding per-write client drain deadlines (`30s + bytes / 8KiB/s`) and idle upstream chunk timeout (`STREAMING_TIMEOUT`)
 * - Immediately calls `abortController.abort()` + cancels the upstream reader when the client disconnects
 * - Records `FirstResponseTime` (TTFT) and exact `StreamStatus` end reason.
 */
export async function runStreamScannerHandler(
  opts: StreamScannerOptions | RawLineStreamScannerOptions,
): Promise<{
  status: StreamStatus;
  writeSseFrame: (rawSseText: string) => Promise<void>;
}> {
  if ('onLine' in opts) {
    return runRawLineStreamScanner(opts);
  }

  const {
    req: _req,
    res,
    upstreamResp,
    abortController,
    info,
    maxBufferMb,
    streamingTimeoutSeconds,
    pingIntervalEnabled,
    pingIntervalSeconds,
    earlyKeepAlive,
    onDataLine,
  } = opts;

  if (earlyKeepAlive) {
    await earlyKeepAlive.stop();
  }

  setEventStreamHeaders(res, upstreamResp.headers);

  const maxBufferBytes = Math.max(1, maxBufferMb) * 1024 * 1024;
  const idleTimeoutMs =
    streamingTimeoutSeconds > 0 ? streamingTimeoutSeconds * 1000 : 0;

  const writer = getOrCreateStreamWriter(res);
  const writeLock = writer.lock;
  const writeBudget = writer.budget;

  const status: StreamStatus = {
    endReason: StreamEndReason.None,
    responseOutcome: '',
    errors: [],
  };

  let handlerMarkedDone = false;
  let handlerStopped = false;
  let clientDisconnected = false;
  let idleTimedOut = false;
  let pingFailed = false;

  const writeSseFrame = async (rawSseText: string): Promise<void> => {
    await writeLock.runExclusive(async () => {
      await writeWithStreamBudget(res, writeBudget, rawSseText);
    });
  };

  const controller: StreamDataController = {
    done() {
      handlerMarkedDone = true;
      status.responseOutcome = 'completed';
    },
    stop(err?: Error) {
      handlerStopped = true;
      if (err) {
        status.endError = err.message;
        status.errors.push(err.message);
      }
    },
    recordError(message: string) {
      status.errors.push(message);
    },
    async writeSseData(data: string) {
      await writeWithStreamBudget(res, writeBudget, `data: ${data}\n\n`);
      info.incrSendResponseCount();
    },
  };

  const reader = upstreamResp.body?.getReader();
  if (!reader) {
    status.endReason = StreamEndReason.Eof;
    status.responseOutcome = 'completed';
    info.streamStatus = status;
    return {status, writeSseFrame};
  }

  let resolveAbortSignal!: () => void;
  const abortWakeupPromise = new Promise<'aborted'>((resolve) => {
    resolveAbortSignal = () => resolve('aborted');
  });

  const onClientClose = () => {
    if (!res.writableEnded && !handlerMarkedDone) {
      clientDisconnected = true;
      abortController.abort();
      resolveAbortSignal();
      void reader.cancel().catch(() => undefined);
    }
  };
  const clientSocket = res.socket;
  res.on('close', onClientClose);
  clientSocket?.on('close', onClientClose);

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (idleTimeoutMs <= 0) {
      return;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      abortController.abort();
      resolveAbortSignal();
      void reader.cancel().catch(() => undefined);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const pingStartMs = Date.now();
  if (pingIntervalEnabled && !info.disablePing) {
    const intervalMs =
      (pingIntervalSeconds > 0
        ? pingIntervalSeconds
        : DEFAULT_PING_INTERVAL_SECONDS) * 1000;
    pingTimer = setInterval(() => {
      if (
        clientDisconnected ||
        idleTimedOut ||
        handlerStopped ||
        res.writableEnded ||
        Date.now() - pingStartMs > MAX_STREAM_PING_MS
      ) {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        return;
      }
      void writeLock.runExclusive(async () => {
        if (res.writableEnded || res.destroyed) {
          return;
        }
        try {
          await writeWithStreamBudget(res, writeBudget, ': PING\n\n');
        } catch (err) {
          pingFailed = true;
          status.endError = err instanceof Error ? err.message : String(err);
          abortController.abort();
          void reader.cancel().catch(() => undefined);
        }
      });
    }, intervalMs);
    pingTimer.unref?.();
  }

  const decoder = new TextDecoder('utf-8');
  let pendingText = '';
  let pendingUtf8Bytes = 0;

  const processLine = async (rawLine: string): Promise<'continue' | 'stop'> => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (trimmed === '') {
      return 'continue';
    }

    let data: string;
    if (line.startsWith('data:')) {
      data = line.slice(5).trim();
    } else if (trimmed === '[DONE]') {
      data = '[DONE]';
    } else {
      return 'continue';
    }

    if (data === '') {
      return 'continue';
    }
    if (data === '[DONE]') {
      handlerMarkedDone = true;
      status.endReason = StreamEndReason.Done;
      status.responseOutcome = 'completed';
      return 'stop';
    }

    info.setFirstResponseTime();
    info.receivedResponseCount += 1;

    await writeLock.runExclusive(async () => {
      await onDataLine(data, controller);
    });

    if (handlerStopped) {
      status.endReason = StreamEndReason.HandlerStop;
      return 'stop';
    }
    if (handlerMarkedDone) {
      status.endReason = StreamEndReason.Done;
      status.responseOutcome = 'completed';
      return 'stop';
    }
    return 'continue';
  };

  resetIdleTimer();

  try {
    while (true) {
      const readRace = await Promise.race([reader.read(), abortWakeupPromise]);
      if (readRace === 'aborted') {
        break;
      }
      const {done, value} = readRace;
      resetIdleTimer();

      if (done) {
        pendingText += decoder.decode();
        if (pendingText.length > 0) {
          const outcome = await processLine(pendingText);
          pendingText = '';
          pendingUtf8Bytes = 0;
          if (outcome === 'stop') {
            break;
          }
        }
        if (status.endReason === StreamEndReason.None) {
          status.endReason = StreamEndReason.Eof;
          if (!status.responseOutcome) {
            status.responseOutcome = 'completed';
          }
        }
        break;
      }

      if (!value || value.byteLength === 0) {
        continue;
      }

      pendingUtf8Bytes += value.byteLength;
      if (pendingUtf8Bytes > maxBufferBytes) {
        status.endReason = StreamEndReason.ScannerError;
        status.responseOutcome = 'failed';
        status.endError = `stream line exceeded ${maxBufferMb} MiB limit`;
        abortController.abort();
        await reader.cancel().catch(() => undefined);
        break;
      }

      pendingText += decoder.decode(value, {stream: true});

      let newlineIdx = pendingText.indexOf('\n');
      let shouldStop = false;
      while (newlineIdx !== -1) {
        const line = pendingText.slice(0, newlineIdx);
        pendingText = pendingText.slice(newlineIdx + 1);
        pendingUtf8Bytes = Buffer.byteLength(pendingText, 'utf8');

        const outcome = await processLine(line);
        if (outcome === 'stop') {
          shouldStop = true;
          break;
        }
        newlineIdx = pendingText.indexOf('\n');
      }

      if (shouldStop) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch (err) {
    if (idleTimedOut) {
      status.endReason = StreamEndReason.Timeout;
      status.responseOutcome = 'failed';
      status.endError = `streaming timeout (${streamingTimeoutSeconds}s)`;
    } else if (pingFailed) {
      status.endReason = StreamEndReason.PingFail;
      status.responseOutcome = 'failed';
    } else if (
      clientDisconnected ||
      res.destroyed ||
      res.writableEnded ||
      (err instanceof Error &&
        (err.message === 'response stream already closed' ||
          (err as NodeJS.ErrnoException).code === 'ECONNRESET' ||
          (err as NodeJS.ErrnoException).code === 'EPIPE'))
    ) {
      status.endReason = StreamEndReason.ClientGone;
      status.responseOutcome = 'cancelled';
    } else if (status.endReason === StreamEndReason.None) {
      // Distinguish handler-thrown errors vs upstream stream read errors
      const errMsg = err instanceof Error ? err.message : String(err);
      status.endError = errMsg;
      status.errors.push(errMsg);
      status.endReason = errMsg.startsWith('stream write timeout')
        ? StreamEndReason.ClientGone
        : StreamEndReason.ScannerError;
      status.responseOutcome = 'failed';
    }
  } finally {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    if (pingTimer) {
      clearInterval(pingTimer);
    }
    res.removeListener('close', onClientClose);
    clientSocket?.removeListener('close', onClientClose);
  }

  if (idleTimedOut && status.endReason !== StreamEndReason.Done) {
    status.endReason = StreamEndReason.Timeout;
    status.responseOutcome = 'failed';
  } else if (pingFailed && status.endReason !== StreamEndReason.Done) {
    status.endReason = StreamEndReason.PingFail;
    status.responseOutcome = 'failed';
  } else if (clientDisconnected) {
    // Race fix (`stream_scanner.go:357-362`): if `[DONE]` was already reached cleanly without errors, keep `'done'`.
    if (
      handlerMarkedDone &&
      status.responseOutcome === 'completed' &&
      status.errors.length === 0
    ) {
      status.endReason = StreamEndReason.Done;
    } else {
      status.endReason = StreamEndReason.ClientGone;
      status.responseOutcome = 'cancelled';
    }
  }

  info.streamStatus = status;
  return {status, writeSseFrame};
}
