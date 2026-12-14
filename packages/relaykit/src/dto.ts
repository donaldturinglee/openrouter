import {
  FILE_TYPE_AUDIO,
  FILE_TYPE_FILE,
  FILE_TYPE_IMAGE,
  FILE_TYPE_VIDEO,
  RELAY_FORMAT_EMBEDDING,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_AUDIO,
  RELAY_FORMAT_RERANK,
  TOKEN_TYPE_TEXT_NUMBER,
  TOKEN_TYPE_TOKENIZER,
  tagRelayFormat,
  type FileMeta,
  type FileType,
  type OpenAIErrorPayload,
  type TokenCountMeta,
} from './types.js';

/** Reasoning conversion state tracked across protocol conversions (`new-api/relaykit/dto/reasoning_state.go`). */
export interface ReasoningConversionState {
  mode?: string;
  effort?: string;
  budgetTokens?: number;
  includeThoughts?: boolean;
  enabled?: boolean;
  exclude?: boolean;
}

/** OpenAI `stream_options` configuration. */
export interface StreamOptions {
  include_usage?: boolean;
  include_obfuscation?: boolean;
}

/** OpenAI `response_format` configuration. */
export interface ResponseFormat {
  type: string;
  json_schema?: unknown;
}

/** OpenAI Chat `web_search_options` configuration. */
export interface WebSearchOptions {
  search_context_size?: 'low' | 'medium' | 'high' | '';
  user_location?: unknown;
}

/** Function definition or call inside OpenAI `tools` / `tool_calls`. */
export interface FunctionRequest {
  description?: string;
  name: string;
  parameters?: unknown;
  arguments?: string;
  strict?: boolean;
}

/** Tool declaration or replayed tool call in OpenAI Chat requests. */
export interface ToolCallRequest {
  id?: string;
  type: string;
  function?: FunctionRequest;
  custom?: unknown;
  [key: string]: unknown;
}

/** Function call payload inside OpenAI Chat responses and SSE deltas. */
export interface FunctionResponse {
  description?: string;
  name?: string;
  parameters?: unknown;
  arguments?: string;
}

/** Tool call item inside OpenAI Chat responses and SSE deltas. */
export interface ToolCallResponse {
  index?: number;
  id?: string;
  type?: string;
  function?: FunctionResponse;
}

/** Image URL descriptor in OpenAI multimodal content parts. */
export interface MediaImageUrl {
  url: string;
  detail?: string;
}

/** Inline base64 audio descriptor in OpenAI multimodal content parts. */
export interface MediaInputAudio {
  data?: string;
  format?: string;
}

/** Inline file or file ID descriptor in OpenAI multimodal content parts. */
export interface MediaFilePart {
  file_id?: string;
  filename?: string;
  file_data?: string;
}

/** Video URL descriptor in OpenAI multimodal content parts. */
export interface MediaVideoUrl {
  url: string;
}

/** Single multimodal content part in an OpenAI `ChatMessage`. */
export interface MediaContentPart {
  type: string;
  text?: string;
  image_url?: MediaImageUrl | string;
  input_audio?: MediaInputAudio;
  file?: MediaFilePart;
  video_url?: MediaVideoUrl | string;
  cache_control?: unknown;
  [key: string]: unknown;
}

/** Single message in an OpenAI Chat `messages` array. */
export interface ChatMessage {
  role: string;
  content?: string | MediaContentPart[] | null;
  name?: string;
  prefix?: boolean;
  reasoning_content?: string;
  reasoning?: string;
  tool_calls?: ToolCallRequest[] | ToolCallResponse[];
  tool_call_id?: string;
  tools?: ToolCallRequest[];
  annotations?: unknown;
  [key: string]: unknown;
}

/**
 * Standard OpenAI-compatible request DTO (`new-api/relaykit/dto/openai_request.go:GeneralOpenAIRequest`).
 * Optional scalar fields (`temperature`, `top_p`, `max_tokens`, `seed`, `stream`, `parallel_tool_calls`, etc.)
 * use `T | undefined` so explicit `0`, `false`, and `""` are preserved verbatim on serialization.
 */
