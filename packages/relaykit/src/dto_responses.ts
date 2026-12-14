import {
  isQwenThinkingBudgetModel,
  parseDataUrlOrUrl,
  type ReasoningConversionState,
  type StreamOptions,
  type Usage,
} from './dto.js';
import {
  FILE_TYPE_FILE,
  FILE_TYPE_IMAGE,
  RELAY_FORMAT_DEEPSEEK_TOOLS,
  RELAY_FORMAT_OPENAI_ALPHA_SEARCH,
  RELAY_FORMAT_OPENAI_RESPONSES,
  RELAY_FORMAT_OPENAI_RESPONSES_COMPACTION,
  TOKEN_TYPE_TOKENIZER,
  tagRelayFormat,
  type FileMeta,
  type TokenCountMeta,
} from './types.js';
import {isPlainRecord} from './util.js';

/** Reasoning options inside an `OpenAIResponsesRequest` or `OpenAIResponsesResponse`. */
export interface OpenAIResponsesReasoning {
  effort?: string;
  summary?: string;
  mode?: unknown;
  context?: unknown;
  [key: string]: unknown;
}

/** OpenAI `/v1/responses` request DTO (`new-api/relaykit/dto/openai_request.go:OpenAIResponsesRequest`). */
export interface OpenAIResponsesRequest {
  model: string;
  input?: unknown;
  include?: unknown;
  conversation?: unknown;
  context_management?: unknown;
  instructions?: unknown;
  max_output_tokens?: number;
  top_logprobs?: number;
  metadata?: unknown;
  moderation?: unknown;
  parallel_tool_calls?: boolean | unknown;
  frequency_penalty?: number;
  presence_penalty?: number;
  previous_response_id?: string;
  reasoning?: OpenAIResponsesReasoning | null;
  service_tier?: string;
  store?: boolean | unknown;
  prompt_cache_key?: string;
  prompt_cache_options?: unknown;
  prompt_cache_retention?: unknown;
  safety_identifier?: unknown;
  stream?: boolean;
  stream_options?: StreamOptions;
  temperature?: number;
  text?: unknown;
  tool_choice?: unknown;
  tools?: unknown[];
  top_p?: number;
  truncation?: unknown;
  user?: unknown;
  max_tool_calls?: number;
  prompt?: unknown;
  client_metadata?: unknown;
  enable_thinking?: unknown;
  thinking_budget?: unknown;
  chat_template_kwargs?: unknown;
  top_k?: number;
  min_p?: number;
  repetition_penalty?: number;
  stop?: unknown;
  cache_salt?: unknown;
  preset?: unknown;
  reasoningConversion?: ReasoningConversionState;
  [key: string]: unknown;
}

/** Tags an `OpenAIResponsesRequest` with `RELAY_FORMAT_OPENAI_RESPONSES`. */
export function createOpenAIResponsesRequest(
  req: OpenAIResponsesRequest,
): OpenAIResponsesRequest {
  return tagRelayFormat(RELAY_FORMAT_OPENAI_RESPONSES, req);
}

/** Serializes an `OpenAIResponsesRequest` to JSON, omitting `undefined` and non-Qwen `thinking_budget`. */
export function serializeOpenAIResponsesRequest(
  req: OpenAIResponsesRequest,
): string {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(req)) {
    if (val === undefined || key === 'reasoningConversion') {
      continue;
    }
    if (key === 'thinking_budget' && !isQwenThinkingBudgetModel(req.model)) {
      continue;
    }
    out[key] = val;
  }
  return JSON.stringify(out);
}

