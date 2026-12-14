import type {ClaudeUsage} from './dto_claude.js';
import type {ReasoningConversionState, Usage} from './dto.js';
import type {
  ConversionDiagnostic,
  RelayFormat,
  ToolLossPolicy,
} from './types.js';

/** Tracked tool-call block state while streaming OpenAI Chat chunks into Anthropic Messages SSE. */
export interface ClaudeStreamToolCallEntry {
  id: string;
  name: string;
  started: boolean;
  pendingArguments: string;
  blockIndex: number;
}

/** Mutable stream state stored on `ConvMeta` for OpenAI -> Anthropic SSE conversion. */
export interface ClaudeConvertInfo {
  thinkingEnabled?: boolean;
  budgetTokens?: number;
  lastToolCallId?: string;
  lastMessagesType?: 'none' | 'text' | 'tools' | 'thinking';
  index?: number;
  usage?: Usage | null;
  claudeUsage?: ClaudeUsage | null;
  finishReason?: string;
  done?: boolean;
  messageStartSent?: boolean;
  toolCallBaseIndex?: number;
  toolCalls?: ClaudeStreamToolCallEntry[];
  toolCallByIndex?: Record<number, number>;
  toolCallById?: Record<string, number>;
}

/** State recorded on request conversion from `openai_responses` to restore custom & namespaced tools on response. */
export interface ResponsesToolState {
  toolCallIds?: Record<string, string>;
  customToolNames?: string[];
  namespaces?: Record<string, string>;
}

/** Default Responses tool namespace omitted during `<ns>__<name>` flattening. */
export const DEFAULT_RESPONSES_TOOL_NAMESPACE = 'functions';

/** Flattens `(namespace, name)` into `<namespace>__<name>` unless namespace is empty or `"functions"`. */
export function namespacedToolName(
  namespace: string | undefined,
  name: string,
): string {
  const ns = (namespace ?? '').trim();
  if (ns === '' || ns === DEFAULT_RESPONSES_TOOL_NAMESPACE) {
    return name;
  }
  return `${ns}__${name}`;
}

/** Checks whether `fnName` was declared as a Responses `custom` tool. */
export function isResponsesCustomTool(
  state: ResponsesToolState | undefined,
  fnName: string,
): boolean {
  if (!state?.customToolNames || state.customToolNames.length === 0) {
    return false;
  }
  return state.customToolNames.includes(fnName);
}

/** Restores `{ namespace, name }` from a flattened `<ns>__<name>` upstream tool name. */
export function restoreResponsesToolName(
  state: ResponsesToolState | undefined,
  upstreamName: string,
): {namespace?: string; name: string} {
  const ns = state?.namespaces?.[upstreamName];
  if (ns && upstreamName.startsWith(`${ns}__`)) {
    return {
      namespace: ns,
      name: upstreamName.slice(ns.length + 2),
    };
  }
  return {name: upstreamName};
}

/** Approximate user location for hosted web search tools. */
export interface WebSearchLocation {
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
}

/** Protocol-neutral hosted `web_search` specification (`convmeta.WebSearch`). */
export interface WebSearchSpec {
  location?: WebSearchLocation;
  allowedDomains?: string[];
  blockedDomains?: string[];
  searchContextSize?: string;
  maxUses?: number;
  allowedCallers?: string[];
  responseInclusion?: string;
  externalWebAccess?: boolean;
  returnTokenBudget?: unknown;
}

/** Context passed to a custom host `WebSearchEncoder` hook. */
export interface WebSearchCall {
  readonly source: RelayFormat;
  readonly target: RelayFormat;
  readonly nativeType: string;
  readonly index: number;
  readonly forced: boolean;
  readonly spec: WebSearchSpec;
}

/** Result returned by a custom `WebSearchEncoder` hook. */
export interface WebSearchEncodeResult {
  readonly omitted?: boolean;
  readonly tool?: unknown;
  readonly diagnostics?: ConversionDiagnostic[];
}

/** Optional host hook customizing how hosted `web_search` tools are encoded for specific channels. */
export type WebSearchEncoder = (
  call: WebSearchCall,
) => WebSearchEncodeResult | null | undefined;

/** Per-conversion configuration options exposed via `ConvMeta.convOptions()`. */
export interface ConvOptions {
  claude?: {
    defaultMaxTokens?:
      number | ((modelName: string) => number | undefined | null);
    enableThinkingAdapter?: boolean;
    thinkingAdapterEnabled?: boolean;
    thinkingAdapterBudgetTokensPercentage?: number;
    webSearchToolVersion?: string;
  };
  gemini?: {
    thinkingAdapterEnabled?: boolean;
    thinkingAdapterBudgetTokensPercentage?: number;
    functionCallThoughtSignatureEnabled?: boolean;
    supportsImagine?: (modelName: string) => boolean;
    supportsJsonSchema?: (modelName: string) => boolean;
    safetySetting?: (category: string) => string;
  };
  toolLossPolicy?: ToolLossPolicy;
  openRouterDialect?: boolean;
  webSearch?: WebSearchEncoder;
  preserveThinkingSuffix?: (modelName: string) => boolean;
  preserveEffortTail?: (modelName: string) => boolean;
}