export interface GeneralOpenAIRequest {
  model: string;
  messages?: ChatMessage[];
  prompt?: string | string[] | number[] | number[][];
  prefix?: unknown;
  suffix?: unknown;
  stream?: boolean;
  stream_options?: StreamOptions;
  max_tokens?: number;
  max_completion_tokens?: number;
  min_tokens?: number;
  reasoning_effort?: string;
  reasoning?: unknown;
  thinking_budget?: unknown;
  verbosity?: unknown;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop?: string | string[];
  n?: number;
  input?: unknown;
  instruction?: string;
  size?: string;
  functions?: unknown;
  frequency_penalty?: number;
  presence_penalty?: number;
  response_format?: ResponseFormat;
  encoding_format?: unknown;
  seed?: number;
  parallel_tool_calls?: boolean;
  tools?: ToolCallRequest[];
  tool_choice?: unknown;
  function_call?: unknown;
  user?: unknown;
  service_tier?: unknown;
  inference_geo?: unknown;
  speed?: unknown;
  logprobs?: boolean;
  top_logprobs?: number;
  dimensions?: number;
  modalities?: unknown;
  audio?: unknown;
  safety_identifier?: unknown;
  store?: unknown;
  prompt_cache_key?: string;
  prompt_cache_options?: unknown;
  prompt_cache_retention?: unknown;
  logit_bias?: unknown;
  metadata?: unknown;
  prediction?: unknown;
  usage?: unknown;
  web_search_options?: WebSearchOptions;
  extra_body?: unknown;
  group?: string;
  reasoningConversion?: ReasoningConversionState;
  [key: string]: unknown;
}

/** Tags a `GeneralOpenAIRequest` with `RELAY_FORMAT_OPENAI`. */
export function createOpenAIChatRequest(
  req: GeneralOpenAIRequest,
): GeneralOpenAIRequest {
  return tagRelayFormat(RELAY_FORMAT_OPENAI, req);
}

/** Standard OpenAI `/v1/embeddings` request DTO. */
export interface EmbeddingRequest {
  model: string;
  input: unknown;
  encoding_format?: string;
  dimensions?: number;
  user?: string;
  seed?: number;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  [key: string]: unknown;
}

/** Tags an `EmbeddingRequest` with `RELAY_FORMAT_EMBEDDING`. */
export function createEmbeddingRequest(
  req: EmbeddingRequest,
): EmbeddingRequest {
  return tagRelayFormat(RELAY_FORMAT_EMBEDDING, req);
}

/** Standard `/v1/rerank` request DTO. */
export interface RerankRequest {
  model: string;
  query: string;
  documents: unknown[];
  top_n?: number;
  return_documents?: boolean;
  max_chunks_per_doc?: number;
  overlap_tokens?: number;
  [key: string]: unknown;
}

/** Tags a `RerankRequest` with `RELAY_FORMAT_RERANK`. */
export function createRerankRequest(req: RerankRequest): RerankRequest {
  return tagRelayFormat(RELAY_FORMAT_RERANK, req);
}

/** Standard `/v1/audio/speech` request DTO. */
export interface AudioSpeechRequest {
  model: string;
  input: string;
  voice?: string;
  response_format?: string;
  speed?: number;
  [key: string]: unknown;
}

/** Tags an `AudioSpeechRequest` with `RELAY_FORMAT_OPENAI_AUDIO`. */
export function createAudioSpeechRequest(
  req: AudioSpeechRequest,
): AudioSpeechRequest {
  return tagRelayFormat(RELAY_FORMAT_OPENAI_AUDIO, req);
}

/** Per-modality cached token breakdown. */
export interface CachedTokenDetails {
  text_tokens?: number;
  image_tokens?: number;
  audio_tokens?: number;
}

/** Non-Claude cache-write TTL breakdown (`30m` / `12h`). */
export interface CacheWriteTokenDetails {
  ttl_30m_tokens?: number;
  ttl_12h_tokens?: number;
}

