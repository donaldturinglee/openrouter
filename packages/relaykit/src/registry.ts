import {canonicalUsageFromResponse} from './billing_usage.js';
import {ConvMetaValues, type ConvMeta} from './convmeta.js';
import {
  ClaudeToChatStreamState,
  claudeMessagesRequestToOpenAIChat,
  claudeResponseToOpenAIChat,
  finalizeOpenAIChatStreamToClaude,
  openAIChatRequestToClaudeMessages,
  openAIChatResponseToClaude,
  openAIChatStreamChunkToClaude,
} from './convert_claude_openai.js';
import {
  ChatToGeminiStreamState,
  GeminiToChatStreamState,
  geminiRequestToOpenAIChat,
  geminiResponseToOpenAIChat,
  openAIChatRequestToGemini,
  openAIChatResponseToGemini,
} from './convert_gemini_openai.js';
import {
  ChatToResponsesStreamState,
  ResponsesToChatStreamState,
  ResponsesToClaudeStreamState,
  claudeRequestToResponses,
  openAIChatRequestToResponses,
  openAIChatResponseToResponses,
  openAIResponsesRequestToChat,
  openAIResponsesRequestToClaude,
  openAIResponsesRequestToGemini,
  openAIResponsesResponseToChat,
  openAIResponsesResponseToClaude,
} from './convert_responses_other.js';
import {
  mergeUsageNonZero,
  type ChatCompletionsStreamResponse,
  type GeneralOpenAIRequest,
  type OpenAITextResponse,
  type Usage,
} from './dto.js';
import type {ClaudeRequest, ClaudeResponse} from './dto_claude.js';
import type {GeminiChatRequest, GeminiChatResponse} from './dto_gemini.js';
import type {
  ChatToResponsesStreamEvent,
  OpenAIResponsesRequest,
  OpenAIResponsesResponse,
  ResponsesStreamEvent,
} from './dto_responses.js';
import {
  attachHostedResponse,
  attachRequestTools,
  buildResponsesToolState,
  extractHostedResponse,
  extractRequestTools,
  inspectResponseTools,
  inspectStreamResponseTools,
} from './toolconv.js';
import {
  ConversionLossError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_EMBEDDING,
  RELAY_FORMAT_OPENAI_DECISIONS,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_AUDIO,
  RELAY_FORMAT_OPENAI_IMAGE,
  RELAY_FORMAT_OPENAI_RESPONSES,
  RELAY_FORMAT_RERANK,
  getTaggedRelayFormat,
  type ConversionDiagnostic,
  type RelayFormat,
} from './types.js';
import {isPlainRecord} from './util.js';

/** Converter quality tier (`TextConverterQuality`). */
export type TextConverterQuality = 'good' | 'fair' | 'discouraged';

/** Sentinel converter ID representing no protocol conversion (`ConverterNone`). */
export const CONVERTER_NONE = 'none';

/** Canonical IDs for all 12 built-in text protocol converters. */
export const CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT =
  'anthropic_messages_to_openai_chat_completions';
export const CONVERTER_OPENAI_CHAT_TO_CLAUDE_MESSAGES =
  'openai_chat_completions_to_anthropic_messages';
export const CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT =
  'gemini_generate_content_to_openai_chat_completions';
export const CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT =
  'openai_chat_completions_to_gemini_generate_content';
export const CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES =
  'openai_chat_completions_to_openai_responses';
export const CONVERTER_OPENAI_RESPONSES_TO_OPENAI_CHAT =
  'openai_responses_to_openai_chat_completions';
export const CONVERTER_CLAUDE_MESSAGES_TO_GEMINI_CONTENT =
  'claude_messages_to_gemini_generate_content';
export const CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_RESPONSES =
  'claude_messages_to_openai_responses';
export const CONVERTER_GEMINI_CONTENT_TO_CLAUDE_MESSAGES =
  'gemini_generate_content_to_claude_messages';
export const CONVERTER_GEMINI_CONTENT_TO_OPENAI_RESPONSES =
  'gemini_generate_content_to_openai_responses';
export const CONVERTER_OPENAI_RESPONSES_TO_CLAUDE_MESSAGES =
  'openai_responses_to_claude_messages';
export const CONVERTER_OPENAI_RESPONSES_TO_GEMINI_CONTENT =
  'openai_responses_to_gemini_generate_content';

/** Response-side alias IDs matching `new-api/relaykit/relayconvert`. */
export const RESPONSE_CONVERTER_CLAUDE_MESSAGES_TO_OAI_CHAT =
  'claude_messages_to_oai_chat_resp';
export const RESPONSE_CONVERTER_OAI_CHAT_TO_CLAUDE_MESSAGES =
  'oai_chat_to_claude_messages_resp';
export const RESPONSE_CONVERTER_GEMINI_CHAT_TO_OAI_CHAT =
  'gemini_chat_to_oai_chat_resp';
export const RESPONSE_CONVERTER_OAI_CHAT_TO_GEMINI_CHAT =
  'oai_chat_to_gemini_chat_resp';
export const RESPONSE_CONVERTER_OAI_CHAT_TO_OAI_RESPONSES =
  'oai_chat_to_oai_responses_resp';
export const RESPONSE_CONVERTER_OAI_RESPONSES_TO_OAI_CHAT =
  'oai_responses_to_oai_chat_resp';
export const RESPONSE_CONVERTER_CLAUDE_TO_GEMINI =
  'claude_messages_to_gemini_chat_resp';
export const RESPONSE_CONVERTER_CLAUDE_TO_RESPONSES =
  'claude_messages_to_oai_responses_resp';
export const RESPONSE_CONVERTER_GEMINI_TO_CLAUDE =
  'gemini_chat_to_claude_messages_resp';
export const RESPONSE_CONVERTER_GEMINI_TO_RESPONSES =
  'gemini_chat_to_oai_responses_resp';
export const RESPONSE_CONVERTER_RESPONSES_TO_CLAUDE =
  'oai_responses_to_claude_messages_resp';
export const RESPONSE_CONVERTER_RESPONSES_TO_GEMINI =
  'oai_responses_to_gemini_chat_resp';

/** Options passed to `newResponseStreamState`. */
export interface ResponseStreamOptions {
  id?: string;
  model?: string;
  created?: number;
  includeUsage?: boolean;
  emitSequenceNumber?: boolean;
}

/** Step execution record in `RequestResult` or `ResponseResult`. */
export interface ConversionStepRecord {
  id: string;
  from: RelayFormat;
  to: RelayFormat;
}

