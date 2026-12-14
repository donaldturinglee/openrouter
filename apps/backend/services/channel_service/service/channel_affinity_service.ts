import {AsyncLocalStorage} from 'node:async_hooks';
import * as crypto from 'node:crypto';

import {
  HybridCache,
  createJsonCodec,
} from '../../../framework/database/hybrid_cache.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {options} from '../../system_service/domain/option.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {CHANNEL_STATUS_ENABLED} from '../domain/channel.js';
import type {ChannelCacheManager} from './channel_cache_service.js';
import type {ChannelAffinityResolver} from './channel_select_service.js';
import {sql} from 'drizzle-orm';

export type AffinityKeySource =
  'context_int' | 'context_string' | 'request_header' | 'gjson';

export type AffinitySessionMode = 'off' | 'prefer' | 'strict' | 'inherit';

export interface ChannelAffinityRuleSpec {
  readonly name: string;
  readonly enabled?: boolean;
  readonly mode?: AffinitySessionMode;
  readonly model_regex: string;
  readonly path_regex?: string;
  readonly user_agent_substrings?: readonly string[];
  readonly value_regex?: string;
  readonly key_source: AffinityKeySource;
  readonly key_path: string;
  readonly ttl_seconds?: number;
  readonly skip_retry_on_failure?: boolean;
  readonly include_using_group?: boolean;
  readonly include_rule_name?: boolean;
  readonly pass_headers?: Readonly<Record<string, string>>;
}

interface CompiledAffinityRule {
  readonly spec: ChannelAffinityRuleSpec;
  readonly modelRe: RegExp;
  readonly pathRe?: RegExp;
  readonly valueRe?: RegExp;
  readonly uaSubstringsLower: readonly string[];
}

export interface AffinityCacheEntry {
  readonly cacheKey: string;
  readonly rawExtractedValue: string;
  readonly ruleName: string;
  readonly modelName: string;
  readonly usingGroup: string;
  readonly channelId: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly hitCount: number;
}

export interface AffinityRuleUsageStat {
  hits: number;
  misses: number;
  binds: number;
  switches: number;
  prompt_cache_hit_requests: number;
  prompt_cache_tokens: number;
}

export interface AffinityUsageCacheStats {
  total_hits: number;
  total_misses: number;
  total_binds: number;
  total_switches: number;
  total_disabled_evictions: number;
  prompt_cache_hit_requests: number;
  prompt_cache_tokens: number;
  by_rule: Record<string, AffinityRuleUsageStat>;
  updated_at: number;
}

export interface AffinityRequestInspectionInput {
  readonly modelName: string;
  readonly requestPath: string;
  readonly usingGroup: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly parsedBody?: unknown;
  readonly contextInts?: Readonly<Record<string, number | undefined>>;
  readonly contextStrings?: Readonly<Record<string, string | undefined>>;
  readonly ruleModeOverride?: AffinitySessionMode;
}

export interface ActiveAffinitySessionContext {
  readonly matched: boolean;
  readonly effectiveMode: 'off' | 'prefer' | 'strict';
  readonly ruleName: string;
  readonly cacheKey: string;
  readonly extractedValue: string;
  readonly ttlSeconds: number;
  readonly skipRetryOnFailure: boolean;
  readonly passHeaders: Readonly<Record<string, string>>;
  preferredChannelId?: number;
  preferredWasUsed?: boolean;
}

export interface RequestPolicySnapshot {
  affinity: {
    enabled: boolean;
    session_mode: AffinitySessionMode | '';
    switch_on_success: boolean;
    keep_on_channel_disabled: boolean;
    max_entries: number;
    default_ttl_seconds: number;
    rules: ChannelAffinityRuleSpec[];
  };
  retry: {
    retry_times: number;
    retry_cooldown_seconds: number;
  };
  auto_disable: {
    automatic_disable_channel_enabled: boolean;
    automatic_enable_channel_enabled: boolean;
    channel_disable_threshold: number;
    automatic_disable_keywords: string;
    not_retry_status_codes: string;
  };
  monitoring: {
    auto_test_channel_enabled: boolean;
    auto_test_channel_minutes: number;
    channel_test_mode: 'scheduled_all' | 'auto_ban_only' | 'passive_recovery';
    channel_test_concurrency: number;
  };
}

