import type {ReasoningConversionState} from './dto.js';
import type {ConversionLossPolicy, RelayFormat} from './types.js';

export interface ClaudeConvertInfo {
  thinkingEnabled?: boolean;
  budgetTokens?: number;
  lastToolCallId?: string;
}

export interface ResponsesToolState {
  toolCallIds?: Record<string, string>;
}

export interface ConvOptions {
  claude?: {
    defaultMaxTokens?: number;
    enableThinkingAdapter?: boolean;
  };
  gemini?: {
    thinkingAdapterEnabled?: boolean;
  };
  toolLossPolicy?: ConversionLossPolicy;
  openRouterDialect?: boolean;
  preserveThinkingSuffix?: (modelName: string) => boolean;
  preserveEffortTail?: (modelName: string) => boolean;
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
  getEstimatePromptTokens(): number;
  ensureClaudeConvertInfo(): ClaudeConvertInfo;
  responsesToolState(): ResponsesToolState | undefined;
  setResponsesToolState(state: ResponsesToolState | undefined): void;
  getSendResponseCount(): number;
  incrSendResponseCount(): void;
  appendRequestConversion(format: RelayFormat): void;
  convOptions(): ConvOptions;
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
    this.conversionChain.push(format);
  }

  convOptions(): ConvOptions {
    if (!this.options) {
      this.options = {};
    }
    return this.options;
  }
}
