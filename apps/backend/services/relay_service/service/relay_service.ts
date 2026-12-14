import type {Request, Response} from 'express';
import {
  ConversionLossError,
  ERROR_CODE_API_NOT_IMPLEMENTED,
  ERROR_CODE_CHANNEL_MODEL_MAPPED_ERROR,
  ERROR_CODE_CHANNEL_NO_AVAILABLE_KEY,
  ERROR_CODE_COUNT_TOKEN_FAILED,
  ERROR_CODE_GET_CHANNEL_FAILED,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_EMBEDDING,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  RELAY_FORMAT_RERANK,
  TOKEN_TYPE_TOKENIZER,
  convertRequest,
  createClaudeRequest,
  createGeminiChatRequest,
  createOpenAIResponsesRequest,
  extractClaudeTokenCountMeta,
  extractEmbeddingTokenCountMeta,
  extractGeminiTokenCountMeta,
  extractOpenAIResponsesTokenCountMeta,
  extractOpenAITokenCountMeta,
  extractRerankTokenCountMeta,
  extractResponsesCompactionTokenCountMeta,
  isPlainRecord,
  serializeOpenAIRequest,
  setMediaResolver,
  type ClaudeRequest,
  type EmbeddingRequest,
  type FileSource,
  type GeminiChatRequest,
  type GeneralOpenAIRequest,
  type OpenAIResponsesCompactionRequest,
  type OpenAIResponsesRequest,
  type RelayFormat,
  type RerankRequest,
  type TokenCountMeta,
  type Usage,
} from '@openrouter/relaykit';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {sendOpenAiError} from '../../../framework/security/token_auth_middleware.js';
import {getOrLoadRequestBodyStorage} from '../../../framework/web/body_storage.js';
import {
  setupContextForSelectedChannel,
  type SelectedChannelState,
} from '../../../framework/web/distribute_middleware.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../../../framework/web/request_context.js';
import type {AppConfig} from '../../../infrastructure/configuration/application.js';
import type {QuotaAccountingStore} from '../../billing_service/repository/quota_reserve_repository.js';
import {
  preConsumeBilling,
  settleBilling,
  type BillingSessionDeps,
  type SubscriptionProviderHooks,
} from '../../billing_service/service/billing_session.js';
import {
  NotifyType,
  type UserNotificationService,
} from '../../billing_service/service/notification_service.js';
import {
  calculateImageSettlementQuota,
  extractOutboundImageCount,
  recheckOutboundImageBilling,
} from '../../billing_service/service/image_billing_service.js';
import {
  prepareModelPricing,
  recalculateTieredQuotaForGroup,
  resolveGroupRatioInfo,
} from '../../billing_service/service/pricing_engine.js';
import {validateRequestBillingMultipliers} from '../../billing_service/service/request_validation.js';
import {calculateTextQuotaSummary} from '../../billing_service/service/text_quota_service.js';
import {
  TOOL_PRICE_OPTION_KEY,
  buildToolPriceIndex,
} from '../../billing_service/service/tool_pricing.js';
import {
  chargeViolationFeeIfNeeded,
  normalizeViolationFeeError,
} from '../../billing_service/service/violation_fee_service.js';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
} from '../../channel_service/domain/channel.js';
import {findChannelById} from '../../channel_service/repository/channel_repository.js';
import type {ChannelCacheManager} from '../../channel_service/service/channel_cache_service.js';
import {
  ChannelConstraints,
  selectChannelForRequest,
  type ChannelAffinityResolver,
} from '../../channel_service/service/channel_select_service.js';
import type {ChannelAffinityService} from '../../channel_service/service/channel_affinity_service.js';
import type {
  PerfMetricsService,
  QuotaDataAnalyticsService,
} from '../../system_service/service/analytics_and_perf_service.js';
import {
  buildRelayConvOptions,
  isGlobalDisableStoreEnabled,
  isGlobalPassThroughRequestEnabled,
  shouldChatCompletionsUseResponses,
} from '../../system_service/service/model_settings.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {TokenCacheManager} from '../../token_service/service/token_cache_service.js';
import type {AuthCacheManager} from '../../user_service/service/auth_cache_service.js';
import {
  channelTypeToApiType,
  getAdaptor,
  supportsResponsesCompact,
} from '../adaptors/api_type.js';
import type {AdaptorRuntimeDeps} from '../adaptors/base_adaptor.js';
import {
  RelayMode,
  path2RelayMode,
  type RelayModeValue,
} from '../domain/relay_mode.js';
import {
  assertSameBillingFields,
  isRequestPluginProtectedHeader,
  type RequestPluginHooks,
} from './http_transport.js';
import type {LogService} from './log_service.js';
import {applyReasoningModelSuffix} from './model_modifiers.js';
import {parseMultimodalProtocolPayload} from './multimodal_relay_helper.js';
import {
  EarlyStreamKeepAlive,
  parseUpstreamRelayError,
} from './openai_adaptor.js';
import {
  applyParamOverrideWithRelayInfo,
  removeDisabledFields,
} from './param_override.js';
import {
  RelayInfo,
  isStreamResponseFailed,
  type ChannelAdaptor,
} from './relay_info.js';
import {
  decideRelayRetry,
  resetStatusCodeFromMapping,
  shouldDisableChannel,
  shouldEnableChannel,
} from './relay_retry_service.js';
import {
  hasSseHeadersCommitted,
  writeRelayStreamError,
} from './stream_scanner.js';
import {estimateRequestToken} from './token_counter_service.js';

export interface RelayServiceDeps {
  readonly db: DatabaseClient;
  readonly config: AppConfig;
  readonly optionCenter: OptionCenter;
  readonly channelCache: ChannelCacheManager;
  readonly tokenCache: TokenCacheManager;
  readonly authCache: AuthCacheManager;
  readonly logService: LogService;
  readonly quotaStore: QuotaAccountingStore;
  readonly notificationService?: UserNotificationService;
  readonly subscriptionHooks?: SubscriptionProviderHooks;
  readonly requestPluginHooks?: RequestPluginHooks;
  readonly affinityResolver?: ChannelAffinityResolver;
  readonly affinityService?: ChannelAffinityService;
  readonly quotaAnalytics?: QuotaDataAnalyticsService;
  readonly perfMetricsService?: PerfMetricsService;
  readonly onChannelAutoDisabled?: (channelId: number) => void;
  readonly fetchFn?: typeof fetch;
  readonly onLog?: (line: string) => void;
}

interface OutboundPipelineContext {
  readonly optionCenter: OptionCenter;
  readonly requestPluginHooks?: RequestPluginHooks;
}

interface ParsedProtocolPayload {
  readonly relayFormat: RelayFormat;
  readonly relayMode: RelayModeValue;
  readonly isStream: boolean;
  readonly shouldIncludeUsage: boolean;
  readonly reasoningEffort: string;
  readonly imageRequestCount: number;
  readonly audioDurationSeconds?: readonly number[];
  readonly tokenCountMeta: TokenCountMeta;
  readonly buildAttemptBody: (
    req: Request,
    adaptor: ChannelAdaptor,
    info: RelayInfo,
    rawBodyBytes: Buffer,
    ctx: OutboundPipelineContext,
  ) => Promise<Uint8Array | string>;
}

const EMPTY_TOKEN_COUNT_META: TokenCountMeta = {
  combineText: '',
  tokenType: TOKEN_TYPE_TOKENIZER,
  messagesCount: 0,
  nameCount: 0,
  toolsCount: 0,
  maxTokens: 0,
  files: [],
};

function sniffMimeTypeFromBytes(bytes: Uint8Array): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  ) {
    return 'application/pdf';
  }
  return 'application/octet-stream';
}

function decodeDataUrlString(input: string): {
  mimeType: string;
  base64Data: string;
} {
  if (input.startsWith('data:')) {
    const commaIdx = input.indexOf(',');
    if (commaIdx !== -1) {
      const header = input.slice(5, commaIdx);
      const semiIdx = header.indexOf(';');
      const mimeType =
        (semiIdx === -1 ? header : header.slice(0, semiIdx)).trim() ||
        'application/octet-stream';
      const rawData = input.slice(commaIdx + 1);
      const isBase64 = header.toLowerCase().includes(';base64');
      const base64Data = isBase64
        ? rawData
        : Buffer.from(decodeURIComponent(rawData), 'utf8').toString('base64');
      return {mimeType, base64Data};
    }
  }
  const decoded = Buffer.from(input, 'base64');
  return {
    mimeType: sniffMimeTypeFromBytes(decoded),
    base64Data: input,
  };
}