/** Content part inside a Responses `message` or `reasoning` output item. */
export interface ResponsesOutputContentPart {
  type: string;
  text?: string;
  refusal?: string;
  annotations?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

/** Summary part inside a Responses `reasoning` output item. */
export interface ResponsesReasoningSummaryPart {
  type: string;
  text: string;
}

/** Output item inside `OpenAIResponsesResponse.output` (`dto.ResponsesOutput`). */
export interface ResponsesOutput {
  type: string;
  id?: string;
  status?: string;
  role?: string;
  content?: ResponsesOutputContentPart[];
  summary?: ResponsesReasoningSummaryPart[];
  call_id?: string;
  name?: string;
  namespace?: string;
  arguments?: string;
  input?: string;
  action?: Record<string, unknown>;
  server_label?: string;
  output?: unknown;
  error?: {code?: string; message?: string} | unknown;
  approval_request_id?: string;
  quality?: string;
  size?: string;
  result?: string;
  [key: string]: unknown;
}

/**
 * Normalizes a Responses `web_search_call.action` (`NormalizeResponsesWebSearchAction`).
 * Validates `"search"`, `"open_page"`, and `"find"`/`"find_in_page"`.
 */
export function normalizeResponsesWebSearchAction(
  raw: unknown,
): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw new Error('web_search_call.action must be an object');
  }
  let actionType = typeof raw.type === 'string' ? raw.type.trim() : '';
  const query = typeof raw.query === 'string' ? raw.query.trim() : '';
  let queries: string[] | undefined;
  if (Array.isArray(raw.queries)) {
    queries = raw.queries.map((q) => {
      if (typeof q !== 'string' || q.trim() === '') {
        throw new Error('web_search_call.action.queries contains empty query');
      }
      return q.trim();
    });
  }
  if (actionType === '' && (query !== '' || (queries && queries.length > 0))) {
    actionType = 'search';
  }

  if (actionType === 'search') {
    if (query === '' && (!queries || queries.length === 0)) {
      throw new Error(
        'web_search_call search action requires query or queries',
      );
    }
    if (
      raw.sources !== undefined &&
      raw.sources !== null &&
      !Array.isArray(raw.sources)
    ) {
      throw new Error(
        'web_search_call.action.sources must be an array or null',
      );
    }
    return {
      type: 'search',
      ...(query !== '' ? {query} : {}),
      ...(queries && queries.length > 0 ? {queries} : {}),
      ...(raw.sources !== undefined ? {sources: raw.sources} : {}),
    };
  }

  if (actionType === 'open_page') {
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (url === '') {
      throw new Error('web_search_call open_page action requires url');
    }
    return {type: 'open_page', url};
  }

  if (actionType === 'find' || actionType === 'find_in_page') {
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : '';
    if (url === '' || pattern === '') {
      throw new Error(
        'web_search_call find_in_page action requires url and pattern',
      );
    }
    return {type: 'find_in_page', url, pattern};
  }

  throw new Error(`unsupported web_search_call.action.type "${actionType}"`);
}

/** Normalizes a `ResponsesOutput` shape according to `dto.ResponsesOutput.MarshalJSON`. */
export function normalizeResponsesOutputForJson(
  item: ResponsesOutput,
): ResponsesOutput {
  if (item.type === 'custom_tool_call') {
    return {
      type: 'custom_tool_call',
      ...(item.id ? {id: item.id} : {}),
      ...(item.status ? {status: item.status} : {}),
      call_id: item.call_id ?? item.id ?? '',
      name: item.name ?? '',
      ...(item.namespace ? {namespace: item.namespace} : {}),
      input: item.input ?? '',
    };
  }
  if (item.type === 'web_search_call') {
    return {
      type: 'web_search_call',
      id: item.id ?? '',
      ...(item.status ? {status: item.status} : {}),
      ...(item.action ? {action: item.action} : {}),
    };
  }
  if (item.type === 'mcp_call') {
    return {
      type: 'mcp_call',
      id: item.id ?? '',
      name: item.name ?? '',
      server_label: item.server_label ?? '',
      arguments: item.arguments ?? '{}',
      ...(item.status ? {status: item.status} : {}),
      ...(item.output !== undefined ? {output: item.output} : {}),
      ...(item.error !== undefined ? {error: item.error} : {}),
      ...(item.approval_request_id
        ? {approval_request_id: item.approval_request_id}
        : {}),
    };
  }
  if (item.type === 'reasoning') {
    return {
      ...item,
      summary: Array.isArray(item.summary) ? item.summary : [],
    };
  }
  return {...item};
}

