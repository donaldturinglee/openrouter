import {randomUUID} from 'node:crypto';
import {inArray} from 'drizzle-orm';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {AuthenticatedActor} from '../../../framework/security/auth_middleware.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {channels} from '../../channel_service/domain/channel.js';
import type {ChannelCacheManager} from '../../channel_service/service/channel_cache_service.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  LogOther,
  LogType,
  formatLogOtherJson,
  type LogContentPart,
  type LogOtherVisibility,
  type LogResponseDto,
  type LogRow,
} from '../domain/log.js';
import {
  insertLogRow,
  queryAdminLogs,
  queryLogStat,
  queryLogsByTokenId,
  queryLogsForExport,
  queryUserLogs,
  type LogQueryFilter,
  type LogStatResult,
} from '../repository/log_repository.js';
import {serializeStreamStatusForLog, type RelayInfo} from './relay_info.js';

export interface LogServiceDeps {
  readonly primaryDb: DatabaseClient;
  readonly logDb: DatabaseClient;
  readonly optionCenter: OptionCenter;
  readonly channelCache: ChannelCacheManager;
  readonly errorLogEnabled: boolean;
  readonly nowSeconds?: () => number;
}

export interface RecordConsumeLogInput {
  readonly info: RelayInfo;
  readonly channelId: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly quota: number;
  readonly useTimeSeconds: number;
  readonly upstreamRequestId?: string;
  readonly modelRatio?: number;
  readonly groupRatio?: number;
  readonly completionRatio?: number;
  readonly cacheTokens?: number;
  readonly cacheRatio?: number;
  readonly modelPrice?: number;
  readonly userGroupRatio?: number;
  readonly contentParts?: readonly LogContentPart[];
  readonly fallbackContent?: string;
}

export interface RecordRelayErrorLogInput {
  readonly info: RelayInfo;
  readonly channelId: number;
  readonly maskedErrorContent: string;
  readonly errorType: string;
  readonly errorCode: string;
  readonly statusCode: number;
  readonly recordErrorLog: boolean;
  readonly useTimeSeconds: number;
  readonly upstreamRequestId?: string;
}

function toLogResponseDto(
  row: LogRow,
  opts: {
    visibility: LogOtherVisibility;
    displayId?: number;
    channelName?: string;
  },
): LogResponseDto {
  return {
    id: opts.displayId ?? row.id,
    user_id: row.userId,
    created_at: row.createdAt,
    type: row.type,
    content: row.content,
    username: row.username,
    token_name: row.tokenName,
    model_name: row.modelName,
    quota: row.quota,
    prompt_tokens: row.promptTokens,
    completion_tokens: row.completionTokens,
    use_time: row.useTime,
    is_stream: row.isStream,
    channel: row.channelId,
    channel_name: opts.visibility === 'user' ? '' : (opts.channelName ?? ''),
    token_id: row.tokenId,
    group: row.group,
    ip: row.ip,
    request_id: row.requestId,
    upstream_request_id: row.upstreamRequestId,
    other: formatLogOtherJson(row.other, opts.visibility),
  };
}

/**
 * Consume & error log service (`new-api/model/log.go`, `controller/log.go`, `service/log_info_generate.go`),
 * enforcing 4-layer `LogOther` role projection (`public` / `admin_info` / `audit_info` / `root_info`)
 * and 64-bit integer lexeme preservation.
 */
export class LogService {
  private readonly nowSeconds: () => number;

  constructor(private readonly deps: LogServiceDeps) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private appendRelayAdminInfo(info: RelayInfo, other: LogOther): void {
    if (info.usedChannelIds.length > 0) {
      other.setAdmin('use_channel', [...info.usedChannelIds]);
    }
    if (
      info.billingModelName !== '' &&
      info.billingModelName !== info.originModelName
    ) {
      other.setAdmin('billing_model', info.billingModelName);
    }
    if (info.channelMeta?.channelIsMultiKey) {
      other.setAdmin('is_multi_key', true);
      other.setAdmin('multi_key_index', info.channelMeta.channelMultiKeyIndex);
    }
    if (info.localCountTokens) {
      other.setAdmin('local_count_tokens', true);
    }
  }

