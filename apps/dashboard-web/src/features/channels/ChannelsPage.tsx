import {
  Badge,
  Button,
  Card,
  Dialog,
  Drawer,
  FormControl,
  Heading,
  NativeSelect,
  Switch,
  Text,
  TextInput,
  Textarea,
  toast,
} from '@gamecrafters/base-ui/react';
import {useMemo, useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {
  UrlDataTable,
  type UrlDataTableColumn,
} from '@/components/data-table/UrlDataTable';
import {useUrlTableState} from '@/components/data-table/useUrlTableState';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatNumber, formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface ChannelItem {
  id: number;
  type: number;
  name: string;
  status: number;
  weight: number;
  priority: number;
  base_url: string;
  other: string;
  models: string;
  group: string;
  used_quota: number;
  response_time: number;
  test_time: number;
  test_model: string;
  tag: string;
  model_mapping: string;
  status_code_mapping: string;
  param_override: string;
  header_override: string;
  setting: string;
  settings: string;
  remark: string;
  channel_info: {
    is_multi_key: boolean;
    multi_key_size: number;
    multi_key_mode: string;
  };
}

interface ChannelsPageResponse {
  items: ChannelItem[];
  total: number;
  page?: number;
  page_size?: number;
  type_counts: Record<string, number>;
}

interface PriorityChangeItem {
  id: number;
  previous: number | null;
  priority: number | null;
}

interface PriorityOrderResponse {
  revision: string;
  items: Array<{id: number; priority: number | null}>;
  changes: PriorityChangeItem[];
}

interface MultiKeyStatusItem {
  index: number;
  status: number;
  key_preview: string;
  disabled_time?: number;
  reason?: string;
}

interface MultiKeyStatusResponse {
  keys: MultiKeyStatusItem[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
  enabled_count: number;
  manual_disabled_count: number;
  auto_disabled_count: number;
}

interface UpstreamDetectResult {
  channel_id: number;
  channel_name: string;
  add_models: string[];
  remove_models: string[];
  last_check_time: number;
  auto_added_models: number;
}

export interface ChannelTypeOption {
  readonly value: number;
  readonly label: string;
  readonly defaultBaseUrl?: string;
}

export interface ChannelTypeGroup {
  readonly groupKey: string;
  readonly options: readonly ChannelTypeOption[];
}

/**
 * Exact 51 text/sync channel types grouped by ecosystem (`ROADMAP.md:240,254-256`).
 */
const TEXT_CHANNEL_TYPE_GROUPS: readonly ChannelTypeGroup[] = [
  {
    groupKey: 'International Core',
    options: [
      {value: 1, label: 'OpenAI (1)', defaultBaseUrl: 'https://api.openai.com'},
      {
        value: 14,
        label: 'Anthropic Claude (14)',
        defaultBaseUrl: 'https://api.anthropic.com',
      },
      {
        value: 24,
        label: 'Google Gemini (24)',
        defaultBaseUrl: 'https://generativelanguage.googleapis.com',
      },
      {value: 48, label: 'xAI Grok (48)', defaultBaseUrl: 'https://api.x.ai'},
      {
        value: 42,
        label: 'Mistral (42)',
        defaultBaseUrl: 'https://api.mistral.ai',
      },
      {
        value: 34,
        label: 'Cohere (34)',
        defaultBaseUrl: 'https://api.cohere.ai',
      },
      {value: 38, label: 'Jina (38)', defaultBaseUrl: 'https://api.jina.ai'},
      {
        value: 27,
        label: 'Perplexity (27)',
        defaultBaseUrl: 'https://api.perplexity.ai',
      },
      {
        value: 39,
        label: 'Cloudflare Workers AI (39)',
        defaultBaseUrl: 'https://api.cloudflare.com',
      },
      {
        value: 56,
        label: 'Replicate (56)',
        defaultBaseUrl: 'https://api.replicate.com',
      },
      {value: 11, label: 'Google PaLM (11)'},
      {
        value: 20,
        label: 'OpenRouter (20)',
        defaultBaseUrl: 'https://openrouter.ai/api',
      },
    ],
  },
  {
    groupKey: 'Cloud & Subscription',
    options: [
      {value: 3, label: 'Azure OpenAI (3)'},
      {value: 33, label: 'AWS Bedrock (33)'},
      {value: 41, label: 'Google Vertex AI (41)'},
      {
        value: 57,
        label: 'ChatGPT Subscription / Codex (57)',
        defaultBaseUrl: 'https://chatgpt.com',
      },
    ],
  },
  {
    groupKey: 'Major Chinese Providers',
    options: [
      {
        value: 43,
        label: 'DeepSeek (43)',
        defaultBaseUrl: 'https://api.deepseek.com',
      },
      {
        value: 25,
        label: 'Moonshot / Kimi (25)',
        defaultBaseUrl: 'https://api.moonshot.cn',
      },
      {
        value: 45,
        label: 'VolcEngine / Ark (45)',
        defaultBaseUrl: 'https://ark.cn-beijing.volces.com',
      },
      {
        value: 26,
        label: 'Zhipu GLM v4 (26)',
        defaultBaseUrl: 'https://open.bigmodel.cn',
      },
      {
        value: 16,
        label: 'Zhipu GLM v3 (16)',
        defaultBaseUrl: 'https://open.bigmodel.cn',
      },
      {
        value: 17,
        label: 'Aliyun DashScope (17)',
        defaultBaseUrl: 'https://dashscope.aliyuncs.com',
      },
      {
        value: 35,
        label: 'MiniMax (35)',
        defaultBaseUrl: 'https://api.minimax.chat',
      },
      {
        value: 15,
        label: 'Baidu Wenxin (15)',
        defaultBaseUrl: 'https://aip.baidubce.com',
      },
      {
        value: 46,
        label: 'Baidu Qianfan V2 (46)',
        defaultBaseUrl: 'https://qianfan.baidubce.com',
      },
      {
        value: 23,
        label: 'Tencent Hunyuan (23)',
        defaultBaseUrl: 'https://hunyuan.tencentcloudapi.com',
      },
      {
        value: 40,
        label: 'SiliconFlow (40)',
        defaultBaseUrl: 'https://api.siliconflow.cn',
      },
      {value: 18, label: 'Xunfei Spark (18)'},
      {value: 37, label: 'Dify (37)', defaultBaseUrl: 'https://api.dify.ai'},
      {value: 49, label: 'Coze (49)', defaultBaseUrl: 'https://api.coze.cn'},
      {
        value: 51,
        label: 'Jimeng (51)',
        defaultBaseUrl: 'https://visual.volcengineapi.com',
      },
      {value: 19, label: '360 AI (19)', defaultBaseUrl: 'https://api.360.cn'},
      {
        value: 31,
        label: 'LingYiWanWu (31)',
        defaultBaseUrl: 'https://api.lingyiwanwu.com',
      },
      {value: 44, label: 'MokaAI (44)', defaultBaseUrl: 'https://api.moka.ai'},
      {
        value: 53,
        label: 'Submodel (53)',
        defaultBaseUrl: 'https://llm.submodel.ai',
      },
    ],
  },
  {
    groupKey: 'Local Engines & Meta Gateways',
    options: [
      {
        value: 4,
        label: 'Ollama (4)',
        defaultBaseUrl: 'http://localhost:11434',
      },
      {value: 62, label: 'vLLM (62)', defaultBaseUrl: 'http://localhost:8000'},
      {
        value: 63,
        label: 'SGLang (63)',
        defaultBaseUrl: 'http://localhost:30000',
      },
      {value: 47, label: 'Xinference (47)'},
      {value: 58, label: 'Advanced Custom (58)'},
      {value: 60, label: 'New API Upstream (60)'},
      {value: 59, label: 'Sub2API (59)'},
    ],
  },
  {
    groupKey: 'Compatible & Legacy Proxies',
    options: [
      {value: 8, label: 'Custom OpenAI-Compatible (8)'},
      {
        value: 6,
        label: 'OpenAI Max (6)',
        defaultBaseUrl: 'https://api.openaimax.com',
      },
      {
        value: 7,
        label: 'OhMyGPT (7)',
        defaultBaseUrl: 'https://api.ohmygpt.com',
      },
      {
        value: 9,
        label: 'AILS (9)',
        defaultBaseUrl: 'https://api.caipacity.com',
      },
      {
        value: 10,
        label: 'AIProxy (10)',
        defaultBaseUrl: 'https://api.aiproxy.io',
      },
      {
        value: 12,
        label: 'API2GPT (12)',
        defaultBaseUrl: 'https://api.api2gpt.com',
      },
      {
        value: 13,
        label: 'AIGC2D (13)',
        defaultBaseUrl: 'https://api.aigc2d.com',
      },
      {
        value: 21,
        label: 'AIProxyLibrary (21)',
        defaultBaseUrl: 'https://api.aiproxy.io',
      },
      {
        value: 22,
        label: 'FastGPT (22)',
        defaultBaseUrl: 'https://fastgpt.run/api/openapi',
      },
    ],
  },
];

/** Flat list of all 51 text channel types. */
const CHANNEL_TYPE_OPTIONS: readonly ChannelTypeOption[] =
  TEXT_CHANNEL_TYPE_GROUPS.flatMap((group) => group.options);

const CODING_PLAN_BASES_BY_TYPE: Readonly<Record<number, readonly string[]>> = {
  25: ['kimi-coding-plan'],
  26: ['glm-coding-plan', 'glm-coding-plan-international'],
  45: ['doubao-coding-plan'],
};

const PARAM_OVERRIDE_TEMPLATE = JSON.stringify(
  {
    operations: [
      {
        path: 'temperature',
        mode: 'set',
        value: 0.7,
        keep_origin: true,
        conditions: [{path: 'model', mode: 'prefix', value: 'gpt-'}],
      },
    ],
  },
  null,
  2,
);

const HEADER_OVERRIDE_TEMPLATE = JSON.stringify(
  {
    're:^x-client-': '*',
    'x-custom-upstream-auth': 'Bearer {api_key}',
  },
  null,
  2,
);

const ADVANCED_CUSTOM_TEMPLATE = JSON.stringify(
  {
    advanced_routes: [
      {
        incoming_path: '/v1/chat/completions',
        upstream_path: '/v1/chat/completions',
        converter: 'none',
        models: [],
        pass_through_body_enabled: false,
        auth: {
          mode: 'header',
          header_name: 'Authorization',
          value_template: 'Bearer {api_key}',
        },
      },
    ],
  },
  null,
  2,
);

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {...(parsed as Record<string, unknown>)};
    }
  } catch {
    // Ignore malformed JSON
  }
  return {};
}