/** OpenAI `/v1/responses` non-streaming response DTO (`dto.OpenAIResponsesResponse`). */
export interface OpenAIResponsesResponse {
  id: string;
  object: string;
  created_at: number;
  status?: string;
  error?: unknown;
  incomplete_details?: {reason: string} | null;
  instructions?: unknown;
  max_output_tokens?: number | null;
  model: string;
  output: ResponsesOutput[];
  parallel_tool_calls?: boolean;
  previous_response_id?: string | null;
  reasoning?: OpenAIResponsesReasoning | null;
  store?: boolean;
  temperature?: number | null;
  tool_choice?: unknown;
  tools?: Array<Record<string, unknown>>;
  top_p?: number | null;
  truncation?: unknown;
  usage?: Usage | null;
  user?: unknown;
  metadata?: unknown;
  [key: string]: unknown;
}

/** Tags an `OpenAIResponsesResponse` with `RELAY_FORMAT_OPENAI_RESPONSES`. */
export function createOpenAIResponsesResponse(
  resp: OpenAIResponsesResponse,
): OpenAIResponsesResponse {
  return tagRelayFormat(RELAY_FORMAT_OPENAI_RESPONSES, resp);
}

/** OpenAI `/v1/responses` SSE stream event payload (`dto.ResponsesStreamResponse`). */
export interface ResponsesStreamEvent {
  type: string;
  response?: OpenAIResponsesResponse;
  code?: string;
  message?: string;
  param?: string;
  delta?: string;
  arguments?: string;
  input?: string;
  name?: string;
  text?: string;
  item?: ResponsesOutput;
  sequence_number?: number;
  annotation?: Record<string, unknown>;
  annotation_index?: number;
  obfuscation?: string;
  output_index?: number;
  content_index?: number;
  summary_index?: number;
  item_id?: string;
  part?: {type: string; text?: string; annotations?: unknown[]};
  error?: unknown;
  [key: string]: unknown;
}

/** Tags a `ResponsesStreamEvent` with `RELAY_FORMAT_OPENAI_RESPONSES`. */
export function createResponsesStreamEvent(
  event: ResponsesStreamEvent,
): ResponsesStreamEvent {
  return tagRelayFormat(RELAY_FORMAT_OPENAI_RESPONSES, event);
}

/** Named SSE event wrapper emitted by `ChatToResponsesStreamState` (`event: <type>\ndata: <payload>`). */
export interface ChatToResponsesStreamEvent {
  type: string;
  payload: ResponsesStreamEvent;
}

/** OpenAI `/v1/responses/compact` request DTO (`dto.OpenAIResponsesCompactionRequest`). */
export interface OpenAIResponsesCompactionRequest {
  model: string;
  input?: unknown;
  instructions?: unknown;
  previous_response_id?: string;
  tools?: unknown;
  parallel_tool_calls?: unknown;
  reasoning?: OpenAIResponsesReasoning;
  service_tier?: string;
  prompt_cache_key?: string;
  prompt_cache_options?: unknown;
  prompt_cache_retention?: unknown;
  text?: unknown;
  [key: string]: unknown;
}

/** Tags an `OpenAIResponsesCompactionRequest` with `RELAY_FORMAT_OPENAI_RESPONSES_COMPACTION`. */
export function createResponsesCompactionRequest(
  req: OpenAIResponsesCompactionRequest,
): OpenAIResponsesCompactionRequest {
  return tagRelayFormat(RELAY_FORMAT_OPENAI_RESPONSES_COMPACTION, req);
}

/** OpenAI `/v1/responses/compact` response DTO. */
export interface OpenAIResponsesCompactionResponse {
  id: string;
  object: string;
  created_at: number;
  output: unknown;
  usage?: Usage | null;
  error?: unknown;
}

/** OpenAI `/v1/alpha/search` request DTO. */
export interface AlphaSearchRequest {
  model: string;
  id?: string;
  stream?: boolean;
  rawBody: string;
}

/** Tags an `AlphaSearchRequest` with `RELAY_FORMAT_OPENAI_ALPHA_SEARCH`. */
export function createAlphaSearchRequest(
  req: AlphaSearchRequest,
): AlphaSearchRequest {
  return tagRelayFormat(RELAY_FORMAT_OPENAI_ALPHA_SEARCH, req);
}

