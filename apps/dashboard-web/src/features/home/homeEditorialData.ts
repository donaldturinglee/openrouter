import type {
  PlateMotif,
  PlateTone,
} from '@/components/editorial/editorialTypes';

export type LeaderboardCategory = 'all' | 'coding' | 'reasoning' | 'multimodal';

export interface FeaturedModelCardItem {
  id: string;
  displayName: string;
  provider: string;
  badge?: string;
  tokensPerWeek: string;
  latency: string;
  weeklyGrowth: string;
  inputPricePerM: string;
  outputPricePerM: string;
  endpoint: string;
  sparkline: readonly number[];
  buildCurl: (baseUrl: string, modelId: string, prompt: string) => string;
  buildTs: (baseUrl: string, modelId: string, prompt: string) => string;
  buildPy: (baseUrl: string, modelId: string, prompt: string) => string;
}

export interface OpenRouterPillarCard {
  id: string;
  eyebrow: string;
  tone: PlateTone;
  motif: PlateMotif;
  title: string;
  description: string;
  ctaLabel: string;
  ctaTo: string;
}

export interface LeaderboardEntryItem {
  rank: number;
  modelId: string;
  displayName: string;
  provider: string;
  category: Exclude<LeaderboardCategory, 'all'>;
  categoryLabel: string;
  tokensFormatted: string;
  sharePct: number;
  contextWindow: string;
}

export interface AnnouncementFeedItem {
  id: string;
  date: string;
  tag: string;
  title: string;
  summary: string;
  to: string;
}

export interface HomeFaqItem {
  id: string;
  question: string;
  answer: string;
}