/** Structured result returned by `convertRequest`, `convertRequestVia`, and `convertRequestById`. */
export interface RequestResult<T = unknown> {
  value: T;
  from: RelayFormat;
  to: RelayFormat;
  converter: string;
  quality: TextConverterQuality | '';
  steps: ConversionStepRecord[];
  diagnostics: ConversionDiagnostic[];
}

/** Structured result returned by `convertResponse`, `convertStreamResponseChunk`, and `finalizeStreamResponse`. */
export interface ResponseResult<T = unknown> {
  value: T;
  usage: Usage | null;
  from: RelayFormat;
  to: RelayFormat;
  converter: string;
  quality: TextConverterQuality | '';
  steps: ConversionStepRecord[];
  stream: boolean;
  diagnostics: ConversionDiagnostic[];
}

interface InternalStreamStepState {
  streamUsage?(): Usage | null;
  setStreamUsage?(u: Usage): void;
  usageText?(): string;
}

type DirectRequestFn = (
  info: ConvMeta | null | undefined,
  req: unknown,
) => Promise<{value: unknown; diagnostics: ConversionDiagnostic[]}>;

type DirectResponseFn = (
  info: ConvMeta | null | undefined,
  resp: unknown,
) => {value: unknown; usage: Usage | null};

type StatelessStreamFn = (
  info: ConvMeta | null | undefined,
  chunk: unknown,
) => {values: unknown[]; usage: Usage | null};

type StreamStateFactoryFn = (
  options?: ResponseStreamOptions,
) => InternalStreamStepState | null;

type StatefulStreamChunkFn = (
  info: ConvMeta,
  chunk: unknown,
  stepState: InternalStreamStepState | null,
) => {values: unknown[]; usage: Usage | null};

type StatefulStreamFinalizeFn = (
  info: ConvMeta,
  stepState: InternalStreamStepState | null,
) => {values: unknown[]; usage: Usage | null};

/** Request-side specification of a registered converter. */
export interface TextRequestSide {
  convert?: DirectRequestFn;
  stepConverters?: string[];
}

/** Response-side specification of a registered converter. */
export interface TextResponseSide {
  convert?: DirectResponseFn;
  convertStream?: StatelessStreamFn;
  newStreamState?: StreamStateFactoryFn;
  convertStreamChunk?: StatefulStreamChunkFn;
  finalizeStream?: StatefulStreamFinalizeFn;
  stepConverters?: string[];
  aliases?: string[];
}

/** Full bidirectional specification of a registered text converter (`TextConverterSpec`). */
export interface TextConverterSpec {
  id: string;
  from: RelayFormat;
  to: RelayFormat;
  quality: TextConverterQuality;
  req: TextRequestSide;
  resp: TextResponseSide;
}

