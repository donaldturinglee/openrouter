import * as crypto from 'node:crypto';
import {and, asc, desc, eq, inArray, sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {RelayAuthState} from '../../../framework/security/token_auth_middleware.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import type {QuotaAccountingStore} from '../../billing_service/repository/quota_reserve_repository.js';
import {getQuotaPerUnit} from '../../billing_service/service/pricing_engine.js';
import {
  CHANNEL_STATUS_ENABLED,
  isSupportedChannelType,
  channels,
  type ChannelRow,
} from '../../channel_service/domain/channel.js';
import type {LogService} from '../../relay_service/service/log_service.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {users} from '../../user_service/domain/user.js';
import {
  TASK_STATUS,
  isTerminalTaskStatus,
  tasks,
  type TaskRow,
  type TaskStatusValue,
} from '../domain/task.js';

import {TASK_DRIVERS} from './task_drivers.js';
import {
  TASK_USAGE_SCHEMA,
  computeTaskQuota,
  resolveTaskPricingPlan,
  type ResolvedTaskPricingPlan,
} from './task_billing.js';
import type {RequestPluginPipelineService} from './request_plugin_pipeline.js';
/** Default async task polling bounds (`ROADMAP.md:390`). */
export const TASK_POLL_TIMEOUT_SECONDS = 72 * 3600; // 72h
export const TASK_MAX_CONSECUTIVE_POLL_FAILURES = 20;

/** 4-level observation concurrency limits for `openai_responses` (`ROADMAP.md:388`). */
export const OPENAI_RESPONSES_CONCURRENCY_LIMITS = {
  global: 128,
  driver: 32,
  user: 4,
  token: 2,
} as const;

/** Artifact proxy limits (`ROADMAP.md:387`). */
export const DEFAULT_TASK_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_TASK_ARTIFACT_ACCESS_TTL_SECONDS = 3600; // 1h

export interface TaskArtifactDescriptor {
  readonly key: string;
  readonly mimeType: string;
  readonly filename?: string;
  readonly sizeBytes?: number;
  readonly upstreamUrl?: string;
  readonly inlineBase64?: string;
}

/** Reserved S3-ready artifact storage interface (`TaskArtifactStore`, `ROADMAP.md:387`). */
export interface TaskArtifactStore {
  getArtifactContent(params: {
    taskId: string;
    artifact: TaskArtifactDescriptor;
  }): Promise<{
    contentType: string;
    contentLength: number;
    body: Buffer;
  } | null>;
}

export interface PersistedTaskBillingContext {
  readonly driverKey: string;
  readonly clientModel: string;
  readonly mappedModel: string;
  readonly quotaPerUnit: number;
  readonly rawTokenKey: string;
  readonly tokenUnlimited: boolean;
  readonly plan: ResolvedTaskPricingPlan;
  readonly otherRatios: Record<string, number>;
  readonly requestHeaders: Record<string, string>;
  readonly requestBody: Record<string, unknown>;
}

/** Native task submission, polling, settlement and artifact access. */
export class AsyncTaskService {
  private readonly nowSeconds: () => number;
  // In-flight observation counters for `openai_responses` 4-level concurrency (`128/32/4/2`)
  private obsGlobalCount = 0;
  private readonly obsByDriver = new Map<string, number>();
  private readonly obsByUser = new Map<number, number>();
  private readonly obsByToken = new Map<number, number>();

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      requestPipeline: RequestPluginPipelineService;
      quotaStore: QuotaAccountingStore;
      logService?: LogService;
      artifactStore?: TaskArtifactStore;
      sessionSecret: string;
      fetchFn?: typeof fetch;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }
  private get fetchImpl(): typeof fetch {
    return this.deps.fetchFn ?? globalThis.fetch;
  }
  private signHmac(
    key: string | Uint8Array,
    data: string | Uint8Array,
  ): string {
    return crypto.createHmac('sha256', key).update(data).digest('hex');
  }

  // ==========================================================================
  // 2. Artifact HMAC-SHA256 Signing & Streaming Proxy (`?access=`, `ROADMAP.md:387`)
  // ==========================================================================

  signArtifactAccessToken(params: {
    taskId: string;
    artifactKey: string;
    ttlSeconds?: number;
  }): string {
    const expiresAt =
      this.nowSeconds() +
      (params.ttlSeconds ?? DEFAULT_TASK_ARTIFACT_ACCESS_TTL_SECONDS);
    const mac = this.signHmac(
      `task-artifact-access-v1:${this.deps.sessionSecret}`,
      `${params.taskId}:${params.artifactKey}:${expiresAt}`,
    );
    return `${expiresAt}.${mac}`;
  }

  verifyArtifactAccessToken(params: {
    taskId: string;
    artifactKey: string;
    accessToken: string;
  }): boolean {
    const trimmed = params.accessToken.trim();
    const dotIdx = trimmed.indexOf('.');
    if (dotIdx <= 0) return false;
    const expStr = trimmed.slice(0, dotIdx);
    const providedMac = trimmed.slice(dotIdx + 1);
    if (!/^\d+$/.test(expStr) || providedMac.length !== 64) {
      return false;
    }
    const expiresAt = Number(expStr);
    if (expiresAt < this.nowSeconds()) {
      return false;
    }
    const expectedMac = this.signHmac(
      `task-artifact-access-v1:${this.deps.sessionSecret}`,
      `${params.taskId}:${params.artifactKey}:${expiresAt}`,
    );
    try {
      return crypto.timingSafeEqual(
        Buffer.from(providedMac, 'utf8'),
        Buffer.from(expectedMac, 'utf8'),
      );
    } catch {
      return false;
    }
  }

  extractTaskArtifacts(row: TaskRow): Array<
    TaskArtifactDescriptor & {
      content_url: string;
      signed_content_url: string;
    }
  > {
    let parsed: {artifacts?: TaskArtifactDescriptor[]; url?: string} = {};
    try {
      parsed = JSON.parse(row.data || '{}') as typeof parsed;
    } catch {
      parsed = {};
    }
    const rawList: TaskArtifactDescriptor[] = Array.isArray(parsed.artifacts)
      ? [...parsed.artifacts]
      : parsed.url
        ? [
            {
              key: 'default',
              mimeType: 'video/mp4',
              upstreamUrl: parsed.url,
            },
          ]
        : [];

    const publicBase = this.deps.optionCenter
      .get('TaskPublicAddress')
      .trim()
      .replace(/\/+$/, '');
    return rawList.map((art) => {
      const access = this.signArtifactAccessToken({
        taskId: row.taskId,
        artifactKey: art.key,
      });
      const rel = `/v1/tasks/${encodeURIComponent(row.taskId)}/artifacts/${encodeURIComponent(art.key)}/content`;
      return {
        ...art,
        content_url: `${publicBase}${rel}`,
        signed_content_url: `${publicBase}${rel}?access=${encodeURIComponent(access)}`,
      };
    });
  }

  async resolveArtifactContentStream(params: {
    taskId: string;
    artifactKey: string;
    maxBytes?: number;
  }): Promise<{
    contentType: string;
    contentLength: number;
    filename?: string;
    body: Buffer;
  }> {
    const [row] = await this.deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.taskId, params.taskId))
      .limit(1);
    if (!row) {
      throw new ResponseError({statusCode: 404, message: 'Task not found'});
    }
    const artifacts = this.extractTaskArtifacts(row);
    const target = artifacts.find((a) => a.key === params.artifactKey);
    if (!target) {
      throw new ResponseError({
        statusCode: 404,
        message: `Artifact "${params.artifactKey}" not found on task "${params.taskId}"`,
      });
    }

    const maxBytes = params.maxBytes ?? DEFAULT_TASK_ARTIFACT_MAX_BYTES;

    if (this.deps.artifactStore) {
      const stored = await this.deps.artifactStore.getArtifactContent({
        taskId: row.taskId,
        artifact: target,
      });
      if (stored) {
        if (stored.body.byteLength > maxBytes) {
          throw new ResponseError({
            statusCode: 413,
            message: 'Artifact exceeds maximum allowed size',
          });
        }
        return {
          ...stored,
          ...(target.filename ? {filename: target.filename} : {}),
        };
      }
    }

    if (target.inlineBase64) {
      const buf = Buffer.from(target.inlineBase64, 'base64');
      if (buf.byteLength > maxBytes) {
        throw new ResponseError({
          statusCode: 413,
          message: 'Artifact exceeds maximum allowed size',
        });
      }
      return {
        contentType: target.mimeType || 'application/octet-stream',
        contentLength: buf.byteLength,
        ...(target.filename ? {filename: target.filename} : {}),
        body: buf,
      };
    }

    if (target.upstreamUrl) {
      const resp = await this.fetchImpl(target.upstreamUrl, {
        method: 'GET',
        redirect: 'manual',
      });
      if (!resp.ok) {
        throw new ResponseError({
          statusCode: 502,
          message: `Upstream artifact fetch failed with HTTP ${resp.status}`,
        });
      }
      const arrBuf = await resp.arrayBuffer();
      if (arrBuf.byteLength > maxBytes) {
        throw new ResponseError({
          statusCode: 413,
          message: 'Upstream artifact exceeds maximum allowed size',
        });
      }
      const buf = Buffer.from(arrBuf);
      return {
        contentType:
          resp.headers.get('content-type') ||
          target.mimeType ||
          'application/octet-stream',
        contentLength: buf.byteLength,
        ...(target.filename ? {filename: target.filename} : {}),
        body: buf,
      };
    }

    throw new ResponseError({
      statusCode: 404,
      message: 'Artifact has no retrievable content source',
    });
  }

  /** Only use enabled channels that explicitly advertise the requested model. */
  async selectTaskChannel(params: {
    model: string;
    lockedChannelId?: number;
  }): Promise<{channel: ChannelRow; mappedModel: string}> {
    const enabledChannels = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.status, CHANNEL_STATUS_ENABLED))
      .orderBy(desc(channels.priority), asc(channels.id));

    const chosen = enabledChannels.find((ch) => {
      if (
        params.lockedChannelId !== undefined &&
        ch.id !== params.lockedChannelId
      ) {
        return false;
      }
      return (
        isSupportedChannelType(ch.type) &&
        ch.models.split(',').some((model) => model.trim() === params.model)
      );
    });

    if (!chosen) {
      throw new ResponseError({
        statusCode: 503,
        code: 'NO_AVAILABLE_TASK_CHANNEL',
        message: `No enabled channel available for task (model "${params.model}")`,
      });
    }

    let mappedModel = params.model;
    if (chosen.modelMapping && chosen.modelMapping.trim() !== '') {
      try {
        const map = JSON.parse(chosen.modelMapping) as Record<string, string>;
        if (params.model && map[params.model]) {
          mappedModel = map[params.model]!;
        }
      } catch {
        // Ignore malformed mapping
      }
    }

    return {channel: chosen, mappedModel};
  }

  // ==========================================================================
  // 4. `openai_responses` 4-Level Observation Concurrency (`128/32/4/2`, `ROADMAP.md:388`)
  // ==========================================================================

  acquireResponsesObservationSlot(params: {
    driverKey: string;
    userId: number;
    tokenId: number;
  }): () => void {
    const pUsed = this.obsByDriver.get(params.driverKey) ?? 0;
    const uUsed = this.obsByUser.get(params.userId) ?? 0;
    const tUsed = this.obsByToken.get(params.tokenId) ?? 0;

    if (
      this.obsGlobalCount >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.global ||
      pUsed >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.driver ||
      uUsed >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.user ||
      (params.tokenId > 0 && tUsed >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.token)
    ) {
      throw new ResponseError({
        statusCode: 429,
        code: 'rate_limit_exceeded',
        message: 'Too many concurrent background responses observation tasks',
      });
    }

    this.obsGlobalCount += 1;
    this.obsByDriver.set(params.driverKey, pUsed + 1);
    this.obsByUser.set(params.userId, uUsed + 1);
    if (params.tokenId > 0) {
      this.obsByToken.set(params.tokenId, tUsed + 1);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.obsGlobalCount = Math.max(0, this.obsGlobalCount - 1);
      this.obsByDriver.set(
        params.driverKey,
        Math.max(0, (this.obsByDriver.get(params.driverKey) ?? 1) - 1),
      );
      this.obsByUser.set(
        params.userId,
        Math.max(0, (this.obsByUser.get(params.userId) ?? 1) - 1),
      );
      if (params.tokenId > 0) {
        this.obsByToken.set(
          params.tokenId,
          Math.max(0, (this.obsByToken.get(params.tokenId) ?? 1) - 1),
        );
      }
    };
  }

  // ==========================================================================
  // 5. Async Task Submission, `AdjustBillingOnSubmit`, & Pre-Insert Refund (`ROADMAP.md:387-390`)
  // ==========================================================================

  /** `ResolveOriginTask` for `POST /v1/videos/:video_id/remix` (`ROADMAP.md:388`). */
  async resolveOriginTaskForRemix(params: {
    originTaskId: string;
    userId: number;
  }): Promise<{
    lockedChannelId: number;
    inheritedOtherRatios: Record<string, number>;
    originTask: TaskRow;
  }> {
    const [origin] = await this.deps.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.taskId, params.originTaskId),
          eq(tasks.userId, params.userId),
        ),
      )
      .limit(1);
    if (!origin) {
      throw new ResponseError({
        statusCode: 404,
        message: `Origin video task "${params.originTaskId}" not found`,
      });
    }
    let inheritedOtherRatios: Record<string, number> = {};
    try {
      const ctx = JSON.parse(
        origin.billingContext || '{}',
      ) as Partial<PersistedTaskBillingContext>;
      if (ctx.otherRatios && typeof ctx.otherRatios === 'object') {
        inheritedOtherRatios = {...ctx.otherRatios};
      }
    } catch {
      inheritedOtherRatios = {};
    }
    return {
      lockedChannelId: origin.channelId,
      inheritedOtherRatios,
      originTask: origin,
    };
  }

  async submitAsyncTask(params: {
    driverKey: string;
    relayAuth: RelayAuthState;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
    action?: string;
    taskIdPrefix?: string;
    lockedChannelId?: number;
    inheritedOtherRatios?: Readonly<Record<string, number>>;
    simulateFailBeforeInsert?: boolean;
  }): Promise<{
    task: TaskRow;
  }> {
    if (!this.deps.optionCenter.getBool('TaskEnabled', true)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Async task service is disabled',
      });
    }

    const driver = TASK_DRIVERS.get(params.driverKey);
    if (!driver) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Unknown task driver',
      });
    }

    // 1. Run `ingress` request plugins (`ROADMAP.md:382`)
    const ingressRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'ingress',
      stageGuard: 'ingress',
      rawBodyJson: JSON.stringify(params.body),
      ...(params.headers ? {headers: params.headers} : {}),
    });
    let currentBody = JSON.parse(ingressRes.rawBodyJson) as Record<
      string,
      unknown
    >;
    let currentHeaders = ingressRes.headers;

    const clientModel =
      typeof currentBody.model === 'string' && currentBody.model.trim() !== ''
        ? currentBody.model.trim()
        : (driver.models[0] ?? driver.key);

    // 2. Select channel (respecting `LockedChannel` on `/remix`!)
    const {channel, mappedModel} = await this.selectTaskChannel({
      model: clientModel,
      ...(params.lockedChannelId !== undefined
        ? {lockedChannelId: params.lockedChannelId}
        : {}),
    });

    // 3. Run unpriced `late_ingress` & `egress` (`ROADMAP.md:382`)
    const lateRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'late_ingress',
      stageGuard: 'unpriced_late_ingress',
      rawBodyJson: JSON.stringify(currentBody),
      headers: currentHeaders,
      channelId: channel.id,
      tracesSink: ingressRes.traces,
    });
    currentBody = JSON.parse(lateRes.rawBodyJson) as Record<string, unknown>;
    currentHeaders = lateRes.headers;

    const egressRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'egress',
      stageGuard: 'unrestricted',
      rawBodyJson: JSON.stringify(currentBody),
      headers: currentHeaders,
      channelId: channel.id,
      tracesSink: lateRes.traces,
    });
    currentBody = JSON.parse(egressRes.rawBodyJson) as Record<string, unknown>;
    currentHeaders = egressRes.headers;

    // The native drivers all use the same task payload and usage dimensions.
    const duration = Number(currentBody.duration || currentBody.seconds || 5);
    const count = Number(currentBody.n || 1);
    const initialFacts = {
      duration: Number.isFinite(duration) && duration > 0 ? duration : 5,
      count,
      resolution: String(currentBody.resolution || '720p'),
    };
    // 5. Resolve 4-level task pricing plan & pre-consume quota BEFORE durable insert (`ROADMAP.md:390`)!
    const plan = resolveTaskPricingPlan({
      optionCenter: this.deps.optionCenter,
      driverKey: driver.key,
      clientModel,
      mappedModel,
      requestBody: currentBody,
      usageSchema: TASK_USAGE_SCHEMA,
    });

    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const preCalc = computeTaskQuota({
      plan,
      usageFacts: initialFacts,
      quotaPerUnit,
      adjustMultiplier:
        Number.isFinite(count) && count > 1 ? Math.min(16, count) : 1,
      ...(params.inheritedOtherRatios
        ? {inheritedOtherRatios: params.inheritedOtherRatios}
        : {}),
      requestContext: {body: currentBody, headers: currentHeaders},
      strictPreConsume: true,
      nowMs: this.nowSeconds() * 1000,
    });

    const reservedQuota = preCalc.quota;
    const userId = params.relayAuth.user.id;
    const tokenRow = params.relayAuth.token;

    if (reservedQuota > 0) {
      const tokOk = await this.deps.quotaStore.tryReserveTokenQuota(
        tokenRow.id,
        tokenRow.key,
        reservedQuota,
        tokenRow.unlimitedQuota,
      );
      if (!tokOk) {
        throw new ResponseError({
          statusCode: 402,
          code: 'insufficient_token_quota',
          message: 'Token quota is insufficient for task submission',
        });
      }
      const userOk = await this.deps.quotaStore.tryReserveUserQuota(
        userId,
        reservedQuota,
      );
      if (!userOk) {
        await this.deps.quotaStore.increaseTokenQuota(
          tokenRow.id,
          tokenRow.key,
          reservedQuota,
        );
        throw new ResponseError({
          statusCode: 402,
          code: 'insufficient_user_quota',
          message: 'User wallet quota is insufficient for task submission',
        });
      }
    }

    const refundPreInsertReservation = async () => {
      if (reservedQuota > 0) {
        await this.deps.quotaStore.increaseUserQuota(
          userId,
          reservedQuota,
          true,
        );
        await this.deps.quotaStore.increaseTokenQuota(
          tokenRow.id,
          tokenRow.key,
          reservedQuota,
        );
      }
    };

    // 6. Dispatch upstream submission HTTP request (and refund automatically on ANY failure before durable insert!)
    try {
      if (params.simulateFailBeforeInsert) {
        throw new Error('Simulated failure before durable task insert');
      }

      const baseUrl = (channel.baseUrl || 'https://api.upstream.local').replace(
        /\/+$/,
        '',
      );

      const resp = await this.fetchImpl(baseUrl + '/v1/tasks/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${channel.key}`,
        },
        body: JSON.stringify(currentBody),
        redirect: 'manual',
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new ResponseError({
          statusCode:
            resp.status >= 400 && resp.status < 600 ? resp.status : 502,
          message: `Upstream task submission failed (HTTP ${resp.status}): ${errText.slice(0, 240)}`,
        });
      }

      const upJson = (await resp.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const upstreamTaskId = String(
        upJson.task_id ??
          upJson.id ??
          upJson.name ??
          `up_${crypto.randomUUID()}`,
      );
      const upstreamResultData = upJson;

      const nowSec = this.nowSeconds();
      const prefix = params.taskIdPrefix ?? 'task';
      const publicTaskId = `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;

      const billingCtx: PersistedTaskBillingContext = {
        driverKey: driver.key,
        clientModel,
        mappedModel,
        quotaPerUnit,
        rawTokenKey: tokenRow.key,
        tokenUnlimited: tokenRow.unlimitedQuota,
        plan,
        otherRatios: preCalc.effectiveOtherRatios,
        requestHeaders: currentHeaders,
        requestBody: currentBody,
      };

      const initialStatus: TaskStatusValue =
        typeof upstreamResultData.status === 'string' &&
        upstreamResultData.status.toUpperCase() === 'SUCCESS'
          ? TASK_STATUS.IN_PROGRESS // Let first poll settle cleanly via CAS, or keep SUBMITTED
          : TASK_STATUS.SUBMITTED;

      const [inserted] = await this.deps.db
        .insert(tasks)
        .values({
          createdAt: nowSec,
          updatedAt: nowSec,
          taskId: publicTaskId,
          upstreamTaskId,
          platform: driver.key,
          userId,
          tokenId: tokenRow.id,
          channelId: channel.id,
          model: clientModel,
          mappedModel,
          action: params.action ?? 'generate',
          status: initialStatus,
          failReason: '',
          submitTime: nowSec,
          startTime: nowSec,
          finishTime: 0,
          progress: '0%',
          quota: reservedQuota,
          billingContext: JSON.stringify(billingCtx),
          properties: JSON.stringify({
            other_ratios: preCalc.effectiveOtherRatios,
            request_plugins: this.deps.requestPipeline.formatTieredLogs(
              egressRes.traces,
            ).requestPlugins,
          }),
          data: JSON.stringify(upstreamResultData),
          privateData: JSON.stringify({
            pollFailures: 0,
            initialFacts,
          }),
        })
        .returning();

      if (!inserted) {
        throw new Error('Failed to insert durable task row');
      }

      // Record initial `used_quota` + `request_count` (`RefundTaskQuota` later reverses `used_quota` but NOT `request_count`!)
      await this.deps.quotaStore.updateUserUsedQuotaAndRequestCount(
        userId,
        reservedQuota,
      );
      await this.deps.quotaStore.updateChannelUsedQuota(
        channel.id,
        reservedQuota,
      );

      return {task: inserted};
    } catch (err) {
      await refundPreInsertReservation();
      throw err;
    }
  }

  // ==========================================================================
  // 6. Atomic SQL CAS Polling (`per_task` & `batch`), Settlement, & `RefundTaskQuota`
  // ==========================================================================

  /**
   * `RefundTaskQuota` (`ROADMAP.md:390, 399`):
   * - Refunds user wallet + token remaining quota.
   * - Reverses `users.used_quota` and `channels.used_quota` **WITHOUT decrementing `users.request_count`**!
   * - Clears `task.quota = 0` **ONLY AFTER** the funding refund succeeds!
   */
  private async refundTaskQuota(
    taskRow: TaskRow,
    billingCtx: Partial<PersistedTaskBillingContext>,
  ): Promise<number> {
    const refundAmount = Number(taskRow.quota || 0);
    if (refundAmount <= 0) {
      return 0;
    }

    // 1. Refund user wallet & token balance FIRST
    await this.deps.quotaStore.increaseUserQuota(
      taskRow.userId,
      refundAmount,
      true,
    );
    if (taskRow.tokenId > 0) {
      await this.deps.quotaStore.increaseTokenQuota(
        taskRow.tokenId,
        billingCtx.rawTokenKey ?? '',
        refundAmount,
      );
    }

    // 2. Reverse `users.used_quota` (NEVER touching `users.request_count`!) & `channels.used_quota`
    await this.deps.db
      .update(users)
      .set({
        usedQuota: sql`GREATEST(0, ${users.usedQuota} - ${refundAmount})`,
      })
      .where(eq(users.id, taskRow.userId));
    await this.deps.quotaStore.updateChannelUsedQuota(
      taskRow.channelId,
      -refundAmount,
    );

    // 3. Clear `task.quota = 0` ONLY AFTER the funding refund succeeded (`ROADMAP.md:390`)!
    const [cleared] = await this.deps.db
      .update(tasks)
      .set({quota: 0, updatedAt: this.nowSeconds()})
      .where(eq(tasks.id, taskRow.id))
      .returning();
    if (cleared) {
      taskRow.quota = 0;
    }

    return refundAmount;
  }

  /**
   * Polls and advances a single non-terminal task (`per_task` or single item from `batch`),
   * guarded by **atomic SQL CAS (`WHERE id = ? AND status = ?`)** so concurrent pollers NEVER
   * settle or refund twice (`ROADMAP.md:390, 399`)!
   */
  async pollSingleTask(
    taskIdOrRow: string | TaskRow,
    overrideUpstreamPollResponse?: {
      httpOk?: boolean;
      status?: TaskStatusValue;
      progress?: string;
      failReason?: string;
      usageFacts?: Record<string, number | string | boolean>;
      artifacts?: TaskArtifactDescriptor[];
      data?: Record<string, unknown>;
    },
  ): Promise<{
    task: TaskRow;
    casWon: boolean;
    settledQuotaDelta: number;
    refundedQuota: number;
  }> {
    const row =
      typeof taskIdOrRow === 'string'
        ? (
            await this.deps.db
              .select()
              .from(tasks)
              .where(eq(tasks.taskId, taskIdOrRow))
              .limit(1)
          )[0]
        : taskIdOrRow;
    if (!row) {
      throw new ResponseError({statusCode: 404, message: 'Task not found'});
    }
    if (isTerminalTaskStatus(row.status)) {
      return {
        task: row,
        casWon: false,
        settledQuotaDelta: 0,
        refundedQuota: 0,
      };
    }

    const nowSec = this.nowSeconds();

    let priv: {
      pollFailures?: number;
      initialFacts?: Record<string, number | string | boolean>;
    } = {};
    try {
      priv = JSON.parse(row.privateData || '{}') as typeof priv;
    } catch {
      priv = {};
    }
    let billingCtx: Partial<PersistedTaskBillingContext>;
    try {
      billingCtx = JSON.parse(
        row.billingContext || '{}',
      ) as Partial<PersistedTaskBillingContext>;
    } catch {
      billingCtx = {};
    }

    let nextStatus: TaskStatusValue = row.status as TaskStatusValue;
    let nextProgress = row.progress;
    let nextFailReason = row.failReason;
    let nextDataObj: Record<string, unknown>;
    try {
      nextDataObj = JSON.parse(row.data || '{}') as Record<string, unknown>;
    } catch {
      nextDataObj = {};
    }
    let completionFacts: Record<string, number | string | boolean> | undefined;
    let pollFailures = Number(priv.pollFailures ?? 0);

    // Check 72h timeout first (`ROADMAP.md:390`)
    if (
      row.submitTime > 0 &&
      nowSec - row.submitTime >= TASK_POLL_TIMEOUT_SECONDS
    ) {
      nextStatus = TASK_STATUS.FAILURE;
      nextFailReason = 'Task exceeded 72-hour maximum completion timeout';
    } else {
      // Obtain upstream status (either from override or HTTP fetch to channel)
      let pollPayload = overrideUpstreamPollResponse;
      if (!pollPayload) {
        const [ch] = await this.deps.db
          .select()
          .from(channels)
          .where(eq(channels.id, row.channelId))
          .limit(1);
        if (
          !ch ||
          !isSupportedChannelType(ch.type) ||
          !TASK_DRIVERS.has(row.platform)
        ) {
          // Never send stored credentials to a retired upstream. Settle once via the usual failure path.
          pollPayload = {
            status: TASK_STATUS.FAILURE,
            failReason: 'Task driver or channel is no longer available',
          };
        } else {
          const baseUrl = (ch.baseUrl || 'https://api.upstream.local').replace(
            /\/+$/,
            '',
          );
          try {
            const resp = await this.fetchImpl(
              `${baseUrl}/v1/tasks/${encodeURIComponent(row.upstreamTaskId)}`,
              {
                method: 'GET',
                headers: ch.key ? {authorization: `Bearer ${ch.key}`} : {},
                redirect: 'manual',
              },
            );
            if (!resp.ok) {
              pollPayload = {httpOk: false};
            } else {
              const upJson = (await resp.json()) as Record<string, unknown>;
              const rawSt = String(
                upJson.status ?? 'IN_PROGRESS',
              ).toUpperCase();
              const mappedSt: TaskStatusValue =
                rawSt === 'SUCCESS' ||
                rawSt === 'COMPLETED' ||
                rawSt === 'SUCCEEDED'
                  ? TASK_STATUS.SUCCESS
                  : rawSt === 'FAILURE' ||
                      rawSt === 'FAILED' ||
                      rawSt === 'ERROR'
                    ? TASK_STATUS.FAILURE
                    : TASK_STATUS.IN_PROGRESS;
              pollPayload = {
                httpOk: true,
                status: mappedSt,
                progress: String(
                  upJson.progress ??
                    (mappedSt === TASK_STATUS.SUCCESS ? '100%' : '50%'),
                ),
                ...(typeof upJson.fail_reason === 'string'
                  ? {failReason: upJson.fail_reason}
                  : {}),
                ...(upJson.usageFacts && typeof upJson.usageFacts === 'object'
                  ? {
                      usageFacts: upJson.usageFacts as Record<
                        string,
                        number | string | boolean
                      >,
                    }
                  : {}),
                ...(Array.isArray(upJson.artifacts)
                  ? {artifacts: upJson.artifacts as TaskArtifactDescriptor[]}
                  : {}),
                data: upJson,
              };
            }
          } catch {
            pollPayload = {httpOk: false};
          }
        }
      }

      if (pollPayload.httpOk === false) {
        pollFailures += 1;
        if (pollFailures >= TASK_MAX_CONSECUTIVE_POLL_FAILURES) {
          nextStatus = TASK_STATUS.FAILURE;
          nextFailReason = `Task failed after ${pollFailures} consecutive polling errors`;
        }
      } else {
        pollFailures = 0;
        nextStatus = pollPayload.status ?? TASK_STATUS.IN_PROGRESS;
        nextProgress =
          pollPayload.progress ??
          (nextStatus === TASK_STATUS.SUCCESS ? '100%' : row.progress);
        if (pollPayload.failReason) {
          nextFailReason = pollPayload.failReason;
        }
        if (pollPayload.data) {
          nextDataObj = {...nextDataObj, ...pollPayload.data};
        }
        if (pollPayload.artifacts) {
          nextDataObj.artifacts = pollPayload.artifacts;
        }
        if (pollPayload.usageFacts) {
          completionFacts = pollPayload.usageFacts;
        }

        const finalFacts = nextDataObj.usageFacts;
        if (
          nextStatus === TASK_STATUS.SUCCESS &&
          finalFacts &&
          typeof finalFacts === 'object' &&
          !Array.isArray(finalFacts)
        ) {
          completionFacts = {
            ...completionFacts,
            ...(finalFacts as Record<string, number | string | boolean>),
          };
        }
      }
    }

    // ATOMIC SQL CAS: `WHERE id = row.id AND status = row.status` (`ROADMAP.md:390, 399`)!
    const casUpdated = await this.deps.db
      .update(tasks)
      .set({
        status: nextStatus,
        progress: nextProgress,
        failReason: nextFailReason,
        finishTime: isTerminalTaskStatus(nextStatus) ? nowSec : row.finishTime,
        data: JSON.stringify(nextDataObj),
        privateData: JSON.stringify({
          ...priv,
          pollFailures,
          ...(completionFacts ? {completionFacts} : {}),
        }),
        updatedAt: nowSec,
      })
      .where(and(eq(tasks.id, row.id), eq(tasks.status, row.status)))
      .returning();

    if (casUpdated.length !== 1) {
      // Another concurrent poller already transitioned this row! Return latest DB state with `casWon = false`!
      const [latest] = await this.deps.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, row.id))
        .limit(1);
      return {
        task: latest ?? row,
        casWon: false,
        settledQuotaDelta: 0,
        refundedQuota: 0,
      };
    }

    const updatedTask = casUpdated[0]!;
    let settledQuotaDelta = 0;
    let refundedQuota = 0;

    if (nextStatus === TASK_STATUS.FAILURE) {
      refundedQuota = await this.refundTaskQuota(updatedTask, billingCtx);
    } else if (nextStatus === TASK_STATUS.SUCCESS && billingCtx.plan) {
      // Reconcile the reservation against the final usage returned upstream.
      const finalFacts: Record<string, number | string | boolean> = {
        ...(priv.initialFacts ?? {}),
        ...(completionFacts ?? {}),
      };
      const finalCalc = computeTaskQuota({
        plan: billingCtx.plan,
        usageFacts: finalFacts,
        quotaPerUnit:
          billingCtx.quotaPerUnit ?? getQuotaPerUnit(this.deps.optionCenter),
        inheritedOtherRatios: billingCtx.otherRatios ?? {},
        requestContext: {
          body: billingCtx.requestBody,
          headers: billingCtx.requestHeaders,
        },
        strictPreConsume: false,
        nowMs: nowSec * 1000,
      });

      const preQuota = Number(updatedTask.quota || 0);
      settledQuotaDelta = finalCalc.quota - preQuota;

      if (settledQuotaDelta > 0) {
        await this.deps.quotaStore.decreaseUserQuota(
          updatedTask.userId,
          settledQuotaDelta,
          true,
        );
        if (updatedTask.tokenId > 0) {
          await this.deps.quotaStore.decreaseTokenQuota(
            updatedTask.tokenId,
            billingCtx.rawTokenKey ?? '',
            settledQuotaDelta,
          );
        }
        await this.deps.db
          .update(users)
          .set({usedQuota: sql`${users.usedQuota} + ${settledQuotaDelta}`})
          .where(eq(users.id, updatedTask.userId));
        await this.deps.quotaStore.updateChannelUsedQuota(
          updatedTask.channelId,
          settledQuotaDelta,
        );
      } else if (settledQuotaDelta < 0) {
        const surplus = -settledQuotaDelta;
        await this.deps.quotaStore.increaseUserQuota(
          updatedTask.userId,
          surplus,
          true,
        );
        if (updatedTask.tokenId > 0) {
          await this.deps.quotaStore.increaseTokenQuota(
            updatedTask.tokenId,
            billingCtx.rawTokenKey ?? '',
            surplus,
          );
        }
        await this.deps.db
          .update(users)
          .set({
            usedQuota: sql`GREATEST(0, ${users.usedQuota} - ${surplus})`,
          })
          .where(eq(users.id, updatedTask.userId));
        await this.deps.quotaStore.updateChannelUsedQuota(
          updatedTask.channelId,
          -surplus,
        );
      }

      if (settledQuotaDelta !== 0) {
        const [withFinalQuota] = await this.deps.db
          .update(tasks)
          .set({quota: finalCalc.quota, updatedAt: nowSec})
          .where(eq(tasks.id, updatedTask.id))
          .returning();
        if (withFinalQuota) {
          updatedTask.quota = withFinalQuota.quota;
        }
      }
    }

    return {
      task: updatedTask,
      casWon: true,
      settledQuotaDelta,
      refundedQuota,
    };
  }

  /** Batch polling sweep across all active tasks (`per_task` & `batch` grouped by `(platform, channelId)`, `ROADMAP.md:390`). */
  async pollAllActiveTasks(): Promise<number> {
    const pending = await this.deps.db
      .select()
      .from(tasks)
      .where(
        inArray(tasks.status, [
          TASK_STATUS.NOT_START,
          TASK_STATUS.SUBMITTED,
          TASK_STATUS.QUEUED,
          TASK_STATUS.IN_PROGRESS,
        ]),
      )
      .orderBy(asc(tasks.id))
      .limit(200);

    for (const row of pending) {
      await this.pollSingleTask(row).catch(() => undefined);
    }
    return pending.length;
  }

  // ==========================================================================
  // 7. Task Queries (`GET /api/task`, `GET /api/task/self`, `GET /v1/tasks/:key`)
  // ==========================================================================

  async getTaskByPublicId(
    taskId: string,
    ownerUserId?: number,
  ): Promise<TaskRow | null> {
    const rows = await this.deps.db
      .select()
      .from(tasks)
      .where(
        ownerUserId !== undefined
          ? and(eq(tasks.taskId, taskId), eq(tasks.userId, ownerUserId))
          : eq(tasks.taskId, taskId),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async listTasks(params: {
    userId?: number;
    platform?: string;
    status?: string;
    taskId?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    items: TaskRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
    const conds = [];
    if (params.userId !== undefined) {
      conds.push(eq(tasks.userId, params.userId));
    }
    if (params.platform) {
      conds.push(eq(tasks.platform, params.platform));
    }
    if (params.status) {
      conds.push(eq(tasks.status, params.status));
    }
    if (params.taskId) {
      conds.push(eq(tasks.taskId, params.taskId));
    }

    const whereClause = conds.length > 0 ? and(...conds) : undefined;
    const [items, countRows] = await Promise.all([
      this.deps.db
        .select()
        .from(tasks)
        .where(whereClause)
        .orderBy(desc(tasks.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(tasks)
        .where(whereClause),
    ]);

    return {
      items,
      total: Number(countRows[0]?.count ?? 0),
      page,
      page_size: pageSize,
    };
  }
}