/** Built-in rules (`codex cli trace` and `claude cli trace`, `ROADMAP.md:408`). */
export const BUILTIN_CHANNEL_AFFINITY_RULES: readonly ChannelAffinityRuleSpec[] =
  [
    {
      name: 'codex cli trace',
      enabled: true,
      model_regex: '^gpt-.*$',
      path_regex: '^/v1/responses$',
      key_source: 'gjson',
      key_path: 'prompt_cache_key',
      skip_retry_on_failure: true,
      include_using_group: true,
      include_rule_name: true,
    },
    {
      name: 'claude cli trace',
      enabled: true,
      model_regex: '^claude-.*$',
      path_regex: '^/v1/messages$',
      key_source: 'gjson',
      key_path: 'metadata.user_id',
      skip_retry_on_failure: true,
      include_using_group: true,
      include_rule_name: true,
    },
  ];

/**
 * GJSON-compatible dot/array path extractor (`metadata.user_id`, `messages.0.content`, `prompt_cache_key`).
 */
export function extractGjsonValue(
  root: unknown,
  rawPath: string,
): string | undefined {
  const path = rawPath.trim();
  if (!path || root === null || root === undefined) {
    return undefined;
  }
  const segments = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((s) => s.length > 0);
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined) {
      return undefined;
    }
    if (Array.isArray(cur)) {
      if (seg === '#') {
        return String(cur.length);
      }
      const idx = Number.parseInt(seg, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        return undefined;
      }
      cur = cur[idx];
      continue;
    }
    if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[seg];
      continue;
    }
    return undefined;
  }
  if (cur === null || cur === undefined) {
    return undefined;
  }
  if (
    typeof cur === 'string' ||
    typeof cur === 'number' ||
    typeof cur === 'boolean'
  ) {
    const str = String(cur).trim();
    return str !== '' ? str : undefined;
  }
  return undefined;
}

function renderPassHeaderTemplate(
  template: string,
  vars: Readonly<Record<string, string>>,
): string {
  return template
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
      return vars[key] ?? '';
    })
    .replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
      return vars[key] ?? '';
    });
}

const STATS_SINGLETON_KEY = 'global_stats';

/**
 * Rule-based Session Channel Affinity Engine & Atomic `RequestPolicySnapshot` Manager (`ROADMAP.md:407-409`).
 * Implements `ChannelAffinityResolver` so `selectChannelForRequest` seamlessly queries preferred channels
 * on attempt 0 and applies `affinityRetryOffset = 1` so fallback retries still begin at priority tier 0.
 */
export class ChannelAffinityService implements ChannelAffinityResolver {
  readonly channelAffinityCache: HybridCache<AffinityCacheEntry>;
  readonly channelAffinityUsageCacheStatsCache: HybridCache<AffinityUsageCacheStats>;