/** DeepSeek `/v1/tools/{search,fetch}` request DTO. */
export interface DeepSeekToolsRequest {
  model?: string;
  rawBody: string;
}

/** Tags a `DeepSeekToolsRequest` with `RELAY_FORMAT_DEEPSEEK_TOOLS`. */
export function createDeepSeekToolsRequest(
  req: DeepSeekToolsRequest,
): DeepSeekToolsRequest {
  return tagRelayFormat(RELAY_FORMAT_DEEPSEEK_TOOLS, req);
}

/** Extracts `TokenCountMeta` from an `OpenAIResponsesRequest` (`openai_request.go:GetTokenCountMeta`). */
export function extractOpenAIResponsesTokenCountMeta(
  req: OpenAIResponsesRequest,
): TokenCountMeta {
  const texts: string[] = [];
  const files: FileMeta[] = [];
  let messagesCount = 0;

  if (typeof req.input === 'string') {
    if (req.input !== '') {
      texts.push(req.input);
      messagesCount = 1;
    }
  } else if (Array.isArray(req.input)) {
    for (const rawItem of req.input) {
      if (!isPlainRecord(rawItem)) {
        continue;
      }
      messagesCount += 1;
      const itemType = typeof rawItem.type === 'string' ? rawItem.type : '';
      if (typeof rawItem.name === 'string' && rawItem.name !== '') {
        texts.push(rawItem.name);
      }
      if (itemType === 'function_call') {
        if (typeof rawItem.arguments === 'string') {
          texts.push(rawItem.arguments);
        } else if (rawItem.arguments !== undefined) {
          texts.push(JSON.stringify(rawItem.arguments));
        }
        continue;
      }
      if (itemType === 'custom_tool_call') {
        if (typeof rawItem.input === 'string') {
          texts.push(rawItem.input);
        } else if (rawItem.input !== undefined) {
          texts.push(JSON.stringify(rawItem.input));
        }
        continue;
      }
      if (
        itemType === 'function_call_output' ||
        itemType === 'custom_tool_call_output' ||
        itemType === 'local_shell_call_output'
      ) {
        if (typeof rawItem.output === 'string') {
          texts.push(rawItem.output);
        } else if (Array.isArray(rawItem.output)) {
          for (const part of rawItem.output) {
            if (!isPlainRecord(part)) {
              continue;
            }
            if (typeof part.text === 'string') {
              texts.push(part.text);
            } else if (
              part.type === 'input_image' &&
              typeof part.image_url === 'string'
            ) {
              files.push({
                fileType: FILE_TYPE_IMAGE,
                detail:
                  typeof part.detail === 'string' ? part.detail : undefined,
                source: parseDataUrlOrUrl(part.image_url),
              });
            } else if (
              part.type === 'input_file' &&
              typeof part.file_url === 'string'
            ) {
              files.push({
                fileType: FILE_TYPE_FILE,
                source: parseDataUrlOrUrl(part.file_url),
              });
            }
          }
        } else if (rawItem.output !== undefined) {
          texts.push(JSON.stringify(rawItem.output));
        }
        continue;
      }

      const content = rawItem.content;
      if (typeof content === 'string') {
        texts.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!isPlainRecord(part)) {
            continue;
          }
          if (
            (part.type === 'input_text' ||
              part.type === 'output_text' ||
              part.type === 'text') &&
            typeof part.text === 'string'
          ) {
            texts.push(part.text);
          } else if (part.type === 'input_image') {
            const url =
              typeof part.image_url === 'string'
                ? part.image_url
                : isPlainRecord(part.image_url) &&
                    typeof part.image_url.url === 'string'
                  ? part.image_url.url
                  : '';
            if (url !== '') {
              files.push({
                fileType: FILE_TYPE_IMAGE,
                detail:
                  typeof part.detail === 'string' ? part.detail : undefined,
                source: parseDataUrlOrUrl(url),
              });
            }
          } else if (part.type === 'input_file') {
            const fileRef =
              typeof part.file_url === 'string' && part.file_url !== ''
                ? part.file_url
                : typeof part.file_data === 'string' && part.file_data !== ''
                  ? part.file_data
                  : '';
            if (fileRef !== '') {
              files.push({
                fileType: FILE_TYPE_FILE,
                source: parseDataUrlOrUrl(fileRef),
              });
            }
          }
        }
      }
    }
  }

  if (typeof req.instructions === 'string' && req.instructions !== '') {
    texts.push(req.instructions);
  } else if (req.instructions !== undefined && req.instructions !== null) {
    texts.push(JSON.stringify(req.instructions));
  }

  for (const extraField of [
    req.metadata,
    req.text,
    req.tool_choice,
    req.prompt,
  ]) {
    if (extraField !== undefined && extraField !== null) {
      texts.push(
        typeof extraField === 'string'
          ? extraField
          : JSON.stringify(extraField),
      );
    }
  }

  let toolsCount = 0;
  if (Array.isArray(req.tools)) {
    toolsCount = req.tools.length;
    texts.push(JSON.stringify(req.tools));
  }

  return {
    combineText: texts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount,
    nameCount: 0,
    toolsCount,
    maxTokens: Math.max(0, req.max_output_tokens ?? 0),
    files,
  };
}