/** Detailed input/prompt token counters. */
export interface InputTokenDetails {
  cached_tokens?: number;
  cached_tokens_details?: CachedTokenDetails;
  cached_creation_tokens?: number;
  cache_write_tokens?: number;
  cache_write_tokens_details?: CacheWriteTokenDetails;
  text_tokens?: number;
  audio_tokens?: number;
  image_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Detailed output/completion token counters. */
export interface OutputTokenDetails {
  text_tokens?: number;
  audio_tokens?: number;
  image_tokens?: number;
  reasoning_tokens?: number;
}

/**
 * Lossless provider usage snapshot (`new-api/relaykit/dto/billing_usage.go:BillingUsage`),
 * preserving dialect semantics (`source` + `semantic`) and raw provider usage across 2-hop conversions.
 */
export interface BillingUsage {
  source?: string;
  semantic?: string;
  estimated?: boolean;
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  claude_usage?: Record<string, unknown>;
  gemini_usage?: Record<string, unknown>;
  openai_usage?: Record<string, unknown>;
}

/** Unified token usage record across all protocols (`dto.Usage`). */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_cache_hit_tokens?: number;
  usage_semantic?: string;
  usage_source?: string;
  billing_usage?: BillingUsage;
  prompt_tokens_details?: InputTokenDetails;
  completion_tokens_details?: OutputTokenDetails;
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: InputTokenDetails;
  output_tokens_details?: OutputTokenDetails;
  claude_cache_creation_5_m_tokens?: number;
  claude_cache_creation_1_h_tokens?: number;
  cost?: unknown;
}

/** Single choice in an OpenAI Chat / Completions response. */
export interface OpenAITextResponseChoice {
  index: number;
  message?: ChatMessage;
  text?: string;
  finish_reason: string | null;
  logprobs?: unknown;
}

/** Non-streaming OpenAI `/v1/chat/completions` or `/v1/completions` response DTO. */
export interface OpenAITextResponse {
  id: string;
  model: string;
  object: string;
  created: number | string;
  choices: OpenAITextResponseChoice[];
  error?: OpenAIErrorPayload | Record<string, unknown> | string;
  usage?: Usage;
  timings?: {cache_n?: number; [key: string]: unknown};
  [key: string]: unknown;
}

/** Tags an `OpenAITextResponse` with `RELAY_FORMAT_OPENAI`. */
export function createOpenAITextResponse(
  resp: OpenAITextResponse,
): OpenAITextResponse {
  return tagRelayFormat(RELAY_FORMAT_OPENAI, resp);
}

/** Delta object inside an OpenAI Chat SSE chunk choice. */
export interface ChatCompletionsStreamResponseChoiceDelta {
  content?: string;
  reasoning_content?: string;
  reasoning?: string;
  role?: string;
  tool_calls?: ToolCallResponse[];
  annotations?: unknown;
}

/** Choice object inside an OpenAI Chat SSE chunk. */
export interface ChatCompletionsStreamResponseChoice {
  index: number;
  delta: ChatCompletionsStreamResponseChoiceDelta;
  logprobs?: unknown | null;
  finish_reason: string | null;
}

/** Streaming OpenAI `/v1/chat/completions` chunk DTO (`chat.completion.chunk`). */
export interface ChatCompletionsStreamResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  system_fingerprint?: string | null;
  choices: ChatCompletionsStreamResponseChoice[];
  usage?: Usage | null;
}

/** Tags a `ChatCompletionsStreamResponse` with `RELAY_FORMAT_OPENAI`. */
export function createOpenAIStreamResponse(
  chunk: ChatCompletionsStreamResponse,
): ChatCompletionsStreamResponse {
  return tagRelayFormat(RELAY_FORMAT_OPENAI, chunk);
}

/** Streaming OpenAI legacy `/v1/completions` chunk DTO. */
export interface CompletionsStreamResponse {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: Array<{
    index?: number;
    text?: string;
    finish_reason?: string | null;
  }>;
  usage?: Usage | null;
}

/** Standard OpenAI `/v1/embeddings` response DTO. */
export interface EmbeddingResponse {
  object: string;
  data: Array<{
    object: string;
    index: number;
    embedding: number[] | string;
  }>;
  model: string;
  usage: Usage;
}

/** Single document score in a `/v1/rerank` response. */
export interface RerankResponseResult {
  document?: unknown;
  index: number;
  relevance_score: number;
}

/** Standard `/v1/rerank` response DTO. */
export interface RerankResponse {
  id?: string;
  model?: string;
  results: RerankResponseResult[];
  usage: Usage;
}

