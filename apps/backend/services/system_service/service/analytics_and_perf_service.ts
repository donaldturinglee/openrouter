import {and, asc, eq, gte, lt, lte, sql} from 'drizzle-orm';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {ValkeyClientLike} from '../../../framework/database/valkey.js';
import type {AuthenticatedActor} from '../../../framework/security/auth_middleware.js';
import {channels} from '../../channel_service/domain/channel.js';
import {getGroupRatioMap} from '../../channel_service/service/channel_select_service.js';
import {perfMetrics, type PerfMetricRow} from '../domain/perf_metrics.js';
import {quotaData, type QuotaDataRow} from '../domain/quota_data.js';
import type {OptionCenter} from './option_service.js';

// ============================================================================
// 1. Hourly `quota_data` Zero-Loss Buffer, Dashboards, Role-Isolated Sankey, & Rankings
// ============================================================================

export interface QuotaSampleInput {
  readonly userId: number;
  readonly username: string;
  readonly tokenId?: number;
  readonly tokenName?: string;
  readonly modelName: string;
  readonly group?: string;
  readonly channelId?: number;
  readonly nodeName?: string;
  readonly timestampSeconds?: number;
  readonly count?: number;
  readonly quota: number;
  readonly tokenUsed: number;
}

interface BufferedQuotaCell {
  readonly createdAt: number;
  readonly userId: number;
  readonly username: string;
  readonly tokenId: number;
  readonly tokenName: string;
  readonly modelName: string;
  readonly group: string;
  readonly channelId: number;
  readonly nodeName: string;
  count: number;
  quota: number;
  tokenUsed: number;
}

export interface SankeyNodeVo {
  readonly id: string;
  readonly label: string;
  readonly layer: 'user' | 'node' | 'token' | 'group' | 'model' | 'channel';
}

export interface SankeyLinkVo {
  readonly source: string;
  readonly target: string;
  quota: number;
  count: number;
  tokens: number;
}

export interface TrafficSankeyResponse {
  readonly layers: readonly string[];
  readonly nodes: SankeyNodeVo[];
  readonly links: SankeyLinkVo[];
}

export interface ModelRankingItemVo {
  readonly rank: number;
  readonly model_name: string;
  readonly request_count: number;
  readonly token_used: number;
  readonly quota_used: number;
  readonly share_pct: number;
}

let activeGlobalQuotaFlusher: (() => Promise<void>) | null = null;

/** Registers the active `QuotaDataAnalyticsService.flush` callback for `saveQuotaDataCache()` in `main.ts`. */
export function registerActiveQuotaDataFlusher(
  fn: (() => Promise<void>) | null,
): void {
  activeGlobalQuotaFlusher = fn;
}

/** Flushes active `quota_data` buffer during `gracefulShutdown` (`ROADMAP.md:411`). */
export async function flushRegisteredQuotaDataCache(): Promise<void> {
  if (activeGlobalQuotaFlusher) {
    await activeGlobalQuotaFlusher();
  }
}

export function alignToHourEpochSeconds(tsSeconds: number): number {
  return Math.floor(tsSeconds / 3600) * 3600;
}

/**
 * Hourly `quota_data` Buffered Analytics Service (`ROADMAP.md:411, 439`).
 * - Aggregates hourly usage in memory and flushes on timer + graceful shutdown.
 * - Re-buffers any rows whose DB write fails so zero usage records are ever lost under transient DB errors or high concurrency.
 */
