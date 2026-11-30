import type {NextFunction, Request, RequestHandler, Response} from 'express';

import type {RateLimitSettings} from '../../infrastructure/configuration/application.js';
import type {ValkeyClientLike} from '../database/valkey.js';
import {createMessage, sendConsoleStatusError} from './envelopes.js';
import {getRequestContext} from './request_context.js';

/**Idle-key sweep window (`20m`) for the in-memory sliding-window rate limiter.*/
export const RATE_LIMIT_KEY_EXPIRATION_SECONDS = 20 * 60;

/**
 * Atomic Valkey fixed-window counter returning `{allowed(0|1), count, ttlSeconds}`:
 * `KEYS = [rateLimit:v2:<scope>:<mark>:<id>]`, `ARGV = [limit, windowSeconds]`.
 */
export const RATE_LIMIT_FIXED_WINDOW_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  ttl = redis.call('TTL', KEYS[1])
end
if count > tonumber(ARGV[1]) then
  return {0, count, ttl}
end
return {1, count, ttl}
`;

interface SlidingWindowEntry {
  timestamps: number[];
  lastSeenSeconds: number;
}

/**
 * In-process sliding-window rate limiter with LRU idle-key eviction (used when `VALKEY_URL` is
 * unset, and as the fail-open fallback exclusively for `EmailVerification`).
 */
export class InMemorySlidingWindowLimiter {
  private readonly store = new Map<string, SlidingWindowEntry>();
  private readonly maxKeys: number;
  private readonly nowSeconds: () => number;
  private janitorTimer?: NodeJS.Timeout;

  constructor(options?: {
    maxKeys?: number;
    janitorIntervalMs?: number;
    nowSeconds?: () => number;
  }) {
    this.maxKeys = options?.maxKeys ?? 32_768;
    this.nowSeconds =
      options?.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    const intervalMs = options?.janitorIntervalMs ?? 60_000;
    if (intervalMs > 0) {
      this.janitorTimer = setInterval(() => {
        this.sweepIdleKeys();
      }, intervalMs);
      this.janitorTimer.unref?.();
    }
  }

  /** Evaluates a sliding window of `limit` requests over `durationSeconds`. */
  allow(key: string, limit: number, durationSeconds: number): boolean {
    const now = this.nowSeconds();
    const existing = this.store.get(key);
    const windowStart = now - durationSeconds;

    if (existing) {
      while (
        existing.timestamps.length > 0 &&
        existing.timestamps[0] <= windowStart
      ) {
        existing.timestamps.shift();
      }
      existing.lastSeenSeconds = now;
      // Refresh LRU insertion order.
      this.store.delete(key);
      this.store.set(key, existing);

      if (existing.timestamps.length >= limit) {
        return false;
      }
      existing.timestamps.push(now);
      return true;
    }

    if (this.store.size >= this.maxKeys) {
      this.sweepIdleKeys();
      if (this.store.size >= this.maxKeys) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
    }

    this.store.set(key, {
      timestamps: [now],
      lastSeenSeconds: now,
    });
    return true;
  }

  /** Evicts keys idle for at least `RATE_LIMIT_KEY_EXPIRATION_SECONDS`. */
  sweepIdleKeys(): number {
    const cutoff = this.nowSeconds() - RATE_LIMIT_KEY_EXPIRATION_SECONDS;
    let evicted = 0;
    for (const [key, entry] of this.store) {
      if (entry.lastSeenSeconds <= cutoff) {
        this.store.delete(key);
        evicted += 1;
      } else {
        break;
      }
    }
    return evicted;
  }

  /** Stops the background idle-key janitor. */
  dispose(): void {
    if (this.janitorTimer) {
      clearInterval(this.janitorTimer);
      this.janitorTimer = undefined;
    }
    this.store.clear();
  }
}

/** Suite of Phase 1 rate-limiting middlewares for console, web, static, critical, and email routes. */
export interface RateLimiterSuite {
  readonly globalApi: RequestHandler;
  readonly globalWeb: RequestHandler;
  readonly globalStatic: RequestHandler;
  readonly critical: RequestHandler;
  readonly search: RequestHandler;
  readonly upload: RequestHandler;
  readonly download: RequestHandler;
  readonly emailVerification: RequestHandler;
  userCritical(scope: string): RequestHandler;
  dispose(): void;
}

/**
 * Builds all basic rate-limiting tiers backed by Valkey fixed-window Lua (`Retry-After`) or
 * in-memory sliding-window LRU. Every tier fails closed (`500`) on Valkey errors except
 * `emailVerification`, which falls back to its eagerly initialized in-memory limiter.
 */
export function createRateLimiterSuite(deps: {
  settings: RateLimitSettings;
  valkey?: ValkeyClientLike;
  nowSeconds?: () => number;
  onLogError?: (message: string) => void;
}): RateLimiterSuite {
  const memoryLimiter = new InMemorySlidingWindowLimiter({
    nowSeconds: deps.nowSeconds,
  });

  async function evaluateValkeyFixedWindow(
    valkeyKey: string,
    limit: number,
    durationSeconds: number,
  ): Promise<{allowed: boolean; ttlSeconds: number}> {
    const raw = await deps.valkey!.eval(
      RATE_LIMIT_FIXED_WINDOW_LUA,
      1,
      valkeyKey,
      String(limit),
      String(durationSeconds),
    );
    if (!Array.isArray(raw) || raw.length < 3) {
      throw new Error('Unexpected Valkey rate-limit Lua reply');
    }
    const allowed = Number(raw[0]) === 1;
    const ttl = Math.max(1, Number(raw[2]) || durationSeconds);
    return {allowed, ttlSeconds: ttl};
  }

  function buildIpLimiter(params: {
    mark: string;
    enabled: boolean;
    limit: number;
    durationSeconds: number;
  }): RequestHandler {
    if (!params.enabled) {
      return (_req, _res, next) => next();
    }
    return async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      const ip = getRequestContext(req).clientIp || req.ip || '127.0.0.1';
      if (deps.valkey) {
        try {
          const outcome = await evaluateValkeyFixedWindow(
            `rateLimit:v2:ip:${params.mark}:${ip}`,
            params.limit,
            params.durationSeconds,
          );
          if (!outcome.allowed) {
            res.setHeader('Retry-After', String(outcome.ttlSeconds));
            res.status(429).end();
            return;
          }
          next();
          return;
        } catch (error) {
          deps.onLogError?.(
            `[RATELIMIT] Valkey failure on ${params.mark}: ${error instanceof Error ? error.message : String(error)}`,
          );
          res.status(500).end();
          return;
        }
      }

      const allowed = memoryLimiter.allow(
        `ip:${params.mark}:${ip}`,
        params.limit,
        params.durationSeconds,
      );
      if (!allowed) {
        res.setHeader('Retry-After', String(params.durationSeconds));
        res.status(429).end();
        return;
      }
      next();
    };
  }

  function buildUserLimiter(params: {
    mark: string;
    enabled: boolean;
    limit: number;
    durationSeconds: number;
  }): RequestHandler {
    if (!params.enabled) {
      return (_req, _res, next) => next();
    }
    return async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      const userId = getRequestContext(req).userId ?? 0;
      if (userId <= 0) {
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

      if (deps.valkey) {
        try {
          const outcome = await evaluateValkeyFixedWindow(
            `rateLimit:v2:user:${params.mark}:${userId}`,
            params.limit,
            params.durationSeconds,
          );
          if (!outcome.allowed) {
            res.setHeader('Retry-After', String(outcome.ttlSeconds));
            res.status(429).end();
            return;
          }
          next();
          return;
        } catch (error) {
          deps.onLogError?.(
            `[RATELIMIT] Valkey failure on ${params.mark}: ${error instanceof Error ? error.message : String(error)}`,
          );
          res.status(500).end();
          return;
        }
      }

      const allowed = memoryLimiter.allow(
        `user:${params.mark}:${userId}`,
        params.limit,
        params.durationSeconds,
      );
      if (!allowed) {
        res.setHeader('Retry-After', String(params.durationSeconds));
        res.status(429).end();
        return;
      }
      next();
    };
  }

  const emailVerification: RequestHandler = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const ip = getRequestContext(req).clientIp || req.ip || '127.0.0.1';
    const limit = 2;
    const durationSeconds = 30;

    if (deps.valkey) {
      try {
        const outcome = await evaluateValkeyFixedWindow(
          `rateLimit:v2:ip:EV:${ip}`,
          limit,
          durationSeconds,
        );
        if (!outcome.allowed) {
          res.setHeader('Retry-After', String(outcome.ttlSeconds));
          sendConsoleStatusError(
            res,
            429,
            createMessage(
              'Please wait {{seconds}} seconds before requesting another verification code.',
              {seconds: outcome.ttlSeconds > 0 ? outcome.ttlSeconds : 30},
            ),
          );
          return;
        }
        next();
        return;
      } catch (error) {
        // EmailVerification explicitly falls back to in-memory limiting when Valkey is down.
        deps.onLogError?.(
          `[RATELIMIT] Valkey failure on EV, falling back to memory: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const allowed = memoryLimiter.allow(`EV:${ip}`, limit, durationSeconds);
    if (!allowed) {
      res.setHeader('Retry-After', String(durationSeconds));
      sendConsoleStatusError(
        res,
        429,
        createMessage(
          'Please wait before requesting another verification code.',
        ),
      );
      return;
    }
    next();
  };

  return {
    globalApi: buildIpLimiter({
      mark: 'GA',
      ...deps.settings.globalApi,
    }),
    globalWeb: buildIpLimiter({
      mark: 'GW',
      ...deps.settings.globalWeb,
    }),
    globalStatic: buildIpLimiter({
      mark: 'GS',
      ...deps.settings.globalStatic,
    }),
    critical: buildIpLimiter({
      mark: 'CT',
      ...deps.settings.critical,
    }),
    search: buildUserLimiter({
      mark: 'SR',
      ...deps.settings.search,
    }),
    upload: buildIpLimiter({
      mark: 'UP',
      enabled: true,
      limit: 10,
      durationSeconds: 60,
    }),
    download: buildIpLimiter({
      mark: 'DW',
      enabled: true,
      limit: 10,
      durationSeconds: 60,
    }),
    emailVerification,
    userCritical(scope: string): RequestHandler {
      return buildUserLimiter({
        mark: `UC:${scope}`,
        ...deps.settings.critical,
      });
    },
    dispose(): void {
      memoryLimiter.dispose();
    },
  };
}