/** Creates an empty `Usage` object with zeroed top-level counters. */
export function createEmptyUsage(): Usage {
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  };
}

/** Returns true when `usage` carries at least one non-zero prompt or completion token (`service.ValidUsage`). */
export function validUsage(usage: Partial<Usage> | null | undefined): boolean {
  if (!usage) {
    return false;
  }
  return (
    (usage.prompt_tokens ?? 0) !== 0 || (usage.completion_tokens ?? 0) !== 0
  );
}

/** Takes `max` (never sum) across cache-creation detail aliases (`InputTokenDetails.CacheCreationTokensTotal`). */
export function cacheCreationTokensTotal(
  details: InputTokenDetails | null | undefined,
): number {
  if (!details) {
    return 0;
  }
  return Math.max(
    details.cache_write_tokens ?? 0,
    details.cached_creation_tokens ?? 0,
    details.cache_creation_input_tokens ?? 0,
    0,
  );
}

/** Returns non-Claude 12-hour cache write tokens (`InputTokenDetails.CacheWrite12hTokens`). */
export function cacheWrite12hTokens(
  details: InputTokenDetails | null | undefined,
): number {
  if (!details?.cache_write_tokens_details) {
    return 0;
  }
  return Math.max(0, details.cache_write_tokens_details.ttl_12h_tokens ?? 0);
}

/**
 * Merges non-zero token counts from `incoming` into `target` (`dto.MergeUsageNonZero`),
 * preserving explicit `0` modality overrides on `CachedTokenDetails`.
 */
