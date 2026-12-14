import type {Request, Response} from 'express';
import {
  type ClaudeConvertInfo,
  type ConvMeta,
  type ConvOptions,
  type EmbeddingRequest,
  type GeneralOpenAIRequest,
  type NewApiError,
  type ReasoningConversionState,
  type RelayFormat,
  type RerankRequest,
  type ResponsesToolState,
  type Usage,
} from '@openrouter/relaykit';

import type {SelectedChannelState} from '../../../framework/web/distribute_middleware.js';
import {PriceData} from '../../billing_service/domain/price_data.js';
import type {QuotaClamp} from '../../billing_service/domain/quota_math.js';
import type {
  BillingRelayContext,
  BillingSession,
  BillingSourceKind,
} from '../../billing_service/service/billing_session.js';
import type {TieredBillingSnapshot} from '../../billing_service/service/tiered_expr_runtime.js';
import {
  BUILTIN_TOOL_FILE_SEARCH,
  BUILTIN_TOOL_WEB_SEARCH,
  isBillableCustomClientTool,
  type ToolPriceIndex,
} from '../../billing_service/service/tool_pricing.js';
import {
  ChannelType,
  type ChannelOtherSettingsJson,
  type ChannelSettingsJson,
} from '../../channel_service/domain/channel.js';
import type {UserSettingJson} from '../../user_service/domain/user.js';
import type {RelayModeValue} from '../domain/relay_mode.js';

/** Canonical `StreamEndReason` values (`new-api/relay/common/stream_status.go`). */
export const StreamEndReason = {
  None: '',
  Done: 'done',
  Eof: 'eof',
  HandlerStop: 'handler_stop',
  Timeout: 'timeout',
  ClientGone: 'client_gone',
  ScannerError: 'scanner_error',
  PingFail: 'ping_fail',
  Panic: 'panic',
} as const;

export type StreamEndReasonValue =
  (typeof StreamEndReason)[keyof typeof StreamEndReason];

export type StreamResponseOutcome =
  '' | 'completed' | 'failed' | 'incomplete' | 'cancelled';

export interface StreamStatus {
  endReason: StreamEndReasonValue;
  responseOutcome: StreamResponseOutcome;
  endError?: string;
  errors: string[];
}

export function isNormalStreamEnd(reason: StreamEndReasonValue): boolean {
  return (
    reason === StreamEndReason.Done ||
    reason === StreamEndReason.Eof ||
    reason === StreamEndReason.HandlerStop
  );
}

/** Equivalents of `new-api` `StreamStatus.ResponseFailed()` (`ROADMAP.md:357`). */
export function isStreamResponseFailed(
  status: StreamStatus | null | undefined,
): boolean {
  if (!status) {
    return false;
  }
  return (
    !isNormalStreamEnd(status.endReason) ||
    status.errors.length > 0 ||
    status.responseOutcome === 'failed' ||
    status.responseOutcome === 'incomplete' ||
    status.responseOutcome === 'cancelled'
  );
}

export function serializeStreamStatusForLog(
  status: StreamStatus,
): Record<string, unknown> {
  const normal =
    isNormalStreamEnd(status.endReason) && status.errors.length === 0;
  const out: Record<string, unknown> = {
    status: normal ? 'ok' : 'error',
    end_reason: status.endReason || 'unknown',
  };
  if (status.responseOutcome) {
    out.response_status = status.responseOutcome;
  }
  if (status.endError) {
    out.end_error = status.endError;
  }
  if (status.errors.length > 0) {
    out.error_count = status.errors.length;
    out.errors = status.errors;
  }
  return out;
}

const STREAM_OPTIONS_SUPPORTED_CHANNEL_TYPES = new Set<number>([
  ChannelType.OpenAI,
  ChannelType.Azure,
  ChannelType.Anthropic,
  ChannelType.Gemini,
  ChannelType.DeepSeek,
  ChannelType.Moonshot,
  ChannelType.VolcEngine,
  ChannelType.Ali,
  ChannelType.ZhipuV4,
  ChannelType.SiliconFlow,
  ChannelType.Xai,
]);

/** Per-attempt channel snapshot rebuilt on every retry (`new-api/relay/common/relay_info.go:ChannelMeta`). */
export interface ChannelMeta {
  channelType: number;
  channelId: number;
  channelName: string;
  channelIsMultiKey: boolean;
  channelMultiKeyIndex: number;
  channelBaseUrl: string;
  apiVersion: string;
  other: string;
  apiKey: string;
  organization: string;
  channelCreateTime: number;
  autoBan: boolean;
  statusCodeMappingRaw: string;
  paramOverride: Record<string, unknown> | null;
  headersOverride: Record<string, unknown> | null;
  channelSetting: ChannelSettingsJson;
  channelOtherSettings: ChannelOtherSettingsJson;
  upstreamModelName: string;
  isModelMapped: boolean;
  supportStreamOptions: boolean;
}

function parseOptionalJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '{}') {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Invalid override JSON is validated explicitly when applied
  }
  return null;
}

export interface ResponseModelInfo {
  requested_model: string;
  upstream_model: string;
  returned_model: string;
}

/**
 * Request-level relay execution state (`new-api/relay/common/relay_info.go:RelayInfo`).
 * Implements `@openrouter/relaykit`'s `ConvMeta` contract while separating request-scoped state
 * from per-attempt `channelMeta` (rebuilt on each retry).
 */
export class RelayInfo implements ConvMeta, BillingRelayContext {
  requestId = '';
  userId = 0;
  username = '';
  userEmail = '';
  userSetting: UserSettingJson = {};
  userQuota = 0;
  userGroup = 'default';
  usingGroup = 'default';
  recordIpLog = false;
  clientIp = '';
  tokenId = 0;
  tokenKey = '';
  tokenName = '';
  tokenGroup = '';
  tokenUnlimited = false;
  tokenRemainQuota = 0;
  isPlayground = false;
  isChannelTest = false;
  forcePreConsume = false;
  isImageRequest = false;
  imageRequestCount = 0;
  settledImageCount: number | null = null;
  clientRequestedImageStream = false;
  outboundContentTypeOverride: string | null = null;

  relayMode: RelayModeValue;
  relayFormat: RelayFormat;
  requestUrlPath: string;
  requestPathname: string;
  requestQueryApiVersion?: string;
  originModelName: string;
  billingModelName = '';
  isStream = false;
  shouldIncludeUsage = true;
  disablePing = false;
  isClaudeBetaQuery = false;

  // Phase 4 two-phase billing, pricing, and saturation state
  finalPreConsumedQuota = 0;
  billingSource: BillingSourceKind | '' = '';
  subscriptionId = 0;
  subscriptionPreConsumed = 0;
  subscriptionPostDelta = 0;
  subscriptionAmountTotal = 0;
  subscriptionAmountUsedAfterPreConsume = 0;
  subscriptionPlanId = 0;
  subscriptionPlanTitle = '';
  priceData: PriceData = new PriceData();
  tieredSnapshot: TieredBillingSnapshot | null = null;
  quotaClamp: QuotaClamp | null = null;
  billing: BillingSession | null = null;
  builtInToolCounts: Record<string, number> = {};
  activeToolPriceIndex: ToolPriceIndex | null = null;

  startTimeMs: number;
  firstResponseTimeMs: number;
  private isFirstResponse = true;

  retryIndex = 0;
  usedChannelIds: string[] = [];
  estimatePromptTokens = 0;
  localCountTokens = false;
  isSystemPromptOverwritten = false;

  // Per-attempt fields reset by `initChannelMeta`
  channelMeta: ChannelMeta | null = null;
  attemptAbortController: AbortController = new AbortController();
  earlyKeepAlive: {stop(): Promise<void>} | null = null;
  responseModel: ResponseModelInfo | null = null;
  streamStatus: StreamStatus | null = null;
  sendResponseCount = 0;
  receivedResponseCount = 0;
  reasoningEffort = '';
  reasoningConversion?: ReasoningConversionState;
  claudeConvertInfo?: ClaudeConvertInfo;
  responsesTools?: ResponsesToolState;
  requestConversionChain: RelayFormat[] = [];
  private options: ConvOptions = {};
  lastError: NewApiError | null = null;
  runtimeHeadersOverride: Record<string, string> | null = null;
  useRuntimeHeadersOverride = false;
  requestPluginHeaders: Array<{
    action: 'set' | 'remove';
    name: string;
    value?: string;
  }> = [];
  paramOverrideAudit: string[] = [];
  passThroughUncheckedStages: string[] = [];

