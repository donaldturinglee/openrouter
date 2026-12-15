import {Alert, Badge, Spinner, Text} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import {Link, useParams} from 'react-router';
import useSWR from 'swr';

import {PublicLayout} from '@/components/layout/PublicLayout';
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

export interface ModelSparklineDto {
  model_name: string;
  bucket_timestamps: number[];
  ttft_ms: number[];
  tps: number[];
  latency_ms: number[];
  availability_pct: number[];
  success_rate_pct: number[];
}

export function SparklineMiniSvg(props: {
  values: readonly number[];
  color?: string;
  label?: string;
}) {
  if (!props.values || props.values.length === 0) {
    return null;
  }
  const vals = props.values;
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const width = 96;
  const height = 24;
  const pts = vals
    .map((v, i) => {
      const x = vals.length === 1 ? width / 2 : (i / (vals.length - 1)) * width;
      const y = height - 2 - ((v - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-label={props.label ?? 'sparkline'}
      className="inline-block"
    >
      <polyline
        fill="none"
        stroke={props.color ?? 'currentColor'}
        strokeWidth="1.75"
        points={pts}
      />
    </svg>
  );
}

interface RankingsPayload {
  period_hours: number;
  total_requests: number;
  total_tokens: number;
  items: Array<{
    rank: number;
    model_name: string;
    request_count: number;
    token_used: number;
    quota_used: number;
    share_pct: number;
  }>;
}

/** `/rankings` — Editorial Model Rankings Leaderboard. */
export function ModelRankingsPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((s) => s.currency);
  const [periodHours, setPeriodHours] = useState(168);

  const {data, error, isLoading} = useSWR<RankingsPayload>(
    `/api/rankings?period_hours=${periodHours}`,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<RankingsPayload>>(url, {
        skipErrorHandler: true,
      });
      return (
        res.data?.data ?? {
          period_hours: periodHours,
          total_requests: 0,
          total_tokens: 0,
          items: [],
        }
      );
    },
  );

  return (
    <PublicLayout>
      <div className="space-y-8" data-testid="model-rankings-page">
        <div className="gc-eyebrow-bar">
          <span>{t('Live Gateway Telemetry')}</span>
          <span className="font-mono text-[11.5px] font-normal text-ink-muted">
            {periodHours}h {t('Window')}
          </span>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-serif text-[clamp(2rem,3.4vw,2.95rem)] leading-[1.12] font-normal tracking-[-0.015em] text-ink">
              {t('Model Rankings')}
            </h1>
            <p className="mt-2 text-[15.5px] text-ink-muted">
              {t('Real-time model token share and request leaderboard')}
            </p>
          </div>
          <div className="flex gap-2">
            {[
              {hours: 24, label: '24h'},
              {hours: 168, label: '7d'},
              {hours: 720, label: '30d'},
            ].map((p) => (
              <button
                key={p.hours}
                type="button"
                data-active={periodHours === p.hours}
                onClick={() => setPeriodHours(p.hours)}
                className="gc-nav-pill font-mono"
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        {isLoading ? (
          <Spinner />
        ) : error ? (
          <Alert variant="warning">
            {t('Model rankings require sign-in or are disabled.')}
          </Alert>
        ) : (
          <div className="gc-editorial-card p-6 sm:p-8">
            <div className="mb-6 flex flex-wrap gap-8 border-b border-line pb-5 text-sm text-ink-muted">
              <div>
                <span className="block font-mono text-[11px] uppercase">
                  {t('Total Requests')}
                </span>
                <strong className="mt-1 block font-serif text-2xl font-normal text-ink">
                  {formatNumber(data?.total_requests ?? 0, language)}
                </strong>
              </div>
              <div>
                <span className="block font-mono text-[11px] uppercase">
                  {t('Total Tokens')}
                </span>
                <strong className="mt-1 block font-serif text-2xl font-normal text-ink">
                  {formatCompactNumber(data?.total_tokens ?? 0, language)}
                </strong>
              </div>
            </div>

            {!data || data.items.length === 0 ? (
              <Text size="small" className="text-ink-muted">
                {t('No model usage recorded in this window.')}
              </Text>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-line font-mono text-xs text-ink-muted uppercase">
                      <th className="py-2.5 pr-4">#</th>
                      <th className="py-2.5 pr-4">{t('Model')}</th>
                      <th className="py-2.5 pr-4">{t('Tokens')}</th>
                      <th className="py-2.5 pr-4">{t('Requests')}</th>
                      <th className="py-2.5 pr-4">{t('Volume')}</th>
                      <th className="py-2.5">{t('Market Share')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => (
                      <tr
                        key={item.model_name}
                        className="border-b border-line last:border-b-0"
                      >
                        <td className="py-3 pr-4 font-mono text-ink-muted">
                          {String(item.rank).padStart(2, '0')}
                        </td>
                        <td className="py-3 pr-4 font-mono font-medium">
                          <Link
                            to={`/pricing/${encodeURIComponent(item.model_name)}`}
                            className="text-ink underline decoration-line-strong underline-offset-4 hover:text-accent"
                          >
                            {item.model_name}
                          </Link>
                        </td>
                        <td className="py-3 pr-4 font-mono">
                          {formatCompactNumber(item.token_used, language)}
                        </td>
                        <td className="py-3 pr-4 font-mono">
                          {formatNumber(item.request_count, language)}
                        </td>
                        <td className="py-3 pr-4 font-mono">
                          {formatQuotaWithCurrency(
                            item.quota_used,
                            currency,
                            language,
                          )}
                        </td>
                        <td className="py-3">
                          <Badge variant="accent" size="small">
                            {item.share_pct}%
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </PublicLayout>
  );
}

interface PerfMetricsDetailPayload {
  buckets: Array<{
    bucketTime: number;
    totalCount: number;
    successCount: number;
    ttftSumMs: number;
    ttftCount: number;
    latencySumMs: number;
    latencyCount: number;
    outputTokensSum: number;
    tpsDurationSumMs: number;
  }>;
  sparklines: Record<string, ModelSparklineDto>;
}

/** `/pricing/:modelId` — Last-24h latency/availability charts & multi-SDK code samples. */
export function PricingModelDetailPage() {
  const {t, language} = useTranslation();
  const params = useParams<{modelId: string}>();
  const modelId = decodeURIComponent(params.modelId ?? '');
  const serverAddress =
    useSystemConfigStore((s) => s.serverAddress) ||
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'https://api.example.com');
  const [sampleLang, setSampleLang] = useState<'curl' | 'python' | 'ts'>(
    'curl',
  );

  const {data, isLoading} = useSWR<PerfMetricsDetailPayload>(
    modelId
      ? `/api/perf-metrics?model_name=${encodeURIComponent(modelId)}`
      : null,
    async (url: string) => {
      const res = await api.get<ApiEnvelope<PerfMetricsDetailPayload>>(url, {
        skipErrorHandler: true,
      });
      return res.data?.data ?? {buckets: [], sparklines: {}};
    },
  );

  const spark = data?.sparklines?.[modelId];
  const latestAvail =
    spark && spark.availability_pct.length > 0
      ? spark.availability_pct[spark.availability_pct.length - 1]
      : 100;
  const latestTtft =
    spark && spark.ttft_ms.length > 0
      ? spark.ttft_ms[spark.ttft_ms.length - 1]
      : 0;
  const latestTps =
    spark && spark.tps.length > 0 ? spark.tps[spark.tps.length - 1] : 0;

  const codeSamples: Record<'curl' | 'python' | 'ts', string> = {
    curl: `curl ${serverAddress}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \\
  -d '{
    "model": "${modelId}",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`,
    python: `from openai import OpenAI

client = OpenAI(
    base_url="${serverAddress}/v1",
    api_key="sk-YOUR_API_KEY",
)
resp = client.chat.completions.create(
    model="${modelId}",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(resp.choices[0].message.content)`,
    ts: `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${serverAddress}/v1',
  apiKey: process.env.OPENROUTER_API_KEY,
});
const res = await client.chat.completions.create({
  model: '${modelId}',
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(res.choices[0]?.message.content);`,
  };

  return (
    <PublicLayout>
      <div
        className="mx-auto max-w-5xl space-y-8"
        data-testid="pricing-model-detail-page"
      >
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-6">
          <div>
            <Link to="/pricing" className="gc-nav-pill">
              ← {t('Back to Model Square')}
            </Link>
            <h1 className="mt-4 font-mono text-[clamp(1.65rem,2.8vw,2.35rem)] font-semibold tracking-tight text-ink">
              {modelId}
            </h1>
          </div>
          <Badge variant="success">
            {latestAvail}% {t('Availability')}
          </Badge>
        </div>

        {isLoading ? (
          <Spinner />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="gc-editorial-card p-5">
              <span className="font-mono text-xs text-ink-muted uppercase">
                {t('TTFT (ms)')}
              </span>
              <div className="mt-2 flex items-center justify-between">
                <span className="font-serif text-2xl text-ink">
                  {formatNumber(latestTtft ?? 0, language)} ms
                </span>
                {spark && (
                  <SparklineMiniSvg
                    values={spark.ttft_ms}
                    color="#d97757"
                    label={t('TTFT trend')}
                  />
                )}
              </div>
            </div>
            <div className="gc-editorial-card p-5">
              <span className="font-mono text-xs text-ink-muted uppercase">
                {t('Throughput (TPS)')}
              </span>
              <div className="mt-2 flex items-center justify-between">
                <span className="font-serif text-2xl text-ink">
                  {latestTps ?? 0} tok/s
                </span>
                {spark && (
                  <SparklineMiniSvg
                    values={spark.tps}
                    color="#d97757"
                    label={t('TPS trend')}
                  />
                )}
              </div>
            </div>
            <div className="gc-editorial-card p-5">
              <span className="font-mono text-xs text-ink-muted uppercase">
                {t('Availability (24h)')}
              </span>
              <div className="mt-2 flex items-center justify-between">
                <span className="font-serif text-2xl text-ink">
                  {latestAvail}%
                </span>
                {spark && (
                  <SparklineMiniSvg
                    values={spark.availability_pct}
                    color="#d97757"
                    label={t('Availability trend')}
                  />
                )}
              </div>
            </div>
          </div>
        )}

        {spark && spark.bucket_timestamps.length > 0 && (
          <div className="gc-editorial-card p-6">
            <h2 className="font-serif text-xl font-normal text-ink">
              {t('Recent Hourly Buckets')}
            </h2>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead>
                  <tr className="border-b border-line text-ink-muted uppercase">
                    <th className="py-2 pr-3">{t('Hour')}</th>
                    <th className="py-2 pr-3">{t('TTFT (ms)')}</th>
                    <th className="py-2 pr-3">TPS</th>
                    <th className="py-2 pr-3">{t('Latency (ms)')}</th>
                    <th className="py-2">{t('Availability')}</th>
                  </tr>
                </thead>
                <tbody>
                  {spark.bucket_timestamps.map((ts, i) => (
                    <tr
                      key={ts}
                      className="border-b border-line last:border-b-0"
                    >
                      <td className="py-2 pr-3">
                        {formatTimestamp(ts, language)}
                      </td>
                      <td className="py-2 pr-3">{spark.ttft_ms[i]}</td>
                      <td className="py-2 pr-3">{spark.tps[i]}</td>
                      <td className="py-2 pr-3">{spark.latency_ms[i]}</td>
                      <td className="py-2">{spark.availability_pct[i]}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="gc-editorial-card space-y-4 p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-serif text-xl font-normal text-ink">
              {t('Quickstart Code Samples')}
            </h2>
            <div className="flex gap-1.5">
              {(['curl', 'python', 'ts'] as const).map((lang) => (
                <button
                  key={lang}
                  type="button"
                  data-active={sampleLang === lang}
                  onClick={() => setSampleLang(lang)}
                  className="gc-nav-pill font-mono"
                >
                  {lang === 'curl'
                    ? 'cURL'
                    : lang === 'python'
                      ? 'Python'
                      : 'TypeScript'}
                </button>
              ))}
            </div>
          </div>
          <pre
            data-testid="model-detail-code-sample"
            className="overflow-x-auto rounded-xl border border-gc-stone-750 bg-gc-slate p-4 font-mono text-xs leading-relaxed text-gc-ivory"
          >
            {codeSamples[sampleLang]}
          </pre>
        </div>
      </div>
    </PublicLayout>
  );
}