/** Resolves `defaultMaxTokens` from `ConvOptions.claude` for `modelName`. */
export function resolveClaudeDefaultMaxTokens(
  opts: ConvOptions | undefined,
  modelName: string,
): number | undefined {
  const cfg = opts?.claude?.defaultMaxTokens;
  if (typeof cfg === 'number') {
    return cfg;
  }
  if (typeof cfg === 'function') {
    const val = cfg(modelName);
    return typeof val === 'number' ? val : undefined;
  }
  return undefined;
}

/** Resolves whether the Claude legacy thinking suffix adapter is enabled. */
export function isClaudeThinkingAdapterEnabled(
  opts: ConvOptions | undefined,
): boolean {
  if (opts?.claude?.thinkingAdapterEnabled !== undefined) {
    return opts.claude.thinkingAdapterEnabled;
  }
  if (opts?.claude?.enableThinkingAdapter !== undefined) {
    return opts.claude.enableThinkingAdapter;
  }
  return true;
}

/**
 * Host-independent conversion metadata interface (`new-api/relaykit/relayconvert/convmeta.Meta`).
 * Implemented both by host `RelayInfo` and standalone `ConvMetaValues`.
 */
export interface ConvMeta {
  getOriginModelName(): string;
  getUpstreamModelName(): string;
  hasChannelMeta(): boolean;
  getChannelId(): number;
  getChannelType(): number;
  getIsStream(): boolean;
  getReasoningEffort(): string;
  setReasoningEffort(effort: string): void;
  reasoningState(): ReasoningConversionState | undefined;
  setReasoningState?(state: ReasoningConversionState | undefined): void;
  getEstimatePromptTokens(): number;
  ensureClaudeConvertInfo(): ClaudeConvertInfo;
  responsesToolState(): ResponsesToolState | undefined;
  setResponsesToolState(state: ResponsesToolState | undefined): void;
  getSendResponseCount(): number;
  incrSendResponseCount(): void;
  appendRequestConversion(format: RelayFormat): void;
  convOptions(): ConvOptions;
}

/** Resolves the effective upstream model name from `ConvMeta` when channel metadata is attached. */
export function resolveUpstreamModelName(
  info: ConvMeta | null | undefined,
  fallback = '',
): string {
  if (info && info.hasChannelMeta()) {
    const up = info.getUpstreamModelName();
    if (up !== '') {
      return up;
    }
  }
  if (info) {
    const orig = info.getOriginModelName();
    if (orig !== '') {
      return orig;
    }
  }
  return fallback;
}

/** Plain standalone implementation of `ConvMeta` (`convmeta.Values`). */
export class ConvMetaValues implements ConvMeta {
  originModelName = '';
  upstreamModelName = '';
  channelMetaAttached = false;
  channelId = 0;
  channelType = 0;
  isStream = false;
  reasoningEffort = '';
  reasoningConversion?: ReasoningConversionState;
  estimatePromptTokens = 0;
  claudeConvertInfo?: ClaudeConvertInfo;
  responsesTools?: ResponsesToolState;
  sendResponseCount = 0;
  conversionChain: RelayFormat[] = [];
  options: ConvOptions = {};

  constructor(init: Partial<ConvMetaValues> = {}) {
    Object.assign(this, init);
  }

  getOriginModelName(): string {
    return this.originModelName;
  }

  getUpstreamModelName(): string {
    return this.upstreamModelName;
  }

  hasChannelMeta(): boolean {
    return this.channelMetaAttached;
  }

  getChannelId(): number {
    return this.channelId;
  }

  getChannelType(): number {
    return this.channelType;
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

  getEstimatePromptTokens(): number {
    return this.estimatePromptTokens;
  }

  ensureClaudeConvertInfo(): ClaudeConvertInfo {
    if (!this.claudeConvertInfo) {
      this.claudeConvertInfo = {lastMessagesType: 'none'};
    } else if (!this.claudeConvertInfo.lastMessagesType) {
      this.claudeConvertInfo.lastMessagesType = 'none';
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
    if (this.conversionChain.at(-1) !== format) {
      this.conversionChain.push(format);
    }
  }

  convOptions(): ConvOptions {
    if (!this.options) {
      this.options = {};
    }
    return this.options;
  }
}
