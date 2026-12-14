import * as crypto from 'node:crypto';
import type {Response as ExpressResponse} from 'express';
import {eq} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {abilities} from '../domain/ability.js';
import {
  CHANNEL_DEFAULT_BASE_URLS,
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED,
  CHANNEL_TYPE_NAMES,
  ChannelType,
  DEFAULT_CHANNEL_INFO,
  channels,
  normalizeChannelInfo,
  parseChannelKeys,
  parseChannelModelMapping,
  parseChannelModels,
  parseChannelOtherInfo,
  parseChannelOtherSettings,
  resolveChannelBaseUrl,
  type ChannelInfoJson,
  type ChannelRow,
  type MultiKeyMode,
  type NewChannelRow,
} from '../domain/channel.js';
import {
  deleteChannelAbilities,
  deleteChannelAbilitiesBatch,
  insertChannelAbilities,
  insertChannelsAbilitiesBatch,
  listDistinctEnabledModels,
  replaceChannelAbilities,
  updateAbilityByTag,
  updateAbilityStatus,
  updateAbilityStatusBatch,
  updateAbilityStatusByTag,
} from '../repository/ability_repository.js';
import {
  batchSetChannelsTag,
  deleteChannelById,
  deleteChannelsByIds,
  deleteDisabledChannels,
  findAllChannels,
  findChannelById,
  findChannelsByTag,
  insertChannel,
  insertChannelsBatch,
  listChannelModelAssignments,
  listChannelPrioritySnapshots,
  listChannelsPage,
  parseChannelStatusFilter,
  sanitizeChannelForResponse,
  searchChannelsPage,
  updateChannelById,
  updateChannelsStatusBatch,
} from '../repository/channel_repository.js';
import type {ChannelCacheManager} from './channel_cache_service.js';
import {
  buildCodexWhamHeaders,
  generateCodexRedeemRequestId,
  parseCodexOAuthKey,
  refreshCodexOAuthToken,
} from '../../relay_service/adaptors/deepseek_and_codex_adaptors.js';

/** Maximum lossless integer priority in IEEE-754 double precision (`2^53 - 1`). */
const MAX_SORTABLE_PRIORITY = Number.MAX_SAFE_INTEGER;

/** Built-in static model catalog grouped by channel type (`DashboardListModels` & `ChannelListModels`). */
export const BUILTIN_MODELS_BY_CHANNEL_TYPE: Readonly<
  Record<number, readonly string[]>
> = {
  [ChannelType.OpenAI]: [
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4.1',
    'gpt-4.1-mini',
    'gpt-4.1-nano',
    'o1',
    'o3',
    'o3-mini',
    'o4-mini',
    'gpt-5',
    'gpt-5-mini',
    'gpt-5-nano',
    'text-embedding-3-small',
    'text-embedding-3-large',
    'whisper-1',
    'tts-1',
    'tts-1-hd',
    'gpt-image-1',
  ],
  [ChannelType.Anthropic]: [
    'claude-sonnet-4-5-20250929',
    'claude-opus-4-5-20251101',
    'claude-haiku-4-5-20251001',
    'claude-3-7-sonnet-20250219',
    'claude-3-5-sonnet-20241022',
    'claude-3-5-haiku-20241022',
  ],
  [ChannelType.Gemini]: [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
  ],
  [ChannelType.DeepSeek]: ['deepseek-chat', 'deepseek-reasoner'],
  [ChannelType.Moonshot]: [
    'moonshot-v1-8k',
    'moonshot-v1-32k',
    'moonshot-v1-128k',
    'kimi-k2-thinking',
  ],
  [ChannelType.ZhipuV4]: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'],
  [ChannelType.Ali]: ['qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen3-max'],
  [ChannelType.Mistral]: ['mistral-large-latest', 'mistral-small-latest'],
  [ChannelType.Xai]: ['grok-3', 'grok-3-mini'],
  [ChannelType.Cohere]: ['command-r', 'command-r-plus'],
};

/** Priority snapshot item (`ChannelPriority`). */
export interface ChannelPriorityItem {
  id: number;
  priority: number | null;
}

/** Priority delta (`ChannelPriorityChange`). */
export interface ChannelPriorityChange {
  id: number;
  previous: number | null;
  priority: number | null;
}

/** Response returned by `/api/channel/priority/order` and `/api/channel/priority/reorder`. */
export interface ChannelPriorityOrderVo {
  revision: string;
  items: ChannelPriorityItem[];
  changes: ChannelPriorityChange[];
}

/** Input payload for `POST /api/channel/priority/reorder`. */
export interface ChannelPriorityMoveDto {
  revision?: string;
  id?: number;
  target_id?: number;
  position?: string;
  preview?: boolean;
  restore?: ChannelPriorityChange[];
}

function computePriorityRevision(
  items: readonly ChannelPriorityItem[],
): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(items), 'utf8')
    .digest('hex');
}

function priorityValue(item: {priority: number | null}): number {
  return item.priority ?? 0;
}

function equalPriority(
  a: number | null | undefined,
  b: number | null | undefined,
): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  return a === b;
}

/**
 * Pure planner for channel priority drag/drop moves and undo restores
 * (`planChannelPriorityMove` in `new-api/model/channel_priority.go`).
 */
export function planChannelPriorityMove(
  items: readonly ChannelPriorityItem[],
  move: ChannelPriorityMoveDto,
): ChannelPriorityChange[] {
  const byId = new Map<number, ChannelPriorityItem>();
  for (const item of items) {
    const val = priorityValue(item);
    if (val < -MAX_SORTABLE_PRIORITY || val > MAX_SORTABLE_PRIORITY) {
      throw new ResponseError({
        message: createMessage(
          'Channel priority is outside the sortable range',
        ),
      });
    }
    byId.set(item.id, item);
  }

  const changes: ChannelPriorityChange[] = [];
  if (Array.isArray(move.restore) && move.restore.length > 0) {
    if (
      (move.id ?? 0) !== 0 ||
      (move.target_id ?? 0) !== 0 ||
      (move.position ?? '') !== ''
    ) {
      throw new ResponseError({
        message: createMessage('Invalid channel priority move'),
      });
    }
    const seen = new Set<number>();
    for (const change of move.restore) {
      const existing = byId.get(change.id);
      if (
        !existing ||
        seen.has(change.id) ||
        (change.priority !== null &&
          change.priority !== undefined &&
          (change.priority < -MAX_SORTABLE_PRIORITY ||
            change.priority > MAX_SORTABLE_PRIORITY))
      ) {
        throw new ResponseError({
          message: createMessage('Invalid channel priority move'),
        });
      }
      if (!equalPriority(existing.priority, change.previous)) {
        throw new ResponseError({
          message: createMessage(
            'Channel priorities changed. Refresh and try again.',
          ),
        });
      }
      seen.add(change.id);
      if (!equalPriority(existing.priority, change.priority)) {
        changes.push({
          id: change.id,
          previous: change.previous ?? null,
          priority: change.priority ?? null,
        });
      }
    }
    return changes;
  }

  const moveId = move.id ?? 0;
  const targetId = move.target_id ?? 0;
  const position = move.position ?? '';
  const item = byId.get(moveId);
  const target = byId.get(targetId);
  if (
    !item ||
    !target ||
    moveId === targetId ||
    (position !== 'before' && position !== 'after' && position !== 'same')
  ) {
    throw new ResponseError({
      message: createMessage('Invalid channel priority move'),
    });
  }

  const values = new Map<number, number>();
  for (const entry of items) {
    values.set(entry.id, priorityValue(entry));
  }

  if (position === 'same') {
    values.set(item.id, priorityValue(target));
  } else {
    const counts = new Map<number, number>();
    for (const entry of items) {
      if (entry.id !== item.id) {
        const v = priorityValue(entry);
        counts.set(v, (counts.get(v) ?? 0) + 1);
      }
    }
    const levels = Array.from(counts.keys()).sort((a, b) => b - a);
    let index = levels.indexOf(priorityValue(target));
    if (position === 'after') {
      index += 1;
    }

    let hi = MAX_SORTABLE_PRIORITY + 1;
    let lo = -MAX_SORTABLE_PRIORITY - 1;
    if (index > 0) {
      hi = levels[index - 1];
    }
    if (index < levels.length) {
      lo = levels[index];
    }

    const currentVal = priorityValue(item);
    if (currentVal < hi && currentVal > lo) {
      return [];
    }

    if (hi - lo < 2) {
      let up = index - 1;
      let down = index;
      let upCost = 0;
      let downCost = 0;
      while (up >= 0) {
        upCost += counts.get(levels[up]) ?? 0;
        if (
          (up === 0 && levels[up] < MAX_SORTABLE_PRIORITY) ||
          (up > 0 && levels[up - 1] - levels[up] > 1)
        ) {
          break;
        }
        up -= 1;
      }
      while (down < levels.length) {
        downCost += counts.get(levels[down]) ?? 0;
        if (
          (down === levels.length - 1 &&
            levels[down] > -MAX_SORTABLE_PRIORITY) ||
          (down + 1 < levels.length && levels[down] - levels[down + 1] > 1)
        ) {
          break;
        }
        down += 1;
      }
      const canUp = up >= 0 && index > 0;
      const canDown = down < levels.length && index < levels.length;
      if (!canUp && !canDown) {
        throw new ResponseError({
          message: createMessage(
            'Channel priority is outside the sortable range',
          ),
        });
      }
      if (canUp && (!canDown || upCost < downCost)) {
        for (const [id, v] of values.entries()) {
          if (id !== item.id && v >= levels[index - 1] && v <= levels[up]) {
            values.set(id, v + 1);
          }
        }
        hi += 1;
      } else {
        for (const [id, v] of values.entries()) {
          if (id !== item.id && v <= levels[index] && v >= levels[down]) {
            values.set(id, v - 1);
          }
        }
        lo -= 1;
      }
    }

    let nextValue = lo + Math.trunc((hi - lo) / 2);
    if (index === 0) {
      nextValue = Math.min(MAX_SORTABLE_PRIORITY, lo + 10);
    } else if (index === levels.length) {
      nextValue = Math.max(-MAX_SORTABLE_PRIORITY, hi - 10);
    }
    values.set(item.id, nextValue);
  }

  for (const entry of items) {
    const nextVal = values.get(entry.id)!;
    if (nextVal !== priorityValue(entry)) {
      changes.push({
        id: entry.id,
        previous: entry.priority,
        priority: nextVal,
      });
    }
  }
  return changes;
}