const BUILTIN_SPECS: TextConverterSpec[] = [
  // #1: claude -> openai (Direct req, Direct resp + stateless + stateful stream)
  {
    id: CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT,
    from: RELAY_FORMAT_CLAUDE,
    to: RELAY_FORMAT_OPENAI,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        claudeMessagesRequestToOpenAIChat(req as ClaudeRequest, info),
    },
    resp: {
      convert: (_info, resp) =>
        claudeResponseToOpenAIChat(resp as ClaudeResponse),
      convertStream: (_info, chunk) => {
        const s = new ClaudeToChatStreamState();
        const r = s.convertChunk(chunk as ClaudeResponse);
        return {values: r.chunks, usage: r.usage};
      },
      newStreamState: (opts) => new ClaudeToChatStreamState(opts),
      convertStreamChunk: (_info, chunk, st) => {
        const r = (st as ClaudeToChatStreamState).convertChunk(
          chunk as ClaudeResponse,
        );
        return {values: r.chunks, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_CLAUDE_MESSAGES_TO_OAI_CHAT],
    },
  },
  // #2: openai -> claude (Direct req, Direct resp + ConvMeta-backed stream + finalize)
  {
    id: CONVERTER_OPENAI_CHAT_TO_CLAUDE_MESSAGES,
    from: RELAY_FORMAT_OPENAI,
    to: RELAY_FORMAT_CLAUDE,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        openAIChatRequestToClaudeMessages(info, req as GeneralOpenAIRequest),
    },
    resp: {
      convert: (_info, resp) =>
        openAIChatResponseToClaude(resp as OpenAITextResponse),
      convertStream: (info, chunk) => {
        const meta = info ?? new ConvMetaValues();
        const r = openAIChatStreamChunkToClaude(
          chunk as ChatCompletionsStreamResponse,
          meta,
        );
        return {values: r.events, usage: r.usage};
      },
      convertStreamChunk: (info, chunk) => {
        const r = openAIChatStreamChunkToClaude(
          chunk as ChatCompletionsStreamResponse,
          info,
        );
        return {values: r.events, usage: r.usage};
      },
      finalizeStream: (info) => {
        const r = finalizeOpenAIChatStreamToClaude(info);
        return {values: r.events, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_OAI_CHAT_TO_CLAUDE_MESSAGES],
    },
  },
  // #3: gemini -> openai (Direct req, Direct resp + stateless + stateful stream + finalize)
  {
    id: CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT,
    from: RELAY_FORMAT_GEMINI,
    to: RELAY_FORMAT_OPENAI,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        geminiRequestToOpenAIChat(req as GeminiChatRequest, info),
    },
    resp: {
      convert: (info, resp) =>
        geminiResponseToOpenAIChat(resp as GeminiChatResponse, info),
      convertStream: (info, chunk) => {
        const s = new GeminiToChatStreamState();
        const r = s.convertChunk(chunk as GeminiChatResponse, info);
        return {values: r.chunks, usage: r.usage};
      },
      newStreamState: (opts) => new GeminiToChatStreamState(opts),
      convertStreamChunk: (info, chunk, st) => {
        const r = (st as GeminiToChatStreamState).convertChunk(
          chunk as GeminiChatResponse,
          info,
        );
        return {values: r.chunks, usage: r.usage};
      },
      finalizeStream: (info, st) => {
        const r = (st as GeminiToChatStreamState).finalize(info);
        return {values: r.chunks, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_GEMINI_CHAT_TO_OAI_CHAT],
    },
  },
  // #4: openai -> gemini (Direct req, Direct resp + stateless + stateful stream + finalize)
  {
    id: CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT,
    from: RELAY_FORMAT_OPENAI,
    to: RELAY_FORMAT_GEMINI,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        openAIChatRequestToGemini(req as GeneralOpenAIRequest, info),
    },
    resp: {
      convert: (_info, resp) =>
        openAIChatResponseToGemini(resp as OpenAITextResponse),
      convertStream: (_info, chunk) => {
        const s = new ChatToGeminiStreamState();
        const r = s.convertChunk(chunk as ChatCompletionsStreamResponse);
        return {values: r.chunks, usage: r.usage};
      },
      newStreamState: () => new ChatToGeminiStreamState(),
      convertStreamChunk: (_info, chunk, st) => {
        const r = (st as ChatToGeminiStreamState).convertChunk(
          chunk as ChatCompletionsStreamResponse,
        );
        return {values: r.chunks, usage: r.usage};
      },
      finalizeStream: (_info, st) => {
        const r = (st as ChatToGeminiStreamState).finalize();
        return {values: r.chunks, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_OAI_CHAT_TO_GEMINI_CHAT],
    },
  },
  // #5: openai -> openai_responses (Direct req, Direct resp + stateful stream + finalize; NO stateless stream)
  {
    id: CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES,
    from: RELAY_FORMAT_OPENAI,
    to: RELAY_FORMAT_OPENAI_RESPONSES,
    quality: 'good',
    req: {
      convert: async (info, req) =>
        openAIChatRequestToResponses(req as GeneralOpenAIRequest, info),
    },
    resp: {
      convert: (info, resp) =>
        openAIChatResponseToResponses(resp as OpenAITextResponse, info),
      newStreamState: (opts) => new ChatToResponsesStreamState(opts),
      convertStreamChunk: (info, chunk, st) => {
        const r = (st as ChatToResponsesStreamState).convertChunk(
          chunk as ChatCompletionsStreamResponse,
          info,
        );
        return {values: r.events, usage: r.usage};
      },
      finalizeStream: (info, st) => {
        const r = (st as ChatToResponsesStreamState).finalize(info);
        return {values: r.events, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_OAI_CHAT_TO_OAI_RESPONSES],
    },
  },
  // #6: openai_responses -> openai (Direct req, Direct resp + stateful stream + finalize; NO stateless stream)
  {
    id: CONVERTER_OPENAI_RESPONSES_TO_OPENAI_CHAT,
    from: RELAY_FORMAT_OPENAI_RESPONSES,
    to: RELAY_FORMAT_OPENAI,
    quality: 'good',
    req: {
      convert: async (info, req) =>
        openAIResponsesRequestToChat(req as OpenAIResponsesRequest, info),
    },
    resp: {
      convert: (_info, resp) =>
        openAIResponsesResponseToChat(resp as OpenAIResponsesResponse),
      newStreamState: (opts) => new ResponsesToChatStreamState(opts),
      convertStreamChunk: (_info, chunk, st) => {
        const unwrapped = unwrapResponsesStreamInput(chunk);
        const r = (st as ResponsesToChatStreamState).convertChunk(unwrapped);
        return {values: r.chunks, usage: r.usage};
      },
      finalizeStream: (_info, st) => {
        const r = (st as ResponsesToChatStreamState).finalize();
        return {values: r.chunks, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_OAI_RESPONSES_TO_OAI_CHAT],
    },
  },
  // #7: claude -> gemini (2-hop req via openai, 2-hop resp via openai)
  {
    id: CONVERTER_CLAUDE_MESSAGES_TO_GEMINI_CONTENT,
    from: RELAY_FORMAT_CLAUDE,
    to: RELAY_FORMAT_GEMINI,
    quality: 'discouraged',
    req: {
      stepConverters: [
        CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT,
      ],
    },
    resp: {
      stepConverters: [
        CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT,
      ],
      aliases: [RESPONSE_CONVERTER_CLAUDE_TO_GEMINI],
    },
  },
  // #8: claude -> openai_responses (Direct req, 2-hop resp via openai!)
  {
    id: CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_RESPONSES,
    from: RELAY_FORMAT_CLAUDE,
    to: RELAY_FORMAT_OPENAI_RESPONSES,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        claudeRequestToResponses(req as ClaudeRequest, info),
    },
    resp: {
      stepConverters: [
        CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES,
      ],
      aliases: [RESPONSE_CONVERTER_CLAUDE_TO_RESPONSES],
    },
  },
  // #9: gemini -> claude (2-hop req via openai, 2-hop resp via openai)
  {
    id: CONVERTER_GEMINI_CONTENT_TO_CLAUDE_MESSAGES,
    from: RELAY_FORMAT_GEMINI,
    to: RELAY_FORMAT_CLAUDE,
    quality: 'discouraged',
    req: {
      stepConverters: [
        CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_CLAUDE_MESSAGES,
      ],
    },
    resp: {
      stepConverters: [
        CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_CLAUDE_MESSAGES,
      ],
      aliases: [RESPONSE_CONVERTER_GEMINI_TO_CLAUDE],
    },
  },
  // #10: gemini -> openai_responses (2-hop req via openai, 2-hop resp via openai)
  {
    id: CONVERTER_GEMINI_CONTENT_TO_OPENAI_RESPONSES,
    from: RELAY_FORMAT_GEMINI,
    to: RELAY_FORMAT_OPENAI_RESPONSES,
    quality: 'fair',
    req: {
      stepConverters: [
        CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES,
      ],
    },
    resp: {
      stepConverters: [
        CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES,
      ],
      aliases: [RESPONSE_CONVERTER_GEMINI_TO_RESPONSES],
    },
  },
  // #11: openai_responses -> claude (Direct req, Direct resp + stateful stream + finalize; NO stateless stream)
  {
    id: CONVERTER_OPENAI_RESPONSES_TO_CLAUDE_MESSAGES,
    from: RELAY_FORMAT_OPENAI_RESPONSES,
    to: RELAY_FORMAT_CLAUDE,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        openAIResponsesRequestToClaude(req as OpenAIResponsesRequest, info),
    },
    resp: {
      convert: (_info, resp) =>
        openAIResponsesResponseToClaude(resp as OpenAIResponsesResponse),
      newStreamState: (opts) => new ResponsesToClaudeStreamState(opts),
      convertStreamChunk: (info, chunk, st) => {
        const unwrapped = unwrapResponsesStreamInput(chunk);
        const r = (st as ResponsesToClaudeStreamState).convertChunk(
          unwrapped,
          info,
        );
        return {values: r.events, usage: r.usage};
      },
      finalizeStream: (info, st) => {
        const r = (st as ResponsesToClaudeStreamState).finalize(info);
        return {values: r.events, usage: r.usage};
      },
      aliases: [RESPONSE_CONVERTER_RESPONSES_TO_CLAUDE],
    },
  },
  // #12: openai_responses -> gemini (Direct req, 2-hop resp via openai!)
  {
    id: CONVERTER_OPENAI_RESPONSES_TO_GEMINI_CONTENT,
    from: RELAY_FORMAT_OPENAI_RESPONSES,
    to: RELAY_FORMAT_GEMINI,
    quality: 'fair',
    req: {
      convert: async (info, req) =>
        openAIResponsesRequestToGemini(req as OpenAIResponsesRequest, info),
    },
    resp: {
      stepConverters: [
        CONVERTER_OPENAI_RESPONSES_TO_OPENAI_CHAT,
        CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT,
      ],
      aliases: [RESPONSE_CONVERTER_RESPONSES_TO_GEMINI],
    },
  },
];