function escapeSingleLineJson(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

const sharedCurlBuilder = (
  baseUrl: string,
  modelId: string,
  prompt: string,
): string => `curl ${baseUrl}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \\
  -d '{
    "model": "${modelId}",
    "messages": [
      { "role": "user", "content": "${escapeSingleLineJson(prompt)}" }
    ]
  }'`;

const sharedTsBuilder = (
  baseUrl: string,
  modelId: string,
  prompt: string,
): string => `import OpenAI from 'openai';

const openai = new OpenAI({
  baseURL: '${baseUrl}/v1',
  apiKey: process.env.OPENROUTER_API_KEY,
});

const completion = await openai.chat.completions.create({
  model: '${modelId}',
  messages: [{ role: 'user', content: '${escapeSingleLineJson(prompt)}' }],
});
console.log(completion.choices[0]?.message.content);`;

const sharedPyBuilder = (
  baseUrl: string,
  modelId: string,
  prompt: string,
): string => `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key="sk-YOUR_API_KEY",
)

completion = client.chat.completions.create(
    model="${modelId}",
    messages=[{"role": "user", "content": "${escapeSingleLineJson(prompt)}"}],
)
print(completion.choices[0].message.content)`;

export const HERO_PROMPT_SUGGESTIONS: readonly string[] = [
  'Compare zero-downtime LLM fallback strategies across 3 providers',
  'Extract a strict TypeScript AST billing schema from usage logs',
  'Design a low-latency prompt-caching policy for coding agents',
];

export const FEATURED_MODELS: readonly FeaturedModelCardItem[] = [
  {
    id: 'claude-sonnet-4-5-20250929',
    displayName: 'Claude Sonnet 4.5',
    provider: 'Anthropic',
    badge: 'Trending',
    tokensPerWeek: '1.42T',
    latency: '118ms',
    weeklyGrowth: '+24.6%',
    inputPricePerM: '$3.00',
    outputPricePerM: '$15.00',
    endpoint: '/v1/messages · /v1/chat/completions',
    sparkline: [72, 76, 75, 84, 88, 94, 99],
    buildCurl: sharedCurlBuilder,
    buildTs: sharedTsBuilder,
    buildPy: sharedPyBuilder,
  },
  {
    id: 'gpt-5',
    displayName: 'GPT-5',
    provider: 'OpenAI',
    badge: 'New',
    tokensPerWeek: '1.18T',
    latency: '142ms',
    weeklyGrowth: '+31.2%',
    inputPricePerM: '$2.50',
    outputPricePerM: '$10.00',
    endpoint: '/v1/responses · /v1/chat/completions',
    sparkline: [60, 68, 74, 79, 85, 92, 98],
    buildCurl: sharedCurlBuilder,
    buildTs: sharedTsBuilder,
    buildPy: sharedPyBuilder,
  },
  {
    id: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'Google',
    badge: '1M Context',
    tokensPerWeek: '965B',
    latency: '165ms',
    weeklyGrowth: '+19.4%',
    inputPricePerM: '$1.25',
    outputPricePerM: '$10.00',
    endpoint: '/v1beta · /v1/chat/completions',
    sparkline: [66, 70, 73, 78, 81, 86, 91],
    buildCurl: sharedCurlBuilder,
    buildTs: sharedTsBuilder,
    buildPy: sharedPyBuilder,
  },
];

export const OPENROUTER_PILLARS: readonly OpenRouterPillarCard[] = [
  {
    id: 'pillar-one-api',
    eyebrow: 'Unified Protocol',
    tone: 'oat',
    motif: 'astrolabe',
    title: 'One API for Any Model',
    description:
      'Access all major frontier labs and open-weight providers through one unified gateway. Swap models or translate seamlessly across OpenAI, Anthropic, and Gemini SDKs without rewriting application code.',
    ctaLabel: 'Browse all models',
    ctaTo: '/pricing',
  },
  {
    id: 'pillar-availability',
    eyebrow: 'Smart Failover',
    tone: 'cactus',
    motif: 'realtime',
    title: 'Higher Availability',
    description:
      'Distributed across 51+ upstream channel adaptors with priority tiers, weighted load balancing, and sliding-window circuit breakers—automatically failing over in milliseconds when a provider slows down.',
    ctaLabel: 'Inspect traffic topology',
    ctaTo: '/dashboard/flow',
  },
  {
    id: 'pillar-price-perf',
    eyebrow: 'Live Telemetry',
    tone: 'periwinkle',
    motif: 'waveform',
    title: 'Price and Performance',
    description:
      'Keep inference costs in check without sacrificing throughput. Compare real-time TTFT, tokens-per-second (TPS), prompt-cache discounts, and tiered context rates side-by-side.',
    ctaLabel: 'View live rankings',
    ctaTo: '/rankings',
  },
  {
    id: 'pillar-data-policy',
    eyebrow: 'Privacy & Governance',
    tone: 'heather',
    motif: 'lattice',
    title: 'Custom Data Policies',
    description:
      'Protect sensitive workloads by stripping upstream store flags, locking API keys to CIDR subnets and explicit model allowlists, enforcing WebAuthn Passkeys, and auditing every token.',
    ctaLabel: 'Configure security',
    ctaTo: '/security',
  },
];

export const DEFAULT_LEADERBOARD: readonly LeaderboardEntryItem[] = [
  {
    rank: 1,
    modelId: 'claude-sonnet-4-5-20250929',
    displayName: 'Claude Sonnet 4.5',
    provider: 'Anthropic',
    category: 'coding',
    categoryLabel: 'Agentic Coding',
    tokensFormatted: '1.42T',
    sharePct: 31.4,
    contextWindow: '200K',
  },
  {
    rank: 2,
    modelId: 'gpt-5',
    displayName: 'GPT-5',
    provider: 'OpenAI',
    category: 'reasoning',
    categoryLabel: 'Deep Reasoning',
    tokensFormatted: '1.18T',
    sharePct: 26.1,
    contextWindow: '400K',
  },
  {
    rank: 3,
    modelId: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'Google',
    category: 'multimodal',
    categoryLabel: 'Multimodal',
    tokensFormatted: '965B',
    sharePct: 21.3,
    contextWindow: '1M',
  },
  {
    rank: 4,
    modelId: 'deepseek-reasoner',
    displayName: 'DeepSeek R1',
    provider: 'DeepSeek',
    category: 'reasoning',
    categoryLabel: 'Deep Reasoning',
    tokensFormatted: '540B',
    sharePct: 11.9,
    contextWindow: '128K',
  },
  {
    rank: 5,
    modelId: 'qwen3-coder-plus',
    displayName: 'Qwen3 Coder Plus',
    provider: 'Alibaba',
    category: 'coding',
    categoryLabel: 'Agentic Coding',
    tokensFormatted: '260B',
    sharePct: 5.7,
    contextWindow: '256K',
  },
  {
    rank: 6,
    modelId: 'gpt-4o-realtime',
    displayName: 'GPT-4o Realtime',
    provider: 'OpenAI',
    category: 'multimodal',
    categoryLabel: 'Multimodal',
    tokensFormatted: '165B',
    sharePct: 3.6,
    contextWindow: '128K',
  },
];

export const DEFAULT_ANNOUNCEMENTS: readonly AnnouncementFeedItem[] = [
  {
    id: 'ann-protocol-matrix',
    date: '2026 · Architecture',
    tag: '4×4 Protocol IR',
    title: 'Bidirectional OpenAI, Claude & Gemini Protocol Translation',
    summary:
      'Use official OpenAI Chat, Responses, Anthropic Messages, or Google Gemini SDKs interchangeably against any upstream channel with lossless SSE streaming.',
    to: '/#sdk-example',
  },
  {
    id: 'ann-sparkline-telemetry',
    date: '2026 · Telemetry',
    tag: 'Live SLAs',
    title: 'Hourly TTFT, Throughput & Availability Sparklines in Model Square',
    summary:
      'Compare empirical 24-hour latency, tokens-per-second, and success rates across every routed model before pinning production traffic.',
    to: '/pricing',
  },
  {
    id: 'ann-ast-billing',
    date: '2026 · FinOps',
    tag: 'Billing Engine',
    title: 'Tiered AST Context Pricing, Prompt-Cache Affinity & Scoped Keys',
    summary:
      'Settle long-context tiers and 0.1x cache reads accurately with atomic quota pre-deduction, multi-currency display, and CIDR-locked API tokens.',
    to: '/keys',
  },
];

export const HOME_FAQS: readonly HomeFaqItem[] = [
  {
    id: 'faq-dropin',
    question:
      'How do I migrate an existing OpenAI, Anthropic, or Gemini app to this gateway?',
    answer:
      'Change only baseURL and apiKey in your existing SDK client. Native routes (/v1/chat/completions, /v1/responses, /v1/messages, /v1beta, /v1/embeddings, /v1/rerank, and /v1/realtime) work as a drop-in replacement.',
  },
  {
    id: 'faq-routing',
    question:
      'How does multi-provider routing achieve better prices and higher uptime?',
    answer:
      'Multiple upstream channels can serve the same model under priority tiers and weights. Sticky session hashing preserves prompt-cache discounts, while circuit breakers fail over automatically on HTTP 429 or 5xx errors.',
  },
  {
    id: 'faq-byok',
    question:
      'Can teams bring their own upstream provider keys alongside managed credits?',
    answer:
      'Yes. Administrators can onboard 51+ upstream provider channel types (Direct APIs, AWS Bedrock, Google Vertex, Azure, Ollama, vLLM, and custom proxies) while issuing scoped sub-keys and group ratios to teams.',
  },
  {
    id: 'faq-privacy',
    question:
      'What data retention and security guardrails can be enforced per request?',
    answer:
      'Channels can strip upstream store flags, rewrite headers inside an isolated zero-network V8 sandbox, enforce CIDR allowlists and model scopes per key, and protect accounts with WebAuthn Passkeys and TOTP 2FA.',
  },
];
