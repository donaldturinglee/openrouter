/** All 14 canonical `RelayFormat` values (`new-api/relaykit/types/relay_format.go`). */
export const RELAY_FORMAT_OPENAI = 'openai';
export const RELAY_FORMAT_CLAUDE = 'claude';
export const RELAY_FORMAT_GEMINI = 'gemini';
export const RELAY_FORMAT_OPENAI_RESPONSES = 'openai_responses';
export const RELAY_FORMAT_OPENAI_RESPONSES_COMPACTION =
  'openai_responses_compaction';
export const RELAY_FORMAT_OPENAI_ALPHA_SEARCH = 'openai_alpha_search';
export const RELAY_FORMAT_DEEPSEEK_TOOLS = 'deepseek_tools';
export const RELAY_FORMAT_OPENAI_AUDIO = 'openai_audio';
export const RELAY_FORMAT_OPENAI_IMAGE = 'openai_image';
export const RELAY_FORMAT_OPENAI_REALTIME = 'openai_realtime';
export const RELAY_FORMAT_RERANK = 'rerank';
export const RELAY_FORMAT_EMBEDDING = 'embedding';
export const RELAY_FORMAT_TASK = 'task';
export const RELAY_FORMAT_MJ_PROXY = 'mj_proxy';

/** Tuple of all 14 canonical `RelayFormat` values. */
export const RELAY_FORMATS = [
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  RELAY_FORMAT_OPENAI_RESPONSES_COMPACTION,
  RELAY_FORMAT_OPENAI_ALPHA_SEARCH,
  RELAY_FORMAT_DEEPSEEK_TOOLS,
  RELAY_FORMAT_OPENAI_AUDIO,
  RELAY_FORMAT_OPENAI_IMAGE,
  RELAY_FORMAT_OPENAI_REALTIME,
  RELAY_FORMAT_RERANK,
  RELAY_FORMAT_EMBEDDING,
  RELAY_FORMAT_TASK,
  RELAY_FORMAT_MJ_PROXY,
] as const;

/** Union of all canonical `RelayFormat` identifiers. */
export type RelayFormat = (typeof RELAY_FORMATS)[number];

/** Non-enumerable symbol used to tag parsed protocol DTOs with their exact `RelayFormat`. */
export const RELAY_FORMAT_TAG: unique symbol = Symbol('relaykit.relayFormat');

