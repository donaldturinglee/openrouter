import {
  bigint,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  varchar,
} from 'drizzle-orm/pg-core';

/** Channel status: enabled and eligible for routing. */
export const CHANNEL_STATUS_ENABLED = 1;

/** Channel status: manually disabled by an administrator. */
export const CHANNEL_STATUS_MANUALLY_DISABLED = 2;

/** Channel status: automatically disabled due to upstream errors or exhausted balance. */
export const CHANNEL_STATUS_AUTO_DISABLED = 3;

/** Status reason recorded in `other_info.status_reason` when every key in a multi-key channel is disabled. */
export const CHANNEL_STATUS_REASON_ALL_KEYS_DISABLED = 'all keys are disabled';

/** Multi-key selection strategy (`random` or `polling`). */
export type MultiKeyMode = 'random' | 'polling';

/** Channel type constants (`0..63`), aligned with `new-api/constant/channel.go`. */
export const ChannelType = {
  Unknown: 0,
  OpenAI: 1,
  Midjourney: 2,
  Azure: 3,
  Ollama: 4,
  MidjourneyPlus: 5,
  OpenAIMax: 6,
  OhMyGPT: 7,
  Custom: 8,
  AILS: 9,
  AIProxy: 10,
  PaLM: 11,
  API2GPT: 12,
  AIGC2D: 13,
  Anthropic: 14,
  Baidu: 15,
  Zhipu: 16,
  Ali: 17,
  Xunfei: 18,
  Type360: 19,
  OpenRouter: 20,
  AIProxyLibrary: 21,
  FastGPT: 22,
  Tencent: 23,
  Gemini: 24,
  Moonshot: 25,
  ZhipuV4: 26,
  Perplexity: 27,
  LingYiWanWu: 31,
  Aws: 33,
  Cohere: 34,
  MiniMax: 35,
  SunoAPI: 36,
  Dify: 37,
  Jina: 38,
  Cloudflare: 39,
  SiliconFlow: 40,
  VertexAi: 41,
  Mistral: 42,
  DeepSeek: 43,
  MokaAI: 44,
  VolcEngine: 45,
  BaiduV2: 46,
  Xinference: 47,
  Xai: 48,
  Coze: 49,
  Kling: 50,
  Jimeng: 51,
  Vidu: 52,
  Submodel: 53,
  DoubaoVideo: 54,
  Sora: 55,
  Replicate: 56,
  Codex: 57,
  AdvancedCustom: 58,
  Sub2API: 59,
  NewAPI: 60,
  TaskPlugin: 61,
  VLLM: 62,
  SGLang: 63,
} as const;

/** Built-in default upstream base URLs indexed by channel type ID (`GET /api/channel/default_base_urls`). */
export const CHANNEL_DEFAULT_BASE_URLS: Readonly<Record<number, string>> = {
  1: 'https://api.openai.com',
  2: 'https://oa.api2d.net',
  4: 'http://localhost:11434',
  5: 'https://api.openai-sb.com',
  6: 'https://api.openaimax.com',
  7: 'https://api.ohmygpt.com',
  9: 'https://api.caipacity.com',
  10: 'https://api.aiproxy.io',
  12: 'https://api.api2gpt.com',
  13: 'https://api.aigc2d.com',
  14: 'https://api.anthropic.com',
  15: 'https://aip.baidubce.com',
  16: 'https://open.bigmodel.cn',
  17: 'https://dashscope.aliyuncs.com',
  19: 'https://api.360.cn',
  20: 'https://openrouter.ai/api',
  21: 'https://api.aiproxy.io',
  22: 'https://fastgpt.run/api/openapi',
  23: 'https://hunyuan.tencentcloudapi.com',
  24: 'https://generativelanguage.googleapis.com',
  25: 'https://api.moonshot.cn',
  26: 'https://open.bigmodel.cn',
  27: 'https://api.perplexity.ai',
  31: 'https://api.lingyiwanwu.com',
  34: 'https://api.cohere.ai',
  35: 'https://api.minimax.chat',
  37: 'https://api.dify.ai',
  38: 'https://api.jina.ai',
  39: 'https://api.cloudflare.com',
  40: 'https://api.siliconflow.cn',
  42: 'https://api.mistral.ai',
  43: 'https://api.deepseek.com',
  44: 'https://api.moka.ai',
  45: 'https://ark.cn-beijing.volces.com',
  46: 'https://qianfan.baidubce.com',
  48: 'https://api.x.ai',
  49: 'https://api.coze.cn',
  50: 'https://api.klingai.com',
  51: 'https://visual.volcengineapi.com',
  52: 'https://api.vidu.cn',
  53: 'https://llm.submodel.ai',
  54: 'https://ark.cn-beijing.volces.com',
  55: 'https://api.openai.com',
  56: 'https://api.replicate.com',
  57: 'https://chatgpt.com',
};