/** Extracts `TokenCountMeta` from an `OpenAIResponsesCompactionRequest`. */
export function extractResponsesCompactionTokenCountMeta(
  req: OpenAIResponsesCompactionRequest,
): TokenCountMeta {
  const parts: string[] = [];
  if (req.instructions !== undefined && req.instructions !== null) {
    parts.push(
      typeof req.instructions === 'string'
        ? req.instructions
        : JSON.stringify(req.instructions),
    );
  }
  if (req.input !== undefined && req.input !== null) {
    parts.push(
      typeof req.input === 'string' ? req.input : JSON.stringify(req.input),
    );
  }
  return {
    combineText: parts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount: 0,
    nameCount: 0,
    toolsCount: 0,
    maxTokens: 0,
    files: [],
  };
}

interface BufferedItemEntry {
  outputIndex: number;
  type: string;
  id: string;
  callId: string;
  name: string;
  namespace?: string;
  role: string;
  status: string;
  text: string;
  refusal: string;
  reasoningSummary: string[];
  arguments: string;
  input: string;
  annotations: Array<Record<string, unknown>>;
  rawItem?: ResponsesOutput;
}

/**
 * Buffers streaming OpenAI `/v1/responses` SSE events into a complete `OpenAIResponsesResponse`
 * (`new-api/relaykit/relayconvert/internal/oai_responses:ResponsesBufferedAccumulator`),
 * enabling non-streaming Chat/Claude/Responses clients to use stream-only Responses upstreams (e.g. Codex).
 */
export class ResponsesBufferedAccumulator {
  private responseId = '';
  private model = '';
  private createdAt = 0;
  private status = 'completed';
  private incompleteDetails: {reason: string} | null = null;
  private usage: Usage | null = null;
  private terminalResponse: OpenAIResponsesResponse | null = null;
  private readonly itemsByIndex = new Map<number, BufferedItemEntry>();
  private readonly indexByItemId = new Map<string, number>();
  private nextFallbackIndex = 0;

  private ensureEntry(
    outputIndex?: number,
    itemId?: string,
    defaultType = 'message',
  ): BufferedItemEntry {
    let idx = outputIndex;
    if (idx === undefined && itemId && this.indexByItemId.has(itemId)) {
      idx = this.indexByItemId.get(itemId);
    }
    if (idx === undefined) {
      idx = this.nextFallbackIndex;
      this.nextFallbackIndex += 1;
    } else if (idx >= this.nextFallbackIndex) {
      this.nextFallbackIndex = idx + 1;
    }

    let entry = this.itemsByIndex.get(idx);
    if (!entry) {
      entry = {
        outputIndex: idx,
        type: defaultType,
        id: itemId ?? '',
        callId: '',
        name: '',
        role: 'assistant',
        status: 'completed',
        text: '',
        refusal: '',
        reasoningSummary: [],
        arguments: '',
        input: '',
        annotations: [],
      };
      this.itemsByIndex.set(idx, entry);
    }
    if (itemId && itemId !== '') {
      entry.id = entry.id || itemId;
      this.indexByItemId.set(itemId, idx);
    }
    return entry;
  }