function serializeConvertedRequestDto(dto: unknown): string {
  if (typeof dto === 'string') {
    return dto;
  }
  if (dto instanceof Uint8Array) {
    return Buffer.from(dto).toString('utf8');
  }
  if (isPlainRecord(dto)) {
    if (typeof dto.model === 'string') {
      return serializeOpenAIRequest(dto as GeneralOpenAIRequest);
    }
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(dto)) {
      if (v === undefined || k === 'reasoningConversion') {
        continue;
      }
      clean[k] = v;
    }
    return JSON.stringify(clean);
  }
  return JSON.stringify(dto ?? {});
}

function applyChannelSystemPromptToOpenAI(
  info: RelayInfo,
  req: GeneralOpenAIRequest,
): void {
  const sysPrompt = (
    info.channelMeta?.channelSetting.system_prompt ?? ''
  ).trim();
  if (sysPrompt === '') {
    return;
  }
  const sysOverride = Boolean(
    info.channelMeta?.channelSetting.system_prompt_override,
  );
  req.messages = Array.isArray(req.messages) ? [...req.messages] : [];
  const existingIdx = req.messages.findIndex(
    (m) => m.role === 'system' || m.role === 'developer',
  );
  if (existingIdx === -1) {
    req.messages.unshift({role: 'system', content: sysPrompt});
    return;
  }
  if (!sysOverride) {
    return;
  }
  info.isSystemPromptOverwritten = true;
  const existing = req.messages[existingIdx]!;
  if (typeof existing.content === 'string') {
    req.messages[existingIdx] = {
      ...existing,
      content:
        existing.content !== ''
          ? `${sysPrompt}\n${existing.content}`
          : sysPrompt,
    };
  } else if (Array.isArray(existing.content)) {
    req.messages[existingIdx] = {
      ...existing,
      content: [{type: 'text', text: sysPrompt}, ...existing.content],
    };
  } else {
    req.messages.unshift({role: 'system', content: sysPrompt});
  }
}

function applyChannelSystemPromptToClaude(
  info: RelayInfo,
  req: ClaudeRequest,
): void {
  const sysPrompt = (
    info.channelMeta?.channelSetting.system_prompt ?? ''
  ).trim();
  if (sysPrompt === '') {
    return;
  }
  const sysOverride = Boolean(
    info.channelMeta?.channelSetting.system_prompt_override,
  );
  if (
    req.system === undefined ||
    req.system === null ||
    (typeof req.system === 'string' && req.system.trim() === '') ||
    (Array.isArray(req.system) && req.system.length === 0)
  ) {
    req.system = sysPrompt;
    return;
  }
  if (!sysOverride) {
    return;
  }
  info.isSystemPromptOverwritten = true;
  if (typeof req.system === 'string') {
    req.system = `${sysPrompt}\n${req.system}`;
  } else if (Array.isArray(req.system)) {
    req.system = [{type: 'text', text: sysPrompt}, ...req.system];
  }
}

function applyChannelSystemPromptToGemini(
  info: RelayInfo,
  req: GeminiChatRequest,
): void {
  const sysPrompt = (
    info.channelMeta?.channelSetting.system_prompt ?? ''
  ).trim();
  if (sysPrompt === '') {
    return;
  }
  const sysOverride = Boolean(
    info.channelMeta?.channelSetting.system_prompt_override,
  );
  const existingParts = req.systemInstruction?.parts ?? [];
  if (existingParts.length === 0) {
    req.systemInstruction = {parts: [{text: sysPrompt}]};
    return;
  }
  if (!sysOverride) {
    return;
  }
  info.isSystemPromptOverwritten = true;
  const first = existingParts[0];
  if (first && typeof first.text === 'string' && first.text !== '') {
    req.systemInstruction = {
      ...req.systemInstruction,
      parts: [
        {...first, text: `${sysPrompt}\n${first.text}`},
        ...existingParts.slice(1),
      ],
    };
  } else {
    req.systemInstruction = {
      ...req.systemInstruction,
      parts: [{text: sysPrompt}, ...existingParts],
    };
  }
}

async function runOutboundPluginHook(
  req: Request,
  info: RelayInfo,
  jsonText: string,
  hooks: RequestPluginHooks | undefined,
): Promise<string> {
  if (!hooks?.outbound) {
    return jsonText;
  }
  const res = await hooks.outbound(req, info, jsonText);
  assertSameBillingFields(jsonText, res.jsonBody);
  for (const eff of res.headerEffects ?? []) {
    if (!isRequestPluginProtectedHeader(eff.name)) {
      info.requestPluginHeaders.push(eff);
    }
  }
  return res.jsonBody;
}

function runParamOverrideStage(
  req: Request,
  info: RelayInfo,
  jsonText: string,
): string {
  const paramOverride = info.channelMeta?.paramOverride;
  if (!paramOverride || Object.keys(paramOverride).length === 0) {
    return jsonText;
  }
  const overrideRes = applyParamOverrideWithRelayInfo(
    jsonText,
    paramOverride,
    info,
    req,
  );
  info.runtimeHeadersOverride = overrideRes.runtimeHeadersOverride;
  info.useRuntimeHeadersOverride = true;
  info.paramOverrideAudit = overrideRes.audit;
  return overrideRes.jsonText;
}

async function runStandardPostConvertPipeline(params: {
  req: Request;
  info: RelayInfo;
  adaptor: ChannelAdaptor;
  jsonText: string;
  ctx: OutboundPipelineContext;
  isResponsesTarget: boolean;
}): Promise<string> {
  const {req, info, adaptor, ctx, isResponsesTarget} = params;
  const globalDisableStore = isGlobalDisableStoreEnabled(ctx.optionCenter);
  let json = removeDisabledFields(
    params.jsonText,
    info.channelMeta?.channelOtherSettings,
    false,
    globalDisableStore,
  );
  json = await runOutboundPluginHook(req, info, json, ctx.requestPluginHooks);
  json = runParamOverrideStage(req, info, json);
  if (isResponsesTarget && adaptor.finalizeResponsesRequest) {
    json = adaptor.finalizeResponsesRequest(info, json);
  }
  await ctx.requestPluginHooks?.egress?.(
    req,
    info,
    json,
    info.requestPluginHeaders,
  );
  return json;
}

async function runAutoUpgradeToResponsesPipeline(params: {
  req: Request;
  info: RelayInfo;
  adaptor: ChannelAdaptor;
  preConvertedDto: Record<string, unknown>;
  ctx: OutboundPipelineContext;
}): Promise<string> {
  const {req, info, adaptor, preConvertedDto, ctx} = params;
  const globalDisableStore = isGlobalDisableStoreEnabled(ctx.optionCenter);

  // Exact auto-upgrade order (`ROADMAP.md:264`):
  // `removeDisabledFields` -> `outbound` -> `applyParamOverride` on Chat/Claude body ->
  // convert to Responses -> `removeDisabledFields` -> (`finalizeResponsesRequest`) -> `egress`.
  let preJson = serializeConvertedRequestDto(preConvertedDto);
  preJson = removeDisabledFields(
    preJson,
    info.channelMeta?.channelOtherSettings,
    false,
    globalDisableStore,
  );
  preJson = await runOutboundPluginHook(
    req,
    info,
    preJson,
    ctx.requestPluginHooks,
  );
  preJson = runParamOverrideStage(req, info, preJson);

  const mutatedPreDto = JSON.parse(preJson) as unknown;
  const upgraded = await convertRequest<OpenAIResponsesRequest>(
    info,
    RELAY_FORMAT_OPENAI_RESPONSES,
    mutatedPreDto,
  );
  const adaptorConverted = await adaptor.convertOpenAIResponsesRequest(
    req,
    info,
    upgraded.value,
  );

  let respJson = serializeConvertedRequestDto(adaptorConverted);
  respJson = removeDisabledFields(
    respJson,
    info.channelMeta?.channelOtherSettings,
    false,
    globalDisableStore,
  );
  if (adaptor.finalizeResponsesRequest) {
    respJson = adaptor.finalizeResponsesRequest(info, respJson);
  }
  await ctx.requestPluginHooks?.egress?.(
    req,
    info,
    respJson,
    info.requestPluginHeaders,
  );
  return respJson;
}