  private readonly als = new AsyncLocalStorage<ActiveAffinitySessionContext>();
  private readonly knownKeys = new Map<
    string,
    {channelId: number; ruleName: string; expiresAt: number}
  >();
  private localStats: AffinityUsageCacheStats;
  private cachedRulesJson = '';
  private compiledRules: CompiledAffinityRule[] = [];
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      optionCenter: OptionCenter;
      channelCache: ChannelCacheManager;
      valkey?: ValkeyClientLike;
      nowSeconds?: () => number;
      onSyncOptionsChanged?: () => Promise<void> | void;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.channelAffinityCache = new HybridCache<AffinityCacheEntry>({
      namespace: 'openrouter:channel_affinity',
      codec: createJsonCodec<AffinityCacheEntry>(),
      valkey: deps.valkey,
      defaultTtlMs: 3600 * 1000,
      janitorIntervalMs: 0,
    });
    this.channelAffinityUsageCacheStatsCache =
      new HybridCache<AffinityUsageCacheStats>({
        namespace: 'openrouter:channel_affinity_stats',
        codec: createJsonCodec<AffinityUsageCacheStats>(),
        valkey: deps.valkey,
        defaultTtlMs: 24 * 3600 * 1000,
        janitorIntervalMs: 0,
      });
    this.localStats = {
      total_hits: 0,
      total_misses: 0,
      total_binds: 0,
      total_switches: 0,
      total_disabled_evictions: 0,
      prompt_cache_hit_requests: 0,
      prompt_cache_tokens: 0,
      by_rule: {},
      updated_at: this.nowSeconds(),
    };
  }

  private getCompiledRules(): CompiledAffinityRule[] {
    const raw =
      this.deps.optionCenter.get('channel_affinity_setting.rules').trim() ||
      JSON.stringify(BUILTIN_CHANNEL_AFFINITY_RULES);
    if (raw === this.cachedRulesJson) {
      return this.compiledRules;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = BUILTIN_CHANNEL_AFFINITY_RULES;
    }
    const list = Array.isArray(parsed)
      ? parsed
      : BUILTIN_CHANNEL_AFFINITY_RULES;
    const out: CompiledAffinityRule[] = [];
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      if (item.enabled === false) {
        continue;
      }
      const modelRegexStr = String(item.model_regex ?? '').trim();
      const keySource = String(
        item.key_source ?? '',
      ).trim() as AffinityKeySource;
      const keyPath = String(item.key_path ?? '').trim();
      if (
        !modelRegexStr ||
        !keyPath ||
        !['context_int', 'context_string', 'request_header', 'gjson'].includes(
          keySource,
        )
      ) {
        continue;
      }
      try {
        const modelRe = new RegExp(modelRegexStr);
        const pathRegexStr =
          typeof item.path_regex === 'string' && item.path_regex.trim() !== ''
            ? item.path_regex.trim()
            : undefined;
        const valueRegexStr =
          typeof item.value_regex === 'string' && item.value_regex.trim() !== ''
            ? item.value_regex.trim()
            : undefined;
        const uaList = Array.isArray(item.user_agent_substrings)
          ? item.user_agent_substrings
              .map((u) => String(u).trim().toLowerCase())
              .filter(Boolean)
          : Array.isArray(item.user_agents)
            ? item.user_agents
                .map((u) => String(u).trim().toLowerCase())
                .filter(Boolean)
            : [];
        const passHeaders: Record<string, string> = {};
        if (
          item.pass_headers &&
          typeof item.pass_headers === 'object' &&
          !Array.isArray(item.pass_headers)
        ) {
          for (const [hk, hv] of Object.entries(item.pass_headers)) {
            if (typeof hv === 'string' && hk.trim() !== '') {
              passHeaders[hk.trim()] = hv;
            }
          }
        }
        const spec: ChannelAffinityRuleSpec = {
          name: String(item.name ?? 'unnamed_rule'),
          enabled: true,
          ...(typeof item.mode === 'string'
            ? {mode: item.mode as AffinitySessionMode}
            : {}),
          model_regex: modelRegexStr,
          ...(pathRegexStr ? {path_regex: pathRegexStr} : {}),
          ...(uaList.length > 0 ? {user_agent_substrings: uaList} : {}),
          ...(valueRegexStr ? {value_regex: valueRegexStr} : {}),
          key_source: keySource,
          key_path: keyPath,
          ...(typeof item.ttl_seconds === 'number' && item.ttl_seconds > 0
            ? {ttl_seconds: Math.trunc(item.ttl_seconds)}
            : {}),
          skip_retry_on_failure: Boolean(item.skip_retry_on_failure),
          include_using_group: item.include_using_group !== false,
          include_rule_name: item.include_rule_name !== false,
          ...(Object.keys(passHeaders).length > 0
            ? {pass_headers: passHeaders}
            : {}),
        };
        out.push({
          spec,
          modelRe,
          ...(pathRegexStr ? {pathRe: new RegExp(pathRegexStr)} : {}),
          ...(valueRegexStr ? {valueRe: new RegExp(valueRegexStr)} : {}),
          uaSubstringsLower: uaList,
        });
      } catch {
        // Skip rule with invalid regex
      }
    }
    this.cachedRulesJson = raw;
    this.compiledRules = out;
    return out;
  }

  resolveEffectiveMode(
    ruleMode?: AffinitySessionMode,
    overrideMode?: AffinitySessionMode,
  ): 'off' | 'prefer' | 'strict' {
    if (
      !this.deps.optionCenter.getBool('channel_affinity_setting.enabled', true)
    ) {
      return 'off';
    }
    for (const candidate of [
      overrideMode,
      ruleMode,
      this.deps.optionCenter
        .get('channel_affinity_setting.session_mode')
        .trim() as AffinitySessionMode | '',
    ]) {
      if (
        candidate === 'off' ||
        candidate === 'prefer' ||
        candidate === 'strict'
      ) {
        return candidate;
      }
    }
    return 'prefer';
  }

  private ensureRuleStat(ruleName: string): AffinityRuleUsageStat {
    let stat = this.localStats.by_rule[ruleName];
    if (!stat) {
      stat = {
        hits: 0,
        misses: 0,
        binds: 0,
        switches: 0,
        prompt_cache_hit_requests: 0,
        prompt_cache_tokens: 0,
      };
      this.localStats.by_rule[ruleName] = stat;
    }
    return stat;
  }

  private async persistStats(): Promise<void> {
    this.localStats.updated_at = this.nowSeconds();
    await this.channelAffinityUsageCacheStatsCache.setWithTtl(
      STATS_SINGLETON_KEY,
      this.localStats,
      24 * 3600 * 1000,
    );
  }

  /**
   * Evaluates all configured affinity rules against an incoming relay request,
   * warming `preferredChannelId` from `HybridCache` when matched.
   */
  async evaluateRequestAffinity(
    input: AffinityRequestInspectionInput,
  ): Promise<ActiveAffinitySessionContext> {
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers)) {
      if (typeof v === 'string') {
        lowerHeaders[k.toLowerCase()] = v;
      }
    }
    const uaLower = (lowerHeaders['user-agent'] ?? '').toLowerCase();
    const defaultTtl = Math.max(
      1,
      this.deps.optionCenter.getInt(
        'channel_affinity_setting.default_ttl_seconds',
        3600,
      ),
    );

    for (const rule of this.getCompiledRules()) {
      const effectiveMode = this.resolveEffectiveMode(
        rule.spec.mode,
        input.ruleModeOverride,
      );
      if (effectiveMode === 'off') {
        continue;
      }
      if (!rule.modelRe.test(input.modelName)) {
        continue;
      }
      if (rule.pathRe && !rule.pathRe.test(input.requestPath)) {
        continue;
      }
      if (
        rule.uaSubstringsLower.length > 0 &&
        !rule.uaSubstringsLower.some((sub) => uaLower.includes(sub))
      ) {
        continue;
      }

      let rawVal: string | undefined;
      switch (rule.spec.key_source) {
        case 'context_int': {
          const v = input.contextInts?.[rule.spec.key_path];
          if (typeof v === 'number' && Number.isFinite(v)) {
            rawVal = String(Math.trunc(v));
          }
          break;
        }
        case 'context_string': {
          const v = input.contextStrings?.[rule.spec.key_path];
          if (typeof v === 'string' && v.trim() !== '') {
            rawVal = v.trim();
          }
          break;
        }
        case 'request_header': {
          const v = lowerHeaders[rule.spec.key_path.toLowerCase()];
          if (typeof v === 'string' && v.trim() !== '') {
            rawVal = v.trim();
          }
          break;
        }
        case 'gjson': {
          rawVal = extractGjsonValue(input.parsedBody, rule.spec.key_path);
          break;
        }
      }

      if (!rawVal) {
        continue;
      }

      let extractedValue = rawVal;
      if (rule.valueRe) {
        const m = rule.valueRe.exec(rawVal);
        if (!m) {
          continue;
        }
        extractedValue = m[1] ?? m[0];
      }
      if (!extractedValue) {
        continue;
      }

      const keyParts: string[] = [];
      if (rule.spec.include_rule_name !== false) {
        keyParts.push(`r:${rule.spec.name}`);
      }
      if (rule.spec.include_using_group !== false) {
        keyParts.push(`g:${input.usingGroup}`);
      }
      keyParts.push(
        `v:${crypto.createHash('sha256').update(extractedValue, 'utf8').digest('hex').slice(0, 32)}`,
      );
      const cacheKey = keyParts.join('|');
      const ttlSeconds = rule.spec.ttl_seconds ?? defaultTtl;

      const existingRes = await this.channelAffinityCache.get(cacheKey);
      const existing = existingRes.found ? existingRes.value : undefined;
      const nowSec = this.nowSeconds();
      let preferredChannelId: number | undefined;
      const ruleStat = this.ensureRuleStat(rule.spec.name);

      if (existing && existing.expiresAt > nowSec) {
        const ch = await this.deps.channelCache.cacheGetChannel(
          existing.channelId,
        );
        const keepOnDisabled = this.deps.optionCenter.getBool(
          'channel_affinity_setting.keep_on_channel_disabled',
          false,
        );
        if (ch && ch.row.status === CHANNEL_STATUS_ENABLED) {
          preferredChannelId = existing.channelId;
          this.localStats.total_hits += 1;
          ruleStat.hits += 1;
        } else {
          if (!keepOnDisabled) {
            await this.deleteEntry(cacheKey);
            this.localStats.total_disabled_evictions += 1;
          }
          this.localStats.total_misses += 1;
          ruleStat.misses += 1;
        }
      } else {
        this.localStats.total_misses += 1;
        ruleStat.misses += 1;
      }
      void this.persistStats();

      const templateVars: Record<string, string> = {
        affinity_key: extractedValue,
        key: extractedValue,
        cache_key: cacheKey,
        rule_name: rule.spec.name,
        model: input.modelName,
        group: input.usingGroup,
      };
      const passHeaders: Record<string, string> = {};
      if (rule.spec.pass_headers) {
        for (const [hk, tpl] of Object.entries(rule.spec.pass_headers)) {
          passHeaders[hk] = renderPassHeaderTemplate(tpl, templateVars);
        }
      }

      return {
        matched: true,
        effectiveMode,
        ruleName: rule.spec.name,
        cacheKey,
        extractedValue,
        ttlSeconds,
        skipRetryOnFailure:
          effectiveMode === 'strict' ||
          Boolean(rule.spec.skip_retry_on_failure),
        passHeaders,
        ...(preferredChannelId !== undefined ? {preferredChannelId} : {}),
      };
    }

    return {
      matched: false,
      effectiveMode: 'off',
      ruleName: '',
      cacheKey: '',
      extractedValue: '',
      ttlSeconds: defaultTtl,
      skipRetryOnFailure: false,
      passHeaders: {},
    };
  }

  /** Runs a callback inside an active request affinity session context (`AsyncLocalStorage`). */
  runWithSessionContext<T>(ctx: ActiveAffinitySessionContext, fn: () => T): T {
    return this.als.run(ctx, fn);
  }

  getActiveSessionContext(): ActiveAffinitySessionContext | undefined {
    return this.als.getStore();
  }

  /** `ChannelAffinityResolver.getPreferredChannel` (`channel_select_service.ts:417`). */
  getPreferredChannel(_params: {
    modelName: string;
    usingGroup: string;
  }): number | undefined {
    const active = this.als.getStore();
    if (!active || !active.matched || active.effectiveMode === 'off') {
      return undefined;
    }
    return active.preferredChannelId;
  }

  /**
   * `ChannelAffinityResolver.onPreferredChannelUsed` (`ROADMAP.md:408`):
   * Sets `affinityRetryOffset = 1` so if the preferred channel fails on attempt 0,
   * retry attempt 1 still evaluates `priorityRetry = max(1 - 1, 0) = 0` (highest priority tier 0)!
   */
  onPreferredChannelUsed(_params: {selectedGroup: string; channelId: number}): {
    affinityRetryOffset?: number;
  } {
    const active = this.als.getStore();
    if (active) {
      active.preferredWasUsed = true;
    }
    return {affinityRetryOffset: 1};
  }

  /**
   * Records successful completion of a request for an active affinity session,
   * respecting `SwitchOnSuccess` (`ROADMAP.md:408`) and `max_entries`.
   */
  async recordRequestSuccess(params: {
    session: ActiveAffinitySessionContext | undefined;
    succeededChannelId: number;
    modelName: string;
    usingGroup: string;
    promptCacheTokens?: number;
  }): Promise<void> {
    const {session} = params;
    if (!session || !session.matched || session.effectiveMode === 'off') {
      return;
    }
    const nowSec = this.nowSeconds();
    const ruleStat = this.ensureRuleStat(session.ruleName);

    if ((params.promptCacheTokens ?? 0) > 0) {
      const saved = Math.trunc(params.promptCacheTokens ?? 0);
      this.localStats.prompt_cache_hit_requests += 1;
      this.localStats.prompt_cache_tokens += saved;
      ruleStat.prompt_cache_hit_requests += 1;
      ruleStat.prompt_cache_tokens += saved;
    }

    const existingRes = await this.channelAffinityCache.get(session.cacheKey);
    const existing = existingRes.found ? existingRes.value : undefined;
    const switchOnSuccess = this.deps.optionCenter.getBool(
      'channel_affinity_setting.switch_on_success',
      true,
    );

    if (
      existing &&
      existing.expiresAt > nowSec &&
      existing.channelId !== params.succeededChannelId
    ) {
      if (!switchOnSuccess) {
        await this.persistStats();
        return;
      }
      this.localStats.total_switches += 1;
      ruleStat.switches += 1;
    } else if (!existing || existing.expiresAt <= nowSec) {
      this.localStats.total_binds += 1;
      ruleStat.binds += 1;
    }

    // Enforce `max_entries` cap by evicting oldest known entry if full
    const maxEntries = Math.max(
      1,
      this.deps.optionCenter.getInt(
        'channel_affinity_setting.max_entries',
        100_000,
      ),
    );
    if (
      !this.knownKeys.has(session.cacheKey) &&
      this.knownKeys.size >= maxEntries
    ) {
      const oldestKey = this.knownKeys.keys().next().value;
      if (typeof oldestKey === 'string') {
        await this.deleteEntry(oldestKey);
      }
    }

    const expiresAt = nowSec + session.ttlSeconds;
    const nextEntry: AffinityCacheEntry = {
      cacheKey: session.cacheKey,
      rawExtractedValue: session.extractedValue,
      ruleName: session.ruleName,
      modelName: params.modelName,
      usingGroup: params.usingGroup,
      channelId: params.succeededChannelId,
      createdAt: existing?.createdAt ?? nowSec,
      updatedAt: nowSec,
      expiresAt,
      hitCount: (existing?.hitCount ?? 0) + 1,
    };

    await this.channelAffinityCache.setWithTtl(
      session.cacheKey,
      nextEntry,
      session.ttlSeconds * 1000,
    );
    this.knownKeys.set(session.cacheKey, {
      channelId: params.succeededChannelId,
      ruleName: session.ruleName,
      expiresAt,
    });
    await this.persistStats();
  }

  /**
   * Called whenever a channel is disabled (`KeepOnChannelDisabled`, `ROADMAP.md:408`).
   */
  async notifyChannelDisabled(channelId: number): Promise<number> {
    if (
      this.deps.optionCenter.getBool(
        'channel_affinity_setting.keep_on_channel_disabled',
        false,
      )
    ) {
      return 0;
    }
    let evicted = 0;
    for (const [k, meta] of [...this.knownKeys.entries()]) {
      if (meta.channelId === channelId) {
        await this.deleteEntry(k);
        evicted += 1;
      }
    }
    if (evicted > 0) {
      this.localStats.total_disabled_evictions += evicted;
      await this.persistStats();
    }
    return evicted;
  }

  async deleteEntry(cacheKey: string): Promise<void> {
    this.knownKeys.delete(cacheKey);
    await this.channelAffinityCache.deleteMany([cacheKey]);
  }

  /** `GET /api/option/channel_affinity_cache` */
  async inspectAffinityCache(limit = 100): Promise<{
    total_entries: number;
    max_entries: number;
    default_ttl_seconds: number;
    entries: AffinityCacheEntry[];
  }> {
    const nowSec = this.nowSeconds();
    const entries: AffinityCacheEntry[] = [];
    for (const [key, meta] of [...this.knownKeys.entries()]) {
      if (meta.expiresAt <= nowSec) {
        this.knownKeys.delete(key);
        continue;
      }
      if (entries.length < limit) {
        const res = await this.channelAffinityCache.get(key);
        const entry = res.found ? res.value : undefined;
        if (entry && entry.expiresAt > nowSec) {
          entries.push(entry);
        }
      }
    }
    return {
      total_entries: this.knownKeys.size,
      max_entries: this.deps.optionCenter.getInt(
        'channel_affinity_setting.max_entries',
        100_000,
      ),
      default_ttl_seconds: this.deps.optionCenter.getInt(
        'channel_affinity_setting.default_ttl_seconds',
        3600,
      ),
      entries,
    };
  }

  /** `DELETE /api/option/channel_affinity_cache` */
  async clearAffinityCache(filter?: {
    cacheKey?: string;
    ruleName?: string;
    channelId?: number;
  }): Promise<{deleted: number}> {
    if (filter?.cacheKey) {
      const existed = this.knownKeys.has(filter.cacheKey);
      await this.deleteEntry(filter.cacheKey);
      return {deleted: existed ? 1 : 0};
    }
    let deleted = 0;
    for (const [key, meta] of [...this.knownKeys.entries()]) {
      if (filter?.ruleName && meta.ruleName !== filter.ruleName) {
        continue;
      }
      if (
        filter?.channelId !== undefined &&
        meta.channelId !== filter.channelId
      ) {
        continue;
      }
      await this.deleteEntry(key);
      deleted += 1;
    }
    return {deleted};
  }

  /** `GET /api/log/channel_affinity_usage_cache` */
  async getUsageCacheStats(): Promise<AffinityUsageCacheStats> {
    const cached =
      await this.channelAffinityUsageCacheStatsCache.get(STATS_SINGLETON_KEY);
    return cached.found && cached.value ? cached.value : {...this.localStats};
  }

  // ==========================================================================
  // Atomic `RequestPolicySnapshot` (`GET / POST /api/option/request_policy`, `ROADMAP.md:409`)
  // ==========================================================================

  getRequestPolicySnapshot(): RequestPolicySnapshot {
    const oc = this.deps.optionCenter;
    let rules: ChannelAffinityRuleSpec[];
    try {
      const parsed = JSON.parse(
        oc.get('channel_affinity_setting.rules') ||
          JSON.stringify(BUILTIN_CHANNEL_AFFINITY_RULES),
      ) as unknown;
      rules = Array.isArray(parsed)
        ? (parsed as ChannelAffinityRuleSpec[])
        : [...BUILTIN_CHANNEL_AFFINITY_RULES];
    } catch {
      rules = [...BUILTIN_CHANNEL_AFFINITY_RULES];
    }

    const rawMode = oc.get('monitor_setting.channel_test_mode').trim();
    const testMode: 'scheduled_all' | 'auto_ban_only' | 'passive_recovery' =
      rawMode === 'auto_ban_only' || rawMode === 'passive_recovery'
        ? rawMode
        : 'scheduled_all';

    return {
      affinity: {
        enabled: oc.getBool('channel_affinity_setting.enabled', true),
        session_mode: oc.get('channel_affinity_setting.session_mode').trim() as
          AffinitySessionMode | '',
        switch_on_success: oc.getBool(
          'channel_affinity_setting.switch_on_success',
          true,
        ),
        keep_on_channel_disabled: oc.getBool(
          'channel_affinity_setting.keep_on_channel_disabled',
          false,
        ),
        max_entries: oc.getInt('channel_affinity_setting.max_entries', 100_000),
        default_ttl_seconds: oc.getInt(
          'channel_affinity_setting.default_ttl_seconds',
          3600,
        ),
        rules,
      },
      retry: {
        retry_times: oc.getInt('RetryTimes', 0),
        retry_cooldown_seconds: oc.getInt('RetryCooldownSeconds', 5),
      },
      auto_disable: {
        automatic_disable_channel_enabled: oc.getBool(
          'AutomaticDisableChannelEnabled',
          true,
        ),
        automatic_enable_channel_enabled: oc.getBool(
          'AutomaticEnableChannelEnabled',
          true,
        ),
        channel_disable_threshold: oc.getFloat('ChannelDisableThreshold', 5),
        automatic_disable_keywords: oc.get('AutomaticDisableKeywords'),
        not_retry_status_codes: oc.get('NotRetryStatusCodes'),
      },
      monitoring: {
        auto_test_channel_enabled: oc.getBool(
          'monitor_setting.auto_test_channel_enabled',
          false,
        ),
        auto_test_channel_minutes: oc.getFloat(
          'monitor_setting.auto_test_channel_minutes',
          10,
        ),
        channel_test_mode: testMode,
        channel_test_concurrency: oc.getInt(
          'monitor_setting.channel_test_concurrency',
          1,
        ),
      },
    };
  }

  /**
   * Validates and persists an entire `RequestPolicySnapshot` atomically inside one DB transaction (`ROADMAP.md:409`).
   */
  async updateRequestPolicySnapshot(
    db: DatabaseClient,
    patch: Partial<RequestPolicySnapshot>,
  ): Promise<RequestPolicySnapshot> {
    const current = this.getRequestPolicySnapshot();
    const merged: RequestPolicySnapshot = {
      affinity: {...current.affinity, ...(patch.affinity ?? {})},
      retry: {...current.retry, ...(patch.retry ?? {})},
      auto_disable: {...current.auto_disable, ...(patch.auto_disable ?? {})},
      monitoring: {...current.monitoring, ...(patch.monitoring ?? {})},
    };

    // Validate all regexes & ranges BEFORE opening the transaction so partial writes are impossible!
    if (
      !['', 'off', 'prefer', 'strict', 'inherit'].includes(
        merged.affinity.session_mode,
      )
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid affinity.session_mode',
      });
    }
    if (
      !Number.isInteger(merged.affinity.max_entries) ||
      merged.affinity.max_entries < 1
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'affinity.max_entries must be >= 1',
      });
    }
    if (
      !Number.isInteger(merged.affinity.default_ttl_seconds) ||
      merged.affinity.default_ttl_seconds < 1
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'affinity.default_ttl_seconds must be >= 1',
      });
    }
    if (!Array.isArray(merged.affinity.rules)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'affinity.rules must be an array',
      });
    }
    for (const r of merged.affinity.rules) {
      if (!r || typeof r.model_regex !== 'string' || !r.model_regex.trim()) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Every affinity rule requires a non-empty model_regex',
        });
      }
      try {
        new RegExp(r.model_regex);
        if (r.path_regex) new RegExp(r.path_regex);
        if (r.value_regex) new RegExp(r.value_regex);
      } catch (err) {
        throw new ResponseError({
          statusCode: 400,
          message: `Invalid regex in affinity rule "${r.name ?? ''}": ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    if (
      !Number.isInteger(merged.retry.retry_times) ||
      merged.retry.retry_times < 0
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'retry.retry_times must be >= 0',
      });
    }
    if (
      !Number.isInteger(merged.monitoring.channel_test_concurrency) ||
      merged.monitoring.channel_test_concurrency < 1 ||
      merged.monitoring.channel_test_concurrency > 32
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'monitoring.channel_test_concurrency must be between 1 and 32',
      });
    }

    const kvEntries: Array<{key: string; value: string}> = [
      {
        key: 'channel_affinity_setting.enabled',
        value: String(Boolean(merged.affinity.enabled)),
      },
      {
        key: 'channel_affinity_setting.session_mode',
        value: merged.affinity.session_mode,
      },
      {
        key: 'channel_affinity_setting.switch_on_success',
        value: String(Boolean(merged.affinity.switch_on_success)),
      },
      {
        key: 'channel_affinity_setting.keep_on_channel_disabled',
        value: String(Boolean(merged.affinity.keep_on_channel_disabled)),
      },
      {
        key: 'channel_affinity_setting.max_entries',
        value: String(merged.affinity.max_entries),
      },
      {
        key: 'channel_affinity_setting.default_ttl_seconds',
        value: String(merged.affinity.default_ttl_seconds),
      },
      {
        key: 'channel_affinity_setting.rules',
        value: JSON.stringify(merged.affinity.rules),
      },
      {key: 'RetryTimes', value: String(merged.retry.retry_times)},
      {
        key: 'RetryCooldownSeconds',
        value: String(
          Math.max(0, Math.trunc(merged.retry.retry_cooldown_seconds)),
        ),
      },
      {
        key: 'AutomaticDisableChannelEnabled',
        value: String(
          Boolean(merged.auto_disable.automatic_disable_channel_enabled),
        ),
      },
      {
        key: 'AutomaticEnableChannelEnabled',
        value: String(
          Boolean(merged.auto_disable.automatic_enable_channel_enabled),
        ),
      },
      {
        key: 'ChannelDisableThreshold',
        value: String(merged.auto_disable.channel_disable_threshold),
      },
      {
        key: 'AutomaticDisableKeywords',
        value: merged.auto_disable.automatic_disable_keywords,
      },
      {
        key: 'NotRetryStatusCodes',
        value: merged.auto_disable.not_retry_status_codes,
      },
      {
        key: 'monitor_setting.auto_test_channel_enabled',
        value: String(Boolean(merged.monitoring.auto_test_channel_enabled)),
      },
      {
        key: 'monitor_setting.auto_test_channel_minutes',
        value: String(merged.monitoring.auto_test_channel_minutes),
      },
      {
        key: 'monitor_setting.channel_test_mode',
        value: merged.monitoring.channel_test_mode,
      },
      {
        key: 'monitor_setting.channel_test_concurrency',
        value: String(merged.monitoring.channel_test_concurrency),
      },
    ];

    await db.transaction(async (tx) => {
      for (const entry of kvEntries) {
        await tx
          .insert(options)
          .values({key: entry.key, value: entry.value})
          .onConflictDoUpdate({
            target: options.key,
            set: {value: sql`excluded.value`},
          });
      }
    });

    this.deps.optionCenter.applyCommittedOptionMapEntries(
      Object.fromEntries(kvEntries.map((e) => [e.key, e.value])),
    );
    this.cachedRulesJson = '';
    await this.deps.onSyncOptionsChanged?.();
    return this.getRequestPolicySnapshot();
  }
}