/** Human-readable display names for channel type IDs. */
export const CHANNEL_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'Unknown',
  1: 'OpenAI',
  2: 'Midjourney',
  3: 'Azure',
  4: 'Ollama',
  5: 'MidjourneyPlus',
  6: 'OpenAIMax',
  7: 'OhMyGPT',
  8: 'Custom',
  9: 'AILS',
  10: 'AIProxy',
  11: 'PaLM',
  12: 'API2GPT',
  13: 'AIGC2D',
  14: 'Anthropic',
  15: 'Baidu',
  16: 'Zhipu',
  17: 'Ali',
  18: 'Xunfei',
  19: '360',
  20: 'OpenRouter',
  21: 'AIProxyLibrary',
  22: 'FastGPT',
  23: 'Tencent',
  24: 'Gemini',
  25: 'Moonshot',
  26: 'ZhipuV4',
  27: 'Perplexity',
  31: 'LingYiWanWu',
  33: 'AWS',
  34: 'Cohere',
  35: 'MiniMax',
  36: 'SunoAPI',
  37: 'Dify',
  38: 'Jina',
  39: 'Cloudflare',
  40: 'SiliconFlow',
  41: 'VertexAI',
  42: 'Mistral',
  43: 'DeepSeek',
  44: 'MokaAI',
  45: 'VolcEngine',
  46: 'BaiduV2',
  47: 'Xinference',
  48: 'xAI',
  49: 'Coze',
  50: 'Kling',
  51: 'Jimeng',
  52: 'Vidu',
  53: 'Submodel',
  54: 'Doubao',
  55: 'Sora',
  56: 'Replicate',
  57: 'ChatGPT Subscription (Codex)',
  58: 'Advanced Custom',
  59: 'Sub2API',
  60: 'New API',
  61: 'Task Plugin',
  62: 'vLLM',
  63: 'SGLang',
};

/** Symbolic coding-plan virtual base URLs (`new-api/constant/channel.go:ChannelSpecialBases`). */
export interface ChannelSpecialBaseSpec {
  readonly claudeBaseUrl: string;
  readonly openAIBaseUrl: string;
}

/** Map of symbolic coding-plan `base_url` keys to protocol-specific upstream base URLs. */
export const CHANNEL_SPECIAL_BASES: Readonly<
  Record<string, ChannelSpecialBaseSpec>
> = {
  'glm-coding-plan': {
    claudeBaseUrl: 'https://open.bigmodel.cn/api/anthropic',
    openAIBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
  },
  'glm-coding-plan-international': {
    claudeBaseUrl: 'https://api.z.ai/api/anthropic',
    openAIBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
  },
  'kimi-coding-plan': {
    claudeBaseUrl: 'https://api.kimi.com/coding',
    openAIBaseUrl: 'https://api.kimi.com/coding/v1',
  },
  'doubao-coding-plan': {
    claudeBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
    openAIBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
  },
};

/** Structured JSON stored in `channels.setting` (`ChannelSettings`). */
export interface ChannelSettingsJson {
  force_format?: boolean;
  proxy?: string;
  pass_through_body_enabled?: boolean;
  system_prompt?: string;
  system_prompt_override?: boolean;
  thinking_to_content?: boolean;
  responses_websocket_enabled?: boolean;
  http_protocol?: '' | 'auto' | 'http1';
  http2_connection_shards?: number;
  tls_insecure_skip_verify?: boolean;
  task_plugin_key?: string;
  task_extend_plugin_keys?: string[];
  request_plugins?: string[];
  [key: string]: unknown;
}

/** Auth override inside `AdvancedCustomRouteJson`. */
export interface AdvancedCustomAuthJson {
  mode?: '' | 'none' | 'header' | 'query';
  header_name?: string;
  value_template?: string;
  query_param?: string;
}

/** Route entry inside `AdvancedCustomConfig` (`ChannelType.AdvancedCustom = 58`). */
export interface AdvancedCustomRouteJson {
  path?: string;
  upstream_path?: string;
  upstream_url?: string;
  method?: string;
  enabled?: boolean;
  models?: string[];
  converter?: string;
  response_converter?: string;
  pass_through_body_enabled?: boolean;
  auth?: AdvancedCustomAuthJson;
  [key: string]: unknown;
}

/** Advanced custom channel configuration (`ChannelType.AdvancedCustom = 58`). */
export interface AdvancedCustomConfigJson {
  preset?: string;
  routes?: Record<string, AdvancedCustomRouteJson> | AdvancedCustomRouteJson[];
  advanced_routes?: AdvancedCustomRouteJson[];
  [key: string]: unknown;
}

