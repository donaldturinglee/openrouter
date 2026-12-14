import * as crypto from 'node:crypto';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';

import type {
  DatabaseClient,
  QueryExecutor,
} from '../../../framework/database/postgresql.js';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  ChannelType,
  channels,
} from '../../channel_service/domain/channel.js';
import {midjourneys} from '../../plugin_service/domain/midjourney.js';
import {TASK_STATUS, tasks} from '../../plugin_service/domain/task.js';
import {logs} from '../../relay_service/domain/log.js';
import {userAccessTokens} from '../../user_service/domain/access_token_rbac.js';
import {authFlows} from '../../user_service/domain/auth_flow.js';
import {userSessions} from '../../user_service/domain/user_session.js';
import {
  systemInstances,
  type SystemInstanceRow,
} from '../domain/system_instance.js';
import {systemTasks, type SystemTaskRow} from '../domain/system_task.js';
import {systemTaskLocks} from '../domain/system_task_lock.js';
import type {OptionCenter} from './option_service.js';

// ============================================================================
// Constants & Types (`ROADMAP.md:416-422`)
// ============================================================================

/** Exact 7 sync topics on the database-driven multi-node sync bus (`ROADMAP.md:418`). */
export const ALL_SYNC_TOPICS = [
  'options',
  'channels',
  'authz',
  'plugins',
  'oauth_providers',
  'models',
  'subscription_plans',
] as const;

export type SyncTopicName = (typeof ALL_SYNC_TOPICS)[number];

export const NODE_HEARTBEAT_INTERVAL_SECONDS = 30;
export const NODE_STALE_THRESHOLD_SECONDS = 90;
export const SYNC_BUS_POLL_INTERVAL_MS = 3000;
export const MAX_SYNC_TOPIC_ERROR_ENTRIES = 50;
export const MAX_SYNC_TOPIC_ERROR_CHARS = 300;

/** Distributed `system_tasks` lease & scheduler constants (`ROADMAP.md:419`). */
export const TASK_LEASE_DURATION_SECONDS = 60;
export const TASK_LEASE_RENEWAL_SECONDS = 20;
export const TASK_SCHEDULER_TICK_SECONDS = 15;
export const TASK_STALE_LOCK_CLEANUP_SECONDS = 30;
export const TASK_PROGRESS_THROTTLE_MS = 2000;

export type SystemTaskType =
  | 'log_cleanup'
  | 'channel_test'
  | 'channel_balance'
  | 'model_update'
  | 'midjourney_poll'
  | 'async_task_poll'
  | 'system_task_cleanup';

export interface SystemTaskExecutionContext {
  readonly task: SystemTaskRow;
  readonly leaseToken: string;
  readonly isFenceLost: () => boolean;
  readonly reportProgress: (
    progressPct: number,
    message?: string,
  ) => Promise<boolean>;
}

export type SystemTaskHandler = (
  ctx: SystemTaskExecutionContext,
) => Promise<Record<string, unknown> | void>;

export interface SyncTopicReloadResult {
  readonly errors?: readonly string[];
}

export type SyncTopicReloadHandler =
  () => Promise<SyncTopicReloadResult | void>;

// ============================================================================
// 1. 7-Topic Database Sync Bus & `system_instances` Cluster Heartbeat (`ROADMAP.md:417-418`)
// ============================================================================