  /** Accepts either a raw `ResponsesStreamEvent` or a `ChatToResponsesStreamEvent` wrapper. */
  observe(
    eventOrWrapped: ResponsesStreamEvent | ChatToResponsesStreamEvent,
  ): void {
    if (
      isPlainRecord(eventOrWrapped) &&
      typeof eventOrWrapped.type === 'string' &&
      isPlainRecord(eventOrWrapped.payload)
    ) {
      this.processEvent(eventOrWrapped.payload as ResponsesStreamEvent);
    } else {
      this.processEvent(eventOrWrapped as ResponsesStreamEvent);
    }
  }

  /** Processes a single `ResponsesStreamEvent` into the buffered accumulator. */
  processEvent(event: ResponsesStreamEvent): void {
    const t = event.type;
    if (event.response) {
      if (event.response.id) {
        this.responseId = event.response.id;
      }
      if (event.response.model) {
        this.model = event.response.model;
      }
      if (event.response.created_at) {
        this.createdAt = Number(event.response.created_at) || this.createdAt;
      }
      if (event.response.status) {
        this.status = String(event.response.status);
      }
      if (event.response.incomplete_details) {
        this.incompleteDetails = event.response.incomplete_details;
      }
      if (event.response.usage) {
        this.usage = event.response.usage;
      }
    }

    if (
      t === 'response.completed' ||
      t === 'response.done' ||
      t === 'response.incomplete'
    ) {
      if (event.response) {
        this.terminalResponse = event.response;
      }
      return;
    }

    if (
      t === 'response.output_item.added' ||
      t === 'response.output_item.done'
    ) {
      const it = event.item;
      if (!it) {
        return;
      }
      const entry = this.ensureEntry(event.output_index, it.id, it.type);
      entry.type = it.type || entry.type;
      entry.id = it.id || entry.id;
      entry.callId = it.call_id || entry.callId;
      entry.name = it.name || entry.name;
      entry.namespace = it.namespace ?? entry.namespace;
      entry.role = it.role || entry.role;
      entry.status = it.status || entry.status;
      if (t === 'response.output_item.done') {
        entry.rawItem = it;
        if (typeof it.arguments === 'string' && entry.arguments === '') {
          entry.arguments = it.arguments;
        }
        if (typeof it.input === 'string' && entry.input === '') {
          entry.input = it.input;
        }
        if (Array.isArray(it.content)) {
          for (const part of it.content) {
            if (
              part?.type === 'output_text' &&
              typeof part.text === 'string' &&
              entry.text === ''
            ) {
              entry.text = part.text;
            }
          }
        }
      }
      return;
    }

    if (t === 'response.output_text.delta' && typeof event.delta === 'string') {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'message',
      );
      entry.text += event.delta;
      return;
    }

