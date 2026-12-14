import {
  Alert,
  Badge,
  Button,
  Card,
  Heading,
  Spinner,
  Text,
} from '@gamecrafters/base-ui/react';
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

/** `/rankings` — Public (or `HeaderNavModules`-gated) Model Rankings Page (`ROADMAP.md:411, 425`). */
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
      <div
        className="mx-auto max-w-6xl space-y-6 px-4 py-8"
        data-testid="model-rankings-page"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Heading as="h1" size="large">
              {t('Model Rankings')}
            </Heading>
            <Text size="small" className="mt-1 block text-ink-muted">
              {t('Real-time model token share and request leaderboard')}
            </Text>
          </div>
          <div className="flex gap-2">
            {[
              {hours: 24, label: '24h'},
              {hours: 168, label: '7d'},
              {hours: 720, label: '30d'},
            ].map((p) => (
              <Button
                key={p.hours}
                size="small"
                variant={periodHours === p.hours ? 'primary' : 'default'}
                onClick={() => setPeriodHours(p.hours)}
              >
                {p.label}
              </Button>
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
          <Card padding="normal">
            <div className="mb-4 flex flex-wrap gap-6 text-sm text-ink-muted">
              <span>
                {t('Total Requests')}:{' '}
                <strong className="text-ink">
                  {formatNumber(data?.total_requests ?? 0, language)}
                </strong>
              </span>
              <span>
                {t('Total Tokens')}:{' '}
                <strong className="text-ink">
                  {formatCompactNumber(data?.total_tokens ?? 0, language)}
                </strong>
              </span>
            </div>

            {!data || data.items.length === 0 ? (
              <Text size="small" className="text-ink-muted">
                {t('No model usage recorded in this window.')}
              </Text>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-line text-ink-muted">
                      <th className="py-2 pr-4">#</th>
                      <th className="py-2 pr-4">{t('Model')}</th>
                      <th className="py-2 pr-4">{t('Tokens')}</th>
                      <th className="py-2 pr-4">{t('Requests')}</th>
                      <th className="py-2 pr-4">{t('Volume')}</th>
                      <th className="py-2">{t('Market Share')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => (
                      <tr
                        key={item.model_name}
                        className="border-b border-line"
                      >
                        <td className="py-2.5 pr-4 font-semibold">
                          #{item.rank}
                        </td>
                        <td className="py-2.5 pr-4 font-mono">
                          <Link
                            to={`/pricing/${encodeURIComponent(item.model_name)}`}
                            className="underline hover:text-accent"
                          >
                            {item.model_name}
                          </Link>
                        </td>
                        <td className="py-2.5 pr-4">
                          {formatCompactNumber(item.token_used, language)}
                        </td>
                        <td className="py-2.5 pr-4">
                          {formatNumber(item.request_count, language)}
                        </td>
                        <td className="py-2.5 pr-4">
                          {formatQuotaWithCurrency(
                            item.quota_used,
                            currency,
                            language,
                          )}
                        </td>
                        <td className="py-2.5">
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
          </Card>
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

/** `/pricing/:modelId` — Last-24h latency/availability charts & multi-SDK code samples (`ROADMAP.md:425`). */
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
        className="mx-auto max-w-5xl space-y-6 px-4 py-8"
        data-testid="pricing-model-detail-page"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Button as={Link} to="/pricing" variant="default" size="small">
              ← {t('Back to Model Square')}
            </Button>
            <Heading as="h1" size="large" className="mt-3 font-mono">
              {modelId}
            </Heading>
          </div>
          <Badge variant="success">
            {latestAvail}% {t('Availability')}
          </Badge>
        </div>

        {isLoading ? (
          <Spinner />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Card padding="normal">
              <Text size="small" className="text-ink-muted">
                TTFT (ms)
              </Text>
              <div className="mt-1 flex items-center justify-between">
                <span className="text-xl font-semibold">
                  {formatNumber(latestTtft ?? 0, language)} ms
                </span>
                {spark && (
                  <SparklineMiniSvg values={spark.ttft_ms} label="TTFT trend" />
                )}
              </div>
            </Card>
            <Card padding="normal">
              <Text size="small" className="text-ink-muted">
                {t('Throughput (TPS)')}
              </Text>
              <div className="mt-1 flex items-center justify-between">
                <span className="text-xl font-semibold">
                  {latestTps ?? 0} tok/s
                </span>
                {spark && (
                  <SparklineMiniSvg values={spark.tps} label="TPS trend" />
                )}
              </div>
            </Card>
            <Card padding="normal">
              <Text size="small" className="text-ink-muted">
                {t('Availability (24h)')}
              </Text>
              <div className="mt-1 flex items-center justify-between">
                <span className="text-xl font-semibold">{latestAvail}%</span>
                {spark && (
                  <SparklineMiniSvg
                    values={spark.availability_pct}
                    label="Availability trend"
                  />
                )}
              </div>
            </Card>
          </div>
        )}

        {spark && spark.bucket_timestamps.length > 0 && (
          <Card padding="normal">
            <Heading as="h2" size="small">
              {t('Recent Hourly Buckets')}
            </Heading>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-1.5 pr-3">{t('Hour')}</th>
                    <th className="py-1.5 pr-3">TTFT (ms)</th>
                    <th className="py-1.5 pr-3">TPS</th>
                    <th className="py-1.5 pr-3">{t('Latency (ms)')}</th>
                    <th className="py-1.5">{t('Availability')}</th>
                  </tr>
                </thead>
                <tbody>
                  {spark.bucket_timestamps.map((ts, i) => (
                    <tr key={ts} className="border-b border-line">
                      <td className="py-1.5 pr-3">
                        {formatTimestamp(ts, language)}
                      </td>
                      <td className="py-1.5 pr-3">{spark.ttft_ms[i]}</td>
                      <td className="py-1.5 pr-3">{spark.tps[i]}</td>
                      <td className="py-1.5 pr-3">{spark.latency_ms[i]}</td>
                      <td className="py-1.5">{spark.availability_pct[i]}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        <Card padding="normal" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading as="h2" size="small">
              {t('Quickstart Code Samples')}
            </Heading>
            <div className="flex gap-1.5">
              {(['curl', 'python', 'ts'] as const).map((lang) => (
                <Button
                  key={lang}
                  size="small"
                  variant={sampleLang === lang ? 'primary' : 'default'}
                  onClick={() => setSampleLang(lang)}
                >
                  {lang === 'curl'
                    ? 'cURL'
                    : lang === 'python'
                      ? 'Python'
                      : 'TypeScript'}
                </Button>
              ))}
            </div>
          </div>
          <pre
            data-testid="model-detail-code-sample"
            className="overflow-x-auto rounded bg-canvas p-4 font-mono text-xs text-ink"
          >
            {codeSamples[sampleLang]}
          </pre>
        </Card>
      </div>
    </PublicLayout>
  );
}
