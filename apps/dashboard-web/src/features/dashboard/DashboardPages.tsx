import {Alert, Badge, Spinner, Text} from '@gamecrafters/base-ui/react';
import {Link, useLocation} from 'react-router';
import useSWR from 'swr';

import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import type {ApiEnvelope} from '@/utilities/error';
import {
  formatCompactNumber,
  formatDisplayVersion,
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
      className="flex flex-wrap gap-2 border-b border-line pb-4"
    >
      {tabs.map((tab) => {
        const active = tab.match.includes(location.pathname);
        return (
          <Link
            key={tab.to}
            to={tab.to}
            data-active={active}
            className="gc-nav-pill"
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** `/dashboard` & `/dashboard/overview` */
export function DashboardOverviewPage() {
  const {t, language} = useTranslation();
  const systemName = useSystemConfigStore((s) => s.systemName);
  const version = useSystemConfigStore((s) => s.version);
  const serverAddress = useSystemConfigStore((s) => s.serverAddress);
  const currency = useSystemConfigStore((s) => s.currency);
  const user = useAuthStore((s) => s.user);
  const role = user?.role ?? 1;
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
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
            {systemName} · {formatDisplayVersion(version)}
          </p>
          <h1 className="mt-1 font-serif text-[clamp(1.75rem,2.6vw,2.35rem)] leading-tight font-normal text-ink">
            {t('Dashboard')}
          </h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            to="/keys"
            className="gc-btn-secondary min-h-[2.125rem] px-3.5 py-1.5 text-[13px]"
          >
            {t('API Keys')}
          </Link>
          <Link
            to="/playground"
            className="gc-btn-primary min-h-[2.125rem] px-3.5 py-1.5 text-[13px]"
          >
            {t('Playground')}
          </Link>
        </div>
      </div>

      <DashboardSubNav />

      <div className="gc-editorial-card flex flex-col justify-between gap-3 p-5 sm:flex-row sm:items-center">
        <div>
          <p className="font-sans text-[15px] font-semibold text-ink">
            {t('Powerful API Management Platform')}
          </p>
          {serverAddress && (
            <p className="mt-1 font-mono text-xs text-ink-muted">
              {t('Gateway Base URL')}:{' '}
              <span className="text-ink">{serverAddress}</span>
            </p>
          )}
        </div>
        <Link to="/pricing" className="gc-nav-pill self-start sm:self-auto">
          {t('Model Square')} →
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="gc-editorial-card p-5">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted uppercase">
            {t('Total Requests (7d)')}
          </span>
          <div
            className="mt-2 font-serif text-3xl font-normal text-ink"
            data-testid="kpi-total-requests"
          >
            {formatNumber(analytics?.summary.total_count ?? 0, language)}
          </div>
        </div>
        <div className="gc-editorial-card p-5">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted uppercase">
            {t('Total Quota Consumed')}
          </span>
          <div
            className="mt-2 font-serif text-3xl font-normal text-ink"
            data-testid="kpi-total-quota"
          >
            {formatQuotaWithCurrency(
              analytics?.summary.total_quota ?? 0,
              currency,
              language,
            )}
          </div>
        </div>
        <div className="gc-editorial-card p-5">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted uppercase">
            {t('Total Tokens')}
          </span>
          <div
            className="mt-2 font-serif text-3xl font-normal text-ink"
            data-testid="kpi-total-tokens"
          >
            {formatCompactNumber(
              analytics?.summary.total_tokens ?? 0,
              language,
            )}
          </div>
        </div>
        <div className="gc-editorial-card p-5">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted uppercase">
            {t('Active Models')}
          </span>
          <div className="mt-2 font-serif text-3xl font-normal text-ink">
            {formatNumber(analytics?.summary.unique_models ?? 0, language)}
          </div>
        </div>
      </div>

      {announcements.length > 0 && (
        <div className="gc-editorial-card p-6">
          <h2 className="font-serif text-xl font-normal text-ink">
            {t('Announcements')}
          </h2>
          <ul className="mt-3 space-y-2.5 text-sm">
            {announcements.map((a, idx) => (
              <li
                key={idx}
                className="flex items-center justify-between border-b border-line pb-2.5 last:border-b-0"
              >
                <span>{a.content}</span>
                {a.publishDate && (
                  <span className="font-mono text-xs text-ink-muted">
                    {a.publishDate}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {apiInfoList.length > 0 && (
        <div className="gc-editorial-card p-6">
          <h2 className="font-serif text-xl font-normal text-ink">
            {t('API Endpoints')}
          </h2>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            {apiInfoList.map((ep, idx) => (
              <div
                key={idx}
                className="rounded-xl border border-line bg-surface p-3.5 text-sm"
              >
                <div className="font-mono font-medium text-ink">{ep.url}</div>
                <div className="mt-1 text-xs text-ink-muted">
                  {ep.route} — {ep.description}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {uptime && uptime.groups.length > 0 && (
        <div className="gc-editorial-card p-6">
          <h2 className="font-serif text-xl font-normal text-ink">
            {t('Service Status (Uptime Kuma)')}
          </h2>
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
                      className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 font-mono text-xs"
                    >
                      <span>{m.name}</span>
                      <span>{m.uptime_24h}%</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {faqList.length > 0 && (
        <div className="gc-editorial-card p-6">
          <h2 className="font-serif text-xl font-normal text-ink">
            {t('Frequently Asked Questions')}
          </h2>
          <div className="mt-3 space-y-3 text-sm">
            {faqList.map((f, idx) => (
              <div
                key={idx}
                className="border-b border-line pb-2.5 last:border-b-0"
              >
                <div className="font-semibold text-ink">{f.question}</div>
                <div className="mt-1 text-ink-muted">{f.answer}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** `/dashboard/models` */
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
      <h1 className="font-serif text-[clamp(1.75rem,2.6vw,2.35rem)] leading-tight font-normal text-ink">
        {t('Models Analytics')}
      </h1>
      <DashboardSubNav />

      {isLoading ? (
        <Spinner />
      ) : (
        <div className="gc-editorial-card p-6">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line font-mono text-xs text-ink-muted uppercase">
                  <th className="py-2.5 pr-4">{t('Model')}</th>
                  <th className="py-2.5 pr-4">{t('Requests')}</th>
                  <th className="py-2.5 pr-4">{t('Tokens')}</th>
                  <th className="py-2.5 pr-4">{t('Spend')}</th>
                  <th className="py-2.5 pr-4">TTFT (ms)</th>
                  <th className="py-2.5 pr-4">TPS</th>
                  <th className="py-2.5">{t('Availability')}</th>
                </tr>
              </thead>
              <tbody>
                {(analytics?.by_model ?? []).map((m) => {
                  const p = perfByModel.get(m.model_name);
                  return (
                    <tr
                      key={m.model_name}
                      className="border-b border-line last:border-b-0"
                    >
                      <td className="py-2.5 pr-4 font-mono font-medium">
                        {m.model_name}
                      </td>
                      <td className="py-2.5 pr-4 font-mono">
                        {formatNumber(m.count, language)}
                      </td>
                      <td className="py-2.5 pr-4 font-mono">
                        {formatCompactNumber(m.token_used, language)}
                      </td>
                      <td className="py-2.5 pr-4 font-mono">
                        {formatQuotaWithCurrency(m.quota, currency, language)}
                      </td>
                      <td className="py-2.5 pr-4 font-mono">
                        {p ? p.avg_ttft_ms : '—'}
                      </td>
                      <td className="py-2.5 pr-4 font-mono">
                        {p ? p.avg_tps : '—'}
                      </td>
                      <td className="py-2.5 font-mono">
                        {p ? `${p.availability_pct}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * `/dashboard/flow` — Role-Isolated Traffic Sankey Diagram:
 * - Common user: `token -> group -> model`
 * - Admin: `user -> group -> model -> channel` (no tokens!)
 * - Root: `user -> token -> group -> model -> channel`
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
      <h1 className="font-serif text-[clamp(1.75rem,2.6vw,2.35rem)] leading-tight font-normal text-ink">
        {t('Traffic Sankey Flow')}
      </h1>
      <DashboardSubNav />

      {isLoading ? (
        <Spinner />
      ) : !data || data.nodes.length === 0 ? (
        <Alert variant="default">
          {t('No traffic flow data recorded yet.')}
        </Alert>
      ) : (
        <div className="gc-editorial-card space-y-5 p-6">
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
                <div className="font-mono text-xs font-semibold text-ink-muted uppercase">
                  {layer}
                </div>
                {data.nodes
                  .filter((n) => n.layer === layer)
                  .map((node) => (
                    <div
                      key={node.id}
                      data-testid={`sankey-node-${node.id}`}
                      className="rounded-lg border border-line bg-surface px-3 py-2 font-mono text-xs font-medium text-ink"
                    >
                      {node.label}
                    </div>
                  ))}
              </div>
            ))}
          </div>

          <div className="border-t border-line pt-4">
            <h3 className="font-serif text-lg font-normal text-ink">
              {t('Flow Links')}
            </h3>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead>
                  <tr className="border-b border-line text-ink-muted uppercase">
                    <th className="py-2 pr-3">{t('Source')}</th>
                    <th className="py-2 pr-3">{t('Target')}</th>
                    <th className="py-2 pr-3">{t('Requests')}</th>
                    <th className="py-2 pr-3">{t('Tokens')}</th>
                    <th className="py-2">{t('Quota')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.links.map((lk) => (
                    <tr
                      key={`${lk.source}->${lk.target}`}
                      className="border-b border-line last:border-b-0"
                    >
                      <td className="py-2 pr-3">{lk.source}</td>
                      <td className="py-2 pr-3">{lk.target}</td>
                      <td className="py-2 pr-3">
                        {formatNumber(lk.count, language)}
                      </td>
                      <td className="py-2 pr-3">
                        {formatCompactNumber(lk.tokens, language)}
                      </td>
                      <td className="py-2">
                        {formatQuotaWithCurrency(lk.quota, currency, language)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** `/dashboard/users` */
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
      <h1 className="font-serif text-[clamp(1.75rem,2.6vw,2.35rem)] leading-tight font-normal text-ink">
        {t('Users Analytics')}
      </h1>
      <DashboardSubNav />

      {isLoading ? (
        <Spinner />
      ) : (
        <div className="gc-editorial-card p-6">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line font-mono text-xs text-ink-muted uppercase">
                <th className="py-2.5 pr-4">{t('User')}</th>
                <th className="py-2.5 pr-4">{t('Requests')}</th>
                <th className="py-2.5 pr-4">{t('Tokens')}</th>
                <th className="py-2.5">{t('Total Spend')}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.by_user ?? []).map((u) => (
                <tr
                  key={u.user_id}
                  className="border-b border-line last:border-b-0"
                >
                  <td className="py-2.5 pr-4 font-medium">{u.username}</td>
                  <td className="py-2.5 pr-4 font-mono">
                    {formatNumber(u.count, language)}
                  </td>
                  <td className="py-2.5 pr-4 font-mono">
                    {formatCompactNumber(u.token_used, language)}
                  </td>
                  <td className="py-2.5 font-mono">
                    {formatQuotaWithCurrency(u.quota, currency, language)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data && data.items.length > 0 && (
            <Text size="small" className="mt-3 block font-mono text-ink-muted">
              {t('Latest bucket')}:{' '}
              {formatTimestamp(
                data.items[data.items.length - 1]!.createdAt,
                language,
              )}
            </Text>
          )}
        </div>
      )}
    </div>
  );
}
