import {Badge, Spinner} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import {Link, useParams} from 'react-router';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import type {ApiEnvelope} from '@/utilities/error';
import {formatNumber, formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';

import {ModelSparkline} from './ModelSparkline';
import {usePricingCatalog, type ModelSparklineDto} from './pricingCatalog';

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

/** `/models/detail/:modelId` — Last-24h latency/availability charts & multi-SDK code samples. */
export function PricingModelDetailPage() {
  const {t, language} = useTranslation();
  const params = useParams<{modelId: string}>();
  const modelId = params.modelId ?? '';
  const serverAddress =
    useSystemConfigStore((s) => s.serverAddress) ||
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'https://api.example.com');
  const {data: catalog} = usePricingCatalog();
  const supportsDecisions = catalog?.data
    ?.find((item) => item.model_name === modelId)
    ?.supported_endpoint_types?.includes('openai-decisions');
  const [sampleEndpoint, setSampleEndpoint] = useState<'chat' | 'decisions'>(
    'chat',
  );
  const isDecisionSample = supportsDecisions && sampleEndpoint === 'decisions';
  const [sampleLang, setSampleLang] = useState<'curl' | 'python' | 'ts'>(
    'curl',
  );

  const {data, isLoading, error} = useSWR<PerfMetricsDetailPayload>(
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
  const latestAvail = spark?.availability_pct.at(-1);
  const latestTtft = spark?.ttft_ms.at(-1);
  const latestTps = spark?.tps.at(-1);

  const codeSamples: Record<'curl' | 'python' | 'ts', string> = isDecisionSample
    ? {
        curl: `curl ${serverAddress}/v1/decisions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \\
  -d '{
    "model": "${modelId}",
    "input": "My PDF export is blank.",
    "questions": [
      {"type": "predicate", "name": "bug", "instructions": "Is this a bug report?"}
    ]
  }'`,
        python: `import os
from openai import OpenAI

client = OpenAI(
    base_url="${serverAddress}/v1",
    api_key=os.environ["OPENROUTER_API_KEY"],
)
result = client.decisions.create(
    model="${modelId}",
    input="My PDF export is blank.",
    questions=[{"type": "predicate", "name": "bug", "instructions": "Is this a bug report?"}],
)
print(result.answers)`,
        ts: `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${serverAddress}/v1',
  apiKey: process.env.OPENROUTER_API_KEY,
});
const result = await client.decisions.create({
  model: '${modelId}',
  input: 'My PDF export is blank.',
  questions: [{ type: 'predicate', name: 'bug', instructions: 'Is this a bug report?' }],
});
console.log(result.answers);`,
      }
    : {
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
    <div className="space-y-8" data-testid="pricing-model-detail-page">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-6">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/models?view=available" className="gc-nav-pill">
              ← {t('Back to available models')}
            </Link>
            <Link
              to={`/models?q=${encodeURIComponent(modelId)}`}
              className="gc-nav-pill"
            >
              {t('Manage model')}
            </Link>
          </div>
          <h1 className="mt-4 font-mono text-[clamp(1.65rem,2.8vw,2.35rem)] font-semibold tracking-tight break-all text-ink">
            {modelId}
          </h1>
        </div>
        {latestAvail !== undefined && (
          <Badge variant={latestAvail === 100 ? 'success' : 'outline'}>
            {latestAvail}% {t('Availability')}
          </Badge>
        )}
      </div>

      {isLoading ? (
        <Spinner />
      ) : !spark?.bucket_timestamps.length ? (
        <div className="gc-editorial-card p-5 text-sm text-ink-muted">
          {error
            ? t('Unable to load data.')
            : t('No performance samples for this model yet.')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="gc-editorial-card p-5">
            <span className="font-mono text-xs text-ink-muted uppercase">
              {t('TTFT (ms)')}
            </span>
            <div className="mt-2 flex items-center justify-between">
              <span className="font-serif text-2xl text-ink">
                {latestTtft === undefined
                  ? '—'
                  : `${formatNumber(latestTtft, language)} ms`}
              </span>
              <ModelSparkline
                values={spark.ttft_ms}
                color="#d97757"
                label={t('TTFT trend')}
              />
            </div>
          </div>
          <div className="gc-editorial-card p-5">
            <span className="font-mono text-xs text-ink-muted uppercase">
              {t('Throughput (TPS)')}
            </span>
            <div className="mt-2 flex items-center justify-between">
              <span className="font-serif text-2xl text-ink">
                {latestTps === undefined ? '—' : `${latestTps} tok/s`}
              </span>
              <ModelSparkline
                values={spark.tps}
                color="#d97757"
                label={t('TPS trend')}
              />
            </div>
          </div>
          <div className="gc-editorial-card p-5">
            <span className="font-mono text-xs text-ink-muted uppercase">
              {t('Availability (24h)')}
            </span>
            <div className="mt-2 flex items-center justify-between">
              <span className="font-serif text-2xl text-ink">
                {latestAvail === undefined ? '—' : `${latestAvail}%`}
              </span>
              <ModelSparkline
                values={spark.availability_pct}
                color="#d97757"
                label={t('Availability trend')}
              />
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
                  <tr key={ts} className="border-b border-line last:border-b-0">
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
        {supportsDecisions && (
          <div className="flex flex-wrap gap-1.5">
            {(['chat', 'decisions'] as const).map((endpoint) => (
              <button
                type="button"
                key={endpoint}
                className="gc-nav-pill font-mono text-xs"
                aria-pressed={sampleEndpoint === endpoint}
                data-active={sampleEndpoint === endpoint}
                onClick={() => setSampleEndpoint(endpoint)}
              >
                {endpoint === 'chat' ? '/v1/chat/completions' : '/v1/decisions'}
              </button>
            ))}
          </div>
        )}
        <pre
          data-testid="model-detail-code-sample"
          className="overflow-x-auto rounded-xl border border-gc-stone-750 bg-gc-slate p-4 font-mono text-xs leading-relaxed text-gc-ivory"
        >
          {codeSamples[sampleLang]}
        </pre>
      </div>
    </div>
  );
}
