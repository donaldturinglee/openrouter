import {
  Badge,
  Button,
  Card,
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
import {AutoGroupOrderEditor} from '@/features/keys/AutoGroupOrderEditor';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatQuotaWithCurrency, formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface RelayTokenItem {
  id: number;
  user_id: number;
  key: string;
  status: number;
  name: string;
  created_time: number;
  accessed_time: number;
  expired_time: number;
  remain_quota: number;
  unlimited_quota: boolean;
  model_limits_enabled: boolean;
  model_limits: string;
  allow_ips: string;
  used_quota: number;
  group: string;
  cross_group_retry: boolean;
  auto_groups: string[] | null;
  allow_user_quota_query: boolean;
}

interface TokensPageResponse {
  page: number;
  page_size: number;
  total: number;
  items: RelayTokenItem[];
}

interface AutoGroupsOptionResponse {
  groups: string[];
  max_count: number;
}

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  return false;
}

function renderTokenStatusBadge(status: number, t: (k: string) => string) {
  switch (status) {
    case 1:
      return (
        <Badge variant="success" size="small">
          {t('Enabled')}
        </Badge>
      );
    case 2:
      return (
        <Badge variant="danger" size="small">
          {t('Disabled')}
        </Badge>
      );
    case 3:
      return (
        <Badge variant="attention" size="small">
          {t('Expired')}
        </Badge>
      );
    case 4:
      return (
        <Badge variant="attention" size="small">
          {t('Exhausted')}
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" size="small">
          {String(status)}
        </Badge>
      );
  }
}