  constructor(init: {
    requestId: string;
    userId: number;
    username: string;
    userGroup: string;
    usingGroup: string;
    recordIpLog?: boolean;
    clientIp?: string;
    tokenId: number;
    tokenKey: string;
    tokenName: string;
    tokenGroup: string;
    tokenUnlimited: boolean;
    isPlayground?: boolean;
    isChannelTest?: boolean;
    relayMode: RelayModeValue;
    relayFormat: RelayFormat;
    rawOriginalUrl: string;
    originModelName: string;
    startTimeMs: number;
  }) {
    this.requestId = init.requestId;
    this.userId = init.userId;
    this.username = init.username;
    this.userGroup = init.userGroup;
    this.usingGroup = init.usingGroup;
    this.recordIpLog = init.recordIpLog ?? false;
    this.clientIp = init.clientIp ?? '';
    this.tokenId = init.tokenId;
    this.tokenKey = init.tokenKey;
    this.tokenName = init.tokenName;
    this.tokenGroup = init.tokenGroup;
    this.tokenUnlimited = init.tokenUnlimited;
    this.isPlayground = init.isPlayground ?? false;
    this.isChannelTest = init.isChannelTest ?? false;
    this.relayMode = init.relayMode;
    this.relayFormat = init.relayFormat;

    const rewrittenUrl = init.rawOriginalUrl.startsWith('/pg')
      ? `/v1${init.rawOriginalUrl.slice(3)}`
      : init.rawOriginalUrl;
    this.requestUrlPath = rewrittenUrl;
    const qIdx = rewrittenUrl.indexOf('?');
    this.requestPathname =
      qIdx === -1 ? rewrittenUrl : rewrittenUrl.slice(0, qIdx);
    if (qIdx !== -1) {
      const qs = new URLSearchParams(rewrittenUrl.slice(qIdx + 1));
      const av = qs.get('api-version');
      if (av) {
        this.requestQueryApiVersion = av;
      }
    }

    this.originModelName = init.originModelName;
    this.startTimeMs = init.startTimeMs;
    this.firstResponseTimeMs = init.startTimeMs - 1000;
  }

  /** Resets per-attempt state and attaches a freshly built `ChannelMeta` (`info.InitChannelMeta`). */
  initChannelMeta(selected: SelectedChannelState): ChannelMeta {
    this.usingGroup = selected.selectedGroup || this.usingGroup;
    this.attemptAbortController = new AbortController();
    this.responseModel = null;
    this.streamStatus = null;
    this.sendResponseCount = 0;
    this.receivedResponseCount = 0;
    this.requestConversionChain = [this.relayFormat];
    this.claudeConvertInfo = undefined;
    this.responsesTools = undefined;
    this.reasoningConversion = undefined;
    this.isSystemPromptOverwritten = false;
    this.builtInToolCounts = {};
    this.options = {};
    this.runtimeHeadersOverride = null;
    this.useRuntimeHeadersOverride = false;
    this.requestPluginHeaders = [];
    this.paramOverrideAudit = [];
    this.passThroughUncheckedStages = [];
    this.settledImageCount = null;
    this.outboundContentTypeOverride = null;

    const meta: ChannelMeta = {
      channelType: selected.channelType,
      channelId: selected.channelId,
      channelName: selected.channelName,
      channelIsMultiKey: selected.isMultiKey,
      channelMultiKeyIndex: selected.multiKeyIndex,
      channelBaseUrl: selected.baseUrl,
      apiVersion:
        selected.apiVersion ||
        selected.region ||
        selected.plugin ||
        selected.other ||
        '',
      other: selected.other ?? '',
      apiKey: selected.apiKey,
      organization: selected.organization ?? '',
      channelCreateTime: selected.channelCreatedTime,
      autoBan: selected.autoBan,
      statusCodeMappingRaw: selected.statusCodeMappingRaw,
      paramOverride: parseOptionalJsonObject(selected.paramOverrideRaw),
      headersOverride: parseOptionalJsonObject(selected.headerOverrideRaw),
      channelSetting: selected.setting,
      channelOtherSettings: selected.otherSettings,
      upstreamModelName: selected.upstreamModelName,
      isModelMapped: selected.isModelMapped,
      supportStreamOptions: STREAM_OPTIONS_SUPPORTED_CHANNEL_TYPES.has(
        selected.channelType,
      ),
    };
    this.channelMeta = meta;
    this.usedChannelIds.push(String(selected.channelId));
    return meta;
  }

  setFirstResponseTime(nowMs = Date.now()): void {
    if (this.isFirstResponse) {
      this.firstResponseTimeMs = nowMs;
      this.isFirstResponse = false;
    }
  }

  hasSentResponse(): boolean {
    return this.firstResponseTimeMs >= this.startTimeMs;
  }

  ttftMs(): number {
    if (!this.hasSentResponse()) {
      return 0;
    }
    return Math.max(0, this.firstResponseTimeMs - this.startTimeMs);
  }

  // --- ConvMeta & Billing helpers ---
  getOriginModelName(): string {
    return this.originModelName;
  }

  getBillingModelName(): string {
    return this.billingModelName || this.originModelName;
  }

  /** Records the first non-null `QuotaClamp` on this request (`RelayInfo.NoteQuotaClamp`). */
  noteQuotaClamp(clamp: QuotaClamp | null): void {
    if (clamp !== null && this.quotaClamp === null) {
      this.quotaClamp = clamp;
    }
  }