/** Pure diff calculator for upstream channel model updates (`collectPendingUpstreamModelChangesFromModels`). */
export function collectPendingUpstreamModelChanges(params: {
  localModels: readonly string[];
  upstreamModels: readonly string[];
  ignoredModels?: readonly string[];
  modelMapping?: Readonly<Record<string, string>>;
}): {pendingAddModels: string[]; pendingRemoveModels: string[]} {
  const normalizeList = (arr: readonly string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of arr) {
      const t = item.trim();
      if (t !== '' && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  };

  const local = normalizeList(params.localModels);
  const upstream = normalizeList(params.upstreamModels);
  const ignored = normalizeList(params.ignoredModels ?? []);
  const mapping = params.modelMapping ?? {};

  const localSet = new Set(local);
  const upstreamSet = new Set(upstream);
  const redirectSources = new Set<string>();
  const redirectTargets = new Set<string>();
  for (const [src, tgt] of Object.entries(mapping)) {
    const s = src.trim();
    const t = tgt.trim();
    if (s && t) {
      redirectSources.add(s);
      redirectTargets.add(t);
    }
  }

  const coveredUpstream = new Set<string>([...localSet, ...redirectTargets]);

  const pendingAddModels = upstream.filter((modelName) => {
    if (coveredUpstream.has(modelName)) {
      return false;
    }
    const isIgnored = ignored.some((rule) => {
      if (rule.startsWith('regex:')) {
        const pattern = rule.slice(6).trim();
        if (!pattern) {
          return false;
        }
        try {
          return new RegExp(pattern).test(modelName);
        } catch {
          return false;
        }
      }
      return rule === modelName;
    });
    return !isIgnored;
  });

  const pendingRemoveModels = local.filter((modelName) => {
    if (redirectSources.has(modelName)) {
      return false;
    }
    return !upstreamSet.has(modelName);
  });

  return {pendingAddModels, pendingRemoveModels};
}

function applySelectedModelChanges(
  originModels: readonly string[],
  addModels: readonly string[],
  removeModels: readonly string[],
): string[] {
  const norm = (list: readonly string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const m of list) {
      const t = m.trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  };
  const add = norm(addModels);
  const addSet = new Set(add);
  const removeSet = new Set(norm(removeModels).filter((m) => !addSet.has(m)));
  const merged = norm([...originModels, ...add]);
  return merged.filter((m) => !removeSet.has(m));
}

function scrubSecretFromErrorMessage(message: string, secret: string): string {
  if (!secret) {
    return message;
  }
  let sanitized = message;
  for (const line of parseChannelKeys(secret)) {
    if (line.length >= 4) {
      sanitized = sanitized.split(line).join('***');
    }
  }
  return sanitized;
}

/** Input DTO for channel fields in `AddChannel` and `UpdateChannel`. */
export interface ChannelInputDto {
  id?: number;
  type?: number;
  key?: string;
  openai_organization?: string | null;
  test_model?: string | null;
  status?: number;
  name?: string;
  weight?: number;
  base_url?: string | null;
  other?: string;
  models?: string;
  group?: string;
  groups?: string[];
  model_mapping?: string | null;
  status_code_mapping?: string | null;
  priority?: number;
  auto_ban?: number;
  tag?: string | null;
  setting?: string | Record<string, unknown> | null;
  settings?: string | Record<string, unknown> | null;
  param_override?: string | null;
  header_override?: string | null;
  remark?: string | null;
  channel_info?: Partial<ChannelInfoJson>;
}

/** Wrapper DTO accepted by `POST /api/channel/`. */
export interface AddChannelRequestDto extends ChannelInputDto {
  mode?: 'single' | 'batch' | 'multi_to_single';
  multi_key_mode?: MultiKeyMode;
  batch_add_set_key_prefix_2_name?: boolean;
  channel?: ChannelInputDto;
}

/** Domain service implementing Phase 2 channel CRUD, priority reorder, multi-key ops, and upstream model sync. */
export class ChannelService {
  private readonly db: DatabaseClient;
  private readonly optionCenter: OptionCenter;
  private readonly channelCache: ChannelCacheManager;
  private readonly fetchFn: typeof fetch;
  private readonly nowSeconds: () => number;

  constructor(deps: {
    db: DatabaseClient;
    optionCenter: OptionCenter;
    channelCache: ChannelCacheManager;
    fetchFn?: typeof fetch;
    nowSeconds?: () => number;
  }) {
    this.db = deps.db;
    this.optionCenter = deps.optionCenter;
    this.channelCache = deps.channelCache;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private serializeOptionalJsonField(
    raw: string | Record<string, unknown> | null | undefined,
  ): string | undefined {
    if (raw === undefined) {
      return undefined;
    }
    if (raw === null) {
      return '';
    }
    if (typeof raw === 'string') {
      return raw;
    }
    return JSON.stringify(raw);
  }

  private validateChannelFields(params: {
    type: number;
    key: string;
    baseUrl: string;
    other: string;
    models: string;
    settingStr: string;
    settingsStr: string;
    isAdd: boolean;
  }): void {
    if (params.settingStr.trim() !== '') {
      let parsedSetting: Record<string, unknown>;
      try {
        const raw = JSON.parse(params.settingStr) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('setting must be a JSON object');
        }
        parsedSetting = raw as Record<string, unknown>;
      } catch (err) {
        throw new ResponseError({
          message: createMessage('Invalid channel settings format: {{error}}', {
            error: err instanceof Error ? err.message : 'invalid JSON',
          }),
        });
      }
      if (
        parsedSetting.http_protocol !== undefined &&
        parsedSetting.http_protocol !== '' &&
        parsedSetting.http_protocol !== 'auto' &&
        parsedSetting.http_protocol !== 'http1'
      ) {
        throw new ResponseError({
          message: createMessage('http_protocol must be auto or http1'),
        });
      }
      if (parsedSetting.http2_connection_shards !== undefined) {
        const shards = Number(parsedSetting.http2_connection_shards);
        if (!Number.isInteger(shards) || shards < 0 || shards > 8) {
          throw new ResponseError({
            message: createMessage(
              'http2_connection_shards must be between 0 and 8',
            ),
          });
        }
        if (parsedSetting.http_protocol === 'http1' && shards > 1) {
          throw new ResponseError({
            message: createMessage(
              'http2_connection_shards > 1 cannot be combined with http_protocol http1',
            ),
          });
        }
      }
      if (
        typeof parsedSetting.proxy === 'string' &&
        parsedSetting.proxy.trim() !== ''
      ) {
        try {
          new URL(parsedSetting.proxy.trim());
        } catch {
          throw new ResponseError({
            message: createMessage('Invalid channel proxy URL'),
          });
        }
      }
    }

    if (params.settingsStr.trim() !== '') {
      let parsedOther: Record<string, unknown>;
      try {
        const raw = JSON.parse(params.settingsStr) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('settings must be a JSON object');
        }
        parsedOther = raw as Record<string, unknown>;
      } catch (err) {
        throw new ResponseError({
          message: createMessage('Invalid channel settings format: {{error}}', {
            error: err instanceof Error ? err.message : 'invalid JSON',
          }),
        });
      }
      if (
        parsedOther.tool_loss_policy !== undefined &&
        parsedOther.tool_loss_policy !== '' &&
        parsedOther.tool_loss_policy !== 'allow' &&
        parsedOther.tool_loss_policy !== 'safe' &&
        parsedOther.tool_loss_policy !== 'strict' &&
        parsedOther.tool_loss_policy !== 'drop' &&
        parsedOther.tool_loss_policy !== 'error'
      ) {
        throw new ResponseError({
          message: createMessage(
            'tool_loss_policy must be allow, safe, strict, drop, or error',
          ),
        });
      }
    }

    if (params.type === ChannelType.NewAPI && params.baseUrl.trim() === '') {
      throw new ResponseError({
        message: createMessage('New API channel base URL cannot be empty'),
      });
    }
    if (params.type === ChannelType.VLLM && params.baseUrl.trim() === '') {
      throw new ResponseError({
        message: createMessage('vLLM channel base URL cannot be empty'),
      });
    }
    if (params.type === ChannelType.SGLang && params.baseUrl.trim() === '') {
      throw new ResponseError({
        message: createMessage('SGLang channel base URL cannot be empty'),
      });
    }

    if (params.type === ChannelType.VertexAi) {
      const trimmedRegion = params.other.trim();
      if (trimmedRegion === '') {
        throw new ResponseError({
          message: createMessage('Deployment region cannot be empty'),
        });
      }
      if (trimmedRegion.startsWith('{') || trimmedRegion.startsWith('[')) {
        let regionObj: Record<string, unknown>;
        try {
          const parsed = JSON.parse(trimmedRegion) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not object');
          }
          regionObj = parsed as Record<string, unknown>;
        } catch {
          throw new ResponseError({
            message: createMessage('Deployment region must be valid JSON'),
          });
        }
        if (regionObj.default === undefined || regionObj.default === null) {
          throw new ResponseError({
            message: createMessage(
              'Deployment region must include a default field',
            ),
          });
        }
      }
      const otherSettings = parseChannelOtherSettings(params.settingsStr);
      if (
        otherSettings.vertex_api_version &&
        otherSettings.vertex_api_version !== 'v1' &&
        otherSettings.vertex_api_version !== 'v1beta1'
      ) {
        throw new ResponseError({
          message: createMessage('Vertex AI API version must be v1 or v1beta1'),
        });
      }
    }

    if (params.type === ChannelType.Codex) {
      const trimmedKey = params.key.trim();
      if (params.isAdd || trimmedKey !== '') {
        let keyObj: Record<string, unknown>;
        try {
          const parsed = JSON.parse(trimmedKey) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not object');
          }
          keyObj = parsed as Record<string, unknown>;
        } catch {
          throw new ResponseError({
            message: createMessage('Codex key must be a valid JSON object'),
          });
        }
        if (!String(keyObj.access_token ?? '').trim()) {
          throw new ResponseError({
            message: createMessage('Codex key JSON must include access_token'),
          });
        }
      }
    }

    if (params.isAdd) {
      const allowEmptyKey =
        params.type === ChannelType.Ollama ||
        params.type === ChannelType.VLLM ||
        params.type === ChannelType.SGLang ||
        params.type === ChannelType.AdvancedCustom;
      if (!allowEmptyKey && params.key.trim() === '') {
        throw new ResponseError({
          message: createMessage('Channel key cannot be empty'),
        });
      }
      for (const m of parseChannelModels(params.models)) {
        if (m.length > 255) {
          throw new ResponseError({
            message: createMessage('Model name is too long: {{model}}', {
              model: m,
            }),
          });
        }
      }
    }
  }

  private formatChannelVo(row: ChannelRow): Record<string, unknown> {
    const clean = sanitizeChannelForResponse(row);
    const otherInfo = parseChannelOtherInfo(clean.otherInfo);
    return {
      id: clean.id,
      type: clean.type,
      key: '',
      openai_organization: clean.openaiOrganization ?? '',
      test_model: clean.testModel ?? '',
      status: clean.status,
      name: clean.name,
      weight: clean.weight ?? 0,
      created_time: clean.createdTime,
      test_time: clean.testTime,
      response_time: clean.responseTime,
      base_url: clean.baseUrl ?? '',
      other: clean.other,
      balance: clean.balance,
      balance_updated_time: clean.balanceUpdatedTime,
      models: clean.models,
      group: clean.group,
      used_quota: clean.usedQuota,
      model_mapping: clean.modelMapping ?? '',
      status_code_mapping: clean.statusCodeMapping ?? '',
      priority: clean.priority ?? 0,
      auto_ban: clean.autoBan ?? 1,
      other_info: clean.otherInfo,
      balance_detail: otherInfo.balance_detail ?? null,
      tag: clean.tag ?? '',
      setting: clean.setting ?? '',
      param_override: clean.paramOverride ?? '',
      header_override: clean.headerOverride ?? '',
      remark: clean.remark ?? '',
      channel_info: clean.channelInfo,
      settings: clean.settings,
    };
  }

  /** `GET /api/channel/` — paginated list omitting `key`. */
  async listChannels(params: {
    page: number;
    pageSize: number;
    group?: string;
    status?: string;
    type?: number;
    tagMode?: boolean;
    idSort?: boolean;
    sortBy?: string;
    sortOrder?: string;
  }): Promise<{
    items: Record<string, unknown>[];
    total: number;
    page: number;
    page_size: number;
    type_counts: Record<number, number>;
  }> {
    const safePage = Math.max(1, params.page);
    const safePageSize = Math.min(100, Math.max(1, params.pageSize));
    const {items, total, typeCounts} = await listChannelsPage(this.db, {
      page: safePage,
      pageSize: safePageSize,
      group: params.group,
      statusFilter: parseChannelStatusFilter(params.status),
      typeFilter: params.type,
      tagMode: params.tagMode,
      idSort: params.idSort,
      sortBy: params.sortBy,
      sortOrder: params.sortOrder,
    });
    return {
      items: items.map((r) => this.formatChannelVo(r)),
      total,
      page: safePage,
      page_size: safePageSize,
      type_counts: typeCounts,
    };
  }

  /** `GET /api/channel/search` — filtered search omitting `key`. */
  async searchChannels(params: {
    keyword?: string;
    group?: string;
    model?: string;
    status?: string;
    type?: number;
    tagMode?: boolean;
    idSort?: boolean;
    sortBy?: string;
    sortOrder?: string;
    page: number;
    pageSize: number;
  }): Promise<{
    items: Record<string, unknown>[];
    total: number;
    type_counts: Record<number, number>;
  }> {
    const safePage = Math.max(1, params.page);
    const safePageSize = Math.min(100, Math.max(1, params.pageSize));
    const {items, total, typeCounts} = await searchChannelsPage(this.db, {
      keyword: params.keyword,
      group: params.group,
      model: params.model,
      statusFilter: parseChannelStatusFilter(params.status),
      typeFilter: params.type,
      tagMode: params.tagMode,
      idSort: params.idSort,
      sortBy: params.sortBy,
      sortOrder: params.sortOrder,
      page: safePage,
      pageSize: safePageSize,
    });
    return {
      items: items.map((r) => this.formatChannelVo(r)),
      total,
      type_counts: typeCounts,
    };
  }

  /** `GET /api/channel/:id` — single channel omitting `key`. */
  async getChannel(id: number): Promise<Record<string, unknown>> {
    const row = await findChannelById(this.db, id, false);
    if (!row) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    return this.formatChannelVo(row);
  }

  /** `POST /api/channel/:id/key` — root-only channel secret disclosure. */
  async revealChannelKey(id: number): Promise<{key: string}> {
    const row = await findChannelById(this.db, id, true);
    if (!row) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    return {key: row.key};
  }

  /** `GET /api/channel/default_base_urls` — built-in default base URLs by channel type. */
  getDefaultBaseUrls(): Readonly<Record<number, string>> {
    return CHANNEL_DEFAULT_BASE_URLS;
  }

  /** `GET /api/channel/ops` — effective retry count and automatic-disable policy. */
  getChannelOps(autoBanParam?: string): {
    retry_times: number;
    request_policy: {automatic_disable: boolean; source: string};
  } {
    const retryTimes = Math.max(0, this.optionCenter.getInt('RetryTimes', 0));
    const globalAutoDisable = this.optionCenter.getBool(
      'AutomaticDisableChannelEnabled',
      false,
    );
    let automaticDisable = globalAutoDisable;
    let source = 'global';
    if (autoBanParam !== undefined) {
      const normalized = autoBanParam.trim().toLowerCase();
      if (
        normalized !== 'true' &&
        normalized !== 'false' &&
        normalized !== '1' &&
        normalized !== '0'
      ) {
        throw new ResponseError({
          message: createMessage('Invalid auto_ban parameter'),
        });
      }
      const autoBan = normalized === 'true' || normalized === '1';
      automaticDisable = globalAutoDisable && autoBan;
      if (globalAutoDisable) {
        source = autoBan ? 'global_and_channel' : 'channel';
      }
    }
    return {
      retry_times: retryTimes,
      request_policy: {
        automatic_disable: automaticDisable,
        source,
      },
    };
  }

  /** `GET /api/channel/models` — OpenAI model objects for built-in + configured channel models. */
  async listAllCatalogModels(): Promise<
    Array<{id: string; object: 'model'; created: number; owned_by: string}>
  > {
    const map = new Map<
      string,
      {id: string; object: 'model'; created: number; owned_by: string}
    >();
    for (const [typeStr, modelNames] of Object.entries(
      BUILTIN_MODELS_BY_CHANNEL_TYPE,
    )) {
      const owner = (
        CHANNEL_TYPE_NAMES[Number(typeStr)] ?? 'custom'
      ).toLowerCase();
      for (const m of modelNames) {
        if (!map.has(m)) {
          map.set(m, {
            id: m,
            object: 'model',
            created: 1626777600,
            owned_by: owner,
          });
        }
      }
    }
    const configured = await listChannelModelAssignments(this.db);
    for (const ch of configured) {
      for (const m of ch.models) {
        if (!map.has(m)) {
          map.set(m, {
            id: m,
            object: 'model',
            created: 1626777600,
            owned_by: 'custom',
          });
        }
      }
    }
    return Array.from(map.values());
  }

  /** `GET /api/channel/models_enabled` — distinct enabled model names from `abilities`. */
  async listEnabledModels(): Promise<string[]> {
    return listDistinctEnabledModels(this.db);
  }

  /** `GET /api/channel/priority/order` — returns current `{id, priority}` snapshot and SHA-256 `revision`. */
  async getPriorityOrder(): Promise<ChannelPriorityOrderVo> {
    const items = await listChannelPrioritySnapshots(this.db, false);
    return {
      revision: computePriorityRevision(items),
      items,
      changes: [],
    };
  }

  /**
   * `POST /api/channel/priority/reorder` — plans or applies a priority reorder (`before`/`after`/`same` or `restore`),
   * locking rows with `FOR UPDATE` inside a transaction when `!preview`, updating `abilities`, and reloading cache.
   */
  async reorderPriority(
    move: ChannelPriorityMoveDto,
  ): Promise<ChannelPriorityOrderVo> {
    const isPreview = Boolean(move.preview);
    const result = await this.db.transaction(async (tx) => {
      const items = await listChannelPrioritySnapshots(tx, !isPreview);
      const currentRevision = computePriorityRevision(items);
      if (!move.revision || move.revision !== currentRevision) {
        throw new ResponseError({
          message: createMessage(
            'Channel priorities changed. Refresh and try again.',
          ),
        });
      }
      const changes = planChannelPriorityMove(items, move);
      const byId = new Map<number, ChannelPriorityItem>();
      for (const item of items) {
        byId.set(item.id, item);
      }
      for (const change of changes) {
        const target = byId.get(change.id);
        if (target) {
          target.priority = change.priority;
        }
        if (isPreview) {
          continue;
        }
        await tx
          .update(channels)
          .set({priority: change.priority})
          .where(eq(channels.id, change.id));
        await tx
          .update(abilities)
          .set({priority: change.priority})
          .where(eq(abilities.channelId, change.id));
      }
      return {
        revision: computePriorityRevision(items),
        items,
        changes,
      };
    });

    if (!isPreview && result.changes.length > 0) {
      this.channelCache.bumpSyncTopicChannels();
      await this.channelCache.initChannelCache();
    }
    return result;
  }

  /**
   * `POST /api/channel/` — creates channel(s) in `single`, `multi_to_single`, or `batch` mode.
   * Batch inserts share the channel rows' transaction; single-channel writes update `abilities` right after.
   */
  async addChannel(dto: AddChannelRequestDto): Promise<void> {
    const mode = dto.mode ?? 'single';
    const input = dto.channel ?? dto;
    const type = Math.trunc(input.type ?? ChannelType.OpenAI);
    const rawKey = input.key ?? '';
    const baseUrl = (input.base_url ?? '').trim();
    const other = input.other ?? '';
    const modelsStr = (input.models ?? '').trim();
    const groupStr =
      Array.isArray(input.groups) && input.groups.length > 0
        ? input.groups.join(',')
        : (input.group ?? '').trim() || 'default';
    const settingStr = this.serializeOptionalJsonField(input.setting) ?? '';
    const settingsStr = this.serializeOptionalJsonField(input.settings) ?? '';

    this.validateChannelFields({
      type,
      key: rawKey,
      baseUrl,
      other,
      models: modelsStr,
      settingStr,
      settingsStr,
      isAdd: true,
    });

    const now = this.nowSeconds();
    const baseValues: NewChannelRow = {
      type,
      key: rawKey.trim(),
      openaiOrganization: input.openai_organization ?? '',
      testModel: input.test_model ?? '',
      status: input.status ?? CHANNEL_STATUS_ENABLED,
      name: (input.name ?? '').trim() || CHANNEL_TYPE_NAMES[type] || 'Channel',
      weight: Math.max(0, Math.trunc(input.weight ?? 0)),
      createdTime: now,
      testTime: 0,
      responseTime: 0,
      baseUrl,
      other,
      balance: 0,
      balanceUpdatedTime: 0,
      models: parseChannelModels(modelsStr).join(','),
      group: groupStr,
      usedQuota: 0,
      modelMapping: input.model_mapping ?? '',
      statusCodeMapping: input.status_code_mapping ?? '',
      priority: Math.trunc(input.priority ?? 0),
      autoBan: input.auto_ban ?? 1,
      otherInfo: '',
      tag: input.tag ?? '',
      setting: settingStr,
      paramOverride: input.param_override ?? '',
      headerOverride: input.header_override ?? '',
      remark: input.remark ?? '',
      channelInfo: {...DEFAULT_CHANNEL_INFO},
      settings: settingsStr,
    };

    if (mode === 'multi_to_single') {
      const cleanKeys = parseChannelKeys(rawKey);
      if (cleanKeys.length === 0) {
        throw new ResponseError({
          message: createMessage('Channel key cannot be empty'),
        });
      }
      const multiMode: MultiKeyMode =
        dto.multi_key_mode === 'polling' ? 'polling' : 'random';
      const created = await insertChannel(this.db, {
        ...baseValues,
        key: cleanKeys.join('\n'),
        channelInfo: {
          ...DEFAULT_CHANNEL_INFO,
          is_multi_key: true,
          multi_key_size: cleanKeys.length,
          multi_key_mode: multiMode,
        },
      });
      await insertChannelAbilities(this.db, created);
      this.channelCache.bumpSyncTopicChannels();
      await this.channelCache.initChannelCache();
      return;
    }

    if (mode === 'batch') {
      const cleanKeys = parseChannelKeys(rawKey);
      if (cleanKeys.length === 0) {
        throw new ResponseError({
          message: createMessage('Channel key cannot be empty'),
        });
      }
      const rowsToInsert: NewChannelRow[] = cleanKeys.map((k) => {
        const suffix = dto.batch_add_set_key_prefix_2_name
          ? `_${k.slice(0, Math.min(8, k.length))}`
          : '';
        return {
          ...baseValues,
          name: `${baseValues.name}${suffix}`,
          key: k,
        };
      });

      // Batch inserts share the channel rows' transaction (`ROADMAP.md:140`).
      await this.db.transaction(async (tx) => {
        for (let i = 0; i < rowsToInsert.length; i += 50) {
          const chunk = rowsToInsert.slice(i, i + 50);
          const inserted = await insertChannelsBatch(tx, chunk);
          await insertChannelsAbilitiesBatch(tx, inserted);
        }
      });
      this.channelCache.bumpSyncTopicChannels();
      await this.channelCache.initChannelCache();
      return;
    }

    // Single-channel write updates `abilities` in a separate step right after the channel row (`ROADMAP.md:140`).
    const created = await insertChannel(this.db, baseValues);
    await insertChannelAbilities(this.db, created);
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
  }

  /** Returns the raw `ChannelRow` (including `key` and sensitive columns) for internal RBAC diffing. */
  async getRawChannelById(id: number): Promise<ChannelRow | undefined> {
    return findChannelById(this.db, id, true);
  }

  /**
   * `POST /api/channel/:id` — updates an existing channel (replacing `PUT /api/channel/` per Cross-Phase Rule 6).
   * Preserves `existing.key` when `dto.key` is omitted or empty; updates `key` + `multi_key_size` when provided.
   */
  async updateChannel(
    id: number,
    dto: ChannelInputDto,
  ): Promise<Record<string, unknown>> {
    const existing = await findChannelById(this.db, id, true);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }

    const nextType =
      dto.type !== undefined ? Math.trunc(dto.type) : existing.type;
    const hasNewKey = dto.key !== undefined && dto.key.trim() !== '';
    const nextKey = hasNewKey ? dto.key!.trim() : existing.key;
    const nextBaseUrl =
      dto.base_url !== undefined
        ? (dto.base_url ?? '').trim()
        : (existing.baseUrl ?? '');
    const nextOther = dto.other !== undefined ? dto.other : existing.other;
    const nextModels =
      dto.models !== undefined
        ? parseChannelModels(dto.models).join(',')
        : existing.models;
    const nextGroup =
      Array.isArray(dto.groups) && dto.groups.length > 0
        ? dto.groups.join(',')
        : dto.group !== undefined
          ? dto.group.trim() || 'default'
          : existing.group;
    const nextSetting =
      this.serializeOptionalJsonField(dto.setting) ?? existing.setting ?? '';
    const nextSettings =
      this.serializeOptionalJsonField(dto.settings) ?? existing.settings;

    this.validateChannelFields({
      type: nextType,
      key: nextKey,
      baseUrl: nextBaseUrl,
      other: nextOther,
      models: nextModels,
      settingStr: nextSetting,
      settingsStr: nextSettings,
      isAdd: false,
    });

    const nextChannelInfo = normalizeChannelInfo({
      ...existing.channelInfo,
      ...(dto.channel_info ?? {}),
    });
    let finalKey = nextKey;
    if (nextChannelInfo.is_multi_key) {
      const parsedKeys = parseChannelKeys(nextKey);
      finalKey = parsedKeys.join('\n');
      nextChannelInfo.multi_key_size = parsedKeys.length;
      if (nextChannelInfo.multi_key_status_list) {
        for (const k of Object.keys(nextChannelInfo.multi_key_status_list)) {
          if (Number(k) >= parsedKeys.length) {
            delete nextChannelInfo.multi_key_status_list[Number(k)];
          }
        }
      }
      if (!nextChannelInfo.multi_key_mode) {
        nextChannelInfo.multi_key_mode = 'random';
      }
    }

    const patch: Partial<NewChannelRow> = {
      type: nextType,
      ...(hasNewKey ? {key: finalKey} : {}),
      openaiOrganization:
        dto.openai_organization !== undefined
          ? (dto.openai_organization ?? '')
          : existing.openaiOrganization,
      testModel:
        dto.test_model !== undefined
          ? (dto.test_model ?? '')
          : existing.testModel,
      status:
        dto.status !== undefined ? Math.trunc(dto.status) : existing.status,
      name: dto.name !== undefined ? dto.name.trim() : existing.name,
      weight:
        dto.weight !== undefined
          ? Math.max(0, Math.trunc(dto.weight))
          : existing.weight,
      baseUrl: nextBaseUrl,
      other: nextOther,
      models: nextModels,
      group: nextGroup,
      modelMapping:
        dto.model_mapping !== undefined
          ? (dto.model_mapping ?? '')
          : existing.modelMapping,
      statusCodeMapping:
        dto.status_code_mapping !== undefined
          ? (dto.status_code_mapping ?? '')
          : existing.statusCodeMapping,
      priority:
        dto.priority !== undefined
          ? Math.trunc(dto.priority)
          : existing.priority,
      autoBan:
        dto.auto_ban !== undefined
          ? Math.trunc(dto.auto_ban)
          : existing.autoBan,
      tag: dto.tag !== undefined ? (dto.tag ?? '') : existing.tag,
      setting: nextSetting,
      paramOverride:
        dto.param_override !== undefined
          ? (dto.param_override ?? '')
          : existing.paramOverride,
      headerOverride:
        dto.header_override !== undefined
          ? (dto.header_override ?? '')
          : existing.headerOverride,
      remark: dto.remark !== undefined ? (dto.remark ?? '') : existing.remark,
      channelInfo: nextChannelInfo,
      settings: nextSettings,
    };

    const updated = await updateChannelById(this.db, id, patch);
    if (!updated) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    await replaceChannelAbilities(this.db, updated);
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    if (
      existing.status === CHANNEL_STATUS_ENABLED &&
      updated.status !== CHANNEL_STATUS_ENABLED
    ) {
      this.channelCache.notifyChannelClosed(id, 'channel disabled');
    }
    return this.formatChannelVo(updated);
  }

  /** `POST /api/channel/:id/status` — updates a single channel's status + `abilities.enabled`. */
  async updateChannelStatusSingle(id: number, status: number): Promise<void> {
    if (
      status !== CHANNEL_STATUS_ENABLED &&
      status !== CHANNEL_STATUS_MANUALLY_DISABLED
    ) {
      throw new ResponseError({
        message: createMessage('Invalid status parameter'),
      });
    }
    const updated = await updateChannelById(this.db, id, {status});
    if (!updated) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    await updateAbilityStatus(this.db, id, status === CHANNEL_STATUS_ENABLED);
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    if (status !== CHANNEL_STATUS_ENABLED) {
      this.channelCache.notifyChannelClosed(id, 'channel disabled');
    }
  }

  /** `POST /api/channel/status/batch` — updates status across multiple channels in one transaction. */
  async batchUpdateChannelStatus(
    ids: readonly number[],
    status: number,
  ): Promise<number> {
    const cleanIds = Array.from(
      new Set(ids.filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (cleanIds.length === 0) {
      throw new ResponseError({
        message: createMessage('No channel IDs provided'),
      });
    }
    if (
      status !== CHANNEL_STATUS_ENABLED &&
      status !== CHANNEL_STATUS_MANUALLY_DISABLED
    ) {
      throw new ResponseError({
        message: createMessage('Invalid status parameter'),
      });
    }
    let affected = 0;
    await this.db.transaction(async (tx) => {
      affected = await updateChannelsStatusBatch(tx, cleanIds, status);
      await updateAbilityStatusBatch(
        tx,
        cleanIds,
        status === CHANNEL_STATUS_ENABLED,
      );
    });
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    if (status !== CHANNEL_STATUS_ENABLED) {
      for (const id of cleanIds) {
        this.channelCache.notifyChannelClosed(id, 'channel disabled');
      }
    }
    return affected;
  }

  /** `DELETE /api/channel/:id` — deletes a single channel and its abilities. */
  async deleteChannel(id: number): Promise<void> {
    const deleted = await deleteChannelById(this.db, id);
    if (!deleted) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    await deleteChannelAbilities(this.db, id);
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    this.channelCache.notifyChannelClosed(id, 'channel deleted');
  }

  /** `POST /api/channel/batch` — deletes multiple channels and their abilities inside one transaction (`ROADMAP.md:140`). */
  async deleteChannelsBatch(ids: readonly number[]): Promise<number> {
    const cleanIds = Array.from(
      new Set(ids.filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (cleanIds.length === 0) {
      throw new ResponseError({
        message: createMessage('No channel IDs provided'),
      });
    }
    let deletedCount = 0;
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < cleanIds.length; i += 200) {
        const chunk = cleanIds.slice(i, i + 200);
        const deletedIds = await deleteChannelsByIds(tx, chunk);
        deletedCount += deletedIds.length;
        await deleteChannelAbilitiesBatch(tx, chunk);
      }
    });
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    for (const id of cleanIds) {
      this.channelCache.notifyChannelClosed(id, 'channel deleted');
    }
    return deletedCount;
  }

  /** `DELETE /api/channel/disabled` — deletes all disabled channels (`status IN (2, 3)`) and their abilities. */
  async removeDisabledChannels(): Promise<number> {
    let deletedCount = 0;
    let allDeletedIds: number[] = [];
    await this.db.transaction(async (tx) => {
      const deletedIds = await deleteDisabledChannels(tx);
      allDeletedIds = deletedIds;
      deletedCount = deletedIds.length;
      if (deletedIds.length > 0) {
        await deleteChannelAbilitiesBatch(tx, deletedIds);
      }
    });
    if (deletedCount > 0) {
      this.channelCache.bumpSyncTopicChannels();
      await this.channelCache.initChannelCache();
      for (const id of allDeletedIds) {
        this.channelCache.notifyChannelClosed(id, 'channel deleted');
      }
    }
    return deletedCount;
  }

  /** `POST /api/channel/copy/:id` — duplicates a channel (`suffix`, `reset_balance`). */
  async copyChannel(
    id: number,
    suffix = '_copy',
    resetBalance = true,
  ): Promise<{id: number}> {
    const origin = await findChannelById(this.db, id, true);
    if (!origin) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    const now = this.nowSeconds();
    const cloned = await insertChannel(this.db, {
      type: origin.type,
      key: origin.key,
      openaiOrganization: origin.openaiOrganization,
      testModel: origin.testModel,
      status: origin.status,
      name: `${origin.name}${suffix}`,
      weight: origin.weight,
      createdTime: now,
      testTime: 0,
      responseTime: 0,
      baseUrl: origin.baseUrl,
      other: origin.other,
      balance: resetBalance ? 0 : origin.balance,
      balanceUpdatedTime: resetBalance ? 0 : origin.balanceUpdatedTime,
      models: origin.models,
      group: origin.group,
      usedQuota: resetBalance ? 0 : origin.usedQuota,
      modelMapping: origin.modelMapping,
      statusCodeMapping: origin.statusCodeMapping,
      priority: origin.priority,
      autoBan: origin.autoBan,
      otherInfo: origin.otherInfo,
      tag: origin.tag,
      setting: origin.setting,
      paramOverride: origin.paramOverride,
      headerOverride: origin.headerOverride,
      remark: origin.remark,
      channelInfo: normalizeChannelInfo(origin.channelInfo),
      settings: origin.settings,
    });
    await insertChannelAbilities(this.db, cloned);
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    return {id: cloned.id};
  }

  /** `POST /api/channel/multi_key/manage` — inspects, enables, disables, or deletes individual multi-keys. */
  async manageMultiKeys(dto: {
    channel_id: number;
    action: string;
    key_index?: number;
    page?: number;
    page_size?: number;
    status?: number;
  }): Promise<Record<string, unknown> | null> {
    return this.channelCache.withChannelPollingLock(
      dto.channel_id,
      async () => {
        const channel = await findChannelById(this.db, dto.channel_id, true);
        if (!channel) {
          throw new ResponseError({
            message: createMessage('Channel does not exist'),
          });
        }
        const info = normalizeChannelInfo(channel.channelInfo);
        if (!info.is_multi_key) {
          throw new ResponseError({
            message: createMessage('This channel is not in multi-key mode'),
          });
        }
        const keys = parseChannelKeys(channel.key);
        info.multi_key_size = keys.length;
        const statusMap: Record<number, number> = {
          ...(info.multi_key_status_list ?? {}),
        };
        const timeMap: Record<number, number> = {
          ...(info.multi_key_disabled_time ?? {}),
        };
        const reasonMap: Record<number, string> = {
          ...(info.multi_key_disabled_reason ?? {}),
        };

        const hasEnabledKey = (
          keyList: readonly string[],
          sMap: Readonly<Record<number, number>>,
        ): boolean =>
          keyList.some(
            (_, idx) =>
              (sMap[idx] ?? CHANNEL_STATUS_ENABLED) === CHANNEL_STATUS_ENABLED,
          );

        const syncWholeChannelStatus = (
          keyList: readonly string[],
          sMap: Readonly<Record<number, number>>,
        ): {nextStatus: number; nextOtherInfo: string} => {
          const otherInfo = parseChannelOtherInfo(channel.otherInfo);
          const now = this.nowSeconds();
          let nextStatus = channel.status;
          if (!hasEnabledKey(keyList, sMap)) {
            if (nextStatus === CHANNEL_STATUS_ENABLED) {
              nextStatus = CHANNEL_STATUS_MANUALLY_DISABLED;
              otherInfo.status_reason = CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED;
              otherInfo.status_time = now;
            }
          } else if (
            (nextStatus === CHANNEL_STATUS_MANUALLY_DISABLED ||
              nextStatus === CHANNEL_STATUS_AUTO_DISABLED) &&
            otherInfo.status_reason === CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED
          ) {
            nextStatus = CHANNEL_STATUS_ENABLED;
            otherInfo.status_reason = '';
            otherInfo.status_time = now;
          }
          return {nextStatus, nextOtherInfo: JSON.stringify(otherInfo)};
        };

        switch (dto.action) {
          case 'get_key_status': {
            const page = Math.max(1, Math.trunc(dto.page ?? 1));
            const pageSize = Math.max(1, Math.trunc(dto.page_size ?? 50));
            let enabledCount = 0;
            let manualDisabledCount = 0;
            let autoDisabledCount = 0;

            const allItems = keys.map((k, idx) => {
              const st = statusMap[idx] ?? CHANNEL_STATUS_ENABLED;
              if (st === CHANNEL_STATUS_ENABLED) {
                enabledCount += 1;
              } else if (st === CHANNEL_STATUS_MANUALLY_DISABLED) {
                manualDisabledCount += 1;
              } else if (st === CHANNEL_STATUS_AUTO_DISABLED) {
                autoDisabledCount += 1;
              }
              const preview = k.length > 10 ? `${k.slice(0, 10)}...` : k;
              return {
                index: idx,
                status: st,
                ...(st !== CHANNEL_STATUS_ENABLED && timeMap[idx]
                  ? {disabled_time: timeMap[idx]}
                  : {}),
                ...(st !== CHANNEL_STATUS_ENABLED && reasonMap[idx]
                  ? {reason: reasonMap[idx]}
                  : {}),
                key_preview: preview,
              };
            });

            const filtered =
              dto.status !== undefined
                ? allItems.filter((item) => item.status === dto.status)
                : allItems;
            const total = filtered.length;
            const totalPages = Math.max(1, Math.ceil(total / pageSize));
            const clampedPage = Math.min(page, totalPages);
            const start = (clampedPage - 1) * pageSize;
            return {
              keys: filtered.slice(start, start + pageSize),
              total,
              page: clampedPage,
              page_size: pageSize,
              total_pages: totalPages,
              enabled_count: enabledCount,
              manual_disabled_count: manualDisabledCount,
              auto_disabled_count: autoDisabledCount,
            };
          }

          case 'disable_key': {
            const idx = dto.key_index;
            if (idx === undefined || idx < 0 || idx >= keys.length) {
              throw new ResponseError({
                message: createMessage('Key index out of range'),
              });
            }
            statusMap[idx] = CHANNEL_STATUS_MANUALLY_DISABLED;
            info.multi_key_status_list = statusMap;
            const {nextStatus, nextOtherInfo} = syncWholeChannelStatus(
              keys,
              statusMap,
            );
            await updateChannelById(this.db, channel.id, {
              status: nextStatus,
              channelInfo: info,
              otherInfo: nextOtherInfo,
            });
            if (nextStatus !== channel.status) {
              await updateAbilityStatus(
                this.db,
                channel.id,
                nextStatus === CHANNEL_STATUS_ENABLED,
              );
              if (nextStatus !== CHANNEL_STATUS_ENABLED) {
                this.channelCache.notifyChannelClosed(
                  channel.id,
                  'all keys disabled',
                );
              }
            }
            this.channelCache.bumpSyncTopicChannels();
            await this.channelCache.initChannelCache();
            return null;
          }

          case 'enable_key': {
            const idx = dto.key_index;
            if (idx === undefined || idx < 0 || idx >= keys.length) {
              throw new ResponseError({
                message: createMessage('Key index out of range'),
              });
            }
            delete statusMap[idx];
            delete timeMap[idx];
            delete reasonMap[idx];
            info.multi_key_status_list = statusMap;
            info.multi_key_disabled_time = timeMap;
            info.multi_key_disabled_reason = reasonMap;
            const {nextStatus, nextOtherInfo} = syncWholeChannelStatus(
              keys,
              statusMap,
            );
            await updateChannelById(this.db, channel.id, {
              status: nextStatus,
              channelInfo: info,
              otherInfo: nextOtherInfo,
            });
            if (nextStatus !== channel.status) {
              await updateAbilityStatus(
                this.db,
                channel.id,
                nextStatus === CHANNEL_STATUS_ENABLED,
              );
              if (nextStatus !== CHANNEL_STATUS_ENABLED) {
                this.channelCache.notifyChannelClosed(
                  channel.id,
                  'all keys disabled',
                );
              }
            }
            this.channelCache.bumpSyncTopicChannels();
            await this.channelCache.initChannelCache();
            return null;
          }

          case 'enable_all_keys': {
            info.multi_key_status_list = {};
            info.multi_key_disabled_time = {};
            info.multi_key_disabled_reason = {};
            const {nextStatus, nextOtherInfo} = syncWholeChannelStatus(
              keys,
              {},
            );
            await updateChannelById(this.db, channel.id, {
              status: nextStatus,
              channelInfo: info,
              otherInfo: nextOtherInfo,
            });
            if (nextStatus !== channel.status) {
              await updateAbilityStatus(
                this.db,
                channel.id,
                nextStatus === CHANNEL_STATUS_ENABLED,
              );
              if (nextStatus !== CHANNEL_STATUS_ENABLED) {
                this.channelCache.notifyChannelClosed(
                  channel.id,
                  'all keys disabled',
                );
              }
            }
            this.channelCache.bumpSyncTopicChannels();
            await this.channelCache.initChannelCache();
            return null;
          }

          case 'disable_all_keys': {
            let disabledCount = 0;
            for (let i = 0; i < keys.length; i++) {
              if (
                (statusMap[i] ?? CHANNEL_STATUS_ENABLED) ===
                CHANNEL_STATUS_ENABLED
              ) {
                statusMap[i] = CHANNEL_STATUS_MANUALLY_DISABLED;
                disabledCount += 1;
              }
            }
            if (disabledCount === 0) {
              throw new ResponseError({
                message: createMessage('No keys to disable'),
              });
            }
            info.multi_key_status_list = statusMap;
            const {nextStatus, nextOtherInfo} = syncWholeChannelStatus(
              keys,
              statusMap,
            );
            await updateChannelById(this.db, channel.id, {
              status: nextStatus,
              channelInfo: info,
              otherInfo: nextOtherInfo,
            });
            if (nextStatus !== channel.status) {
              await updateAbilityStatus(
                this.db,
                channel.id,
                nextStatus === CHANNEL_STATUS_ENABLED,
              );
              if (nextStatus !== CHANNEL_STATUS_ENABLED) {
                this.channelCache.notifyChannelClosed(
                  channel.id,
                  'all keys disabled',
                );
              }
            }
            this.channelCache.bumpSyncTopicChannels();
            await this.channelCache.initChannelCache();
            return null;
          }

          case 'delete_key': {
            const idx = dto.key_index;
            if (idx === undefined || idx < 0 || idx >= keys.length) {
              throw new ResponseError({
                message: createMessage('Key index out of range'),
              });
            }
            if (keys.length <= 1) {
              throw new ResponseError({
                message: createMessage('Cannot delete the last key'),
              });
            }
            const remainingKeys: string[] = [];
            const nextStatusList: Record<number, number> = {};
            const nextTimeList: Record<number, number> = {};
            const nextReasonList: Record<number, string> = {};
            let newIdx = 0;
            for (let i = 0; i < keys.length; i++) {
              if (i === idx) {
                continue;
              }
              remainingKeys.push(keys[i]);
              const st = statusMap[i] ?? CHANNEL_STATUS_ENABLED;
              if (st !== CHANNEL_STATUS_ENABLED) {
                nextStatusList[newIdx] = st;
                if (timeMap[i]) {
                  nextTimeList[newIdx] = timeMap[i];
                }
                if (reasonMap[i]) {
                  nextReasonList[newIdx] = reasonMap[i];
                }
              }
              newIdx += 1;
            }
            info.multi_key_size = remainingKeys.length;
            info.multi_key_status_list = nextStatusList;
            info.multi_key_disabled_time = nextTimeList;
            info.multi_key_disabled_reason = nextReasonList;
            const {nextStatus, nextOtherInfo} = syncWholeChannelStatus(
              remainingKeys,
              nextStatusList,
            );
            await updateChannelById(this.db, channel.id, {
              key: remainingKeys.join('\n'),
              status: nextStatus,
              channelInfo: info,
              otherInfo: nextOtherInfo,
            });
            if (nextStatus !== channel.status) {
              await updateAbilityStatus(
                this.db,
                channel.id,
                nextStatus === CHANNEL_STATUS_ENABLED,
              );
              if (nextStatus !== CHANNEL_STATUS_ENABLED) {
                this.channelCache.notifyChannelClosed(
                  channel.id,
                  'all keys disabled',
                );
              }
            }
            this.channelCache.bumpSyncTopicChannels();
            await this.channelCache.initChannelCache();
            return null;
          }

          case 'delete_disabled_keys': {
            const remainingKeys: string[] = [];
            const nextStatusList: Record<number, number> = {};
            const nextTimeList: Record<number, number> = {};
            const nextReasonList: Record<number, string> = {};
            let deletedCount = 0;
            let newIdx = 0;
            for (let i = 0; i < keys.length; i++) {
              const st = statusMap[i] ?? CHANNEL_STATUS_ENABLED;
              if (st === CHANNEL_STATUS_AUTO_DISABLED) {
                deletedCount += 1;
                continue;
              }
              remainingKeys.push(keys[i]);
              if (st !== CHANNEL_STATUS_ENABLED) {
                nextStatusList[newIdx] = st;
                if (timeMap[i]) {
                  nextTimeList[newIdx] = timeMap[i];
                }
                if (reasonMap[i]) {
                  nextReasonList[newIdx] = reasonMap[i];
                }
              }
              newIdx += 1;
            }
            if (deletedCount === 0) {
              throw new ResponseError({
                message: createMessage('No auto-disabled keys to delete'),
              });
            }
            if (remainingKeys.length === 0) {
              throw new ResponseError({
                message: createMessage('Cannot delete the last key'),
              });
            }
            info.multi_key_size = remainingKeys.length;
            info.multi_key_status_list = nextStatusList;
            info.multi_key_disabled_time = nextTimeList;
            info.multi_key_disabled_reason = nextReasonList;
            const {nextStatus, nextOtherInfo} = syncWholeChannelStatus(
              remainingKeys,
              nextStatusList,
            );
            await updateChannelById(this.db, channel.id, {
              key: remainingKeys.join('\n'),
              status: nextStatus,
              channelInfo: info,
              otherInfo: nextOtherInfo,
            });
            if (nextStatus !== channel.status) {
              await updateAbilityStatus(
                this.db,
                channel.id,
                nextStatus === CHANNEL_STATUS_ENABLED,
              );
              if (nextStatus !== CHANNEL_STATUS_ENABLED) {
                this.channelCache.notifyChannelClosed(
                  channel.id,
                  'all keys disabled',
                );
              }
            }
            this.channelCache.bumpSyncTopicChannels();
            await this.channelCache.initChannelCache();
            return {deleted: deletedCount};
          }

          default:
            throw new ResponseError({
              message: createMessage('Unsupported operation'),
            });
        }
      },
    );
  }

  /** `POST /api/channel/tag/enabled` & `POST /api/channel/tag/disabled`. */
  async setChannelsStatusByTag(tag: string, enabled: boolean): Promise<void> {
    const trimmed = tag.trim();
    if (!trimmed) {
      throw new ResponseError({message: createMessage('Tag cannot be empty')});
    }
    const nextStatus = enabled
      ? CHANNEL_STATUS_ENABLED
      : CHANNEL_STATUS_MANUALLY_DISABLED;
    const affectedByTag = !enabled
      ? await this.db
          .select({id: channels.id})
          .from(channels)
          .where(eq(channels.tag, trimmed))
      : [];
    await this.db
      .update(channels)
      .set({status: nextStatus})
      .where(eq(channels.tag, trimmed));
    await updateAbilityStatusByTag(this.db, trimmed, enabled);
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
    if (!enabled) {
      for (const row of affectedByTag) {
        this.channelCache.notifyChannelClosed(row.id, 'channel tag disabled');
      }
    }
  }

  /** `POST /api/channel/tag` (replaces `PUT /api/channel/tag` per Cross-Phase Rule 6). */
  async editChannelsByTag(dto: {
    tag: string;
    new_tag?: string | null;
    model_mapping?: string | null;
    models?: string | null;
    group?: string | null;
    groups?: string[];
    priority?: number | null;
    weight?: number | null;
    param_override?: string | null;
    header_override?: string | null;
  }): Promise<void> {
    const tag = (dto.tag ?? '').trim();
    if (!tag) {
      throw new ResponseError({message: createMessage('Tag cannot be empty')});
    }
    const patch: Partial<NewChannelRow> = {};
    let shouldRebuildAbilities = false;
    let targetTag = tag;

    if (
      dto.new_tag !== undefined &&
      dto.new_tag !== null &&
      dto.new_tag !== tag
    ) {
      patch.tag = dto.new_tag;
      targetTag = dto.new_tag;
    }
    if (dto.model_mapping !== undefined) {
      patch.modelMapping = dto.model_mapping ?? '';
    }
    if (dto.models !== undefined && dto.models !== null && dto.models !== '') {
      patch.models = parseChannelModels(dto.models).join(',');
      shouldRebuildAbilities = true;
    }
    const groupValue =
      Array.isArray(dto.groups) && dto.groups.length > 0
        ? dto.groups.join(',')
        : dto.group;
    if (groupValue !== undefined && groupValue !== null && groupValue !== '') {
      patch.group = groupValue;
      shouldRebuildAbilities = true;
    }
    if (dto.priority !== undefined && dto.priority !== null) {
      patch.priority = Math.trunc(dto.priority);
    }
    if (dto.weight !== undefined && dto.weight !== null) {
      patch.weight = Math.max(0, Math.trunc(dto.weight));
    }
    if (dto.param_override !== undefined) {
      patch.paramOverride = dto.param_override ?? '';
    }
    if (dto.header_override !== undefined) {
      patch.headerOverride = dto.header_override ?? '';
    }

    if (Object.keys(patch).length > 0) {
      await this.db.update(channels).set(patch).where(eq(channels.tag, tag));
    }

    if (shouldRebuildAbilities) {
      const affectedChannels = await findChannelsByTag(
        this.db,
        targetTag,
        false,
      );
      for (const ch of affectedChannels) {
        await replaceChannelAbilities(this.db, ch);
      }
    } else {
      await updateAbilityByTag(this.db, tag, {
        newTag: patch.tag,
        priority: patch.priority ?? undefined,
        weight: patch.weight ?? undefined,
      });
    }

    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
  }

  /** `POST /api/channel/batch/tag` — sets `tag` across `ids` and updates their `abilities`. */
  async batchSetTag(ids: readonly number[], tag: string): Promise<void> {
    const cleanIds = Array.from(
      new Set(ids.filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (cleanIds.length === 0) {
      throw new ResponseError({
        message: createMessage('No channel IDs provided'),
      });
    }
    const updatedRows = await batchSetChannelsTag(
      this.db,
      cleanIds,
      tag.trim(),
    );
    for (const row of updatedRows) {
      await replaceChannelAbilities(this.db, row);
    }
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();
  }

  /** `GET /api/channel/tag/models?tag=` — returns comma-joined union of models across channels with `tag`. */
  async getModelsByTag(tag: string): Promise<string> {
    const rows = await findChannelsByTag(this.db, tag.trim(), false);
    const seen = new Set<string>();
    const modelsList: string[] = [];
    for (const row of rows) {
      for (const m of parseChannelModels(row.models)) {
        if (!seen.has(m)) {
          seen.add(m);
          modelsList.push(m);
        }
      }
    }
    return modelsList.join(',');
  }

  private async requestUpstreamModelIds(params: {
    type: number;
    baseUrl: string;
    key: string;
    headerOverride?: string | null;
  }): Promise<string[]> {
    const base = resolveChannelBaseUrl({
      type: params.type,
      baseUrl: params.baseUrl,
    }).replace(/\/+$/, '');
    if (!base) {
      throw new Error('Upstream base URL is empty');
    }

    const firstKey = parseChannelKeys(params.key)[0] ?? params.key.trim();
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    let url = `${base}/v1/models`;
    if (params.type === ChannelType.Anthropic) {
      headers['x-api-key'] = firstKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (params.type === ChannelType.Gemini) {
      url = `${base}/v1beta/models`;
      headers['x-goog-api-key'] = firstKey;
    } else if (params.type === ChannelType.Ollama) {
      url = `${base}/api/tags`;
      if (firstKey) {
        headers.Authorization = `Bearer ${firstKey}`;
      }
    } else if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }

    if (params.headerOverride && params.headerOverride.trim() !== '') {
      try {
        const overrides = JSON.parse(params.headerOverride) as unknown;
        if (
          overrides &&
          typeof overrides === 'object' &&
          !Array.isArray(overrides)
        ) {
          for (const [k, v] of Object.entries(overrides)) {
            if (typeof v === 'string') {
              headers[k] = v.replaceAll('{api_key}', firstKey);
            }
          }
        }
      } catch {
        // Ignore malformed header override during discovery.
      }
    }

    let response: Response | undefined;
    let fetchErrorMessage: string | undefined;
    try {
      response = await this.fetchFn(url, {method: 'GET', headers});
    } catch (err) {
      fetchErrorMessage = scrubSecretFromErrorMessage(
        err instanceof Error ? err.message : String(err),
        params.key,
      );
    }
    if (!response) {
      throw new Error(fetchErrorMessage ?? 'upstream request failed');
    }

    if (!response.ok) {
      throw new Error(`upstream HTTP ${response.status}`);
    }

    const body = (await response.json()) as Record<string, unknown>;
    const rawItems = Array.isArray(body.data)
      ? body.data
      : Array.isArray(body.models)
        ? body.models
        : [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of rawItems) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const rec = entry as Record<string, unknown>;
      let id =
        typeof rec.id === 'string'
          ? rec.id.trim()
          : typeof rec.name === 'string'
            ? rec.name.trim()
            : '';
      if (params.type === ChannelType.Gemini && id.startsWith('models/')) {
        id = id.slice(7);
      }
      if (id !== '' && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    if (ids.length === 0) {
      throw new Error('Upstream models response contains no valid model IDs');
    }
    return ids;
  }

  /** `GET /api/channel/fetch_models/:id` — discovers upstream model IDs for a saved channel. */
  async fetchUpstreamModelsForChannel(id: number): Promise<string[]> {
    const channel = await findChannelById(this.db, id, true);
    if (!channel) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    try {
      return await this.requestUpstreamModelIds({
        type: channel.type,
        baseUrl: channel.baseUrl ?? '',
        key: channel.key,
        headerOverride: channel.headerOverride,
      });
    } catch (err) {
      throw new ResponseError({
        message: createMessage('Failed to fetch models: {{error}}', {
          error: err instanceof Error ? err.message : String(err),
        }),
      });
    }
  }

  /** `POST /api/channel/fetch_models` — discovers upstream model IDs for unsaved form credentials. */
  async fetchAdhocModels(dto: {
    base_url?: string;
    type?: number;
    key?: string;
    header_override?: string;
  }): Promise<string[]> {
    try {
      return await this.requestUpstreamModelIds({
        type: dto.type ?? ChannelType.OpenAI,
        baseUrl: dto.base_url ?? '',
        key: dto.key ?? '',
        headerOverride: dto.header_override,
      });
    } catch (err) {
      throw new ResponseError({
        message: createMessage('Failed to fetch models: {{error}}', {
          error: err instanceof Error ? err.message : String(err),
        }),
      });
    }
  }

  /** `POST /api/channel/upstream_updates/detect` — detects added/removed upstream models for one channel. */
  async detectUpstreamModelUpdates(
    id: number,
  ): Promise<Record<string, unknown>> {
    const channel = await findChannelById(this.db, id, true);
    if (!channel) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    const otherSettings = parseChannelOtherSettings(channel.settings);
    const upstreamModels = await this.fetchUpstreamModelsForChannel(id);
    const {pendingAddModels, pendingRemoveModels} =
      collectPendingUpstreamModelChanges({
        localModels: parseChannelModels(channel.models),
        upstreamModels,
        ignoredModels: otherSettings.upstream_model_update_ignored_models,
        modelMapping: parseChannelModelMapping(channel.modelMapping),
      });

    const now = this.nowSeconds();
    let finalPendingAdd = pendingAddModels;
    let autoAddedCount = 0;
    let nextModelsStr = channel.models;

    if (
      otherSettings.upstream_model_update_auto_add &&
      pendingAddModels.length > 0
    ) {
      const merged = applySelectedModelChanges(
        parseChannelModels(channel.models),
        pendingAddModels,
        [],
      );
      nextModelsStr = merged.join(',');
      autoAddedCount = pendingAddModels.length;
      finalPendingAdd = [];
    }

    otherSettings.upstream_model_update_last_check_time = now;
    otherSettings.upstream_model_update_pending_add_models = finalPendingAdd;
    otherSettings.upstream_model_update_pending_remove_models =
      pendingRemoveModels;

    const updated = await updateChannelById(this.db, channel.id, {
      models: nextModelsStr,
      settings: JSON.stringify(otherSettings),
    });
    if (updated && autoAddedCount > 0) {
      await replaceChannelAbilities(this.db, updated);
      this.channelCache.bumpSyncTopicChannels();
      await this.channelCache.initChannelCache();
    }

    return {
      channel_id: channel.id,
      channel_name: channel.name,
      add_models: finalPendingAdd,
      remove_models: pendingRemoveModels,
      last_check_time: now,
      auto_added_models: autoAddedCount,
    };
  }

  /** `POST /api/channel/upstream_updates/detect_all` — runs upstream update detection on check-enabled channels. */
  async detectAllUpstreamModelUpdates(): Promise<{
    items: Record<string, unknown>[];
    failed_channel_ids: number[];
  }> {
    const all = await findAllChannels(this.db);
    const items: Record<string, unknown>[] = [];
    const failedIds: number[] = [];

    for (const ch of all) {
      if (ch.status !== CHANNEL_STATUS_ENABLED) {
        continue;
      }
      const otherSettings = parseChannelOtherSettings(ch.settings);
      if (!otherSettings.upstream_model_update_check_enabled) {
        continue;
      }
      try {
        const res = await this.detectUpstreamModelUpdates(ch.id);
        items.push(res);
      } catch {
        failedIds.push(ch.id);
      }
    }
    return {items, failed_channel_ids: failedIds};
  }

  /** `POST /api/channel/upstream_updates/apply` — applies selected additions, removals, and ignores to a channel. */
  async applyUpstreamModelUpdates(dto: {
    id: number;
    add_models?: string[];
    remove_models?: string[];
    ignore_models?: string[];
  }): Promise<Record<string, unknown>> {
    const channel = await findChannelById(this.db, dto.id, true);
    if (!channel) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    const originModels = parseChannelModels(channel.models);
    const addModels = dto.add_models ?? [];
    const removeModels = dto.remove_models ?? [];
    const ignoreModels = dto.ignore_models ?? [];

    const nextModels = applySelectedModelChanges(
      originModels,
      addModels,
      removeModels,
    );
    const otherSettings = parseChannelOtherSettings(channel.settings);
    const nextIgnored = Array.from(
      new Set([
        ...(otherSettings.upstream_model_update_ignored_models ?? []),
        ...ignoreModels.map((m) => m.trim()).filter((m) => m !== ''),
      ]),
    );
    const handledAddSet = new Set([...addModels, ...ignoreModels]);
    const handledRemoveSet = new Set(removeModels);

    otherSettings.upstream_model_update_ignored_models = nextIgnored;
    otherSettings.upstream_model_update_pending_add_models = (
      otherSettings.upstream_model_update_pending_add_models ?? []
    ).filter((m) => !handledAddSet.has(m));
    otherSettings.upstream_model_update_pending_remove_models = (
      otherSettings.upstream_model_update_pending_remove_models ?? []
    ).filter((m) => !handledRemoveSet.has(m));

    const updated = await updateChannelById(this.db, channel.id, {
      models: nextModels.join(','),
      settings: JSON.stringify(otherSettings),
    });
    if (updated) {
      await replaceChannelAbilities(this.db, updated);
      this.channelCache.bumpSyncTopicChannels();
      await this.channelCache.initChannelCache();
    }

    return {
      channel_id: channel.id,
      channel_name: channel.name,
      models: nextModels,
      pending_add_models:
        otherSettings.upstream_model_update_pending_add_models,
      pending_remove_models:
        otherSettings.upstream_model_update_pending_remove_models,
    };
  }

  /** `POST /api/channel/upstream_updates/apply_all` — applies all pending upstream additions & removals. */
  async applyAllUpstreamModelUpdates(): Promise<Record<string, unknown>[]> {
    const all = await findAllChannels(this.db);
    const results: Record<string, unknown>[] = [];
    for (const ch of all) {
      const otherSettings = parseChannelOtherSettings(ch.settings);
      const pendingAdd =
        otherSettings.upstream_model_update_pending_add_models ?? [];
      const pendingRemove =
        otherSettings.upstream_model_update_pending_remove_models ?? [];
      if (pendingAdd.length === 0 && pendingRemove.length === 0) {
        continue;
      }
      const applied = await this.applyUpstreamModelUpdates({
        id: ch.id,
        add_models: pendingAdd,
        remove_models: pendingRemove,
      });
      results.push({
        channel_id: ch.id,
        channel_name: ch.name,
        added_models: pendingAdd,
        removed_models: pendingRemove,
        remaining_models: applied.pending_add_models,
        remaining_remove_models: applied.pending_remove_models,
      });
    }
    return results;
  }

  /** `GET /api/channel/test/:id` — executes a single-channel connectivity probe and records `response_time`. */
  async testSingleChannel(
    id: number,
    modelOverride?: string,
  ): Promise<{
    success: boolean;
    message: string;
    time: number;
    model: string;
  }> {
    const channel = await findChannelById(this.db, id, true);
    if (!channel) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    const configuredModels = parseChannelModels(channel.models);
    const targetModel =
      (modelOverride ?? '').trim() ||
      (channel.testModel ?? '').trim() ||
      configuredModels[0] ||
      'gpt-4o-mini';

    const base = resolveChannelBaseUrl(channel).replace(/\/+$/, '');
    if (!base) {
      return {
        success: false,
        message: 'Upstream base URL is empty',
        time: 0,
        model: targetModel,
      };
    }

    const firstKey = parseChannelKeys(channel.key)[0] ?? channel.key.trim();
    const startedAt = performance.now();
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      let url = `${base}/v1/chat/completions`;
      let body: Record<string, unknown> = {
        model: targetModel,
        messages: [{role: 'user', content: 'hi'}],
        max_tokens: 1,
      };

      if (channel.type === ChannelType.Anthropic) {
        url = `${base}/v1/messages`;
        headers['x-api-key'] = firstKey;
        headers['anthropic-version'] = '2023-06-01';
      } else if (channel.type === ChannelType.Gemini) {
        url = `${base}/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`;
        headers['x-goog-api-key'] = firstKey;
        body = {contents: [{parts: [{text: 'hi'}]}]};
      } else {
        headers.Authorization = `Bearer ${firstKey}`;
      }

      const resp = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const elapsedMs = Math.max(
        1,
        Math.trunc(performance.now() - startedAt + 0.5),
      );
      const now = this.nowSeconds();
      await updateChannelById(this.db, channel.id, {
        testTime: now,
        responseTime: elapsedMs,
      });

      if (!resp.ok) {
        const autoDisableOn = this.optionCenter.getBool(
          'AutomaticDisableChannelEnabled',
          false,
        );
        if (
          autoDisableOn &&
          (channel.autoBan ?? 1) === 1 &&
          resp.status === 401
        ) {
          await this.channelCache.updateChannelOrKeyStatus({
            channelId: channel.id,
            usingKey: channel.channelInfo.is_multi_key ? firstKey : '',
            status: CHANNEL_STATUS_AUTO_DISABLED,
            reason: `Upstream returned HTTP ${resp.status}`,
          });
        }
        return {
          success: false,
          message: `Upstream returned HTTP ${resp.status}`,
          time: elapsedMs / 1000,
          model: targetModel,
        };
      }

      const autoEnableOn = this.optionCenter.getBool(
        'AutomaticEnableChannelEnabled',
        false,
      );
      if (autoEnableOn && channel.status === CHANNEL_STATUS_AUTO_DISABLED) {
        await this.channelCache.updateChannelOrKeyStatus({
          channelId: channel.id,
          usingKey: channel.channelInfo.is_multi_key ? firstKey : '',
          status: CHANNEL_STATUS_ENABLED,
          reason: '',
        });
      }
      return {
        success: true,
        message: '',
        time: elapsedMs / 1000,
        model: targetModel,
      };
    } catch (err) {
      const elapsedMs = Math.max(
        1,
        Math.trunc(performance.now() - startedAt + 0.5),
      );
      const safeMsg = scrubSecretFromErrorMessage(
        err instanceof Error ? err.message : String(err),
        channel.key,
      );
      return {
        success: false,
        message: safeMsg,
        time: elapsedMs / 1000,
        model: targetModel,
      };
    }
  }

  // --- Phase 5 Channel Operational Actions: Ollama, Codex OAuth, vLLM, and SGLang ---

  private async loadTypedChannelForOps(
    id: number,
    expectedType: number,
    typeLabel: string,
  ): Promise<{channel: ChannelRow; base: string; firstKey: string}> {
    const channel = await findChannelById(this.db, id, true);
    if (!channel) {
      throw new ResponseError({
        message: createMessage('Channel does not exist'),
      });
    }
    if (channel.type !== expectedType) {
      throw new ResponseError({
        message: createMessage(`Channel is not a ${typeLabel} channel`),
      });
    }
    const base = resolveChannelBaseUrl(channel).replace(/\/+$/, '');
    if (!base) {
      throw new ResponseError({
        message: createMessage(`${typeLabel} channel base URL cannot be empty`),
      });
    }
    const firstKey = parseChannelKeys(channel.key)[0] ?? channel.key.trim();
    return {channel, base, firstKey};
  }

  /** `POST /api/channel/ollama/pull` — pulls a model synchronously on an Ollama channel. */
  async ollamaPullModel(
    id: number,
    modelName: string,
  ): Promise<Record<string, unknown>> {
    const trimmedModel = modelName.trim();
    if (!trimmedModel) {
      throw new ResponseError({
        message: createMessage('Model name is required'),
      });
    }
    const {base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Ollama,
      'Ollama',
    );
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }
    const resp = await this.fetchFn(`${base}/api/pull`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: trimmedModel,
        model: trimmedModel,
        stream: false,
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new ResponseError({
        message: createMessage('Ollama pull failed ({{status}}): {{detail}}', {
          status: resp.status,
          detail: scrubSecretFromErrorMessage(errText, firstKey),
        }),
      });
    }
    const data = (await resp.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return {
      status: typeof data.status === 'string' ? data.status : 'success',
      model: trimmedModel,
      ...data,
    };
  }

  /** `POST /api/channel/ollama/pull/stream` — streams Ollama model pull progress over SSE (never gzipped). */
  async ollamaPullModelStream(
    id: number,
    modelName: string,
    res: ExpressResponse,
  ): Promise<void> {
    const trimmedModel = modelName.trim();
    if (!trimmedModel) {
      throw new ResponseError({
        message: createMessage('Model name is required'),
      });
    }
    const {base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Ollama,
      'Ollama',
    );
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }

    const abortCtrl = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortCtrl.abort();
      }
    });

    const resp = await this.fetchFn(`${base}/api/pull`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: trimmedModel,
        model: trimmedModel,
        stream: true,
      }),
      signal: abortCtrl.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new ResponseError({
        message: createMessage('Ollama pull failed ({{status}}): {{detail}}', {
          status: resp.status,
          detail: scrubSecretFromErrorMessage(errText, firstKey),
        }),
      });
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const reader = resp.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder('utf-8');
      let pending = '';
      try {
        while (true) {
          const {done, value} = await reader.read();
          if (done) {
            pending += decoder.decode();
            if (pending.trim() !== '') {
              const line = pending.trim().startsWith('data:')
                ? pending.trim().slice(5).trim()
                : pending.trim();
              res.write(`data: ${line}\n\n`);
            }
            break;
          }
          pending += decoder.decode(value, {stream: true});
          let idx = pending.indexOf('\n');
          while (idx !== -1) {
            const rawLine = pending.slice(0, idx).trim();
            pending = pending.slice(idx + 1);
            if (rawLine !== '') {
              const payload = rawLine.startsWith('data:')
                ? rawLine.slice(5).trim()
                : rawLine;
              res.write(`data: ${payload}\n\n`);
            }
            idx = pending.indexOf('\n');
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }

    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  /** `POST` / `DELETE /api/channel/ollama/delete` — deletes a model from an Ollama instance. */
  async ollamaDeleteModel(
    id: number,
    modelName: string,
  ): Promise<{deleted: string}> {
    const trimmedModel = modelName.trim();
    if (!trimmedModel) {
      throw new ResponseError({
        message: createMessage('Model name is required'),
      });
    }
    const {base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Ollama,
      'Ollama',
    );
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }
    const resp = await this.fetchFn(`${base}/api/delete`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({name: trimmedModel, model: trimmedModel}),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new ResponseError({
        message: createMessage(
          'Ollama delete failed ({{status}}): {{detail}}',
          {
            status: resp.status,
            detail: scrubSecretFromErrorMessage(errText, firstKey),
          },
        ),
      });
    }
    return {deleted: trimmedModel};
  }

  /** `GET /api/channel/ollama/version/:id` — queries an Ollama channel's upstream daemon version. */
  async getOllamaVersion(id: number): Promise<{version: string}> {
    const {base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Ollama,
      'Ollama',
    );
    const headers: Record<string, string> = {};
    if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }
    const resp = await this.fetchFn(`${base}/api/version`, {
      method: 'GET',
      headers,
    });
    if (!resp.ok) {
      throw new ResponseError({
        message: createMessage('Failed to query Ollama version ({{status}})', {
          status: resp.status,
        }),
      });
    }
    const data = (await resp.json().catch(() => ({}))) as {version?: unknown};
    return {
      version: typeof data.version === 'string' ? data.version : '',
    };
  }

  /** `POST /api/channel/:id/codex/refresh` — refreshes OAuth credentials for a Codex subscription channel. */
  async refreshCodexChannelOAuth(id: number): Promise<Record<string, unknown>> {
    const {channel, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Codex,
      'Codex',
    );
    let currentOAuth;
    try {
      currentOAuth = parseCodexOAuthKey(firstKey || channel.key);
    } catch (err) {
      throw new ResponseError({
        message: createMessage(
          err instanceof Error ? err.message : 'Invalid Codex OAuth key',
        ),
      });
    }

    let refreshed;
    try {
      refreshed = await refreshCodexOAuthToken(currentOAuth, this.fetchFn);
    } catch (err) {
      throw new ResponseError({
        message: createMessage('Codex OAuth refresh failed: {{error}}', {
          error: scrubSecretFromErrorMessage(
            err instanceof Error ? err.message : String(err),
            channel.key,
          ),
        }),
      });
    }

    await updateChannelById(this.db, channel.id, {
      key: JSON.stringify(refreshed),
    });
    this.channelCache.bumpSyncTopicChannels();
    await this.channelCache.initChannelCache();

    return {
      channel_id: channel.id,
      account_id: refreshed.account_id ?? '',
      email: refreshed.email ?? '',
      last_refresh: refreshed.last_refresh ?? '',
      expired: refreshed.expired ?? '',
    };
  }

  /** `GET /api/channel/:id/codex/usage` — fetches Codex WHAM subscription usage & rate-limit windows. */
  async getCodexChannelUsage(id: number): Promise<Record<string, unknown>> {
    const {channel, base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Codex,
      'Codex',
    );
    const oauth = parseCodexOAuthKey(firstKey || channel.key);
    const resp = await this.fetchFn(`${base}/backend-api/wham/usage`, {
      method: 'GET',
      headers: buildCodexWhamHeaders(oauth),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new ResponseError({
        message: createMessage(
          'Codex usage query failed ({{status}}): {{detail}}',
          {
            status: resp.status,
            detail: scrubSecretFromErrorMessage(errText, channel.key),
          },
        ),
      });
    }
    return (await resp.json()) as Record<string, unknown>;
  }

  /** `POST /api/channel/:id/codex/usage/reset` — redeems Codex rate-limit reset credits. */
  async resetCodexChannelUsage(
    id: number,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const {channel, base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.Codex,
      'Codex',
    );
    const oauth = parseCodexOAuthKey(firstKey || channel.key);
    const requestBody = {
      request_id: generateCodexRedeemRequestId(),
      ...(payload ?? {}),
    };
    const resp = await this.fetchFn(
      `${base}/backend-api/wham/rate-limit-reset-credits/consume`,
      {
        method: 'POST',
        headers: {
          ...buildCodexWhamHeaders(oauth),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new ResponseError({
        message: createMessage(
          'Codex usage reset failed ({{status}}): {{detail}}',
          {
            status: resp.status,
            detail: scrubSecretFromErrorMessage(errText, channel.key),
          },
        ),
      });
    }
    const data = (await resp.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return {
      redeemed: true,
      request_id: requestBody.request_id,
      ...data,
    };
  }

  /** `GET /api/channel/:id/vllm/status` — probes health, version, and served models on a vLLM channel. */
  async getVllmChannelStatus(id: number): Promise<Record<string, unknown>> {
    const {base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.VLLM,
      'vLLM',
    );
    const headers: Record<string, string> = {Accept: 'application/json'};
    if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }

    const healthResp = await this.fetchFn(`${base}/health`, {
      method: 'GET',
      headers,
    }).catch(() => null);
    const healthy = Boolean(healthResp?.ok);

    let version = '';
    const verResp = await this.fetchFn(`${base}/version`, {
      method: 'GET',
      headers,
    }).catch(() => null);
    if (verResp?.ok) {
      const verJson = (await verResp.json().catch(() => ({}))) as {
        version?: unknown;
      };
      if (typeof verJson.version === 'string') {
        version = verJson.version;
      }
    }

    const models: string[] = [];
    const modelsResp = await this.fetchFn(`${base}/v1/models`, {
      method: 'GET',
      headers,
    }).catch(() => null);
    if (modelsResp?.ok) {
      const mJson = (await modelsResp.json().catch(() => ({}))) as {
        data?: Array<{id?: unknown}>;
      };
      for (const entry of mJson.data ?? []) {
        if (typeof entry.id === 'string' && entry.id.trim() !== '') {
          models.push(entry.id.trim());
        }
      }
    }

    return {
      healthy,
      status_code: healthResp?.status ?? 0,
      version,
      models,
    };
  }

  /** `GET /api/channel/:id/sglang/status` — probes health, server info, and served models on an SGLang channel. */
  async getSglangChannelStatus(id: number): Promise<Record<string, unknown>> {
    const {base, firstKey} = await this.loadTypedChannelForOps(
      id,
      ChannelType.SGLang,
      'SGLang',
    );
    const headers: Record<string, string> = {Accept: 'application/json'};
    if (firstKey) {
      headers.Authorization = `Bearer ${firstKey}`;
    }

    const healthResp = await this.fetchFn(`${base}/health`, {
      method: 'GET',
      headers,
    }).catch(() => null);
    const healthy = Boolean(healthResp?.ok);

    let serverInfo: Record<string, unknown> = {};
    const infoResp = await this.fetchFn(`${base}/get_server_info`, {
      method: 'GET',
      headers,
    }).catch(() => null);
    if (infoResp?.ok) {
      const parsed = (await infoResp.json().catch(() => ({}))) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        serverInfo = parsed as Record<string, unknown>;
      }
    }

    const models: string[] = [];
    const modelsResp = await this.fetchFn(`${base}/v1/models`, {
      method: 'GET',
      headers,
    }).catch(() => null);
    if (modelsResp?.ok) {
      const mJson = (await modelsResp.json().catch(() => ({}))) as {
        data?: Array<{id?: unknown}>;
      };
      for (const entry of mJson.data ?? []) {
        if (typeof entry.id === 'string' && entry.id.trim() !== '') {
          models.push(entry.id.trim());
        }
      }
    }

    return {
      healthy,
      status_code: healthResp?.status ?? 0,
      server_info: serverInfo,
      models,
    };
  }
}