async function parseAndValidateProtocolPayload(params: {
  req: Request;
  rawBytes: Buffer;
  relayMode: RelayModeValue;
  rawPathname: string;
  originModelName: string;
  requestPluginHooks?: RequestPluginHooks;
}): Promise<ParsedProtocolPayload> {
  const {req, rawBytes, rawPathname, originModelName, requestPluginHooks} =
    params;
  let effectiveMode = params.relayMode;
  const isAnthropicEndpoint =
    rawPathname === '/v1/messages' || rawPathname.startsWith('/v1/messages/');
  if (isAnthropicEndpoint && effectiveMode === RelayMode.Unknown) {
    effectiveMode = RelayMode.ChatCompletions;
  }

  // Phase 6 Multimodal endpoints (`ImagesGenerations`, `ImagesEdits`, `AudioSpeech`, `AudioTranscription`, `AudioTranslation`)
  if (
    effectiveMode === RelayMode.ImagesGenerations ||
    effectiveMode === RelayMode.ImagesEdits ||
    effectiveMode === RelayMode.AudioSpeech ||
    effectiveMode === RelayMode.AudioTranscription ||
    effectiveMode === RelayMode.AudioTranslation
  ) {
    return parseMultimodalProtocolPayload({
      req,
      rawBytes,
      relayMode: effectiveMode,
      requestPluginHooks,
    });
  }

  let detectedFormat: RelayFormat = RELAY_FORMAT_OPENAI;
  if (isAnthropicEndpoint) {
    detectedFormat = RELAY_FORMAT_CLAUDE;
  } else if (
    effectiveMode === RelayMode.Responses ||
    effectiveMode === RelayMode.ResponsesCompact
  ) {
    detectedFormat = RELAY_FORMAT_OPENAI_RESPONSES;
  } else if (effectiveMode === RelayMode.Gemini) {
    detectedFormat = RELAY_FORMAT_GEMINI;
  } else if (effectiveMode === RelayMode.Embeddings) {
    detectedFormat = RELAY_FORMAT_EMBEDDING;
  } else if (effectiveMode === RelayMode.Rerank) {
    detectedFormat = RELAY_FORMAT_RERANK;
  }

  let rawStr = rawBytes.toString('utf8');
  if (requestPluginHooks?.ingress) {
    rawStr = await requestPluginHooks.ingress(req, detectedFormat, rawStr);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawStr);
  } catch {
    throw new NewApiError('Invalid JSON request body', {
      statusCode: 400,
      errorType: 'invalid_request_error',
      errorCode: ERROR_CODE_INVALID_REQUEST,
      skipRetry: true,
      localError: true,
    });
  }
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    throw new NewApiError('JSON request body must be an object', {
      statusCode: 400,
      errorType: 'invalid_request_error',
      errorCode: ERROR_CODE_INVALID_REQUEST,
      skipRetry: true,
      localError: true,
    });
  }

  const rawRecord = rawJson as Record<string, unknown>;
  validateRequestBillingMultipliers(rawRecord, {isImageRequest: false});

  // 1. Anthropic Messages (`POST /v1/messages`)
  if (isAnthropicEndpoint) {
    const claudeReq = createClaudeRequest({
      ...(rawRecord as unknown as ClaudeRequest),
      model: originModelName || String(rawRecord.model ?? ''),
    });
    if (!Array.isArray(claudeReq.messages) || claudeReq.messages.length === 0) {
      throw new NewApiError('field messages is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    return {
      relayFormat: RELAY_FORMAT_CLAUDE,
      relayMode: effectiveMode,
      isStream: Boolean(claudeReq.stream),
      shouldIncludeUsage: true,
      reasoningEffort:
        isPlainRecord(claudeReq.output_config) &&
        typeof claudeReq.output_config.effort === 'string'
          ? claudeReq.output_config.effort
          : '',
      imageRequestCount: 0,
      tokenCountMeta: extractClaudeTokenCountMeta(claudeReq),
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const attemptDto = structuredClone(claudeReq);
        applyReasoningModelSuffix(
          info,
          attemptDto as unknown as Record<string, unknown>,
          ctx.optionCenter,
          ctx.requestPluginHooks?.request,
        );
        applyChannelSystemPromptToClaude(info, attemptDto);

        if (
          shouldChatCompletionsUseResponses(
            ctx.optionCenter,
            info.getChannelId(),
            info.getChannelType(),
            info.originModelName,
            false,
          )
        ) {
          info.relayMode = RelayMode.Responses;
          return runAutoUpgradeToResponsesPipeline({
            req: curReq,
            info,
            adaptor,
            preConvertedDto: attemptDto as unknown as Record<string, unknown>,
            ctx,
          });
        }

        const converted = await adaptor.convertClaudeRequest(
          curReq,
          info,
          attemptDto,
        );
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: serializeConvertedRequestDto(converted),
          ctx,
          isResponsesTarget: false,
        });
      },
    };
  }

  // 2. OpenAI Responses (`POST /v1/responses`)
  if (effectiveMode === RelayMode.Responses) {
    const respReq = createOpenAIResponsesRequest({
      ...(rawRecord as unknown as OpenAIResponsesRequest),
      model: originModelName || String(rawRecord.model ?? ''),
    });
    if (
      respReq.input === undefined ||
      respReq.input === null ||
      (typeof respReq.input === 'string' && respReq.input === '')
    ) {
      throw new NewApiError('field input is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    return {
      relayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
      relayMode: effectiveMode,
      isStream: Boolean(respReq.stream),
      shouldIncludeUsage: true,
      reasoningEffort:
        typeof respReq.reasoning?.effort === 'string'
          ? respReq.reasoning.effort
          : '',
      imageRequestCount: 0,
      tokenCountMeta: extractOpenAIResponsesTokenCountMeta(respReq),
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const attemptDto = structuredClone(respReq);
        applyReasoningModelSuffix(
          info,
          attemptDto as unknown as Record<string, unknown>,
          ctx.optionCenter,
          ctx.requestPluginHooks?.request,
        );
        const converted = await adaptor.convertOpenAIResponsesRequest(
          curReq,
          info,
          attemptDto,
        );
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: serializeConvertedRequestDto(converted),
          ctx,
          isResponsesTarget: true,
        });
      },
    };
  }

  // 3. OpenAI Responses Compaction (`POST /v1/responses/compact`)
  if (effectiveMode === RelayMode.ResponsesCompact) {
    const compactReq: OpenAIResponsesCompactionRequest = {
      ...(rawRecord as unknown as OpenAIResponsesCompactionRequest),
      model: originModelName || String(rawRecord.model ?? ''),
    };
    return {
      relayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
      relayMode: effectiveMode,
      isStream: false,
      shouldIncludeUsage: true,
      reasoningEffort: '',
      imageRequestCount: 0,
      tokenCountMeta: extractResponsesCompactionTokenCountMeta(compactReq),
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const chType = info.getChannelType();
        const {apiType} = channelTypeToApiType(
          chType,
          Boolean(info.channelMeta?.channelSetting.task_plugin_key),
        );
        if (!supportsResponsesCompact(chType, apiType)) {
          throw new NewApiError(
            'responses/compact endpoint is not supported by this channel',
            {
              statusCode: 400,
              errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
              errorType: 'invalid_request_error',
              skipRetry: true,
            },
          );
        }
        const attemptDto = structuredClone(compactReq);
        const converted = await adaptor.convertOpenAIResponsesRequest(
          curReq,
          info,
          attemptDto,
        );
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: serializeConvertedRequestDto(converted),
          ctx,
          isResponsesTarget: false,
        });
      },
    };
  }

  // 4. Google Gemini (`POST /v1beta/models/*path` & `POST /v1/models/*path`)
  if (effectiveMode === RelayMode.Gemini) {
    const isEmbedAction =
      rawPathname.includes(':embedContent') ||
      rawPathname.includes(':batchEmbedContents');
    const isStreamAction =
      rawPathname.includes(':streamGenerateContent') ||
      Boolean(rawRecord.stream);
    const gemReq = createGeminiChatRequest(rawRecord);
    return {
      relayFormat: RELAY_FORMAT_GEMINI,
      relayMode: effectiveMode,
      isStream: isStreamAction,
      shouldIncludeUsage: true,
      reasoningEffort:
        typeof gemReq.generationConfig?.thinkingConfig?.thinkingLevel ===
        'string'
          ? gemReq.generationConfig.thinkingConfig.thinkingLevel.toLowerCase()
          : '',
      imageRequestCount: 0,
      tokenCountMeta: isEmbedAction
        ? EMPTY_TOKEN_COUNT_META
        : extractGeminiTokenCountMeta(gemReq),
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        if (isEmbedAction) {
          return runStandardPostConvertPipeline({
            req: curReq,
            info,
            adaptor,
            jsonText: JSON.stringify(rawRecord),
            ctx,
            isResponsesTarget: false,
          });
        }
        const attemptDto = structuredClone(gemReq);
        applyReasoningModelSuffix(
          info,
          attemptDto as unknown as Record<string, unknown>,
          ctx.optionCenter,
          ctx.requestPluginHooks?.request,
        );
        applyChannelSystemPromptToGemini(info, attemptDto);
        const converted = await adaptor.convertGeminiRequest(
          curReq,
          info,
          attemptDto,
        );
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: serializeConvertedRequestDto(converted),
          ctx,
          isResponsesTarget: false,
        });
      },
    };
  }

  // 5. AlphaSearch & DeepSeek Tools (`POST /v1/alpha/search`, `POST /v1/tools/{search,fetch}`)
  if (
    effectiveMode === RelayMode.AlphaSearch ||
    effectiveMode === RelayMode.ToolsSearch ||
    effectiveMode === RelayMode.ToolsFetch
  ) {
    if (effectiveMode === RelayMode.ToolsFetch) {
      if (typeof rawRecord.url !== 'string' || rawRecord.url.trim() === '') {
        throw new NewApiError('field url is required', {
          statusCode: 400,
          errorType: 'invalid_request_error',
          errorCode: ERROR_CODE_INVALID_REQUEST,
          skipRetry: true,
          localError: true,
        });
      }
    } else if (
      typeof rawRecord.query !== 'string' ||
      rawRecord.query.trim() === ''
    ) {
      throw new NewApiError('field query is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    return {
      relayFormat: RELAY_FORMAT_OPENAI,
      relayMode: effectiveMode,
      isStream: false,
      shouldIncludeUsage: false,
      reasoningEffort: '',
      imageRequestCount: 0,
      tokenCountMeta: EMPTY_TOKEN_COUNT_META,
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const cloned = structuredClone(rawRecord);
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: JSON.stringify(cloned),
          ctx,
          isResponsesTarget: false,
        });
      },
    };
  }

  // 6. Embeddings (`POST /v1/embeddings` & `POST /v1/engines/:model/embeddings`)
  if (effectiveMode === RelayMode.Embeddings) {
    const embReq = rawRecord as unknown as EmbeddingRequest;
    embReq.model = originModelName || embReq.model;
    if (embReq.input === undefined || embReq.input === null) {
      throw new NewApiError('field input is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    return {
      relayFormat: RELAY_FORMAT_EMBEDDING,
      relayMode: effectiveMode,
      isStream: false,
      shouldIncludeUsage: true,
      reasoningEffort: '',
      imageRequestCount: 0,
      tokenCountMeta: extractEmbeddingTokenCountMeta(embReq),
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const converted = await adaptor.convertEmbeddingRequest(
          curReq,
          info,
          embReq,
        );
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: serializeConvertedRequestDto(converted),
          ctx,
          isResponsesTarget: false,
        });
      },
    };
  }

  // 7. Rerank (`POST /v1/rerank`)
  if (effectiveMode === RelayMode.Rerank) {
    const rerankReq = rawRecord as unknown as RerankRequest;
    rerankReq.model = originModelName || rerankReq.model;
    if (typeof rerankReq.query !== 'string' || rerankReq.query.trim() === '') {
      throw new NewApiError('field query is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    if (
      !Array.isArray(rerankReq.documents) ||
      rerankReq.documents.length === 0
    ) {
      throw new NewApiError('field documents must be a non-empty array', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    return {
      relayFormat: RELAY_FORMAT_RERANK,
      relayMode: effectiveMode,
      isStream: false,
      shouldIncludeUsage: true,
      reasoningEffort: '',
      imageRequestCount: 0,
      tokenCountMeta: extractRerankTokenCountMeta(rerankReq),
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const converted = (await adaptor.convertRerankRequest(
          curReq,
          effectiveMode,
          rerankReq,
        )) as Record<string, unknown>;
        if (isPlainRecord(converted) && 'model' in converted) {
          converted.model = info.getUpstreamModelName();
        }
        return runStandardPostConvertPipeline({
          req: curReq,
          info,
          adaptor,
          jsonText: serializeConvertedRequestDto(converted),
          ctx,
          isResponsesTarget: false,
        });
      },
    };
  }

  // 9. OpenAI Chat Completions, Legacy Completions, and Moderations
  const oaiReq = rawRecord as GeneralOpenAIRequest;
  oaiReq.model = originModelName || oaiReq.model;

  if (effectiveMode === RelayMode.ChatCompletions) {
    const hasMessages =
      Array.isArray(oaiReq.messages) && oaiReq.messages.length > 0;
    const hasFim = oaiReq.prefix !== undefined || oaiReq.suffix !== undefined;
    if (!hasMessages && !hasFim) {
      throw new NewApiError('field messages is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
  } else if (effectiveMode === RelayMode.Completions) {
    if (
      oaiReq.prompt === undefined ||
      oaiReq.prompt === null ||
      oaiReq.prompt === ''
    ) {
      throw new NewApiError('field prompt is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
  } else if (effectiveMode === RelayMode.Moderations) {
    if (
      oaiReq.input === undefined ||
      oaiReq.input === null ||
      oaiReq.input === ''
    ) {
      throw new NewApiError('field input is required', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
    oaiReq.stream = false;
  }

  if (oaiReq.web_search_options) {
    const sz = oaiReq.web_search_options.search_context_size ?? '';
    if (sz === '') {
      oaiReq.web_search_options.search_context_size = 'medium';
    } else if (sz !== 'low' && sz !== 'medium' && sz !== 'high') {
      throw new NewApiError('invalid web_search_options.search_context_size', {
        statusCode: 400,
        errorType: 'invalid_request_error',
        errorCode: ERROR_CODE_INVALID_REQUEST,
        skipRetry: true,
        localError: true,
      });
    }
  }

  const shouldIncludeUsage =
    oaiReq.stream_options?.include_usage === undefined
      ? true
      : Boolean(oaiReq.stream_options.include_usage);

  return {
    relayFormat: RELAY_FORMAT_OPENAI,
    relayMode: effectiveMode,
    isStream: Boolean(oaiReq.stream),
    shouldIncludeUsage,
    reasoningEffort:
      typeof oaiReq.reasoning_effort === 'string'
        ? oaiReq.reasoning_effort
        : '',
    imageRequestCount: 1,
    tokenCountMeta: extractOpenAITokenCountMeta(oaiReq),
    buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
      const attemptDto = structuredClone(oaiReq);
      applyReasoningModelSuffix(
        info,
        attemptDto as Record<string, unknown>,
        ctx.optionCenter,
        ctx.requestPluginHooks?.request,
      );
      if (effectiveMode === RelayMode.ChatCompletions) {
        applyChannelSystemPromptToOpenAI(info, attemptDto);
      }

      if (
        effectiveMode === RelayMode.ChatCompletions &&
        shouldChatCompletionsUseResponses(
          ctx.optionCenter,
          info.getChannelId(),
          info.getChannelType(),
          info.originModelName,
          false,
        )
      ) {
        info.relayMode = RelayMode.Responses;
        return runAutoUpgradeToResponsesPipeline({
          req: curReq,
          info,
          adaptor,
          preConvertedDto: attemptDto as Record<string, unknown>,
          ctx,
        });
      }

      const converted = await adaptor.convertOpenAIRequest(
        curReq,
        info,
        attemptDto,
      );
      return runStandardPostConvertPipeline({
        req: curReq,
        info,
        adaptor,
        jsonText: serializeConvertedRequestDto(converted),
        ctx,
        isResponsesTarget: false,
      });
    },
  };
}

/**
 * Phase 5 multi-protocol sync + SSE streaming relay service supporting all 4 text protocols
 * (`openai`, `openai_responses`, `claude`, `gemini`), 51 text channel types, passthrough mode,
 * automatic Chat/Claude -> Responses upgrade, `@` model modifiers, `removeDisabledFields`,
 * and declarative `ParamOverride` / `HeaderOverride` (`new-api/controller/relay.go`, `relay/`).
 */
export class RelayService {
  constructor(private readonly deps: RelayServiceDeps) {
    this.configureMediaResolver();
  }

  private configureMediaResolver(): void {
    const fetchImpl = this.deps.fetchFn ?? fetch;
    setMediaResolver({
      getBase64Data: async (source: FileSource) => {
        if (source.base64Data) {
          return {
            base64Data: source.base64Data,
            mimeType:
              source.mimeType ||
              sniffMimeTypeFromBytes(Buffer.from(source.base64Data, 'base64')),
          };
        }
        const url = source.url ?? '';
        if (url.startsWith('data:')) {
          return decodeDataUrlString(url);
        }
        const resp = await fetchImpl(url, {method: 'GET', redirect: 'manual'});
        if (!resp.ok) {
          throw new Error(`failed to fetch media URL: HTTP ${resp.status}`);
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const headerCt = (resp.headers.get('content-type') ?? '')
          .split(';')[0]!
          .trim();
        return {
          base64Data: Buffer.from(bytes).toString('base64'),
          mimeType: headerCt || sniffMimeTypeFromBytes(bytes),
        };
      },
      decodeBase64FileData: async (base64String: string) =>
        decodeDataUrlString(base64String),
    });
  }

  private getAdaptorRuntimeDeps(): AdaptorRuntimeDeps {
    return {
      optionCenter: this.deps.optionCenter,
      fetchFn: this.deps.fetchFn,
      forceStreamOption: this.deps.config.forceStreamOption,
      azureDefaultApiVersion: this.deps.config.azureDefaultApiVersion,
      relayTimeoutSeconds: this.deps.config.relayTimeoutSeconds,
      streamingTimeoutSeconds: this.deps.config.streamingTimeoutSeconds,
      streamScannerMaxBufferMb: this.deps.config.streamScannerMaxBufferMb,
      pingIntervalEnabled: this.deps.optionCenter.getBool(
        'general_setting.ping_interval_enabled',
        false,
      ),
      pingIntervalSeconds: this.deps.optionCenter.getInt(
        'general_setting.ping_interval_seconds',
        60,
      ),
    };
  }

  private createAdaptorForChannel(
    channelType: number,
    hasProviderPlugin = false,
  ): ChannelAdaptor {
    const {apiType} = channelTypeToApiType(channelType, hasProviderPlugin);
    const adaptor = getAdaptor(apiType, this.getAdaptorRuntimeDeps());
    if (!adaptor) {
      throw new NewApiError(
        `No adaptor available for channel type ${channelType}`,
        {
          statusCode: 500,
          errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
          skipRetry: true,
        },
      );
    }
    return adaptor;
  }

  private getBillingSessionDeps(): BillingSessionDeps {
    return {
      store: this.deps.quotaStore,
      optionCenter: this.deps.optionCenter,
      notificationService: this.deps.notificationService,
      subscriptionHooks: this.deps.subscriptionHooks,
      onLog: this.deps.onLog,
    };
  }

  private async settleRelayConsumption(
    info: RelayInfo,
    channelId: number,
    usage: Usage,
    upstreamRequestId: string | undefined,
  ): Promise<void> {
    const summary = calculateTextQuotaSummary({
      billingModelName: info.getBillingModelName(),
      priceData: info.priceData,
      tieredSnapshot: info.tieredSnapshot,
      usage,
      estimatePromptTokens: info.getEstimatePromptTokens(),
      finalRequestRelayFormat:
        info.requestConversionChain.at(-1) ?? info.relayFormat,
      channelType: info.channelMeta?.channelType ?? 0,
      isResponsesMode: info.relayMode === RelayMode.Responses,
      builtInToolCounts: info.builtInToolCounts,
      optionCenter: this.deps.optionCenter,
      onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
      onWarn: (msg) =>
        this.deps.onLog?.(`[WARN] [request_id=${info.requestId}] ${msg}`),
    });

    if (info.isImageRequest) {
      const imgSettle = calculateImageSettlementQuota({
        priceData: info.priceData,
        tieredSnapshot: info.tieredSnapshot,
        chargedImageCount:
          info.settledImageCount ?? Math.max(1, info.imageRequestCount),
        usage,
        optionCenter: this.deps.optionCenter,
        onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
      });
      summary.quota = imgSettle.quota;
      info.noteQuotaClamp(imgSettle.clamp ?? summary.firstClamp);
    } else {
      info.noteQuotaClamp(summary.firstClamp);
    }

    await this.deps.quotaStore.updateUserUsedQuotaAndRequestCount(
      info.userId,
      summary.quota,
    );
    if (summary.quota > 0) {
      await this.deps.quotaStore.updateChannelUsedQuota(
        channelId,
        summary.quota,
      );
    }

    await settleBilling(info, summary.quota, this.getBillingSessionDeps());

    const useTimeSeconds = Math.floor((Date.now() - info.startTimeMs) / 1000);
    const userGroupRatio = info.priceData.groupRatioInfo.hasSpecialRatio
      ? info.priceData.groupRatioInfo.groupSpecialRatio
      : -1;

    await this.deps.logService.recordConsumeLog({
      info,
      channelId,
      promptTokens: summary.promptTokens,
      completionTokens: summary.completionTokens,
      quota: summary.quota,
      useTimeSeconds,
      upstreamRequestId,
      modelRatio: summary.modelRatio,
      groupRatio: summary.groupRatio,
      completionRatio: summary.completionRatio,
      cacheTokens: summary.cacheTokens,
      cacheRatio: summary.cacheRatio,
      modelPrice: summary.modelPrice,
      userGroupRatio,
      quotaSummary: summary,
    });

    this.deps.quotaAnalytics?.recordQuotaSample({
      userId: info.userId,
      username: info.username,
      tokenId: info.tokenId,
      tokenName: info.tokenName,
      modelName: info.getBillingModelName() || info.originModelName,
      group: info.usingGroup,
      channelId,
      nodeName: this.deps.config.nodeIdentity.name,
      quota: summary.quota,
      tokenUsed: summary.promptTokens + summary.completionTokens,
    });
  }

  private async maybeAutoEnableChannel(
    channelId: number,
    usingKey: string,
    observedStatusBeforeRequest: number,
  ): Promise<void> {
    const autoEnableOn = this.deps.optionCenter.getBool(
      'AutomaticEnableChannelEnabled',
      false,
    );
    if (!autoEnableOn) {
      return;
    }

    let statusToCheck = observedStatusBeforeRequest;
    if (statusToCheck !== CHANNEL_STATUS_AUTO_DISABLED) {
      const dbRow = await findChannelById(this.deps.db, channelId, false);
      if (dbRow) {
        statusToCheck = dbRow.status;
      }
    }

    if (shouldEnableChannel(null, statusToCheck, autoEnableOn)) {
      await this.deps.channelCache.updateChannelOrKeyStatus({
        channelId,
        usingKey,
        status: CHANNEL_STATUS_ENABLED,
        reason: '',
      });
      void this.deps.notificationService
        ?.notifyChannelWatchers(NotifyType.ChannelUpdate, () => ({
          subject: `Channel #${channelId} automatically enabled`,
          content: `Channel #${channelId} has recovered and been automatically re-enabled.`,
        }))
        .catch(() => undefined);
    }
  }

  private processChannelFailure(
    info: RelayInfo,
    selected: SelectedChannelState,
    err: NewApiError,
    upstreamRequestId: string | undefined,
  ): void {
    const maskedReason = err.maskSensitiveErrorWithStatusCode([
      selected.apiKey,
      selected.baseUrl,
    ]);
    this.deps.onLog?.(
      `[RELAY_ERR] channel #${selected.channelId} (${selected.channelName}) status=${err.statusCode}: ${maskedReason}`,
    );

    const autoDisableOn = this.deps.optionCenter.getBool(
      'AutomaticDisableChannelEnabled',
      false,
    );
    const shouldDisable = shouldDisableChannel({
      err,
      autoBan: selected.autoBan,
      automaticDisableChannelEnabled: autoDisableOn,
      automaticDisableStatusCodesRaw: this.deps.optionCenter.get(
        'AutomaticDisableStatusCodes',
      ),
      automaticDisableKeywordsRaw: this.deps.optionCenter.get(
        'AutomaticDisableKeywords',
      ),
    });

    if (shouldDisable) {
      void this.deps.affinityService
        ?.notifyChannelDisabled(selected.channelId)
        .catch(() => undefined);
      this.deps.onChannelAutoDisabled?.(selected.channelId);
      void this.deps.channelCache
        .updateChannelOrKeyStatus({
          channelId: selected.channelId,
          usingKey: selected.isMultiKey ? selected.apiKey : '',
          status: CHANNEL_STATUS_AUTO_DISABLED,
          reason: maskedReason,
        })
        .then(() =>
          this.deps.notificationService?.notifyChannelWatchers(
            NotifyType.ChannelUpdate,
            () => ({
              subject: `Channel #${selected.channelId} (${selected.channelName}) disabled`,
              content: `Channel #${selected.channelId} (${selected.channelName}) was automatically disabled: ${maskedReason}`,
            }),
          ),
        )
        .catch((disableErr) => {
          this.deps.onLog?.(
            `[CHANNEL_DISABLE_ERR] channel #${selected.channelId}: ${disableErr instanceof Error ? disableErr.message : String(disableErr)}`,
          );
        });
    }

    const useTimeSeconds = Math.floor((Date.now() - info.startTimeMs) / 1000);
    void this.deps.logService
      .recordRelayErrorLog({
        info,
        channelId: selected.channelId,
        maskedErrorContent: maskedReason,
        errorType: err.errorType,
        errorCode: err.errorCode,
        statusCode: err.statusCode,
        recordErrorLog: err.isRecordErrorLog(),
        useTimeSeconds,
        upstreamRequestId,
      })
      .catch(() => undefined);
  }

  /** Executes the full multi-protocol sync/SSE relay request with immediate retry loop. */
  async handleRelayRequest(req: Request, res: Response): Promise<void> {
    const ctx = getRequestContext(req);
    const relayAuth = ctx.relayAuth;
    const initialChannel = ctx.selectedChannel;
    if (!relayAuth || !initialChannel) {
      sendOpenAiError(res, 401, 'Invalid token');
      return;
    }

    const startTimeMs = Date.now();
    const rawOriginalUrl = req.originalUrl || req.url;
    const rawPathname = rawOriginalUrl.split('?')[0] || req.path;
    const relayMode = path2RelayMode(rawOriginalUrl);

    const storage = await getOrLoadRequestBodyStorage(req, {
      diskCacheEnabled: this.deps.optionCenter.getBool(
        'performance_setting.disk_cache_enabled',
        false,
      ),
      diskCacheThresholdMb: this.deps.optionCenter.getInt(
        'performance_setting.disk_cache_threshold_mb',
        10,
      ),
      diskCacheMaxSizeMb: this.deps.optionCenter.getInt(
        'performance_setting.disk_cache_max_size_mb',
        1024,
      ),
      diskCachePath: this.deps.optionCenter.get(
        'performance_setting.disk_cache_path',
      ),
    });

    const rawBodyBytes = await storage.bytes();
    let parsedProtocol: ParsedProtocolPayload;
    try {
      parsedProtocol = await parseAndValidateProtocolPayload({
        req,
        rawBytes: rawBodyBytes,
        relayMode,
        rawPathname,
        originModelName: initialChannel.originModelName,
        requestPluginHooks: this.deps.requestPluginHooks,
      });
    } catch (err) {
      const apiErr =
        err instanceof NewApiError
          ? err
          : new NewApiError(
              err instanceof Error ? err.message : 'Invalid request',
              {
                statusCode: 400,
                errorType: 'invalid_request_error',
                errorCode: ERROR_CODE_INVALID_REQUEST,
                skipRetry: true,
                localError: true,
              },
            );
      sendOpenAiError(
        res,
        apiErr.statusCode,
        apiErr.message,
        String(apiErr.errorCode),
        apiErr.errorType || 'invalid_request_error',
      );
      return;
    }

    const isPlayground = rawOriginalUrl.startsWith('/pg');
    const recordIpLog = this.parseRecordIpLog(relayAuth.user.setting);

    const info = new RelayInfo({
      requestId: ctx.requestId,
      userId: relayAuth.user.id,
      username: relayAuth.user.username,
      userGroup: relayAuth.user.group || 'default',
      usingGroup: initialChannel.selectedGroup || relayAuth.usingGroup,
      recordIpLog,
      clientIp: ctx.clientIp,
      tokenId: isPlayground ? 0 : relayAuth.token.id,
      tokenKey: isPlayground ? '' : relayAuth.token.key,
      tokenName: isPlayground
        ? `playground-${initialChannel.selectedGroup || relayAuth.usingGroup}`
        : relayAuth.token.name,
      tokenGroup: relayAuth.usingGroup,
      tokenUnlimited: isPlayground ? false : relayAuth.token.unlimitedQuota,
      isPlayground,
      relayMode: parsedProtocol.relayMode,
      relayFormat: parsedProtocol.relayFormat,
      rawOriginalUrl,
      originModelName: initialChannel.originModelName,
      startTimeMs,
    });
    info.isStream = parsedProtocol.isStream;
    info.shouldIncludeUsage = parsedProtocol.shouldIncludeUsage;
    info.reasoningEffort = parsedProtocol.reasoningEffort;
    info.isClaudeBetaQuery = req.query.beta === 'true';
    info.isImageRequest =
      parsedProtocol.relayMode === RelayMode.ImagesGenerations ||
      parsedProtocol.relayMode === RelayMode.ImagesEdits;
    info.imageRequestCount = parsedProtocol.imageRequestCount;
    info.userEmail = relayAuth.user.email;
    info.userSetting = relayAuth.user.parsedSetting;
    info.userQuota = relayAuth.user.quota;
    info.tokenRemainQuota = isPlayground ? 0 : relayAuth.token.remainQuota;
    info.activeToolPriceIndex = buildToolPriceIndex(
      this.deps.optionCenter.get(TOOL_PRICE_OPTION_KEY),
    );

    try {
      info.estimatePromptTokens = await estimateRequestToken(
        {
          model: info.originModelName,
          relayFormat: info.relayFormat,
          relayMode: info.relayMode,
          isStream: info.isStream,
          meta: parsedProtocol.tokenCountMeta,
          audioDurationSeconds: parsedProtocol.audioDurationSeconds,
        },
        {
          countToken: this.deps.config.countToken,
          getMediaToken: this.deps.config.getMediaToken,
          getMediaTokenNotStream: this.deps.config.getMediaTokenNotStream,
          fetchFn: this.deps.fetchFn,
        },
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to estimate request tokens';
      sendOpenAiError(res, 400, msg, ERROR_CODE_COUNT_TOKEN_FAILED);
      return;
    }

    // Two-phase billing preparation & atomic pre-consumption (`prepareRequestBilling`)
    const isMultipartInput = (req.header('content-type') ?? '')
      .toLowerCase()
      .includes('multipart/form-data');
    const requestContext = {
      rawBodyJson:
        !isMultipartInput && rawBodyBytes.length > 0
          ? rawBodyBytes.toString('utf8')
          : undefined,
      headers: req.headers,
    };
    try {
      const prepared = prepareModelPricing({
        originModelName: info.originModelName,
        userGroup: info.userGroup,
        usingGroup: info.usingGroup,
        promptTokens: info.estimatePromptTokens,
        relayFormat: info.relayFormat,
        userSetting: info.userSetting,
        tokenCountMeta: parsedProtocol.tokenCountMeta,
        isImageRequest: info.isImageRequest,
        imageRequestN: info.imageRequestCount,
        requestContext,
        optionCenter: this.deps.optionCenter,
        onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
      });
      info.billingModelName = prepared.billingModelName;
      info.priceData = prepared.priceData;
      info.tieredSnapshot = prepared.tieredSnapshot;

      if (!info.priceData.freeModel) {
        await preConsumeBilling(
          info.priceData.quotaToPreConsume,
          info,
          this.getBillingSessionDeps(),
        );
      }
    } catch (err) {
      const apiErr =
        err instanceof NewApiError
          ? err
          : new NewApiError(err instanceof Error ? err.message : String(err), {
              statusCode: 400,
              errorCode: ERROR_CODE_INVALID_REQUEST,
            });
      const msgWithReqId = ctx.requestId
        ? `${apiErr.message} (request id: ${ctx.requestId})`
        : apiErr.message;
      sendOpenAiError(
        res,
        apiErr.statusCode || 400,
        msgWithReqId,
        String(apiErr.errorCode || ''),
        apiErr.errorType || 'new_api_error',
      );
      return;
    }

    const retryTimes = Math.max(
      0,
      this.deps.optionCenter.getInt('RetryTimes', 0),
    );
    const retryParam = initialChannel.retryParam;
    const constraints = relayAuth.constraints ?? new ChannelConstraints();

    const pingEnabled = this.deps.optionCenter.getBool(
      'general_setting.ping_interval_enabled',
      false,
    );
    const pingIntervalSec = this.deps.optionCenter.getInt(
      'general_setting.ping_interval_seconds',
      60,
    );

    let lastError: NewApiError | null = null;
    let currentSelected: SelectedChannelState = initialChannel;
    let totalIterations = 0;
    const maxSafetyIterations = Math.max(20, (retryTimes + 1) * 10);

    for (
      ;
      retryParam.getRetry() <= retryTimes &&
      totalIterations < maxSafetyIterations;
      retryParam.increaseRetry()
    ) {
      const isFirstAttempt = totalIterations === 0;
      totalIterations += 1;
      info.retryIndex = retryParam.getRetry();
      info.relayMode = parsedProtocol.relayMode;
      info.reasoningEffort = parsedProtocol.reasoningEffort;

      if (!isFirstAttempt) {
        const reselection = await selectChannelForRequest({
          channelCache: this.deps.channelCache,
          optionCenter: this.deps.optionCenter,
          constraints,
          modelName: info.originModelName,
          retryParam,
          affinityResolver: this.deps.affinityResolver,
          onWarnLog: this.deps.onLog,
        });

        if (!reselection.ok) {
          lastError = new NewApiError(reselection.error.message, {
            statusCode: reselection.error.statusCode,
            errorCode: ERROR_CODE_GET_CHANNEL_FAILED,
            skipRetry: true,
          });
          break;
        }

        try {
          currentSelected = await setupContextForSelectedChannel({
            channelCache: this.deps.channelCache,
            channel: reselection.channel,
            originModelName: info.originModelName,
            selectedGroup: reselection.selectedGroup || info.usingGroup,
            retryParam,
          });
          if (info.isPlayground) {
            info.tokenName = `playground-${currentSelected.selectedGroup}`;
          }
          if (
            currentSelected.selectedGroup &&
            currentSelected.selectedGroup !== info.usingGroup
          ) {
            const nextGroupRatio = resolveGroupRatioInfo(
              this.deps.optionCenter,
              info.userGroup,
              currentSelected.selectedGroup,
            );
            info.priceData.groupRatioInfo = nextGroupRatio;
            if (info.tieredSnapshot) {
              const recalc = recalculateTieredQuotaForGroup(
                info.tieredSnapshot,
                nextGroupRatio,
                this.deps.optionCenter.getBool(
                  'quota_setting.enable_free_model_pre_consume',
                  true,
                ),
                (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
              );
              info.priceData.quotaToPreConsume = recalc.preConsumedQuota;
              info.priceData.freeModel = recalc.freeModel;
              if (info.billing && recalc.preConsumedQuota > 0) {
                await info.billing.reserve(recalc.preConsumedQuota);
              }
            }
          }
          updateRequestContext(req, {selectedChannel: currentSelected});
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Failed to initialize channel';
          const isCycle = msg === 'model_mapping_contains_cycle';
          const initErr = new NewApiError(msg, {
            statusCode: 500,
            errorCode: isCycle
              ? ERROR_CODE_CHANNEL_MODEL_MAPPED_ERROR
              : ERROR_CODE_CHANNEL_NO_AVAILABLE_KEY,
          });
          lastError = initErr;
          this.processChannelFailure(
            info,
            currentSelected,
            initErr,
            ctx.upstreamRequestId,
          );
          const decision = decideRelayRetry({
            err: initErr,
            remainingRetryTimes: retryTimes - retryParam.getRetry(),
            constraints,
            automaticRetryStatusCodesRaw: this.deps.optionCenter.get(
              'AutomaticRetryStatusCodes',
            ),
          });
          if (decision.action !== 'retry') {
            break;
          }
          continue;
        }
      }

      // Rewind `BodyStorage` for this attempt without copying (`BodyStorage.newReader()`)
      const rewoundReader = storage.newReader();
      rewoundReader.destroy();

      const preAttemptCached = await this.deps.channelCache.cacheGetChannel(
        currentSelected.channelId,
      );
      const observedStatusBefore =
        preAttemptCached?.row.status ?? CHANNEL_STATUS_ENABLED;

      const meta = info.initChannelMeta(currentSelected);
      if (isGlobalPassThroughRequestEnabled(this.deps.optionCenter)) {
        meta.channelSetting = {
          ...meta.channelSetting,
          pass_through_body_enabled: true,
        };
      }
      const affinitySession = ctx.affinitySession;
      if (affinitySession?.matched) {
        for (const [hk, hv] of Object.entries(affinitySession.passHeaders)) {
          info.requestPluginHeaders.push({
            action: 'set',
            name: hk,
            value: hv,
          });
        }
      }
      info.setConvOptions(
        buildRelayConvOptions(
          this.deps.optionCenter,
          currentSelected.channelType,
          currentSelected.otherSettings,
        ),
      );

      let attemptError: NewApiError | null = null;
      let attemptUsage: Usage | null = null;

      try {
        const adaptor = this.createAdaptorForChannel(
          currentSelected.channelType,
          Boolean(currentSelected.setting.task_plugin_key),
        );
        adaptor.init(info);

        const passThroughActive = Boolean(
          info.channelMeta?.channelSetting.pass_through_body_enabled,
        );

        // Validate raw override JSON syntax before sending (`channel:param_override_invalid` / `channel:header_override_invalid`)
        if (
          !passThroughActive &&
          currentSelected.paramOverrideRaw.trim() !== '' &&
          currentSelected.paramOverrideRaw.trim() !== '{}' &&
          info.channelMeta?.paramOverride === null
        ) {
          throw new NewApiError('invalid channel param_override JSON', {
            statusCode: 500,
            errorCode: 'channel:param_override_invalid',
          });
        }
        if (
          currentSelected.headerOverrideRaw.trim() !== '' &&
          currentSelected.headerOverrideRaw.trim() !== '{}' &&
          info.channelMeta?.headersOverride === null
        ) {
          throw new NewApiError('invalid channel header_override JSON', {
            statusCode: 500,
            errorCode: 'channel:header_override_invalid',
          });
        }

        let outboundBody: Uint8Array | string;
        if (passThroughActive) {
          info.passThroughUncheckedStages = [
            'model_modifiers',
            'protocol_conversion',
            'remove_disabled_fields',
            'param_override',
            'finalize_responses_request',
          ];
          await this.deps.requestPluginHooks?.passThrough?.(
            req,
            info,
            rawBodyBytes,
          );
          outboundBody = rawBodyBytes;
        } else {
          outboundBody = await parsedProtocol.buildAttemptBody(
            req,
            adaptor,
            info,
            rawBodyBytes,
            {
              optionCenter: this.deps.optionCenter,
              requestPluginHooks: this.deps.requestPluginHooks,
            },
          );
        }

        if (info.isImageRequest) {
          const outImgCount = extractOutboundImageCount({
            outboundBody,
            contentType:
              info.outboundContentTypeOverride ?? req.header('Content-Type'),
            adaptor,
          });
          await recheckOutboundImageBilling({
            info,
            outboundImageCount: outImgCount,
            optionCenter: this.deps.optionCenter,
            onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
          });
        }

        if (
          info.isStream &&
          pingEnabled &&
          !info.disablePing &&
          !info.earlyKeepAlive
        ) {
          info.earlyKeepAlive = new EarlyStreamKeepAlive(res, pingIntervalSec);
        }

        // 1. Outbound HTTP call: transport failures throw `NewApiError(do_request_failed)` and MUST NOT run `status_code_mapping`!
        const upstreamResp = await adaptor.doRequest(
          req,
          res,
          info,
          outboundBody,
          info.attemptAbortController.signal,
        );

        // 2. Non-2xx upstream HTTP status -> parse error + apply `status_code_mapping`
        if (upstreamResp.status < 200 || upstreamResp.status >= 300) {
          const httpErr = await parseUpstreamRelayError(upstreamResp, false);
          resetStatusCodeFromMapping(
            httpErr,
            currentSelected.statusCodeMappingRaw,
          );
          attemptError = httpErr;
        } else {
          // 3. 2xx upstream response -> `reply` plugin transform (sync or UTF-16 hold-back SSE) -> `doResponse`
          const transformedResp = this.deps.requestPluginHooks
            ?.transformUpstreamResponse
            ? await this.deps.requestPluginHooks.transformUpstreamResponse(
                req,
                info,
                upstreamResp,
              )
            : upstreamResp;
          const respResult = await adaptor.doResponse(
            req,
            res,
            transformedResp,
            info,
          );
          if (respResult.error) {
            resetStatusCodeFromMapping(
              respResult.error,
              currentSelected.statusCodeMappingRaw,
            );
            attemptError = respResult.error;
          } else {
            attemptUsage = respResult.usage;
          }
        }
      } catch (err) {
        if (err instanceof NewApiError) {
          attemptError = err;
        } else if (err instanceof ConversionLossError) {
          attemptError = new NewApiError(err.message, {
            statusCode: 400,
            errorCode: ERROR_CODE_INVALID_REQUEST,
            errorType: 'invalid_request_error',
            skipRetry: true,
          });
        } else {
          attemptError = new NewApiError(
            err instanceof Error ? err.message : String(err),
            {statusCode: 500},
          );
        }
      }

      if (!attemptError) {
        if (info.earlyKeepAlive) {
          await info.earlyKeepAlive.stop();
          info.earlyKeepAlive = null;
        }
        info.lastError = null;
        if (isStreamResponseFailed(info.streamStatus)) {
          (
            res.locals as {relayStreamResponseFailed?: boolean}
          ).relayStreamResponseFailed = true;
        }
        if (attemptUsage) {
          await this.settleRelayConsumption(
            info,
            currentSelected.channelId,
            attemptUsage,
            getRequestContext(req).upstreamRequestId,
          );
        } else if (info.billing) {
          await settleBilling(info, 0, this.getBillingSessionDeps());
        }
        await this.maybeAutoEnableChannel(
          currentSelected.channelId,
          currentSelected.isMultiKey ? currentSelected.apiKey : '',
          observedStatusBefore,
        );
        const latencyMs = Math.max(1, Date.now() - info.startTimeMs);
        const ttftMs = Math.max(0, Math.round(info.ttftMs()));
        const outToks = attemptUsage?.completion_tokens ?? 0;
        const cachedToks =
          attemptUsage?.prompt_tokens_details?.cached_tokens ?? 0;
        this.deps.perfMetricsService?.recordRelaySample({
          modelName: info.getBillingModelName() || info.originModelName,
          group: info.usingGroup,
          channelId: currentSelected.channelId,
          statusCode: 200,
          ttftMs: ttftMs > 0 ? ttftMs : latencyMs,
          latencyMs,
          outputTokens: outToks,
          generationDurationMs: latencyMs,
        });
        if (ctx.affinitySession?.matched && this.deps.affinityService) {
          await this.deps.affinityService.recordRequestSuccess({
            session: ctx.affinitySession,
            succeededChannelId: currentSelected.channelId,
            modelName: info.originModelName,
            usingGroup: info.usingGroup,
            promptCacheTokens: cachedToks,
          });
        }
        return;
      }

      // Normalize violation-fee markers BEFORE channel disable & retry decision (`violation_fee.go:NormalizeViolationFeeError`)
      attemptError = normalizeViolationFeeError(attemptError)!;

      lastError = attemptError;
      info.lastError = attemptError;
      this.processChannelFailure(
        info,
        currentSelected,
        attemptError,
        getRequestContext(req).upstreamRequestId,
      );

      // Once response bytes were already sent to the client (mid-stream failure), never retry on another channel!
      if (
        info.hasSentResponse() ||
        res.writableEnded ||
        Boolean(ctx.affinitySession?.skipRetryOnFailure)
      ) {
        break;
      }

      const remainingRetries = retryTimes - retryParam.getRetry();
      const decision = decideRelayRetry({
        err: attemptError,
        remainingRetryTimes: remainingRetries,
        constraints,
        automaticRetryStatusCodesRaw: this.deps.optionCenter.get(
          'AutomaticRetryStatusCodes',
        ),
      });

      if (decision.action !== 'retry') {
        break;
      }

      // If `channel:*` triggered a retry while `retry >= retryTimes`, hold `retry` so the loop condition allows reselection
      if (attemptError.isChannelError() && remainingRetries <= 0) {
        retryParam.setRetry(Math.max(0, retryTimes - 1));
      }
    }

    if (info.earlyKeepAlive) {
      await info.earlyKeepAlive.stop();
      info.earlyKeepAlive = null;
    }

    const finalErr = normalizeViolationFeeError(
      lastError ??
        new NewApiError('Relay request failed', {
          statusCode: 500,
        }),
    )!;
    this.deps.perfMetricsService?.recordRelaySample({
      modelName: info.getBillingModelName() || info.originModelName,
      group: info.usingGroup,
      channelId: currentSelected.channelId,
      statusCode: finalErr.statusCode || 500,
      errorCode: finalErr.errorCode || '',
      latencyMs: Math.max(1, Date.now() - info.startTimeMs),
    });

    // Refund pre-consumed reservation idempotently, then charge Grok violation fee if triggered (`refundFailedRequestBilling`)
    if (info.billing) {
      await info.billing.refund();
    }
    await chargeViolationFeeIfNeeded({
      info,
      channelId: currentSelected.channelId,
      apiErr: finalErr,
      upstreamRequestId: getRequestContext(req).upstreamRequestId,
      optionCenter: this.deps.optionCenter,
      store: this.deps.quotaStore,
      logService: this.deps.logService,
      notificationService: this.deps.notificationService,
      onLog: this.deps.onLog,
    });
    const maskedMessage = finalErr.maskSensitiveError([
      currentSelected.apiKey,
      currentSelected.baseUrl,
    ]);
    const finalMessageWithReqId = ctx.requestId
      ? `${maskedMessage} (request id: ${ctx.requestId})`
      : maskedMessage;

    const useAnthropicEnvelope = rawPathname.startsWith('/v1/messages');

    if (hasSseHeadersCommitted(res)) {
      (
        res.locals as {relayStreamResponseFailed?: boolean}
      ).relayStreamResponseFailed = true;
      await writeRelayStreamError(
        res,
        {
          message: finalMessageWithReqId,
          type: finalErr.errorType || 'new_api_error',
          param: finalErr.param || '',
          code: finalErr.errorCode || '',
        },
        useAnthropicEnvelope,
      );
      return;
    }

    if (!res.headersSent) {
      if (useAnthropicEnvelope) {
        res.status(finalErr.statusCode || 500).json({
          type: 'error',
          error: {
            type: finalErr.errorType || 'new_api_error',
            message: finalMessageWithReqId,
          },
        });
      } else {
        res.status(finalErr.statusCode || 500).json({
          error: {
            message: finalMessageWithReqId,
            type: finalErr.errorType || 'new_api_error',
            param: finalErr.param || '',
            code: finalErr.errorCode || '',
          },
        });
      }
    }
  }

  private parseRecordIpLog(settingRaw: string | undefined): boolean {
    if (!settingRaw) {
      return false;
    }
    try {
      const parsed = JSON.parse(settingRaw) as {record_ip_log?: unknown};
      return parsed?.record_ip_log === true;
    } catch {
      return false;
    }
  }
}
