import {
  Badge,
  Button,
  Card,
  Dialog,
  FormControl,
  Heading,
  NativeSelect,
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
import {formatNumber, formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface VendorItem {
  id: number;
  name: string;
  description: string;
  icon: string;
  status: number;
  created_time: number;
  updated_time: number;
  model_count: number;
  version: string;
}

interface VendorsPageResponse {
  items: VendorItem[];
  total: number;
  page: number;
  page_size: number;
}

interface BulkPreviewResult {
  action: 'assign' | 'merge' | 'delete';
  snapshot: string;
  affected_vendor_count?: number;
  affected_model_count?: number;
}

/** Admin model vendors page (`/models/vendors`). */
export function VendorsPage() {
  const {t, language} = useTranslation();

  const tableState = useUrlTableState<'association'>({
    defaultPageSize: 20,
    filterKeys: ['association'],
  });
  const [keywordDraft, setKeywordDraft] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string | number>>(
    () => new Set(),
  );

  // Create / Edit Dialog
  const [dialogMode, setDialogMode] = useState<'create' | 'edit' | null>(null);
  const [editingVendor, setEditingVendor] = useState<VendorItem | null>(null);
  const [formName, setFormName] = useState('');
  const [formIcon, setFormIcon] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  // Bulk Merge / Delete Preview Dialog
  const [bulkAction, setBulkAction] = useState<'merge' | 'delete' | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState(0);
  const [bulkPreview, setBulkPreview] = useState<BulkPreviewResult | null>(
    null,
  );

  const hasSearch = tableState.keyword !== '';

  const {
    data: vendorsData,
    isLoading,
    mutate: reloadVendors,
  } = useSWR<VendorsPageResponse>(
    [
      'admin-vendors',
      tableState.page,
      tableState.pageSize,
      tableState.keyword,
      tableState.filters.association,
    ],
    async () => {
      const endpoint = hasSearch ? '/api/vendors/search' : '/api/vendors/';
      const params: Record<string, string | number> = {
        p: tableState.page,
        page_size: tableState.pageSize,
      };
      if (tableState.keyword) {
        params.keyword = tableState.keyword;
      }
      if (tableState.filters.association) {
        params.association = tableState.filters.association;
      }
      const res = await api.get<ApiEnvelope<VendorsPageResponse>>(endpoint, {
        params,
        disableDuplicate: true,
      });
      return (
        requireServerSuccess(res.data).data ?? {
          items: [],
          total: 0,
          page: 1,
          page_size: tableState.pageSize,
        }
      );
    },
  );

  const openCreateDialog = () => {
    setDialogMode('create');
    setEditingVendor(null);
    setFormName('');
    setFormIcon('');
    setFormDescription('');
  };

  const openEditDialog = (v: VendorItem) => {
    setDialogMode('edit');
    setEditingVendor(v);
    setFormName(v.name);
    setFormIcon(v.icon);
    setFormDescription(v.description);
  };

  const handleSaveVendor = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = formName.trim();
    if (!trimmedName) {
      toast.error(t('Vendor name is required'));
      return;
    }

    setIsSaving(true);
    try {
      if (dialogMode === 'create') {
        const res = await api.post<ApiEnvelope<VendorItem>>(
          '/api/vendors/',
          {
            name: trimmedName,
            icon: formIcon.trim(),
            description: formDescription.trim(),
          },
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Vendor created'));
      } else if (dialogMode === 'edit' && editingVendor) {
        const res = await api.post<ApiEnvelope<VendorItem>>(
          `/api/vendors/${editingVendor.id}`,
          {
            name: trimmedName,
            icon: formIcon.trim(),
            description: formDescription.trim(),
            version: editingVendor.version,
          },
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Update successful'));
      }
      setDialogMode(null);
      await reloadVendors();
    } catch (error) {
      handleServerError(error, t('Failed to save vendor'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteVendor = async (v: VendorItem) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(`/api/vendors/${v.id}`, {
        skipErrorHandler: true,
      });
      requireServerSuccess(res.data);
      toast.success(t('Vendor deleted'));
      await reloadVendors();
    } catch (error) {
      handleServerError(error, t('Failed to delete vendor'));
    }
  };

  const handleOpenBulkPreview = async (
    action: 'merge' | 'delete',
    targetIdOverride?: number,
  ) => {
    const ids = Array.from(selectedIds).map((v) => Number(v));
    if (ids.length === 0) {
      return;
    }
    const targetId = targetIdOverride ?? mergeTargetId;
    setBulkAction(action);
    try {
      const payload =
        action === 'delete'
          ? {action: 'delete', vendor_ids: ids}
          : {
              action: 'merge',
              target_vendor_id: targetId,
              source_vendor_ids: ids.filter((id) => id !== targetId),
            };
      const res = await api.post<ApiEnvelope<BulkPreviewResult>>(
        '/api/vendors/operations/preview',
        payload,
        {skipErrorHandler: true},
      );
      setBulkPreview(requireServerSuccess(res.data).data ?? null);
    } catch (error) {
      handleServerError(error, t('Bulk preview failed'));
    }
  };

  const handleExecuteBulkOperation = async () => {
    if (!bulkAction || !bulkPreview) {
      return;
    }
    const ids = Array.from(selectedIds).map((v) => Number(v));
    try {
      const payload =
        bulkAction === 'delete'
          ? {
              action: 'delete',
              vendor_ids: ids,
              snapshot: bulkPreview.snapshot,
            }
          : {
              action: 'merge',
              target_vendor_id: mergeTargetId,
              source_vendor_ids: ids.filter((id) => id !== mergeTargetId),
              snapshot: bulkPreview.snapshot,
            };
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/vendors/operations',
        payload,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setBulkAction(null);
      setBulkPreview(null);
      setSelectedIds(new Set());
      toast.success(t('Bulk vendor operation completed'));
      await reloadVendors();
    } catch (error) {
      handleServerError(error, t('Bulk vendor operation failed'));
    }
  };

  const items = vendorsData?.items ?? [];

  const columns: UrlDataTableColumn<VendorItem>[] = [
    {
      id: 'name',
      header: t('Vendor'),
      renderCell: (row) => (
        <div>
          <Text weight="medium">{row.name}</Text>
          {row.icon && (
            <div className="font-mono text-xs text-ink-muted">{row.icon}</div>
          )}
        </div>
      ),
    },
    {
      id: 'description',
      header: t('Description'),
      renderCell: (row) => (
        <span className="text-xs text-ink-muted">{row.description || '—'}</span>
      ),
    },
    {
      id: 'model_count',
      header: t('Linked Models'),
      renderCell: (row) => (
        <Badge
          variant={row.model_count > 0 ? 'primary' : 'outline'}
          size="small"
        >
          {formatNumber(row.model_count, language)}
        </Badge>
      ),
    },
    {
      id: 'updated_time',
      header: t('Updated'),
      renderCell: (row) =>
        row.updated_time > 0
          ? formatTimestamp(row.updated_time, language)
          : '—',
    },
  ];

  return (
    <div className="space-y-6">
      <ModelsNavTabs active="vendors" />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Vendors')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {t(
              'Manage upstream model providers, model linkage counts, and safe merge/cleanup operations',
            )}
          </Text>
        </div>
        <Button type="button" variant="primary" onClick={openCreateDialog}>
          {t('Add Vendor')}
        </Button>
      </div>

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
              placeholder={t('Vendor name or description')}
              block
            />
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Association')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Filter by model association')}
              value={tableState.filters.association}
              onChange={(e) =>
                tableState.setFilter('association', e.target.value)
              }
            >
              <NativeSelect.Option value="">{t('All')}</NativeSelect.Option>
              <NativeSelect.Option value="linked">
                {t('Linked to Models')}
              </NativeSelect.Option>
              <NativeSelect.Option value="unlinked">
                {t('Unlinked (0 Models)')}
              </NativeSelect.Option>
            </NativeSelect>
          </FormControl>
          <Button type="submit" variant="default">
            {t('Search')}
          </Button>
        </form>
      </Card>

      <UrlDataTable
        ariaLabel={t('Vendors')}
        items={items}
        total={vendorsData?.total ?? 0}
        page={tableState.page}
        pageSize={tableState.pageSize}
        isLoading={isLoading}
        emptyTitle={t('No vendors configured')}
        emptyDescription={t(
          'Create vendors or run Official Sync on Model Management to populate providers.',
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
            <NativeSelect
              aria-label={t('Select merge target vendor')}
              value={String(mergeTargetId)}
              onChange={(e) => setMergeTargetId(Number(e.target.value))}
            >
              <NativeSelect.Option value="0">
                {t('Merge into...')}
              </NativeSelect.Option>
              {items.map((v) => (
                <NativeSelect.Option key={v.id} value={String(v.id)}>
                  {v.name}
                </NativeSelect.Option>
              ))}
            </NativeSelect>
            <Button
              type="button"
              size="small"
              variant="default"
              disabled={mergeTargetId <= 0}
              onClick={() => void handleOpenBulkPreview('merge', mergeTargetId)}
            >
              {t('Preview Merge')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="danger"
              onClick={() => void handleOpenBulkPreview('delete')}
            >
              {t('Preview Delete')}
            </Button>
          </>
        }
        renderRowActions={(row) => (
          <>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => openEditDialog(row)}
            >
              {t('Edit')}
            </Button>
            <Button
              type="button"
              size="small"
              variant="danger"
              disabled={row.model_count > 0}
              onClick={() => void handleDeleteVendor(row)}
            >
              {t('Delete')}
            </Button>
          </>
        )}
      />

      {/* Create / Edit Vendor Dialog */}
      {dialogMode !== null && (
        <Dialog
          title={dialogMode === 'create' ? t('Add Vendor') : t('Edit Vendor')}
          onClose={() => setDialogMode(null)}
        >
          <form
            onSubmit={(e) => void handleSaveVendor(e)}
            className="space-y-4"
          >
            <FormControl required>
              <FormControl.Label>{t('Vendor Name')}</FormControl.Label>
              <TextInput
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder="OpenAI"
                block
              />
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
            <FormControl>
              <FormControl.Label>{t('Description')}</FormControl.Label>
              <Textarea
                value={formDescription}
                onChange={(e) => setFormDescription(e.target.value)}
                rows={2}
                block
              />
            </FormControl>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="default"
                onClick={() => setDialogMode(null)}
              >
                {t('Cancel')}
              </Button>
              <Button type="submit" variant="primary" disabled={isSaving}>
                {isSaving ? t('Saving...') : t('Save')}
              </Button>
            </div>
          </form>
        </Dialog>
      )}

      {/* Bulk Preview Confirmation Dialog */}
      {bulkAction && bulkPreview && (
        <Dialog
          title={t('Confirm Bulk Vendor Operation')}
          onClose={() => {
            setBulkAction(null);
            setBulkPreview(null);
          }}
        >
          <div className="space-y-3 text-sm">
            <div>
              {t('Affected vendors')}:{' '}
              {formatNumber(bulkPreview.affected_vendor_count ?? 0, language)}
            </div>
            <div>
              {t('Reassigned models')}:{' '}
              {formatNumber(bulkPreview.affected_model_count ?? 0, language)}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="default"
                onClick={() => {
                  setBulkAction(null);
                  setBulkPreview(null);
                }}
              >
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleExecuteBulkOperation()}
              >
                {t('Confirm & Apply')}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
