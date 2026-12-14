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
// 1. `/system-info` — Multi-Node HA Cluster, 7-Topic Sync Watermarks, & System Tasks (`ROADMAP.md:425`)
// ============================================================================

interface ClusterNodeDto {
  id: number;
  node_name: string;
  node_type: string;
  host: string;
  version: string;
  status: 'online' | 'stale';
  silent_seconds: number;
  cpu_usage: number;
  memory_usage: number;
  disk_usage: number;
  active_connections: number;
  overload_tripped: boolean;
  sync_revisions: Record<string, number>;
  sync_errors: Record<string, string[]>;
  last_heartbeat_at: number;
}

interface ClusterSyncDto {
  converged: boolean;
  latest_revisions: Record<string, number>;
  online_nodes: number;
  stale_nodes: number;
  topic_lag_nodes: Record<string, string[]>;
  nodes: ClusterNodeDto[];
}

interface SystemTaskHistoryPayload {
  items: Array<{
    id: number;
    type: string;
    status: string;
    triggerSource: string;
    ownerNode: string;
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

  const {
    data: syncStatus,
    isLoading: syncLoading,
    mutate: mutateSync,
  } = useSWR<ClusterSyncDto>('/api/system-info/sync', async (url: string) => {
    const res = await api.get<ApiEnvelope<ClusterSyncDto>>(url);
    return (
      res.data?.data ?? {
        converged: true,
        latest_revisions: {},
        online_nodes: 0,
        stale_nodes: 0,
        topic_lag_nodes: {},
        nodes: [],
      }
    );
  });

  const {data: history, mutate: mutateHistory} =
    useSWR<SystemTaskHistoryPayload>(
      '/api/system-task/history?p=1&page_size=20',
      async (url: string) => {
        const res = await api.get<ApiEnvelope<SystemTaskHistoryPayload>>(url);
        return res.data?.data ?? {items: [], total: 0};
      },
    );

  const {data: perfStats, mutate: mutatePerf} = useSWR<PerfStatsDto>(
    '/api/performance/stats',
    async (url: string) => {
      const res = await api.get<ApiEnvelope<PerfStatsDto>>(url);
      return (
        res.data?.data ?? {
          sample: {cpuPercent: 0, memoryPercent: 0, diskPercent: 0},
          tripped: false,
          process_memory: {rss_bytes: 0, heap_used_bytes: 0},
          uptime_seconds: 0,
        }
      );
    },
  );

  const handleCleanStaleNodes = async () => {
    try {
      await api.delete('/api/system-info/stale-instances');
      toast.success(t('Removed stale cluster instances'));
      await mutateSync();
    } catch (err) {
      handleServerError(err);
    }
  };

  const handleTriggerLogCleanup = async () => {
    try {
      await api.post('/api/system-task/log-cleanup', {
        retention_days: Number(retentionDays) || 30,
      });
      toast.success(t('Enqueued distributed log cleanup task'));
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
            {t('Cluster & System Info')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'Multi-node heartbeats, 7-topic sync watermarks, and leased tasks',
            )}
          </Text>
        </div>
        <div className="flex gap-2">
          <Button variant="default" size="small" onClick={handleTriggerGc}>
            {t('Run GC')}
          </Button>
          <Button variant="danger" size="small" onClick={handleCleanStaleNodes}>
            {t('Clean Stale Nodes')}
          </Button>
        </div>
      </div>

      {syncLoading ? (
        <Spinner />
      ) : (
        <>
          <Card padding="normal" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Heading as="h2" size="small">
                {t('7-Topic Sync Bus Convergence')}
              </Heading>
              <span data-testid="cluster-convergence-badge">
                <Badge
                  variant={syncStatus?.converged ? 'success' : 'attention'}
                >
                  {syncStatus?.converged ? t('Converged') : t('Syncing')}
                </Badge>
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
              {Object.entries(syncStatus?.latest_revisions ?? {}).map(
                ([topic, rev]) => (
                  <div
                    key={topic}
                    className="rounded border border-line bg-canvas p-2 text-xs"
                    data-testid={`topic-watermark-${topic}`}
                  >
                    <div className="truncate font-mono text-ink-muted">
                      {topic}
                    </div>
                    <div className="mt-1 font-semibold text-ink">#{rev}</div>
                  </div>
                ),
              )}
            </div>
          </Card>

          <Card padding="normal" className="space-y-3">
            <Heading as="h2" size="small">
              {t('Cluster Nodes')} ({syncStatus?.online_nodes ?? 0}{' '}
              {t('online')} / {syncStatus?.stale_nodes ?? 0} {t('stale')})
            </Heading>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2 pr-3">{t('Node')}</th>
                    <th className="py-2 pr-3">{t('Role')}</th>
                    <th className="py-2 pr-3">{t('Status')}</th>
                    <th className="py-2 pr-3">CPU / Mem / Disk</th>
                    <th className="py-2 pr-3">{t('Watermarks')}</th>
                    <th className="py-2">{t('Last Heartbeat')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(syncStatus?.nodes ?? []).map((node) => (
                    <tr
                      key={node.node_name}
                      data-testid={`cluster-node-${node.node_name}`}
                      className="border-b border-line"
                    >
                      <td className="py-2 pr-3 font-mono font-medium">
                        {node.node_name}
                      </td>
                      <td className="py-2 pr-3">{node.node_type}</td>
                      <td className="py-2 pr-3">
                        <Badge
                          variant={
                            node.status === 'online' ? 'success' : 'danger'
                          }
                          size="small"
                        >
                          {node.status}
                        </Badge>
                      </td>
                      <td className="py-2 pr-3 text-xs">
                        {node.cpu_usage}% / {node.memory_usage}% /{' '}
                        {node.disk_usage}%
                      </td>
                      <td className="py-2 pr-3 font-mono text-xs">
                        {JSON.stringify(node.sync_revisions)}
                      </td>
                      <td className="py-2 text-xs">
                        {formatTimestamp(node.last_heartbeat_at, language)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          {perfStats?.process_memory && (
            <Card padding="normal" className="flex flex-wrap gap-6 text-sm">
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
                <span className="text-ink-muted">Heap: </span>
                <strong>
                  {formatBytes(
                    perfStats.process_memory.heap_used_bytes ?? 0,
                    language,
                  )}
                </strong>
              </div>
              <div>
                <span className="text-ink-muted">{t('Overload Guard')}: </span>
                <Badge
                  variant={perfStats.tripped ? 'danger' : 'success'}
                  size="small"
                >
                  {perfStats.tripped ? t('Tripped (503)') : t('Healthy')}
                </Badge>
              </div>
            </Card>
          )}

          <Card padding="normal" className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <Heading as="h2" size="small">
                {t('Distributed Scheduled & Manual Tasks')}
              </Heading>
              <div className="flex items-end gap-2">
                <FormControl>
                  <FormControl.Label>
                    {t('Log retention days')}
                  </FormControl.Label>
                  <TextInput
                    aria-label="Log retention days"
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
                    <th className="py-2 pr-3">{t('Owner Node')}</th>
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
                      <td className="py-2 pr-3 font-mono">
                        {task.ownerNode || '—'}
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
// 2. `/models/deployments` — `io.net` GPU Model Deployments (`ROADMAP.md:424`)
// ============================================================================

interface IoNetDeploymentDto {
  id: string;
  name: string;
  model_name: string;
  engine: 'vllm' | 'sglang' | 'tgi';
  hardware_id: string;
  gpu_count: number;
  replicas: number;
  location: string;
  status: 'running' | 'stopped' | 'deploying';
  endpoint_url: string;
  hourly_price_usd: number;
  bound_channel_id?: number;
}

export function IoNetDeploymentsPage() {
  const {t} = useTranslation();
  const [name, setName] = useState('');
  const [modelName, setModelName] = useState(
    'meta-llama/Llama-3.3-70B-Instruct',
  );
  const [hardwareId, setHardwareId] = useState('h100-80gb');
  const [engine, setEngine] = useState<'vllm' | 'sglang' | 'tgi'>('vllm');

  const {data: deployments, mutate} = useSWR<IoNetDeploymentDto[]>(
    '/api/deployments',
    async (url: string) => {
      const res = await api.get<ApiEnvelope<IoNetDeploymentDto[]>>(url);
      return res.data?.data ?? [];
    },
  );

  const handleCreate = async () => {
    try {
      await api.post('/api/deployments', {
        name: name.trim() || 'llama-cluster',
        model_name: modelName.trim(),
        hardware_id: hardwareId,
        engine,
        gpu_count: 1,
        replicas: 1,
      });
      toast.success(t('Deployment launched'));
      setName('');
      await mutate();
    } catch (err) {
      handleServerError(err);
    }
  };

  const handleBindChannel = async (id: string) => {
    try {
      await api.post(`/api/deployments/${id}/bind-channel`);
      toast.success(t('Deployment bound to gateway channel'));
      await mutate();
    } catch (err) {
      handleServerError(err);
    }
  };

  const handleToggle = async (d: IoNetDeploymentDto) => {
    try {
      const action = d.status === 'running' ? 'stop' : 'start';
      await api.post(`/api/deployments/${d.id}/${action}`);
      await mutate();
    } catch (err) {
      handleServerError(err);
    }
  };

  return (
    <div className="space-y-6" data-testid="ionet-deployments-page">
      <Heading as="h1" size="medium">
        {t('GPU Model Deployments (io.net)')}
      </Heading>

      <Card padding="normal" className="space-y-4">
        <Heading as="h2" size="small">
          {t('Launch New GPU Deployment')}
        </Heading>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          <FormControl>
            <FormControl.Label>{t('Deployment Name')}</FormControl.Label>
            <TextInput
              aria-label="Deployment Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="prod-llama-70b"
            />
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Model Identifier')}</FormControl.Label>
            <TextInput
              aria-label="Model Identifier"
              value={modelName}
              onChange={(e) => setModelName(e.target.value)}
            />
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Hardware')}</FormControl.Label>
            <NativeSelect
              aria-label="Hardware"
              value={hardwareId}
              onChange={(e) => setHardwareId(e.target.value)}
            >
              <NativeSelect.Option value="h100-80gb">
                NVIDIA H100 80GB ($2.49/h)
              </NativeSelect.Option>
              <NativeSelect.Option value="a100-80gb">
                NVIDIA A100 80GB ($1.49/h)
              </NativeSelect.Option>
              <NativeSelect.Option value="l40s-48gb">
                NVIDIA L40S 48GB ($0.99/h)
              </NativeSelect.Option>
              <NativeSelect.Option value="rtx-4090">
                NVIDIA RTX 4090 ($0.45/h)
              </NativeSelect.Option>
            </NativeSelect>
          </FormControl>
          <FormControl>
            <FormControl.Label>{t('Inference Engine')}</FormControl.Label>
            <NativeSelect
              aria-label="Inference Engine"
              value={engine}
              onChange={(e) =>
                setEngine(e.target.value as 'vllm' | 'sglang' | 'tgi')
              }
            >
              <NativeSelect.Option value="vllm">vLLM</NativeSelect.Option>
              <NativeSelect.Option value="sglang">SGLang</NativeSelect.Option>
              <NativeSelect.Option value="tgi">TGI</NativeSelect.Option>
            </NativeSelect>
          </FormControl>
        </div>
        <Button variant="primary" onClick={handleCreate}>
          {t('Deploy Container')}
        </Button>
      </Card>

      <Card padding="normal">
        <Heading as="h2" size="small" className="mb-3">
          {t('Active Deployments')}
        </Heading>
        {!deployments || deployments.length === 0 ? (
          <Text size="small" className="text-ink-muted">
            {t('No active GPU deployments.')}
          </Text>
        ) : (
          <div className="space-y-3">
            {deployments.map((d) => (
              <div
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded border border-line p-3 text-sm"
              >
                <div>
                  <div className="flex items-center gap-2 font-medium">
                    <span>{d.name}</span>
                    <Badge
                      variant={d.status === 'running' ? 'success' : 'outline'}
                      size="small"
                    >
                      {d.status}
                    </Badge>
                    <span className="font-mono text-xs text-ink-muted">
                      {d.model_name}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-ink-muted">
                    {d.hardware_id} × {d.gpu_count} · {d.engine} · $
                    {d.hourly_price_usd}/h · {d.endpoint_url}
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    size="small"
                    variant="default"
                    onClick={() => void handleToggle(d)}
                  >
                    {d.status === 'running' ? t('Stop') : t('Start')}
                  </Button>
                  <Button
                    size="small"
                    variant="primary"
                    onClick={() => void handleBindChannel(d.id)}
                  >
                    {d.bound_channel_id
                      ? `${t('Channel')} #${d.bound_channel_id}`
                      : t('Bind to Channel')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

// ============================================================================
// 3. `/about`, `/privacy-policy`, `/user-agreement`, `/chat2link`, `/chat/:chatId` (`ROADMAP.md:425`)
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
      : 'http://localhost:3000');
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
            aria-label="Select API Key"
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
