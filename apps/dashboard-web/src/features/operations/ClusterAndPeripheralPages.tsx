import {
  Alert,
  Badge,
  Button,
  Card,
  FormControl,
  Heading,
  NativeSelect,
  Spinner,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import {useParams} from 'react-router';
import useSWR from 'swr';

import {PublicLayout} from '@/components/layout/PublicLayout';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {handleServerError, type ApiEnvelope} from '@/utilities/error';
import {formatBytes, formatNumber, formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';

// ============================================================================
// 1. `/system-info` — Single-Instance Runtime Health & System Tasks
// ============================================================================

interface SystemTaskHistoryPayload {
  items: Array<{
    id: number;
    type: string;
    status: string;
    triggerSource: string;
    progress: number;
    progressMessage: string;
    createdAt: number;
    finishedAt: number;
  }>;
  total: number;
}

interface PerfStatsDto {
  sample: {
    cpuPercent: number;
    memoryPercent: number;
    diskPercent: number;
  };
  tripped: boolean;
  process_memory: {
    rss_bytes: number;
    heap_used_bytes: number;
  };
  uptime_seconds: number;
}

export function SystemInfoPage() {
  const {t, language} = useTranslation();
  const [retentionDays, setRetentionDays] = useState('30');

  const {data: history, mutate: mutateHistory} =
    useSWR<SystemTaskHistoryPayload>(
      '/api/system-task/history?p=1&page_size=20',
      async (url: string) => {
        const res = await api.get<ApiEnvelope<SystemTaskHistoryPayload>>(url);
        return res.data?.data ?? {items: [], total: 0};
      },
    );

  const {
    data: perfStats,
    isLoading: perfLoading,
    mutate: mutatePerf,
  } = useSWR<PerfStatsDto>('/api/performance/stats', async (url: string) => {
    const res = await api.get<ApiEnvelope<PerfStatsDto>>(url);
    return (
      res.data?.data ?? {
        sample: {cpuPercent: 0, memoryPercent: 0, diskPercent: 0},
        tripped: false,
        process_memory: {rss_bytes: 0, heap_used_bytes: 0},
        uptime_seconds: 0,
      }
    );
  });

  const handleTriggerLogCleanup = async () => {
    try {
      await api.post('/api/system-task/log-cleanup', {
        retention_days: Number(retentionDays) || 30,
      });
      toast.success(t('Enqueued log cleanup task'));
      await mutateHistory();
    } catch (err) {
      handleServerError(err);
    }
  };

  const handleTriggerGc = async () => {
    try {
      await api.post('/api/performance/gc');
      toast.success(t('Triggered runtime garbage collection'));
      await mutatePerf();
    } catch (err) {
      handleServerError(err);
    }
  };

  return (
    <div className="space-y-6" data-testid="system-info-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="medium">
            {t('System Info')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'Runtime resource telemetry, overload protection, and scheduled tasks',
            )}
          </Text>
        </div>
        <div className="flex gap-2">
          <Button variant="default" size="small" onClick={handleTriggerGc}>
            {t('Run GC')}
          </Button>
        </div>
      </div>

      {perfLoading ? (
        <Spinner />
      ) : (
        <>
          <Card
            padding="normal"
            className="flex flex-wrap gap-6 text-sm"
            data-testid="system-runtime-health-card"
          >
            <div>
              <span className="text-ink-muted">{t('CPU / Mem / Disk')}: </span>
              <strong>
                {perfStats?.sample?.cpuPercent ?? 0}% /{' '}
                {perfStats?.sample?.memoryPercent ?? 0}% /{' '}
                {perfStats?.sample?.diskPercent ?? 0}%
              </strong>
            </div>
            {perfStats?.process_memory && (
              <>
                <div>
                  <span className="text-ink-muted">RSS: </span>
                  <strong>
                    {formatBytes(
                      perfStats.process_memory.rss_bytes ?? 0,
                      language,
                    )}
                  </strong>
                </div>
                <div>
                  <span className="text-ink-muted">{t('Heap')}: </span>
                  <strong>
                    {formatBytes(
                      perfStats.process_memory.heap_used_bytes ?? 0,
                      language,
                    )}
                  </strong>
                </div>
              </>
            )}
            <div>
              <span className="text-ink-muted">{t('Overload Guard')}: </span>
              <span data-testid="overload-guard-badge">
                <Badge
                  variant={perfStats?.tripped ? 'danger' : 'success'}
                  size="small"
                >
                  {perfStats?.tripped ? t('Tripped (503)') : t('Healthy')}
                </Badge>
              </span>
            </div>
          </Card>

          <Card padding="normal" className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <Heading as="h2" size="small">
                {t('Scheduled & Manual Tasks')}
              </Heading>
              <div className="flex items-end gap-2">
                <FormControl>
                  <FormControl.Label>
                    {t('Log retention days')}
                  </FormControl.Label>
                  <TextInput
                    aria-label={t('Log retention days')}
                    value={retentionDays}
                    onChange={(e) => setRetentionDays(e.target.value)}
                  />
                </FormControl>
                <Button
                  variant="primary"
                  size="small"
                  onClick={handleTriggerLogCleanup}
                >
                  {t('Run Log Cleanup')}
                </Button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2 pr-3">ID</th>
                    <th className="py-2 pr-3">{t('Type')}</th>
                    <th className="py-2 pr-3">{t('Status')}</th>
                    <th className="py-2 pr-3">{t('Progress')}</th>
                    <th className="py-2">{t('Created')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(history?.items ?? []).map((task) => (
                    <tr key={task.id} className="border-b border-line">
                      <td className="py-2 pr-3">#{task.id}</td>
                      <td className="py-2 pr-3 font-mono">{task.type}</td>
                      <td className="py-2 pr-3">
                        <Badge
                          variant={
                            task.status === 'completed'
                              ? 'success'
                              : task.status === 'failed'
                                ? 'danger'
                                : 'attention'
                          }
                          size="small"
                        >
                          {task.status}
                        </Badge>
                      </td>
                      <td className="py-2 pr-3">
                        {formatNumber(task.progress, language)}% ·{' '}
                        {task.progressMessage}
                      </td>
                      <td className="py-2">
                        {formatTimestamp(task.createdAt, language)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

// ============================================================================
// 2. `/about`, `/privacy-policy`, `/user-agreement`, `/chat2link`, `/chat/:chatId` (`ROADMAP.md:425`)
// ============================================================================

function StaticContentDocPage(props: {
  endpoint: string;
  titleKey: string;
  testId: string;
}) {
  const {t} = useTranslation();
  const {data, isLoading} = useSWR<string>(
    props.endpoint,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<string>>(url, {
        skipErrorHandler: true,
      });
      return typeof res.data?.data === 'string' ? res.data.data : '';
    },
  );

  return (
    <PublicLayout>
      <div
        className="mx-auto max-w-4xl space-y-4 px-4 py-8"
        data-testid={props.testId}
      >
        <Heading as="h1" size="large">
          {t(props.titleKey)}
        </Heading>
        {isLoading ? (
          <Spinner />
        ) : (
          <Card padding="normal">
            <div className="text-sm whitespace-pre-wrap text-ink">
              {data && data.trim() !== ''
                ? data
                : t('No content configured by administrator.')}
            </div>
          </Card>
        )}
      </div>
    </PublicLayout>
  );
}

export function AboutPage() {
  return (
    <StaticContentDocPage
      endpoint="/api/about"
      titleKey="About"
      testId="about-page"
    />
  );
}

export function PrivacyPolicyPage() {
  return (
    <StaticContentDocPage
      endpoint="/api/privacy-policy"
      titleKey="Privacy Policy"
      testId="privacy-policy-page"
    />
  );
}

export function UserAgreementPage() {
  return (
    <StaticContentDocPage
      endpoint="/api/user-agreement"
      titleKey="User Agreement"
      testId="user-agreement-page"
    />
  );
}

/** `/chat2link` — Picks an API key and launches external chat clients (`ROADMAP.md:425`). */
export function Chat2LinkPage() {
  const {t} = useTranslation();
  const serverAddress =
    useSystemConfigStore((s) => s.serverAddress) ||
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'http://localhost:8000');
  const [selectedId, setSelectedId] = useState<number>(0);
  const [resolvedUrl, setResolvedUrl] = useState('');

  const {data: tokens} = useSWR<Array<{id: number; name: string}>>(
    '/api/token/?p=1&page_size=50',
    async (url: string) => {
      const res =
        await api.get<ApiEnvelope<{items?: Array<{id: number; name: string}>}>>(
          url,
        );
      return res.data?.data?.items ?? [];
    },
  );

  const handleLaunch = async () => {
    const targetId = selectedId || tokens?.[0]?.id;
    if (!targetId) {
      toast.error(t('Please create an API key first'));
      return;
    }
    try {
      const keyRes = await api.post<ApiEnvelope<{key: string}>>(
        `/api/token/${targetId}/key`,
      );
      const rawKey = keyRes.data?.data?.key ?? '';
      const url = `https://chat-preview.lobehub.com/?settings=${encodeURIComponent(
        JSON.stringify({
          keyVaults: {openai: {apiKey: rawKey, baseURL: `${serverAddress}/v1`}},
        }),
      )}`;
      setResolvedUrl(url);
    } catch (err) {
      handleServerError(err);
    }
  };

  return (
    <div className="space-y-6" data-testid="chat2link-page">
      <Heading as="h1" size="medium">
        {t('Quick Chat Launcher')}
      </Heading>
      <Card padding="normal" className="space-y-4">
        <FormControl>
          <FormControl.Label>{t('Select API Key')}</FormControl.Label>
          <NativeSelect
            aria-label={t('Select API Key')}
            value={String(selectedId || tokens?.[0]?.id || '')}
            onChange={(e) => setSelectedId(Number(e.target.value))}
          >
            {(tokens ?? []).map((tk) => (
              <NativeSelect.Option key={tk.id} value={String(tk.id)}>
                {tk.name} (#{tk.id})
              </NativeSelect.Option>
            ))}
          </NativeSelect>
        </FormControl>
        <Button variant="primary" onClick={() => void handleLaunch()}>
          {t('Generate Chat Launch Link')}
        </Button>
        {resolvedUrl && (
          <Alert variant="success">
            <a
              href={resolvedUrl}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-xs break-all underline"
            >
              {resolvedUrl}
            </a>
          </Alert>
        )}
      </Card>
    </div>
  );
}

/** `/chat/:chatId` — Embedded chat workspace iframe (`ROADMAP.md:425`). */
export function EmbeddedChatPage() {
  const {t} = useTranslation();
  const params = useParams<{chatId: string}>();
  const chatId = params.chatId ?? 'default';

  return (
    <div className="space-y-4" data-testid="embedded-chat-page">
      <Heading as="h1" size="medium">
        {t('Embedded Chat')} ({chatId})
      </Heading>
      <Card padding="normal">
        <iframe
          title={`Embedded Chat ${chatId}`}
          src="about:blank"
          sandbox="allow-scripts allow-forms allow-same-origin"
          className="h-[70vh] w-full rounded border border-line bg-canvas"
        />
      </Card>
    </div>
  );
}