export function mergeUsageNonZero(
  target: Usage,
  incoming: Partial<Usage> | null | undefined,
): Usage {
  if (!incoming) {
    return target;
  }
  if (incoming.prompt_tokens && incoming.prompt_tokens !== 0) {
    target.prompt_tokens = incoming.prompt_tokens;
  } else if (
    target.prompt_tokens === 0 &&
    incoming.input_tokens &&
    incoming.input_tokens !== 0
  ) {
    target.prompt_tokens = incoming.input_tokens;
  }

  if (incoming.completion_tokens && incoming.completion_tokens !== 0) {
    target.completion_tokens = incoming.completion_tokens;
  } else if (
    target.completion_tokens === 0 &&
    incoming.output_tokens &&
    incoming.output_tokens !== 0
  ) {
    target.completion_tokens = incoming.output_tokens;
  }

  if (incoming.total_tokens && incoming.total_tokens !== 0) {
    target.total_tokens = incoming.total_tokens;
  } else if (target.prompt_tokens !== 0 || target.completion_tokens !== 0) {
    target.total_tokens = target.prompt_tokens + target.completion_tokens;
  }

  if (
    incoming.prompt_cache_hit_tokens &&
    incoming.prompt_cache_hit_tokens !== 0
  ) {
    target.prompt_cache_hit_tokens = incoming.prompt_cache_hit_tokens;
  }

  if (incoming.usage_semantic) {
    target.usage_semantic = incoming.usage_semantic;
  }
  if (incoming.usage_source) {
    target.usage_source = incoming.usage_source;
  }
  if (incoming.claude_cache_creation_5_m_tokens) {
    target.claude_cache_creation_5_m_tokens =
      incoming.claude_cache_creation_5_m_tokens;
  }
  if (incoming.claude_cache_creation_1_h_tokens) {
    target.claude_cache_creation_1_h_tokens =
      incoming.claude_cache_creation_1_h_tokens;
  }
  if (incoming.billing_usage) {
    if (
      target.billing_usage &&
      target.billing_usage.source &&
      incoming.billing_usage.source &&
      target.billing_usage.source.toLowerCase() ===
        incoming.billing_usage.source.toLowerCase() &&
      (target.billing_usage.semantic ?? '').toLowerCase() ===
        (incoming.billing_usage.semantic ?? '').toLowerCase()
    ) {
      target.billing_usage = {
        ...target.billing_usage,
        ...incoming.billing_usage,
        prompt_tokens:
          incoming.billing_usage.prompt_tokens ||
          target.billing_usage.prompt_tokens,
        completion_tokens:
          incoming.billing_usage.completion_tokens ||
          target.billing_usage.completion_tokens,
        cached_tokens:
          incoming.billing_usage.cached_tokens ||
          target.billing_usage.cached_tokens,
        cache_write_tokens:
          incoming.billing_usage.cache_write_tokens ||
          target.billing_usage.cache_write_tokens,
        estimated: Boolean(
          target.billing_usage.estimated || incoming.billing_usage.estimated,
        ),
      };
    } else {
      target.billing_usage = {
        ...incoming.billing_usage,
        estimated: Boolean(
          target.billing_usage?.estimated || incoming.billing_usage.estimated,
        ),
      };
    }
  }

  const inDetails =
    incoming.prompt_tokens_details ?? incoming.input_tokens_details;
  if (inDetails) {
    target.prompt_tokens_details = target.prompt_tokens_details ?? {};
    const dst = target.prompt_tokens_details;
    if (inDetails.cached_tokens) {
      dst.cached_tokens = inDetails.cached_tokens;
    }
    if (inDetails.cached_creation_tokens) {
      dst.cached_creation_tokens = inDetails.cached_creation_tokens;
    }
    if (inDetails.cache_write_tokens) {
      dst.cache_write_tokens = inDetails.cache_write_tokens;
    }
    if (inDetails.cache_creation_input_tokens) {
      dst.cache_creation_input_tokens = inDetails.cache_creation_input_tokens;
    }
    if (inDetails.text_tokens) {
      dst.text_tokens = inDetails.text_tokens;
    }
    if (inDetails.audio_tokens) {
      dst.audio_tokens = inDetails.audio_tokens;
    }
    if (inDetails.image_tokens) {
      dst.image_tokens = inDetails.image_tokens;
    }
    if (inDetails.cached_tokens_details) {
      dst.cached_tokens_details = {
        ...dst.cached_tokens_details,
        ...inDetails.cached_tokens_details,
      };
    }
    if (inDetails.cache_write_tokens_details) {
      dst.cache_write_tokens_details = {
        ...dst.cache_write_tokens_details,
        ...inDetails.cache_write_tokens_details,
      };
    }
  }

  const outDetails =
    incoming.completion_tokens_details ?? incoming.output_tokens_details;
  if (outDetails) {
    target.completion_tokens_details = target.completion_tokens_details ?? {};
    const dst = target.completion_tokens_details;
    if (outDetails.reasoning_tokens) {
      dst.reasoning_tokens = outDetails.reasoning_tokens;
    }
    if (outDetails.audio_tokens) {
      dst.audio_tokens = outDetails.audio_tokens;
    }
    if (outDetails.text_tokens) {
      dst.text_tokens = outDetails.text_tokens;
    }
    if (outDetails.image_tokens) {
      dst.image_tokens = outDetails.image_tokens;
    }
  }

  if (incoming.cost !== undefined) {
    target.cost = incoming.cost;
  }

  return target;
}

/** Returns true when `model` supports Qwen `thinking_budget` (`IsQwenThinkingBudgetModel`). */
export function isQwenThinkingBudgetModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return (
    lower.startsWith('qwen') ||
    lower.startsWith('qwq') ||
    lower.includes('/qwen') ||
    lower.includes('/qwq')
  );
}

/**
 * Serializes a request DTO to JSON while strictly preserving explicit `0`, `false`, `""`, and `null`
 * scalar values and omitting only `undefined` keys and internal `reasoningConversion` (`openai_request_zero_value_test.go`).
 */
export function serializeOpenAIRequest(req: GeneralOpenAIRequest): string {
  const clone: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(req)) {
    if (value === undefined || key === 'reasoningConversion') {
      continue;
    }
    if (key === 'thinking_budget' && !isQwenThinkingBudgetModel(req.model)) {
      continue;
    }
    clone[key] = value;
  }
  return JSON.stringify(clone);
}

/** Parses a `data:` URI or remote URL into a `FileSource` descriptor. */
export function parseDataUrlOrUrl(rawUrl: string): {
  url?: string;
  base64Data?: string;
  mimeType?: string;
} {
  if (rawUrl.startsWith('data:')) {
    const commaIdx = rawUrl.indexOf(',');
    if (commaIdx !== -1) {
      const header = rawUrl.slice(5, commaIdx);
      const semiIdx = header.indexOf(';');
      const mimeType =
        semiIdx === -1 ? header : header.slice(0, semiIdx).toLowerCase();
      return {
        base64Data: rawUrl.slice(commaIdx + 1),
        mimeType,
      };
    }
  }
  return {url: rawUrl};
}