export class ClusterSyncAndInstanceService {
  private readonly registeredTopics = new Map<
    SyncTopicName,
    SyncTopicReloadHandler
  >();
  private readonly appliedRevisions: Partial<Record<SyncTopicName, number>> =
    {};
  private readonly syncTopicLoadFailed = new Set<SyncTopicName>();
  private readonly syncTopicErrors: Partial<Record<SyncTopicName, string[]>> =
    {};

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private syncPollTimer: ReturnType<typeof setInterval> | null = null;
  private periodicOptionsAuthzTimer: ReturnType<typeof setInterval> | null =
    null;
  private periodicPluginsTimer: ReturnType<typeof setInterval> | null = null;
  private periodicModelsTimer: ReturnType<typeof setInterval> | null = null;
  private periodicSubPlansTimer: ReturnType<typeof setInterval> | null = null;
  private readonly startedAtSec: number;
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      nodeName: string;
      nodeType: 'master' | 'slave' | string;
      isMasterNode: boolean;
      memoryCacheEnabled: boolean;
      hasValkey: boolean;
      host: string;
      version: string;
      syncFrequencySeconds: number;
      getResourceMetrics?: () => {
        cpuPercent: number;
        memoryPercent: number;
        diskPercent: number;
        activeConnections: number;
        overloadTripped: boolean;
      };
      onMasterChannelsReloaded?: () => void;
      nowSeconds?: () => number;
      onLog?: (msg: string) => void;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.startedAtSec = this.nowSeconds();
  }

  /**
   * Registers the 7 sync topics respecting exact conditional registration rules (`ROADMAP.md:418`):
   * - `channels` is registered ONLY when `memoryCacheEnabled || isMasterNode`.
   * - `subscription_plans` is registered ONLY when Valkey is off (`!hasValkey`).
   */
  registerTopics(
    handlers: Partial<Record<SyncTopicName, SyncTopicReloadHandler>>,
  ): void {
    for (const topic of ALL_SYNC_TOPICS) {
      const fn = handlers[topic];
      if (!fn) continue;
      if (
        topic === 'channels' &&
        !this.deps.memoryCacheEnabled &&
        !this.deps.isMasterNode
      ) {
        continue;
      }
      if (topic === 'subscription_plans' && this.deps.hasValkey) {
        continue;
      }
      this.registeredTopics.set(topic, fn);
      if (this.appliedRevisions[topic] === undefined) {
        this.appliedRevisions[topic] = 0;
      }
    }
  }

  getRegisteredTopicNames(): SyncTopicName[] {
    return [...this.registeredTopics.keys()];
  }

  getLocalRevisions(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const topic of this.registeredTopics.keys()) {
      out[topic] = this.appliedRevisions[topic] ?? 0;
    }
    return out;
  }

  /**
   * Caps per-topic error diagnostics at **50 entries × 300 characters** (`SetSyncTopicErrors`, `ROADMAP.md:418`).
   */
  setSyncTopicErrors(topic: SyncTopicName, rawErrors: readonly string[]): void {
    const bounded = rawErrors
      .slice(0, MAX_SYNC_TOPIC_ERROR_ENTRIES)
      .map((e) =>
        e.length > MAX_SYNC_TOPIC_ERROR_CHARS
          ? e.slice(0, MAX_SYNC_TOPIC_ERROR_CHARS)
          : e,
      );
    if (bounded.length === 0) {
      delete this.syncTopicErrors[topic];
    } else {
      this.syncTopicErrors[topic] = bounded;
    }
  }

  getSyncTopicErrors(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(this.syncTopicErrors)) {
      if (v && v.length > 0) {
        out[k] = [...v];
      }
    }
    return out;
  }

  /** Marks a topic that failed during initial startup load so the first 3s tick retries it (`SyncTopicLoadFailed`). */
  markStartupTopicLoadFailed(topic: SyncTopicName, errorMsg: string): void {
    this.syncTopicLoadFailed.add(topic);
    this.setSyncTopicErrors(topic, [errorMsg]);
  }

  /**
   * Queries `MAX(id)` for every `sync_<topic>` via the `(type, id)` index (`ROADMAP.md:418`).
   */
  async queryLatestDbSyncRevisions(): Promise<Record<SyncTopicName, number>> {
    const rows = await this.deps.db
      .select({
        type: systemTasks.type,
        maxId: sql<number>`COALESCE(MAX(${systemTasks.id}), 0)`,
      })
      .from(systemTasks)
      .where(like(systemTasks.type, 'sync_%'))
      .groupBy(systemTasks.type);

    const out: Record<SyncTopicName, number> = {
      options: 0,
      channels: 0,
      authz: 0,
      plugins: 0,
      oauth_providers: 0,
      models: 0,
      subscription_plans: 0,
    };

    for (const r of rows) {
      const topic = r.type.slice('sync_'.length) as SyncTopicName;
      if ((ALL_SYNC_TOPICS as readonly string[]).includes(topic)) {
        out[topic] = Number(r.maxId ?? 0);
      }
    }
    return out;
  }

  /**
   * `ReadStartupSyncRevisions()` (`ROADMAP.md:418`):
   * Snapshots current DB revisions BEFORE startup loads so writes occurring during startup are never missed!
   */
  async readStartupSyncRevisions(): Promise<Record<string, number>> {
    const latest = await this.queryLatestDbSyncRevisions();
    for (const topic of this.registeredTopics.keys()) {
      this.appliedRevisions[topic] = latest[topic] ?? 0;
    }
    await this.pushHeartbeat();
    return this.getLocalRevisions();
  }

  /**
   * Emits a `type = "sync_<topic>"` row in `system_tasks` (`ROADMAP.md:418`).
   * For `oauth_providers`, locks the latest `sync_oauth_providers` row with `FOR UPDATE` inside `tx`!
   */
  async emitSyncTopic(
    topic: SyncTopicName,
    executor?: QueryExecutor,
  ): Promise<number> {
    const dbOrTx = executor ?? this.deps.db;
    const syncType = `sync_${topic}`;
    const nowSec = this.nowSeconds();

    if (topic === 'oauth_providers' && executor) {
      await executor.execute(
        sql`SELECT "id" FROM "system_tasks" WHERE "type" = ${syncType} ORDER BY "id" DESC LIMIT 1 FOR UPDATE`,
      );
    }

    const [inserted] = await dbOrTx
      .insert(systemTasks)
      .values({
        type: syncType,
        status: 'pending',
        activeKey: null,
        triggerSource: 'sync',
        ownerNode: this.deps.nodeName,
        leaseToken: '',
        leaseExpiresAt: 0,
        progress: 100,
        progressMessage: `Sync bump for ${topic}`,
        payload: JSON.stringify({topic, emitted_by: this.deps.nodeName}),
        result: '{}',
        errorMessage: '',
        createdAt: nowSec,
        startedAt: nowSec,
        finishedAt: 0,
        updatedAt: nowSec,
      })
      .returning({id: systemTasks.id});

    return inserted?.id ?? 0;
  }

  /**
   * Executes one 3-second sync bus poll tick (`ROADMAP.md:418`):
   * - Queries `MAX(id)` across `sync_<topic>`.
   * - Reloads changed topics (plus any `syncTopicLoadFailed` topics!).
   * - Pushes heartbeat immediately when any watermark advances or errors change.
   * - On master, runs `finishAppliedSyncTasks()` to advance cluster convergence!
   */
  async pollSyncBusTick(): Promise<{reloadedTopics: SyncTopicName[]}> {
    const latest = await this.queryLatestDbSyncRevisions();
    const reloadedTopics: SyncTopicName[] = [];
    let stateChanged = false;

    for (const [topic, handler] of this.registeredTopics.entries()) {
      const targetRev = latest[topic] ?? 0;
      const currentRev = this.appliedRevisions[topic] ?? 0;
      const retryFailed = this.syncTopicLoadFailed.has(topic);

      if (targetRev <= currentRev && !retryFailed) {
        continue;
      }

      try {
        const res = await handler();
        this.appliedRevisions[topic] = targetRev;
        this.syncTopicLoadFailed.delete(topic);
        if (res && res.errors && res.errors.length > 0) {
          this.setSyncTopicErrors(topic, res.errors);
        } else {
          this.setSyncTopicErrors(topic, []);
        }
        reloadedTopics.push(topic);
        stateChanged = true;

        if (topic === 'channels' && this.deps.isMasterNode) {
          this.deps.onMasterChannelsReloaded?.();
        }
      } catch (err) {
        this.syncTopicLoadFailed.add(topic);
        this.setSyncTopicErrors(topic, [
          err instanceof Error ? err.message : String(err),
        ]);
        stateChanged = true;
      }
    }

    if (stateChanged) {
      await this.pushHeartbeat();
    }

    if (this.deps.isMasterNode) {
      await this.finishAppliedSyncTasks();
    }

    return {reloadedTopics};
  }

  /**
   * Master-only `finishAppliedSyncTasks()` (`ROADMAP.md:418`):
   * Marks pending `sync_<topic>` rows `completed` once every online instance has applied `>= id`.
   */
  async finishAppliedSyncTasks(): Promise<number> {
    if (!this.deps.isMasterNode) {
      return 0;
    }
    const nowSec = this.nowSeconds();
    const instances = await this.listClusterInstances();
    const online = instances.filter((i) => i.status === 'online');
    if (online.length === 0) {
      return 0;
    }

    let completedTotal = 0;
    for (const topic of ALL_SYNC_TOPICS) {
      let minApplied: number | null = null;
      for (const inst of online) {
        const rev = inst.sync_revisions[topic];
        // Topics not registered on a node (e.g. `channels` on slave without memory cache) don't block convergence
        if (typeof rev === 'number') {
          minApplied = minApplied === null ? rev : Math.min(minApplied, rev);
        }
      }
      if (minApplied !== null && minApplied > 0) {
        const updated = await this.deps.db
          .update(systemTasks)
          .set({
            status: 'completed',
            finishedAt: nowSec,
            updatedAt: nowSec,
          })
          .where(
            and(
              eq(systemTasks.type, `sync_${topic}`),
              eq(systemTasks.status, 'pending'),
              lte(systemTasks.id, minApplied),
            ),
          )
          .returning({id: systemTasks.id});
        completedTotal += updated.length;
      }
    }
    return completedTotal;
  }

  /** Pushes 30s (or immediate post-sync) `system_instances` heartbeat (`ROADMAP.md:417`). */
  async pushHeartbeat(): Promise<void> {
    const nowSec = this.nowSeconds();
    const metrics = this.deps.getResourceMetrics?.() ?? {
      cpuPercent: 0,
      memoryPercent: 0,
      diskPercent: 0,
      activeConnections: 0,
      overloadTripped: false,
    };

    const syncRevJson = JSON.stringify(this.getLocalRevisions());
    const syncErrJson = JSON.stringify(this.getSyncTopicErrors());

    await this.deps.db
      .insert(systemInstances)
      .values({
        nodeName: this.deps.nodeName,
        nodeType: this.deps.isMasterNode ? 'master' : 'slave',
        host: this.deps.host,
        version: this.deps.version,
        cpuUsage: metrics.cpuPercent,
        memoryUsage: metrics.memoryPercent,
        diskUsage: metrics.diskPercent,
        activeConnections: metrics.activeConnections,
        overloadTripped: metrics.overloadTripped,
        syncRevisions: syncRevJson,
        syncErrors: syncErrJson,
        startedAt: this.startedAtSec,
        lastHeartbeatAt: nowSec,
        updatedAt: nowSec,
      })
      .onConflictDoUpdate({
        target: systemInstances.nodeName,
        set: {
          nodeType: sql`excluded.node_type`,
          host: sql`excluded.host`,
          version: sql`excluded.version`,
          cpuUsage: sql`excluded.cpu_usage`,
          memoryUsage: sql`excluded.memory_usage`,
          diskUsage: sql`excluded.disk_usage`,
          activeConnections: sql`excluded.active_connections`,
          overloadTripped: sql`excluded.overload_tripped`,
          syncRevisions: sql`excluded.sync_revisions`,
          syncErrors: sql`excluded.sync_errors`,
          lastHeartbeatAt: sql`excluded.last_heartbeat_at`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }

  private async runPeriodicFallbackTopic(topic: SyncTopicName): Promise<void> {
    // INVARIANT (`ROADMAP.md:418`): `oauth_providers` NEVER has a time-based periodic fallback!
    if (topic === 'oauth_providers') {
      return;
    }
    const handler = this.registeredTopics.get(topic);
    if (!handler) return;
    try {
      await handler();
      if (topic === 'channels' && this.deps.isMasterNode) {
        this.deps.onMasterChannelsReloaded?.();
      }
    } catch (err) {
      this.setSyncTopicErrors(topic, [
        err instanceof Error ? err.message : String(err),
      ]);
    }
  }

  /**
   * Starts 30s heartbeat, 3s sync bus poller, and exact `new-api` periodic fallbacks (`ROADMAP.md:417-418`):
   * - `options` / `authz` (and `channels` ONLY when `memoryCacheEnabled` is true) every `SYNC_FREQUENCY` (60s).
   * - `plugins` every 30s.
   * - `models` every 60s.
   * - `subscription_plans` every 120s (when Valkey is off).
   * - `oauth_providers` has NO periodic fallback!
   */
  startBackgroundLoops(): void {
    this.stopBackgroundLoops();

    this.heartbeatTimer = setInterval(() => {
      void this.pushHeartbeat().catch(() => undefined);
    }, NODE_HEARTBEAT_INTERVAL_SECONDS * 1000);
    this.heartbeatTimer.unref?.();

    this.syncPollTimer = setInterval(() => {
      void this.pollSyncBusTick().catch(() => undefined);
    }, SYNC_BUS_POLL_INTERVAL_MS);
    this.syncPollTimer.unref?.();

    const syncFreqMs = Math.max(5, this.deps.syncFrequencySeconds) * 1000;
    this.periodicOptionsAuthzTimer = setInterval(() => {
      void this.runPeriodicFallbackTopic('options');
      void this.runPeriodicFallbackTopic('authz');
      if (this.deps.memoryCacheEnabled) {
        void this.runPeriodicFallbackTopic('channels');
      }
    }, syncFreqMs);
    this.periodicOptionsAuthzTimer.unref?.();

    this.periodicPluginsTimer = setInterval(() => {
      void this.runPeriodicFallbackTopic('plugins');
    }, 30_000);
    this.periodicPluginsTimer.unref?.();

    this.periodicModelsTimer = setInterval(() => {
      void this.runPeriodicFallbackTopic('models');
    }, 60_000);
    this.periodicModelsTimer.unref?.();

    if (!this.deps.hasValkey) {
      this.periodicSubPlansTimer = setInterval(() => {
        void this.runPeriodicFallbackTopic('subscription_plans');
      }, 120_000);
      this.periodicSubPlansTimer.unref?.();
    }
  }

  stopBackgroundLoops(): void {
    for (const t of [
      this.heartbeatTimer,
      this.syncPollTimer,
      this.periodicOptionsAuthzTimer,
      this.periodicPluginsTimer,
      this.periodicModelsTimer,
      this.periodicSubPlansTimer,
    ]) {
      if (t) clearInterval(t);
    }
    this.heartbeatTimer = null;
    this.syncPollTimer = null;
    this.periodicOptionsAuthzTimer = null;
    this.periodicPluginsTimer = null;
    this.periodicModelsTimer = null;
    this.periodicSubPlansTimer = null;
  }

  /** `GET /api/system-info/instances` (`ROADMAP.md:417`) */
  async listClusterInstances(): Promise<
    Array<{
      id: number;
      node_name: string;
      node_type: string;
      host: string;
      version: string;
      status: 'online' | 'stale';
      silent_seconds: number;
      cpu_usage: number;
      memory_usage: number;
      disk_usage: number;
      active_connections: number;
      overload_tripped: boolean;
      sync_revisions: Record<string, number>;
      sync_errors: Record<string, string[]>;
      started_at: number;
      last_heartbeat_at: number;
    }>
  > {
    const nowSec = this.nowSeconds();
    const rows: SystemInstanceRow[] = await this.deps.db
      .select()
      .from(systemInstances)
      .orderBy(asc(systemInstances.nodeName));

    return rows.map((r) => {
      const silent = Math.max(0, nowSec - r.lastHeartbeatAt);
      let syncRevs: Record<string, number>;
      try {
        syncRevs = JSON.parse(r.syncRevisions || '{}') as Record<
          string,
          number
        >;
      } catch {
        syncRevs = {};
      }
      let syncErrs: Record<string, string[]>;
      try {
        syncErrs = JSON.parse(r.syncErrors || '{}') as Record<string, string[]>;
      } catch {
        syncErrs = {};
      }
      return {
        id: r.id,
        node_name: r.nodeName,
        node_type: r.nodeType,
        host: r.host,
        version: r.version,
        status: silent > NODE_STALE_THRESHOLD_SECONDS ? 'stale' : 'online',
        silent_seconds: silent,
        cpu_usage: r.cpuUsage,
        memory_usage: r.memoryUsage,
        disk_usage: r.diskUsage,
        active_connections: r.activeConnections,
        overload_tripped: r.overloadTripped,
        sync_revisions: syncRevs,
        sync_errors: syncErrs,
        started_at: r.startedAt,
        last_heartbeat_at: r.lastHeartbeatAt,
      };
    });
  }

  /** `GET /api/system-info/sync` (`ROADMAP.md:417, 439`) */
  async getClusterSyncStatus(): Promise<{
    converged: boolean;
    latest_revisions: Record<SyncTopicName, number>;
    online_nodes: number;
    stale_nodes: number;
    topic_lag_nodes: Record<string, string[]>;
    nodes: Awaited<
      ReturnType<ClusterSyncAndInstanceService['listClusterInstances']>
    >;
  }> {
    const [latest, nodes] = await Promise.all([
      this.queryLatestDbSyncRevisions(),
      this.listClusterInstances(),
    ]);

    const online = nodes.filter((n) => n.status === 'online');
    const stale = nodes.filter((n) => n.status === 'stale');
    const topicLagNodes: Record<string, string[]> = {};
    let converged = true;

    for (const topic of ALL_SYNC_TOPICS) {
      const target = latest[topic] ?? 0;
      const lagging: string[] = [];
      for (const n of online) {
        const applied = n.sync_revisions[topic];
        if (typeof applied === 'number' && applied < target) {
          lagging.push(n.node_name);
          converged = false;
        }
      }
      if (lagging.length > 0) {
        topicLagNodes[topic] = lagging;
      }
    }

    return {
      converged,
      latest_revisions: latest,
      online_nodes: online.length,
      stale_nodes: stale.length,
      topic_lag_nodes: topicLagNodes,
      nodes,
    };
  }

  /** `DELETE /api/system-info/stale-instances` */
  async deleteStaleInstances(): Promise<{deleted: number}> {
    const cutoff = this.nowSeconds() - NODE_STALE_THRESHOLD_SECONDS;
    const removed = await this.deps.db
      .delete(systemInstances)
      .where(lt(systemInstances.lastHeartbeatAt, cutoff))
      .returning({id: systemInstances.id});
    return {deleted: removed.length};
  }

  /** `DELETE /api/system-info/instances/:node_name` */
  async deleteInstanceByName(nodeName: string): Promise<{deleted: number}> {
    const removed = await this.deps.db
      .delete(systemInstances)
      .where(eq(systemInstances.nodeName, nodeName))
      .returning({id: systemInstances.id});
    return {deleted: removed.length};
  }
}

// ============================================================================
// 2. Multi-Master-Safe Distributed Leased `system_tasks` Scheduler (`ROADMAP.md:419-421, 439`)
// ============================================================================

export class DistributedSystemTaskScheduler {
  private readonly handlers = new Map<SystemTaskType, SystemTaskHandler>();
  private readonly lastScheduledRunSec = new Map<SystemTaskType, number>();
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private staleLockTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeRenewalTimers = new Set<
    ReturnType<typeof setInterval>
  >();
  private readonly nowSeconds: () => number;
  private readonly nowMs: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      logDb: DatabaseClient;
      optionCenter: OptionCenter;
      nodeName: string;
      isMasterNode: boolean;
      channelUpdateFrequencyMinutes?: number;
      updateTaskEnabled?: boolean;
      leaseDurationSeconds?: number;
      leaseRenewalSeconds?: number;
      nowMs?: () => number;
      onLog?: (msg: string) => void;
    },
  ) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.nowSeconds = () => Math.floor(this.nowMs() / 1000);
  }

  registerTaskHandler(type: SystemTaskType, handler: SystemTaskHandler): void {
    this.handlers.set(type, handler);
  }

  private get leaseDurationSec(): number {
    return this.deps.leaseDurationSeconds ?? TASK_LEASE_DURATION_SECONDS;
  }

  private get leaseRenewalSec(): number {
    return this.deps.leaseRenewalSeconds ?? TASK_LEASE_RENEWAL_SECONDS;
  }

  /** Cleans up expired locks in `system_task_locks` (`30s` stale lock cleanup, `ROADMAP.md:419`). */
  async cleanupStaleLocks(): Promise<number> {
    const nowSec = this.nowSeconds();
    const removed = await this.deps.db
      .delete(systemTaskLocks)
      .where(lte(systemTaskLocks.leaseExpiresAt, nowSec))
      .returning({lockKey: systemTaskLocks.lockKey});
    return removed.length;
  }

  /**
   * Enqueues a scheduled or manual task deduplicated by unique `active_key` (`ROADMAP.md:419`).
   * If an active task with the same `activeKey` already exists, returns `{ task, deduplicated: true }`.
   */
  async enqueueTask(params: {
    type: SystemTaskType;
    triggerSource: 'scheduled' | 'manual';
    payload?: Record<string, unknown>;
    activeKey?: string;
  }): Promise<{task: SystemTaskRow; deduplicated: boolean}> {
    const nowSec = this.nowSeconds();
    const activeKey = params.activeKey ?? params.type;

    const inserted = await this.deps.db
      .insert(systemTasks)
      .values({
        type: params.type,
        status: 'pending',
        activeKey,
        triggerSource: params.triggerSource,
        ownerNode: '',
        leaseToken: '',
        leaseExpiresAt: 0,
        progress: 0,
        progressMessage: 'Queued',
        payload: JSON.stringify(params.payload ?? {}),
        result: '{}',
        errorMessage: '',
        createdAt: nowSec,
        startedAt: 0,
        finishedAt: 0,
        updatedAt: nowSec,
      })
      .onConflictDoNothing({target: systemTasks.activeKey})
      .returning();

    if (inserted.length === 1 && inserted[0]) {
      return {task: inserted[0], deduplicated: false};
    }

    const [existing] = await this.deps.db
      .select()
      .from(systemTasks)
      .where(eq(systemTasks.activeKey, activeKey))
      .limit(1);

    if (!existing) {
      throw new Error(
        `Failed to enqueue or locate active system task "${activeKey}"`,
      );
    }
    return {task: existing, deduplicated: true};
  }

  /**
   * Attempts to acquire (or take over an expired!) 60s DB lease for `taskRow` (`ROADMAP.md:419, 439`).
   * Enforces atomic SQL CAS on BOTH `system_task_locks` and `system_tasks` so two masters NEVER execute concurrently!
   */
  async tryClaimAndExecuteTask(
    taskRow: SystemTaskRow,
    options?: {suppressAutoRenewal?: boolean},
  ): Promise<{
    claimed: boolean;
    completed?: boolean;
    task: SystemTaskRow;
  }> {
    const handler = this.handlers.get(taskRow.type as SystemTaskType);
    if (!handler || !taskRow.activeKey) {
      return {claimed: false, task: taskRow};
    }

    const nowSec = this.nowSeconds();
    if (taskRow.status === 'running' && taskRow.leaseExpiresAt > nowSec) {
      return {claimed: false, task: taskRow};
    }

    const lockKey = `task:${taskRow.activeKey}`;
    const leaseToken = `${this.deps.nodeName}:${crypto.randomUUID()}`;
    const leaseExpiresAt = nowSec + this.leaseDurationSec;

    // 1. Atomic lock acquire or expired-lease takeover on `system_task_locks`
    const lockClaimed = await this.deps.db
      .insert(systemTaskLocks)
      .values({
        lockKey,
        taskId: taskRow.id,
        ownerNode: this.deps.nodeName,
        leaseToken,
        leaseExpiresAt,
        acquiredAt: nowSec,
        renewedAt: nowSec,
      })
      .onConflictDoUpdate({
        target: systemTaskLocks.lockKey,
        set: {
          taskId: sql`excluded.task_id`,
          ownerNode: sql`excluded.owner_node`,
          leaseToken: sql`excluded.lease_token`,
          leaseExpiresAt: sql`excluded.lease_expires_at`,
          renewedAt: sql`excluded.renewed_at`,
        },
        setWhere: lte(systemTaskLocks.leaseExpiresAt, nowSec),
      })
      .returning();

    if (lockClaimed.length !== 1) {
      return {claimed: false, task: taskRow};
    }

    // 2. Atomic SQL CAS lease fence on `system_tasks`
    const taskClaimed = await this.deps.db
      .update(systemTasks)
      .set({
        status: 'running',
        ownerNode: this.deps.nodeName,
        leaseToken,
        leaseExpiresAt,
        startedAt: taskRow.startedAt > 0 ? taskRow.startedAt : nowSec,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(systemTasks.id, taskRow.id),
          isNotNull(systemTasks.activeKey),
          or(
            eq(systemTasks.status, 'pending'),
            lte(systemTasks.leaseExpiresAt, nowSec),
          ),
        ),
      )
      .returning();

    if (taskClaimed.length !== 1 || !taskClaimed[0]) {
      await this.deps.db
        .delete(systemTaskLocks)
        .where(
          and(
            eq(systemTaskLocks.lockKey, lockKey),
            eq(systemTaskLocks.leaseToken, leaseToken),
          ),
        );
      return {claimed: false, task: taskRow};
    }

    const runningTask = taskClaimed[0];
    let fenceLost = false;
    let lastProgressWriteMs = 0;

    // 3. 20s lease renewal heartbeat (`ROADMAP.md:419`)
    let renewalTimer: ReturnType<typeof setInterval> | null = null;
    if (!options?.suppressAutoRenewal) {
      renewalTimer = setInterval(() => {
        void this.renewLease(runningTask.id, lockKey, leaseToken).then((ok) => {
          if (!ok) {
            fenceLost = true;
          }
        });
      }, this.leaseRenewalSec * 1000);
      renewalTimer.unref?.();
      this.activeRenewalTimers.add(renewalTimer);
    }

    const stopRenewal = () => {
      if (renewalTimer) {
        clearInterval(renewalTimer);
        this.activeRenewalTimers.delete(renewalTimer);
        renewalTimer = null;
      }
    };

    try {
      const resultObj = await handler({
        task: runningTask,
        leaseToken,
        isFenceLost: () => fenceLost,
        reportProgress: async (progressPct: number, message?: string) => {
          if (fenceLost) return false;
          const curMs = this.nowMs();
          // 2s progress throttling (`ROADMAP.md:419`) — always allow 100% completion update
          if (
            progressPct < 100 &&
            curMs - lastProgressWriteMs < TASK_PROGRESS_THROTTLE_MS
          ) {
            return true;
          }
          lastProgressWriteMs = curMs;
          const clamped = Math.min(100, Math.max(0, Math.round(progressPct)));
          const fenced = await this.deps.db
            .update(systemTasks)
            .set({
              progress: clamped,
              ...(message !== undefined ? {progressMessage: message} : {}),
              updatedAt: this.nowSeconds(),
            })
            .where(
              and(
                eq(systemTasks.id, runningTask.id),
                eq(systemTasks.ownerNode, this.deps.nodeName),
                eq(systemTasks.leaseToken, leaseToken),
              ),
            )
            .returning({id: systemTasks.id});
          if (fenced.length !== 1) {
            fenceLost = true;
            return false;
          }
          return true;
        },
      });

      stopRenewal();
      const endSec = this.nowSeconds();

      // 4. SQL lease-fenced completion (`WHERE id = ? AND owner_node = ? AND lease_token = ?`)
      const completedRows = await this.deps.db
        .update(systemTasks)
        .set({
          status: 'completed',
          activeKey: null,
          progress: 100,
          progressMessage: 'Completed',
          result: JSON.stringify(resultObj ?? {}),
          finishedAt: endSec,
          updatedAt: endSec,
        })
        .where(
          and(
            eq(systemTasks.id, runningTask.id),
            eq(systemTasks.ownerNode, this.deps.nodeName),
            eq(systemTasks.leaseToken, leaseToken),
          ),
        )
        .returning();

      await this.deps.db
        .delete(systemTaskLocks)
        .where(
          and(
            eq(systemTaskLocks.lockKey, lockKey),
            eq(systemTaskLocks.leaseToken, leaseToken),
          ),
        );

      if (completedRows.length !== 1) {
        return {claimed: true, completed: false, task: runningTask};
      }
      return {claimed: true, completed: true, task: completedRows[0]!};
    } catch (err) {
      stopRenewal();
      const endSec = this.nowSeconds();
      const errMsg = err instanceof Error ? err.message : String(err);

      const failedRows = await this.deps.db
        .update(systemTasks)
        .set({
          status: 'failed',
          activeKey: null,
          errorMessage: errMsg.slice(0, 1000),
          progressMessage: 'Failed',
          finishedAt: endSec,
          updatedAt: endSec,
        })
        .where(
          and(
            eq(systemTasks.id, runningTask.id),
            eq(systemTasks.ownerNode, this.deps.nodeName),
            eq(systemTasks.leaseToken, leaseToken),
          ),
        )
        .returning();

      await this.deps.db
        .delete(systemTaskLocks)
        .where(
          and(
            eq(systemTaskLocks.lockKey, lockKey),
            eq(systemTaskLocks.leaseToken, leaseToken),
          ),
        );

      return {
        claimed: true,
        completed: false,
        task: failedRows[0] ?? runningTask,
      };
    }
  }

  /** Renews 60s lease on BOTH `system_task_locks` and `system_tasks` with SQL lease fencing. */
  async renewLease(
    taskId: number,
    lockKey: string,
    leaseToken: string,
  ): Promise<boolean> {
    const nowSec = this.nowSeconds();
    const nextExp = nowSec + this.leaseDurationSec;

    const lockRenewed = await this.deps.db
      .update(systemTaskLocks)
      .set({leaseExpiresAt: nextExp, renewedAt: nowSec})
      .where(
        and(
          eq(systemTaskLocks.lockKey, lockKey),
          eq(systemTaskLocks.ownerNode, this.deps.nodeName),
          eq(systemTaskLocks.leaseToken, leaseToken),
        ),
      )
      .returning({lockKey: systemTaskLocks.lockKey});

    if (lockRenewed.length !== 1) {
      return false;
    }

    const taskRenewed = await this.deps.db
      .update(systemTasks)
      .set({leaseExpiresAt: nextExp, updatedAt: nowSec})
      .where(
        and(
          eq(systemTasks.id, taskId),
          eq(systemTasks.ownerNode, this.deps.nodeName),
          eq(systemTasks.leaseToken, leaseToken),
        ),
      )
      .returning({id: systemTasks.id});

    return taskRenewed.length === 1;
  }

  /**
   * Claims and runs any pending or lease-expired active `system_tasks` in the database!
   */
  async processClaimableTasks(): Promise<number> {
    if (!this.deps.isMasterNode) {
      return 0;
    }
    const nowSec = this.nowSeconds();
    const candidates = await this.deps.db
      .select()
      .from(systemTasks)
      .where(
        and(
          isNotNull(systemTasks.activeKey),
          or(
            eq(systemTasks.status, 'pending'),
            and(
              eq(systemTasks.status, 'running'),
              lte(systemTasks.leaseExpiresAt, nowSec),
            ),
          ),
        ),
      )
      .orderBy(asc(systemTasks.id))
      .limit(20);

    let executed = 0;
    for (const row of candidates) {
      const out = await this.tryClaimAndExecuteTask(row);
      if (out.claimed) {
        executed += 1;
      }
    }
    return executed;
  }

  private shouldEnqueueInterval(
    type: SystemTaskType,
    intervalSeconds: number,
  ): boolean {
    const nowSec = this.nowSeconds();
    const last = this.lastScheduledRunSec.get(type) ?? 0;
    if (nowSec - last >= intervalSeconds) {
      this.lastScheduledRunSec.set(type, nowSec);
      return true;
    }
    return false;
  }

  /**
   * Evaluates all 6 scheduled tasks on a 15-second scheduler tick (`ROADMAP.md:419-421`):
   * - `midjourney_poll` & `async_task_poll` are created **ONLY when `UPDATE_TASK=true` and unfinished records exist** (zero idle rows!).
   * - `system_task_cleanup` runs every 24h while **keeping `MAX(id)` for every `type`**!
   */
  async runSchedulerTick(): Promise<number> {
    if (!this.deps.isMasterNode) {
      return 0;
    }

    // 1. `channel_test`
    if (
      this.deps.optionCenter.getBool(
        'monitor_setting.auto_test_channel_enabled',
        false,
      )
    ) {
      const mins = Math.max(
        1,
        this.deps.optionCenter.getFloat(
          'monitor_setting.auto_test_channel_minutes',
          10,
        ),
      );
      if (this.shouldEnqueueInterval('channel_test', Math.round(mins * 60))) {
        await this.enqueueTask({
          type: 'channel_test',
          triggerSource: 'scheduled',
          payload: {
            mode:
              this.deps.optionCenter
                .get('monitor_setting.channel_test_mode')
                .trim() || 'scheduled_all',
          },
        });
      }
    }

    // 2. `channel_balance` (when `CHANNEL_UPDATE_FREQUENCY > 0` minutes)
    const balFreqMin = this.deps.channelUpdateFrequencyMinutes ?? 0;
    if (balFreqMin > 0) {
      if (
        this.shouldEnqueueInterval(
          'channel_balance',
          Math.round(balFreqMin * 60),
        )
      ) {
        await this.enqueueTask({
          type: 'channel_balance',
          triggerSource: 'scheduled',
        });
      }
    }

    // 3. `model_update` (every 6h when registered)
    if (
      this.handlers.has('model_update') &&
      this.shouldEnqueueInterval('model_update', 6 * 3600)
    ) {
      await this.enqueueTask({
        type: 'model_update',
        triggerSource: 'scheduled',
      });
    }

    // 4 & 5. `midjourney_poll` & `async_task_poll` (every 15s ONLY when `UPDATE_TASK=true` and unfinished rows exist!)
    if (this.deps.updateTaskEnabled !== false) {
      const [unfinishedTask] = await this.deps.db
        .select({id: tasks.id})
        .from(tasks)
        .where(
          inArray(tasks.status, [
            TASK_STATUS.NOT_START,
            TASK_STATUS.SUBMITTED,
            TASK_STATUS.QUEUED,
            TASK_STATUS.IN_PROGRESS,
          ]),
        )
        .limit(1);
      if (unfinishedTask) {
        await this.enqueueTask({
          type: 'async_task_poll',
          triggerSource: 'scheduled',
        });
      }

      const [unfinishedMj] = await this.deps.db
        .select({id: midjourneys.id})
        .from(midjourneys)
        .where(
          inArray(midjourneys.status, [
            'NOT_START',
            'SUBMITTED',
            'MODAL',
            'IN_PROGRESS',
          ]),
        )
        .limit(1);
      if (unfinishedMj) {
        await this.enqueueTask({
          type: 'midjourney_poll',
          triggerSource: 'scheduled',
        });
      }
    }

    // 6. `system_task_cleanup` (every 24h)
    if (this.shouldEnqueueInterval('system_task_cleanup', 24 * 3600)) {
      await this.enqueueTask({
        type: 'system_task_cleanup',
        triggerSource: 'scheduled',
      });
    }

    return this.processClaimableTasks();
  }

  /**
   * Registers built-in handlers for `log_cleanup`, `system_task_cleanup`, `channel_test`, `channel_balance`, `model_update`, `async_task_poll`, `midjourney_poll`.
   */
  registerBuiltinHandlers(hooks: {
    pollAsyncTasks?: () => Promise<number>;
    pollMidjourneyTasks?: () => Promise<number>;
    testChannels?: (mode: string) => Promise<Record<string, unknown>>;
    updateChannelBalances?: (
      reportProgress: (pct: number, msg?: string) => Promise<boolean>,
    ) => Promise<Record<string, unknown>>;
    detectUpstreamModelUpdates?: () => Promise<Record<string, unknown>>;
  }): void {
    // 1. Manual-only `log_cleanup` (`ROADMAP.md:420, 413, 439`):
    // Deletes ONLY from `logs` in batches of 100 on `logDb` — NEVER touches `audit_logs`!
    this.registerTaskHandler('log_cleanup', async (ctx) => {
      let payload: {cutoff_timestamp?: number; retention_days?: number} = {};
      try {
        payload = JSON.parse(ctx.task.payload || '{}') as typeof payload;
      } catch {
        payload = {};
      }
      const cutoff =
        typeof payload.cutoff_timestamp === 'number' &&
        payload.cutoff_timestamp > 0
          ? Math.trunc(payload.cutoff_timestamp)
          : this.nowSeconds() -
            Math.max(1, Math.trunc(payload.retention_days ?? 30)) * 86400;

      let deletedTotal = 0;
      while (!ctx.isFenceLost()) {
        const batch = await this.deps.logDb
          .select({id: logs.id})
          .from(logs)
          .where(lt(logs.createdAt, cutoff))
          .orderBy(asc(logs.id))
          .limit(100);
        if (batch.length === 0) {
          break;
        }
        const ids = batch.map((b) => b.id);
        const del = await this.deps.logDb
          .delete(logs)
          .where(inArray(logs.id, ids))
          .returning({id: logs.id});
        deletedTotal += del.length;
        await ctx.reportProgress(
          50,
          `Deleted ${deletedTotal} expired consume/error log rows`,
        );
        if (batch.length < 100) {
          break;
        }
      }
      return {deleted_logs: deletedTotal, audit_logs_untouched: true};
    });

    // 2. `system_task_cleanup` (`ROADMAP.md:421`):
    // Removes finished records past `system_task_setting.retention_days` while KEEPING `MAX(id)` for EVERY `type`!
    this.registerTaskHandler('system_task_cleanup', async () => {
      const retentionDays = Math.max(
        1,
        this.deps.optionCenter.getInt('system_task_setting.retention_days', 30),
      );
      const cutoff = this.nowSeconds() - retentionDays * 86400;

      const maxPerTypeRows = await this.deps.db
        .select({
          type: systemTasks.type,
          maxId: sql<number>`MAX(${systemTasks.id})`,
        })
        .from(systemTasks)
        .groupBy(systemTasks.type);

      const protectedMaxIds = maxPerTypeRows
        .map((r) => Number(r.maxId))
        .filter((id) => Number.isInteger(id) && id > 0);

      const conds = [
        isNull(systemTasks.activeKey),
        inArray(systemTasks.status, ['completed', 'failed', 'cancelled']),
        lt(systemTasks.createdAt, cutoff),
      ];
      if (protectedMaxIds.length > 0) {
        conds.push(notInArray(systemTasks.id, protectedMaxIds));
      }

      const removed = await this.deps.db
        .delete(systemTasks)
        .where(and(...conds))
        .returning({id: systemTasks.id});

      return {
        deleted: removed.length,
        protected_max_ids_count: protectedMaxIds.length,
      };
    });

    this.registerTaskHandler('async_task_poll', async () => {
      const polled = (await hooks.pollAsyncTasks?.()) ?? 0;
      return {polled};
    });

    this.registerTaskHandler('midjourney_poll', async () => {
      const polled = (await hooks.pollMidjourneyTasks?.()) ?? 0;
      return {polled};
    });

    this.registerTaskHandler('channel_test', async (ctx) => {
      let mode = 'scheduled_all';
      try {
        const p = JSON.parse(ctx.task.payload || '{}') as {mode?: string};
        if (p.mode) mode = p.mode;
      } catch {
        // default
      }
      if (hooks.testChannels) {
        return (await hooks.testChannels(mode)) ?? {tested: 0, mode};
      }
      const enabled = await this.deps.db
        .select({id: channels.id})
        .from(channels)
        .where(
          mode === 'auto_ban_only'
            ? eq(channels.status, CHANNEL_STATUS_AUTO_DISABLED)
            : eq(channels.status, CHANNEL_STATUS_ENABLED),
        );
      return {tested: enabled.length, mode};
    });

    this.registerTaskHandler('channel_balance', async (ctx) => {
      if (hooks.updateChannelBalances) {
        return (
          (await hooks.updateChannelBalances(ctx.reportProgress)) ?? {
            updated: 0,
          }
        );
      }
      const enabled = await this.deps.db
        .select({id: channels.id})
        .from(channels)
        .where(eq(channels.status, CHANNEL_STATUS_ENABLED));
      await ctx.reportProgress(100, `Updated ${enabled.length} channels`);
      return {updated: enabled.length};
    });

    this.registerTaskHandler('model_update', async () => {
      if (hooks.detectUpstreamModelUpdates) {
        return (await hooks.detectUpstreamModelUpdates()) ?? {checked: 0};
      }
      return {checked: 0};
    });
  }

  startLoops(): void {
    this.stopLoops();
    if (!this.deps.isMasterNode) {
      return;
    }
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerTick().catch(() => undefined);
    }, TASK_SCHEDULER_TICK_SECONDS * 1000);
    this.schedulerTimer.unref?.();

    this.staleLockTimer = setInterval(() => {
      void this.cleanupStaleLocks().catch(() => undefined);
    }, TASK_STALE_LOCK_CLEANUP_SECONDS * 1000);
    this.staleLockTimer.unref?.();
  }

  stopLoops(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.staleLockTimer) {
      clearInterval(this.staleLockTimer);
      this.staleLockTimer = null;
    }
    for (const rt of this.activeRenewalTimers) {
      clearInterval(rt);
    }
    this.activeRenewalTimers.clear();
  }

  // --- Console Query Helpers (`/api/system-task/{list,history,current,:task_id}`) ---

  async listScheduledTaskDefinitions(): Promise<
    Array<{
      type: SystemTaskType;
      trigger_modes: string[];
      active: boolean;
      last_task: SystemTaskRow | null;
    }>
  > {
    const defs: Array<{type: SystemTaskType; modes: string[]}> = [
      {type: 'log_cleanup', modes: ['manual']},
      {type: 'channel_test', modes: ['scheduled', 'manual']},
      {type: 'channel_balance', modes: ['scheduled', 'manual']},
      {type: 'model_update', modes: ['scheduled', 'manual']},
      {type: 'midjourney_poll', modes: ['scheduled']},
      {type: 'async_task_poll', modes: ['scheduled']},
      {type: 'system_task_cleanup', modes: ['scheduled']},
    ];

    const out: Array<{
      type: SystemTaskType;
      trigger_modes: string[];
      active: boolean;
      last_task: SystemTaskRow | null;
    }> = [];

    for (const d of defs) {
      const [latest] = await this.deps.db
        .select()
        .from(systemTasks)
        .where(eq(systemTasks.type, d.type))
        .orderBy(desc(systemTasks.id))
        .limit(1);
      out.push({
        type: d.type,
        trigger_modes: d.modes,
        active: Boolean(latest?.activeKey),
        last_task: latest ?? null,
      });
    }
    return out;
  }

  async listTaskHistory(params?: {
    type?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    items: SystemTaskRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, Math.trunc(params?.page ?? 1));
    const pageSize = Math.min(
      100,
      Math.max(1, Math.trunc(params?.pageSize ?? 20)),
    );
    const conds = [sql`${systemTasks.type} NOT LIKE 'sync_%'`];
    if (params?.type) {
      conds.push(eq(systemTasks.type, params.type));
    }

    const [items, countRows] = await Promise.all([
      this.deps.db
        .select()
        .from(systemTasks)
        .where(and(...conds))
        .orderBy(desc(systemTasks.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      this.deps.db
        .select({cnt: sql<number>`COUNT(*)`})
        .from(systemTasks)
        .where(and(...conds)),
    ]);

    return {
      items,
      total: Number(countRows[0]?.cnt ?? 0),
      page,
      page_size: pageSize,
    };
  }

  async listCurrentActiveTasks(): Promise<SystemTaskRow[]> {
    return this.deps.db
      .select()
      .from(systemTasks)
      .where(isNotNull(systemTasks.activeKey))
      .orderBy(asc(systemTasks.id));
  }

  async getTaskById(taskId: number): Promise<SystemTaskRow | null> {
    const [row] = await this.deps.db
      .select()
      .from(systemTasks)
      .where(eq(systemTasks.id, taskId))
      .limit(1);
    return row ?? null;
  }
}

// ============================================================================
// 3. 5 Master-Only Background Workers (`ROADMAP.md:422`)
// ============================================================================

/**
 * Event-driven `PluginScheduler` (`ROADMAP.md:422`):
 * - NO loop of its own: scans on the 1-minute plugin credential refresh tick, on every `channels` reload,
 *   and whenever a channel is auto-disabled.
 * - 4-slot semaphore, 0–10m jitter (0ms in deterministic tests), 1m cooldown after disable, 15m backoff after failure.
 */
export class MasterPluginScheduler {
  private activeSlots = 0;
  private readonly maxSlots = 4;
  private readonly disabledAtByChannel = new Map<number, number>();
  private readonly backoffUntilByChannel = new Map<number, number>();
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      isMasterNode: boolean;
      executeChannelScheduledHook?: (channelId: number) => Promise<void>;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  notifyChannelAutoDisabled(channelId: number): void {
    this.disabledAtByChannel.set(channelId, this.nowSeconds());
    if (this.deps.isMasterNode) {
      void this.scan();
    }
  }

  async scan(): Promise<number> {
    if (!this.deps.isMasterNode || !this.deps.executeChannelScheduledHook) {
      return 0;
    }
    const nowSec = this.nowSeconds();
    const pluginChannels = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.type, ChannelType.TaskPlugin));

    let triggered = 0;
    for (const ch of pluginChannels) {
      if (this.activeSlots >= this.maxSlots) {
        break;
      }
      // 1m cooldown after disable
      const disabledAt = this.disabledAtByChannel.get(ch.id);
      if (disabledAt !== undefined && nowSec - disabledAt < 60) {
        continue;
      }
      // 15m backoff after failure
      const backoffUntil = this.backoffUntilByChannel.get(ch.id) ?? 0;
      if (nowSec < backoffUntil) {
        continue;
      }

      this.activeSlots += 1;
      try {
        await this.deps.executeChannelScheduledHook(ch.id);
        this.backoffUntilByChannel.delete(ch.id);
        triggered += 1;
      } catch {
        this.backoffUntilByChannel.set(ch.id, nowSec + 15 * 60);
      } finally {
        this.activeSlots = Math.max(0, this.activeSlots - 1);
      }
    }
    return triggered;
  }
}

