import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  type NewApiError,
} from '@openrouter/relaykit';

import {
  parseHttpStatusCodeRanges,
  type HttpStatusCodeRange,
} from '../../../framework/validation/http_status_ranges.js';
import {CHANNEL_STATUS_AUTO_DISABLED} from '../../channel_service/domain/channel.js';
import type {ChannelConstraints} from '../../channel_service/service/channel_select_service.js';

export const DEFAULT_RETRY_STATUS_CODE_RANGES_STR =
  '100-199,300-399,401-407,409-499,500-503,505-523,525-599';
export const DEFAULT_DISABLE_STATUS_CODE_RANGES_STR = '401';

const ALWAYS_SKIP_RETRY_STATUS_CODES = new Set<number>([504, 524]);

export interface PolicyDecision {
  readonly action: 'retry' | 'stop';
  readonly reason:
    | 'request_completed'
    | 'strict_session'
    | 'pinned_channel'
    | 'channel_error'
    | 'non_retryable_error'
    | 'attempt_budget_exhausted'
    | 'system_retry_exclusion'
    | 'unrecognized_status'
    | 'retry_status_matched'
    | 'status_not_retryable';
  readonly source: string;
}

interface AcNode {
  readonly next: Map<number, number>;
  fail: number;
  matched: boolean;
}

/**
 * Deterministic Aho-Corasick multi-pattern automaton (`new-api/service/ac_search.go`),
 * scanning lowercase error messages against `AutomaticDisableKeywords` in linear O(N) time.
 */
export class AhoCorasickMatcher {
  private readonly nodes: AcNode[] = [
    {next: new Map(), fail: 0, matched: false},
  ];
  private readonly hasPatterns: boolean;

  constructor(keywords: readonly string[], caseInsensitive = true) {
    let added = 0;
    for (const raw of keywords) {
      const kw = (caseInsensitive ? raw.toLowerCase() : raw).trim();
      if (kw === '') {
        continue;
      }
      let cur = 0;
      for (let i = 0; i < kw.length; i += 1) {
        const ch = kw.charCodeAt(i);
        let nxt = this.nodes[cur]!.next.get(ch);
        if (nxt === undefined) {
          nxt = this.nodes.length;
          this.nodes.push({next: new Map(), fail: 0, matched: false});
          this.nodes[cur]!.next.set(ch, nxt);
        }
        cur = nxt;
      }
      this.nodes[cur]!.matched = true;
      added += 1;
    }
    this.hasPatterns = added > 0;
    if (this.hasPatterns) {
      this.buildFailureLinks();
    }
  }

  private buildFailureLinks(): void {
    const queue: number[] = [];
    for (const child of this.nodes[0]!.next.values()) {
      this.nodes[child]!.fail = 0;
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head]!;
      head += 1;
      const uNode = this.nodes[u]!;
      for (const [ch, v] of uNode.next.entries()) {
        let f = uNode.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) {
          f = this.nodes[f]!.fail;
        }
        const fallback = this.nodes[f]!.next.get(ch) ?? 0;
        this.nodes[v]!.fail = fallback === v ? 0 : fallback;
        if (this.nodes[this.nodes[v]!.fail]!.matched) {
          this.nodes[v]!.matched = true;
        }
        queue.push(v);
      }
    }
  }

  matches(text: string): boolean {
    if (!this.hasPatterns || text === '') {
      return false;
    }
    let cur = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charCodeAt(i);
      while (cur !== 0 && !this.nodes[cur]!.next.has(ch)) {
        cur = this.nodes[cur]!.fail;
      }
      cur = this.nodes[cur]!.next.get(ch) ?? 0;
      if (this.nodes[cur]!.matched) {
        return true;
      }
    }
    return false;
  }
}

let cachedKeywordsRaw = '\0';
let cachedAcMatcher = new AhoCorasickMatcher([]);