/** Extended structured JSON stored in `channels.settings` (`ChannelOtherSettings`). */
export interface ChannelOtherSettingsJson {
  vertex_key_type?: string;
  vertex_api_version?: string;
  aws_key_type?: '' | 'ak_sk' | 'api_key';
  aws_bedrock_mode?: '' | 'invoke_model' | 'mantle';
  claude_beta_query?: boolean;
  ollama_openai_chat?: boolean;
  allow_service_tier?: boolean;
  allow_inference_geo?: boolean;
  allow_speed?: boolean;
  disable_store?: boolean;
  allow_safety_identifier?: boolean;
  allow_include_obfuscation?: boolean;
  tool_loss_policy?: '' | 'allow' | 'safe' | 'strict' | 'drop' | 'error';
  upstream_model_update_check_enabled?: boolean;
  upstream_model_update_auto_add?: boolean;
  upstream_model_update_ignored_models?: string[];
  upstream_model_update_last_check_time?: number;
  upstream_model_update_pending_add_models?: string[];
  upstream_model_update_pending_remove_models?: string[];
  advanced_custom?: AdvancedCustomConfigJson;
  plugin_config?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Multi-key status and rotation cursor stored in `channels.channel_info` (`JSONB`). */
export interface ChannelInfoJson {
  is_multi_key: boolean;
  multi_key_size: number;
  multi_key_status_list?: Record<number, number> | null;
  multi_key_disabled_reason?: Record<number, string> | null;
  multi_key_disabled_time?: Record<number, number> | null;
  multi_key_polling_index: number;
  multi_key_mode: MultiKeyMode | '';
}

/** Default `ChannelInfoJson` persisted when a channel is created in single-key mode. */
export const DEFAULT_CHANNEL_INFO: ChannelInfoJson = {
  is_multi_key: false,
  multi_key_size: 0,
  multi_key_status_list: null,
  multi_key_disabled_reason: null,
  multi_key_disabled_time: null,
  multi_key_polling_index: 0,
  multi_key_mode: '',
};

/** Parses `channels.key` into individual credentials (supports JSON array or newline-separated keys). */
export function parseChannelKeys(rawKey: string | null | undefined): string[] {
  if (!rawKey) {
    return [];
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const items = parsed
          .map((entry) =>
            typeof entry === 'string' ? entry.trim() : JSON.stringify(entry),
          )
          .filter((entry) => entry !== '');
        if (items.length > 0) {
          return items;
        }
      }
    } catch {
      // Fall back to newline splitting.
    }
  }
  return rawKey
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** Parses comma-separated `channels.models` into unique non-empty model names. */
export function parseChannelModels(
  rawModels: string | null | undefined,
): string[] {
  if (!rawModels) {
    return [];
  }
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of rawModels.split(',')) {
    const trimmed = part.trim();
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed);
      models.push(trimmed);
    }
  }
  return models;
}

/** Parses comma-separated `channels.group` into unique non-empty group names. */
export function parseChannelGroups(
  rawGroup: string | null | undefined,
): string[] {
  if (!rawGroup) {
    return ['default'];
  }
  const seen = new Set<string>();
  const groups: string[] = [];
  for (const part of rawGroup.split(',')) {
    const trimmed = part.trim();
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed);
      groups.push(trimmed);
    }
  }
  return groups.length > 0 ? groups : ['default'];
}

/** Parses `channels.setting` JSON string into `ChannelSettingsJson`. */
export function parseChannelSettings(
  raw: string | null | undefined,
): ChannelSettingsJson {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {...(parsed as ChannelSettingsJson)};
    }
    return {};
  } catch {
    return {};
  }
}

/** Returns whether a `ChannelSettingsJson` binds a specific task plugin key. */
export function channelSettingBindsTaskPlugin(
  setting: ChannelSettingsJson,
  pluginKey: string,
): boolean {
  if (!pluginKey) {
    return false;
  }
  if (setting.task_plugin_key === pluginKey) {
    return true;
  }
  return Array.isArray(setting.task_extend_plugin_keys)
    ? setting.task_extend_plugin_keys.includes(pluginKey)
    : false;
}

/** Parses `channels.settings` JSON string into `ChannelOtherSettingsJson`. */
export function parseChannelOtherSettings(
  raw: string | null | undefined,
): ChannelOtherSettingsJson {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {...(parsed as ChannelOtherSettingsJson)};
    }
    return {};
  } catch {
    return {};
  }
}

/** Parses `channels.other_info` JSON string into a mutable object (`status_reason`, `balance_detail`, etc.). */
export function parseChannelOtherInfo(
  raw: string | null | undefined,
): Record<string, unknown> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {...(parsed as Record<string, unknown>)};
    }
    return {};
  } catch {
    return {};
  }
}