  /**
   * Increments billable tool call counts (`RelayInfo.CountBillableToolCall`):
   * built-in hosted tool calls always count; client `function_call` / `tool_use` only count
   * when priced in `toolIndex` and NOT reserved/built-in (`tool_usage.go:37-60`).
   */
  countBillableToolCall(
    itemType: string,
    functionName: string,
    toolIndex: ToolPriceIndex | null = this.activeToolPriceIndex,
  ): void {
    switch (itemType) {
      case 'web_search_call':
        this.builtInToolCounts[BUILTIN_TOOL_WEB_SEARCH] =
          (this.builtInToolCounts[BUILTIN_TOOL_WEB_SEARCH] ?? 0) + 1;
        break;
      case 'file_search_call':
        this.builtInToolCounts[BUILTIN_TOOL_FILE_SEARCH] =
          (this.builtInToolCounts[BUILTIN_TOOL_FILE_SEARCH] ?? 0) + 1;
        break;
      case 'function_call':
      case 'tool_use':
        if (
          toolIndex &&
          isBillableCustomClientTool(
            toolIndex,
            functionName,
            this.getBillingModelName(),
          )
        ) {
          this.builtInToolCounts[functionName] =
            (this.builtInToolCounts[functionName] ?? 0) + 1;
        }
        break;
      default:
        break;
    }
  }

  /** Replaces per-item tool count with vendor-reported count (`RelayInfo.SetBillableToolCount`). */
  setBillableToolCount(name: string, count: number): void {
    if (!name || count < 0 || !Number.isFinite(count)) {
      return;
    }
    this.builtInToolCounts[name] = Math.trunc(count);
  }

  getUpstreamModelName(): string {
    return this.channelMeta?.upstreamModelName ?? this.originModelName;
  }

  hasChannelMeta(): boolean {
    return this.channelMeta !== null;
  }

  getChannelId(): number {
    return this.channelMeta?.channelId ?? 0;
  }

  getChannelType(): number {
    return this.channelMeta?.channelType ?? 0;
  }

  getIsStream(): boolean {
    return this.isStream;
  }

  getReasoningEffort(): string {
    return this.reasoningEffort;
  }

  setReasoningEffort(effort: string): void {
    this.reasoningEffort = effort;
  }

  reasoningState(): ReasoningConversionState | undefined {
    return this.reasoningConversion;
  }

  setReasoningState(state: ReasoningConversionState | undefined): void {
    this.reasoningConversion = state;
  }

  setConvOptions(opts: ConvOptions): void {
    this.options = opts;
  }

  getEstimatePromptTokens(): number {
    return this.estimatePromptTokens;
  }

  ensureClaudeConvertInfo(): ClaudeConvertInfo {
    if (!this.claudeConvertInfo) {
      this.claudeConvertInfo = {};
    }
    return this.claudeConvertInfo;
  }

  responsesToolState(): ResponsesToolState | undefined {
    return this.responsesTools;
  }

  setResponsesToolState(state: ResponsesToolState | undefined): void {
    this.responsesTools = state;
  }

  getSendResponseCount(): number {
    return this.sendResponseCount;
  }

  incrSendResponseCount(): void {
    this.sendResponseCount += 1;
  }

  appendRequestConversion(format: RelayFormat): void {
    if (this.requestConversionChain.at(-1) !== format) {
      this.requestConversionChain.push(format);
    }
  }

  convOptions(): ConvOptions {
    return this.options;
  }
}

export interface DoResponseResult {
  readonly usage: Usage | null;
  readonly error: NewApiError | null;
}

/**
 * Provider `ChannelAdaptor` contract (`new-api/relay/channel/adapter.go`),
 * defining `init`, `getRequestUrl`, `setupRequestHeader`, all 8 `convert*Request` methods,
 * `doRequest`, `doResponse`, `getModelList`, and `getChannelName`.
 */
export interface ChannelAdaptor {
  init(info: RelayInfo): void;
  getRequestUrl(info: RelayInfo): string;
  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void;
  convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): unknown;
  convertRerankRequest(
    req: Request,
    relayMode: RelayModeValue,
    request: RerankRequest,
  ): unknown;
  convertEmbeddingRequest(
    req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): unknown;
  convertAudioRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Uint8Array | string;
  convertImageRequest(req: Request, info: RelayInfo, request: unknown): unknown;
  convertOpenAIResponsesRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): unknown;
  convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): unknown;
  convertGeminiRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): unknown;
  doRequest(
    req: Request,
    res: Response,
    info: RelayInfo,
    requestBody: Uint8Array | string,
    abortSignal?: AbortSignal,
  ): Promise<globalThis.Response>;
  doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult>;
  getModelList(): readonly string[];
  getChannelName(): string;
  finalizeResponsesRequest?(info: RelayInfo, jsonBody: string): string;
  outboundImageCount?(rawBody: string): number | undefined;
  signUpstreamRequest?(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): Promise<void> | void;
}
