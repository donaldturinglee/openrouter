import * as crypto from 'node:crypto';
import type {Request, Response} from 'express';

import type {OptionCenter} from '../../services/system_service/service/option_service.js';
import type {ValkeyClientLike} from '../database/valkey.js';
import {sendOpenAiError} from '../security/token_auth_middleware.js';
import {getRequestContext} from './request_context.js';

/**
 * Valkey Lua token-bucket script for total model requests (`ROADMAP.md:357`):
 * `KEYS = [modelRateLimit:tb:<scopeKey>]`
 * `ARGV = [capacity, durationSeconds, nowMs]`
 * Returns `{allowed(0|1), retryAfterSeconds}`.
 */
export const MODEL_RATE_LIMIT_TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local durationSec = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local refillPerMs = capacity / (durationSec * 1000.0)

local data = redis.call('HMGET', key, 'tokens', 'lastMs')
local tokens = tonumber(data[1])
local lastMs = tonumber(data[2])

if tokens == nil or lastMs == nil then
  tokens = capacity
  lastMs = nowMs
else
  local elapsed = math.max(0, nowMs - lastMs)
  tokens = math.min(capacity, tokens + elapsed * refillPerMs)
  lastMs = nowMs
end

if tokens < 1.0 then
  local needed = 1.0 - tokens
  local waitSec = math.max(1, math.ceil(needed / (refillPerMs * 1000.0)))
  redis.call('HMSET', key, 'tokens', tostring(tokens), 'lastMs', tostring(lastMs))
  redis.call('EXPIRE', key, durationSec * 2)
  return {0, waitSec}
end

tokens = tokens - 1.0
redis.call('HMSET', key, 'tokens', tostring(tokens), 'lastMs', tostring(lastMs))
redis.call('EXPIRE', key, durationSec * 2)
return {1, 0}
`;

/**
 * Valkey Lua sliding-window check (without recording yet) for successful model requests (`ROADMAP.md:357`):
 * `KEYS = [modelRateLimit:sw:<scopeKey>]`
 * `ARGV = [limit, windowStartMs, durationSeconds]`
 * Returns `{allowed(0|1), retryAfterSeconds}`.
 */
export const MODEL_RATE_LIMIT_SLIDING_CHECK_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowStartMs = tonumber(ARGV[2])
local durationSec = tonumber(ARGV[3])

redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStartMs)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retrySec = durationSec
  if oldest and oldest[2] then
    local oldestMs = tonumber(oldest[2])
    local nowMs = windowStartMs + durationSec * 1000
    retrySec = math.max(1, math.ceil(((oldestMs + durationSec * 1000) - nowMs) / 1000.0))
  end
  return {0, retrySec}
end
return {1, 0}
`;

/**
 * Valkey Lua sliding-window record on successful completion (`status < 400 && !StreamStatus.ResponseFailed()`):
 * `KEYS = [modelRateLimit:sw:<scopeKey>]`
 * `ARGV = [nowMs, member, windowStartMs, durationSeconds]`
 */
export const MODEL_RATE_LIMIT_SLIDING_RECORD_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local member = ARGV[2]
local windowStartMs = tonumber(ARGV[3])
local durationSec = tonumber(ARGV[4])

redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStartMs)
redis.call('ZADD', key, nowMs, member)
redis.call('EXPIRE', key, durationSec * 2)
return 1
`;

export interface ModelRateLimitRule {
  readonly scopeKey: string;
  readonly durationSeconds: number;
  readonly totalLimit: number;
  readonly successLimit: number;
}

interface InMemoryBucket {
  tokens: number;
  lastMs: number;
}

/**
 * Two-dimensional `ModelRequestRateLimit` (`ROADMAP.md:357`, `new-api/middleware/model-rate-limit.go`):
 * - Evaluates per `<userID>` or per `<userID>:<group>` when group overrides exist (`0` turns a dimension off).
 * - Dimension 1: Total requests (Valkey Lua token bucket, or in-memory token bucket fallback).
 * - Dimension 2: Successful requests (sliding window, counted ONLY when `status < 400 && !StreamStatus.ResponseFailed()`).
 */
export class ModelRequestRateLimiter {
  private readonly nowMs: () => number;
  private readonly memBuckets = new Map<string, InMemoryBucket>();
  private readonly memSuccessWindows = new Map<string, number[]>();

  constructor(
    private readonly deps: {
      optionCenter: OptionCenter;
      valkey?: ValkeyClientLike;
      nowMs?: () => number;
    },
  ) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  resolveRule(userId: number, group?: string): ModelRateLimitRule | null {
    const oc = this.deps.optionCenter;
    if (!oc.getBool('ModelRequestRateLimitEnabled', false) || userId <= 0) {
      return null;
    }

    const defaultDurationMin = Math.max(
      1,
      oc.getInt('ModelRequestRateLimitDurationMinutes', 1),
    );
    let durationSeconds = defaultDurationMin * 60;
    let totalLimit = Math.max(0, oc.getInt('ModelRequestRateLimitCount', 0));
    let successLimit = Math.max(
      0,
      oc.getInt('ModelRequestRateLimitSuccessCount', 0),
    );
    let scopeKey = String(userId);

    const trimmedGroup = (group ?? '').trim();
    const rawGroupJson = oc.get('ModelRequestRateLimitGroup').trim();
    if (trimmedGroup && rawGroupJson) {
      try {
        const parsed = JSON.parse(rawGroupJson) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const entry = (parsed as Record<string, unknown>)[trimmedGroup];
          if (Array.isArray(entry) && entry.length >= 2) {
            // Legacy tuple `[totalCount, successCount, durationMinutes?]`
            totalLimit = Math.max(0, Math.trunc(Number(entry[0]) || 0));
            successLimit = Math.max(0, Math.trunc(Number(entry[1]) || 0));
            if (entry[2] !== undefined && Number(entry[2]) > 0) {
              durationSeconds = Math.max(1, Math.trunc(Number(entry[2]))) * 60;
            }
            scopeKey = `${userId}:${trimmedGroup}`;
          } else if (
            entry &&
            typeof entry === 'object' &&
            !Array.isArray(entry)
          ) {
            const obj = entry as {
              total_count?: unknown;
              count?: unknown;
              success_count?: unknown;
              duration_minutes?: unknown;
            };
            const t = obj.total_count ?? obj.count;
            if (t !== undefined) {
              totalLimit = Math.max(0, Math.trunc(Number(t) || 0));
            }
            if (obj.success_count !== undefined) {
              successLimit = Math.max(
                0,
                Math.trunc(Number(obj.success_count) || 0),
              );
            }
            if (
              obj.duration_minutes !== undefined &&
              Number(obj.duration_minutes) > 0
            ) {
              durationSeconds =
                Math.max(1, Math.trunc(Number(obj.duration_minutes))) * 60;
            }
            scopeKey = `${userId}:${trimmedGroup}`;
          }
        }
      } catch {
        // Ignore malformed JSON override and use global limits
      }
    }

    if (totalLimit <= 0 && successLimit <= 0) {
      return null;
    }

    return {
      scopeKey,
      durationSeconds,
      totalLimit,
      successLimit,
    };
  }

  /** Pre-checks both dimensions before dispatching an upstream relay request. */
  async checkBeforeRelay(params: {userId: number; group?: string}): Promise<{
    allowed: boolean;
    dimension?: 'total' | 'success';
    retryAfterSeconds: number;
    rule: ModelRateLimitRule | null;
  }> {
    const rule = this.resolveRule(params.userId, params.group);
    if (!rule) {
      return {allowed: true, retryAfterSeconds: 0, rule: null};
    }

    const nowMs = this.nowMs();
    const windowStartMs = nowMs - rule.durationSeconds * 1000;

    // 1. Check successful-requests sliding window FIRST so a blocked success window does not burn a token-bucket token!
    if (rule.successLimit > 0) {
      if (this.deps.valkey) {
        const raw = await this.deps.valkey.eval(
          MODEL_RATE_LIMIT_SLIDING_CHECK_LUA,
          1,
          `modelRateLimit:sw:${rule.scopeKey}`,
          String(rule.successLimit),
          String(windowStartMs),
          String(rule.durationSeconds),
        );
        if (Array.isArray(raw) && Number(raw[0]) !== 1) {
          return {
            allowed: false,
            dimension: 'success',
            retryAfterSeconds: Math.max(1, Number(raw[1]) || 1),
            rule,
          };
        }
      } else {
        const list = this.memSuccessWindows.get(rule.scopeKey) ?? [];
        while (list.length > 0 && list[0]! <= windowStartMs) {
          list.shift();
        }
        this.memSuccessWindows.set(rule.scopeKey, list);
        if (list.length >= rule.successLimit) {
          const oldest = list[0] ?? nowMs;
          const retrySec = Math.max(
            1,
            Math.ceil((oldest + rule.durationSeconds * 1000 - nowMs) / 1000),
          );
          return {
            allowed: false,
            dimension: 'success',
            retryAfterSeconds: retrySec,
            rule,
          };
        }
      }
    }

    // 2. Check & consume total-requests token bucket (`0` disables total dimension)
    if (rule.totalLimit > 0) {
      if (this.deps.valkey) {
        const raw = await this.deps.valkey.eval(
          MODEL_RATE_LIMIT_TOKEN_BUCKET_LUA,
          1,
          `modelRateLimit:tb:${rule.scopeKey}`,
          String(rule.totalLimit),
          String(rule.durationSeconds),
          String(nowMs),
        );
        if (Array.isArray(raw) && Number(raw[0]) !== 1) {
          return {
            allowed: false,
            dimension: 'total',
            retryAfterSeconds: Math.max(1, Number(raw[1]) || 1),
            rule,
          };
        }
      } else {
        const refillPerMs = rule.totalLimit / (rule.durationSeconds * 1000);
        const existing = this.memBuckets.get(rule.scopeKey);
        let tokens = rule.totalLimit;
        if (existing) {
          const elapsed = Math.max(0, nowMs - existing.lastMs);
          tokens = Math.min(
            rule.totalLimit,
            existing.tokens + elapsed * refillPerMs,
          );
        }
        if (tokens < 1) {
          const waitSec = Math.max(
            1,
            Math.ceil((1 - tokens) / (refillPerMs * 1000)),
          );
          this.memBuckets.set(rule.scopeKey, {tokens, lastMs: nowMs});
          return {
            allowed: false,
            dimension: 'total',
            retryAfterSeconds: waitSec,
            rule,
          };
        }
        this.memBuckets.set(rule.scopeKey, {
          tokens: tokens - 1,
          lastMs: nowMs,
        });
      }
    }

    return {allowed: true, retryAfterSeconds: 0, rule};
  }

  /**
   * Records a successful request in the sliding window ONLY when
   * `status < 400 && !responseFailed` (`ROADMAP.md:357`).
   */
  async recordRelayOutcome(params: {
    rule: ModelRateLimitRule | null;
    statusCode: number;
    streamResponseFailed: boolean;
  }): Promise<void> {
    const {rule, statusCode, streamResponseFailed} = params;
    if (!rule || rule.successLimit <= 0) {
      return;
    }
    if (statusCode >= 400 || streamResponseFailed) {
      return;
    }

    const nowMs = this.nowMs();
    const windowStartMs = nowMs - rule.durationSeconds * 1000;
    if (this.deps.valkey) {
      await this.deps.valkey.eval(
        MODEL_RATE_LIMIT_SLIDING_RECORD_LUA,
        1,
        `modelRateLimit:sw:${rule.scopeKey}`,
        String(nowMs),
        `${nowMs}:${crypto.randomUUID()}`,
        String(windowStartMs),
        String(rule.durationSeconds),
      );
      return;
    }

    const list = this.memSuccessWindows.get(rule.scopeKey) ?? [];
    while (list.length > 0 && list[0]! <= windowStartMs) {
      list.shift();
    }
    list.push(nowMs);
    this.memSuccessWindows.set(rule.scopeKey, list);
  }
}

/** Formats protocol-aware 429 error response (Claude envelope on `/v1/messages`, OpenAI elsewhere). */
export function sendModelRateLimitError(
  req: Request,
  res: Response,
  retryAfterSeconds: number,
  dimension: 'total' | 'success' = 'total',
): void {
  res.setHeader('Retry-After', String(Math.max(1, retryAfterSeconds)));
  const msg =
    dimension === 'success'
      ? `Model successful request rate limit exceeded, please retry after ${retryAfterSeconds}s`
      : `Model request rate limit exceeded, please retry after ${retryAfterSeconds}s`;

  const pathStr = req.originalUrl || req.url || '';
  if (pathStr.startsWith('/v1/messages')) {
    res.status(429).json({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: msg,
      },
    });
    return;
  }
  sendOpenAiError(res, 429, msg, 'rate_limit_error', 'rate_limit_exceeded');
}

/** Express middleware adapter hooking `ModelRequestRateLimiter` around `RelayService` HTTP endpoints. */
export function createModelRequestRateLimitMiddleware(
  limiter?: ModelRequestRateLimiter,
) {
  return async (
    req: Request,
    res: Response,
    next: (err?: unknown) => void,
  ): Promise<void> => {
    if (!limiter) {
      next();
      return;
    }
    try {
      const ctx = getRequestContext(req);
      const relayAuth = ctx.relayAuth;
      if (!relayAuth) {
        next();
        return;
      }
      const check = await limiter.checkBeforeRelay({
        userId: relayAuth.user.id,
        group: relayAuth.usingGroup,
      });
      if (!check.allowed) {
        sendModelRateLimitError(
          req,
          res,
          check.retryAfterSeconds,
          check.dimension,
        );
        return;
      }

      if (check.rule && check.rule.successLimit > 0) {
        res.once('finish', () => {
          const streamFailed = Boolean(
            (res.locals as {relayStreamResponseFailed?: boolean})
              .relayStreamResponseFailed,
          );
          void limiter
            .recordRelayOutcome({
              rule: check.rule,
              statusCode: res.statusCode,
              streamResponseFailed: streamFailed,
            })
            .catch(() => undefined);
        });
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