/** Infers a `FileType` from a MIME type prefix. */
export function detectFileTypeFromMime(mimeType: string | undefined): FileType {
  if (!mimeType) {
    return '';
  }
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('image/')) {
    return FILE_TYPE_IMAGE;
  }
  if (lower.startsWith('audio/')) {
    return FILE_TYPE_AUDIO;
  }
  if (lower.startsWith('video/')) {
    return FILE_TYPE_VIDEO;
  }
  return FILE_TYPE_FILE;
}

/**
 * Extracts `TokenCountMeta` from `GeneralOpenAIRequest` (`openai_request.go:GetTokenCountMeta`).
 */
export function extractOpenAITokenCountMeta(
  req: GeneralOpenAIRequest,
): TokenCountMeta {
  const texts: string[] = [];
  const files: FileMeta[] = [];
  let messagesCount = 0;
  let nameCount = 0;
  let dynamicToolsCount = 0;

  if (Array.isArray(req.messages)) {
    for (const msg of req.messages) {
      if (!msg || typeof msg !== 'object') {
        continue;
      }
      messagesCount += 1;
      if (typeof msg.role === 'string' && msg.role !== '') {
        texts.push(msg.role);
      }
      if (
        msg.content !== undefined &&
        msg.content !== null &&
        typeof msg.name === 'string'
      ) {
        nameCount += 1;
        texts.push(msg.name);
      }
      if (typeof msg.content === 'string') {
        texts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part || typeof part !== 'object') {
            continue;
          }
          if (part.type === 'text' && typeof part.text === 'string') {
            texts.push(part.text);
          } else if (part.type === 'image_url' && part.image_url) {
            const urlStr =
              typeof part.image_url === 'string'
                ? part.image_url
                : part.image_url.url;
            const detail =
              typeof part.image_url === 'object'
                ? part.image_url.detail
                : undefined;
            if (typeof urlStr === 'string' && urlStr !== '') {
              files.push({
                fileType: FILE_TYPE_IMAGE,
                detail,
                source: parseDataUrlOrUrl(urlStr),
              });
            }
          } else if (part.type === 'input_audio' && part.input_audio) {
            files.push({
              fileType: FILE_TYPE_AUDIO,
              source: {
                base64Data: part.input_audio.data,
                mimeType: part.input_audio.format
                  ? `audio/${part.input_audio.format}`
                  : 'audio/wav',
              },
            });
          } else if (part.type === 'video_url' && part.video_url) {
            const urlStr =
              typeof part.video_url === 'string'
                ? part.video_url
                : part.video_url.url;
            if (typeof urlStr === 'string' && urlStr !== '') {
              files.push({
                fileType: FILE_TYPE_VIDEO,
                source: parseDataUrlOrUrl(urlStr),
              });
            }
          } else if (part.type === 'file' && part.file) {
            const source = part.file.file_data
              ? parseDataUrlOrUrl(part.file.file_data)
              : undefined;
            files.push({
              fileType: source?.mimeType
                ? detectFileTypeFromMime(source.mimeType)
                : FILE_TYPE_FILE,
              source,
            });
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc && 'custom' in tc && tc.custom !== undefined) {
            texts.push(
              typeof tc.custom === 'string'
                ? tc.custom
                : JSON.stringify(tc.custom),
            );
          } else {
            if (tc?.function?.name) {
              texts.push(tc.function.name);
            }
            if (tc?.function?.arguments) {
              texts.push(tc.function.arguments);
            }
          }
        }
      }
      if (Array.isArray(msg.tools)) {
        dynamicToolsCount += msg.tools.length;
        for (const t of msg.tools) {
          texts.push(JSON.stringify(t));
        }
      }
    }
  }

  if (req.prompt !== undefined && req.prompt !== null) {
    if (typeof req.prompt === 'string') {
      texts.push(req.prompt);
    } else if (Array.isArray(req.prompt)) {
      for (const item of req.prompt) {
        if (typeof item === 'string') {
          texts.push(item);
        } else {
          texts.push(JSON.stringify(item));
        }
      }
    }
  }

  if (req.input !== undefined && req.input !== null) {
    if (typeof req.input === 'string') {
      texts.push(req.input);
    } else {
      texts.push(JSON.stringify(req.input));
    }
  }

  const topToolsCount = Array.isArray(req.tools) ? req.tools.length : 0;
  if (Array.isArray(req.tools)) {
    for (const tool of req.tools) {
      if (tool && tool.custom !== undefined) {
        texts.push(
          typeof tool.custom === 'string'
            ? tool.custom
            : JSON.stringify(tool.custom),
        );
      } else if (tool?.function) {
        if (tool.function.name) {
          texts.push(tool.function.name);
        }
        if (tool.function.description) {
          texts.push(tool.function.description);
        }
        if (tool.function.parameters !== undefined) {
          texts.push(JSON.stringify(tool.function.parameters));
        }
      } else {
        texts.push(JSON.stringify(tool));
      }
    }
  }

  const maxTokens = Math.max(
    req.max_tokens ?? 0,
    req.max_completion_tokens ?? 0,
    0,
  );

  return {
    combineText: texts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount,
    nameCount,
    toolsCount: dynamicToolsCount + topToolsCount,
    maxTokens,
    files,
  };
}