/** Attaches a non-enumerable `RELAY_FORMAT_TAG` to a request or response object. */
export function tagRelayFormat<T extends object>(
  format: RelayFormat,
  target: T,
): T {
  Object.defineProperty(target, RELAY_FORMAT_TAG, {
    value: format,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return target;
}

/** Reads an attached `RELAY_FORMAT_TAG` from an object if present. */
export function getTaggedRelayFormat(value: unknown): RelayFormat | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const tagged = (value as {[RELAY_FORMAT_TAG]?: unknown})[RELAY_FORMAT_TAG];
  return typeof tagged === 'string' ? (tagged as RelayFormat) : undefined;
}

/** All 12 canonical `EndpointType` values (`new-api/relaykit/types/endpoint_type.go`). */
export const ENDPOINT_TYPE_OPENAI = 'openai';
export const ENDPOINT_TYPE_OPENAI_RESPONSE = 'openai-response';
export const ENDPOINT_TYPE_OPENAI_RESPONSE_COMPACT = 'openai-response-compact';
export const ENDPOINT_TYPE_OPENAI_ALPHA_SEARCH = 'openai-alpha-search';
export const ENDPOINT_TYPE_DEEPSEEK_TOOLS_SEARCH = 'deepseek-tools-search';
export const ENDPOINT_TYPE_DEEPSEEK_TOOLS_FETCH = 'deepseek-tools-fetch';
export const ENDPOINT_TYPE_ANTHROPIC = 'anthropic';
export const ENDPOINT_TYPE_GEMINI = 'gemini';
export const ENDPOINT_TYPE_JINA_RERANK = 'jina-rerank';
export const ENDPOINT_TYPE_IMAGE_GENERATION = 'image-generation';
export const ENDPOINT_TYPE_EMBEDDINGS = 'embeddings';
export const ENDPOINT_TYPE_OPENAI_VIDEO = 'openai-video';

/** Tuple of all 12 canonical `EndpointType` values. */
export const ENDPOINT_TYPES = [
  ENDPOINT_TYPE_OPENAI,
  ENDPOINT_TYPE_OPENAI_RESPONSE,
  ENDPOINT_TYPE_OPENAI_RESPONSE_COMPACT,
  ENDPOINT_TYPE_OPENAI_ALPHA_SEARCH,
  ENDPOINT_TYPE_DEEPSEEK_TOOLS_SEARCH,
  ENDPOINT_TYPE_DEEPSEEK_TOOLS_FETCH,
  ENDPOINT_TYPE_ANTHROPIC,
  ENDPOINT_TYPE_GEMINI,
  ENDPOINT_TYPE_JINA_RERANK,
  ENDPOINT_TYPE_IMAGE_GENERATION,
  ENDPOINT_TYPE_EMBEDDINGS,
  ENDPOINT_TYPE_OPENAI_VIDEO,
] as const;

/** Union of all canonical `EndpointType` identifiers. */
export type EndpointType = (typeof ENDPOINT_TYPES)[number];

/** Standard OpenAI finish reasons (`new-api/relaykit/types/endpoint_type.go`). */
export const FINISH_REASON_STOP = 'stop';
export const FINISH_REASON_TOOL_CALLS = 'tool_calls';
export const FINISH_REASON_LENGTH = 'length';
export const FINISH_REASON_FUNCTION_CALL = 'function_call';
export const FINISH_REASON_CONTENT_FILTER = 'content_filter';

/** Token counting mode (`new-api/relaykit/types/token_count.go`). */
export const TOKEN_TYPE_TOKENIZER = 'tokenizer';
export const TOKEN_TYPE_TEXT_NUMBER = 'text_number';

/** Union of token counting modes. */
export type TokenType =
  typeof TOKEN_TYPE_TOKENIZER | typeof TOKEN_TYPE_TEXT_NUMBER;

/** Media attachment categories used by host token counting. */
export const FILE_TYPE_IMAGE = 'image';
export const FILE_TYPE_AUDIO = 'audio';
export const FILE_TYPE_VIDEO = 'video';
export const FILE_TYPE_FILE = 'file';

/** Union of media attachment categories. */
export type FileType =
  | typeof FILE_TYPE_IMAGE
  | typeof FILE_TYPE_AUDIO
  | typeof FILE_TYPE_VIDEO
  | typeof FILE_TYPE_FILE
  | '';

/** Source descriptor for an inline base64 or remote URL media attachment. */
export interface FileSource {
  readonly url?: string;
  readonly base64Data?: string;
  readonly mimeType?: string;
}

/** Returns true when `source` points to a remote URL without inline base64 bytes. */
export function isUrlFileSource(source: FileSource): boolean {
  return Boolean(source.url && !source.base64Data);
}

/** Per-attachment metadata extracted from a request DTO for host token counting. */
export interface FileMeta {
  fileType: FileType;
  detail?: string;
  source?: FileSource;
}

/** Protocol-extracted metadata passed from `relaykit` DTOs to host `CountRequestToken`. */
export interface TokenCountMeta {
  combineText: string;
  tokenType: TokenType;
  messagesCount: number;
  nameCount: number;
  toolsCount: number;
  maxTokens: number;
  files: FileMeta[];
  imagePriceRatio?: number;
  billingRatios?: Record<string, number>;
}

/** Severity level of a protocol conversion diagnostic (`new-api/relaykit/types/conversion.go`). */
export const CONVERSION_DIAGNOSTIC_WARNING = 'warning';
export const CONVERSION_DIAGNOSTIC_ERROR = 'error';

/** Union of diagnostic severities. */
export type ConversionDiagnosticSeverity =
  typeof CONVERSION_DIAGNOSTIC_WARNING | typeof CONVERSION_DIAGNOSTIC_ERROR;

/** Tool and protocol conversion loss policies (`new-api/relaykit/types/conversion.go`). */
export const TOOL_LOSS_POLICY_ALLOW = 'allow';
export const TOOL_LOSS_POLICY_SAFE = 'safe';
export const TOOL_LOSS_POLICY_STRICT = 'strict';

/** Canonical `ToolLossPolicy` values (`allow` | `safe` | `strict`). */
export type ToolLossPolicy =
  | typeof TOOL_LOSS_POLICY_ALLOW
  | typeof TOOL_LOSS_POLICY_SAFE
  | typeof TOOL_LOSS_POLICY_STRICT;

/** Alias matching `new-api`'s `ConversionLossPolicy` type name. */
export type ConversionLossPolicy = ToolLossPolicy;

/** Structured diagnostic describing semantic or presentation loss during protocol conversion. */
export interface ConversionDiagnostic {
  readonly code: string;
  readonly path?: string;
  readonly field?: string;
  readonly message: string;
  readonly severity?: ConversionDiagnosticSeverity;
  readonly from?: RelayFormat;
  readonly to?: RelayFormat;
}

/** Error thrown on the request phase when `ToolLossPolicy` rejects semantic or presentation loss. */
export class ConversionLossError extends Error {
  readonly diagnostics: ConversionDiagnostic[];

  constructor(diagnostics: readonly ConversionDiagnostic[]) {
    const copied = [...diagnostics];
    let msg = 'conversion would lose protocol semantics';
    if (copied.length > 0) {
      const parts = copied.map((diag) => {
        const text = diag.message || diag.code;
        const loc = diag.path || diag.field || '';
        return loc !== '' ? `${loc}: ${text}` : text;
      });
      msg = `conversion would lose protocol semantics: ${parts.join('; ')}`;
    }
    super(msg);
    this.name = 'ConversionLossError';
    this.diagnostics = copied;
  }
}

/** Normalizes raw or legacy loss policy strings to canonical `ToolLossPolicy`. */
export function normalizeToolLossPolicy(
  policy: string | undefined,
): ToolLossPolicy {
  switch ((policy ?? '').trim().toLowerCase()) {
    case 'safe':
    case 'error':
    case 'reject':
      return TOOL_LOSS_POLICY_SAFE;
    case 'strict':
      return TOOL_LOSS_POLICY_STRICT;
    default:
      return TOOL_LOSS_POLICY_ALLOW;
  }
}

/**
 * Evaluates request-phase diagnostics against `policy` (`types.RejectConversionLoss`).
 * Returns `ConversionLossError` when rejected, or `null` when allowed.
 */
export function rejectConversionLoss(
  policy: ToolLossPolicy | string | undefined,
  diagnostics: readonly ConversionDiagnostic[],
): ConversionLossError | null {
  const effective = normalizeToolLossPolicy(policy);
  if (effective === TOOL_LOSS_POLICY_ALLOW || diagnostics.length === 0) {
    return null;
  }
  const rejected = diagnostics.filter(
    (diag) =>
      effective === TOOL_LOSS_POLICY_STRICT ||
      diag.severity === CONVERSION_DIAGNOSTIC_ERROR,
  );
  if (rejected.length === 0) {
    return null;
  }
  return new ConversionLossError(rejected);
}

/** Canonical relay error codes (`new-api/relaykit/types/error.go`). */
export const ERROR_CODE_BAD_RESPONSE_STATUS_CODE = 'bad_response_status_code';
export const ERROR_CODE_BAD_RESPONSE_BODY = 'bad_response_body';
export const ERROR_CODE_DO_REQUEST_FAILED = 'do_request_failed';
export const ERROR_CODE_GET_CHANNEL_FAILED = 'get_channel_failed';
export const ERROR_CODE_INVALID_REQUEST = 'invalid_request';
export const ERROR_CODE_INVALID_API_TYPE = 'invalid_api_type';
export const ERROR_CODE_CONVERT_REQUEST_FAILED = 'convert_request_failed';
export const ERROR_CODE_ACCESS_DENIED = 'access_denied';
export const ERROR_CODE_API_NOT_IMPLEMENTED = 'api_not_implemented';
export const ERROR_CODE_CHANNEL_NO_AVAILABLE_KEY = 'channel:no_available_key';
export const ERROR_CODE_CHANNEL_PARAM_OVERRIDE_INVALID =
  'channel:param_override_invalid';
export const ERROR_CODE_CHANNEL_HEADER_OVERRIDE_INVALID =
  'channel:header_override_invalid';
export const ERROR_CODE_CHANNEL_MODEL_MAPPED_ERROR =
  'channel:model_mapped_error';
export const ERROR_CODE_CHANNEL_AWS_CLIENT_ERROR = 'channel:aws_client_error';
export const ERROR_CODE_CHANNEL_INVALID_KEY = 'channel:invalid_key';
export const ERROR_CODE_CHANNEL_RESPONSE_TIME_EXCEEDED =
  'channel:response_time_exceeded';
export const ERROR_CODE_MODEL_PRICE_ERROR = 'model_price_error';
export const ERROR_CODE_INSUFFICIENT_USER_QUOTA = 'insufficient_user_quota';
export const ERROR_CODE_PRE_CONSUME_TOKEN_QUOTA_FAILED =
  'pre_consume_token_quota_failed';
export const ERROR_CODE_UPDATE_DATA_ERROR = 'update_data_error';
export const ERROR_CODE_QUERY_DATA_ERROR = 'query_data_error';
export const ERROR_CODE_COUNT_TOKEN_FAILED = 'count_token_failed';
export const ERROR_CODE_VIOLATION_FEE_GROK_CSAM = 'violation_fee.grok.csam';

/** Relay error code identifier. */
export type ErrorCode = string;

/** OpenAI-compatible JSON error payload. */
export interface OpenAIErrorPayload {
  message: string;
  type: string;
  param?: string;
  code?: string | number;
}

/** Anthropic Messages JSON error payload. */
export interface ClaudeErrorPayload {
  type: string;
  message: string;
}

/** Anthropic Messages top-level error envelope (`{ type: "error", error: { type, message } }`). */
export interface ClaudeErrorEnvelope {
  type: 'error';
  error: ClaudeErrorPayload;
}

/** Per-channel context attached to upstream errors for masking and auto-ban checks. */
export interface ChannelErrorContext {
  readonly channelId: number;
  readonly channelType: number;
  readonly channelName: string;
  readonly autoBan: boolean;
  readonly usingKey: string;
}

/** Construction options for `NewApiError`. */
export interface NewApiErrorOptions {
  statusCode?: number;
  errorType?: string;
  errorCode?: ErrorCode;
  param?: string;
  skipRetry?: boolean;
  localError?: boolean;
  recordErrorLog?: boolean;
}

/**
 * Host-independent structured relay error (`new-api/relaykit/types/error.go`),
 * carrying status code, source classification (`channel` / `local` / `upstream`),
 * `skipRetry` flag, and secret-masking helpers.
 */
export class NewApiError extends Error {
  statusCode: number;
  errorType: string;
  errorCode: ErrorCode;
  param: string;
  skipRetry: boolean;
  localError: boolean;
  recordErrorLog: boolean;

  constructor(message: string, options: NewApiErrorOptions = {}) {
    super(message);
    this.name = 'NewApiError';
    this.statusCode = options.statusCode ?? 500;
    this.errorType = options.errorType ?? 'new_api_error';
    this.errorCode = options.errorCode ?? ERROR_CODE_DO_REQUEST_FAILED;
    this.param = options.param ?? '';
    this.skipRetry = options.skipRetry ?? false;
    this.localError = options.localError ?? false;
    this.recordErrorLog = options.recordErrorLog ?? true;
  }

  static fromOpenAIError(
    payload: OpenAIErrorPayload,
    statusCode: number,
    options: Omit<
      NewApiErrorOptions,
      'statusCode' | 'errorType' | 'errorCode' | 'param'
    > = {},
  ): NewApiError {
    return new NewApiError(payload.message || `HTTP ${statusCode}`, {
      statusCode,
      errorType: payload.type || 'upstream_error',
      errorCode:
        payload.code !== undefined && payload.code !== null
          ? String(payload.code)
          : ERROR_CODE_BAD_RESPONSE_STATUS_CODE,
      param: payload.param ?? '',
      ...options,
    });
  }

  isChannelError(): boolean {
    return this.errorCode.startsWith('channel:');
  }

  isSkipRetry(): boolean {
    return this.skipRetry;
  }

  isRecordErrorLog(): boolean {
    return this.recordErrorLog;
  }

  errorSource(): 'channel' | 'local' | 'upstream' {
    if (this.isChannelError()) {
      return 'channel';
    }
    if (this.localError) {
      return 'local';
    }
    return 'upstream';
  }

  toOpenAIError(): OpenAIErrorPayload {
    return {
      message: this.message,
      type: this.errorType || 'new_api_error',
      param: this.param ?? '',
      code: this.errorCode ?? '',
    };
  }

  toClaudeError(secretsAndUrls: readonly string[] = []): ClaudeErrorPayload {
    const maskedMessage =
      this.errorCode === ERROR_CODE_COUNT_TOKEN_FAILED
        ? this.message
        : this.maskSensitiveError(secretsAndUrls);
    const claudeType =
      this.errorType && this.errorType !== 'new_api_error'
        ? this.errorType
        : String(this.errorCode || 'api_error');
    return {
      type: claudeType,
      message: maskedMessage,
    };
  }

  toClaudeErrorEnvelope(
    secretsAndUrls: readonly string[] = [],
  ): ClaudeErrorEnvelope {
    return {
      type: 'error',
      error: this.toClaudeError(secretsAndUrls),
    };
  }

  maskSensitiveError(secretsAndUrls: readonly string[] = []): string {
    let out = this.message || `bad response status code ${this.statusCode}`;
    for (const raw of secretsAndUrls) {
      const token = raw?.trim();
      if (!token) {
        continue;
      }
      out = out.split(token).join('[REDACTED]');
    }
    // Redact any accidental sk-... tokens
    out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***');
    return out;
  }

  maskSensitiveErrorWithStatusCode(
    secretsAndUrls: readonly string[] = [],
  ): string {
    const masked = this.maskSensitiveError(secretsAndUrls);
    if (masked.includes(String(this.statusCode))) {
      return masked;
    }
    return `[status ${this.statusCode}] ${masked}`;
  }
}
