import {
  Alert,
  Badge,
  Button,
  Card,
  Heading,
  Spinner,
  Text,
} from '@gamecrafters/base-ui/react';
import {Link, useLocation} from 'react-router';
import useSWR from 'swr';

import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import type {ApiEnvelope} from '@/utilities/error';
import {
  formatCompactNumber,
  formatNumber,
  formatQuotaWithCurrency,
  formatTimestamp,
} from '@/utilities/format';
import {api} from '@/utilities/http';

interface DashboardDataPayload {
  items: Array<{
    createdAt: number;
    modelName: string;
    username: string;
    group: string;
    count: number;
    quota: number;
    tokenUsed: number;
  }>;
  summary: {
    total_count: number;
    total_quota: number;
    total_tokens: number;
    unique_models: number;
    unique_users: number;
  };
  by_model: Array<{
    model_name: string;
    count: number;
    quota: number;
    token_used: number;
  }>;
  by_user: Array<{
    user_id: number;
    username: string;
    count: number;
    quota: number;
    token_used: number;
  }>;
}

interface UptimeStatusPayload {
  enabled: boolean;
  groups: Array<{
    categoryName: string;
    slug: string;
    description?: string;
    ok: boolean;
    monitors: Array<{
      id: number | string;
      name: string;
      status: 'up' | 'down' | 'pending';
      uptime_24h: number;
    }>;
  }>;
}

interface SankeyPayload {
  layers: string[];
  nodes: Array<{id: string; label: string; layer: string}>;
  links: Array<{
    source: string;
    target: string;
    quota: number;
    count: number;
    tokens: number;
  }>;
}

interface PerfSummaryPayload {
  items: Array<{
    model_name: string;
    group: string;
    total_requests: number;
    success_count: number;
    avg_ttft_ms: number;
    avg_latency_ms: number;
    avg_tps: number;
    availability_pct: number;
    success_rate_pct: number;
  }>;
}

function DashboardSubNav() {
  const {t} = useTranslation();
  const location = useLocation();
  const role = useAuthStore((s) => s.user?.role ?? 1);
  const isAdmin = role >= 10;

  const tabs = [
    {
      to: '/dashboard/overview',
      match: ['/dashboard', '/dashboard/overview'],
      label: t('Overview'),
    },
    {
      to: '/dashboard/models',
      match: ['/dashboard/models'],
      label: t('Models Analytics'),
    },
    {
      to: '/dashboard/flow',
      match: ['/dashboard/flow'],
      label: t('Traffic Flow'),
    },
    ...(isAdmin
      ? [
          {
            to: '/dashboard/users',
            match: ['/dashboard/users'],
            label: t('Users Analytics'),
          },
        ]
      : []),
  ];

  return (
    <nav
      aria-label="Dashboard sections"
      className="flex flex-wrap gap-2 border-b border-line pb-3"
    >
      {tabs.map((tab) => {
        const active = tab.match.includes(location.pathname);
        return (
          <Button
            key={tab.to}
            as={Link}
            to={tab.to}
            variant={active ? 'primary' : 'default'}
            size="small"
          >
            {tab.label}
          </Button>
        );
      })}
    </nav>
  );
}