export function matchDisableKeywordsAhoCorasick(
  lowerErrorMessage: string,
  keywordsRaw: string,
): boolean {
  if (keywordsRaw !== cachedKeywordsRaw) {
    cachedKeywordsRaw = keywordsRaw;
    const list = keywordsRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s !== '');
    cachedAcMatcher = new AhoCorasickMatcher(list, true);
  }
  return cachedAcMatcher.matches(lowerErrorMessage);
}

export function statusMatchesRanges(
  ranges: readonly HttpStatusCodeRange[],
  code: number,
): boolean {
  if (code < 100 || code > 599) {
    return false;
  }
  for (const r of ranges) {
    if (code >= r.start && code <= r.end) {
      return true;
    }
  }
  return false;
}

export function safeParseStatusRanges(
  raw: string,
  fallbackRaw: string,
): HttpStatusCodeRange[] {
  try {
    return parseHttpStatusCodeRanges(raw);
  } catch {
    return parseHttpStatusCodeRanges(fallbackRaw);
  }
}

function parseMappedStatusValue(val: unknown): number | null {
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || Math.trunc(val) !== val) {
      return null;
    }
    return val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return null;
    }
    const n = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/**
 * Applies channel `status_code_mapping` to an upstream HTTP error (`service/error.go:ResetStatusCode`).
 * Must NEVER be called on transport/network failures (`do_request_failed`).
 */
export function resetStatusCodeFromMapping(
  err: NewApiError | null,
  statusCodeMappingStr: string,
): void {
  if (!err || err.statusCode === 200) {
    return;
  }
  const trimmed = statusCodeMappingStr.trim();
  if (trimmed === '' || trimmed === '{}') {
    return;
  }
  let mapping: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    mapping = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  const key = String(err.statusCode);
  if (!Object.prototype.hasOwnProperty.call(mapping, key)) {
    return;
  }
  const mappedCode = parseMappedStatusValue(mapping[key]);
  if (mappedCode !== null) {
    err.statusCode = mappedCode;
  }
}

export interface DecideRelayRetryInput {
  readonly err: NewApiError | null;
  readonly remainingRetryTimes: number;
  readonly constraints?: ChannelConstraints;
  readonly strictAffinityFailed?: boolean;
  readonly sessionModeSource?: string;
  readonly automaticRetryStatusCodesRaw?: string;
}

/**
 * Single retry decision for relay attempts in exact 9-step precedence (`ROADMAP.md:191`, `service/relay_error.go:DecideRelayRetry`):
 * (1) `strict` affinity failure -> stop
 * (2) `PinRetrySingleAttempt` pinned channel -> stop
 * (3) `channel:*` channel error -> retry
 * (4) `skip_retry` error -> stop
 * (5) retry budget exhausted -> stop
 * (6) `2xx` -> stop
 * (7) invalid status code (`<100` or `>599`) -> retry
 * (8) `BadResponseBody` / `504` / `524` -> stop
 * (9) match `AutomaticRetryStatusCodeRanges` -> retry; otherwise stop.
 */