export class QuotaDataAnalyticsService {
  private readonly buffer = new Map<string, BufferedQuotaCell>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushInFlight: Promise<number> | null = null;
  private readonly nowSeconds: () => number;
  private readonly defaultNodeName: string;
  private simulatedWriteFailureCount = 0;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      nodeName?: string;
      nowSeconds?: () => number;
      onLogError?: (msg: string) => void;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.defaultNodeName = (deps.nodeName ?? 'master').trim() || 'master';
  }

  /** Test hook to simulate transient DB write failures and verify zero-loss re-buffering. */
  simulateNextFlushFailures(count: number): void {
    this.simulatedWriteFailureCount = Math.max(0, Math.trunc(count));
  }

  startTimer(intervalSeconds = 60): void {
    this.stopTimer();
    const ms = Math.max(1000, intervalSeconds * 1000);
    this.flushTimer = setInterval(() => {
      void this.flush().catch((err) => {
        this.deps.onLogError?.(
          `[QUOTA_DATA_ERR] periodic flush failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, ms);
    this.flushTimer.unref?.();
  }

  stopTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  getBufferedCellCount(): number {
    return this.buffer.size;
  }

  private buildCellKey(c: {
    createdAt: number;
    userId: number;
    tokenId: number;
    modelName: string;
    group: string;
    channelId: number;
    nodeName: string;
  }): string {
    return `${c.createdAt}|${c.userId}|${c.tokenId}|${c.modelName}|${c.group}|${c.channelId}|${c.nodeName}`;
  }

  recordQuotaSample(sample: QuotaSampleInput): void {
    if (!this.deps.optionCenter.getBool('DataExportEnabled', true)) {
      return;
    }
    const hourTs = alignToHourEpochSeconds(
      sample.timestampSeconds ?? this.nowSeconds(),
    );
    const tokenId = Math.max(0, Math.trunc(sample.tokenId ?? 0));
    const channelId = Math.max(0, Math.trunc(sample.channelId ?? 0));
    const group = (sample.group ?? 'default').trim() || 'default';
    const nodeName =
      (sample.nodeName ?? this.defaultNodeName).trim() || this.defaultNodeName;
    const countDelta = Math.max(1, Math.trunc(sample.count ?? 1));
    const quotaDelta = Math.max(0, Math.trunc(sample.quota));
    const tokenDelta = Math.max(0, Math.trunc(sample.tokenUsed));

    const key = this.buildCellKey({
      createdAt: hourTs,
      userId: sample.userId,
      tokenId,
      modelName: sample.modelName,
      group,
      channelId,
      nodeName,
    });

    const existing = this.buffer.get(key);
    if (existing) {
      existing.count += countDelta;
      existing.quota += quotaDelta;
      existing.tokenUsed += tokenDelta;
      return;
    }

    this.buffer.set(key, {
      createdAt: hourTs,
      userId: sample.userId,
      username: sample.username || `user_${sample.userId}`,
      tokenId,
      tokenName: sample.tokenName ?? '',
      modelName: sample.modelName,
      group,
      channelId,
      nodeName,
      count: countDelta,
      quota: quotaDelta,
      tokenUsed: tokenDelta,
    });
  }

  private rebufferCell(cell: BufferedQuotaCell): void {
    const key = this.buildCellKey(cell);
    const cur = this.buffer.get(key);
    if (cur) {
      cur.count += cell.count;
      cur.quota += cell.quota;
      cur.tokenUsed += cell.tokenUsed;
    } else {
      this.buffer.set(key, {...cell});
    }
  }

  /**
   * Atomically drains buffered cells and upserts them into `quota_data`.
   * Any cell whose write fails is re-added back into `this.buffer` so zero usage is lost (`ROADMAP.md:411, 439`).
   */
  async flush(): Promise<number> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    this.flushInFlight = this.doFlush().finally(() => {
      this.flushInFlight = null;
    });
    return this.flushInFlight;
  }

  private async doFlush(): Promise<number> {
    if (this.buffer.size === 0) {
      return 0;
    }
    const drained = [...this.buffer.values()];
    this.buffer.clear();

    let flushedCount = 0;
    for (const cell of drained) {
      try {
        if (this.simulatedWriteFailureCount > 0) {
          this.simulatedWriteFailureCount -= 1;
          throw new Error('Simulated transient quota_data DB write error');
        }
        await this.deps.db
          .insert(quotaData)
          .values({
            userId: cell.userId,
            username: cell.username,
            tokenId: cell.tokenId,
            tokenName: cell.tokenName,
            modelName: cell.modelName,
            group: cell.group,
            channelId: cell.channelId,
            nodeName: cell.nodeName,
            createdAt: cell.createdAt,
            count: cell.count,
            quota: cell.quota,
            tokenUsed: cell.tokenUsed,
          })
          .onConflictDoUpdate({
            target: [
              quotaData.createdAt,
              quotaData.userId,
              quotaData.tokenId,
              quotaData.modelName,
              quotaData.group,
              quotaData.channelId,
              quotaData.nodeName,
            ],
            set: {
              username: sql`excluded.username`,
              tokenName: sql`CASE WHEN excluded.token_name <> '' THEN excluded.token_name ELSE ${quotaData.tokenName} END`,
              count: sql`${quotaData.count} + excluded.count`,
              quota: sql`${quotaData.quota} + excluded.quota`,
              tokenUsed: sql`${quotaData.tokenUsed} + excluded.token_used`,
            },
          });
        flushedCount += 1;
      } catch (err) {
        // Re-buffer failed cell so zero data is ever lost!
        this.rebufferCell(cell);
        this.deps.onLogError?.(
          `[QUOTA_DATA_ERR] failed to flush row, re-buffered safely: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return flushedCount;
  }

  /** Merges persisted `quota_data` rows in `[startTs, endTs]` with any un-flushed in-memory cells. */
  private async loadMergedRows(params: {
    startTimestamp?: number;
    endTimestamp?: number;
    userId?: number;
    username?: string;
    modelName?: string;
  }): Promise<QuotaDataRow[]> {
    const nowSec = this.nowSeconds();
    const startTs = alignToHourEpochSeconds(
      params.startTimestamp ?? nowSec - 7 * 86400,
    );
    const endTs = params.endTimestamp ?? nowSec + 3600;

    const conds = [
      gte(quotaData.createdAt, startTs),
      lte(quotaData.createdAt, endTs),
    ];
    if (params.userId !== undefined) {
      conds.push(eq(quotaData.userId, params.userId));
    }
    if (params.username) {
      conds.push(eq(quotaData.username, params.username));
    }
    if (params.modelName) {
      conds.push(eq(quotaData.modelName, params.modelName));
    }

    const dbRows = await this.deps.db
      .select()
      .from(quotaData)
      .where(and(...conds))
      .orderBy(asc(quotaData.createdAt));

    const mergedMap = new Map<string, QuotaDataRow>();
    for (const r of dbRows) {
      const k = this.buildCellKey(r);
      mergedMap.set(k, {...r});
    }

    for (const cell of this.buffer.values()) {
      if (cell.createdAt < startTs || cell.createdAt > endTs) continue;
      if (params.userId !== undefined && cell.userId !== params.userId)
        continue;
      if (params.username && cell.username !== params.username) continue;
      if (params.modelName && cell.modelName !== params.modelName) continue;

      const k = this.buildCellKey(cell);
      const existing = mergedMap.get(k);
      if (existing) {
        existing.count += cell.count;
        existing.quota += cell.quota;
        existing.tokenUsed += cell.tokenUsed;
      } else {
        mergedMap.set(k, {
          id: 0,
          userId: cell.userId,
          username: cell.username,
          tokenId: cell.tokenId,
          tokenName: cell.tokenName,
          modelName: cell.modelName,
          group: cell.group,
          channelId: cell.channelId,
          nodeName: cell.nodeName,
          createdAt: cell.createdAt,
          count: cell.count,
          quota: cell.quota,
          tokenUsed: cell.tokenUsed,
        });
      }
    }

    return [...mergedMap.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Multi-dimensional dashboard query (`GET /api/data/` & `GET /api/data/self`). */
  async queryDashboardData(params: {
    startTimestamp?: number;
    endTimestamp?: number;
    userId?: number;
    username?: string;
    modelName?: string;
  }): Promise<{
    items: QuotaDataRow[];
    summary: {
      total_count: number;
      total_quota: number;
      total_tokens: number;
      unique_models: number;
      unique_users: number;
    };
    by_model: Array<{
      model_name: string;
      count: number;
      quota: number;
      token_used: number;
    }>;
    by_user: Array<{
      user_id: number;
      username: string;
      count: number;
      quota: number;
      token_used: number;
    }>;
  }> {
    const rows = await this.loadMergedRows(params);
    let totalCount = 0;
    let totalQuota = 0;
    let totalTokens = 0;
    const modelAgg = new Map<
      string,
      {model_name: string; count: number; quota: number; token_used: number}
    >();
    const userAgg = new Map<
      number,
      {
        user_id: number;
        username: string;
        count: number;
        quota: number;
        token_used: number;
      }
    >();

    for (const r of rows) {
      totalCount += r.count;
      totalQuota += r.quota;
      totalTokens += r.tokenUsed;

      const m = modelAgg.get(r.modelName) ?? {
        model_name: r.modelName,
        count: 0,
        quota: 0,
        token_used: 0,
      };
      m.count += r.count;
      m.quota += r.quota;
      m.token_used += r.tokenUsed;
      modelAgg.set(r.modelName, m);

      const u = userAgg.get(r.userId) ?? {
        user_id: r.userId,
        username: r.username,
        count: 0,
        quota: 0,
        token_used: 0,
      };
      u.count += r.count;
      u.quota += r.quota;
      u.token_used += r.tokenUsed;
      userAgg.set(r.userId, u);
    }

    return {
      items: rows,
      summary: {
        total_count: totalCount,
        total_quota: totalQuota,
        total_tokens: totalTokens,
        unique_models: modelAgg.size,
        unique_users: userAgg.size,
      },
      by_model: [...modelAgg.values()].sort((a, b) => b.quota - a.quota),
      by_user: [...userAgg.values()].sort((a, b) => b.quota - a.quota),
    };
  }

  /**
   * Role-Isolated Traffic Sankey Diagram (`ROADMAP.md:411`):
   * - Common user (`role < 10`): `token -> group -> model` (scoped to `actor.userId`)
   * - Admin (`10 <= role < 100`): `user -> group -> model -> channel` (**WITHOUT tokens!**)
   * - Root (`role >= 100`): `user -> node -> token -> group -> model -> channel`
   */
  async buildTrafficSankey(params: {
    actor: AuthenticatedActor;
    startTimestamp?: number;
    endTimestamp?: number;
    selfOnly?: boolean;
  }): Promise<TrafficSankeyResponse> {
    const role = params.selfOnly ? USER_ROLE.COMMON : params.actor.role;
    const rows = await this.loadMergedRows({
      ...(params.startTimestamp !== undefined
        ? {startTimestamp: params.startTimestamp}
        : {}),
      ...(params.endTimestamp !== undefined
        ? {endTimestamp: params.endTimestamp}
        : {}),
      ...(role < USER_ROLE.ADMIN ? {userId: params.actor.userId} : {}),
    });

    // Resolve channel names only for Admin / Root
    const channelNames = new Map<number, string>();
    if (role >= USER_ROLE.ADMIN) {
      const chRows = await this.deps.db
        .select({id: channels.id, name: channels.name})
        .from(channels);
      for (const c of chRows) {
        channelNames.set(c.id, c.name);
      }
    }

    const layers: Array<SankeyNodeVo['layer']> =
      role >= USER_ROLE.ROOT
        ? ['user', 'node', 'token', 'group', 'model', 'channel']
        : role >= USER_ROLE.ADMIN
          ? ['user', 'group', 'model', 'channel']
          : ['token', 'group', 'model'];

    const nodeMap = new Map<string, SankeyNodeVo>();
    const linkMap = new Map<string, SankeyLinkVo>();

    const ensureNode = (
      layer: SankeyNodeVo['layer'],
      rawKey: string,
      label: string,
    ): string => {
      const id = `${layer}:${rawKey}`;
      if (!nodeMap.has(id)) {
        nodeMap.set(id, {id, label, layer});
      }
      return id;
    };

    const addLink = (
      source: string,
      target: string,
      row: QuotaDataRow,
    ): void => {
      const lk = `${source}->${target}`;
      const cur = linkMap.get(lk);
      if (cur) {
        cur.quota += row.quota;
        cur.count += row.count;
        cur.tokens += row.tokenUsed;
      } else {
        linkMap.set(lk, {
          source,
          target,
          quota: row.quota,
          count: row.count,
          tokens: row.tokenUsed,
        });
      }
    };

    for (const r of rows) {
      const tokenLabel =
        r.tokenName || (r.tokenId > 0 ? `#${r.tokenId}` : 'playground');
      const groupLabel = r.group || 'default';
      const modelLabel = r.modelName || 'unknown';
      const userLabel = r.username || `user_${r.userId}`;
      const nodeLabel = r.nodeName || 'master';
      const chLabel =
        channelNames.get(r.channelId) ??
        (r.channelId > 0 ? `channel_${r.channelId}` : 'direct');

      let chain: string[];
      if (role >= USER_ROLE.ROOT) {
        chain = [
          ensureNode('user', String(r.userId), userLabel),
          ensureNode('node', nodeLabel, nodeLabel),
          ensureNode(
            'token',
            `${r.userId}:${r.tokenId}:${tokenLabel}`,
            tokenLabel,
          ),
          ensureNode('group', groupLabel, groupLabel),
          ensureNode('model', modelLabel, modelLabel),
          ensureNode('channel', String(r.channelId), chLabel),
        ];
      } else if (role >= USER_ROLE.ADMIN) {
        // Admin strictly omits `token` and `node` (`ROADMAP.md:411`)!
        chain = [
          ensureNode('user', String(r.userId), userLabel),
          ensureNode('group', groupLabel, groupLabel),
          ensureNode('model', modelLabel, modelLabel),
          ensureNode('channel', String(r.channelId), chLabel),
        ];
      } else {
        // Common user sees ONLY `token -> group -> model` (`ROADMAP.md:411`)!
        chain = [
          ensureNode('token', `${r.tokenId}:${tokenLabel}`, tokenLabel),
          ensureNode('group', groupLabel, groupLabel),
          ensureNode('model', modelLabel, modelLabel),
        ];
      }

      for (let i = 0; i < chain.length - 1; i += 1) {
        addLink(chain[i]!, chain[i + 1]!, r);
      }
    }

    return {
      layers,
      nodes: [...nodeMap.values()],
      links: [...linkMap.values()],
    };
  }

  /** Model Rankings (`GET /api/rankings`, `ROADMAP.md:411`). */
  async queryModelRankings(params?: {
    periodHours?: number;
    limit?: number;
  }): Promise<{
    period_hours: number;
    total_requests: number;
    total_tokens: number;
    items: ModelRankingItemVo[];
  }> {
    const periodHours = Math.min(
      24 * 90,
      Math.max(1, Math.trunc(params?.periodHours ?? 24 * 7)),
    );
    const limit = Math.min(100, Math.max(1, Math.trunc(params?.limit ?? 50)));
    const nowSec = this.nowSeconds();
    const rows = await this.loadMergedRows({
      startTimestamp: nowSec - periodHours * 3600,
      endTimestamp: nowSec + 3600,
    });

    let totalRequests = 0;
    let totalTokens = 0;
    const byModel = new Map<
      string,
      {request_count: number; token_used: number; quota_used: number}
    >();

    for (const r of rows) {
      if (!r.modelName) continue;
      totalRequests += r.count;
      totalTokens += r.tokenUsed;
      const m = byModel.get(r.modelName) ?? {
        request_count: 0,
        token_used: 0,
        quota_used: 0,
      };
      m.request_count += r.count;
      m.token_used += r.tokenUsed;
      m.quota_used += r.quota;
      byModel.set(r.modelName, m);
    }

    const sorted = [...byModel.entries()]
      .sort(
        (a, b) =>
          b[1].token_used - a[1].token_used ||
          b[1].request_count - a[1].request_count,
      )
      .slice(0, limit);

    const items: ModelRankingItemVo[] = sorted.map(([modelName, agg], idx) => ({
      rank: idx + 1,
      model_name: modelName,
      request_count: agg.request_count,
      token_used: agg.token_used,
      quota_used: agg.quota_used,
      share_pct:
        totalTokens > 0
          ? Number(((agg.token_used / totalTokens) * 100).toFixed(2))
          : totalRequests > 0
            ? Number(((agg.request_count / totalRequests) * 100).toFixed(2))
            : 0,
    }));

    return {
      period_hours: periodHours,
      total_requests: totalRequests,
      total_tokens: totalTokens,
      items,
    };
  }
}

// ============================================================================
// 2. `perf_metrics` Lock-Free `hotBuckets`, `ClassifyRelayOutcome`, Valkey Hash, & Sparklines
// ============================================================================

export type RelayHealthOutcome =
  | 'success'
  | 'rate_limit'
  | 'timeout'
  | 'client_error'
  | 'upstream_error'
  | 'gateway_error';

/**
 * Reproduces `new-api/pkg/perf_metrics.ClassifyRelayOutcome` (`ROADMAP.md:412`):
 * Distinguishes upstream availability errors from caller-induced 4xx errors so client bad requests
 * do not artificially degrade model availability percentages!
 */
export function classifyRelayOutcome(params: {
  statusCode: number;
  errorCode?: string;
  isTimeout?: boolean;
  isGatewayInternal?: boolean;
}): RelayHealthOutcome {
  if (
    params.isTimeout ||
    params.statusCode === 408 ||
    params.statusCode === 504
  ) {
    return 'timeout';
  }
  const codeLower = (params.errorCode ?? '').toLowerCase();
  if (
    codeLower.includes('timeout') ||
    codeLower.includes('deadline_exceeded')
  ) {
    return 'timeout';
  }
  if (params.statusCode >= 200 && params.statusCode < 400) {
    return 'success';
  }
  if (params.statusCode === 429 || codeLower.includes('rate_limit')) {
    return 'rate_limit';
  }
  if (params.isGatewayInternal) {
    return 'gateway_error';
  }
  if (params.statusCode >= 400 && params.statusCode < 500) {
    return 'client_error';
  }
  return 'upstream_error';
}

export type PerfBucketGranularity = 'minute' | '5min' | 'hour';

export function getGranularitySeconds(g: PerfBucketGranularity): number {
  if (g === 'minute') return 60;
  if (g === '5min') return 300;
  return 3600;
}

export function alignPerfBucketSeconds(
  tsSeconds: number,
  granularity: PerfBucketGranularity,
): number {
  const step = getGranularitySeconds(granularity);
  return Math.floor(tsSeconds / step) * step;
}

export interface PerfSampleInput {
  readonly modelName: string;
  readonly group?: string;
  readonly channelId?: number;
  readonly statusCode: number;
  readonly errorCode?: string;
  readonly isTimeout?: boolean;
  readonly isGatewayInternal?: boolean;
  readonly ttftMs?: number;
  readonly latencyMs?: number;
  readonly outputTokens?: number;
  readonly generationDurationMs?: number;
  readonly timestampSeconds?: number;
}

interface HotPerfBucket {
  readonly bucketTime: number;
  readonly granularity: PerfBucketGranularity;
  readonly modelName: string;
  readonly group: string;
  readonly channelId: number;
  totalCount: number;
  successCount: number;
  upstreamErrorCount: number;
  clientErrorCount: number;
  gatewayErrorCount: number;
  rateLimitCount: number;
  timeoutCount: number;
  ttftSumMs: number;
  ttftCount: number;
  latencySumMs: number;
  latencyCount: number;
  outputTokensSum: number;
  tpsDurationSumMs: number;
}

export interface ComputedPerfSummaryVo {
  readonly model_name: string;
  readonly group: string;
  readonly total_requests: number;
  readonly success_count: number;
  readonly avg_ttft_ms: number;
  readonly avg_latency_ms: number;
  readonly avg_tps: number;
  readonly availability_pct: number;
  readonly success_rate_pct: number;
}

export interface PricingModelSparklineVo {
  readonly model_name: string;
  readonly bucket_timestamps: number[];
  readonly ttft_ms: number[];
  readonly tps: number[];
  readonly latency_ms: number[];
  readonly availability_pct: number[];
  readonly success_rate_pct: number[];
}

function summarizeBucketRows(
  modelName: string,
  group: string,
  rows: ReadonlyArray<
    Pick<
      PerfMetricRow,
      | 'totalCount'
      | 'successCount'
      | 'upstreamErrorCount'
      | 'clientErrorCount'
      | 'gatewayErrorCount'
      | 'rateLimitCount'
      | 'timeoutCount'
      | 'ttftSumMs'
      | 'ttftCount'
      | 'latencySumMs'
      | 'latencyCount'
      | 'outputTokensSum'
      | 'tpsDurationSumMs'
    >
  >,
): ComputedPerfSummaryVo {
  let total = 0;
  let success = 0;
  let clientErr = 0;
  let ttftSum = 0;
  let ttftCnt = 0;
  let latSum = 0;
  let latCnt = 0;
  let outTokSum = 0;
  let tpsDurMs = 0;

  for (const r of rows) {
    total += r.totalCount;
    success += r.successCount;
    clientErr += r.clientErrorCount;
    ttftSum += r.ttftSumMs;
    ttftCnt += r.ttftCount;
    latSum += r.latencySumMs;
    latCnt += r.latencyCount;
    outTokSum += r.outputTokensSum;
    tpsDurMs += r.tpsDurationSumMs;
  }

  // Availability excludes caller 4xx (`client_error`) from denominator (`ClassifyRelayOutcome`)!
  const availDenom = Math.max(0, total - clientErr);
  const availabilityPct =
    availDenom > 0 ? Number(((success / availDenom) * 100).toFixed(2)) : 100;
  const successRatePct =
    total > 0 ? Number(((success / total) * 100).toFixed(2)) : 100;

  return {
    model_name: modelName,
    group,
    total_requests: total,
    success_count: success,
    avg_ttft_ms: ttftCnt > 0 ? Math.round(ttftSum / ttftCnt) : 0,
    avg_latency_ms: latCnt > 0 ? Math.round(latSum / latCnt) : 0,
    avg_tps:
      tpsDurMs > 0 ? Number(((outTokSum * 1000) / tpsDurMs).toFixed(2)) : 0,
    availability_pct: availabilityPct,
    success_rate_pct: successRatePct,
  };
}

/**
 * Real-Time Performance Metrics Engine (`perf_metrics`, `ROADMAP.md:412, 439`).
 * - Lock-free local `hotBuckets` flushed via `ON CONFLICT DO UPDATE` every `flush_interval` minutes.
 * - Failed counters are re-added back into `hotBuckets` so zero samples are lost!
 * - Asynchronously writes each sample to Valkey hash `perf:<model>:<group>:<bucketTs>` (`1h` TTL).
 * - Cleans up rows past `retention_days` when `> 0` (`0` turns off cleanup).
 */
export class PerfMetricsService {
  private readonly hotBuckets = new Map<string, HotPerfBucket>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushInFlight: Promise<number> | null = null;
  private readonly nowSeconds: () => number;
  private simulatedWriteFailureCount = 0;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      valkey?: ValkeyClientLike;
      nowSeconds?: () => number;
      onLogError?: (msg: string) => void;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  simulateNextFlushFailures(count: number): void {
    this.simulatedWriteFailureCount = Math.max(0, Math.trunc(count));
  }

  private getConfiguredGranularity(): PerfBucketGranularity {
    const raw = this.deps.optionCenter
      .get('perf_metrics_setting.bucket_time')
      .trim();
    if (raw === 'minute' || raw === '5min' || raw === 'hour') {
      return raw;
    }
    return 'hour';
  }

  startTimer(): void {
    this.stopTimer();
    const intervalMin = Math.max(
      1,
      this.deps.optionCenter.getInt('perf_metrics_setting.flush_interval', 5),
    );
    this.flushTimer = setInterval(
      () => {
        void this.flushEndedBuckets().catch((err) => {
          this.deps.onLogError?.(
            `[PERF_METRICS_ERR] flush failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      intervalMin * 60 * 1000,
    );
    this.flushTimer.unref?.();
  }

  stopTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  getHotBucketCount(): number {
    return this.hotBuckets.size;
  }

  private buildHotKey(b: {
    bucketTime: number;
    granularity: PerfBucketGranularity;
    modelName: string;
    group: string;
    channelId: number;
  }): string {
    return `${b.granularity}|${b.bucketTime}|${b.modelName}|${b.group}|${b.channelId}`;
  }

  recordRelaySample(sample: PerfSampleInput): void {
    if (!this.deps.optionCenter.getBool('perf_metrics_setting.enabled', true)) {
      return;
    }
    if (!sample.modelName) {
      return;
    }
    const granularity = this.getConfiguredGranularity();
    const ts = sample.timestampSeconds ?? this.nowSeconds();
    const bucketTime = alignPerfBucketSeconds(ts, granularity);
    const group = (sample.group ?? 'default').trim() || 'default';
    const channelId = Math.max(0, Math.trunc(sample.channelId ?? 0));
    const outcome = classifyRelayOutcome({
      statusCode: sample.statusCode,
      ...(sample.errorCode ? {errorCode: sample.errorCode} : {}),
      ...(sample.isTimeout !== undefined ? {isTimeout: sample.isTimeout} : {}),
      ...(sample.isGatewayInternal !== undefined
        ? {isGatewayInternal: sample.isGatewayInternal}
        : {}),
    });

    const key = this.buildHotKey({
      bucketTime,
      granularity,
      modelName: sample.modelName,
      group,
      channelId,
    });
    let bucket = this.hotBuckets.get(key);
    if (!bucket) {
      bucket = {
        bucketTime,
        granularity,
        modelName: sample.modelName,
        group,
        channelId,
        totalCount: 0,
        successCount: 0,
        upstreamErrorCount: 0,
        clientErrorCount: 0,
        gatewayErrorCount: 0,
        rateLimitCount: 0,
        timeoutCount: 0,
        ttftSumMs: 0,
        ttftCount: 0,
        latencySumMs: 0,
        latencyCount: 0,
        outputTokensSum: 0,
        tpsDurationSumMs: 0,
      };
      this.hotBuckets.set(key, bucket);
    }

    bucket.totalCount += 1;
    if (outcome === 'success') bucket.successCount += 1;
    else if (outcome === 'rate_limit') bucket.rateLimitCount += 1;
    else if (outcome === 'timeout') bucket.timeoutCount += 1;
    else if (outcome === 'client_error') bucket.clientErrorCount += 1;
    else if (outcome === 'gateway_error') bucket.gatewayErrorCount += 1;
    else bucket.upstreamErrorCount += 1;

    const ttft =
      sample.ttftMs !== undefined && sample.ttftMs >= 0
        ? Math.round(sample.ttftMs)
        : undefined;
    if (ttft !== undefined) {
      bucket.ttftSumMs += ttft;
      bucket.ttftCount += 1;
    }

    const lat =
      sample.latencyMs !== undefined && sample.latencyMs >= 0
        ? Math.round(sample.latencyMs)
        : undefined;
    if (lat !== undefined) {
      bucket.latencySumMs += lat;
      bucket.latencyCount += 1;
    }

    const outTok = Math.max(0, Math.trunc(sample.outputTokens ?? 0));
    const genDur = Math.max(
      0,
      Math.round(sample.generationDurationMs ?? sample.latencyMs ?? 0),
    );
    if (outTok > 0 && genDur > 0) {
      bucket.outputTokensSum += outTok;
      bucket.tpsDurationSumMs += genDur;
    }

    // Asynchronous Valkey hash write (`perf:<model>:<group>:<bucketTs>`, 1h TTL, `ROADMAP.md:412`)
    if (this.deps.valkey) {
      const valkeyKey = `perf:${sample.modelName}:${group}:${bucketTime}`;
      void this.writeSampleToValkeyAsync(valkeyKey, {
        outcome,
        ...(ttft !== undefined ? {ttftMs: ttft} : {}),
        ...(lat !== undefined ? {latencyMs: lat} : {}),
        outputTokens: outTok,
        tpsDurationMs: outTok > 0 && genDur > 0 ? genDur : 0,
      });
    }
  }

  private async writeSampleToValkeyAsync(
    valkeyKey: string,
    delta: {
      outcome: RelayHealthOutcome;
      ttftMs?: number;
      latencyMs?: number;
      outputTokens: number;
      tpsDurationMs: number;
    },
  ): Promise<void> {
    try {
      const vk = this.deps.valkey as unknown as {
        hincrby?: (k: string, f: string, n: number) => Promise<number>;
        expire?: (k: string, sec: number) => Promise<number>;
        set?: (k: string, v: string, ttlSeconds?: number) => Promise<void>;
        get?: (k: string) => Promise<string | null>;
      };
      if (typeof vk.hincrby === 'function') {
        await vk.hincrby(valkeyKey, 'total_count', 1);
        if (delta.outcome === 'success') {
          await vk.hincrby(valkeyKey, 'success_count', 1);
        }
        if (delta.outcome === 'client_error') {
          await vk.hincrby(valkeyKey, 'client_error_count', 1);
        }
        if (delta.ttftMs !== undefined) {
          await vk.hincrby(valkeyKey, 'ttft_sum_ms', delta.ttftMs);
          await vk.hincrby(valkeyKey, 'ttft_count', 1);
        }
        if (delta.latencyMs !== undefined) {
          await vk.hincrby(valkeyKey, 'latency_sum_ms', delta.latencyMs);
          await vk.hincrby(valkeyKey, 'latency_count', 1);
        }
        if (delta.outputTokens > 0 && delta.tpsDurationMs > 0) {
          await vk.hincrby(valkeyKey, 'output_tokens_sum', delta.outputTokens);
          await vk.hincrby(
            valkeyKey,
            'tps_duration_sum_ms',
            delta.tpsDurationMs,
          );
        }
        await vk.expire?.(valkeyKey, 3600);
      } else if (typeof vk.set === 'function') {
        // Fallback for lightweight mock `ValkeyClientLike` implementations
        const prevRaw = (await vk.get?.(valkeyKey)) ?? '{}';
        let parsed: Record<string, number>;
        try {
          parsed = JSON.parse(prevRaw) as Record<string, number>;
        } catch {
          parsed = {};
        }
        parsed.total_count = (parsed.total_count ?? 0) + 1;
        if (delta.outcome === 'success') {
          parsed.success_count = (parsed.success_count ?? 0) + 1;
        }
        if (delta.outcome === 'client_error') {
          parsed.client_error_count = (parsed.client_error_count ?? 0) + 1;
        }
        if (delta.ttftMs !== undefined) {
          parsed.ttft_sum_ms = (parsed.ttft_sum_ms ?? 0) + delta.ttftMs;
          parsed.ttft_count = (parsed.ttft_count ?? 0) + 1;
        }
        if (delta.latencyMs !== undefined) {
          parsed.latency_sum_ms =
            (parsed.latency_sum_ms ?? 0) + delta.latencyMs;
          parsed.latency_count = (parsed.latency_count ?? 0) + 1;
        }
        await vk.set(valkeyKey, JSON.stringify(parsed), 3600);
      }
    } catch {
      // Best-effort async Valkey mirror (`ROADMAP.md:412`)
    }
  }

  private readdHotBucket(b: HotPerfBucket): void {
    const key = this.buildHotKey(b);
    const cur = this.hotBuckets.get(key);
    if (!cur) {
      this.hotBuckets.set(key, {...b});
      return;
    }
    cur.totalCount += b.totalCount;
    cur.successCount += b.successCount;
    cur.upstreamErrorCount += b.upstreamErrorCount;
    cur.clientErrorCount += b.clientErrorCount;
    cur.gatewayErrorCount += b.gatewayErrorCount;
    cur.rateLimitCount += b.rateLimitCount;
    cur.timeoutCount += b.timeoutCount;
    cur.ttftSumMs += b.ttftSumMs;
    cur.ttftCount += b.ttftCount;
    cur.latencySumMs += b.latencySumMs;
    cur.latencyCount += b.latencyCount;
    cur.outputTokensSum += b.outputTokensSum;
    cur.tpsDurationSumMs += b.tpsDurationSumMs;
  }

  /**
   * Flushes `hotBuckets` whose period has ended (or all buckets when `includeCurrentPeriod` is true)
   * using `ON CONFLICT DO UPDATE` counter additions, re-adding failed counters on error (`ROADMAP.md:412, 439`).
   */
  async flushEndedBuckets(options?: {
    includeCurrentPeriod?: boolean;
  }): Promise<number> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    this.flushInFlight = this.doFlush(
      Boolean(options?.includeCurrentPeriod),
    ).finally(() => {
      this.flushInFlight = null;
    });
    return this.flushInFlight;
  }

  private async doFlush(includeCurrentPeriod: boolean): Promise<number> {
    const nowSec = this.nowSeconds();
    const toFlush: HotPerfBucket[] = [];

    for (const [key, b] of [...this.hotBuckets.entries()]) {
      const periodEnd = b.bucketTime + getGranularitySeconds(b.granularity);
      if (includeCurrentPeriod || periodEnd <= nowSec) {
        toFlush.push(b);
        this.hotBuckets.delete(key);
      }
    }

    let flushed = 0;
    for (const b of toFlush) {
      try {
        if (this.simulatedWriteFailureCount > 0) {
          this.simulatedWriteFailureCount -= 1;
          throw new Error('Simulated transient perf_metrics DB write error');
        }
        await this.deps.db
          .insert(perfMetrics)
          .values({
            bucketTime: b.bucketTime,
            granularity: b.granularity,
            modelName: b.modelName,
            group: b.group,
            channelId: b.channelId,
            totalCount: b.totalCount,
            successCount: b.successCount,
            upstreamErrorCount: b.upstreamErrorCount,
            clientErrorCount: b.clientErrorCount,
            gatewayErrorCount: b.gatewayErrorCount,
            rateLimitCount: b.rateLimitCount,
            timeoutCount: b.timeoutCount,
            ttftSumMs: b.ttftSumMs,
            ttftCount: b.ttftCount,
            latencySumMs: b.latencySumMs,
            latencyCount: b.latencyCount,
            outputTokensSum: b.outputTokensSum,
            tpsDurationSumMs: b.tpsDurationSumMs,
            updatedAt: nowSec,
          })
          .onConflictDoUpdate({
            target: [
              perfMetrics.bucketTime,
              perfMetrics.granularity,
              perfMetrics.modelName,
              perfMetrics.group,
              perfMetrics.channelId,
            ],
            set: {
              totalCount: sql`${perfMetrics.totalCount} + excluded.total_count`,
              successCount: sql`${perfMetrics.successCount} + excluded.success_count`,
              upstreamErrorCount: sql`${perfMetrics.upstreamErrorCount} + excluded.upstream_error_count`,
              clientErrorCount: sql`${perfMetrics.clientErrorCount} + excluded.client_error_count`,
              gatewayErrorCount: sql`${perfMetrics.gatewayErrorCount} + excluded.gateway_error_count`,
              rateLimitCount: sql`${perfMetrics.rateLimitCount} + excluded.rate_limit_count`,
              timeoutCount: sql`${perfMetrics.timeoutCount} + excluded.timeout_count`,
              ttftSumMs: sql`${perfMetrics.ttftSumMs} + excluded.ttft_sum_ms`,
              ttftCount: sql`${perfMetrics.ttftCount} + excluded.ttft_count`,
              latencySumMs: sql`${perfMetrics.latencySumMs} + excluded.latency_sum_ms`,
              latencyCount: sql`${perfMetrics.latencyCount} + excluded.latency_count`,
              outputTokensSum: sql`${perfMetrics.outputTokensSum} + excluded.output_tokens_sum`,
              tpsDurationSumMs: sql`${perfMetrics.tpsDurationSumMs} + excluded.tps_duration_sum_ms`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
        flushed += 1;
      } catch (err) {
        // Re-add failed counters back into `hotBuckets` so zero data is ever lost!
        this.readdHotBucket(b);
        this.deps.onLogError?.(
          `[PERF_METRICS_ERR] failed to flush bucket, counters re-added safely: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Cleanup rows past `retention_days` (`0` turns off cleanup, `ROADMAP.md:412`)
    const retentionDays = this.deps.optionCenter.getInt(
      'perf_metrics_setting.retention_days',
      0,
    );
    if (retentionDays > 0) {
      const cutoff = nowSec - retentionDays * 86400;
      await this.deps.db
        .delete(perfMetrics)
        .where(lt(perfMetrics.bucketTime, cutoff))
        .catch(() => undefined);
    }

    return flushed;
  }

  /** Merges persisted `perf_metrics` DB rows with local `hotBuckets` (`ROADMAP.md:412`). */
  async queryMergedBuckets(params: {
    modelName?: string;
    group?: string;
    startTimestamp?: number;
    endTimestamp?: number;
  }): Promise<PerfMetricRow[]> {
    const nowSec = this.nowSeconds();
    const startTs = params.startTimestamp ?? nowSec - 24 * 3600;
    const endTs = params.endTimestamp ?? nowSec + 3600;

    const conds = [
      gte(perfMetrics.bucketTime, startTs),
      lte(perfMetrics.bucketTime, endTs),
    ];
    if (params.modelName) {
      conds.push(eq(perfMetrics.modelName, params.modelName));
    }
    if (params.group && params.group !== 'auto') {
      conds.push(eq(perfMetrics.group, params.group));
    }

    const dbRows = await this.deps.db
      .select()
      .from(perfMetrics)
      .where(and(...conds))
      .orderBy(asc(perfMetrics.bucketTime));

    const merged = new Map<string, PerfMetricRow>();
    for (const r of dbRows) {
      const k = this.buildHotKey({
        bucketTime: r.bucketTime,
        granularity: (r.granularity as PerfBucketGranularity) || 'hour',
        modelName: r.modelName,
        group: r.group,
        channelId: r.channelId,
      });
      merged.set(k, {...r});
    }

    for (const b of this.hotBuckets.values()) {
      if (b.bucketTime < startTs || b.bucketTime > endTs) continue;
      if (params.modelName && b.modelName !== params.modelName) continue;
      if (params.group && params.group !== 'auto' && b.group !== params.group) {
        continue;
      }
      const k = this.buildHotKey(b);
      const existing = merged.get(k);
      if (existing) {
        existing.totalCount += b.totalCount;
        existing.successCount += b.successCount;
        existing.upstreamErrorCount += b.upstreamErrorCount;
        existing.clientErrorCount += b.clientErrorCount;
        existing.gatewayErrorCount += b.gatewayErrorCount;
        existing.rateLimitCount += b.rateLimitCount;
        existing.timeoutCount += b.timeoutCount;
        existing.ttftSumMs += b.ttftSumMs;
        existing.ttftCount += b.ttftCount;
        existing.latencySumMs += b.latencySumMs;
        existing.latencyCount += b.latencyCount;
        existing.outputTokensSum += b.outputTokensSum;
        existing.tpsDurationSumMs += b.tpsDurationSumMs;
      } else {
        merged.set(k, {
          id: 0,
          bucketTime: b.bucketTime,
          granularity: b.granularity,
          modelName: b.modelName,
          group: b.group,
          channelId: b.channelId,
          totalCount: b.totalCount,
          successCount: b.successCount,
          upstreamErrorCount: b.upstreamErrorCount,
          clientErrorCount: b.clientErrorCount,
          gatewayErrorCount: b.gatewayErrorCount,
          rateLimitCount: b.rateLimitCount,
          timeoutCount: b.timeoutCount,
          ttftSumMs: b.ttftSumMs,
          ttftCount: b.ttftCount,
          latencySumMs: b.latencySumMs,
          latencyCount: b.latencyCount,
          outputTokensSum: b.outputTokensSum,
          tpsDurationSumMs: b.tpsDurationSumMs,
          updatedAt: nowSec,
        });
      }
    }

    return [...merged.values()].sort((a, b) => a.bucketTime - b.bucketTime);
  }

  /** `GET /api/perf-metrics/summary` */
  async querySummary(params: {
    modelName?: string;
    group?: string;
    startTimestamp?: number;
    endTimestamp?: number;
  }): Promise<ComputedPerfSummaryVo[]> {
    const rows = await this.queryMergedBuckets(params);
    const byModel = new Map<string, PerfMetricRow[]>();
    for (const r of rows) {
      const list = byModel.get(r.modelName) ?? [];
      list.push(r);
      byModel.set(r.modelName, list);
    }
    const targetGroup = params.group ?? 'default';
    return [...byModel.entries()].map(([m, mRows]) =>
      summarizeBucketRows(m, targetGroup, mRows),
    );
  }

  /**
   * Admin-only `GET /api/data/perf-metrics/summary` (`ROADMAP.md:412`):
   * Aggregates across all configured groups in `GroupRatio` PLUS `"auto"`.
   */
  async queryAdminMultiGroupSummary(params?: {
    modelName?: string;
    startTimestamp?: number;
    endTimestamp?: number;
  }): Promise<{
    groups: string[];
    by_group: Record<string, ComputedPerfSummaryVo[]>;
  }> {
    const configuredGroups = Object.keys(
      getGroupRatioMap(this.deps.optionCenter),
    );
    const allGroups = [...new Set([...configuredGroups, 'auto'])];
    const rows = await this.queryMergedBuckets({
      ...(params?.modelName ? {modelName: params.modelName} : {}),
      ...(params?.startTimestamp !== undefined
        ? {startTimestamp: params.startTimestamp}
        : {}),
      ...(params?.endTimestamp !== undefined
        ? {endTimestamp: params.endTimestamp}
        : {}),
    });

    const byGroup: Record<string, ComputedPerfSummaryVo[]> = {};
    for (const g of allGroups) {
      const filtered = g === 'auto' ? rows : rows.filter((r) => r.group === g);
      const byModel = new Map<string, PerfMetricRow[]>();
      for (const r of filtered) {
        const list = byModel.get(r.modelName) ?? [];
        list.push(r);
        byModel.set(r.modelName, list);
      }
      byGroup[g] = [...byModel.entries()].map(([m, mRows]) =>
        summarizeBucketRows(m, g, mRows),
      );
    }

    return {groups: allGroups, by_group: byGroup};
  }

  /**
   * Pricing card sparklines (`ROADMAP.md:412`):
   * Reports TTFT, TPS, latency, availability, and success-rate sparklines across
   * up to the **24 most recent non-empty hours within the last 7 days**!
   */
  async queryPricingSparklinesLast7Days(
    modelName?: string,
  ): Promise<Record<string, PricingModelSparklineVo>> {
    const nowSec = this.nowSeconds();
    const rows = await this.queryMergedBuckets({
      ...(modelName ? {modelName} : {}),
      startTimestamp: nowSec - 7 * 86400,
      endTimestamp: nowSec + 3600,
    });

    const byModelHour = new Map<string, Map<number, PerfMetricRow[]>>();
    for (const r of rows) {
      if (r.totalCount <= 0) continue;
      const hourBucket = alignToHourEpochSeconds(r.bucketTime);
      let hourMap = byModelHour.get(r.modelName);
      if (!hourMap) {
        hourMap = new Map<number, PerfMetricRow[]>();
        byModelHour.set(r.modelName, hourMap);
      }
      const list = hourMap.get(hourBucket) ?? [];
      list.push(r);
      hourMap.set(hourBucket, list);
    }

    const out: Record<string, PricingModelSparklineVo> = {};
    for (const [m, hourMap] of byModelHour.entries()) {
      const recent24Hours = [...hourMap.keys()]
        .sort((a, b) => a - b)
        .slice(-24);
      const spark: PricingModelSparklineVo = {
        model_name: m,
        bucket_timestamps: [],
        ttft_ms: [],
        tps: [],
        latency_ms: [],
        availability_pct: [],
        success_rate_pct: [],
      };
      for (const h of recent24Hours) {
        const summary = summarizeBucketRows(m, 'auto', hourMap.get(h) ?? []);
        spark.bucket_timestamps.push(h);
        spark.ttft_ms.push(summary.avg_ttft_ms);
        spark.tps.push(summary.avg_tps);
        spark.latency_ms.push(summary.avg_latency_ms);
        spark.availability_pct.push(summary.availability_pct);
        spark.success_rate_pct.push(summary.success_rate_pct);
      }
      out[m] = spark;
    }

    return out;
  }
}