/** `/dashboard` & `/dashboard/overview` (`ROADMAP.md:425`) */
export function DashboardOverviewPage() {
  const {t, language} = useTranslation();
  const systemName = useSystemConfigStore((s) => s.systemName);
  const version = useSystemConfigStore((s) => s.version);
  const serverAddress = useSystemConfigStore((s) => s.serverAddress);
  const currency = useSystemConfigStore((s) => s.currency);
  const role = useAuthStore((s) => s.user?.role ?? 1);
  const isAdmin = role >= 10;

  const dataEndpoint = isAdmin ? '/api/data' : '/api/data/self';
  const {data: analytics} = useSWR<DashboardDataPayload>(
    dataEndpoint,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<DashboardDataPayload>>(url, {
        skipErrorHandler: true,
      });
      return (
        res.data?.data ?? {
          items: [],
          summary: {
            total_count: 0,
            total_quota: 0,
            total_tokens: 0,
            unique_models: 0,
            unique_users: 0,
          },
          by_model: [],
          by_user: [],
        }
      );
    },
  );

  const {data: uptime} = useSWR<UptimeStatusPayload>(
    '/api/uptime/status',
    async (url: string) => {
      const res = await api.get<ApiEnvelope<UptimeStatusPayload>>(url, {
        skipErrorHandler: true,
      });
      return res.data?.data ?? {enabled: false, groups: []};
    },
  );

  const {data: statusMeta} = useSWR<Record<string, unknown>>(
    '/api/status',
    async (url: string) => {
      const res = await api.get<ApiEnvelope<Record<string, unknown>>>(url, {
        skipErrorHandler: true,
      });
      return res.data?.data ?? {};
    },
  );

  const announcements = Array.isArray(statusMeta?.announcements)
    ? (statusMeta.announcements as Array<{
        content: string;
        publishDate?: string;
      }>)
    : [];
  const apiInfoList = Array.isArray(statusMeta?.api_info)
    ? (statusMeta.api_info as Array<{
        url: string;
        route: string;
        description: string;
      }>)
    : [];
  const faqList = Array.isArray(statusMeta?.faq)
    ? (statusMeta.faq as Array<{question: string; answer: string}>)
    : [];

  return (
    <div className="space-y-6" data-testid="dashboard-overview-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="medium">
            {t('Dashboard')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {systemName} · {version}
          </Text>
        </div>
      </div>

      <DashboardSubNav />

      <Card padding="normal">
        <Text as="p" size="medium">
          {t('Powerful API Management Platform')}
        </Text>
        {serverAddress && (
          <Text as="p" size="small" className="mt-1 font-mono text-ink-muted">
            {t('Gateway Base URL')}: {serverAddress}
          </Text>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card padding="normal">
          <Text size="small" className="text-ink-muted">
            {t('Total Requests (7d)')}
          </Text>
          <div
            className="mt-1 text-2xl font-semibold text-ink"
            data-testid="kpi-total-requests"
          >
            {formatNumber(analytics?.summary.total_count ?? 0, language)}
          </div>
        </Card>
        <Card padding="normal">
          <Text size="small" className="text-ink-muted">
            {t('Total Quota Consumed')}
          </Text>
          <div
            className="mt-1 text-2xl font-semibold text-ink"
            data-testid="kpi-total-quota"
          >
            {formatQuotaWithCurrency(
              analytics?.summary.total_quota ?? 0,
              currency,
              language,
            )}
          </div>
        </Card>
        <Card padding="normal">
          <Text size="small" className="text-ink-muted">
            {t('Total Tokens')}
          </Text>
          <div
            className="mt-1 text-2xl font-semibold text-ink"
            data-testid="kpi-total-tokens"
          >
            {formatCompactNumber(
              analytics?.summary.total_tokens ?? 0,
              language,
            )}
          </div>
        </Card>
        <Card padding="normal">
          <Text size="small" className="text-ink-muted">
            {t('Active Models')}
          </Text>
          <div className="mt-1 text-2xl font-semibold text-ink">
            {formatNumber(analytics?.summary.unique_models ?? 0, language)}
          </div>
        </Card>
      </div>

      {announcements.length > 0 && (
        <Card padding="normal">
          <Heading as="h2" size="small">
            {t('Announcements')}
          </Heading>
          <ul className="mt-3 space-y-2 text-sm">
            {announcements.map((a, idx) => (
              <li
                key={idx}
                className="flex items-center justify-between border-b border-line pb-2 last:border-b-0"
              >
                <span>{a.content}</span>
                {a.publishDate && (
                  <span className="text-xs text-ink-muted">
                    {a.publishDate}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {apiInfoList.length > 0 && (
        <Card padding="normal">
          <Heading as="h2" size="small">
            {t('API Endpoints')}
          </Heading>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            {apiInfoList.map((ep, idx) => (
              <div
                key={idx}
                className="rounded border border-line bg-canvas p-3 text-sm"
              >
                <div className="font-mono font-medium text-ink">{ep.url}</div>
                <div className="text-xs text-ink-muted">
                  {ep.route} — {ep.description}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {uptime && uptime.groups.length > 0 && (
        <Card padding="normal">
          <Heading as="h2" size="small">
            {t('Service Status (Uptime Kuma)')}
          </Heading>
          <div className="mt-3 space-y-3">
            {uptime.groups.map((grp) => (
              <div key={grp.categoryName} className="space-y-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{grp.categoryName}</span>
                  <Badge variant={grp.ok ? 'success' : 'danger'} size="small">
                    {grp.ok ? t('Operational') : t('Degraded')}
                  </Badge>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {grp.monitors.map((m) => (
                    <div
                      key={String(m.id)}
                      className="flex items-center justify-between rounded border border-line px-3 py-2 text-xs"
                    >
                      <span>{m.name}</span>
                      <span>{m.uptime_24h}%</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {faqList.length > 0 && (
        <Card padding="normal">
          <Heading as="h2" size="small">
            {t('Frequently Asked Questions')}
          </Heading>
          <div className="mt-3 space-y-3 text-sm">
            {faqList.map((f, idx) => (
              <div
                key={idx}
                className="border-b border-line pb-2 last:border-b-0"
              >
                <div className="font-medium text-ink">{f.question}</div>
                <div className="mt-1 text-ink-muted">{f.answer}</div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

/** `/dashboard/models` (`ROADMAP.md:425`) */
export function DashboardModelsPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((s) => s.currency);
  const role = useAuthStore((s) => s.user?.role ?? 1);
  const dataEndpoint = role >= 10 ? '/api/data' : '/api/data/self';

  const {data: analytics, isLoading} = useSWR<DashboardDataPayload>(
    dataEndpoint,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<DashboardDataPayload>>(url);
      return (
        res.data?.data ?? {
          items: [],
          summary: {
            total_count: 0,
            total_quota: 0,
            total_tokens: 0,
            unique_models: 0,
            unique_users: 0,
          },
          by_model: [],
          by_user: [],
        }
      );
    },
  );

  const {data: perf} = useSWR<PerfSummaryPayload>(
    '/api/perf-metrics/summary',
    async (url: string) => {
      const res = await api.get<ApiEnvelope<PerfSummaryPayload>>(url, {
        skipErrorHandler: true,
      });
      return res.data?.data ?? {items: []};
    },
  );

  const perfByModel = new Map(
    (perf?.items ?? []).map((p) => [p.model_name, p]),
  );

  return (
    <div className="space-y-6" data-testid="dashboard-models-page">
      <Heading as="h1" size="medium">
        {t('Models Analytics')}
      </Heading>
      <DashboardSubNav />

      {isLoading ? (
        <Spinner />
      ) : (
        <Card padding="normal">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-ink-muted">
                  <th className="py-2 pr-4">{t('Model')}</th>
                  <th className="py-2 pr-4">{t('Requests')}</th>
                  <th className="py-2 pr-4">{t('Tokens')}</th>
                  <th className="py-2 pr-4">{t('Spend')}</th>
                  <th className="py-2 pr-4">TTFT (ms)</th>
                  <th className="py-2 pr-4">TPS</th>
                  <th className="py-2">{t('Availability')}</th>
                </tr>
              </thead>
              <tbody>
                {(analytics?.by_model ?? []).map((m) => {
                  const p = perfByModel.get(m.model_name);
                  return (
                    <tr key={m.model_name} className="border-b border-line">
                      <td className="py-2 pr-4 font-mono font-medium">
                        {m.model_name}
                      </td>
                      <td className="py-2 pr-4">
                        {formatNumber(m.count, language)}
                      </td>
                      <td className="py-2 pr-4">
                        {formatCompactNumber(m.token_used, language)}
                      </td>
                      <td className="py-2 pr-4">
                        {formatQuotaWithCurrency(m.quota, currency, language)}
                      </td>
                      <td className="py-2 pr-4">{p ? p.avg_ttft_ms : '—'}</td>
                      <td className="py-2 pr-4">{p ? p.avg_tps : '—'}</td>
                      <td className="py-2">
                        {p ? `${p.availability_pct}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

/**
 * `/dashboard/flow` — Role-Isolated Traffic Sankey Diagram (`ROADMAP.md:411, 425`):
 * - Common user: `token -> group -> model`
 * - Admin: `user -> group -> model -> channel` (no tokens!)
 * - Root: `user -> node -> token -> group -> model -> channel`
 */
export function DashboardFlowPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((s) => s.currency);
  const role = useAuthStore((s) => s.user?.role ?? 1);
  const sankeyUrl = role >= 10 ? '/api/data/sankey' : '/api/data/self/sankey';

  const {data, isLoading} = useSWR<SankeyPayload>(
    sankeyUrl,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<SankeyPayload>>(url);
      return res.data?.data ?? {layers: [], nodes: [], links: []};
    },
  );

  return (
    <div className="space-y-6" data-testid="dashboard-flow-page">
      <Heading as="h1" size="medium">
        {t('Traffic Sankey Flow')}
      </Heading>
      <DashboardSubNav />

      {isLoading ? (
        <Spinner />
      ) : !data || data.nodes.length === 0 ? (
        <Alert variant="default">
          {t('No traffic flow data recorded yet.')}
        </Alert>
      ) : (
        <Card padding="normal" className="space-y-4">
          <div
            className="flex flex-wrap items-center gap-2"
            data-testid="sankey-layers-banner"
          >
            <Text size="small" className="text-ink-muted">
              {t('Active Topology')}:
            </Text>
            {data.layers.map((layer, idx) => (
              <span key={layer} className="inline-flex items-center gap-1">
                <Badge variant="accent" size="small">
                  {layer}
                </Badge>
                {idx < data.layers.length - 1 && (
                  <span className="text-ink-muted">→</span>
                )}
              </span>
            ))}
          </div>

          <div
            className="grid gap-4"
            style={{
              gridTemplateColumns: `repeat(${Math.max(1, data.layers.length)}, minmax(120px, 1fr))`,
            }}
          >
            {data.layers.map((layer) => (
              <div key={layer} className="space-y-2">
                <div className="text-xs font-semibold text-ink-muted uppercase">
                  {layer}
                </div>
                {data.nodes
                  .filter((n) => n.layer === layer)
                  .map((node) => (
                    <div
                      key={node.id}
                      data-testid={`sankey-node-${node.id}`}
                      className="rounded border border-line bg-canvas px-2.5 py-2 text-xs font-medium text-ink"
                    >
                      {node.label}
                    </div>
                  ))}
              </div>
            ))}
          </div>

          <div className="border-t border-line pt-4">
            <Heading as="h3" size="small">
              {t('Flow Links')}
            </Heading>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-1.5 pr-3">{t('Source')}</th>
                    <th className="py-1.5 pr-3">{t('Target')}</th>
                    <th className="py-1.5 pr-3">{t('Requests')}</th>
                    <th className="py-1.5 pr-3">{t('Tokens')}</th>
                    <th className="py-1.5">{t('Quota')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.links.map((lk) => (
                    <tr
                      key={`${lk.source}->${lk.target}`}
                      className="border-b border-line"
                    >
                      <td className="py-1.5 pr-3 font-mono">{lk.source}</td>
                      <td className="py-1.5 pr-3 font-mono">{lk.target}</td>
                      <td className="py-1.5 pr-3">
                        {formatNumber(lk.count, language)}
                      </td>
                      <td className="py-1.5 pr-3">
                        {formatCompactNumber(lk.tokens, language)}
                      </td>
                      <td className="py-1.5">
                        {formatQuotaWithCurrency(lk.quota, currency, language)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}

/** `/dashboard/users` (`ROADMAP.md:425`) */
export function DashboardUsersPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((s) => s.currency);

  const {data, isLoading} = useSWR<DashboardDataPayload>(
    '/api/data',
    async (url: string) => {
      const res = await api.get<ApiEnvelope<DashboardDataPayload>>(url);
      return (
        res.data?.data ?? {
          items: [],
          summary: {
            total_count: 0,
            total_quota: 0,
            total_tokens: 0,
            unique_models: 0,
            unique_users: 0,
          },
          by_model: [],
          by_user: [],
        }
      );
    },
  );

  return (
    <div className="space-y-6" data-testid="dashboard-users-page">
      <Heading as="h1" size="medium">
        {t('Users Analytics')}
      </Heading>
      <DashboardSubNav />

      {isLoading ? (
        <Spinner />
      ) : (
        <Card padding="normal">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line text-ink-muted">
                <th className="py-2 pr-4">{t('User')}</th>
                <th className="py-2 pr-4">{t('Requests')}</th>
                <th className="py-2 pr-4">{t('Tokens')}</th>
                <th className="py-2">{t('Total Spend')}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.by_user ?? []).map((u) => (
                <tr key={u.user_id} className="border-b border-line">
                  <td className="py-2 pr-4 font-medium">{u.username}</td>
                  <td className="py-2 pr-4">
                    {formatNumber(u.count, language)}
                  </td>
                  <td className="py-2 pr-4">
                    {formatCompactNumber(u.token_used, language)}
                  </td>
                  <td className="py-2">
                    {formatQuotaWithCurrency(u.quota, currency, language)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data && data.items.length > 0 && (
            <Text size="small" className="mt-3 block text-ink-muted">
              {t('Latest bucket')}:{' '}
              {formatTimestamp(
                data.items[data.items.length - 1]!.createdAt,
                language,
              )}
            </Text>
          )}
        </Card>
      )}
    </div>
  );
}
