import {
  parseDataUrlOrUrl,
  type BillingUsage,
  type ReasoningConversionState,
} from './dto.js';
import {
  FILE_TYPE_FILE,
  FILE_TYPE_IMAGE,
  RELAY_FORMAT_CLAUDE,
  TOKEN_TYPE_TOKENIZER,
  tagRelayFormat,
  type FileMeta,
  type FileSource,
  type TokenCountMeta,
} from './types.js';
import {isPlainRecord} from './util.js';

/** Source object inside an Anthropic `image` or `document` content block (`dto.ClaudeMessageSource`). */
export interface ClaudeMessageSource {
  type: string;
  media_type?: string;
  data?: unknown;
  url?: string;
}

/** Converts a `ClaudeMessageSource` into a `FileSource` if representable. */
export function claudeSourceToFileSource(
  source: ClaudeMessageSource | Record<string, unknown> | undefined,
): FileSource | undefined {
  if (!source) {
    return undefined;
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url) {
    return parseDataUrlOrUrl(source.url);
  }
  if (source.type === 'base64' && typeof source.data === 'string') {
    return {
      base64Data: source.data,
      mimeType: typeof source.media_type === 'string' ? source.media_type : '',
    };
  }
  return undefined;
}

/** Anthropic content block, SSE `content_block`, or SSE `delta` (`dto.ClaudeMediaMessage`). */
export interface ClaudeMediaMessage {
  type?: string;
  text?: string;
  model?: string;
  source?: ClaudeMessageSource;
  usage?: ClaudeUsage;
  stop_reason?: string | null;
  stop_sequence?: string | null;
  partial_json?: string;
  role?: string;
  thinking?: string;
  data?: string;
  signature?: string;
  delta?: string;
  cache_control?: unknown;
  citations?: unknown;
  citation?: unknown;
  caller?: unknown;
  server_name?: string;
  is_error?: boolean;
  error_code?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  tool_use_id?: string;
  [key: string]: unknown;
}

/** Single message inside an Anthropic `ClaudeRequest.messages` array. */
export interface ClaudeMessage {
  role: string;
  content: string | ClaudeMediaMessage[];
  output_config?: unknown;
  [key: string]: unknown;
}

/** Anthropic `tool_choice` object (`auto`, `any`, `none`, or `tool`). */
export interface ClaudeToolChoice {
  type: string;
  name?: string;
  disable_parallel_tool_use?: boolean;
  [key: string]: unknown;
}

/** Anthropic `thinking` configuration preserving unknown extra keys (`block_binding`, etc.). */
export interface ClaudeThinking {
  type?: string;
  budget_tokens?: number;
  display?: string;
  block_binding?: unknown;
  [key: string]: unknown;
}

/** Anthropic `/v1/messages` request DTO (`new-api/relaykit/dto/claude.go:ClaudeRequest`). */
export interface ClaudeRequest {
  model: string;
  prompt?: string;
  system?: string | ClaudeMediaMessage[];
  messages?: ClaudeMessage[];
  cache_control?: unknown;
  inference_geo?: string;
  max_tokens?: number;
  max_tokens_to_sample?: number;
  stop_sequences?: string[];
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: ClaudeToolChoice | Record<string, unknown>;
  thinking?: ClaudeThinking;
  safeguards?: unknown;
  context_management?: unknown;
  output_config?: Record<string, unknown> | unknown;
  output_format?: unknown;
  container?: unknown;
  mcp_servers?: unknown;
  metadata?: unknown;
  chat_template_kwargs?: unknown;
  speed?: unknown;
  service_tier?: string;
  reasoningConversion?: ReasoningConversionState;
  [key: string]: unknown;
}

/** Tags a `ClaudeRequest` with `RELAY_FORMAT_CLAUDE`. */
export function createClaudeRequest(req: ClaudeRequest): ClaudeRequest {
  return tagRelayFormat(RELAY_FORMAT_CLAUDE, req);
}

/** Serializes a `ClaudeRequest` to JSON while omitting `undefined` and internal `reasoningConversion`. */
export function serializeClaudeRequest(req: ClaudeRequest): string {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(req)) {
    if (val === undefined || key === 'reasoningConversion') {
      continue;
    }
    if (key === 'prompt' && val === '') {
      continue;
    }
    out[key] = val;
  }
  return JSON.stringify(out);
}