  async recordConsumeLog(input: RecordConsumeLogInput): Promise<void> {
    if (!this.deps.optionCenter.getBool('LogConsumeEnabled', true)) {
      return;
    }
    const {info} = input;
    const other = new LogOther();
    other.setPublic('frt', Math.trunc(info.ttftMs()));
    other.setPublic('request_path', info.requestPathname);
    other.setPublic('model_ratio', input.modelRatio ?? 1);
    other.setPublic('group_ratio', input.groupRatio ?? 1);
    other.setPublic('completion_ratio', input.completionRatio ?? 1);
    other.setPublic('cache_tokens', input.cacheTokens ?? 0);
    other.setPublic('cache_ratio', input.cacheRatio ?? 1);
    other.setPublic('model_price', input.modelPrice ?? -1);
    other.setPublic('user_group_ratio', input.userGroupRatio ?? -1);

    if (info.channelMeta?.isModelMapped) {
      other.setPublic('is_model_mapped', true);
      other.setPublic(
        'upstream_model_name',
        info.channelMeta.upstreamModelName,
      );
    }
    if (info.reasoningEffort) {
      other.setPublic('reasoning_effort', info.reasoningEffort);
    }
    if (info.isSystemPromptOverwritten) {
      other.setPublic('is_system_prompt_overwritten', true);
    }
    if (info.responseModel) {
      other.setPublic('response_model', info.responseModel);
    }
    if (info.isStream && info.streamStatus) {
      other.setPublic(
        'stream_status',
        serializeStreamStatusForLog(info.streamStatus),
      );
    }

    let content = input.fallbackContent ?? '';
    if (input.contentParts && input.contentParts.length > 0) {
      content = other.setContent(input.contentParts);
    }

    this.appendRelayAdminInfo(info, other);

    await insertLogRow(this.deps.logDb, {
      userId: info.userId,
      createdAt: this.nowSeconds(),
      type: LogType.Consume,
      content,
      username: info.username,
      tokenName: info.tokenName,
      modelName: info.originModelName,
      quota: input.quota,
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
      useTime: Math.max(0, Math.trunc(input.useTimeSeconds)),
      isStream: info.isStream,
      channelId: input.channelId,
      tokenId: info.tokenId,
      group: info.usingGroup,
      ip: info.recordIpLog ? info.clientIp : '',
      requestId: info.requestId || randomUUID().replaceAll('-', ''),
      upstreamRequestId: input.upstreamRequestId ?? '',
      other: other.jsonString(),
    });
  }

  async recordRelayErrorLog(input: RecordRelayErrorLogInput): Promise<void> {
    if (!this.deps.errorLogEnabled || !input.recordErrorLog) {
      return;
    }
    const {info} = input;
    const other = new LogOther();
    other.setPublic('request_path', info.requestPathname);
    other.setPublic('error_type', input.errorType);
    other.setPublic('error_code', input.errorCode);
    other.setPublic('status_code', input.statusCode);
    if (info.responseModel) {
      other.setPublic('response_model', info.responseModel);
    }
    this.appendRelayAdminInfo(info, other);

    await insertLogRow(this.deps.logDb, {
      userId: info.userId,
      createdAt: this.nowSeconds(),
      type: LogType.Error,
      content: input.maskedErrorContent,
      username: info.username,
      tokenName: info.tokenName,
      modelName: info.originModelName,
      quota: 0,
      promptTokens: 0,
      completionTokens: 0,
      useTime: Math.max(0, Math.trunc(input.useTimeSeconds)),
      isStream: info.isStream,
      channelId: input.channelId,
      tokenId: info.tokenId,
      group: info.usingGroup,
      ip: info.recordIpLog ? info.clientIp : '',
      requestId: info.requestId || randomUUID().replaceAll('-', ''),
      upstreamRequestId: input.upstreamRequestId ?? '',
      other: other.jsonString(),
    });
  }

  private limitUserLogTimeRange(
    actorRole: number,
    startTimestamp?: number,
    endTimestamp?: number,
  ): {startTimestamp?: number; endTimestamp?: number} {
    if (actorRole >= USER_ROLE.ADMIN) {
      return {startTimestamp, endTimestamp};
    }
    const maxDays = Math.max(
      1,
      this.deps.optionCenter.getInt('log_setting.max_range_days', 365),
    );
    const maxRangeSec = maxDays * 86400;
    const nowSec = this.nowSeconds();
    const end =
      endTimestamp && endTimestamp > 0
        ? Math.min(nowSec, endTimestamp)
        : nowSec;
    const start =
      startTimestamp && startTimestamp > 0 ? startTimestamp : end - maxRangeSec;

    if (end - start > maxRangeSec) {
      throw new ResponseError({
        message: createMessage('The time range cannot exceed {{days}} days', {
          days: maxDays,
        }),
      });
    }
    return {startTimestamp: start, endTimestamp: end};
  }

  private async resolveChannelNames(
    rows: readonly LogRow[],
  ): Promise<Map<number, string>> {
    const ids = Array.from(
      new Set(rows.map((r) => r.channelId).filter((id) => id > 0)),
    );
    const nameMap = new Map<number, string>();
    if (ids.length === 0) {
      return nameMap;
    }

    const missingIds: number[] = [];
    for (const id of ids) {
      const cached = await this.deps.channelCache.cacheGetChannel(id);
      if (cached) {
        nameMap.set(id, cached.row.name);
      } else {
        missingIds.push(id);
      }
    }

    if (missingIds.length > 0) {
      const dbRows = await this.deps.primaryDb
        .select({id: channels.id, name: channels.name})
        .from(channels)
        .where(inArray(channels.id, missingIds));
      for (const r of dbRows) {
        nameMap.set(r.id, r.name);
      }
    }
    return nameMap;
  }