function validateOptionalJsonObjectText(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'Must be a JSON object';
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid JSON';
  }
}

function ToggleSwitch(props: {
  'aria-label'?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      onCheckedChange={props.onCheckedChange}
    >
      <Switch.Control>
        <Switch.Thumb />
      </Switch.Control>
      <Switch.HiddenInput aria-label={props['aria-label']} />
    </Switch>
  );
}

function renderChannelStatus(status: number, t: (k: string) => string) {
  if (status === 1) {
    return (
      <Badge variant="success" size="small">
        {t('Enabled')}
      </Badge>
    );
  }
  if (status === 3) {
    return (
      <Badge variant="attention" size="small">
        {t('Auto Disabled')}
      </Badge>
    );
  }
  return (
    <Badge variant="danger" size="small">
      {t('Disabled')}
    </Badge>
  );
}

/** Admin upstream channels page (`/channels`). */
export function ChannelsPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);

  const tableState = useUrlTableState<
    'group' | 'status' | 'type' | 'model' | 'tag_mode'
  >({
    defaultPageSize: 20,
    filterKeys: ['group', 'status', 'type', 'model', 'tag_mode'],
  });
  const [keywordDraft, setKeywordDraft] = useState<string | null>(null);
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string | number>>(
    () => new Set(),
  );
  const [dragSourceChannelId, setDragSourceChannelId] = useState<number | null>(
    null,
  );
  const [undoPriorityState, setUndoPriorityState] = useState<{
    revision: string;
    changes: PriorityChangeItem[];
  } | null>(null);

  // Create / Edit Channel Drawer
  const [drawerMode, setDrawerMode] = useState<'create' | 'edit' | null>(null);
  const [editingChannel, setEditingChannel] = useState<ChannelItem | null>(
    null,
  );
  const [providerSearchQuery, setProviderSearchQuery] = useState('');
  const [formAddMode, setFormAddMode] = useState<
    'single' | 'multi_to_single' | 'batch'
  >('single');
  const [formMultiKeyMode, setFormMultiKeyMode] = useState<
    'random' | 'polling'
  >('random');
  const [formType, setFormType] = useState(1);
  const [formName, setFormName] = useState('');
  const [formBaseUrl, setFormBaseUrl] = useState('');
  const [formKey, setFormKey] = useState('');
  const [formGroup, setFormGroup] = useState('default');
  const [formModels, setFormModels] = useState('gpt-4o,gpt-4o-mini');
  const [formTestModel, setFormTestModel] = useState('');
  const [formPriority, setFormPriority] = useState('0');
  const [formWeight, setFormWeight] = useState('0');
  const [formTag, setFormTag] = useState('');
  const [formModelMapping, setFormModelMapping] = useState('');
  const [formStatusCodeMapping, setFormStatusCodeMapping] = useState('');
  const [formParamOverride, setFormParamOverride] = useState('');
  const [formHeaderOverride, setFormHeaderOverride] = useState('');
  const [formOther, setFormOther] = useState('');
  const [formRemark, setFormRemark] = useState('');

  // Phase 5 `ChannelSettings` (`channels.setting`)
  const [formPassThroughBody, setFormPassThroughBody] = useState(false);
  const [formSystemPrompt, setFormSystemPrompt] = useState('');
  const [formSystemPromptOverride, setFormSystemPromptOverride] =
    useState(false);
  const [formForceFormat, setFormForceFormat] = useState(false);
  const [formThinkingToContent, setFormThinkingToContent] = useState(false);
  const [formHttpProtocol, setFormHttpProtocol] = useState<
    '' | 'auto' | 'http1'
  >('auto');
  const [formHttp2Shards, setFormHttp2Shards] = useState('1');
  const [formTlsInsecureSkipVerify, setFormTlsInsecureSkipVerify] =
    useState(false);
  const [formProxyUrl, setFormProxyUrl] = useState('');

  // Phase 5 `ChannelOtherSettings` (`channels.settings`)
  const [formToolLossPolicy, setFormToolLossPolicy] = useState<
    '' | 'allow' | 'safe' | 'strict'
  >('');
  const [formDisableStore, setFormDisableStore] = useState(false);
  const [formAllowServiceTier, setFormAllowServiceTier] = useState(false);
  const [formAllowInferenceGeo, setFormAllowInferenceGeo] = useState(false);
  const [formAllowSpeed, setFormAllowSpeed] = useState(false);
  const [formAllowSafetyIdentifier, setFormAllowSafetyIdentifier] =
    useState(false);
  const [formAllowIncludeObfuscation, setFormAllowIncludeObfuscation] =
    useState(false);
  const [formAwsBedrockMode, setFormAwsBedrockMode] = useState<
    'invoke_model' | 'mantle'
  >('invoke_model');
  const [formAwsKeyType, setFormAwsKeyType] = useState<'ak_sk' | 'api_key'>(
    'ak_sk',
  );
  const [formVertexKeyType, setFormVertexKeyType] = useState<
    'json' | 'api_key'
  >('json');
  const [formVertexApiVersion, setFormVertexApiVersion] = useState<
    'v1' | 'v1beta1'
  >('v1');
  const [formClaudeBetaQuery, setFormClaudeBetaQuery] = useState(false);
  const [formOllamaOpenAiChat, setFormOllamaOpenAiChat] = useState(false);
  const [formAdvancedCustomJson, setFormAdvancedCustomJson] = useState('');

  const [formUpstreamCheckEnabled, setFormUpstreamCheckEnabled] =
    useState(false);
  const [formUpstreamAutoAdd, setFormUpstreamAutoAdd] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isFetchingFormModels, setIsFetchingFormModels] = useState(false);

  // Multi-Key Management Dialog
  const [multiKeyChannel, setMultiKeyChannel] = useState<ChannelItem | null>(
    null,
  );
  const [multiKeyData, setMultiKeyData] =
    useState<MultiKeyStatusResponse | null>(null);

  // Upstream Model Updates Dialog
  const [upstreamUpdateResult, setUpstreamUpdateResult] =
    useState<UpstreamDetectResult | null>(null);

  // Tag Batch Edit Dialog
  const [tagDialogOpen, setTagDialogOpen] = useState(false);
  const [tagTarget, setTagTarget] = useState('');
  const [tagNewName, setTagNewName] = useState('');
  const [tagPriority, setTagPriority] = useState('');
  const [tagWeight, setTagWeight] = useState('');
  const [tagModels, setTagModels] = useState('');

  // Phase 5 Operational Quick-Action Dialog (Ollama, Codex, vLLM, SGLang)
  const [opsChannel, setOpsChannel] = useState<ChannelItem | null>(null);
  const [opsOutput, setOpsOutput] = useState('');
  const [ollamaModelName, setOllamaModelName] = useState('llama3.3');
  const [isOpsBusy, setIsOpsBusy] = useState(false);

  const isSearchEndpoint =
    tableState.keyword !== '' || tableState.filters.model !== '';

  const {
    data: channelsData,
    isLoading,
    mutate: reloadChannels,
  } = useSWR<ChannelsPageResponse>(
    [
      'admin-channels',
      tableState.page,
      tableState.pageSize,
      tableState.keyword,
      tableState.filters.group,
      tableState.filters.status,
      tableState.filters.type,
      tableState.filters.model,
      tableState.filters.tag_mode,
      tableState.sortBy,
      tableState.sortOrder,
    ],
    async () => {
      const endpoint = isSearchEndpoint
        ? '/api/channel/search'
        : '/api/channel/';
      const params: Record<string, string | number | boolean> = {
        p: tableState.page,
        page_size: tableState.pageSize,
      };
      if (tableState.keyword) {
        params.keyword = tableState.keyword;
      }
      if (tableState.filters.group) {
        params.group = tableState.filters.group;
      }
      if (tableState.filters.status) {
        params.status = tableState.filters.status;
      }
      if (tableState.filters.type) {
        params.type = tableState.filters.type;
      }
      if (tableState.filters.model) {
        params.model = tableState.filters.model;
      }
      if (tableState.filters.tag_mode === 'true') {
        params.tag_mode = true;
      }
      if (tableState.sortBy) {
        params.sort_by = tableState.sortBy;
        params.sort_order = tableState.sortOrder;
      }
      const res = await api.get<ApiEnvelope<ChannelsPageResponse>>(endpoint, {
        params,
        disableDuplicate: true,
      });
      return (
        requireServerSuccess(res.data).data ?? {
          items: [],
          total: 0,
          type_counts: {},
        }
      );
    },
  );

  const {data: defaultBaseUrls} = useSWR<Record<string, string>>(
    ['channel-default-base-urls'],
    async () => {
      const res = await api.get<ApiEnvelope<Record<string, string>>>(
        '/api/channel/default_base_urls',
      );
      return requireServerSuccess(res.data).data ?? {};
    },
  );

  const filteredTypeGroups = useMemo(() => {
    const q = providerSearchQuery.trim().toLowerCase();
    if (!q) {
      return TEXT_CHANNEL_TYPE_GROUPS;
    }
    return TEXT_CHANNEL_TYPE_GROUPS.map((grp) => ({
      groupKey: grp.groupKey,
      options: grp.options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(q) ||
          String(opt.value) === q ||
          (opt.defaultBaseUrl?.toLowerCase().includes(q) ?? false) ||
          opt.value === formType,
      ),
    })).filter((grp) => grp.options.length > 0);
  }, [providerSearchQuery, formType]);

  const resolveDefaultBaseUrlForType = (typeId: number): string => {
    const fromServer = defaultBaseUrls?.[String(typeId)];
    if (fromServer) {
      return fromServer;
    }
    const found = CHANNEL_TYPE_OPTIONS.find((o) => o.value === typeId);
    return found?.defaultBaseUrl ?? '';
  };

  const resetAdvancedFormFields = () => {
    setProviderSearchQuery('');
    setFormPassThroughBody(false);
    setFormSystemPrompt('');
    setFormSystemPromptOverride(false);
    setFormForceFormat(false);
    setFormThinkingToContent(false);
    setFormHttpProtocol('auto');
    setFormHttp2Shards('1');
    setFormTlsInsecureSkipVerify(false);
    setFormProxyUrl('');
    setFormToolLossPolicy('');
    setFormDisableStore(false);
    setFormAllowServiceTier(false);
    setFormAllowInferenceGeo(false);
    setFormAllowSpeed(false);
    setFormAllowSafetyIdentifier(false);
    setFormAllowIncludeObfuscation(false);
    setFormAwsBedrockMode('invoke_model');
    setFormAwsKeyType('ak_sk');
    setFormVertexKeyType('json');
    setFormVertexApiVersion('v1');
    setFormClaudeBetaQuery(false);
    setFormOllamaOpenAiChat(false);
    setFormAdvancedCustomJson('');
  };

  const openCreateDrawer = () => {
    setDrawerMode('create');
    setEditingChannel(null);
    setFormAddMode('single');
    setFormMultiKeyMode('random');
    setFormType(1);
    setFormName('');
    setFormBaseUrl('');
    setFormKey('');
    setFormGroup('default');
    setFormModels('gpt-4o,gpt-4o-mini');
    setFormTestModel('');
    setFormPriority('0');
    setFormWeight('0');
    setFormTag('');
    setFormModelMapping('');
    setFormStatusCodeMapping('');
    setFormParamOverride('');
    setFormHeaderOverride('');
    setFormOther('');
    setFormRemark('');
    setFormUpstreamCheckEnabled(false);
    setFormUpstreamAutoAdd(false);
    resetAdvancedFormFields();
  };

  const openEditDrawer = (ch: ChannelItem) => {
    setDrawerMode('edit');
    setEditingChannel(ch);
    setProviderSearchQuery('');
    setFormType(ch.type);
    setFormName(ch.name);
    setFormBaseUrl(ch.base_url);
    setFormKey('');
    setFormGroup(ch.group || 'default');
    setFormModels(ch.models);
    setFormTestModel(ch.test_model);
    setFormPriority(String(ch.priority ?? 0));
    setFormWeight(String(ch.weight ?? 0));
    setFormTag(ch.tag);
    setFormModelMapping(ch.model_mapping);
    setFormStatusCodeMapping(ch.status_code_mapping);
    setFormParamOverride(ch.param_override);
    setFormHeaderOverride(ch.header_override);
    setFormOther(ch.other);
    setFormRemark(ch.remark);
    setFormMultiKeyMode(
      ch.channel_info?.multi_key_mode === 'polling' ? 'polling' : 'random',
    );

    const parsedSetting = parseJsonObjectSafe(ch.setting);
    setFormPassThroughBody(Boolean(parsedSetting.pass_through_body_enabled));
    setFormSystemPrompt(
      typeof parsedSetting.system_prompt === 'string'
        ? parsedSetting.system_prompt
        : '',
    );
    setFormSystemPromptOverride(Boolean(parsedSetting.system_prompt_override));
    setFormForceFormat(Boolean(parsedSetting.force_format));
    setFormThinkingToContent(Boolean(parsedSetting.thinking_to_content));
    setFormHttpProtocol(
      parsedSetting.http_protocol === 'http1' ? 'http1' : 'auto',
    );
    setFormHttp2Shards(
      typeof parsedSetting.http2_connection_shards === 'number'
        ? String(parsedSetting.http2_connection_shards)
        : '1',
    );
    setFormTlsInsecureSkipVerify(
      Boolean(parsedSetting.tls_insecure_skip_verify),
    );
    setFormProxyUrl(
      typeof parsedSetting.proxy === 'string' ? parsedSetting.proxy : '',
    );

    const parsedOther = parseJsonObjectSafe(ch.settings);
    setFormUpstreamCheckEnabled(
      Boolean(parsedOther.upstream_model_update_check_enabled),
    );
    setFormUpstreamAutoAdd(Boolean(parsedOther.upstream_model_update_auto_add));
    const rawPolicy = String(parsedOther.tool_loss_policy ?? '');
    setFormToolLossPolicy(
      rawPolicy === 'allow' || rawPolicy === 'safe' || rawPolicy === 'strict'
        ? rawPolicy
        : '',
    );
    setFormDisableStore(Boolean(parsedOther.disable_store));
    setFormAllowServiceTier(Boolean(parsedOther.allow_service_tier));
    setFormAllowInferenceGeo(Boolean(parsedOther.allow_inference_geo));
    setFormAllowSpeed(Boolean(parsedOther.allow_speed));
    setFormAllowSafetyIdentifier(Boolean(parsedOther.allow_safety_identifier));
    setFormAllowIncludeObfuscation(
      Boolean(parsedOther.allow_include_obfuscation),
    );
    setFormAwsBedrockMode(
      parsedOther.aws_bedrock_mode === 'mantle' ? 'mantle' : 'invoke_model',
    );
    setFormAwsKeyType(
      parsedOther.aws_key_type === 'api_key' ? 'api_key' : 'ak_sk',
    );
    setFormVertexKeyType(
      parsedOther.vertex_key_type === 'api_key' ? 'api_key' : 'json',
    );
    setFormVertexApiVersion(
      parsedOther.vertex_api_version === 'v1beta1' ? 'v1beta1' : 'v1',
    );
    setFormClaudeBetaQuery(Boolean(parsedOther.claude_beta_query));
    setFormOllamaOpenAiChat(Boolean(parsedOther.ollama_openai_chat));
    setFormAdvancedCustomJson(
      parsedOther.advanced_custom
        ? JSON.stringify(parsedOther.advanced_custom, null, 2)
        : '',
    );
  };

  const paramOverrideError = validateOptionalJsonObjectText(formParamOverride);
  const headerOverrideError =
    validateOptionalJsonObjectText(formHeaderOverride);
  const advancedCustomError = validateOptionalJsonObjectText(
    formAdvancedCustomJson,
  );

  const handleSaveChannel = async (e: FormEvent) => {
    e.preventDefault();
    if (paramOverrideError) {
      toast.error(`ParamOverride: ${paramOverrideError}`);
      return;
    }
    if (headerOverrideError) {
      toast.error(`HeaderOverride: ${headerOverrideError}`);
      return;
    }
    if (advancedCustomError) {
      toast.error(`AdvancedCustom: ${advancedCustomError}`);
      return;
    }

    const baseSetting = editingChannel
      ? parseJsonObjectSafe(editingChannel.setting)
      : {};
    const shardsInt =
      formHttpProtocol === 'http1'
        ? 1
        : Math.min(8, Math.max(1, Math.trunc(Number(formHttp2Shards) || 1)));
    const nextSetting: Record<string, unknown> = {
      ...baseSetting,
      pass_through_body_enabled: formPassThroughBody,
      system_prompt: formSystemPrompt,
      system_prompt_override: formSystemPromptOverride,
      force_format: formForceFormat,
      thinking_to_content: formThinkingToContent,
      http_protocol: formHttpProtocol || 'auto',
      http2_connection_shards: shardsInt,
      tls_insecure_skip_verify: formTlsInsecureSkipVerify,
      proxy: formProxyUrl.trim(),
    };

    const baseOther = editingChannel
      ? parseJsonObjectSafe(editingChannel.settings)
      : {};
    const nextOtherSettings: Record<string, unknown> = {
      ...baseOther,
      upstream_model_update_check_enabled: formUpstreamCheckEnabled,
      upstream_model_update_auto_add: formUpstreamAutoAdd,
      disable_store: formDisableStore,
      allow_service_tier: formAllowServiceTier,
      allow_inference_geo: formAllowInferenceGeo,
      allow_speed: formAllowSpeed,
      allow_safety_identifier: formAllowSafetyIdentifier,
      allow_include_obfuscation: formAllowIncludeObfuscation,
    };
    if (formToolLossPolicy) {
      nextOtherSettings.tool_loss_policy = formToolLossPolicy;
    } else {
      delete nextOtherSettings.tool_loss_policy;
    }
    if (formType === 33) {
      nextOtherSettings.aws_bedrock_mode = formAwsBedrockMode;
      nextOtherSettings.aws_key_type = formAwsKeyType;
    }
    if (formType === 41) {
      nextOtherSettings.vertex_key_type = formVertexKeyType;
      nextOtherSettings.vertex_api_version = formVertexApiVersion;
    }
    if (formType === 14) {
      nextOtherSettings.claude_beta_query = formClaudeBetaQuery;
    }
    if (formType === 4) {
      nextOtherSettings.ollama_openai_chat = formOllamaOpenAiChat;
    }
    if (
      (formType === 58 || formType === 62 || formType === 63) &&
      formAdvancedCustomJson.trim() !== ''
    ) {
      nextOtherSettings.advanced_custom = JSON.parse(
        formAdvancedCustomJson.trim(),
      ) as Record<string, unknown>;
    }

    const allowEmptyCreateKey =
      formType === 4 || formType === 58 || formType === 62 || formType === 63;

    const channelPayload = {
      type: formType,
      name: formName.trim() || `Channel-${formType}`,
      base_url: formBaseUrl.trim(),
      ...(formKey.trim() !== ''
        ? {key: formKey}
        : drawerMode === 'create' && allowEmptyCreateKey
          ? {key: ''}
          : {}),
      group: formGroup.trim() || 'default',
      models: formModels.trim(),
      test_model: formTestModel.trim(),
      priority: Math.trunc(Number(formPriority) || 0),
      weight: Math.max(0, Math.trunc(Number(formWeight) || 0)),
      tag: formTag.trim(),
      model_mapping: formModelMapping.trim(),
      status_code_mapping: formStatusCodeMapping.trim(),
      param_override: formParamOverride.trim(),
      header_override: formHeaderOverride.trim(),
      other: formOther.trim(),
      remark: formRemark.trim(),
      setting: JSON.stringify(nextSetting),
      settings: JSON.stringify(nextOtherSettings),
    };

    setIsSaving(true);
    try {
      if (drawerMode === 'create') {
        const res = await api.post<ApiEnvelope<null>>(
          '/api/channel/',
          {
            mode: formAddMode,
            multi_key_mode: formMultiKeyMode,
            channel: channelPayload,
          },
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Channel created'));
      } else if (drawerMode === 'edit' && editingChannel) {
        const res = await api.post<ApiEnvelope<ChannelItem>>(
          `/api/channel/${editingChannel.id}`,
          {
            ...channelPayload,
            ...(editingChannel.channel_info?.is_multi_key
              ? {
                  channel_info: {
                    ...editingChannel.channel_info,
                    multi_key_mode: formMultiKeyMode,
                  },
                }
              : {}),
          },
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Update successful'));
      }
      setDrawerMode(null);
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to save channel'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleFetchModelsInForm = async () => {
    setIsFetchingFormModels(true);
    try {
      let modelsList: string[] = [];
      if (drawerMode === 'edit' && editingChannel && formKey.trim() === '') {
        const res = await api.get<ApiEnvelope<string[]>>(
          `/api/channel/fetch_models/${editingChannel.id}`,
          {skipErrorHandler: true, disableDuplicate: true},
        );
        modelsList = requireServerSuccess(res.data).data ?? [];
      } else {
        const res = await api.post<ApiEnvelope<string[]>>(
          '/api/channel/fetch_models',
          {
            type: formType,
            base_url: formBaseUrl.trim(),
            key: formKey.trim(),
            header_override: formHeaderOverride.trim(),
          },
          {skipErrorHandler: true},
        );
        modelsList = requireServerSuccess(res.data).data ?? [];
      }
      if (modelsList.length > 0) {
        setFormModels(modelsList.join(','));
        toast.success(
          `${t('Fetched models')}: ${formatNumber(modelsList.length, language)}`,
        );
      }
    } catch (error) {
      handleServerError(error, t('Failed to fetch upstream models'));
    } finally {
      setIsFetchingFormModels(false);
    }
  };

  const handleReorderPriority = async (
    sourceId: number,
    targetId: number,
    position: 'before' | 'after',
  ) => {
    if (sourceId === targetId) {
      return;
    }
    try {
      const orderRes = await api.get<ApiEnvelope<PriorityOrderResponse>>(
        '/api/channel/priority/order',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const currentOrder = requireServerSuccess(orderRes.data).data;
      if (!currentOrder) {
        return;
      }
      const moveRes = await api.post<ApiEnvelope<PriorityOrderResponse>>(
        '/api/channel/priority/reorder',
        {
          revision: currentOrder.revision,
          id: sourceId,
          target_id: targetId,
          position,
          preview: false,
        },
        {skipErrorHandler: true},
      );
      const applied = requireServerSuccess(moveRes.data).data;
      if (applied && applied.changes.length > 0) {
        setUndoPriorityState({
          revision: applied.revision,
          changes: applied.changes.map((ch) => ({
            id: ch.id,
            previous: ch.priority,
            priority: ch.previous,
          })),
        });
        toast.success(t('Channel priority updated'));
        await reloadChannels();
      }
    } catch (error) {
      handleServerError(error, t('Failed to reorder channel priority'));
    }
  };

  const handleUndoPriority = async () => {
    if (!undoPriorityState) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<PriorityOrderResponse>>(
        '/api/channel/priority/reorder',
        {
          revision: undoPriorityState.revision,
          restore: undoPriorityState.changes,
          preview: false,
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setUndoPriorityState(null);
      toast.success(t('Priority order restored'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to undo priority change'));
    }
  };

  const handleTestChannel = async (ch: ChannelItem) => {
    try {
      const res = await api.get<{
        success: boolean;
        message: string;
        time: number;
        model: string;
      }>(`/api/channel/test/${ch.id}`, {
        disableDuplicate: true,
        skipErrorHandler: true,
      });
      if (res.data.success) {
        toast.success(
          `${ch.name} (${res.data.model}): ${Math.round(res.data.time * 1000)} ms`,
        );
      } else {
        toast.error(`${ch.name}: ${res.data.message}`);
      }
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Channel test failed'));
    }
  };

  const handleToggleStatus = async (ch: ChannelItem) => {
    const nextStatus = ch.status === 1 ? 2 : 1;
    try {
      const res = await api.post<ApiEnvelope<null>>(
        `/api/channel/${ch.id}/status`,
        {status: nextStatus},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Update successful'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to update channel status'));
    }
  };

  const handleCopyChannel = async (ch: ChannelItem) => {
    try {
      const res = await api.post<ApiEnvelope<{id: number}>>(
        `/api/channel/copy/${ch.id}`,
        {},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Channel duplicated'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to copy channel'));
    }
  };

  const handleDeleteChannel = async (id: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(`/api/channel/${id}`, {
        skipErrorHandler: true,
      });
      requireServerSuccess(res.data);
      toast.success(t('Channel deleted'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to delete channel'));
    }
  };

  const handleFixAbilities = async () => {
    try {
      const res = await api.post<ApiEnvelope<{success: number; fails: number}>>(
        '/api/channel/fix',
        {},
        {skipErrorHandler: true},
      );
      const data = requireServerSuccess(res.data).data;
      toast.success(
        `${t('Abilities repaired')}: ${data?.success ?? 0} (${t('Failed')}: ${data?.fails ?? 0})`,
      );
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to repair abilities'));
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds).map((v) => Number(v));
    if (ids.length === 0) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<number>>(
        '/api/channel/batch',
        {ids},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setSelectedIds(new Set());
      toast.success(t('Selected channels deleted'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to delete channels'));
    }
  };

  const openMultiKeyManager = async (ch: ChannelItem) => {
    setMultiKeyChannel(ch);
    try {
      const res = await api.post<ApiEnvelope<MultiKeyStatusResponse>>(
        '/api/channel/multi_key/manage',
        {channel_id: ch.id, action: 'get_key_status', page: 1, page_size: 50},
        {skipErrorHandler: true},
      );
      setMultiKeyData(requireServerSuccess(res.data).data ?? null);
    } catch (error) {
      handleServerError(error, t('Failed to load multi-key status'));
    }
  };

  const handleMultiKeyAction = async (action: string, keyIndex?: number) => {
    if (!multiKeyChannel) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<unknown>>(
        '/api/channel/multi_key/manage',
        {
          channel_id: multiKeyChannel.id,
          action,
          ...(keyIndex !== undefined ? {key_index: keyIndex} : {}),
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      await openMultiKeyManager(multiKeyChannel);
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Multi-key operation failed'));
    }
  };

  const handleDetectUpstreamUpdates = async (ch: ChannelItem) => {
    try {
      const res = await api.post<ApiEnvelope<UpstreamDetectResult>>(
        '/api/channel/upstream_updates/detect',
        {id: ch.id},
        {skipErrorHandler: true},
      );
      const data = requireServerSuccess(res.data).data;
      if (data) {
        setUpstreamUpdateResult(data);
      }
    } catch (error) {
      handleServerError(error, t('Upstream model detection failed'));
    }
  };

  const handleApplyUpstreamUpdates = async () => {
    if (!upstreamUpdateResult) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<unknown>>(
        '/api/channel/upstream_updates/apply',
        {
          id: upstreamUpdateResult.channel_id,
          add_models: upstreamUpdateResult.add_models,
          remove_models: upstreamUpdateResult.remove_models,
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setUpstreamUpdateResult(null);
      toast.success(t('Upstream model updates applied'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to apply upstream updates'));
    }
  };

  const handleSaveTagBatchEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!tagTarget.trim()) {
      toast.error(t('Target tag is required'));
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/channel/tag',
        {
          tag: tagTarget.trim(),
          ...(tagNewName.trim() ? {new_tag: tagNewName.trim()} : {}),
          ...(tagPriority.trim() !== ''
            ? {priority: Math.trunc(Number(tagPriority))}
            : {}),
          ...(tagWeight.trim() !== ''
            ? {weight: Math.max(0, Math.trunc(Number(tagWeight)))}
            : {}),
          ...(tagModels.trim() !== '' ? {models: tagModels.trim()} : {}),
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setTagDialogOpen(false);
      toast.success(t('Tag channels updated'));
      await reloadChannels();
    } catch (error) {
      handleServerError(error, t('Failed to update tag channels'));
    }
  };

  // Phase 5 Quick Operational Handlers (Ollama, Codex, vLLM, SGLang)
  const openChannelOpsDialog = async (ch: ChannelItem) => {
    setOpsChannel(ch);
    setOpsOutput('');
    if (ch.type === 62 || ch.type === 63) {
      setIsOpsBusy(true);
      try {
        const endpoint =
          ch.type === 62
            ? `/api/channel/${ch.id}/vllm/status`
            : `/api/channel/${ch.id}/sglang/status`;
        const res = await api.get<ApiEnvelope<Record<string, unknown>>>(
          endpoint,
          {disableDuplicate: true, skipErrorHandler: true},
        );
        setOpsOutput(
          JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
        );
      } catch (err) {
        handleServerError(err);
      } finally {
        setIsOpsBusy(false);
      }
    }
  };

  const handleOllamaVersion = async () => {
    if (!opsChannel) {
      return;
    }
    setIsOpsBusy(true);
    try {
      const res = await api.get<ApiEnvelope<Record<string, unknown>>>(
        `/api/channel/ollama/version/${opsChannel.id}`,
        {disableDuplicate: true, skipErrorHandler: true},
      );
      setOpsOutput(
        JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
      );
    } catch (err) {
      handleServerError(err);
    } finally {
      setIsOpsBusy(false);
    }
  };

  const handleOllamaPull = async () => {
    if (!opsChannel || !ollamaModelName.trim()) {
      return;
    }
    setIsOpsBusy(true);
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/channel/ollama/pull',
        {id: opsChannel.id, model: ollamaModelName.trim()},
        {skipErrorHandler: true},
      );
      setOpsOutput(
        JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
      );
      toast.success(t('Update successful'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setIsOpsBusy(false);
    }
  };

  const handleOllamaDelete = async () => {
    if (!opsChannel || !ollamaModelName.trim()) {
      return;
    }
    setIsOpsBusy(true);
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/channel/ollama/delete',
        {id: opsChannel.id, model: ollamaModelName.trim()},
        {skipErrorHandler: true},
      );
      setOpsOutput(
        JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
      );
      toast.success(t('Update successful'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setIsOpsBusy(false);
    }
  };

  const handleCodexRefresh = async () => {
    if (!opsChannel) {
      return;
    }
    setIsOpsBusy(true);
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        `/api/channel/${opsChannel.id}/codex/refresh`,
        {},
        {skipErrorHandler: true},
      );
      setOpsOutput(
        JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
      );
      toast.success(t('Update successful'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setIsOpsBusy(false);
    }
  };

  const handleCodexUsage = async () => {
    if (!opsChannel) {
      return;
    }
    setIsOpsBusy(true);
    try {
      const res = await api.get<ApiEnvelope<Record<string, unknown>>>(
        `/api/channel/${opsChannel.id}/codex/usage`,
        {disableDuplicate: true, skipErrorHandler: true},
      );
      setOpsOutput(
        JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
      );
    } catch (err) {
      handleServerError(err);
    } finally {
      setIsOpsBusy(false);
    }
  };

  const handleCodexReset = async () => {
    if (!opsChannel) {
      return;
    }
    setIsOpsBusy(true);
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        `/api/channel/${opsChannel.id}/codex/usage/reset`,
        {},
        {skipErrorHandler: true},
      );
      setOpsOutput(
        JSON.stringify(requireServerSuccess(res.data).data ?? {}, null, 2),
      );
      toast.success(t('Update successful'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setIsOpsBusy(false);
    }
  };

  const items = channelsData?.items ?? [];

  const columns: UrlDataTableColumn<ChannelItem>[] = [
    {
      id: 'name',
      header: t('Channel'),
      sortableKey: 'id',
      renderCell: (row) => (
        <div>
          <div className="flex items-center gap-1.5">
            <Text weight="medium">
              #{row.id} {row.name}
            </Text>
            {row.tag && (
              <Badge variant="outline" size="small">
                {row.tag}
              </Badge>
            )}
            {row.channel_info?.is_multi_key && (
              <Badge variant="primary" size="small">
                {row.channel_info.multi_key_size} Keys (
                {row.channel_info.multi_key_mode || 'random'})
              </Badge>
            )}
          </div>
          <div className="text-xs text-ink-muted">
            {t('Group')}: {row.group} · {t('Models')}:{' '}
            {formatNumber(
              row.models ? row.models.split(',').filter(Boolean).length : 0,
              language,
            )}
          </div>
        </div>
      ),
    },
    {
      id: 'status',
      header: t('Status'),
      sortableKey: 'status',
      renderCell: (row) => renderChannelStatus(row.status, t),
    },
    {
      id: 'priority_weight',
      header: `${t('Priority')} / ${t('Weight')}`,
      sortableKey: 'priority',
      renderCell: (row, idx) => (
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-xs">
            P:{row.priority ?? 0} / W:{row.weight ?? 0}
          </span>
          {idx > 0 && (
            <Button
              type="button"
              size="small"
              variant="invisible"
              aria-label={`${t('Move higher priority')} ${row.name}`}
              onClick={() =>
                void handleReorderPriority(row.id, items[idx - 1].id, 'before')
              }
            >
              ↑
            </Button>
          )}
          {idx < items.length - 1 && (
            <Button
              type="button"
              size="small"
              variant="invisible"
              aria-label={`${t('Move lower priority')} ${row.name}`}
              onClick={() =>
                void handleReorderPriority(row.id, items[idx + 1].id, 'after')
              }
            >
              ↓
            </Button>
          )}
        </div>
      ),
    },
    {
      id: 'response_time',
      header: t('Latency'),
      sortableKey: 'response_time',
      renderCell: (row) =>
        row.response_time > 0 ? `${row.response_time} ms` : '—',
    },
    {
      id: 'used_quota',
      header: t('Used'),
      align: 'end',
      sortableKey: 'used_quota',
      renderCell: (row) =>
        formatQuotaWithCurrency(row.used_quota, currency, language),
    },
  ];

  const handleFilterSubmit = (e: FormEvent) => {
    e.preventDefault();
    tableState.updateParams({
      p: null,
      q: (keywordDraft ?? tableState.keyword).trim() || null,
      model: (modelDraft ?? tableState.filters.model).trim() || null,
    });
    setKeywordDraft(null);
    setModelDraft(null);
  };

  const codingPlanBases = CODING_PLAN_BASES_BY_TYPE[formType] ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Channels')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {t(
              'Configure upstream provider channels, drag-and-drop priorities, multi-key pools, and model sync',
            )}
          </Text>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {undoPriorityState && (
            <Button
              type="button"
              variant="default"
              onClick={() => void handleUndoPriority()}
            >
              {t('Undo Priority Move')}
            </Button>
          )}
          <Button
            type="button"
            variant="default"
            onClick={() => setTagDialogOpen(true)}
          >
            {t('Edit by Tag')}
          </Button>
          <Button
            type="button"
            variant="default"
            onClick={() => void handleFixAbilities()}
          >
            {t('Repair Abilities')}
          </Button>
          <Button type="button" variant="primary" onClick={openCreateDrawer}>
            {t('Add Channel')}
          </Button>
        </div>
      </div>

      {/* URL-Bound Search & Filters */}
      <Card padding="normal">
        <form
          onSubmit={handleFilterSubmit}
          className="flex flex-wrap items-end gap-3"
        >
          <FormControl className="min-w-[180px] flex-1">
            <FormControl.Label>{t('Keyword')}</FormControl.Label>
            <TextInput
              value={keywordDraft ?? tableState.keyword}
              onChange={(e) => setKeywordDraft(e.target.value)}
              placeholder={t('Name, ID, tag, or base URL')}
              block
            />
          </FormControl>
          <FormControl className="min-w-[160px] flex-1">
            <FormControl.Label>{t('Model')}</FormControl.Label>
            <TextInput
              value={modelDraft ?? tableState.filters.model}
              onChange={(e) => setModelDraft(e.target.value)}
              placeholder="gpt-4o"
              block
            />
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Status')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Filter by status')}
              value={tableState.filters.status}
              onChange={(e) => tableState.setFilter('status', e.target.value)}
            >
              <NativeSelect.Option value="">{t('All')}</NativeSelect.Option>
              <NativeSelect.Option value="enabled">
                {t('Enabled')}
              </NativeSelect.Option>
              <NativeSelect.Option value="disabled">
                {t('Disabled')}
              </NativeSelect.Option>
            </NativeSelect>
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Provider Type')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Filter by provider type')}
              value={tableState.filters.type}
              onChange={(e) => tableState.setFilter('type', e.target.value)}
            >
              <NativeSelect.Option value="">{t('All')}</NativeSelect.Option>
              {TEXT_CHANNEL_TYPE_GROUPS.map((group) => (
                <optgroup key={group.groupKey} label={t(group.groupKey)}>
                  {group.options.map((opt) => (
                    <NativeSelect.Option
                      key={opt.value}
                      value={String(opt.value)}
                    >
                      {opt.label}
                    </NativeSelect.Option>
                  ))}
                </optgroup>
              ))}
            </NativeSelect>
          </FormControl>
          <Button type="submit" variant="default">
            {t('Search')}
          </Button>
          <Button
            type="button"
            variant="invisible"
            onClick={() => {
              setKeywordDraft(null);
              setModelDraft(null);
              tableState.resetAll();
            }}
          >
            {t('Reset')}
          </Button>
        </form>
      </Card>

      <UrlDataTable
        ariaLabel={t('Channels')}
        items={items}
        total={channelsData?.total ?? 0}
        page={tableState.page}
        pageSize={tableState.pageSize}
        isLoading={isLoading}
        emptyTitle={t('No upstream channels configured')}
        emptyDescription={t(
          'Add an OpenAI, Anthropic, Gemini, or custom upstream channel to route relay traffic.',
        )}
        getRowKey={(row) => row.id}
        columns={columns}
        sortBy={tableState.sortBy}
        sortOrder={tableState.sortOrder}
        onToggleSort={tableState.toggleSort}
        onPageChange={tableState.setPage}
        onPageSizeChange={tableState.setPageSize}
        selectable
        selectedKeys={selectedIds}
        onSelectionChange={setSelectedIds}
        onRowDragStart={(row) => setDragSourceChannelId(row.id)}
        onRowDragOver={(_e, _row) => {
          // Allow drop
        }}
        onRowDrop={(targetRow) => {
          if (dragSourceChannelId && dragSourceChannelId !== targetRow.id) {
            void handleReorderPriority(
              dragSourceChannelId,
              targetRow.id,
              'before',
            );
          }
          setDragSourceChannelId(null);
        }}
        bulkToolbar={
          <Button
            type="button"
            size="small"
            variant="danger"
            onClick={() => void handleBatchDelete()}
          >
            {t('Delete Selected')}
          </Button>
        }
        renderRowActions={(row) => (
          <>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => void handleTestChannel(row)}
            >
              {t('Test')}
            </Button>
            {row.type === 4 && (
              <Button
                type="button"
                size="small"
                variant="default"
                onClick={() => void openChannelOpsDialog(row)}
              >
                {t('Ollama Ops')}
              </Button>
            )}
            {row.type === 57 && (
              <Button
                type="button"
                size="small"
                variant="default"
                onClick={() => void openChannelOpsDialog(row)}
              >
                {t('Codex Ops')}
              </Button>
            )}
            {row.type === 62 && (
              <Button
                type="button"
                size="small"
                variant="default"
                onClick={() => void openChannelOpsDialog(row)}
              >
                {t('vLLM Status')}
              </Button>
            )}
            {row.type === 63 && (
              <Button
                type="button"
                size="small"
                variant="default"
                onClick={() => void openChannelOpsDialog(row)}
              >
                {t('SGLang Status')}
              </Button>
            )}
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => void handleDetectUpstreamUpdates(row)}
            >
              {t('Sync Check')}
            </Button>
            {row.channel_info?.is_multi_key && (
              <Button
                type="button"
                size="small"
                variant="default"
                onClick={() => void openMultiKeyManager(row)}
              >
                {t('Keys')}
              </Button>
            )}
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => openEditDrawer(row)}
            >
              {t('Edit')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="invisible"
              onClick={() => void handleCopyChannel(row)}
            >
              {t('Copy')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => void handleToggleStatus(row)}
            >
              {row.status === 1 ? t('Disable') : t('Enable')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="danger"
              onClick={() => void handleDeleteChannel(row.id)}
            >
              {t('Delete')}
            </Button>
          </>
        )}
      />

      {/* Create / Edit Channel Drawer */}
      {drawerMode !== null && (
        <Drawer
          title={drawerMode === 'create' ? t('Add Channel') : t('Edit Channel')}
          size="large"
          onClose={() => setDrawerMode(null)}
        >
          <Drawer.Body>
            <form
              id="channel-editor-form"
              onSubmit={(e) => void handleSaveChannel(e)}
              className="space-y-4"
            >
              {drawerMode === 'create' && (
                <FormControl>
                  <FormControl.Label>{t('Creation Mode')}</FormControl.Label>
                  <NativeSelect
                    value={formAddMode}
                    onChange={(e) =>
                      setFormAddMode(
                        e.target.value as
                          'single' | 'multi_to_single' | 'batch',
                      )
                    }
                    block
                  >
                    <NativeSelect.Option value="single">
                      {t('Single Channel')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="multi_to_single">
                      {t('Multi-Key Aggregated Channel')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="batch">
                      {t('Batch Create (one channel per key)')}
                    </NativeSelect.Option>
                  </NativeSelect>
                </FormControl>
              )}

              {(formAddMode === 'multi_to_single' ||
                editingChannel?.channel_info?.is_multi_key) && (
                <FormControl>
                  <FormControl.Label>
                    {t('Multi-Key Rotation Strategy')}
                  </FormControl.Label>
                  <NativeSelect
                    value={formMultiKeyMode}
                    onChange={(e) =>
                      setFormMultiKeyMode(
                        e.target.value as 'random' | 'polling',
                      )
                    }
                    block
                  >
                    <NativeSelect.Option value="random">
                      {t('Random')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="polling">
                      {t('Round-Robin Polling')}
                    </NativeSelect.Option>
                  </NativeSelect>
                </FormControl>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl>
                  <FormControl.Label>{t('Provider Type')}</FormControl.Label>
                  <div className="space-y-1.5">
                    <TextInput
                      aria-label={t('Search provider types...')}
                      value={providerSearchQuery}
                      onChange={(e) => setProviderSearchQuery(e.target.value)}
                      placeholder={t('Search provider types...')}
                      block
                    />
                    <NativeSelect
                      aria-label="ChannelProviderTypeSelect"
                      value={String(formType)}
                      onChange={(e) => {
                        const nextType = Number(e.target.value);
                        setFormType(nextType);
                      }}
                      block
                    >
                      {filteredTypeGroups.map((group) => (
                        <optgroup
                          key={group.groupKey}
                          label={t(group.groupKey)}
                        >
                          {group.options.map((opt) => (
                            <NativeSelect.Option
                              key={opt.value}
                              value={String(opt.value)}
                            >
                              {opt.label}
                            </NativeSelect.Option>
                          ))}
                        </optgroup>
                      ))}
                    </NativeSelect>
                  </div>
                </FormControl>

                <FormControl required>
                  <FormControl.Label>{t('Channel Name')}</FormControl.Label>
                  <TextInput
                    aria-label="ChannelNameInput"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="OpenAI Primary"
                    block
                  />
                </FormControl>
              </div>

              <FormControl>
                <FormControl.Label>{t('Base URL')}</FormControl.Label>
                <TextInput
                  aria-label="ChannelBaseUrlInput"
                  value={formBaseUrl}
                  onChange={(e) => setFormBaseUrl(e.target.value)}
                  placeholder={
                    resolveDefaultBaseUrlForType(formType) ||
                    'https://api.openai.com'
                  }
                  block
                />
                {codingPlanBases.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {codingPlanBases.map((presetBase) => (
                      <Button
                        key={presetBase}
                        type="button"
                        size="small"
                        variant="invisible"
                        onClick={() => setFormBaseUrl(presetBase)}
                      >
                        {presetBase}
                      </Button>
                    ))}
                  </div>
                )}
              </FormControl>

              <FormControl
                required={
                  drawerMode === 'create' &&
                  formType !== 4 &&
                  formType !== 58 &&
                  formType !== 62 &&
                  formType !== 63
                }
              >
                <FormControl.Label>
                  {drawerMode === 'edit'
                    ? t('API Key(s) (leave blank to keep existing)')
                    : t('API Key(s) (one per line for multi-key/batch)')}
                </FormControl.Label>
                <Textarea
                  aria-label="ChannelKeyInput"
                  value={formKey}
                  onChange={(e) => setFormKey(e.target.value)}
                  placeholder={
                    formType === 57
                      ? '{"access_token":"...","refresh_token":"...","account_id":"..."}'
                      : 'sk-...'
                  }
                  rows={3}
                  block
                />
              </FormControl>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <FormControl>
                  <FormControl.Label>
                    {t('Groups (comma-separated)')}
                  </FormControl.Label>
                  <TextInput
                    value={formGroup}
                    onChange={(e) => setFormGroup(e.target.value)}
                    placeholder="default,vip"
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>{t('Priority')}</FormControl.Label>
                  <TextInput
                    type="number"
                    value={formPriority}
                    onChange={(e) => setFormPriority(e.target.value)}
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>{t('Weight')}</FormControl.Label>
                  <TextInput
                    type="number"
                    value={formWeight}
                    onChange={(e) => setFormWeight(e.target.value)}
                    block
                  />
                </FormControl>
              </div>

              <FormControl>
                <div className="flex items-center justify-between gap-2">
                  <FormControl.Label>
                    {t('Supported Models (comma-separated)')}
                  </FormControl.Label>
                  <Button
                    type="button"
                    size="small"
                    variant="invisible"
                    disabled={isFetchingFormModels}
                    onClick={() => void handleFetchModelsInForm()}
                  >
                    {isFetchingFormModels
                      ? t('Fetching...')
                      : t('Fetch Upstream Models')}
                  </Button>
                </div>
                <Textarea
                  aria-label="ChannelModelsInput"
                  value={formModels}
                  onChange={(e) => setFormModels(e.target.value)}
                  rows={2}
                  block
                />
              </FormControl>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl>
                  <FormControl.Label>{t('Tag')}</FormControl.Label>
                  <TextInput
                    value={formTag}
                    onChange={(e) => setFormTag(e.target.value)}
                    placeholder="tier-1"
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>{t('Test Model')}</FormControl.Label>
                  <TextInput
                    value={formTestModel}
                    onChange={(e) => setFormTestModel(e.target.value)}
                    placeholder="gpt-4o-mini"
                    block
                  />
                </FormControl>
              </div>

              <FormControl>
                <FormControl.Label>
                  {t('Model Mapping JSON (supports chained redirects)')}
                </FormControl.Label>
                <Textarea
                  value={formModelMapping}
                  onChange={(e) => setFormModelMapping(e.target.value)}
                  placeholder='{"gpt-4": "gpt-4o"}'
                  rows={2}
                  block
                />
              </FormControl>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl>
                  <FormControl.Label>
                    {t('Status Code Mapping')}
                  </FormControl.Label>
                  <TextInput
                    value={formStatusCodeMapping}
                    onChange={(e) => setFormStatusCodeMapping(e.target.value)}
                    placeholder='{"404": "500"}'
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>
                    {t('Extra / Region / API Version')}
                  </FormControl.Label>
                  <TextInput
                    aria-label="ChannelOtherInput"
                    value={formOther}
                    onChange={(e) => setFormOther(e.target.value)}
                    placeholder={
                      formType === 41
                        ? '{"default":"global","claude-sonnet-4-5":"us-east5"}'
                        : formType === 49
                          ? 'bot_id'
                          : '2024-10-21'
                    }
                    block
                  />
                </FormControl>
              </div>

              {/* Provider-Specific Options (AWS Bedrock, Vertex AI, Anthropic, Ollama, AdvancedCustom/vLLM/SGLang) */}
              {formType === 33 && (
                <div className="grid grid-cols-1 gap-3 rounded border border-line p-3 sm:grid-cols-2">
                  <FormControl>
                    <FormControl.Label>AWS Bedrock Mode</FormControl.Label>
                    <NativeSelect
                      value={formAwsBedrockMode}
                      onChange={(e) =>
                        setFormAwsBedrockMode(
                          e.target.value as 'invoke_model' | 'mantle',
                        )
                      }
                      block
                    >
                      <NativeSelect.Option value="invoke_model">
                        InvokeModel (Claude & Amazon Nova)
                      </NativeSelect.Option>
                      <NativeSelect.Option value="mantle">
                        Mantle (OpenAI-Compatible)
                      </NativeSelect.Option>
                    </NativeSelect>
                  </FormControl>
                  <FormControl>
                    <FormControl.Label>AWS Key Type</FormControl.Label>
                    <NativeSelect
                      value={formAwsKeyType}
                      onChange={(e) =>
                        setFormAwsKeyType(e.target.value as 'ak_sk' | 'api_key')
                      }
                      block
                    >
                      <NativeSelect.Option value="ak_sk">
                        AK|SK|Region (SigV4)
                      </NativeSelect.Option>
                      <NativeSelect.Option value="api_key">
                        APIKey|Region
                      </NativeSelect.Option>
                    </NativeSelect>
                  </FormControl>
                </div>
              )}

              {formType === 41 && (
                <div className="grid grid-cols-1 gap-3 rounded border border-line p-3 sm:grid-cols-2">
                  <FormControl>
                    <FormControl.Label>Vertex Auth Mode</FormControl.Label>
                    <NativeSelect
                      value={formVertexKeyType}
                      onChange={(e) =>
                        setFormVertexKeyType(
                          e.target.value as 'json' | 'api_key',
                        )
                      }
                      block
                    >
                      <NativeSelect.Option value="json">
                        GCP Service Account JSON
                      </NativeSelect.Option>
                      <NativeSelect.Option value="api_key">
                        Express API Key
                      </NativeSelect.Option>
                    </NativeSelect>
                  </FormControl>
                  <FormControl>
                    <FormControl.Label>Vertex API Version</FormControl.Label>
                    <NativeSelect
                      value={formVertexApiVersion}
                      onChange={(e) =>
                        setFormVertexApiVersion(
                          e.target.value as 'v1' | 'v1beta1',
                        )
                      }
                      block
                    >
                      <NativeSelect.Option value="v1">v1</NativeSelect.Option>
                      <NativeSelect.Option value="v1beta1">
                        v1beta1
                      </NativeSelect.Option>
                    </NativeSelect>
                  </FormControl>
                </div>
              )}

              {formType === 14 && (
                <div className="flex items-center justify-between rounded border border-line px-3 py-2">
                  <Text size="small">Append ?beta=true on Claude Upstream</Text>
                  <ToggleSwitch
                    checked={formClaudeBetaQuery}
                    onCheckedChange={setFormClaudeBetaQuery}
                  />
                </div>
              )}

              {formType === 4 && (
                <div className="flex items-center justify-between rounded border border-line px-3 py-2">
                  <Text size="small">
                    Use Ollama OpenAI-Compatible /v1/chat/completions
                  </Text>
                  <ToggleSwitch
                    checked={formOllamaOpenAiChat}
                    onCheckedChange={setFormOllamaOpenAiChat}
                  />
                </div>
              )}

              {(formType === 58 || formType === 62 || formType === 63) && (
                <FormControl>
                  <div className="flex items-center justify-between gap-2">
                    <FormControl.Label>
                      {t('Advanced Custom Route Config JSON')}
                    </FormControl.Label>
                    <Button
                      type="button"
                      size="small"
                      variant="invisible"
                      onClick={() =>
                        setFormAdvancedCustomJson(ADVANCED_CUSTOM_TEMPLATE)
                      }
                    >
                      {t('Insert Template')}
                    </Button>
                  </div>
                  <Textarea
                    aria-label="AdvancedCustomConfigInput"
                    value={formAdvancedCustomJson}
                    onChange={(e) => setFormAdvancedCustomJson(e.target.value)}
                    rows={4}
                    block
                  />
                  {advancedCustomError && (
                    <Text size="small" className="text-danger">
                      {advancedCustomError}
                    </Text>
                  )}
                </FormControl>
              )}

              {/* Declarative ParamOverride & HeaderOverride JSON Editors */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl>
                  <div className="flex items-center justify-between gap-2">
                    <FormControl.Label>
                      {t('Parameter Override JSON')}
                    </FormControl.Label>
                    <Button
                      type="button"
                      size="small"
                      variant="invisible"
                      onClick={() =>
                        setFormParamOverride(PARAM_OVERRIDE_TEMPLATE)
                      }
                    >
                      {t('Insert Template')}
                    </Button>
                  </div>
                  <Textarea
                    aria-label="ParamOverrideInput"
                    value={formParamOverride}
                    onChange={(e) => setFormParamOverride(e.target.value)}
                    rows={3}
                    block
                  />
                  {paramOverrideError && (
                    <Text size="small" className="text-danger">
                      {paramOverrideError}
                    </Text>
                  )}
                </FormControl>

                <FormControl>
                  <div className="flex items-center justify-between gap-2">
                    <FormControl.Label>
                      {t('Header Override JSON')}
                    </FormControl.Label>
                    <Button
                      type="button"
                      size="small"
                      variant="invisible"
                      onClick={() =>
                        setFormHeaderOverride(HEADER_OVERRIDE_TEMPLATE)
                      }
                    >
                      {t('Insert Template')}
                    </Button>
                  </div>
                  <Textarea
                    aria-label="HeaderOverrideInput"
                    value={formHeaderOverride}
                    onChange={(e) => setFormHeaderOverride(e.target.value)}
                    rows={3}
                    block
                  />
                  {headerOverrideError && (
                    <Text size="small" className="text-danger">
                      {headerOverrideError}
                    </Text>
                  )}
                </FormControl>
              </div>

              {/* Phase 5 Relay & Protocol Settings */}
              <div className="space-y-3 rounded border border-line p-3">
                <Text weight="medium" size="small">
                  {t('Relay & Protocol Settings')}
                </Text>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex items-center justify-between rounded border border-line px-3 py-2">
                    <Text size="small">{t('Pass-Through Request Body')}</Text>
                    <ToggleSwitch
                      aria-label="PassThroughBodySwitch"
                      checked={formPassThroughBody}
                      onCheckedChange={setFormPassThroughBody}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-2">
                    <Text size="small">
                      {t('Force OpenAI Response Format')}
                    </Text>
                    <ToggleSwitch
                      aria-label="ForceFormatSwitch"
                      checked={formForceFormat}
                      onCheckedChange={setFormForceFormat}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-2">
                    <Text size="small">{t('Thinking to <think> Content')}</Text>
                    <ToggleSwitch
                      aria-label="ThinkingToContentSwitch"
                      checked={formThinkingToContent}
                      onCheckedChange={setFormThinkingToContent}
                    />
                  </div>
                  <FormControl>
                    <FormControl.Label>
                      {t('Tool Loss Policy')}
                    </FormControl.Label>
                    <NativeSelect
                      aria-label="ToolLossPolicySelect"
                      value={formToolLossPolicy}
                      onChange={(e) =>
                        setFormToolLossPolicy(
                          e.target.value as '' | 'allow' | 'safe' | 'strict',
                        )
                      }
                      block
                    >
                      <NativeSelect.Option value="">
                        Default (allow)
                      </NativeSelect.Option>
                      <NativeSelect.Option value="allow">
                        allow
                      </NativeSelect.Option>
                      <NativeSelect.Option value="safe">
                        safe (reject semantic loss)
                      </NativeSelect.Option>
                      <NativeSelect.Option value="strict">
                        strict (reject any loss)
                      </NativeSelect.Option>
                    </NativeSelect>
                  </FormControl>
                </div>

                <FormControl>
                  <div className="flex items-center justify-between gap-2">
                    <FormControl.Label>{t('System Prompt')}</FormControl.Label>
                    <div className="flex items-center gap-2">
                      <Text size="small">{t('System Prompt Override')}</Text>
                      <ToggleSwitch
                        aria-label="SystemPromptOverrideSwitch"
                        checked={formSystemPromptOverride}
                        onCheckedChange={setFormSystemPromptOverride}
                      />
                    </div>
                  </div>
                  <Textarea
                    aria-label="ChannelSystemPromptInput"
                    value={formSystemPrompt}
                    onChange={(e) => setFormSystemPrompt(e.target.value)}
                    rows={2}
                    block
                  />
                </FormControl>
              </div>

              {/* Phase 5 HTTP Transport Settings */}
              <div className="space-y-3 rounded border border-line p-3">
                <Text weight="medium" size="small">
                  {t('HTTP Transport Policy')}
                </Text>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <FormControl>
                    <FormControl.Label>{t('HTTP Protocol')}</FormControl.Label>
                    <NativeSelect
                      aria-label="HttpProtocolSelect"
                      value={formHttpProtocol}
                      onChange={(e) =>
                        setFormHttpProtocol(
                          e.target.value as '' | 'auto' | 'http1',
                        )
                      }
                      block
                    >
                      <NativeSelect.Option value="auto">
                        auto (HTTP/2 + HTTP/1.1)
                      </NativeSelect.Option>
                      <NativeSelect.Option value="http1">
                        http1 (Force HTTP/1.1)
                      </NativeSelect.Option>
                    </NativeSelect>
                  </FormControl>
                  <FormControl>
                    <FormControl.Label>
                      {t('HTTP/2 Connection Shards (1-8)')}
                    </FormControl.Label>
                    <TextInput
                      aria-label="Http2ConnectionShardsInput"
                      type="number"
                      min={1}
                      max={8}
                      value={
                        formHttpProtocol === 'http1' ? '1' : formHttp2Shards
                      }
                      disabled={formHttpProtocol === 'http1'}
                      onChange={(e) => setFormHttp2Shards(e.target.value)}
                      block
                    />
                  </FormControl>
                  <FormControl>
                    <FormControl.Label>
                      {t('Channel Proxy URL')}
                    </FormControl.Label>
                    <TextInput
                      aria-label="ChannelProxyUrlInput"
                      value={formProxyUrl}
                      onChange={(e) => setFormProxyUrl(e.target.value)}
                      placeholder="http://127.0.0.1:7890"
                      block
                    />
                  </FormControl>
                </div>
                <div className="flex items-center justify-between rounded border border-line px-3 py-2">
                  <Text size="small">
                    {t('Skip TLS Certificate Verification')}
                  </Text>
                  <ToggleSwitch
                    aria-label="TlsInsecureSkipVerifySwitch"
                    checked={formTlsInsecureSkipVerify}
                    onCheckedChange={setFormTlsInsecureSkipVerify}
                  />
                </div>
              </div>

              {/* Privacy & Disabled Field Overrides */}
              <div className="space-y-2 rounded border border-line p-3">
                <Text weight="medium" size="small">
                  {t('Privacy & Disabled Field Overrides')}
                </Text>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex items-center justify-between rounded border border-line px-3 py-1.5">
                    <Text size="small">
                      {t('Disable Store (strip store field)')}
                    </Text>
                    <ToggleSwitch
                      checked={formDisableStore}
                      onCheckedChange={setFormDisableStore}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-1.5">
                    <Text size="small">{t('Allow service_tier')}</Text>
                    <ToggleSwitch
                      checked={formAllowServiceTier}
                      onCheckedChange={setFormAllowServiceTier}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-1.5">
                    <Text size="small">{t('Allow inference_geo')}</Text>
                    <ToggleSwitch
                      checked={formAllowInferenceGeo}
                      onCheckedChange={setFormAllowInferenceGeo}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-1.5">
                    <Text size="small">{t('Allow speed')}</Text>
                    <ToggleSwitch
                      checked={formAllowSpeed}
                      onCheckedChange={setFormAllowSpeed}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-1.5">
                    <Text size="small">{t('Allow safety_identifier')}</Text>
                    <ToggleSwitch
                      checked={formAllowSafetyIdentifier}
                      onCheckedChange={setFormAllowSafetyIdentifier}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded border border-line px-3 py-1.5">
                    <Text size="small">
                      {t('Allow stream_options.include_obfuscation')}
                    </Text>
                    <ToggleSwitch
                      checked={formAllowIncludeObfuscation}
                      onCheckedChange={setFormAllowIncludeObfuscation}
                    />
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">
                  {t('Enable Upstream Model Update Detection')}
                </Text>
                <ToggleSwitch
                  checked={formUpstreamCheckEnabled}
                  onCheckedChange={setFormUpstreamCheckEnabled}
                />
              </div>

              {formUpstreamCheckEnabled && (
                <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                  <Text size="small">
                    {t('Automatically Add Newly Discovered Upstream Models')}
                  </Text>
                  <ToggleSwitch
                    checked={formUpstreamAutoAdd}
                    onCheckedChange={setFormUpstreamAutoAdd}
                  />
                </div>
              )}

              <FormControl>
                <FormControl.Label>{t('Remark')}</FormControl.Label>
                <TextInput
                  value={formRemark}
                  onChange={(e) => setFormRemark(e.target.value)}
                  block
                />
              </FormControl>
            </form>
          </Drawer.Body>
          <Drawer.Footer className="flex justify-end gap-2">
            <Button
              type="button"
              variant="default"
              onClick={() => setDrawerMode(null)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="submit"
              form="channel-editor-form"
              variant="primary"
              disabled={isSaving}
            >
              {isSaving ? t('Saving...') : t('Save')}
            </Button>
          </Drawer.Footer>
        </Drawer>
      )}

      {/* Phase 5 Operational Dialog (Ollama / Codex / vLLM / SGLang) */}
      {opsChannel && (
        <Dialog
          title={`#${opsChannel.id} ${opsChannel.name}`}
          onClose={() => {
            setOpsChannel(null);
            setOpsOutput('');
          }}
        >
          <div className="space-y-3">
            {opsChannel.type === 4 && (
              <div className="space-y-3">
                <FormControl>
                  <FormControl.Label>{t('Model')}</FormControl.Label>
                  <TextInput
                    aria-label="OllamaModelNameInput"
                    value={ollamaModelName}
                    onChange={(e) => setOllamaModelName(e.target.value)}
                    placeholder="llama3.3"
                    block
                  />
                </FormControl>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="small"
                    variant="default"
                    disabled={isOpsBusy}
                    onClick={() => void handleOllamaVersion()}
                  >
                    {t('Check Version')}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    variant="primary"
                    disabled={isOpsBusy}
                    onClick={() => void handleOllamaPull()}
                  >
                    {t('Pull Model')}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    variant="danger"
                    disabled={isOpsBusy}
                    onClick={() => void handleOllamaDelete()}
                  >
                    {t('Delete Model')}
                  </Button>
                </div>
              </div>
            )}

            {opsChannel.type === 57 && (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="small"
                  variant="primary"
                  disabled={isOpsBusy}
                  onClick={() => void handleCodexRefresh()}
                >
                  {t('Refresh OAuth')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="default"
                  disabled={isOpsBusy}
                  onClick={() => void handleCodexUsage()}
                >
                  {t('Fetch Usage')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="default"
                  disabled={isOpsBusy}
                  onClick={() => void handleCodexReset()}
                >
                  {t('Reset Rate Limits')}
                </Button>
              </div>
            )}

            {opsOutput && (
              <pre
                className="max-h-64 overflow-auto rounded bg-canvas p-3 font-mono text-xs text-ink"
                data-testid="channel-ops-output"
              >
                {opsOutput}
              </pre>
            )}
          </div>
        </Dialog>
      )}

      {/* Multi-Key Management Dialog */}
      {multiKeyChannel && (
        <Dialog
          title={`${t('Multi-Key Pool')} — ${multiKeyChannel.name}`}
          onClose={() => {
            setMultiKeyChannel(null);
            setMultiKeyData(null);
          }}
        >
          <div className="space-y-4">
            {multiKeyData && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex gap-2">
                    <Badge variant="success" size="small">
                      {t('Enabled')}: {multiKeyData.enabled_count}
                    </Badge>
                    <Badge variant="danger" size="small">
                      {t('Manual Disabled')}:{' '}
                      {multiKeyData.manual_disabled_count}
                    </Badge>
                    <Badge variant="attention" size="small">
                      {t('Auto Disabled')}: {multiKeyData.auto_disabled_count}
                    </Badge>
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      type="button"
                      size="small"
                      variant="default"
                      onClick={() =>
                        void handleMultiKeyAction('enable_all_keys')
                      }
                    >
                      {t('Enable All')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="default"
                      onClick={() =>
                        void handleMultiKeyAction('disable_all_keys')
                      }
                    >
                      {t('Disable All')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="danger"
                      onClick={() =>
                        void handleMultiKeyAction('delete_disabled_keys')
                      }
                    >
                      {t('Purge Auto-Disabled')}
                    </Button>
                  </div>
                </div>
                <div className="max-h-64 divide-y divide-line overflow-y-auto rounded border border-line">
                  {multiKeyData.keys.map((k) => (
                    <div
                      key={k.index}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div>
                        <span className="font-mono">
                          #{k.index} {k.key_preview}
                        </span>
                        {k.reason && (
                          <span className="ml-2 text-ink-muted">
                            ({k.reason})
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {renderChannelStatus(k.status, t)}
                        <Button
                          type="button"
                          size="small"
                          variant="default"
                          onClick={() =>
                            void handleMultiKeyAction(
                              k.status === 1 ? 'disable_key' : 'enable_key',
                              k.index,
                            )
                          }
                        >
                          {k.status === 1 ? t('Disable') : t('Enable')}
                        </Button>
                        <Button
                          type="button"
                          size="small"
                          variant="danger"
                          onClick={() =>
                            void handleMultiKeyAction('delete_key', k.index)
                          }
                        >
                          {t('Delete')}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </Dialog>
      )}

      {/* Upstream Model Update Diff Dialog */}
      {upstreamUpdateResult && (
        <Dialog
          title={`${t('Upstream Model Diff')} — ${upstreamUpdateResult.channel_name}`}
          onClose={() => setUpstreamUpdateResult(null)}
        >
          <div className="space-y-3 text-sm">
            <div>
              <Text weight="medium">
                {t('Added Upstream')} ({upstreamUpdateResult.add_models.length}
                ):
              </Text>
              <div className="mt-1 font-mono text-xs text-ink-muted">
                {upstreamUpdateResult.add_models.join(', ') || t('None')}
              </div>
            </div>
            <div>
              <Text weight="medium">
                {t('Removed Upstream')} (
                {upstreamUpdateResult.remove_models.length}):
              </Text>
              <div className="mt-1 font-mono text-xs text-ink-muted">
                {upstreamUpdateResult.remove_models.join(', ') || t('None')}
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="default"
                onClick={() => setUpstreamUpdateResult(null)}
              >
                {t('Close')}
              </Button>
              {(upstreamUpdateResult.add_models.length > 0 ||
                upstreamUpdateResult.remove_models.length > 0) && (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => void handleApplyUpstreamUpdates()}
                >
                  {t('Apply Diff')}
                </Button>
              )}
            </div>
          </div>
        </Dialog>
      )}

      {/* Batch Edit by Tag Dialog */}
      {tagDialogOpen && (
        <Dialog
          title={t('Batch Edit Channels by Tag')}
          onClose={() => setTagDialogOpen(false)}
        >
          <form
            onSubmit={(e) => void handleSaveTagBatchEdit(e)}
            className="space-y-3"
          >
            <FormControl required>
              <FormControl.Label>{t('Existing Tag')}</FormControl.Label>
              <TextInput
                value={tagTarget}
                onChange={(e) => setTagTarget(e.target.value)}
                placeholder="tier-1"
                block
              />
            </FormControl>
            <FormControl>
              <FormControl.Label>
                {t('Rename Tag (optional)')}
              </FormControl.Label>
              <TextInput
                value={tagNewName}
                onChange={(e) => setTagNewName(e.target.value)}
                block
              />
            </FormControl>
            <div className="grid grid-cols-2 gap-2">
              <FormControl>
                <FormControl.Label>{t('Priority')}</FormControl.Label>
                <TextInput
                  type="number"
                  value={tagPriority}
                  onChange={(e) => setTagPriority(e.target.value)}
                  block
                />
              </FormControl>
              <FormControl>
                <FormControl.Label>{t('Weight')}</FormControl.Label>
                <TextInput
                  type="number"
                  value={tagWeight}
                  onChange={(e) => setTagWeight(e.target.value)}
                  block
                />
              </FormControl>
            </div>
            <FormControl>
              <FormControl.Label>
                {t('Overwrite Models (optional)')}
              </FormControl.Label>
              <TextInput
                value={tagModels}
                onChange={(e) => setTagModels(e.target.value)}
                block
              />
            </FormControl>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="default"
                onClick={() => setTagDialogOpen(false)}
              >
                {t('Cancel')}
              </Button>
              <Button type="submit" variant="primary">
                {t('Apply to Tag')}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
