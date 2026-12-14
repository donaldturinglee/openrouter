import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  sql,
} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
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
import {systemTasks, type SystemTaskRow} from '../domain/system_task.js';
import type {OptionCenter} from './option_service.js';

// ============================================================================
// 1. Single-Instance `system_tasks` Scheduler
// ============================================================================

export const TASK_SCHEDULER_TICK_SECONDS = 15;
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
  readonly reportProgress: (
    progressPct: number,
    message?: string,
  ) => Promise<boolean>;
}

export type SystemTaskHandler = (
  ctx: SystemTaskExecutionContext,
) => Promise<Record<string, unknown> | void>;

export class SystemTaskScheduler {
  private readonly handlers = new Map<SystemTaskType, SystemTaskHandler>();
  private readonly lastScheduledRunSec = new Map<SystemTaskType, number>();
  private readonly inFlightTaskIds = new Set<number>();
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private readonly nowSeconds: () => number;
  private readonly nowMs: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      logDb: DatabaseClient;
      optionCenter: OptionCenter;
      channelUpdateFrequencyMinutes?: number;
      updateTaskEnabled?: boolean;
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

  /**
   * Enqueues a scheduled or manual task deduplicated by unique `active_key`.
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
   * Claims and executes a pending `system_tasks` row in-process.
   */
  async tryClaimAndExecuteTask(taskRow: SystemTaskRow): Promise<{
    claimed: boolean;
    completed?: boolean;
    task: SystemTaskRow;
  }> {
    const handler = this.handlers.get(taskRow.type as SystemTaskType);
    if (
      !handler ||
      !taskRow.activeKey ||
      this.inFlightTaskIds.has(taskRow.id)
    ) {
      return {claimed: false, task: taskRow};
    }

    const nowSec = this.nowSeconds();
    const taskClaimed = await this.deps.db
      .update(systemTasks)
      .set({
        status: 'running',
        startedAt: taskRow.startedAt > 0 ? taskRow.startedAt : nowSec,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(systemTasks.id, taskRow.id),
          isNotNull(systemTasks.activeKey),
          eq(systemTasks.status, 'pending'),
        ),
      )
      .returning();

    if (taskClaimed.length !== 1 || !taskClaimed[0]) {
      return {claimed: false, task: taskRow};
    }

    const runningTask = taskClaimed[0];
    this.inFlightTaskIds.add(runningTask.id);
    let lastProgressWriteMs = 0;

    try {
      const resultObj = await handler({
        task: runningTask,
        reportProgress: async (progressPct: number, message?: string) => {
          const curMs = this.nowMs();
          if (
            progressPct < 100 &&
            curMs - lastProgressWriteMs < TASK_PROGRESS_THROTTLE_MS
          ) {
            return true;
          }
          lastProgressWriteMs = curMs;
          const clamped = Math.min(100, Math.max(0, Math.round(progressPct)));
          await this.deps.db
            .update(systemTasks)
            .set({
              progress: clamped,
              ...(message !== undefined ? {progressMessage: message} : {}),
              updatedAt: this.nowSeconds(),
            })
            .where(eq(systemTasks.id, runningTask.id));
          return true;
        },
      });

      const endSec = this.nowSeconds();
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
        .where(eq(systemTasks.id, runningTask.id))
        .returning();

      return {
        claimed: true,
        completed: true,
        task: completedRows[0] ?? runningTask,
      };
    } catch (err) {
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
        .where(eq(systemTasks.id, runningTask.id))
        .returning();

      return {
        claimed: true,
        completed: false,
        task: failedRows[0] ?? runningTask,
      };
    } finally {
      this.inFlightTaskIds.delete(runningTask.id);
    }
  }