const specsById = new Map<string, TextConverterSpec>();
const textAliases = new Map<string, string>();
const responseAliases = new Map<string, string>();
const routeMatrix = new Map<string, TextConverterSpec>();

for (const spec of BUILTIN_SPECS) {
  specsById.set(spec.id, spec);
  textAliases.set(spec.id, spec.id);
  responseAliases.set(spec.id, spec.id);
  routeMatrix.set(`${spec.from}->${spec.to}`, spec);
  for (const alias of spec.resp.aliases ?? []) {
    textAliases.set(alias, spec.id);
    responseAliases.set(alias, spec.id);
  }
}

function unwrapResponsesStreamInput(chunk: unknown): ResponsesStreamEvent {
  if (
    isPlainRecord(chunk) &&
    typeof chunk.type === 'string' &&
    isPlainRecord(chunk.payload)
  ) {
    return chunk.payload as ResponsesStreamEvent;
  }
  return chunk as ResponsesStreamEvent;
}

/** Returns a shallow copy of all 12 built-in `TextConverterSpec` entries. */
export function listBuiltinTextConverters(): TextConverterSpec[] {
  return [...BUILTIN_SPECS];
}

/** Looks up a `TextConverterSpec` by canonical ID or response alias. */
export function lookupTextConverter(
  idOrAlias: string,
): TextConverterSpec | undefined {
  const canonical = textAliases.get(idOrAlias.trim());
  return canonical ? specsById.get(canonical) : undefined;
}

/** Looks up a request converter strictly by canonical ID (response aliases are NOT valid request IDs). */
export function lookupRequestConverter(
  converterId: string,
): TextConverterSpec | undefined {
  return specsById.get(converterId.trim());
}

/** Looks up a response converter by canonical ID or response alias. */
export function lookupResponseConverter(
  idOrAlias: string,
): TextConverterSpec | undefined {
  const canonical = responseAliases.get(idOrAlias.trim());
  return canonical ? specsById.get(canonical) : undefined;
}

/** Looks up a `TextConverterSpec` by directed `(from, to)` protocol pair. */
export function lookupConverterByRoute(
  from: RelayFormat,
  to: RelayFormat,
): TextConverterSpec | undefined {
  return routeMatrix.get(`${from}->${to}`);
}

/**
 * Infers the `RelayFormat` of a typed or structural request DTO (`GuessRelayFormatFromRequest`).
 * Rejects `null`, primitives, arrays, and unclassifiable plain maps.
 */
export function guessRelayFormatFromRequest(request: unknown): RelayFormat {
  if (!isPlainRecord(request)) {
    throw new Error('cannot infer RelayFormat from non-object request');
  }
  const tagged = getTaggedRelayFormat(request);
  if (tagged) {
    return tagged;
  }

  if (
    Array.isArray(request.contents) ||
    isPlainRecord(request.generationConfig) ||
    isPlainRecord(request.generation_config) ||
    isPlainRecord(request.systemInstruction) ||
    isPlainRecord(request.system_instruction)
  ) {
    return RELAY_FORMAT_GEMINI;
  }

  if (
    request.messages === undefined &&
    Array.isArray(request.documents) &&
    typeof request.query === 'string'
  ) {
    return RELAY_FORMAT_RERANK;
  }

  if (request.input !== undefined && Array.isArray(request.questions)) {
    return RELAY_FORMAT_OPENAI_DECISIONS;
  }

  if (
    request.messages === undefined &&
    (request.instructions !== undefined ||
      request.max_output_tokens !== undefined ||
      request.previous_response_id !== undefined ||
      request.conversation !== undefined ||
      Array.isArray(request.input) ||
      (typeof request.input === 'string' &&
        (isPlainRecord(request.reasoning) ||
          isPlainRecord(request.text) ||
          Array.isArray(request.tools))))
  ) {
    return RELAY_FORMAT_OPENAI_RESPONSES;
  }

  if (Array.isArray(request.messages)) {
    const hasClaudeShape =
      request.system !== undefined ||
      request.max_tokens_to_sample !== undefined ||
      Array.isArray(request.stop_sequences) ||
      isPlainRecord(request.thinking) ||
      request.output_config !== undefined ||
      (Array.isArray(request.tools) &&
        request.tools.some(
          (t) =>
            isPlainRecord(t) &&
            (t.input_schema !== undefined ||
              (typeof t.type === 'string' &&
                t.type.startsWith('web_search_20'))),
        )) ||
      request.messages.some(
        (m) =>
          isPlainRecord(m) &&
          Array.isArray(m.content) &&
          m.content.some(
            (b) =>
              isPlainRecord(b) &&
              (b.type === 'tool_use' ||
                b.type === 'tool_result' ||
                b.type === 'thinking' ||
                b.type === 'document' ||
                (b.type === 'image' && isPlainRecord(b.source))),
          ),
      );
    return hasClaudeShape ? RELAY_FORMAT_CLAUDE : RELAY_FORMAT_OPENAI;
  }

  if (typeof request.prompt === 'string' && request.size !== undefined) {
    return RELAY_FORMAT_OPENAI_IMAGE;
  }
  if (typeof request.voice === 'string' && request.input !== undefined) {
    return RELAY_FORMAT_OPENAI_AUDIO;
  }
  if (
    request.input !== undefined &&
    request.encoding_format !== undefined &&
    request.messages === undefined
  ) {
    return RELAY_FORMAT_EMBEDDING;
  }
  if (typeof request.prompt === 'string') {
    return RELAY_FORMAT_OPENAI;
  }
  if (request.input !== undefined) {
    return RELAY_FORMAT_OPENAI_RESPONSES;
  }

  throw new Error('unable to infer RelayFormat from request object');
}

