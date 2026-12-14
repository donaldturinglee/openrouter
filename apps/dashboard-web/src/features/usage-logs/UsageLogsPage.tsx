import {
  Badge,
  Button,
  Card,
  Dialog,
  FormControl,
  Heading,
  NativeSelect,
  Switch,
  Text,
  TextInput,
} from '@gamecrafters/base-ui/react';
import {useMemo, useState} from 'react';
import useSWR from 'swr';

import {
  UrlDataTable,
  type UrlDataTableColumn,
} from '@/components/data-table/UrlDataTable';
import {useUrlTableState} from '@/components/data-table/useUrlTableState';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {
  formatNumber,
  formatQuotaWithCurrency,
  formatTimestamp,
} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface LogRecordItem {
  id: number;
  user_id: number;
  created_at: number;
  type: number;
  content: string;
  username: string;
  token_name: string;
  model_name: string;
  quota: number;
  prompt_tokens: number;
  completion_tokens: number;
  use_time: number;
  is_stream: boolean;
  channel: number;
  channel_name: string;
  token_id: number;
  group: string;
  ip: string;
  request_id: string;
  upstream_request_id: string;
  other: string;
}

interface LogPageData {
  items: LogRecordItem[];
  total: number;
  page: number;
  page_size: number;
}

interface LogStatData {
  quota: number;
  rpm: number;
  tpm: number;
}

interface ParsedLogOther {
  frt?: number;
  request_path?: string;
  model_ratio?: number;
  group_ratio?: number;
  completion_ratio?: number;
  cache_tokens?: number;
  is_model_mapped?: boolean;
  upstream_model_name?: string;
  content_parts?: Array<{key: string; params?: Record<string, unknown>}>;
  stream_status?: {
    status?: string;
    end_reason?: string;
    end_error?: string;
  };
  admin_info?: {
    use_channel?: string[];
    is_multi_key?: boolean;
    multi_key_index?: number;
    local_count_tokens?: boolean;
    [key: string]: unknown;
  };
  root_info?: Record<string, unknown>;
  [key: string]: unknown;
}

const FILTER_KEYS = [
  'scope',
  'type',
  'model_name',
  'group',
  'token_name',
  'username',
  'channel',
  'request_id',
  'start_timestamp',
  'end_timestamp',
] as const;

function parseLogOtherSafe(raw: string): ParsedLogOther {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as ParsedLogOther;
    }
  } catch {
    // Keep empty fallback
  }
  return {};
}

function getLogTypeLabel(type: number, t: (k: string) => string): string {
  switch (type) {
    case 1:
      return t('Top-up');
    case 2:
      return t('Consume');
    case 3:
      return t('Manage');
    case 4:
      return t('System');
    case 5:
      return t('Error');
    case 6:
      return t('Refund');
    case 7:
      return t('Login');
    default:
      return t('Unknown');
  }
}

/**
 * Request & consumption log viewer (`/usage-logs/common`), displaying latency, TTFT,
 * prompt/completion tokens, retry chains (`use_channel`), RPM/TPM stats, and role-isolated `LogOther` details.
 */