/** Anthropic cache creation breakdown (`5m` vs `1h` ephemeral TTLs). */
export interface ClaudeCacheCreationBreakdown {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

/** Anthropic server-side hosted tool request counters (`server_tool_use`). */
export interface ClaudeServerToolUse {
  web_search_requests?: number;
  web_fetch_requests?: number;
  code_execution_requests?: number;
  tool_search_requests?: number;
}

/** Anthropic `usage` object in non-streaming responses and `message_start` / `message_delta` events. */
export interface ClaudeUsage {
  input_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens: number;
  cache_creation?: ClaudeCacheCreationBreakdown;
  claude_cache_creation_5_m_tokens?: number;
  claude_cache_creation_1_h_tokens?: number;
  server_tool_use?: ClaudeServerToolUse;
  billing_usage?: BillingUsage;
  [key: string]: unknown;
}

/**
 * Anthropic Messages response and SSE stream event DTO (`new-api/relaykit/dto/claude.go:ClaudeResponse`).
 * Covers both `"message"` responses and `"message_start"` / `"content_block_*"` / `"message_delta"` / `"message_stop"` events.
 */
export interface ClaudeResponse {
  id?: string;
  type: string;
  role?: string;
  content?: ClaudeMediaMessage[];
  completion?: string;
  stop_reason?: string | null;
  stop_sequence?: string | null;
  model?: string;
  error?: unknown;
  usage?: ClaudeUsage;
  index?: number;
  content_block?: ClaudeMediaMessage;
  delta?: ClaudeMediaMessage;
  message?: ClaudeMediaMessage & {
    id?: string;
    type?: string;
    role?: string;
    content?: ClaudeMediaMessage[];
    model?: string;
    stop_reason?: string | null;
    stop_sequence?: string | null;
    usage?: ClaudeUsage;
  };
  [key: string]: unknown;
}

/** Tags a `ClaudeResponse` (sync or stream event) with `RELAY_FORMAT_CLAUDE`. */
export function createClaudeResponse(resp: ClaudeResponse): ClaudeResponse {
  return tagRelayFormat(RELAY_FORMAT_CLAUDE, resp);
}

/** Extracts `TokenCountMeta` from a `ClaudeRequest` (`dto/claude.go:GetTokenCountMeta`). */
export function extractClaudeTokenCountMeta(
  req: ClaudeRequest,
): TokenCountMeta {
  const texts: string[] = [];
  const files: FileMeta[] = [];
  let messagesCount = 0;
  let toolsCount = 0;

  if (typeof req.system === 'string' && req.system !== '') {
    texts.push(req.system);
  } else if (Array.isArray(req.system)) {
    for (const block of req.system) {
      if (!block || typeof block !== 'object') {
        continue;
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      } else if (block.type === 'image') {
        const src = claudeSourceToFileSource(block.source);
        if (src) {
          files.push({fileType: FILE_TYPE_IMAGE, source: src});
        }
      }
    }
  }

  if (Array.isArray(req.messages)) {
    for (const msg of req.messages) {
      if (!msg || typeof msg !== 'object') {
        continue;
      }
      messagesCount += 1;
      if (typeof msg.role === 'string' && msg.role !== '') {
        texts.push(msg.role);
      }
      if (typeof msg.content === 'string') {
        if (msg.content !== '') {
          texts.push(msg.content);
        }
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') {
            continue;
          }
          if (block.type === 'text' && typeof block.text === 'string') {
            texts.push(block.text);
          } else if (block.type === 'image') {
            const src = claudeSourceToFileSource(block.source);
            if (src) {
              files.push({fileType: FILE_TYPE_IMAGE, source: src});
            }
          } else if (block.type === 'document') {
            if (
              block.source?.type === 'text' &&
              typeof block.source.data === 'string'
            ) {
              texts.push(block.source.data);
            } else {
              const src = claudeSourceToFileSource(block.source);
              if (src) {
                files.push({fileType: FILE_TYPE_FILE, source: src});
              }
            }
          } else if (block.type === 'tool_use') {
            if (typeof block.name === 'string' && block.name !== '') {
              texts.push(block.name);
            }
            if (block.input !== undefined) {
              texts.push(JSON.stringify(block.input));
            }
          } else if (block.type === 'tool_result') {
            if (typeof block.content === 'string') {
              texts.push(block.content);
            } else if (Array.isArray(block.content)) {
              for (const sub of block.content) {
                if (isPlainRecord(sub)) {
                  const subBlock = sub as ClaudeMediaMessage;
                  const src = claudeSourceToFileSource(subBlock.source);
                  if (src) {
                    files.push({
                      fileType:
                        subBlock.type === 'image'
                          ? FILE_TYPE_IMAGE
                          : FILE_TYPE_FILE,
                      source: src,
                    });
                  } else if (
                    subBlock.type === 'text' &&
                    typeof subBlock.text === 'string'
                  ) {
                    texts.push(subBlock.text);
                  } else {
                    texts.push(JSON.stringify(sub));
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (Array.isArray(req.tools)) {
    for (const rawTool of req.tools) {
      if (!isPlainRecord(rawTool)) {
        continue;
      }
      toolsCount += 1;
      if (typeof rawTool.name === 'string' && rawTool.name !== '') {
        texts.push(rawTool.name);
      }
      if (
        typeof rawTool.description === 'string' &&
        rawTool.description !== ''
      ) {
        texts.push(rawTool.description);
      }
      if (rawTool.input_schema !== undefined) {
        texts.push(JSON.stringify(rawTool.input_schema));
      } else if (rawTool.user_location !== undefined) {
        texts.push(JSON.stringify(rawTool.user_location));
      }
    }
  }

  return {
    combineText: texts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount,
    nameCount: 0,
    toolsCount,
    maxTokens: Math.max(req.max_tokens ?? 0, req.max_tokens_to_sample ?? 0, 0),
    files,
  };
}