/** Infers the `RelayFormat` of a non-streaming response or SSE stream chunk (`inferResponseRelayFormat`). */
export function inferResponseRelayFormat(response: unknown): RelayFormat {
  if (!isPlainRecord(response)) {
    throw new Error('cannot infer RelayFormat from non-object response');
  }
  const tagged = getTaggedRelayFormat(response);
  if (tagged) {
    return tagged;
  }
  if (Array.isArray(response.answers)) return RELAY_FORMAT_OPENAI_DECISIONS;
  if (typeof response.type === 'string' && isPlainRecord(response.payload)) {
    return RELAY_FORMAT_OPENAI_RESPONSES;
  }
  if (
    Array.isArray(response.candidates) ||
    isPlainRecord(response.usageMetadata) ||
    isPlainRecord(response.promptFeedback)
  ) {
    return RELAY_FORMAT_GEMINI;
  }
  if (
    response.object === 'response' ||
    (typeof response.type === 'string' &&
      (response.type.startsWith('response.') ||
        (response.type === 'error' &&
          response.sequence_number !== undefined))) ||
    (Array.isArray(response.output) && response.created_at !== undefined)
  ) {
    return RELAY_FORMAT_OPENAI_RESPONSES;
  }
  if (
    response.object === 'chat.completion' ||
    response.object === 'chat.completion.chunk' ||
    Array.isArray(response.choices)
  ) {
    return RELAY_FORMAT_OPENAI;
  }
  if (
    response.type === 'message' ||
    response.type === 'message_start' ||
    response.type === 'content_block_start' ||
    response.type === 'content_block_delta' ||
    response.type === 'content_block_stop' ||
    response.type === 'message_delta' ||
    response.type === 'message_stop'
  ) {
    return RELAY_FORMAT_CLAUDE;
  }
  throw new Error('unable to infer RelayFormat from response object');
}

function expandRequestStepSpecs(spec: TextConverterSpec): TextConverterSpec[] {
  if (spec.req.convert) {
    return [spec];
  }
  if (!spec.req.stepConverters || spec.req.stepConverters.length === 0) {
    throw new Error(`request converter "${spec.id}" has no implementation`);
  }
  return spec.req.stepConverters.map((stepId) => {
    const s = specsById.get(stepId);
    if (!s || !s.req.convert) {
      throw new Error(
        `step converter "${stepId}" is missing a direct request implementation`,
      );
    }
    return s;
  });
}

function expandResponseStepSpecs(spec: TextConverterSpec): TextConverterSpec[] {
  if (
    spec.resp.convert ||
    spec.resp.convertStreamChunk ||
    spec.resp.convertStream
  ) {
    return [spec];
  }
  if (!spec.resp.stepConverters || spec.resp.stepConverters.length === 0) {
    throw new Error(`response converter "${spec.id}" has no implementation`);
  }
  return spec.resp.stepConverters.map((stepId) => {
    const s = specsById.get(stepId);
    if (!s) {
      throw new Error(`unknown response step converter "${stepId}"`);
    }
    return s;
  });
}

function backfillDiagnostics(
  diags: ConversionDiagnostic[],
  from: RelayFormat,
  to: RelayFormat,
): ConversionDiagnostic[] {
  return diags.map((d) => ({
    ...d,
    from: d.from ?? from,
    to: d.to ?? to,
  }));
}

async function executeRequestSteps<T = unknown>(
  info: ConvMeta | null | undefined,
  from: RelayFormat,
  to: RelayFormat,
  converter: string,
  quality: TextConverterQuality | '',
  directSpecs: TextConverterSpec[],
  request: unknown,
): Promise<RequestResult<T>> {
  const {cleanedRequest, tools: toolSet} = extractRequestTools(
    from,
    request as Record<string, unknown>,
  );
  const stepDiags: ConversionDiagnostic[] = [...toolSet.diagnostics];
  const steps: ConversionStepRecord[] = [];
  let current: unknown = cleanedRequest;

  for (const stepSpec of directSpecs) {
    if (!stepSpec.req.convert) {
      throw new Error(`direct converter "${stepSpec.id}" missing convert()`);
    }
    const stepOut = await stepSpec.req.convert(info, current);
    current = stepOut.value;
    stepDiags.push(...stepOut.diagnostics);
    steps.push({
      id: stepSpec.id,
      from: stepSpec.from,
      to: stepSpec.to,
    });
  }

  toolSet.model =
    info && info.hasChannelMeta() ? info.getUpstreamModelName() : '';

  try {
    const attached = attachRequestTools(
      to,
      current as Record<string, unknown>,
      toolSet,
      info?.convOptions(),
    );
    current = attached.request;
    const allDiagnostics = backfillDiagnostics(
      [...stepDiags, ...attached.diagnostics.slice(toolSet.diagnostics.length)],
      from,
      to,
    );

    if (info) {
      for (const s of steps) {
        info.appendRequestConversion(s.to);
      }
      if (from === RELAY_FORMAT_OPENAI_RESPONSES) {
        info.setResponsesToolState(buildResponsesToolState(toolSet));
      }
    }

    return {
      value: current as T,
      from,
      to,
      converter,
      quality,
      steps,
      diagnostics: allDiagnostics,
    };
  } catch (err) {
    if (err instanceof ConversionLossError) {
      const filled = backfillDiagnostics(err.diagnostics, from, to);
      throw new ConversionLossError(filled);
    }
    throw err;
  }
}

/**
 * Converts a request DTO from its inferred source `RelayFormat` to `target` (`ConvertRequest`).
 * Automatically dispatches direct or 2-hop paths and enforces `ToolLossPolicy` on the request phase.
 */
export async function convertRequest<T = unknown>(
  info: ConvMeta | null | undefined,
  target: RelayFormat,
  request: unknown,
): Promise<RequestResult<T>> {
  if (!target) {
    throw new Error('target relay format is required');
  }
  const from = guessRelayFormatFromRequest(request);
  if (from === target) {
    return {
      value: request as T,
      from,
      to: target,
      converter: '',
      quality: '',
      steps: [],
      diagnostics: [],
    };
  }

  const spec = lookupConverterByRoute(from, target);
  if (!spec) {
    throw new Error(
      `unsupported request conversion from "${from}" to "${target}"`,
    );
  }

  const directSpecs = expandRequestStepSpecs(spec);
  return executeRequestSteps<T>(
    info,
    from,
    target,
    spec.id,
    spec.quality,
    directSpecs,
    request,
  );
}