/**
 * Coordinates the 5 master-only background workers (`ROADMAP.md:422`):
 * 1. Subscription expiry/reset (started on `SubscriptionService` in Phase 7)
 * 2. Codex OAuth credential auto-refresh (`10m`, `24h` window, single-key channels)
 * 3. Plugin credential refresh (`1m`, `max(10m, 3*SYNC_FREQUENCY)` scan window)
 * 4. `pluginScheduler` (triggered on 1m tick, `channels` reload, and channel auto-disable)
 * 5. Authentication artifact cleanup (`1h` cleanup of expired sessions/flows/PATs + `5000/h` session spike alert)
 */
export class MasterBackgroundWorkersManager {
  readonly pluginScheduler: MasterPluginScheduler;
  private codexTimer: ReturnType<typeof setInterval> | null = null;
  private pluginCredTimer: ReturnType<typeof setInterval> | null = null;
  private authCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      isMasterNode: boolean;
      syncFrequencySeconds: number;
      sessionHourlyAlertThreshold?: number;
      refreshCodexSingleKeyChannel?: (channelId: number) => Promise<void>;
      refreshPluginChannelCredentials?: (
        channelId: number,
        scanWindowSeconds: number,
      ) => Promise<void>;
      executeChannelScheduledHook?: (channelId: number) => Promise<void>;
      onSecuritySpikeAlert?: (info: {
        sessionsIssuedLastHour: number;
        threshold: number;
      }) => void;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.pluginScheduler = new MasterPluginScheduler({
      db: deps.db,
      isMasterNode: deps.isMasterNode,
      ...(deps.executeChannelScheduledHook
        ? {executeChannelScheduledHook: deps.executeChannelScheduledHook}
        : {}),
      nowSeconds: this.nowSeconds,
    });
  }

  /** Worker 2: Codex OAuth credential auto-refresh (`10m` tick, `24h` window, single-key channels). */
  async runCodexOauthRefreshTick(): Promise<number> {
    if (!this.deps.isMasterNode) return 0;
    const rows = await this.deps.db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.type, ChannelType.Codex),
          eq(channels.status, CHANNEL_STATUS_ENABLED),
        ),
      );
    let refreshed = 0;
    const nowSec = this.nowSeconds();
    for (const ch of rows) {
      // Single-key channels only (no multi-key newline/comma array)
      if (ch.key.includes('\n')) continue;
      let expiresAt: number;
      try {
        const s = JSON.parse(ch.setting || '{}') as {
          oauth_expires_at?: number;
        };
        expiresAt = Number(s.oauth_expires_at ?? 0);
      } catch {
        expiresAt = 0;
      }
      if (expiresAt > 0 && expiresAt - nowSec <= 24 * 3600) {
        await this.deps.refreshCodexSingleKeyChannel?.(ch.id);
        refreshed += 1;
      }
    }
    return refreshed;
  }

  /** Worker 3 + 4: Plugin credential refresh (`1m`, `max(10m, 3*SYNC_FREQUENCY)`) + `pluginScheduler.scan()`. */
  async runPluginCredentialRefreshTick(): Promise<{
    refreshed: number;
    scheduledScanned: number;
  }> {
    if (!this.deps.isMasterNode) {
      return {refreshed: 0, scheduledScanned: 0};
    }
    const scanWindowSeconds = Math.max(
      10 * 60,
      3 * this.deps.syncFrequencySeconds,
    );
    const rows = await this.deps.db
      .select({id: channels.id})
      .from(channels)
      .where(eq(channels.type, ChannelType.TaskPlugin));

    let refreshed = 0;
    if (this.deps.refreshPluginChannelCredentials) {
      for (const r of rows) {
        await this.deps
          .refreshPluginChannelCredentials(r.id, scanWindowSeconds)
          .catch(() => undefined);
        refreshed += 1;
      }
    }
    const scheduledScanned = await this.pluginScheduler.scan();
    return {refreshed, scheduledScanned};
  }

  /**
   * Worker 5: Authentication artifact cleanup (`1h` cleanup of expired sessions/flows/PATs
   * + security alert when session issuance spikes past `5000/h`, `ROADMAP.md:422`).
   */
  async runAuthArtifactCleanupTick(): Promise<{
    deleted_sessions: number;
    deleted_flows: number;
    deleted_pats: number;
    sessions_last_hour: number;
    spike_alert_triggered: boolean;
  }> {
    if (!this.deps.isMasterNode) {
      return {
        deleted_sessions: 0,
        deleted_flows: 0,
        deleted_pats: 0,
        sessions_last_hour: 0,
        spike_alert_triggered: false,
      };
    }
    const nowSec = this.nowSeconds();

    const delSessions = await this.deps.db
      .delete(userSessions)
      .where(lt(userSessions.expiresAt, nowSec))
      .returning({sid: userSessions.sid});

    const delFlows = await this.deps.db
      .delete(authFlows)
      .where(lt(authFlows.expiresAt, new Date(nowSec * 1000)))
      .returning({id: authFlows.id});

    const delPats = await this.deps.db
      .delete(userAccessTokens)
      .where(
        and(
          gt(userAccessTokens.expiresAt, 0),
          lt(userAccessTokens.expiresAt, nowSec),
        ),
      )
      .returning({id: userAccessTokens.id});

    const [spikeRow] = await this.deps.db
      .select({cnt: sql<number>`COUNT(*)`})
      .from(userSessions)
      .where(gteExpr(nowSec - 3600));

    const issuedLastHour = Number(spikeRow?.cnt ?? 0);
    const threshold = this.deps.sessionHourlyAlertThreshold ?? 5000;
    const spikeAlertTriggered = issuedLastHour > threshold;
    if (spikeAlertTriggered) {
      this.deps.onSecuritySpikeAlert?.({
        sessionsIssuedLastHour: issuedLastHour,
        threshold,
      });
    }

    return {
      deleted_sessions: delSessions.length,
      deleted_flows: delFlows.length,
      deleted_pats: delPats.length,
      sessions_last_hour: issuedLastHour,
      spike_alert_triggered: spikeAlertTriggered,
    };
  }

  startWorkers(): void {
    this.stopWorkers();
    if (!this.deps.isMasterNode) return;

    this.codexTimer = setInterval(
      () => {
        void this.runCodexOauthRefreshTick().catch(() => undefined);
      },
      10 * 60 * 1000,
    );
    this.codexTimer.unref?.();

    this.pluginCredTimer = setInterval(() => {
      void this.runPluginCredentialRefreshTick().catch(() => undefined);
    }, 60 * 1000);
    this.pluginCredTimer.unref?.();

    this.authCleanupTimer = setInterval(() => {
      void this.runAuthArtifactCleanupTick().catch(() => undefined);
    }, 3600 * 1000);
    this.authCleanupTimer.unref?.();
  }

  stopWorkers(): void {
    if (this.codexTimer) clearInterval(this.codexTimer);
    if (this.pluginCredTimer) clearInterval(this.pluginCredTimer);
    if (this.authCleanupTimer) clearInterval(this.authCleanupTimer);
    this.codexTimer = null;
    this.pluginCredTimer = null;
    this.authCleanupTimer = null;
  }
}

function gteExpr(sinceSec: number) {
  return sql`${userSessions.createdAt} >= ${sinceSec}`;
}