  async listAdminLogs(
    actor: AuthenticatedActor,
    filter: LogQueryFilter,
    page: number,
    pageSize: number,
  ): Promise<{
    items: LogResponseDto[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const safePage = Math.max(1, page);
    const safePageSize = Math.min(100, Math.max(1, pageSize));
    const {rows, total} = await queryAdminLogs(
      this.deps.logDb,
      filter,
      safePage,
      safePageSize,
    );
    const channelNames = await this.resolveChannelNames(rows);
    const visibility: LogOtherVisibility =
      actor.role >= USER_ROLE.ROOT ? 'root' : 'admin';

    return {
      items: rows.map((row) =>
        toLogResponseDto(row, {
          visibility,
          channelName: channelNames.get(row.channelId) ?? '',
        }),
      ),
      total,
      page: safePage,
      page_size: safePageSize,
    };
  }

  async listUserLogs(
    actor: AuthenticatedActor,
    filter: Omit<LogQueryFilter, 'username' | 'channelId' | 'userId'>,
    page: number,
    pageSize: number,
  ): Promise<{
    items: LogResponseDto[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const safePage = Math.max(1, page);
    const safePageSize = Math.min(100, Math.max(1, pageSize));
    const boundedTime = this.limitUserLogTimeRange(
      actor.role,
      filter.startTimestamp,
      filter.endTimestamp,
    );
    const startIdx = (safePage - 1) * safePageSize;

    const {rows, total} = await queryUserLogs(
      this.deps.logDb,
      actor.userId,
      {
        ...filter,
        startTimestamp: boundedTime.startTimestamp,
        endTimestamp: boundedTime.endTimestamp,
      },
      safePage,
      safePageSize,
    );

    return {
      items: rows.map((row, idx) =>
        toLogResponseDto(row, {
          visibility: 'user',
          displayId: startIdx + idx + 1,
        }),
      ),
      total,
      page: safePage,
      page_size: safePageSize,
    };
  }

  async getAdminLogStat(filter: LogQueryFilter): Promise<LogStatResult> {
    return queryLogStat(this.deps.logDb, filter, this.nowSeconds());
  }

  async getUserLogStat(
    actor: AuthenticatedActor,
    filter: Omit<LogQueryFilter, 'username' | 'channelId' | 'userId'>,
  ): Promise<LogStatResult> {
    const boundedTime = this.limitUserLogTimeRange(
      actor.role,
      filter.startTimestamp,
      filter.endTimestamp,
    );
    return queryLogStat(
      this.deps.logDb,
      {
        ...filter,
        userId: actor.userId,
        startTimestamp: boundedTime.startTimestamp,
        endTimestamp: boundedTime.endTimestamp,
      },
      this.nowSeconds(),
    );
  }

  async listTokenLogs(tokenId: number): Promise<LogResponseDto[]> {
    const rows = await queryLogsByTokenId(this.deps.logDb, tokenId);
    return rows.map((row, idx) =>
      toLogResponseDto(row, {
        visibility: 'user',
        displayId: idx + 1,
      }),
    );
  }

  async exportLogs(
    actor: AuthenticatedActor,
    filter: LogQueryFilter,
    selfOnly: boolean,
  ): Promise<{lines: string[]; count: number}> {
    if (
      selfOnly &&
      actor.role < USER_ROLE.ADMIN &&
      !this.deps.optionCenter.getBool('log_setting.user_export_enabled', true)
    ) {
      throw new ResponseError({
        statusCode: 403,
        message: createMessage('Log export is disabled'),
      });
    }

    const boundedTime = this.limitUserLogTimeRange(
      selfOnly ? USER_ROLE.COMMON : actor.role,
      filter.startTimestamp,
      filter.endTimestamp,
    );

    const effectiveFilter: LogQueryFilter = selfOnly
      ? {
          type: filter.type,
          modelName: filter.modelName,
          tokenName: filter.tokenName,
          group: filter.group,
          requestId: filter.requestId,
          upstreamRequestId: filter.upstreamRequestId,
          userId: actor.userId,
          startTimestamp: boundedTime.startTimestamp,
          endTimestamp: boundedTime.endTimestamp,
        }
      : filter;

    const rows = await queryLogsForExport(this.deps.logDb, effectiveFilter);
    const visibility: LogOtherVisibility = selfOnly
      ? 'user'
      : actor.role >= USER_ROLE.ROOT
        ? 'root'
        : 'admin';
    const channelNames =
      visibility === 'user'
        ? new Map<number, string>()
        : await this.resolveChannelNames(rows);

    const lines = rows.map((row, idx) =>
      JSON.stringify(
        toLogResponseDto(row, {
          visibility,
          displayId: visibility === 'user' ? idx + 1 : undefined,
          channelName: channelNames.get(row.channelId) ?? '',
        }),
      ),
    );
    return {lines, count: lines.length};
  }
}