/**
 * Converts a request DTO along an explicit sequence of direct hops (`ConvertRequestVia`).
 * Every hop must be a direct converter (multi-hop composite entries are not used as individual hops).
 */
export async function convertRequestVia<T = unknown>(
  info: ConvMeta | null | undefined,
  request: unknown,
  ...path: RelayFormat[]
): Promise<RequestResult<T>> {
  const from = guessRelayFormatFromRequest(request);
  const targets = path[0] === from ? path.slice(1) : [...path];
  if (targets.length === 0) {
    return {
      value: request as T,
      from,
      to: from,
      converter: '',
      quality: '',
      steps: [],
      diagnostics: [],
    };
  }

  const directSpecs: TextConverterSpec[] = [];
  let cur = from;
  for (const next of targets) {
    const spec = lookupConverterByRoute(cur, next);
    if (!spec || !spec.req.convert) {
      throw new Error(
        `no direct request converter for hop "${cur}" -> "${next}"`,
      );
    }
    directSpecs.push(spec);
    cur = next;
  }

  return executeRequestSteps<T>(
    info,
    from,
    cur,
    directSpecs.map((s) => s.id).join(','),
    '',
    directSpecs,
    request,
  );
}

/**
 * Converts a request DTO using an explicit canonical converter ID (`ConvertRequestByID`).
 */
export async function convertRequestById<T = unknown>(
  info: ConvMeta | null | undefined,
  converterId: string,
  request: unknown,
): Promise<RequestResult<T>> {
  if (converterId === CONVERTER_NONE || converterId.trim() === '') {
    const from = guessRelayFormatFromRequest(request);
    return {
      value: request as T,
      from,
      to: from,
      converter: '',
      quality: '',
      steps: [],
      diagnostics: [],
    };
  }

  const spec = lookupRequestConverter(converterId);
  if (!spec) {
    throw new Error(`unknown request converter "${converterId}"`);
  }
  const from = guessRelayFormatFromRequest(request);
  if (from !== spec.from) {
    throw new Error(
      `request converter "${converterId}" expects "${spec.from}", got "${from}"`,
    );
  }

  const directSpecs = expandRequestStepSpecs(spec);
  return executeRequestSteps<T>(
    info,
    spec.from,
    spec.to,
    spec.id,
    spec.quality,
    directSpecs,
    request,
  );
}

function executeResponseSteps<T = unknown>(
  info: ConvMeta | null | undefined,
  from: RelayFormat,
  to: RelayFormat,
  converter: string,
  quality: TextConverterQuality | '',
  directSpecs: TextConverterSpec[],
  response: unknown,
): ResponseResult<T> {
  const preDiags = inspectResponseTools(from, to, response);
  const {cleanedResponse, hosted} = extractHostedResponse(from, response);

  let current: unknown = cleanedResponse;
  let usage: Usage | null = null;
  const steps: ConversionStepRecord[] = [];

  for (const stepSpec of directSpecs) {
    if (!stepSpec.resp.convert) {
      throw new Error(
        `response converter "${stepSpec.id}" has no non-streaming implementation`,
      );
    }
    const stepOut = stepSpec.resp.convert(info, current);
    current = stepOut.value;
    if (stepOut.usage) {
      usage = stepOut.usage;
    }
    steps.push({
      id: stepSpec.id,
      from: stepSpec.from,
      to: stepSpec.to,
    });
  }

  const attached = attachHostedResponse(to, current, hosted);
  current = attached.response;

  const diagnostics = backfillDiagnostics(
    [...preDiags, ...attached.diagnostics],
    from,
    to,
  );

  return {
    value: current as T,
    usage,
    from,
    to,
    converter,
    quality,
    steps,
    stream: false,
    diagnostics,
  };
}

/**
 * Converts a non-streaming response DTO from its inferred `RelayFormat` to `target` (`ConvertResponse`).
 * Response conversion NEVER rejects regardless of `ToolLossPolicy`.
 */
export function convertResponse<T = unknown>(
  info: ConvMeta | null | undefined,
  target: RelayFormat,
  response: unknown,
): ResponseResult<T> {
  if (!target) {
    throw new Error('target relay format is required');
  }
  const from = inferResponseRelayFormat(response);
  if (from === target) {
    return {
      value: response as T,
      usage: canonicalUsageFromResponse(response),
      from,
      to: target,
      converter: '',
      quality: '',
      steps: [],
      stream: false,
      diagnostics: [],
    };
  }

  const spec = lookupConverterByRoute(from, target);
  if (!spec) {
    throw new Error(
      `unsupported response conversion from "${from}" to "${target}"`,
    );
  }
  const directSpecs = expandResponseStepSpecs(spec);
  return executeResponseSteps<T>(
    info,
    from,
    target,
    spec.id,
    spec.quality,
    directSpecs,
    response,
  );
}

/**
 * Converts a non-streaming response DTO using an explicit converter ID or response alias (`ConvertResponseByID`).
 */
export function convertResponseById<T = unknown>(
  info: ConvMeta | null | undefined,
  converterIdOrAlias: string,
  response: unknown,
): ResponseResult<T> {
  if (
    converterIdOrAlias === CONVERTER_NONE ||
    converterIdOrAlias.trim() === ''
  ) {
    const from = inferResponseRelayFormat(response);
    return {
      value: response as T,
      usage: canonicalUsageFromResponse(response),
      from,
      to: from,
      converter: '',
      quality: '',
      steps: [],
      stream: false,
      diagnostics: [],
    };
  }

  const spec = lookupResponseConverter(converterIdOrAlias);
  if (!spec) {
    throw new Error(`unknown response converter "${converterIdOrAlias}"`);
  }
  const from = inferResponseRelayFormat(response);
  if (from !== spec.from) {
    throw new Error(
      `response converter "${converterIdOrAlias}" expects "${spec.from}", got "${from}"`,
    );
  }
  const directSpecs = expandResponseStepSpecs(spec);
  return executeResponseSteps<T>(
    info,
    spec.from,
    spec.to,
    spec.id,
    spec.quality,
    directSpecs,
    response,
  );
}

/**
 * Legacy stateless single-chunk stream conversion (`ConvertStreamResponse`).
 * Supported only on routes where every step defines stateless `convertStream` (`claude <-> openai`, `gemini <-> openai`, `claude <-> gemini`).
 */
