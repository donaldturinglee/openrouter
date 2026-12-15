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
import {ModelsNavTabs} from '@/features/models/ModelsNavTabs';
import {useTranslation} from '@/stores/locale';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatNumber} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface ModelMetadataItem {
  id: number;
  model_name: string;
  description: string;
  icon: string;
  tags: string;
  vendor_id: number;
  endpoints: string;
  supported_endpoints: string[];
  status: number;
  sync_official: number;
  name_rule: number;
  bound_channels: Array<{name: string; type: number}>;
  matched_models: string[];
  matched_count: number;
  has_metadata: boolean;
  configured_channel_count: number;
  square_state: 'visible' | 'unavailable' | 'hidden' | 'partial';
}

interface ModelsMetaPageResponse {
  items: ModelMetadataItem[];
  total: number;
  page: number;
  page_size: number;
  vendor_counts: Record<string, number>;
}

interface VendorOptionItem {
  id: number;
  name: string;
}

interface SyncPreviewData {
  vendors_to_create: string[];
  models_to_create: Array<{model_name: string; vendor_name: string}>;
  models_to_update: Array<{model_name: string; vendor_name: string}>;
  skipped_models: string[];
}

interface PrefillGroupItem {
  id: number;
  name: string;
  type: string;
  items: unknown;
  description: string;
}

function renderSquareStateBadge(
  state: ModelMetadataItem['square_state'],
  t: (k: string) => string,
) {
  switch (state) {
    case 'visible':
      return (
        <Badge variant="success" size="small">
          {t('Visible')}
        </Badge>
      );
    case 'partial':
      return (
        <Badge variant="attention" size="small">
          {t('Partial')}
        </Badge>
      );
    case 'hidden':
      return (
        <Badge variant="danger" size="small">
          {t('Hidden')}
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" size="small">
          {t('Unavailable')}
        </Badge>
      );
  }
}

function renderNameRuleLabel(rule: number, t: (k: string) => string): string {
  switch (rule) {
    case 1:
      return t('Prefix');
    case 2:
      return t('Contains');
    case 3:
      return t('Suffix');
    default:
      return t('Exact');
  }
}