/** Relay API keys management page (`/keys`). */
export function KeysPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);

  const tableState = useUrlTableState<'token'>({
    defaultPageSize: 20,
    filterKeys: ['token'],
  });
  const [searchDraft, setSearchDraft] = useState<string | null>(null);
  const [tokenSubstrDraft, setTokenSubstrDraft] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string | number>>(
    () => new Set(),
  );
  const [revealedKeys, setRevealedKeys] = useState<Record<number, string>>({});

  // Create / Edit Drawer state
  const [drawerMode, setDrawerMode] = useState<'create' | 'edit' | null>(null);
  const [editingToken, setEditingToken] = useState<RelayTokenItem | null>(null);
  const [formName, setFormName] = useState('');
  const [formGroup, setFormGroup] = useState('');
  const [formAutoGroups, setFormAutoGroups] = useState<string[]>([]);
  const [formCrossGroupRetry, setFormCrossGroupRetry] = useState(false);
  const [formUnlimitedQuota, setFormUnlimitedQuota] = useState(true);
  const [formRemainQuota, setFormRemainQuota] = useState('500000');
  const [formNeverExpires, setFormNeverExpires] = useState(true);
  const [formExpiredDateTime, setFormExpiredDateTime] = useState('');
  const [formModelLimitsEnabled, setFormModelLimitsEnabled] = useState(false);
  const [formModelLimits, setFormModelLimits] = useState('');
  const [formAllowIps, setFormAllowIps] = useState('');
  const [formAllowUserQuotaQuery, setFormAllowUserQuotaQuery] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  const hasSearch =
    tableState.keyword !== '' || tableState.filters.token !== '';

  const {
    data: tokensData,
    isLoading,
    mutate: reloadTokens,
  } = useSWR<TokensPageResponse>(
    [
      'relay-tokens',
      tableState.page,
      tableState.pageSize,
      tableState.keyword,
      tableState.filters.token,
    ],
    async () => {
      const endpoint = hasSearch ? '/api/token/search' : '/api/token/';
      const params: Record<string, string | number> = {
        p: tableState.page,
        page_size: tableState.pageSize,
      };
      if (tableState.keyword) {
        params.keyword = tableState.keyword;
      }
      if (tableState.filters.token) {
        params.token = tableState.filters.token;
      }
      const res = await api.get<ApiEnvelope<TokensPageResponse>>(endpoint, {
        params,
        disableDuplicate: true,
      });
      return (
        requireServerSuccess(res.data).data ?? {
          page: 1,
          page_size: tableState.pageSize,
          total: 0,
          items: [],
        }
      );
    },
  );

  const {data: usableGroupsData} = useSWR<Record<string, string>>(
    ['user-self-groups'],
    async () => {
      const res = await api.get<ApiEnvelope<Record<string, string>>>(
        '/api/user/self/groups',
      );
      return requireServerSuccess(res.data).data ?? {default: 'Default group'};
    },
  );

  const {data: autoGroupOptions} = useSWR<AutoGroupsOptionResponse>(
    ['token-auto-groups'],
    async () => {
      const res = await api.get<ApiEnvelope<AutoGroupsOptionResponse>>(
        '/api/token/auto_groups',
      );
      return (
        requireServerSuccess(res.data).data ?? {
          groups: ['default'],
          max_count: 5,
        }
      );
    },
  );

  const {data: availableModels} = useSWR<string[]>(
    ['user-available-models'],
    async () => {
      const res = await api.get<ApiEnvelope<string[]>>('/api/user/models');
      return requireServerSuccess(res.data).data ?? [];
    },
  );

  const openCreateDrawer = () => {
    setDrawerMode('create');
    setEditingToken(null);
    setFormName('');
    setFormGroup('');
    setFormAutoGroups([]);
    setFormCrossGroupRetry(false);
    setFormUnlimitedQuota(true);
    setFormRemainQuota('500000');
    setFormNeverExpires(true);
    setFormExpiredDateTime('');
    setFormModelLimitsEnabled(false);
    setFormModelLimits('');
    setFormAllowIps('');
    setFormAllowUserQuotaQuery(true);
  };

  const openEditDrawer = (item: RelayTokenItem) => {
    setDrawerMode('edit');
    setEditingToken(item);
    setFormName(item.name);
    setFormGroup(item.group);
    setFormAutoGroups(item.auto_groups ?? []);
    setFormCrossGroupRetry(item.cross_group_retry);
    setFormUnlimitedQuota(item.unlimited_quota);
    setFormRemainQuota(String(item.remain_quota));
    if (item.expired_time === -1 || item.expired_time <= 0) {
      setFormNeverExpires(true);
      setFormExpiredDateTime('');
    } else {
      setFormNeverExpires(false);
      const iso = new Date(item.expired_time * 1000).toISOString().slice(0, 16);
      setFormExpiredDateTime(iso);
    }
    setFormModelLimitsEnabled(item.model_limits_enabled);
    setFormModelLimits(item.model_limits);
    setFormAllowIps(item.allow_ips);
    setFormAllowUserQuotaQuery(item.allow_user_quota_query);
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const nextKw = (searchDraft ?? tableState.keyword).trim();
    const nextTok = (tokenSubstrDraft ?? tableState.filters.token).trim();
    tableState.updateParams({
      p: null,
      q: nextKw || null,
      token: nextTok || null,
    });
    setSearchDraft(null);
    setTokenSubstrDraft(null);
  };

  const handleRevealOrCopyKey = async (
    item: RelayTokenItem,
    shouldCopy: boolean,
  ) => {
    try {
      let fullKey = revealedKeys[item.id];
      if (!fullKey) {
        const res = await api.post<ApiEnvelope<{key: string}>>(
          `/api/token/${item.id}/key`,
          {},
          {skipErrorHandler: true},
        );
        const data = requireServerSuccess(res.data).data;
        fullKey = data?.key ?? '';
        if (fullKey) {
          setRevealedKeys((prev) => ({...prev, [item.id]: fullKey}));
        }
      }
      if (shouldCopy && fullKey) {
        const copied = await copyTextSafely(fullKey);
        toast.success(copied ? t('API key copied to clipboard') : fullKey);
      }
    } catch (error) {
      handleServerError(error, t('Failed to reveal API key'));
    }
  };

  const handleBatchCopySelected = async () => {
    const ids = Array.from(selectedIds).map((v) => Number(v));
    if (ids.length === 0) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<{keys: Record<number, string>}>>(
        '/api/token/batch/keys',
        {ids},
        {skipErrorHandler: true},
      );
      const map = requireServerSuccess(res.data).data?.keys ?? {};
      const lines = ids.map((id) => map[id]).filter(Boolean);
      if (lines.length > 0) {
        await copyTextSafely(lines.join('\n'));
        toast.success(t('Selected API keys copied'));
      }
    } catch (error) {
      handleServerError(error, t('Failed to copy API keys'));
    }
  };

  const handleBatchDeleteSelected = async () => {
    const ids = Array.from(selectedIds).map((v) => Number(v));
    if (ids.length === 0) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<{deleted: number}>>(
        '/api/token/batch',
        {ids},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setSelectedIds(new Set());
      toast.success(t('Selected API keys deleted'));
      await reloadTokens();
    } catch (error) {
      handleServerError(error, t('Failed to delete API keys'));
    }
  };

  const handleToggleStatus = async (item: RelayTokenItem) => {
    const nextStatus = item.status === 1 ? 2 : 1;
    try {
      const res = await api.post<ApiEnvelope<RelayTokenItem>>(
        `/api/token/${item.id}?status_only=true`,
        {status: nextStatus},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Update successful'));
      await reloadTokens();
    } catch (error) {
      handleServerError(error, t('Failed to update token status'));
    }
  };

  const handleDeleteOne = async (id: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(`/api/token/${id}`, {
        skipErrorHandler: true,
      });
      requireServerSuccess(res.data);
      toast.success(t('API key deleted'));
      await reloadTokens();
    } catch (error) {
      handleServerError(error, t('Failed to delete API key'));
    }
  };

  const handleSaveToken = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = formName.trim();
    if (!trimmedName) {
      toast.error(t('Token name is required'));
      return;
    }
    const remainQuotaNum = formUnlimitedQuota
      ? 0
      : Math.max(0, Math.trunc(Number(formRemainQuota) || 0));
    let expiredTimestamp = -1;
    if (!formNeverExpires && formExpiredDateTime) {
      const ms = Date.parse(formExpiredDateTime);
      if (Number.isFinite(ms)) {
        expiredTimestamp = Math.floor(ms / 1000);
      }
    }

    const payload = {
      name: trimmedName,
      group: formGroup,
      cross_group_retry: formGroup === 'auto' ? formCrossGroupRetry : false,
      auto_groups: formGroup === 'auto' ? formAutoGroups : [],
      unlimited_quota: formUnlimitedQuota,
      remain_quota: remainQuotaNum,
      expired_time: expiredTimestamp,
      model_limits_enabled: formModelLimitsEnabled,
      model_limits: formModelLimitsEnabled ? formModelLimits.trim() : '',
      allow_ips: formAllowIps.trim(),
      allow_user_quota_query: formAllowUserQuotaQuery,
    };

    setIsSaving(true);
    try {
      if (drawerMode === 'create') {
        const res = await api.post<ApiEnvelope<null>>('/api/token/', payload, {
          skipErrorHandler: true,
        });
        requireServerSuccess(res.data);
        toast.success(t('API key created'));
      } else if (drawerMode === 'edit' && editingToken) {
        const res = await api.post<ApiEnvelope<RelayTokenItem>>(
          `/api/token/${editingToken.id}`,
          payload,
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Update successful'));
      }
      setDrawerMode(null);
      await reloadTokens();
    } catch (error) {
      handleServerError(error, t('Failed to save API key'));
    } finally {
      setIsSaving(false);
    }
  };

  const columns: UrlDataTableColumn<RelayTokenItem>[] = [
    {
      id: 'name',
      header: t('Name'),
      renderCell: (row) => (
        <div>
          <Text weight="medium">{row.name || `#${row.id}`}</Text>
          <div className="font-mono text-xs text-ink-muted">
            {revealedKeys[row.id] ?? `sk-${row.key}`}
          </div>
        </div>
      ),
    },
    {
      id: 'status',
      header: t('Status'),
      renderCell: (row) => renderTokenStatusBadge(row.status, t),
    },
    {
      id: 'group',
      header: t('Group'),
      renderCell: (row) => (
        <div className="space-y-0.5">
          <Badge variant="outline" size="small">
            {row.group || t('Follow User')}
          </Badge>
          {row.group === 'auto' &&
            row.auto_groups &&
            row.auto_groups.length > 0 && (
              <div className="text-xs text-ink-muted">
                {row.auto_groups.join(' → ')}
              </div>
            )}
        </div>
      ),
    },
    {
      id: 'quota',
      header: t('Quota'),
      align: 'end',
      renderCell: (row) => (
        <div className="text-right">
          <div className="font-medium">
            {row.unlimited_quota
              ? t('Unlimited')
              : formatQuotaWithCurrency(row.remain_quota, currency, language)}
          </div>
          <div className="text-xs text-ink-muted">
            {t('Used')}:{' '}
            {formatQuotaWithCurrency(row.used_quota, currency, language)}
          </div>
        </div>
      ),
    },
    {
      id: 'expired_time',
      header: t('Expires'),
      renderCell: (row) =>
        row.expired_time === -1 || row.expired_time <= 0
          ? t('Never')
          : formatTimestamp(row.expired_time, language),
    },
  ];

  const groupEntries = Object.entries(
    usableGroupsData ?? {default: 'Default group'},
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('API Keys')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {t(
              'Create and manage relay API keys, quotas, IP/model allowlists, and Auto group routing',
            )}
          </Text>
        </div>
        <Button type="button" variant="primary" onClick={openCreateDrawer}>
          {t('Create API Key')}
        </Button>
      </div>

      {/* URL-Bound Search Bar */}
      <Card padding="normal">
        <form
          onSubmit={handleSearchSubmit}
          className="flex flex-wrap items-end gap-3"
        >
          <FormControl className="min-w-[200px] flex-1">
            <FormControl.Label>{t('Search by Name or ID')}</FormControl.Label>
            <TextInput
              value={searchDraft ?? tableState.keyword}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder={t('Enter token name or ID')}
              block
            />
          </FormControl>
          <FormControl className="min-w-[200px] flex-1">
            <FormControl.Label>{t('Key Fragment')}</FormControl.Label>
            <TextInput
              value={tokenSubstrDraft ?? tableState.filters.token}
              onChange={(e) => setTokenSubstrDraft(e.target.value)}
              placeholder="sk-..."
              block
            />
          </FormControl>
          <Button type="submit" variant="default">
            {t('Search')}
          </Button>
          {hasSearch && (
            <Button
              type="button"
              variant="invisible"
              onClick={() => {
                setSearchDraft(null);
                setTokenSubstrDraft(null);
                tableState.resetAll();
              }}
            >
              {t('Reset')}
            </Button>
          )}
        </form>
      </Card>

      <UrlDataTable
        ariaLabel={t('API Keys')}
        items={tokensData?.items ?? []}
        total={tokensData?.total ?? 0}
        page={tableState.page}
        pageSize={tableState.pageSize}
        isLoading={isLoading}
        emptyTitle={t('No API keys yet')}
        emptyDescription={t(
          'Create an API key to start calling OpenAI, Anthropic, and Gemini compatible endpoints.',
        )}
        getRowKey={(row) => row.id}
        columns={columns}
        onPageChange={tableState.setPage}
        onPageSizeChange={tableState.setPageSize}
        selectable
        selectedKeys={selectedIds}
        onSelectionChange={setSelectedIds}
        bulkToolbar={
          <>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => void handleBatchCopySelected()}
            >
              {t('Copy Selected')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="danger"
              onClick={() => void handleBatchDeleteSelected()}
            >
              {t('Delete Selected')}
            </Button>
          </>
        }
        renderRowActions={(row) => (
          <>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => void handleRevealOrCopyKey(row, true)}
            >
              {t('Copy')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="invisible"
              onClick={() => void handleRevealOrCopyKey(row, false)}
            >
              {revealedKeys[row.id] ? t('Revealed') : t('Reveal')}
            </Button>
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
              variant="default"
              onClick={() => void handleToggleStatus(row)}
            >
              {row.status === 1 ? t('Disable') : t('Enable')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="danger"
              onClick={() => void handleDeleteOne(row.id)}
            >
              {t('Delete')}
            </Button>
          </>
        )}
      />

      {/* Create / Edit Drawer */}
      {drawerMode !== null && (
        <Drawer
          title={
            drawerMode === 'create' ? t('Create API Key') : t('Edit API Key')
          }
          size="large"
          onClose={() => setDrawerMode(null)}
        >
          <Drawer.Body>
            <form
              id="relay-token-form"
              onSubmit={(e) => void handleSaveToken(e)}
              className="space-y-4"
            >
              <FormControl required>
                <FormControl.Label>{t('Token Name')}</FormControl.Label>
                <TextInput
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  maxLength={50}
                  placeholder={t('Production backend key')}
                  block
                />
              </FormControl>

              <FormControl>
                <FormControl.Label>{t('Bound Group')}</FormControl.Label>
                <NativeSelect
                  value={formGroup}
                  onChange={(e) => setFormGroup(e.target.value)}
                  block
                >
                  <NativeSelect.Option value="">
                    {t('Follow User Default Group')}
                  </NativeSelect.Option>
                  {groupEntries.map(([groupKey, desc]) => (
                    <NativeSelect.Option key={groupKey} value={groupKey}>
                      {groupKey} ({desc})
                    </NativeSelect.Option>
                  ))}
                </NativeSelect>
              </FormControl>

              {formGroup === 'auto' && (
                <div className="space-y-3">
                  <AutoGroupOrderEditor
                    availableGroups={autoGroupOptions?.groups ?? ['default']}
                    maxCount={autoGroupOptions?.max_count ?? 5}
                    value={formAutoGroups}
                    onChange={setFormAutoGroups}
                  />
                  <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                    <Text size="small">
                      {t(
                        'Enable Cross-Group Retry (reset retry budget per group)',
                      )}
                    </Text>
                    <Switch
                      checked={formCrossGroupRetry}
                      onCheckedChange={setFormCrossGroupRetry}
                    />
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">{t('Unlimited Quota')}</Text>
                <Switch
                  checked={formUnlimitedQuota}
                  onCheckedChange={setFormUnlimitedQuota}
                />
              </div>

              {!formUnlimitedQuota && (
                <FormControl>
                  <FormControl.Label>
                    {t('Remaining Quota Units')} (
                    {formatQuotaWithCurrency(
                      Math.max(0, Math.trunc(Number(formRemainQuota) || 0)),
                      currency,
                      language,
                    )}
                    )
                  </FormControl.Label>
                  <TextInput
                    type="number"
                    value={formRemainQuota}
                    onChange={(e) => setFormRemainQuota(e.target.value)}
                    block
                  />
                </FormControl>
              )}

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">{t('Never Expires')}</Text>
                <Switch
                  checked={formNeverExpires}
                  onCheckedChange={setFormNeverExpires}
                />
              </div>

              {!formNeverExpires && (
                <FormControl>
                  <FormControl.Label>{t('Expiration Time')}</FormControl.Label>
                  <TextInput
                    type="datetime-local"
                    value={formExpiredDateTime}
                    onChange={(e) => setFormExpiredDateTime(e.target.value)}
                    block
                  />
                </FormControl>
              )}

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">{t('Restrict Allowed Models')}</Text>
                <Switch
                  checked={formModelLimitsEnabled}
                  onCheckedChange={setFormModelLimitsEnabled}
                />
              </div>

              {formModelLimitsEnabled && (
                <FormControl>
                  <FormControl.Label>
                    {t('Allowed Models (comma-separated)')}
                  </FormControl.Label>
                  <TextInput
                    value={formModelLimits}
                    onChange={(e) => setFormModelLimits(e.target.value)}
                    placeholder="gpt-4o,claude-sonnet-4-5-20250929"
                    block
                  />
                  {availableModels && availableModels.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {availableModels.slice(0, 12).map((m) => (
                        <Button
                          key={m}
                          type="button"
                          size="small"
                          variant="invisible"
                          onClick={() => {
                            const current = formModelLimits
                              .split(',')
                              .map((x) => x.trim())
                              .filter(Boolean);
                            if (!current.includes(m)) {
                              setFormModelLimits([...current, m].join(','));
                            }
                          }}
                        >
                          + {m}
                        </Button>
                      ))}
                    </div>
                  )}
                </FormControl>
              )}

              <FormControl>
                <FormControl.Label>
                  {t('IP / CIDR Allowlist (one per line)')}
                </FormControl.Label>
                <Textarea
                  value={formAllowIps}
                  onChange={(e) => setFormAllowIps(e.target.value)}
                  placeholder={'192.168.1.1\n10.0.0.0/8'}
                  rows={3}
                  block
                />
              </FormControl>

              <div className="flex items-center justify-between gap-2 rounded border border-line px-3 py-2">
                <Text size="small">
                  {t('Allow /api/usage/token/ to query owner account quota')}
                </Text>
                <Switch
                  checked={formAllowUserQuotaQuery}
                  onCheckedChange={setFormAllowUserQuotaQuery}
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
              form="relay-token-form"
              variant="primary"
              disabled={isSaving}
            >
              {isSaving ? t('Saving...') : t('Save')}
            </Button>
          </Drawer.Footer>
        </Drawer>
      )}
    </div>
  );
}
