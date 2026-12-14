import {
  Badge,
  Button,
  Card,
  Checkbox,
  FormControl,
  Heading,
  Separator,
  Spinner,
  Text,
  TextInput,
  Textarea,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {
  formatNumber,
  formatQuotaWithCurrency,
  formatTimestamp,
} from '@/utilities/format';
import {api} from '@/utilities/http';

interface RedemptionItemDto {
  id: number;
  key: string;
  name: string;
  status: number;
  quota: number;
  createdTime: number;
  redeemedTime: number;
  usedUserId: number;
  expiredTime: number;
}

interface RedemptionListDto {
  items: RedemptionItemDto[];
  total: number;
  page: number;
  page_size: number;
}

function statusBadgeLabel(status: number): string {
  if (status === 1) {
    return 'Enabled';
  }
  if (status === 3) {
    return 'Used';
  }
  return 'Disabled';
}

/**
 * Admin redemption codes management page (`/redemption-codes`, `ROADMAP.md:324`):
 * batch code generation (`1..100`, `1..20`-char name), status toggling, keyword search,
 * and batch soft deletion (`<= 1,000`).
 */
export function RedemptionCodesPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);

  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);

  const [batchName, setBatchName] = useState('');
  const [batchQuota, setBatchQuota] = useState('500000');
  const [batchCount, setBatchCount] = useState('1');
  const [creating, setCreating] = useState(false);
  const [generatedKeys, setGeneratedKeys] = useState<string[]>([]);

  const {data, isLoading, mutate} = useSWR<RedemptionListDto>(
    ['admin-redemptions', page, keyword],
    async () => {
      const endpoint = keyword.trim()
        ? `/api/redemption/search?p=${page}&size=20&keyword=${encodeURIComponent(keyword.trim())}`
        : `/api/redemption/?p=${page}&size=20`;
      const res = await api.get<ApiEnvelope<RedemptionListDto>>(endpoint, {
        disableDuplicate: true,
      });
      return (
        requireServerSuccess(res.data).data ?? {
          items: [],
          total: 0,
          page: 1,
          page_size: 20,
        }
      );
    },
  );

  const handleCreateBatch = async (e: FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const res = await api.post<ApiEnvelope<string[]>>(
        '/api/redemption/',
        {
          name: batchName.trim(),
          quota: Math.trunc(Number(batchQuota)),
          count: Math.trunc(Number(batchCount)),
        },
        {skipErrorHandler: true},
      );
      const keys = requireServerSuccess(res.data).data ?? [];
      setGeneratedKeys(keys);
      setBatchName('');
      toast.success(
        `${t('Generated redemption codes')}: ${formatNumber(keys.length, language)}`,
      );
      await mutate();
    } catch (err) {
      handleServerError(err, t('Failed to create redemption codes'));
    } finally {
      setCreating(false);
    }
  };

  const handleToggleStatus = async (item: RedemptionItemDto) => {
    const nextStatus = item.status === 1 ? 2 : 1;
    try {
      const res = await api.post<ApiEnvelope<RedemptionItemDto>>(
        `/api/redemption/${item.id}`,
        {status: nextStatus},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Redemption status updated'));
      await mutate();
    } catch (err) {
      handleServerError(err, t('Failed to update redemption code'));
    }
  };

  const handleBatchDelete = async (ids: number[]) => {
    if (ids.length === 0) {
      return;
    }
    try {
      const res = await api.post<ApiEnvelope<{deleted_count: number}>>(
        '/api/redemption/batch_delete',
        {ids},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setSelectedIds([]);
      toast.success(t('Deleted selected redemption codes'));
      await mutate();
    } catch (err) {
      handleServerError(err, t('Failed to delete redemption codes'));
    }
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div>
        <Heading as="h1" size="large">
          {t('Redemption Codes')}
        </Heading>
        <Text as="p" size="small" className="mt-1 block text-ink-muted">
          {t(
            'Generate batch 32-character UUID redemption keys and audit redeemed balances',
          )}
        </Text>
      </div>

      <Card padding="normal">
        <form onSubmit={handleCreateBatch} className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Batch Generate Codes')}
          </Heading>
          <Separator />
          <div className="grid gap-4 sm:grid-cols-3">
            <FormControl id="redemption-name" required>
              <FormControl.Label>{t('Name (1-20 chars)')}</FormControl.Label>
              <TextInput
                id="redemption-name"
                value={batchName}
                onChange={(e) => setBatchName(e.target.value)}
                placeholder="PromoBatch"
                block
              />
            </FormControl>

            <FormControl id="redemption-quota" required>
              <FormControl.Label>{t('Quota (raw units)')}</FormControl.Label>
              <TextInput
                id="redemption-quota"
                type="number"
                min={1}
                value={batchQuota}
                onChange={(e) => setBatchQuota(e.target.value)}
                block
              />
            </FormControl>

            <FormControl id="redemption-count" required>
              <FormControl.Label>{t('Count (1-100)')}</FormControl.Label>
              <TextInput
                id="redemption-count"
                type="number"
                min={1}
                max={100}
                value={batchCount}
                onChange={(e) => setBatchCount(e.target.value)}
                block
              />
            </FormControl>
          </div>

          {generatedKeys.length > 0 && (
            <FormControl id="redemption-generated-keys">
              <FormControl.Label>{t('Generated Keys')}</FormControl.Label>
              <Textarea
                id="redemption-generated-keys"
                rows={Math.min(6, generatedKeys.length + 1)}
                readOnly
                value={generatedKeys.join('\n')}
                block
              />
            </FormControl>
          )}

          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={creating}>
              {creating ? t('Generating...') : t('Generate Codes')}
            </Button>
          </div>
        </form>
      </Card>

      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="w-72">
              <TextInput
                aria-label={t('Search redemption codes')}
                placeholder={t('Search by ID, name, or key')}
                value={keyword}
                onChange={(e) => {
                  setKeyword(e.target.value);
                  setPage(1);
                }}
                block
              />
            </div>

            {selectedIds.length > 0 && (
              <Button
                type="button"
                variant="danger"
                size="small"
                onClick={() => void handleBatchDelete(selectedIds)}
              >
                {t('Delete Selected')} (
                {formatNumber(selectedIds.length, language)})
              </Button>
            )}
          </div>
          <Separator />

          {isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2 pr-2">
                      <Checkbox
                        aria-label={t('Select all visible codes')}
                        checked={
                          (data?.items.length ?? 0) > 0 &&
                          data!.items.every((i) => selectedIds.includes(i.id))
                        }
                        onChange={(e) =>
                          setSelectedIds(
                            e.target.checked
                              ? (data?.items.map((i) => i.id) ?? [])
                              : [],
                          )
                        }
                      />
                    </th>
                    <th className="py-2 pr-3">ID</th>
                    <th className="py-2 pr-3">{t('Name')}</th>
                    <th className="py-2 pr-3">{t('Key')}</th>
                    <th className="py-2 pr-3">{t('Quota')}</th>
                    <th className="py-2 pr-3">{t('Status')}</th>
                    <th className="py-2 pr-3">{t('Created')}</th>
                    <th className="py-2">{t('Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.items ?? []).map((item) => (
                    <tr key={item.id} className="border-b border-line/60">
                      <td className="py-2 pr-2">
                        <Checkbox
                          aria-label={`Select code ${item.id}`}
                          checked={selectedIds.includes(item.id)}
                          onChange={(e) =>
                            setSelectedIds((prev) =>
                              e.target.checked
                                ? [...prev, item.id]
                                : prev.filter((id) => id !== item.id),
                            )
                          }
                        />
                      </td>
                      <td className="py-2 pr-3">{item.id}</td>
                      <td className="py-2 pr-3">{item.name}</td>
                      <td className="py-2 pr-3 font-mono text-xs">
                        {item.key}
                      </td>
                      <td className="py-2 pr-3">
                        {formatQuotaWithCurrency(
                          item.quota,
                          currency,
                          language,
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge
                          variant={item.status === 1 ? 'primary' : 'outline'}
                          size="small"
                        >
                          {t(statusBadgeLabel(item.status))}
                        </Badge>
                      </td>
                      <td className="py-2 pr-3 text-xs text-ink-muted">
                        {formatTimestamp(item.createdTime, language)}
                      </td>
                      <td className="py-2">
                        <div className="flex gap-1.5">
                          {item.status !== 3 && (
                            <Button
                              type="button"
                              size="small"
                              variant="default"
                              onClick={() => void handleToggleStatus(item)}
                            >
                              {item.status === 1 ? t('Disable') : t('Enable')}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="small"
                            variant="danger"
                            onClick={() => void handleBatchDelete([item.id])}
                          >
                            {t('Delete')}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
