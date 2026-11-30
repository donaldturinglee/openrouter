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
import {useState, type FormEvent} from 'react';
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

const CHANNEL_TYPE_OPTIONS: ReadonlyArray<{value: number; label: string}> = [
  {value: 1, label: 'OpenAI (1)'},
  {value: 14, label: 'Anthropic Claude (14)'},
  {value: 24, label: 'Google Gemini (24)'},
  {value: 3, label: 'Azure OpenAI (3)'},
  {value: 43, label: 'DeepSeek (43)'},
  {value: 20, label: 'OpenRouter (20)'},
  {value: 4, label: 'Ollama (4)'},
  {value: 25, label: 'Moonshot / Kimi (25)'},
  {value: 26, label: 'Zhipu GLM (26)'},
  {value: 17, label: 'Aliyun DashScope (17)'},
  {value: 40, label: 'SiliconFlow (40)'},
  {value: 41, label: 'Vertex AI (41)'},
  {value: 42, label: 'Mistral (42)'},
  {value: 45, label: 'VolcEngine (45)'},
  {value: 48, label: 'xAI Grok (48)'},
  {value: 57, label: 'Codex OAuth (57)'},
  {value: 58, label: 'Advanced Custom (58)'},
  {value: 60, label: 'New API Upstream (60)'},
  {value: 62, label: 'vLLM (62)'},
  {value: 63, label: 'SGLang (63)'},
  {value: 8, label: 'Custom OpenAI-Compatible (8)'},
];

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
  };

  const openEditDrawer = (ch: ChannelItem) => {
    setDrawerMode('edit');
    setEditingChannel(ch);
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
    try {
      const parsed = ch.settings
        ? (JSON.parse(ch.settings) as Record<string, unknown>)
        : {};
      setFormUpstreamCheckEnabled(
        Boolean(parsed.upstream_model_update_check_enabled),
      );
      setFormUpstreamAutoAdd(Boolean(parsed.upstream_model_update_auto_add));
    } catch {
      setFormUpstreamCheckEnabled(false);
      setFormUpstreamAutoAdd(false);
    }
  };

  const handleSaveChannel = async (e: FormEvent) => {
    e.preventDefault();
    const channelPayload = {
      type: formType,
      name: formName.trim() || `Channel-${formType}`,
      base_url: formBaseUrl.trim(),
      ...(formKey.trim() !== '' ? {key: formKey} : {}),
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
      settings: JSON.stringify({
        upstream_model_update_check_enabled: formUpstreamCheckEnabled,
        upstream_model_update_auto_add: formUpstreamAutoAdd,
      }),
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
              {CHANNEL_TYPE_OPTIONS.map((opt) => (
                <NativeSelect.Option key={opt.value} value={String(opt.value)}>
                  {opt.label}
                </NativeSelect.Option>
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
                  <NativeSelect
                    value={String(formType)}
                    onChange={(e) => setFormType(Number(e.target.value))}
                    block
                  >
                    {CHANNEL_TYPE_OPTIONS.map((opt) => (
                      <NativeSelect.Option
                        key={opt.value}
                        value={String(opt.value)}
                      >
                        {opt.label}
                      </NativeSelect.Option>
                    ))}
                  </NativeSelect>
                </FormControl>

                <FormControl required>
                  <FormControl.Label>{t('Channel Name')}</FormControl.Label>
                  <TextInput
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
                  value={formBaseUrl}
                  onChange={(e) => setFormBaseUrl(e.target.value)}
                  placeholder={
                    defaultBaseUrls?.[String(formType)] ||
                    'https://api.openai.com'
                  }
                  block
                />
              </FormControl>

              <FormControl required={drawerMode === 'create'}>
                <FormControl.Label>
                  {drawerMode === 'edit'
                    ? t('API Key(s) (leave blank to keep existing)')
                    : t('API Key(s) (one per line for multi-key/batch)')}
                </FormControl.Label>
                <Textarea
                  value={formKey}
                  onChange={(e) => setFormKey(e.target.value)}
                  placeholder="sk-..."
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
                    value={formOther}
                    onChange={(e) => setFormOther(e.target.value)}
                    placeholder="2024-10-21"
                    block
                  />
                </FormControl>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl>
                  <FormControl.Label>
                    {t('Parameter Override JSON')}
                  </FormControl.Label>
                  <Textarea
                    value={formParamOverride}
                    onChange={(e) => setFormParamOverride(e.target.value)}
                    rows={2}
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>
                    {t('Header Override JSON')}
                  </FormControl.Label>
                  <Textarea
                    value={formHeaderOverride}
                    onChange={(e) => setFormHeaderOverride(e.target.value)}
                    rows={2}
                    block
                  />
                </FormControl>
              </div>

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">
                  {t('Enable Upstream Model Update Detection')}
                </Text>
                <Switch
                  checked={formUpstreamCheckEnabled}
                  onCheckedChange={setFormUpstreamCheckEnabled}
                />
              </div>

              {formUpstreamCheckEnabled && (
                <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                  <Text size="small">
                    {t('Automatically Add Newly Discovered Upstream Models')}
                  </Text>
                  <Switch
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