    if (t === 'response.output_text.done' && typeof event.text === 'string') {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'message',
      );
      if (entry.text === '') {
        entry.text = event.text;
      }
      return;
    }

    if (t === 'response.output_text.annotation.added' && event.annotation) {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'message',
      );
      entry.annotations.push(event.annotation);
      return;
    }

    if (t === 'response.refusal.delta' && typeof event.delta === 'string') {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'message',
      );
      entry.refusal += event.delta;
      return;
    }

    if (
      (t === 'response.reasoning_summary_text.delta' ||
        t === 'response.reasoning_text.delta') &&
      typeof event.delta === 'string'
    ) {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'reasoning',
      );
      const sumIdx = event.summary_index ?? 0;
      entry.reasoningSummary[sumIdx] =
        (entry.reasoningSummary[sumIdx] ?? '') + event.delta;
      return;
    }

    if (
      t === 'response.function_call_arguments.delta' &&
      typeof event.delta === 'string'
    ) {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'function_call',
      );
      entry.arguments += event.delta;
      return;
    }

    if (
      t === 'response.function_call_arguments.done' &&
      typeof event.arguments === 'string'
    ) {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'function_call',
      );
      if (entry.arguments === '') {
        entry.arguments = event.arguments;
      }
      if (event.name) {
        entry.name = event.name;
      }
      return;
    }

    if (
      t === 'response.custom_tool_call_input.delta' &&
      typeof event.delta === 'string'
    ) {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'custom_tool_call',
      );
      entry.input += event.delta;
      return;
    }

    if (
      t === 'response.custom_tool_call_input.done' &&
      typeof event.input === 'string'
    ) {
      const entry = this.ensureEntry(
        event.output_index,
        event.item_id,
        'custom_tool_call',
      );
      if (entry.input === '') {
        entry.input = event.input;
      }
    }
  }

  /** Synthesizes `ResponsesOutput[]` from buffered stream deltas (`BuildOutput`). */
  buildOutput(): ResponsesOutput[] {
    const ordered = [...this.itemsByIndex.values()].sort(
      (a, b) => a.outputIndex - b.outputIndex,
    );
    const out: ResponsesOutput[] = [];

    for (const entry of ordered) {
      if (entry.type === 'reasoning') {
        const summaries = entry.reasoningSummary
          .filter((s) => typeof s === 'string' && s !== '')
          .map((s) => ({type: 'summary_text', text: s}));
        out.push({
          type: 'reasoning',
          ...(entry.id ? {id: entry.id} : {}),
          status: entry.status,
          summary: summaries,
        });
      } else if (entry.type === 'function_call') {
        out.push({
          type: 'function_call',
          ...(entry.id ? {id: entry.id} : {}),
          status: entry.status,
          call_id: entry.callId || entry.id,
          name: entry.name,
          ...(entry.namespace ? {namespace: entry.namespace} : {}),
          arguments: entry.arguments || '{}',
        });
      } else if (entry.type === 'custom_tool_call') {
        out.push({
          type: 'custom_tool_call',
          ...(entry.id ? {id: entry.id} : {}),
          status: entry.status,
          call_id: entry.callId || entry.id,
          name: entry.name,
          ...(entry.namespace ? {namespace: entry.namespace} : {}),
          input: entry.input,
        });
      } else if (entry.type === 'message') {
        const content: ResponsesOutputContentPart[] = [];
        if (
          entry.text !== '' ||
          entry.annotations.length > 0 ||
          entry.refusal === ''
        ) {
          content.push({
            type: 'output_text',
            text: entry.text,
            ...(entry.annotations.length > 0
              ? {annotations: entry.annotations}
              : {}),
          });
        }
        if (entry.refusal !== '') {
          content.push({type: 'refusal', refusal: entry.refusal});
        }
        out.push({
          type: 'message',
          ...(entry.id ? {id: entry.id} : {}),
          status: entry.status,
          role: entry.role || 'assistant',
          content,
        });
      } else if (entry.rawItem) {
        out.push(entry.rawItem);
      }
    }
    return out;
  }

  /** Supplements or constructs the final `OpenAIResponsesResponse` (`SupplementResponseOutput`). */
  buildResponse(fallbackModel = ''): OpenAIResponsesResponse {
    const synthesizedOutput = this.buildOutput();
    if (this.terminalResponse) {
      const resp: OpenAIResponsesResponse = {
        ...this.terminalResponse,
        id: this.terminalResponse.id || this.responseId || 'resp_buffered',
        object: this.terminalResponse.object || 'response',
        created_at:
          Number(this.terminalResponse.created_at) ||
          this.createdAt ||
          Math.floor(Date.now() / 1000),
        model: this.terminalResponse.model || this.model || fallbackModel,
        output:
          Array.isArray(this.terminalResponse.output) &&
          this.terminalResponse.output.length > 0
            ? this.terminalResponse.output
            : synthesizedOutput,
        usage: this.terminalResponse.usage ?? this.usage,
      };
      return createOpenAIResponsesResponse(resp);
    }

    return createOpenAIResponsesResponse({
      id: this.responseId || 'resp_buffered',
      object: 'response',
      created_at: this.createdAt || Math.floor(Date.now() / 1000),
      status: this.status,
      ...(this.incompleteDetails
        ? {incomplete_details: this.incompleteDetails}
        : {}),
      model: this.model || fallbackModel,
      output: synthesizedOutput,
      usage: this.usage,
    });
  }
}