/** Extracts `TokenCountMeta` from an `EmbeddingRequest`. */
export function extractEmbeddingTokenCountMeta(
  req: EmbeddingRequest,
): TokenCountMeta {
  const texts: string[] = [];
  const files: FileMeta[] = [];

  if (typeof req.input === 'string') {
    texts.push(req.input);
  } else if (Array.isArray(req.input)) {
    for (const item of req.input) {
      if (typeof item === 'string') {
        texts.push(item);
      } else if (item && typeof item === 'object') {
        const part = item as MediaContentPart;
        if (part.type === 'text' && typeof part.text === 'string') {
          texts.push(part.text);
        } else if (part.type === 'image_url' && part.image_url) {
          const urlStr =
            typeof part.image_url === 'string'
              ? part.image_url
              : part.image_url.url;
          if (typeof urlStr === 'string' && urlStr !== '') {
            files.push({
              fileType: FILE_TYPE_IMAGE,
              source: parseDataUrlOrUrl(urlStr),
            });
          }
        } else {
          texts.push(JSON.stringify(item));
        }
      }
    }
  } else if (req.input !== undefined && req.input !== null) {
    texts.push(JSON.stringify(req.input));
  }

  return {
    combineText: texts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount: 0,
    nameCount: 0,
    toolsCount: 0,
    maxTokens: 0,
    files,
  };
}

/** Extracts `TokenCountMeta` from a `RerankRequest`. */
export function extractRerankTokenCountMeta(
  req: RerankRequest,
): TokenCountMeta {
  const texts: string[] = [];
  if (typeof req.query === 'string' && req.query !== '') {
    texts.push(req.query);
  }
  if (Array.isArray(req.documents)) {
    for (const doc of req.documents) {
      if (typeof doc === 'string') {
        texts.push(doc);
      } else if (doc !== undefined && doc !== null) {
        texts.push(JSON.stringify(doc));
      }
    }
  }
  return {
    combineText: texts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount: 0,
    nameCount: 0,
    toolsCount: 0,
    maxTokens: 0,
    files: [],
  };
}

/**
 * Extracts `TokenCountMeta` from an `AudioSpeechRequest` (`relaykit/dto/audio.go`):
 * uses `TOKEN_TYPE_TEXT_NUMBER` (Unicode codepoint length) unless `model` contains case-sensitive `"gpt"`.
 */
export function extractAudioSpeechTokenCountMeta(
  req: AudioSpeechRequest,
): TokenCountMeta {
  const isGptTts = req.model.includes('gpt');
  return {
    combineText: req.input ?? '',
    tokenType: isGptTts ? TOKEN_TYPE_TOKENIZER : TOKEN_TYPE_TEXT_NUMBER,
    messagesCount: 0,
    nameCount: 0,
    toolsCount: 0,
    maxTokens: 0,
    files: [],
  };
}