/** Admin model metadata & official sync management page (`/models/metadata`). */
export function ModelsMetadataPage() {
  const {t, language} = useTranslation();

  const tableState = useUrlTableState<'vendor' | 'status' | 'sync_official'>({
    defaultPageSize: 20,
    filterKeys: ['vendor', 'status', 'sync_official'],
  });
  const [keywordDraft, setKeywordDraft] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string | number>>(
    () => new Set(),
  );

  // Create / Edit Drawer
  const [drawerMode, setDrawerMode] = useState<'create' | 'edit' | null>(null);
  const [editingModel, setEditingModel] = useState<ModelMetadataItem | null>(
    null,
  );
  const [formModelName, setFormModelName] = useState('');
  const [formNameRule, setFormNameRule] = useState(0);
  const [formVendorId, setFormVendorId] = useState(0);
  const [formIcon, setFormIcon] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formTags, setFormTags] = useState('');
  const [formEndpoints, setFormEndpoints] = useState('openai');
  const [formSyncOfficial, setFormSyncOfficial] = useState(true);
  const [formStatusEnabled, setFormStatusEnabled] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  // Sync & Missing Dialogs
  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [syncPreview, setSyncPreview] = useState<SyncPreviewData | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [missingDialogOpen, setMissingDialogOpen] = useState(false);
  const [missingModels, setMissingModels] = useState<string[]>([]);

  // Prefill Groups Dialog
  const [prefillDialogOpen, setPrefillDialogOpen] = useState(false);
  const [prefillName, setPrefillName] = useState('');
  const [prefillType, setPrefillType] = useState<'model' | 'tag' | 'endpoint'>(
    'tag',
  );
  const [prefillItemsStr, setPrefillItemsStr] = useState('Chat,Vision,Tools');

  const hasSearch =
    tableState.keyword !== '' ||
    tableState.filters.vendor !== '' ||
    tableState.filters.status !== '' ||
    tableState.filters.sync_official !== '';

  const {
    data: modelsData,
    isLoading,
    mutate: reloadModels,
  } = useSWR<ModelsMetaPageResponse>(
    [
      'admin-models-meta',
      tableState.page,
      tableState.pageSize,
      tableState.keyword,
      tableState.filters.vendor,
      tableState.filters.status,
      tableState.filters.sync_official,
    ],
    async () => {
      // Note trailing slash on `/api/models/` for AdminAuth metadata listing!
      const endpoint = hasSearch ? '/api/models/search' : '/api/models/';
      const params: Record<string, string | number> = {
        p: tableState.page,
        page_size: tableState.pageSize,
      };
      if (tableState.keyword) {
        params.keyword = tableState.keyword;
      }
      if (tableState.filters.vendor) {
        params.vendor = tableState.filters.vendor;
      }
      if (tableState.filters.status) {
        params.status = tableState.filters.status;
      }
      if (tableState.filters.sync_official) {
        params.sync_official = tableState.filters.sync_official;
      }
      const res = await api.get<ApiEnvelope<ModelsMetaPageResponse>>(endpoint, {
        params,
        disableDuplicate: true,
      });
      return (
        requireServerSuccess(res.data).data ?? {
          items: [],
          total: 0,
          page: 1,
          page_size: tableState.pageSize,
          vendor_counts: {},
        }
      );
    },
  );

  const {data: vendorsList} = useSWR<VendorOptionItem[]>(
    ['admin-vendors-options'],
    async () => {
      const res = await api.get<ApiEnvelope<{items: VendorOptionItem[]}>>(
        '/api/vendors/?page_size=200',
      );
      return requireServerSuccess(res.data).data?.items ?? [];
    },
  );

  const {data: prefillGroups, mutate: reloadPrefillGroups} = useSWR<
    PrefillGroupItem[]
  >(['admin-prefill-groups'], async () => {
    const res =
      await api.get<ApiEnvelope<PrefillGroupItem[]>>('/api/prefill_group');
    return requireServerSuccess(res.data).data ?? [];
  });

  const vendorNameById = new Map<number, string>();
  for (const v of vendorsList ?? []) {
    vendorNameById.set(v.id, v.name);
  }

  const openCreateDrawer = (prefillModelName = '') => {
    setDrawerMode('create');
    setEditingModel(null);
    setFormModelName(prefillModelName);
    setFormNameRule(0);
    setFormVendorId(0);
    setFormIcon('');
    setFormDescription('');
    setFormTags('');
    setFormEndpoints('openai');
    setFormSyncOfficial(true);
    setFormStatusEnabled(true);
  };

  const openEditDrawer = (item: ModelMetadataItem) => {
    if (!item.has_metadata || item.id <= 0) {
      openCreateDrawer(item.model_name);
      return;
    }
    setDrawerMode('edit');
    setEditingModel(item);
    setFormModelName(item.model_name);
    setFormNameRule(item.name_rule);
    setFormVendorId(item.vendor_id);
    setFormIcon(item.icon);
    setFormDescription(item.description);
    setFormTags(item.tags);
    setFormEndpoints(item.supported_endpoints.join(','));
    setFormSyncOfficial(item.sync_official === 1);
    setFormStatusEnabled(item.status === 1);
  };

  const handleSaveModelMeta = async (e: FormEvent) => {
    e.preventDefault();
    const payload = {
      model_name: formModelName.trim(),
      name_rule: formNameRule,
      vendor_id: formVendorId,
      icon: formIcon.trim(),
      description: formDescription.trim(),
      tags: formTags.trim(),
      supported_endpoints: formEndpoints
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      sync_official: formSyncOfficial ? 1 : 0,
      status: formStatusEnabled ? 1 : 2,
    };

    setIsSaving(true);
    try {
      if (drawerMode === 'create') {
        const res = await api.post<ApiEnvelope<ModelMetadataItem>>(
          '/api/models/',
          payload,
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Model metadata created'));
      } else if (drawerMode === 'edit' && editingModel) {
        const res = await api.post<ApiEnvelope<ModelMetadataItem>>(
          `/api/models/${editingModel.id}`,
          payload,
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Update successful'));
      }
      setDrawerMode(null);
      await reloadModels();
    } catch (error) {
      handleServerError(error, t('Failed to save model metadata'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleOpenOfficialSync = async () => {
    setSyncDialogOpen(true);
    try {
      const res = await api.get<ApiEnvelope<SyncPreviewData>>(
        '/api/models/sync_upstream/preview',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      setSyncPreview(requireServerSuccess(res.data).data ?? null);
    } catch (error) {
      handleServerError(error, t('Failed to preview official sync'));
    }
  };

  const handleApplyOfficialSync = async () => {
    setIsSyncing(true);
    try {
      const res = await api.post<
        ApiEnvelope<{
          created_vendors: number;
          created_models: number;
          updated_models: number;
          skipped_models: number;
        }>
      >('/api/models/sync_upstream', {}, {skipErrorHandler: true});
      const stats = requireServerSuccess(res.data).data;
      setSyncDialogOpen(false);
      toast.success(
        `${t('Official sync completed')}: +${stats?.created_models ?? 0} / ~${stats?.updated_models ?? 0}`,
      );
      await reloadModels();
    } catch (error) {
      handleServerError(error, t('Official sync failed'));
    } finally {
      setIsSyncing(false);
    }
  };

  const handleOpenMissingModels = async () => {
    setMissingDialogOpen(true);
    try {
      const res = await api.get<ApiEnvelope<string[]>>('/api/models/missing', {
        disableDuplicate: true,
        skipErrorHandler: true,
      });
      setMissingModels(requireServerSuccess(res.data).data ?? []);
    } catch (error) {
      handleServerError(error, t('Failed to detect missing models'));
    }
  };

  const handleDeleteOne = async (id: number) => {
    if (id <= 0) {
      return;
    }
    try {
      const res = await api.delete<ApiEnvelope<null>>(`/api/models/${id}`, {
        skipErrorHandler: true,
      });
      requireServerSuccess(res.data);
      toast.success(t('Model metadata deleted'));
      await reloadModels();
    } catch (error) {
      handleServerError(error, t('Failed to delete model metadata'));
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds)
      .map((v) => Number(v))
      .filter((id) => id > 0);
    if (ids.length === 0) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<{deleted: number}>>(
        '/api/models/delete',
        {ids},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setSelectedIds(new Set());
      toast.success(t('Selected model metadata deleted'));
      await reloadModels();
    } catch (error) {
      handleServerError(error, t('Failed to delete model metadata'));
    }
  };

  const handleCreatePrefillGroup = async (e: FormEvent) => {
    e.preventDefault();
    if (!prefillName.trim()) {
      return;
    }
    const items = prefillItemsStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const res = await api.post<ApiEnvelope<PrefillGroupItem>>(
        '/api/prefill_group',
        {
          name: prefillName.trim(),
          type: prefillType,
          items,
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setPrefillName('');
      toast.success(t('Prefill group created'));
      await reloadPrefillGroups();
    } catch (error) {
      handleServerError(error, t('Failed to create prefill group'));
    }
  };

  const handleDeletePrefillGroup = async (id: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(
        `/api/prefill_group/${id}`,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      await reloadPrefillGroups();
    } catch (error) {
      handleServerError(error, t('Failed to delete prefill group'));
    }
  };

  const columns: UrlDataTableColumn<ModelMetadataItem>[] = [
    {
      id: 'model_name',
      header: t('Model'),
      renderCell: (row) => (
        <div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Text weight="medium" className="font-mono">
              {row.model_name}
            </Text>
            <Badge variant="outline" size="small">
              {renderNameRuleLabel(row.name_rule, t)}
            </Badge>
            {!row.has_metadata && (
              <Badge variant="attention" size="small">
                {t('Unconfigured')}
              </Badge>
            )}
          </div>
          {row.description && (
            <div className="line-clamp-1 text-xs text-ink-muted">
              {row.description}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'vendor',
      header: t('Vendor'),
      renderCell: (row) =>
        row.vendor_id > 0
          ? (vendorNameById.get(row.vendor_id) ?? `#${row.vendor_id}`)
          : '—',
    },
    {
      id: 'square_state',
      header: t('Square State'),
      renderCell: (row) => renderSquareStateBadge(row.square_state, t),
    },
    {
      id: 'channels',
      header: t('Channels'),
      renderCell: (row) => formatNumber(row.configured_channel_count, language),
    },
    {
      id: 'tags',
      header: t('Tags'),
      renderCell: (row) => (
        <span className="text-xs text-ink-muted">{row.tags || '—'}</span>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <ModelsNavTabs />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Model Metadata')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {t(
              'Manage model display metadata, pattern rules, Model Square visibility, and official catalog sync',
            )}
          </Text>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="default"
            onClick={() => setPrefillDialogOpen(true)}
          >
            {t('Prefill Groups')}
          </Button>
          <Button
            type="button"
            variant="default"
            onClick={() => void handleOpenMissingModels()}
          >
            {t('Missing Models')}
          </Button>
          <Button
            type="button"
            variant="default"
            onClick={() => void handleOpenOfficialSync()}
          >
            {t('Sync Official')}
          </Button>
          <Button
            type="button"
            variant="primary"
            onClick={() => openCreateDrawer()}
          >
            {t('Add Model Metadata')}
          </Button>
        </div>
      </div>

      {/* URL-Bound Filters */}
      <Card padding="normal">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            tableState.setKeyword(keywordDraft ?? tableState.keyword);
            setKeywordDraft(null);
          }}
          className="flex flex-wrap items-end gap-3"
        >
          <FormControl className="min-w-[200px] flex-1">
            <FormControl.Label>{t('Keyword')}</FormControl.Label>
            <TextInput
              value={keywordDraft ?? tableState.keyword}
              onChange={(e) => setKeywordDraft(e.target.value)}
              placeholder={t('Model name, tag, or description')}
              block
            />
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Vendor')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Filter by vendor')}
              value={tableState.filters.vendor}
              onChange={(e) => tableState.setFilter('vendor', e.target.value)}
            >
              <NativeSelect.Option value="">{t('All')}</NativeSelect.Option>
              {(vendorsList ?? []).map((v) => (
                <NativeSelect.Option key={v.id} value={String(v.id)}>
                  {v.name}
                </NativeSelect.Option>
              ))}
            </NativeSelect>
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Status')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Filter by metadata status')}
              value={tableState.filters.status}
              onChange={(e) => tableState.setFilter('status', e.target.value)}
            >
              <NativeSelect.Option value="">{t('All')}</NativeSelect.Option>
              <NativeSelect.Option value="1">
                {t('Enabled')}
              </NativeSelect.Option>
              <NativeSelect.Option value="2">{t('Hidden')}</NativeSelect.Option>
            </NativeSelect>
          </FormControl>
          <Button type="submit" variant="default">
            {t('Search')}
          </Button>
          {hasSearch && (
            <Button
              type="button"
              variant="invisible"
              onClick={() => {
                setKeywordDraft(null);
                tableState.resetAll();
              }}
            >
              {t('Reset')}
            </Button>
          )}
        </form>
      </Card>

      <UrlDataTable
        ariaLabel={t('Model Metadata')}
        items={modelsData?.items ?? []}
        total={modelsData?.total ?? 0}
        page={tableState.page}
        pageSize={tableState.pageSize}
        isLoading={isLoading}
        emptyTitle={t('No model metadata records')}
        emptyDescription={t(
          'Sync from the official catalog or create custom model metadata rules.',
        )}
        getRowKey={(row) =>
          row.id > 0 ? row.id : `synthetic:${row.model_name}`
        }
        columns={columns}
        onPageChange={tableState.setPage}
        onPageSizeChange={tableState.setPageSize}
        selectable
        selectedKeys={selectedIds}
        onSelectionChange={setSelectedIds}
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
              onClick={() => openEditDrawer(row)}
            >
              {row.has_metadata ? t('Edit') : t('Configure')}
            </Button>
            {row.id > 0 && (
              <Button
                type="button"
                size="small"
                variant="danger"
                onClick={() => void handleDeleteOne(row.id)}
              >
                {t('Delete')}
              </Button>
            )}
          </>
        )}
      />

      {/* Create / Edit Drawer */}
      {drawerMode !== null && (
        <Drawer
          title={
            drawerMode === 'create'
              ? t('Add Model Metadata')
              : t('Edit Model Metadata')
          }
          size="large"
          onClose={() => setDrawerMode(null)}
        >
          <Drawer.Body>
            <form
              id="model-meta-form"
              onSubmit={(e) => void handleSaveModelMeta(e)}
              className="space-y-4"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl required>
                  <FormControl.Label>
                    {t('Model Name / Pattern')}
                  </FormControl.Label>
                  <TextInput
                    value={formModelName}
                    onChange={(e) => setFormModelName(e.target.value)}
                    placeholder="gpt-4o"
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>{t('Matching Rule')}</FormControl.Label>
                  <NativeSelect
                    value={String(formNameRule)}
                    onChange={(e) => setFormNameRule(Number(e.target.value))}
                    block
                  >
                    <NativeSelect.Option value="0">
                      {t('Exact Match (0)')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="1">
                      {t('Prefix Match (1)')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="3">
                      {t('Suffix Match (3)')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="2">
                      {t('Contains Match (2)')}
                    </NativeSelect.Option>
                  </NativeSelect>
                </FormControl>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormControl>
                  <FormControl.Label>{t('Vendor')}</FormControl.Label>
                  <NativeSelect
                    value={String(formVendorId)}
                    onChange={(e) => setFormVendorId(Number(e.target.value))}
                    block
                  >
                    <NativeSelect.Option value="0">
                      {t('Unassigned')}
                    </NativeSelect.Option>
                    {(vendorsList ?? []).map((v) => (
                      <NativeSelect.Option key={v.id} value={String(v.id)}>
                        {v.name}
                      </NativeSelect.Option>
                    ))}
                  </NativeSelect>
                </FormControl>
                <FormControl>
                  <FormControl.Label>{t('Icon Identifier')}</FormControl.Label>
                  <TextInput
                    value={formIcon}
                    onChange={(e) => setFormIcon(e.target.value)}
                    placeholder="OpenAI"
                    block
                  />
                </FormControl>
              </div>

              <FormControl>
                <FormControl.Label>{t('Description')}</FormControl.Label>
                <Textarea
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  rows={2}
                  block
                />
              </FormControl>

              <FormControl>
                <FormControl.Label>
                  {t('Capability Tags (comma-separated)')}
                </FormControl.Label>
                <TextInput
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="Chat,Vision,Tools"
                  block
                />
                {(prefillGroups ?? []).filter((g) => g.type === 'tag').length >
                  0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {(prefillGroups ?? [])
                      .filter((g) => g.type === 'tag')
                      .map((g) => (
                        <Button
                          key={g.id}
                          type="button"
                          size="small"
                          variant="invisible"
                          onClick={() => {
                            if (Array.isArray(g.items)) {
                              setFormTags(g.items.map(String).join(','));
                            }
                          }}
                        >
                          + {g.name}
                        </Button>
                      ))}
                  </div>
                )}
              </FormControl>

              <FormControl>
                <FormControl.Label>
                  {t('Supported Endpoints (comma-separated)')}
                </FormControl.Label>
                <TextInput
                  value={formEndpoints}
                  onChange={(e) => setFormEndpoints(e.target.value)}
                  placeholder="openai,anthropic,gemini"
                  block
                />
              </FormControl>

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">
                  {t('Allow Official Upstream Sync Overwrites')}
                </Text>
                <Switch
                  checked={formSyncOfficial}
                  onCheckedChange={setFormSyncOfficial}
                />
              </div>

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">{t('Visible in Model Square')}</Text>
                <Switch
                  checked={formStatusEnabled}
                  onCheckedChange={setFormStatusEnabled}
                />
              </div>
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
              form="model-meta-form"
              variant="primary"
              disabled={isSaving}
            >
              {isSaving ? t('Saving...') : t('Save')}
            </Button>
          </Drawer.Footer>
        </Drawer>
      )}

      {/* Official Sync Preview Dialog */}
      {syncDialogOpen && (
        <Dialog
          title={t('Official Catalog Sync Preview')}
          onClose={() => setSyncDialogOpen(false)}
        >
          <div className="space-y-3 text-sm">
            {syncPreview && (
              <div className="bg-surface-subtle space-y-2 rounded border border-line p-3">
                <div>
                  {t('Vendors to create')}:{' '}
                  {syncPreview.vendors_to_create.join(', ') || t('None')}
                </div>
                <div>
                  {t('Models to create')}:{' '}
                  {formatNumber(syncPreview.models_to_create.length, language)}
                </div>
                <div>
                  {t('Models to update')}:{' '}
                  {formatNumber(syncPreview.models_to_update.length, language)}
                </div>
                <div>
                  {t('Pinned local models skipped (sync_official = 0)')}:{' '}
                  {formatNumber(syncPreview.skipped_models.length, language)}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="default"
                onClick={() => setSyncDialogOpen(false)}
              >
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={isSyncing}
                onClick={() => void handleApplyOfficialSync()}
              >
                {isSyncing ? t('Syncing...') : t('Apply Official Sync')}
              </Button>
            </div>
          </div>
        </Dialog>
      )}

      {/* Missing Models Dialog */}
      {missingDialogOpen && (
        <Dialog
          title={t('Configured Channel Models Missing Metadata')}
          onClose={() => setMissingDialogOpen(false)}
        >
          <div className="space-y-3 text-sm">
            {missingModels.length === 0 ? (
              <Text className="text-ink-muted">
                {t(
                  'Every configured channel model is covered by metadata rules.',
                )}
              </Text>
            ) : (
              <ul className="max-h-60 divide-y divide-line overflow-y-auto rounded border border-line">
                {missingModels.map((name) => (
                  <li
                    key={name}
                    className="flex items-center justify-between gap-2 px-3 py-2"
                  >
                    <span className="font-mono text-xs">{name}</span>
                    <Button
                      type="button"
                      size="small"
                      variant="default"
                      onClick={() => {
                        setMissingDialogOpen(false);
                        openCreateDrawer(name);
                      }}
                    >
                      {t('Create Metadata')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Dialog>
      )}

      {/* Prefill Groups Manager Dialog */}
      {prefillDialogOpen && (
        <Dialog
          title={t('Prefill Groups')}
          onClose={() => setPrefillDialogOpen(false)}
        >
          <div className="space-y-4">
            <form
              onSubmit={(e) => void handleCreatePrefillGroup(e)}
              className="space-y-2 rounded border border-line p-3"
            >
              <div className="grid grid-cols-2 gap-2">
                <FormControl required>
                  <FormControl.Label>{t('Group Name')}</FormControl.Label>
                  <TextInput
                    value={prefillName}
                    onChange={(e) => setPrefillName(e.target.value)}
                    placeholder={t('Multimodal Tags')}
                    block
                  />
                </FormControl>
                <FormControl>
                  <FormControl.Label>{t('Type')}</FormControl.Label>
                  <NativeSelect
                    value={prefillType}
                    onChange={(e) =>
                      setPrefillType(
                        e.target.value as 'model' | 'tag' | 'endpoint',
                      )
                    }
                    block
                  >
                    <NativeSelect.Option value="tag">
                      {t('tag')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="model">
                      {t('model')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="endpoint">
                      {t('endpoint')}
                    </NativeSelect.Option>
                  </NativeSelect>
                </FormControl>
              </div>
              <FormControl>
                <FormControl.Label>
                  {t('Items (comma-separated)')}
                </FormControl.Label>
                <TextInput
                  value={prefillItemsStr}
                  onChange={(e) => setPrefillItemsStr(e.target.value)}
                  block
                />
              </FormControl>
              <div className="flex justify-end">
                <Button type="submit" size="small" variant="primary">
                  {t('Add Prefill Group')}
                </Button>
              </div>
            </form>

            <div className="max-h-52 divide-y divide-line overflow-y-auto rounded border border-line text-xs">
              {(prefillGroups ?? []).map((g) => (
                <div
                  key={g.id}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <div>
                    <span className="font-medium">{g.name}</span>{' '}
                    <Badge variant="outline" size="small">
                      {g.type}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    size="small"
                    variant="danger"
                    onClick={() => void handleDeletePrefillGroup(g.id)}
                  >
                    {t('Delete')}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