export function decideRelayRetry(input: DecideRelayRetryInput): PolicyDecision {
  const {err, remainingRetryTimes} = input;
  if (!err) {
    return {action: 'stop', reason: 'request_completed', source: 'system'};
  }

  // (1) Strict session affinity failure
  if (input.strictAffinityFailed) {
    return {
      action: 'stop',
      reason: 'strict_session',
      source: input.sessionModeSource || 'session_rule',
    };
  }

  // (2) Pinned channel single-attempt constraint
  if (input.constraints?.suppressesRetry()) {
    return {
      action: 'stop',
      reason: 'pinned_channel',
      source: 'channel_constraint',
    };
  }

  // (3) `channel:*` error always retries regardless of `skipRetry` or `remainingRetryTimes`
  if (err.isChannelError()) {
    return {action: 'retry', reason: 'channel_error', source: 'system'};
  }

  // (4) Explicit `skip_retry`
  if (err.isSkipRetry()) {
    return {action: 'stop', reason: 'non_retryable_error', source: 'system'};
  }

  // (5) Retry budget exhausted
  if (remainingRetryTimes <= 0) {
    return {
      action: 'stop',
      reason: 'attempt_budget_exhausted',
      source: 'global',
    };
  }

  const code = err.statusCode;

  // (6) 2xx never retries
  if (code >= 200 && code < 300) {
    return {
      action: 'stop',
      reason: 'system_retry_exclusion',
      source: 'system',
    };
  }

  // (7) Unrecognized HTTP status (`<100` or `>599`) retries
  if (code < 100 || code > 599) {
    return {action: 'retry', reason: 'unrecognized_status', source: 'system'};
  }

  // (8) `BadResponseBody` / `504` / `524` never retry
  if (
    err.errorCode === ERROR_CODE_BAD_RESPONSE_BODY ||
    ALWAYS_SKIP_RETRY_STATUS_CODES.has(code)
  ) {
    return {
      action: 'stop',
      reason: 'system_retry_exclusion',
      source: 'system',
    };
  }

  // (9) Match `AutomaticRetryStatusCodeRanges`
  const retryRanges = safeParseStatusRanges(
    input.automaticRetryStatusCodesRaw ?? DEFAULT_RETRY_STATUS_CODE_RANGES_STR,
    DEFAULT_RETRY_STATUS_CODE_RANGES_STR,
  );
  if (statusMatchesRanges(retryRanges, code)) {
    return {action: 'retry', reason: 'retry_status_matched', source: 'global'};
  }

  return {action: 'stop', reason: 'status_not_retryable', source: 'global'};
}

export interface ShouldDisableChannelInput {
  readonly err: NewApiError | null;
  readonly autoBan: boolean;
  readonly automaticDisableChannelEnabled: boolean;
  readonly automaticDisableStatusCodesRaw?: string;
  readonly automaticDisableKeywordsRaw?: string;
}

/**
 * Strictly independent channel/key auto-disable decision (`ROADMAP.md:192`, `service/channel.go:ShouldDisableChannel`):
 * - Acts ONLY when both `autoBan` and `automaticDisableChannelEnabled` are true.
 * - `channel:*` errors ALWAYS disable (even if marked `skipRetry`).
 * - `local` or `skipRetry` errors NEVER disable.
 * - Otherwise disables when `statusCode` matches `AutomaticDisableStatusCodes` (default `401`) or
 *   lowercase message matches `AutomaticDisableKeywords` via Aho-Corasick.
 */
export function shouldDisableChannel(
  input: ShouldDisableChannelInput,
): boolean {
  if (!input.autoBan || !input.automaticDisableChannelEnabled || !input.err) {
    return false;
  }

  const source = input.err.errorSource();
  if (source === 'channel') {
    return true;
  }
  if (source === 'local') {
    return false;
  }
  if (input.err.isSkipRetry()) {
    return false;
  }

  const disableRanges = safeParseStatusRanges(
    input.automaticDisableStatusCodesRaw ??
      DEFAULT_DISABLE_STATUS_CODE_RANGES_STR,
    DEFAULT_DISABLE_STATUS_CODE_RANGES_STR,
  );
  if (statusMatchesRanges(disableRanges, input.err.statusCode)) {
    return true;
  }

  const lowerMsg = input.err.message.toLowerCase();
  return matchDisableKeywordsAhoCorasick(
    lowerMsg,
    input.automaticDisableKeywordsRaw ?? '',
  );
}

/**
 * Auto-recovery predicate (`ROADMAP.md:193`, `service/channel.go:ShouldEnableChannel`):
 * recovers ONLY auto-disabled channels (`CHANNEL_STATUS_AUTO_DISABLED`) when `automaticEnableChannelEnabled`
 * is true and the request succeeded (`err === null`), never touching manual disables.
 */
export function shouldEnableChannel(
  err: NewApiError | null,
  channelStatus: number,
  automaticEnableChannelEnabled: boolean,
): boolean {
  if (!automaticEnableChannelEnabled) {
    return false;
  }
  if (err !== null) {
    return false;
  }
  return channelStatus === CHANNEL_STATUS_AUTO_DISABLED;
}