export function convertStreamResponse<T = unknown>(
  info: ConvMeta | null | undefined,
  target: RelayFormat,
  chunk: unknown,
): ResponseResult<T[]> {
  const from = inferResponseRelayFormat(chunk);
  if (from === target) {
    return {
      value: [chunk as T],
      usage: canonicalUsageFromResponse(chunk),
      from,
      to: target,
      converter: '',
      quality: '',
      steps: [],
      stream: true,
      diagnostics: [],
    };
  }

  const spec = lookupConverterByRoute(from, target);
  if (!spec) {
    throw new Error(
      `unsupported stream conversion from "${from}" to "${target}"`,
    );
  }
  const directSpecs = expandResponseStepSpecs(spec);
  for (const s of directSpecs) {
    if (!s.resp.convertStream) {
      throw new Error(
        `response converter "${s.id}" has no stream implementation`,
      );
    }
  }

  const diags = backfillDiagnostics(
    inspectStreamResponseTools(from, target, chunk),
    from,
    target,
  );
  let current: unknown[] = [chunk];
  let usage: Usage | null = null;
  const steps: ConversionStepRecord[] = [];

  for (const s of directSpecs) {
    const next: unknown[] = [];
    for (const val of current) {
      const out = s.resp.convertStream!(info, val);
      if (out.usage) {
        usage = out.usage;
      }
      next.push(...out.values);
    }
    current = next;
    steps.push({id: s.id, from: s.from, to: s.to});
  }

  return {
    value: current as T[],
    usage,
    from,
    to: target,
    converter: spec.id,
    quality: spec.quality,
    steps,
    stream: true,
    diagnostics: diags,
  };
}

/**
 * Stateful SSE stream conversion state (`ResponseStreamState`), supporting both direct
 * and 2-hop streaming pipelines with chunk forwarding and finalization chaining.
 */
export class ResponseStreamState {
  readonly from: RelayFormat;
  readonly to: RelayFormat;
  readonly converter: string;
  readonly quality: TextConverterQuality | '';
  readonly specs: TextConverterSpec[];
  readonly stepStates: Array<InternalStreamStepState | null>;
  readonly steps: ConversionStepRecord[];
  fallbackInfo?: ConvMetaValues;

  private cumulativeUsage: Usage | null = null;
  private readonly seenDiagKeys = new Set<string>();
  private readonly allDiagnostics: ConversionDiagnostic[] = [];
  private pendingDiagnostics: ConversionDiagnostic[] = [];

  constructor(params: {
    from: RelayFormat;
    to: RelayFormat;
    converter: string;
    quality: TextConverterQuality | '';
    specs: TextConverterSpec[];
    options?: ResponseStreamOptions;
  }) {
    this.from = params.from;
    this.to = params.to;
    this.converter = params.converter;
    this.quality = params.quality;
    this.specs = params.specs;
    this.stepStates = params.specs.map((s) =>
      s.resp.newStreamState ? s.resp.newStreamState(params.options) : null,
    );
    this.steps = params.specs.map((s) => ({
      id: s.id,
      from: s.from,
      to: s.to,
    }));
  }

  /** Returns the cumulative merged `Usage` observed across all processed stream chunks. */
  usage(): Usage | null {
    return this.cumulativeUsage;
  }

  /** Seeds or overrides the stream's cumulative `Usage` (e.g. estimated fallback usage before finalization). */
  setUsage(u: Usage): void {
    this.cumulativeUsage = {...u};
    for (const st of this.stepStates) {
      st?.setStreamUsage?.(this.cumulativeUsage);
    }
  }

  /** Returns all deduplicated `ConversionDiagnostic` entries recorded across the stream so far. */
  diagnostics(): ConversionDiagnostic[] {
    return [...this.allDiagnostics];
  }

  /** Concatenates streamed text/tool deltas recorded by active step states for missing-usage estimation. */
  usageText(): string {
    for (let i = this.stepStates.length - 1; i >= 0; i -= 1) {
      const st = this.stepStates[i];
      if (st?.usageText) {
        return st.usageText();
      }
    }
    return '';
  }

  rememberUsage(incoming: Usage | null | undefined): void {
    if (!incoming) {
      return;
    }
    if (!this.cumulativeUsage) {
      this.cumulativeUsage = {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      };
    }
    mergeUsageNonZero(this.cumulativeUsage, incoming);
  }

  rememberDiagnostics(diags: ConversionDiagnostic[]): void {
    for (const raw of diags) {
      const d: ConversionDiagnostic = {
        ...raw,
        from: raw.from ?? this.from,
        to: raw.to ?? this.to,
      };
      const key = `${d.code}|${d.path}|${d.severity}|${d.from}|${d.to}`;
      if (this.seenDiagKeys.has(key)) {
        continue;
      }
      this.seenDiagKeys.add(key);
      this.allDiagnostics.push(d);
      this.pendingDiagnostics.push(d);
    }
  }

  takePendingDiagnostics(): ConversionDiagnostic[] {
    if (this.pendingDiagnostics.length === 0) {
      return [];
    }
    const out = this.pendingDiagnostics;
    this.pendingDiagnostics = [];
    return out;
  }

  /**
   * Emits structured Responses failure events (`error` + `response.failed`) on direct or 2-hop
   * streams targeting `openai_responses`.
   */
  failResponsesStream(
    code: string,
    message: string,
    param?: string,
  ): {
    results: Array<ResponseResult<ChatToResponsesStreamEvent>>;
    handled: boolean;
  } {
    for (const st of this.stepStates) {
      if (st instanceof ChatToResponsesStreamState) {
        const events = st.fail(code, message, param);
        const drained = events.length > 0 ? this.takePendingDiagnostics() : [];
        return {
          handled: true,
          results: events.map((ev, idx) => ({
            value: ev,
            usage: this.cumulativeUsage,
            from: this.from,
            to: this.to,
            converter: this.converter,
            quality: this.quality,
            steps: this.steps,
            stream: true,
            diagnostics: idx === 0 ? drained : [],
          })),
        };
      }
    }
    return {results: [], handled: false};
  }
}

/** Creates a stateful `ResponseStreamState` for `(from, target)` (`NewResponseStreamState`). */
export function newResponseStreamState(
  from: RelayFormat,
  target: RelayFormat,
  options?: ResponseStreamOptions,
): ResponseStreamState {
  if (!from || !target) {
    throw new Error('both from and target relay formats are required');
  }
  if (from === target) {
    return new ResponseStreamState({
      from,
      to: target,
      converter: '',
      quality: '',
      specs: [],
      options,
    });
  }
  const spec = lookupConverterByRoute(from, target);
  if (!spec) {
    throw new Error(
      `unsupported stream conversion from "${from}" to "${target}"`,
    );
  }
  const specs = expandResponseStepSpecs(spec);
  return new ResponseStreamState({
    from,
    to: target,
    converter: spec.id,
    quality: spec.quality,
    specs,
    options,
  });
}