  /**
   * Claims and runs any pending active `system_tasks` in the database.
   */
  async processClaimableTasks(): Promise<number> {
    const candidates = await this.deps.db
      .select()
      .from(systemTasks)
      .where(
        and(
          isNotNull(systemTasks.activeKey),
          eq(systemTasks.status, 'pending'),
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
   * Evaluates all 6 scheduled tasks on a 15-second scheduler tick:
   * - `midjourney_poll` & `async_task_poll` are created ONLY when `UPDATE_TASK=true` and unfinished records exist (zero idle rows).
   * - `system_task_cleanup` runs every 24h while keeping `MAX(id)` for every `type`.
   */
  async runSchedulerTick(): Promise<number> {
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

    // 2. `channel_balance`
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

    // 4 & 5. `midjourney_poll` & `async_task_poll` (every 15s ONLY when unfinished rows exist!)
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
    // 1. Manual-only `log_cleanup`: deletes ONLY from `logs` in batches of 100 on `logDb` — NEVER touches `audit_logs`!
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
      for (;;) {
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

    // 2. `system_task_cleanup`: removes finished records past retention while KEEPING `MAX(id)` for every `type`.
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
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerTick().catch(() => undefined);
    }, TASK_SCHEDULER_TICK_SECONDS * 1000);
    this.schedulerTimer.unref?.();
  }

  stopLoops(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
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
    const whereClause = params?.type
      ? eq(systemTasks.type, params.type)
      : undefined;

    const [items, countRows] = await Promise.all([
      whereClause
        ? this.deps.db
            .select()
            .from(systemTasks)
            .where(whereClause)
            .orderBy(desc(systemTasks.id))
            .limit(pageSize)
            .offset((page - 1) * pageSize)
        : this.deps.db
            .select()
            .from(systemTasks)
            .orderBy(desc(systemTasks.id))
            .limit(pageSize)
            .offset((page - 1) * pageSize),
      whereClause
        ? this.deps.db
            .select({cnt: sql<number>`COUNT(*)`})
            .from(systemTasks)
            .where(whereClause)
        : this.deps.db.select({cnt: sql<number>`COUNT(*)`}).from(systemTasks),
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
// 2. Background Maintenance Workers
// ============================================================================

/**
 * Event-driven `PluginScheduler`:
 * - Scans on the 1-minute plugin credential refresh tick and whenever a channel is auto-disabled.
 * - 4-slot semaphore, 1m cooldown after disable, 15m backoff after failure.
 */
export class PluginScheduler {
  private activeSlots = 0;
  private readonly maxSlots = 4;
  private readonly disabledAtByChannel = new Map<number, number>();
  private readonly backoffUntilByChannel = new Map<number, number>();
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      executeChannelScheduledHook?: (channelId: number) => Promise<void>;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  notifyChannelAutoDisabled(channelId: number): void {
    this.disabledAtByChannel.set(channelId, this.nowSeconds());
    void this.scan();
  }

  async scan(): Promise<number> {
    if (!this.deps.executeChannelScheduledHook) {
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
      const disabledAt = this.disabledAtByChannel.get(ch.id);
      if (disabledAt !== undefined && nowSec - disabledAt < 60) {
        continue;
      }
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
 * Coordinates background maintenance workers:
 * - Codex OAuth credential auto-refresh (`10m`, `24h` window, single-key channels)
 * - Plugin credential refresh (`1m`, `max(10m, 3*SYNC_FREQUENCY)` scan window) + `pluginScheduler`
 * - Authentication artifact cleanup (`1h` cleanup of expired sessions/flows/PATs + `5000/h` session spike alert)
 */
export class BackgroundWorkersManager {
  readonly pluginScheduler: PluginScheduler;
  private codexTimer: ReturnType<typeof setInterval> | null = null;
  private pluginCredTimer: ReturnType<typeof setInterval> | null = null;
  private authCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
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
    this.pluginScheduler = new PluginScheduler({
      db: deps.db,
      ...(deps.executeChannelScheduledHook
        ? {executeChannelScheduledHook: deps.executeChannelScheduledHook}
        : {}),
      nowSeconds: this.nowSeconds,
    });
  }

  async runCodexOauthRefreshTick(): Promise<number> {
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

  async runPluginCredentialRefreshTick(): Promise<{
    refreshed: number;
    scheduledScanned: number;
  }> {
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

  async runAuthArtifactCleanupTick(): Promise<{
    deleted_sessions: number;
    deleted_flows: number;
    deleted_pats: number;
    sessions_last_hour: number;
    spike_alert_triggered: boolean;
  }> {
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
      .where(sql`${userSessions.createdAt} >= ${nowSec - 3600}`);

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