export function UsageLogsPage() {
  const {t, language} = useTranslation();
  const user = useAuthStore((state) => state.user);
  const currency = useSystemConfigStore((state) => state.currency);
  const isAdmin = (user?.role ?? 0) >= 10;

  const tableState = useUrlTableState({
    defaultPageSize: 20,
    filterKeys: FILTER_KEYS,
  });

  const [maskSensitive, setMaskSensitive] = useState(false);
  const [selectedLog, setSelectedLog] = useState<LogRecordItem | null>(null);

  const isAllScope = isAdmin && tableState.filters.scope !== 'self';

  const queryParams = useMemo(() => {
    const sp = new URLSearchParams();
    sp.set('p', String(tableState.page));
    sp.set('page_size', String(tableState.pageSize));
    if (tableState.filters.type) {
      sp.set('type', tableState.filters.type);
    }
    if (tableState.filters.model_name) {
      sp.set('model_name', tableState.filters.model_name);
    }
    if (tableState.filters.group) {
      sp.set('group', tableState.filters.group);
    }
    if (tableState.filters.token_name) {
      sp.set('token_name', tableState.filters.token_name);
    }
    if (tableState.filters.request_id) {
      sp.set('request_id', tableState.filters.request_id);
    }
    if (tableState.filters.start_timestamp) {
      sp.set('start_timestamp', tableState.filters.start_timestamp);
    }
    if (tableState.filters.end_timestamp) {
      sp.set('end_timestamp', tableState.filters.end_timestamp);
    }
    if (isAllScope) {
      if (tableState.filters.username) {
        sp.set('username', tableState.filters.username);
      }
      if (tableState.filters.channel) {
        sp.set('channel', tableState.filters.channel);
      }
    }
    return sp.toString();
  }, [isAllScope, tableState.filters, tableState.page, tableState.pageSize]);

  const listEndpoint = isAllScope
    ? `/api/log?${queryParams}`
    : `/api/log/self?${queryParams}`;
  const statEndpoint = isAllScope
    ? `/api/log/stat?${queryParams}`
    : `/api/log/self/stat?${queryParams}`;

  const {data: logPage, isLoading} = useSWR<LogPageData>(
    listEndpoint,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<LogPageData>>(url);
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

  const {data: statData} = useSWR<LogStatData>(
    statEndpoint,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<LogStatData>>(url);
      return requireServerSuccess(res.data).data ?? {quota: 0, rpm: 0, tpm: 0};
    },
  );

  const applyTimePresetHours = (hours: number) => {
    const nowSec = Math.floor(Date.now() / 1000);
    tableState.updateParams({
      p: null,
      start_timestamp: String(nowSec - hours * 3600),
      end_timestamp: String(nowSec + 60),
    });
  };

  const maskValue = (val: string): string => {
    if (!maskSensitive || !val) {
      return val;
    }
    return '***';
  };

  const columns: UrlDataTableColumn<LogRecordItem>[] = [
    {
      id: 'time',
      header: t('Time'),
      renderCell: (row) => (
        <div className="space-y-1">
          <div className="text-xs text-ink">
            {formatTimestamp(row.created_at, language)}
          </div>
          <Badge variant={row.type === 5 ? 'danger' : 'default'}>
            {getLogTypeLabel(row.type, t)}
          </Badge>
        </div>
      ),
    },
    ...(isAllScope
      ? ([
          {
            id: 'channel',
            header: t('Channel'),
            renderCell: (row: LogRecordItem) => {
              const other = parseLogOtherSafe(row.other);
              const chain = other.admin_info?.use_channel ?? [];
              return (
                <div className="space-y-0.5 text-xs">
                  <div className="font-medium">
                    {row.channel > 0
                      ? `#${row.channel} ${maskValue(row.channel_name)}`
                      : '-'}
                  </div>
                  {chain.length > 1 && (
                    <div className="text-ink-muted">{chain.join(' → ')}</div>
                  )}
                </div>
              );
            },
          },
          {
            id: 'user',
            header: t('User'),
            renderCell: (row: LogRecordItem) => (
              <span className="text-xs">{maskValue(row.username) || '-'}</span>
            ),
          },
        ] satisfies UrlDataTableColumn<LogRecordItem>[])
      : []),
    {
      id: 'token_group',
      header: `${t('API Keys')} / ${t('Group')}`,
      renderCell: (row) => (
        <div className="space-y-0.5 text-xs">
          <div>{maskValue(row.token_name) || '-'}</div>
          {row.group && <Badge variant="default">{maskValue(row.group)}</Badge>}
        </div>
      ),
    },
    {
      id: 'model',
      header: t('Model'),
      renderCell: (row) => {
        const other = parseLogOtherSafe(row.other);
        return (
          <div className="space-y-0.5 text-xs">
            <div className="font-mono font-medium">{row.model_name || '-'}</div>
            {other.is_model_mapped && other.upstream_model_name && (
              <div className="font-mono text-ink-muted">
                → {other.upstream_model_name}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: 'stream',
      header: t('Mode'),
      renderCell: (row) => {
        const other = parseLogOtherSafe(row.other);
        const streamErr =
          row.is_stream &&
          other.stream_status?.status &&
          other.stream_status.status !== 'ok';
        return (
          <div className="space-y-0.5 text-xs">
            <Badge variant={row.is_stream ? 'accent' : 'default'}>
              {row.is_stream ? t('Stream') : t('Sync')}
            </Badge>
            {streamErr && (
              <div className="text-danger-fg">
                {other.stream_status?.end_reason}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: 'tokens',
      header: 'Tokens (In / Out)',
      align: 'end',
      renderCell: (row) => {
        const other = parseLogOtherSafe(row.other);
        return (
          <div className="space-y-0.5 font-mono text-xs">
            <div>
              {formatNumber(row.prompt_tokens, language)} /{' '}
              {formatNumber(row.completion_tokens, language)}
            </div>
            {(other.cache_tokens ?? 0) > 0 && (
              <div className="text-ink-muted">
                Cache: {formatNumber(other.cache_tokens!, language)}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: 'timing',
      header: `${t('Latency')} / TTFT`,
      align: 'end',
      renderCell: (row) => {
        const other = parseLogOtherSafe(row.other);
        const frtMs = other.frt ?? 0;
        return (
          <div className="space-y-0.5 font-mono text-xs">
            <div>{row.use_time}s</div>
            {row.is_stream && (
              <div className="text-ink-muted">
                TTFT: {frtMs > 0 ? `${(frtMs / 1000).toFixed(2)}s` : 'N/A'}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: 'quota',
      header: t('Quota'),
      align: 'end',
      renderCell: (row) => (
        <span className="font-mono text-xs">
          {maskSensitive
            ? '***'
            : formatQuotaWithCurrency(row.quota, currency, language)}
        </span>
      ),
    },
  ];

  const selectedParsedOther = selectedLog
    ? parseLogOtherSafe(selectedLog.other)
    : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Usage Logs')}
          </Heading>
          <Text size="small" className="text-ink-muted">
            {t(
              'Inspect request latency, TTFT, prompt/completion tokens, and quota settlement.',
            )}
          </Text>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {isAdmin && (
            <div className="flex items-center gap-1 rounded border border-line p-1">
              <Button
                type="button"
                size="small"
                variant={isAllScope ? 'primary' : 'invisible'}
                onClick={() => tableState.setFilter('scope', '')}
              >
                {t('All Logs')}
              </Button>
              <Button
                type="button"
                size="small"
                variant={!isAllScope ? 'primary' : 'invisible'}
                onClick={() => tableState.setFilter('scope', 'self')}
              >
                {t('My Logs')}
              </Button>
            </div>
          )}
          <div className="flex items-center gap-2 rounded border border-line px-3 py-1.5">
            <Text size="small">{t('Mask Sensitive')}</Text>
            <Switch
              aria-label={t('Mask Sensitive')}
              checked={maskSensitive}
              onCheckedChange={setMaskSensitive}
            />
          </div>
        </div>
      </div>

      {/* Live Usage / RPM / TPM Summary Bar */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Card className="p-3.5">
          <Text size="small" className="text-ink-muted">
            {t('Filtered Consumption')}
          </Text>
          <div className="mt-1 font-mono text-lg font-semibold">
            {maskSensitive
              ? '***'
              : formatQuotaWithCurrency(
                  statData?.quota ?? 0,
                  currency,
                  language,
                )}
          </div>
        </Card>
        <Card className="p-3.5">
          <Text size="small" className="text-ink-muted">
            RPM (60s)
          </Text>
          <div className="mt-1 font-mono text-lg font-semibold">
            {formatNumber(statData?.rpm ?? 0, language)}
          </div>
        </Card>
        <Card className="p-3.5">
          <Text size="small" className="text-ink-muted">
            TPM (60s)
          </Text>
          <div className="mt-1 font-mono text-lg font-semibold">
            {formatNumber(statData?.tpm ?? 0, language)}
          </div>
        </Card>
      </div>

      {/* Filter Bar */}
      <Card className="space-y-3 p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <FormControl>
            <FormControl.Label>{t('Model')}</FormControl.Label>
            <TextInput
              aria-label={t('Filter by Model')}
              value={tableState.filters.model_name}
              onChange={(e) =>
                tableState.setFilter('model_name', e.target.value)
              }
              placeholder="gpt-4o / %claude%"
              block
            />
          </FormControl>

          <FormControl>
            <FormControl.Label>{t('Type')}</FormControl.Label>
            <NativeSelect
              aria-label={t('Filter by Type')}
              value={tableState.filters.type}
              onChange={(e) => tableState.setFilter('type', e.target.value)}
            >
              <NativeSelect.Option value="">
                {t('All Types')}
              </NativeSelect.Option>
              <NativeSelect.Option value="2">
                {t('Consume')}
              </NativeSelect.Option>
              <NativeSelect.Option value="5">{t('Error')}</NativeSelect.Option>
              <NativeSelect.Option value="1">{t('Top-up')}</NativeSelect.Option>
              <NativeSelect.Option value="3">{t('Manage')}</NativeSelect.Option>
              <NativeSelect.Option value="4">{t('System')}</NativeSelect.Option>
              <NativeSelect.Option value="6">{t('Refund')}</NativeSelect.Option>
              <NativeSelect.Option value="7">{t('Login')}</NativeSelect.Option>
            </NativeSelect>
          </FormControl>

          <FormControl>
            <FormControl.Label>{t('Token Name')}</FormControl.Label>
            <TextInput
              aria-label={t('Filter by Token Name')}
              value={tableState.filters.token_name}
              onChange={(e) =>
                tableState.setFilter('token_name', e.target.value)
              }
              placeholder="prod-key"
              block
            />
          </FormControl>

          <FormControl>
            <FormControl.Label>Request ID</FormControl.Label>
            <TextInput
              aria-label="Filter by Request ID"
              value={tableState.filters.request_id}
              onChange={(e) =>
                tableState.setFilter('request_id', e.target.value)
              }
              placeholder="req_..."
              block
            />
          </FormControl>

          {isAllScope && (
            <>
              <FormControl>
                <FormControl.Label>{t('Username')}</FormControl.Label>
                <TextInput
                  aria-label={t('Filter by Username')}
                  value={tableState.filters.username}
                  onChange={(e) =>
                    tableState.setFilter('username', e.target.value)
                  }
                  placeholder="alice"
                  block
                />
              </FormControl>
              <FormControl>
                <FormControl.Label>Channel ID</FormControl.Label>
                <TextInput
                  aria-label="Filter by Channel ID"
                  value={tableState.filters.channel}
                  onChange={(e) =>
                    tableState.setFilter('channel', e.target.value)
                  }
                  placeholder="1"
                  block
                />
              </FormControl>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => applyTimePresetHours(24)}
            >
              24h
            </Button>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => applyTimePresetHours(24 * 7)}
            >
              7d
            </Button>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={() => applyTimePresetHours(24 * 30)}
            >
              30d
            </Button>
          </div>
          <Button
            type="button"
            size="small"
            variant="default"
            onClick={tableState.resetAll}
          >
            {t('Reset')}
          </Button>
        </div>
      </Card>

      <UrlDataTable<LogRecordItem>
        ariaLabel={t('Usage Logs')}
        items={logPage?.items ?? []}
        total={logPage?.total ?? 0}
        page={tableState.page}
        pageSize={tableState.pageSize}
        isLoading={isLoading}
        emptyTitle={t('No usage logs found')}
        emptyDescription={t(
          'Relay requests and Playground chats will appear here automatically.',
        )}
        getRowKey={(row) => `${row.id}-${row.request_id}-${row.created_at}`}
        columns={columns}
        onPageChange={tableState.setPage}
        onPageSizeChange={tableState.setPageSize}
        renderRowActions={(row) => (
          <Button
            type="button"
            size="small"
            variant="default"
            onClick={() => setSelectedLog(row)}
          >
            {t('Details')}
          </Button>
        )}
      />

      {selectedLog && (
        <Dialog
          title={`${t('Log Details')} — #${selectedLog.id}`}
          onClose={() => setSelectedLog(null)}
        >
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <span className="text-ink-muted">Request ID:</span>{' '}
                <span className="font-mono">
                  {selectedLog.request_id || '-'}
                </span>
              </div>
              <div>
                <span className="text-ink-muted">Upstream Request ID:</span>{' '}
                <span className="font-mono">
                  {selectedLog.upstream_request_id || '-'}
                </span>
              </div>
              <div>
                <span className="text-ink-muted">{t('Path')}:</span>{' '}
                <span className="font-mono">
                  {selectedParsedOther?.request_path || '-'}
                </span>
              </div>
              <div>
                <span className="text-ink-muted">TTFT / {t('Latency')}:</span>{' '}
                <span className="font-mono">
                  {selectedParsedOther?.frt
                    ? `${(selectedParsedOther.frt / 1000).toFixed(2)}s`
                    : '0s'}{' '}
                  / {selectedLog.use_time}s
                </span>
              </div>
            </div>

            {selectedLog.content && (
              <div>
                <div className="mb-1 font-medium text-ink-muted">
                  {t('Content')}:
                </div>
                <pre className="bg-surface-subtle overflow-x-auto rounded border border-line p-2.5 whitespace-pre-wrap">
                  {selectedLog.content}
                </pre>
              </div>
            )}

            <div>
              <div className="mb-1 font-medium text-ink-muted">
                Metadata (`other`):
              </div>
              <pre className="bg-surface-subtle max-h-60 overflow-auto rounded border border-line p-2.5 font-mono">
                {selectedLog.other}
              </pre>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