/** Creates a stateful `ResponseStreamState` from a converter ID or response alias (`NewResponseStreamStateByID`). */
export function newResponseStreamStateById(
  converterIdOrAlias: string,
  fromFallback: RelayFormat,
  options?: ResponseStreamOptions,
): ResponseStreamState {
  if (
    converterIdOrAlias === CONVERTER_NONE ||
    converterIdOrAlias.trim() === ''
  ) {
    return new ResponseStreamState({
      from: fromFallback,
      to: fromFallback,
      converter: '',
      quality: '',
      specs: [],
      options,
    });
  }
  const spec = lookupResponseConverter(converterIdOrAlias);
  if (!spec) {
    throw new Error(`unknown response converter "${converterIdOrAlias}"`);
  }
  const specs = expandResponseStepSpecs(spec);
  return new ResponseStreamState({
    from: spec.from,
    to: spec.to,
    converter: spec.id,
    quality: spec.quality,
    specs,
    options,
  });
}

function resolveEffectiveMeta(
  info: ConvMeta | null | undefined,
  state: ResponseStreamState,
): ConvMeta {
  if (info) {
    return info;
  }
  if (!state.fallbackInfo) {
    state.fallbackInfo = new ConvMetaValues({isStream: true});
  }
  return state.fallbackInfo;
}

function executeStreamSteps(
  info: ConvMeta,
  state: ResponseStreamState,
  initialValues: unknown[],
  startIndex: number,
): {values: unknown[]; usage: Usage | null} {
  let current = initialValues;
  let latestUsage: Usage | null = state.usage();

  for (let i = startIndex; i < state.specs.length; i += 1) {
    const spec = state.specs[i]!;
    const stepState = state.stepStates[i] ?? null;
    const next: unknown[] = [];

    for (const val of current) {
      if (
        spec.from === RELAY_FORMAT_OPENAI &&
        (spec.to === RELAY_FORMAT_CLAUDE || spec.to === RELAY_FORMAT_GEMINI)
      ) {
        info.incrSendResponseCount();
      }

      const stepOut = spec.resp.convertStreamChunk
        ? spec.resp.convertStreamChunk(info, val, stepState)
        : spec.resp.convertStream
          ? spec.resp.convertStream(info, val)
          : null;

      if (!stepOut) {
        throw new Error(
          `response converter "${spec.id}" has no stream chunk implementation`,
        );
      }

      if (stepOut.usage) {
        latestUsage = stepOut.usage;
        state.rememberUsage(stepOut.usage);
      }
      next.push(...stepOut.values);
    }

    current = next;
    if (current.length === 0) {
      return {values: [], usage: state.usage() ?? latestUsage};
    }
  }

  return {values: current, usage: state.usage() ?? latestUsage};
}

/**
 * Converts a single upstream stream chunk through `state` (`ConvertStreamResponseChunk`).
 * Supports 1-hop and 2-hop pipelines and never rejects on conversion diagnostics.
 */
export function convertStreamResponseChunk<T = unknown>(
  info: ConvMeta | null | undefined,
  state: ResponseStreamState,
  chunk: unknown,
): Array<ResponseResult<T>> {
  const effectiveInfo = resolveEffectiveMeta(info, state);
  const inferred = inferResponseRelayFormat(chunk);
  if (inferred !== state.from) {
    throw new Error(
      `stream state expects "${state.from}" chunk, got "${inferred}"`,
    );
  }

  if (state.specs.length === 0) {
    const u = canonicalUsageFromResponse(chunk);
    state.rememberUsage(u);
    return [
      {
        value: chunk as T,
        usage: state.usage() ?? u,
        from: state.from,
        to: state.to,
        converter: '',
        quality: '',
        steps: [],
        stream: true,
        diagnostics: [],
      },
    ];
  }

  const diags = inspectStreamResponseTools(state.from, state.to, chunk);
  state.rememberDiagnostics(diags);

  const {values, usage} = executeStreamSteps(effectiveInfo, state, [chunk], 0);
  if (values.length === 0) {
    return [];
  }

  const drainedDiags = state.takePendingDiagnostics();
  return values.map((v, idx) => ({
    value: v as T,
    usage,
    from: state.from,
    to: state.to,
    converter: state.converter,
    quality: state.quality,
    steps: state.steps,
    stream: true,
    diagnostics: idx === 0 ? drainedDiags : [],
  }));
}

/**
 * Finalizes `state` at EOF, flushing buffered blocks/terminal events and piping any 1st-hop
 * finalization frames through remaining 2nd-hop steps (`FinalizeStreamResponse`).
 */
export function finalizeStreamResponse<T = unknown>(
  info: ConvMeta | null | undefined,
  state: ResponseStreamState,
): Array<ResponseResult<T>> {
  if (state.specs.length === 0) {
    return [];
  }
  const effectiveInfo = resolveEffectiveMeta(info, state);

  if (state.to === RELAY_FORMAT_CLAUDE) {
    const claudeInfo = effectiveInfo.ensureClaudeConvertInfo();
    if (!claudeInfo.usage && state.usage()) {
      claudeInfo.usage = state.usage();
    }
  }

  const allEmitted: unknown[] = [];
  for (let i = 0; i < state.specs.length; i += 1) {
    const spec = state.specs[i]!;
    if (!spec.resp.finalizeStream) {
      continue;
    }
    const stepOut = spec.resp.finalizeStream(
      effectiveInfo,
      state.stepStates[i] ?? null,
    );
    if (stepOut.usage) {
      state.rememberUsage(stepOut.usage);
    }
    if (stepOut.values.length > 0) {
      if (i + 1 < state.specs.length) {
        const forwarded = executeStreamSteps(
          effectiveInfo,
          state,
          stepOut.values,
          i + 1,
        );
        allEmitted.push(...forwarded.values);
      } else {
        allEmitted.push(...stepOut.values);
      }
    }
  }

  if (allEmitted.length === 0) {
    return [];
  }

  const drainedDiags = state.takePendingDiagnostics();
  const usage = state.usage();
  return allEmitted.map((v, idx) => ({
    value: v as T,
    usage,
    from: state.from,
    to: state.to,
    converter: state.converter,
    quality: state.quality,
    steps: state.steps,
    stream: true,
    diagnostics: idx === 0 ? drainedDiags : [],
  }));
}