/** Parses `channels.model_mapping` JSON string into `Record<string, string>`. */
export function parseChannelModelMapping(
  raw: string | null | undefined,
): Record<string, string> {
  if (!raw || raw.trim() === '' || raw.trim() === '{}') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [source, target] of Object.entries(parsed)) {
      const s = source.trim();
      const t = typeof target === 'string' ? target.trim() : '';
      if (s !== '' && t !== '') {
        result[s] = t;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** Normalizes a `ChannelInfoJson` object read from JSONB or user input. */
export function normalizeChannelInfo(
  raw: Partial<ChannelInfoJson> | null | undefined,
): ChannelInfoJson {
  if (!raw || typeof raw !== 'object') {
    return {...DEFAULT_CHANNEL_INFO};
  }
  return {
    is_multi_key: Boolean(raw.is_multi_key),
    multi_key_size:
      typeof raw.multi_key_size === 'number' &&
      Number.isFinite(raw.multi_key_size)
        ? Math.max(0, Math.trunc(raw.multi_key_size))
        : 0,
    multi_key_status_list:
      raw.multi_key_status_list && typeof raw.multi_key_status_list === 'object'
        ? {...raw.multi_key_status_list}
        : null,
    multi_key_disabled_reason:
      raw.multi_key_disabled_reason &&
      typeof raw.multi_key_disabled_reason === 'object'
        ? {...raw.multi_key_disabled_reason}
        : null,
    multi_key_disabled_time:
      raw.multi_key_disabled_time &&
      typeof raw.multi_key_disabled_time === 'object'
        ? {...raw.multi_key_disabled_time}
        : null,
    multi_key_polling_index:
      typeof raw.multi_key_polling_index === 'number' &&
      Number.isFinite(raw.multi_key_polling_index)
        ? Math.max(0, Math.trunc(raw.multi_key_polling_index))
        : 0,
    multi_key_mode:
      raw.multi_key_mode === 'polling' || raw.multi_key_mode === 'random'
        ? raw.multi_key_mode
        : '',
  };
}

/** Resolves effective upstream base URL for a channel row (explicit `base_url` or built-in default). */
export function resolveChannelBaseUrl(channel: {
  type: number;
  baseUrl?: string | null;
}): string {
  const explicit = (channel.baseUrl ?? '').trim();
  if (explicit !== '') {
    return explicit;
  }
  return CHANNEL_DEFAULT_BASE_URLS[channel.type] ?? '';
}

/**
 * Upstream provider channels table (`channels`), aligned with `new-api/model/channel.go`.
 */
export const channels = pgTable(
  'channels',
  {
    id: serial('id').primaryKey(),
    type: integer('type').notNull().default(ChannelType.Unknown),
    key: text('key').notNull().default(''),
    openaiOrganization: text('openai_organization'),
    testModel: text('test_model'),
    status: integer('status').notNull().default(CHANNEL_STATUS_ENABLED),
    name: varchar('name', {length: 255}).notNull().default(''),
    weight: integer('weight').default(0),
    createdTime: bigint('created_time', {mode: 'number'}).notNull().default(0),
    testTime: bigint('test_time', {mode: 'number'}).notNull().default(0),
    responseTime: integer('response_time').notNull().default(0),
    baseUrl: text('base_url').default(''),
    other: text('other').notNull().default(''),
    balance: doublePrecision('balance').notNull().default(0),
    balanceUpdatedTime: bigint('balance_updated_time', {mode: 'number'})
      .notNull()
      .default(0),
    models: text('models').notNull().default(''),
    group: varchar('group', {length: 64}).notNull().default('default'),
    usedQuota: bigint('used_quota', {mode: 'number'}).notNull().default(0),
    modelMapping: text('model_mapping'),
    statusCodeMapping: varchar('status_code_mapping', {length: 1024}).default(
      '',
    ),
    priority: bigint('priority', {mode: 'number'}).default(0),
    autoBan: integer('auto_ban').default(1),
    otherInfo: text('other_info').notNull().default(''),
    tag: varchar('tag', {length: 255}),
    setting: text('setting'),
    paramOverride: text('param_override'),
    headerOverride: text('header_override'),
    remark: varchar('remark', {length: 255}),
    channelInfo: jsonb('channel_info')
      .$type<ChannelInfoJson>()
      .notNull()
      .default(DEFAULT_CHANNEL_INFO),
    settings: text('settings').notNull().default(''),
  },
  (table) => [
    index('idx_channels_name').on(table.name),
    index('idx_channels_tag').on(table.tag),
  ],
);

/** Row shape selected from the `channels` table. */
export type ChannelRow = typeof channels.$inferSelect;

/** Row shape inserted into the `channels` table. */
export type NewChannelRow = typeof channels.$inferInsert;
