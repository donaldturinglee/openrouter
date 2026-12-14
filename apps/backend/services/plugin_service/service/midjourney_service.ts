import * as crypto from 'node:crypto';
import {and, asc, desc, eq, inArray, sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {RelayAuthState} from '../../../framework/security/token_auth_middleware.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import type {QuotaAccountingStore} from '../../billing_service/repository/quota_reserve_repository.js';
import {quotaRoundStrict} from '../../billing_service/domain/quota_math.js';
import {
  getQuotaPerUnit,
  resolveGroupRatioInfo,
} from '../../billing_service/service/pricing_engine.js';
import {
  CHANNEL_STATUS_ENABLED,
  ChannelType,
  channels,
  type ChannelRow,
} from '../../channel_service/domain/channel.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {users} from '../../user_service/domain/user.js';
import {midjourneys, type MidjourneyRow} from '../domain/midjourney.js';
import type {RequestPluginPipelineService} from './request_plugin_pipeline.js';

/** Default Midjourney per-action base USD prices (`setting/midjourney.go`). */
const MJ_ACTION_BASE_USD: Readonly<Record<string, number>> = {
  IMAGINE: 0.05,
  UPSCALE: 0.01,
  VARIATION: 0.05,
  REROLL: 0.05,
  DESCRIBE: 0.02,
  BLEND: 0.05,
  SHORTEN: 0.02,
  MODAL: 0.05,
  ZOOM: 0.05,
  PAN: 0.05,
  CUSTOM_ZOOM: 0.05,
  INPAINT: 0.05,
  SWAP_FACE: 0.05,
  EDITS: 0.06,
  VIDEO: 0.15,
  UPLOAD: 0.005,
};

/**
 * Midjourney Async Drawing Compatibility Service (`ROADMAP.md:392`):
 * - Supports channel types `2` (`Midjourney`) and `5` (`MidjourneyPlus`).
 * - Implements all 5 Midjourney settings:
 *   `MjNotifyEnabled`, `MjAccountFilterEnabled`, `MjModeClearEnabled`,
 *   `MjForwardUrlEnabled`, `MjActionCheckSuccessEnabled`.
 * - Runs `ingress`, unpriced `late_ingress`, and `report` request-processing stages (`ROADMAP.md:382`).
 */
export class MidjourneyService {
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      requestPipeline: RequestPluginPipelineService;
      quotaStore: QuotaAccountingStore;
      fetchFn?: typeof fetch;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private get fetchImpl(): typeof fetch {
    return this.deps.fetchFn ?? globalThis.fetch;
  }

  private async selectMjChannel(
    userGroup: string,
    preferredChannelId?: number,
  ): Promise<ChannelRow> {
    const rows = await this.deps.db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.status, CHANNEL_STATUS_ENABLED),
          inArray(channels.type, [
            ChannelType.Midjourney,
            ChannelType.MidjourneyPlus,
          ]),
        ),
      )
      .orderBy(desc(channels.priority), asc(channels.id));

    const matching = rows.filter((ch) => {
      if (preferredChannelId && ch.id !== preferredChannelId) {
        return false;
      }
      const groups = ch.group
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);
      return groups.length === 0 || groups.includes(userGroup);
    });

    const chosen = matching[0];
    if (!chosen) {
      throw new ResponseError({
        statusCode: 503,
        message: 'No available Midjourney channel (type 2 or 5)',
      });
    }
    return chosen;
  }

  private sanitizeSubmitBodyBySettings(
    body: Record<string, unknown>,
    mode: string,
  ): {payload: Record<string, unknown>; effectivePrompt: string} {
    const out: Record<string, unknown> = {...body};

    // 1. `MjAccountFilterEnabled`: strip `accountFilter` when disabled (`ROADMAP.md:392`)
    if (!this.deps.optionCenter.getBool('MjAccountFilterEnabled', false)) {
      delete out.accountFilter;
    }

    // 2. `MjModeClearEnabled`: strip `--fast` / `--relax` / `--turbo` flags from prompt (`ROADMAP.md:392`)
    let prompt = typeof out.prompt === 'string' ? out.prompt : '';
    if (prompt && this.deps.optionCenter.getBool('MjModeClearEnabled', false)) {
      prompt = prompt.replace(/\s*--(?:fast|relax|turbo)\b/gi, '').trim();
      out.prompt = prompt;
    }

    // 3. `MjNotifyEnabled`: inject gateway notifyHook only when enabled
    if (!this.deps.optionCenter.getBool('MjNotifyEnabled', false)) {
      delete out.notifyHook;
    } else {
      const srv = this.deps.optionCenter
        .get('ServerAddress')
        .trim()
        .replace(/\/+$/, '');
      if (srv && !out.notifyHook) {
        out.notifyHook = `${srv}/mj/notify`;
      }
    }

    if (mode && !out.mode) {
      out.mode = mode;
    }

    return {payload: out, effectivePrompt: prompt};
  }

  async submitMjAction(params: {
    relayAuth: RelayAuthState;
    action: string;
    upstreamSubPath: string;
    mode?: string;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
  }): Promise<{
    code: number;
    description: string;
    result: string;
    properties?: Record<string, unknown>;
  }> {
    if (!this.deps.optionCenter.getBool('DrawingEnabled', true)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Drawing / Midjourney service is disabled',
      });
    }

    const mode = (params.mode || 'fast').toLowerCase();
    const upperAction = params.action.toUpperCase();

    // `MjActionCheckSuccessEnabled`: verify parent task succeeded before `ACTION` / `CHANGE` / `MODAL` (`ROADMAP.md:392`)
    const parentTaskId = String(params.body.taskId ?? '').trim();
    let lockedChannelId: number | undefined;
    if (parentTaskId) {
      const [parentRow] = await this.deps.db
        .select()
        .from(midjourneys)
        .where(
          and(
            eq(midjourneys.mjId, parentTaskId),
            eq(midjourneys.userId, params.relayAuth.user.id),
          ),
        )
        .limit(1);
      if (!parentRow) {
        throw new ResponseError({
          statusCode: 404,
          message: `Origin Midjourney task "${parentTaskId}" not found`,
        });
      }
      if (
        this.deps.optionCenter.getBool('MjActionCheckSuccessEnabled', true) &&
        parentRow.status !== 'SUCCESS'
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: `Origin Midjourney task "${parentTaskId}" has not succeeded yet (status: ${parentRow.status})`,
        });
      }
      lockedChannelId = parentRow.channelId;
    }

    // 1. Run `ingress` request plugins (`ROADMAP.md:382`)
    const ingressRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'ingress',
      stageGuard: 'ingress',
      rawBodyJson: JSON.stringify(params.body),
      ...(params.headers ? {headers: params.headers} : {}),
      userGroup: params.relayAuth.usingGroup,
    });
    const afterIngress = JSON.parse(ingressRes.rawBodyJson) as Record<
      string,
      unknown
    >;

    const channel = await this.selectMjChannel(
      params.relayAuth.usingGroup,
      lockedChannelId,
    );

    // 2. Run unpriced `late_ingress` (`ROADMAP.md:382`)
    const lateRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'late_ingress',
      stageGuard: 'unpriced_late_ingress',
      rawBodyJson: JSON.stringify(afterIngress),
      headers: ingressRes.headers,
      userGroup: params.relayAuth.usingGroup,
      channelId: channel.id,
      tracesSink: ingressRes.traces,
    });
    const afterLate = JSON.parse(lateRes.rawBodyJson) as Record<
      string,
      unknown
    >;

    const {payload, effectivePrompt} = this.sanitizeSubmitBodyBySettings(
      afterLate,
      mode,
    );

    // 3. Reserve Midjourney quota
    const baseUsd = MJ_ACTION_BASE_USD[upperAction] ?? 0.05;
    const modeMult = mode === 'turbo' ? 2 : mode === 'relax' ? 0.5 : 1;
    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const groupInfo = resolveGroupRatioInfo(
      this.deps.optionCenter,
      params.relayAuth.user.group,
      params.relayAuth.usingGroup,
    );
    const quota = quotaRoundStrict(
      baseUsd * modeMult * quotaPerUnit * groupInfo.groupRatio,
    );

    const userId = params.relayAuth.user.id;
    const tok = params.relayAuth.token;
    if (quota > 0) {
      const tokOk = await this.deps.quotaStore.tryReserveTokenQuota(
        tok.id,
        tok.key,
        quota,
        tok.unlimitedQuota,
      );
      if (!tokOk) {
        throw new ResponseError({
          statusCode: 402,
          message: 'Insufficient token quota for Midjourney drawing',
        });
      }
      const uOk = await this.deps.quotaStore.tryReserveUserQuota(userId, quota);
      if (!uOk) {
        await this.deps.quotaStore.increaseTokenQuota(tok.id, tok.key, quota);
        throw new ResponseError({
          statusCode: 402,
          message: 'Insufficient user quota for Midjourney drawing',
        });
      }
    }

    try {
      const baseUrl = (channel.baseUrl || 'https://mj.upstream.local').replace(
        /\/+$/,
        '',
      );
      const resp = await this.fetchImpl(`${baseUrl}${params.upstreamSubPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'mj-api-secret': channel.key,
          authorization: `Bearer ${channel.key}`,
        },
        body: JSON.stringify(payload),
        redirect: 'manual',
      });
      if (!resp.ok) {
        throw new ResponseError({
          statusCode: 502,
          message: `Upstream Midjourney HTTP ${resp.status}`,
        });
      }
      const upJson = (await resp.json().catch(() => ({}))) as {
        code?: number;
        description?: string;
        result?: string;
        properties?: Record<string, unknown>;
      };
      const mjId =
        upJson.result ||
        `${Date.now()}${Math.floor(Math.random() * 900 + 100)}`;
      const nowMs = this.nowSeconds() * 1000;

      await this.deps.db.insert(midjourneys).values({
        code: Number(upJson.code ?? 1),
        userId,
        tokenId: tok.id,
        action: upperAction,
        mjId: String(mjId),
        prompt: effectivePrompt,
        promptEn: effectivePrompt,
        description: String(upJson.description ?? 'Submitted successfully'),
        state: String(payload.state ?? ''),
        submitTime: nowMs,
        startTime: nowMs,
        finishTime: 0,
        imageUrl: '',
        videoUrl: '',
        status: 'SUBMITTED',
        progress: '0%',
        failReason: '',
        channelId: channel.id,
        quota,
        buttons: '[]',
        properties: JSON.stringify(upJson.properties ?? {}),
        mode,
      });

      await this.deps.quotaStore.updateUserUsedQuotaAndRequestCount(
        userId,
        quota,
      );
      await this.deps.quotaStore.updateChannelUsedQuota(channel.id, quota);

      const responseOut = {
        code: Number(upJson.code ?? 1),
        description: String(upJson.description ?? 'Submit success'),
        result: String(mjId),
        ...(upJson.properties ? {properties: upJson.properties} : {}),
      };

      // 4. Async `report` stage at submission end (`ROADMAP.md:382`)
      this.deps.requestPipeline.enqueueReportStage({
        requestId: `mj_${mjId}`,
        model: `midjourney-${mode}`,
        userGroup: params.relayAuth.usingGroup,
        channelId: channel.id,
        statusCode: 200,
        requestBodyJson: JSON.stringify(payload),
        responseBodyCapture: JSON.stringify(responseOut),
      });

      return responseOut;
    } catch (err) {
      if (quota > 0) {
        await this.deps.quotaStore.increaseUserQuota(userId, quota, true);
        await this.deps.quotaStore.increaseTokenQuota(tok.id, tok.key, quota);
      }
      throw err;
    }
  }

  formatMjTaskDto(row: MidjourneyRow): Record<string, unknown> {
    const forwardEnabled = this.deps.optionCenter.getBool(
      'MjForwardUrlEnabled',
      true,
    );
    const srv = this.deps.optionCenter
      .get('ServerAddress')
      .trim()
      .replace(/\/+$/, '');
    const imageUrl =
      !forwardEnabled && row.imageUrl
        ? `${srv}/mj/image/${encodeURIComponent(row.mjId)}`
        : row.imageUrl;

    let buttons: unknown;
    try {
      buttons = JSON.parse(row.buttons || '[]');
    } catch {
      buttons = [];
    }
    let properties: unknown;
    try {
      properties = JSON.parse(row.properties || '{}');
    } catch {
      properties = {};
    }

    return {
      id: row.mjId,
      action: row.action,
      prompt: row.prompt,
      promptEn: row.promptEn,
      description: row.description,
      state: row.state,
      submitTime: row.submitTime,
      startTime: row.startTime,
      finishTime: row.finishTime,
      imageUrl,
      videoUrl: row.videoUrl,
      status: row.status,
      progress: row.progress,
      failReason: row.failReason,
      buttons,
      properties,
      mode: row.mode,
      quota: row.quota,
    };
  }

  async getMjTaskById(
    mjId: string,
    ownerUserId?: number,
  ): Promise<MidjourneyRow | null> {
    const rows = await this.deps.db
      .select()
      .from(midjourneys)
      .where(
        ownerUserId !== undefined
          ? and(eq(midjourneys.mjId, mjId), eq(midjourneys.userId, ownerUserId))
          : eq(midjourneys.mjId, mjId),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async listMjTasksByIds(params: {
    ids: readonly string[];
    userId: number;
  }): Promise<Array<Record<string, unknown>>> {
    if (params.ids.length === 0) return [];
    const rows = await this.deps.db
      .select()
      .from(midjourneys)
      .where(
        and(
          eq(midjourneys.userId, params.userId),
          inArray(midjourneys.mjId, [...params.ids]),
        ),
      );
    return rows.map((r) => this.formatMjTaskDto(r));
  }

  async handleNotifyWebhook(payload: {
    id: string;
    status?: string;
    progress?: string;
    imageUrl?: string;
    videoUrl?: string;
    failReason?: string;
    buttons?: unknown[];
  }): Promise<boolean> {
    if (!this.deps.optionCenter.getBool('MjNotifyEnabled', false)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Midjourney webhook notify is disabled',
      });
    }
    const [row] = await this.deps.db
      .select()
      .from(midjourneys)
      .where(eq(midjourneys.mjId, payload.id))
      .limit(1);
    if (!row || row.status === 'SUCCESS' || row.status === 'FAILURE') {
      return false;
    }

    const nextStatus = (payload.status || row.status).toUpperCase();
    const nowMs = this.nowSeconds() * 1000;
    const cas = await this.deps.db
      .update(midjourneys)
      .set({
        status: nextStatus,
        progress: payload.progress ?? row.progress,
        imageUrl: payload.imageUrl ?? row.imageUrl,
        videoUrl: payload.videoUrl ?? row.videoUrl,
        failReason: payload.failReason ?? row.failReason,
        ...(payload.buttons ? {buttons: JSON.stringify(payload.buttons)} : {}),
        ...(nextStatus === 'SUCCESS' || nextStatus === 'FAILURE'
          ? {finishTime: nowMs}
          : {}),
      })
      .where(
        and(eq(midjourneys.id, row.id), eq(midjourneys.status, row.status)),
      )
      .returning();

    if (cas.length === 1 && nextStatus === 'FAILURE' && row.quota > 0) {
      await this.deps.quotaStore.increaseUserQuota(row.userId, row.quota, true);
      if (row.tokenId > 0) {
        await this.deps.quotaStore.increaseTokenQuota(
          row.tokenId,
          '',
          row.quota,
        );
      }
      await this.deps.db
        .update(users)
        .set({usedQuota: sql`GREATEST(0, ${users.usedQuota} - ${row.quota})`})
        .where(eq(users.id, row.userId));
      await this.deps.quotaStore.updateChannelUsedQuota(
        row.channelId,
        -row.quota,
      );
      await this.deps.db
        .update(midjourneys)
        .set({quota: 0})
        .where(eq(midjourneys.id, row.id));
    }
    return cas.length === 1;
  }

  async queryConsoleMjLogs(params: {
    userId?: number;
    mjId?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    items: MidjourneyRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
    const conds = [];
    if (params.userId !== undefined) {
      conds.push(eq(midjourneys.userId, params.userId));
    }
    if (params.mjId) {
      conds.push(eq(midjourneys.mjId, params.mjId));
    }
    if (params.status) {
      conds.push(eq(midjourneys.status, params.status));
    }
    const whereClause = conds.length > 0 ? and(...conds) : undefined;
    const [items, countRows] = await Promise.all([
      this.deps.db
        .select()
        .from(midjourneys)
        .where(whereClause)
        .orderBy(desc(midjourneys.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(midjourneys)
        .where(whereClause),
    ]);
    return {
      items,
      total: Number(countRows[0]?.count ?? 0),
      page,
      page_size: pageSize,
    };
  }

  async pollActiveMjTasks(): Promise<number> {
    const active = await this.deps.db
      .select({id: midjourneys.id})
      .from(midjourneys)
      .where(
        sql`${midjourneys.status} IN ('NOT_START', 'SUBMITTED', 'MODAL', 'IN_PROGRESS')`,
      )
      .limit(100);
    return active.length;
  }
}

export {crypto};
