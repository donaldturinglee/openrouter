import type {Request, Response} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_CHANNEL_INVALID_KEY,
  ERROR_CODE_DO_REQUEST_FAILED,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_EMBEDDING,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_RERANK,
  convertRequest,
  createEmptyUsage,
  createOpenAIChatRequest,
  createOpenAIResponsesRequest,
  createOpenAIStreamResponse,
  createOpenAITextResponse,
  isPlainRecord,
  isQwenThinkingBudgetModel,
  usageFromChatUsage,
  type ClaudeRequest,
  type EmbeddingRequest,
  type GeneralOpenAIRequest,
  type OpenAIResponsesRequest,
  type OpenAITextResponse,
  type RerankRequest,
} from '@openrouter/relaykit';

import {captureUpstreamRequestId} from '../../../framework/web/request_context.js';
import {resolveSyncImageChargeCount} from '../../billing_service/service/image_billing_service.js';
import {
  CHANNEL_SPECIAL_BASES,
  ChannelType,
} from '../../channel_service/domain/channel.js';
import {RelayMode, type RelayModeValue} from '../domain/relay_mode.js';
import {
  handleAudioRelayResponse,
  handleImageRelayResponse,
} from '../service/multimodal_relay_helper.js';
import {
  AZURE_NO_REMOVE_DOT_UNIX_SEC,
  OpenAIAdaptor,
} from '../service/openai_adaptor.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {
  hasSseHeadersCommitted,
  runStreamScannerHandler,
  setEventStreamHeaders,
  writeSseLine,
} from '../service/stream_scanner.js';
import {
  BaseChannelAdaptor,
  doStandardUpstreamRequest,
  setupCommonApiHeaders,
  type AdaptorRuntimeDeps,
} from './base_adaptor.js';
import {ClaudeAdaptor} from './claude_adaptor.js';
import {handleOpenAIResponsesResponse} from './deepseek_and_codex_adaptors.js';
import {
  buildXunfeiSignedUrl,
  signJimengRequest,
  signTencentTc3,
  signZhipuV3Jwt,
} from './signing.js';
import {
  deliverConvertedSseStream,
  deliverConvertedSyncResponse,
} from './stream_helpers.js';

// --- 1. Upgraded OpenAI / Azure / Custom / OpenRouter / Legacy Compatible Adaptor ---

export const OPENAI_MODEL_LIST = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-4.1-nano',
  'o1',
  'o3',
  'o3-mini',
  'o4-mini',
  'gpt-5',
  'gpt-5-mini',
  'gpt-5-nano',
  'gpt-6-luna',
  'text-embedding-3-small',
  'text-embedding-3-large',
  'gpt-image-1',
] as const;

function isOpenAIReasoningModel(modelName: string): {
  isReasoning: boolean;
  allowDeveloperRole: boolean;
} {
  const lower = modelName.toLowerCase();
  if (lower.startsWith('o1-mini') || lower.startsWith('o1-preview')) {
    return {isReasoning: true, allowDeveloperRole: false};
  }
  if (
    lower === 'o1' ||
    lower.startsWith('o1-') ||
    lower === 'o3' ||
    lower.startsWith('o3-') ||
    lower === 'o4' ||
    lower.startsWith('o4-') ||
    lower.startsWith('gpt-5') ||
    lower.startsWith('gpt-6')
  ) {
    return {isReasoning: true, allowDeveloperRole: true};
  }
  return {isReasoning: false, allowDeveloperRole: false};
}

/**
 * Full Phase 5 OpenAI-compatible `ChannelAdaptor` (`APITypeOpenAI = 0`, `APITypeOpenRouter = 25`,
 * `APITypeXinference = 26`, Azure `3`, Custom `8`, 360 `19`, LingYiWanWu `31`, and legacy proxies).
 */
export class FullOpenAIAdaptor extends BaseChannelAdaptor {
  private readonly legacyOpenAi: OpenAIAdaptor;

  constructor(
    deps: AdaptorRuntimeDeps,
    private readonly channelLabel = 'openai',
  ) {
    super(deps);
    this.legacyOpenAi = new OpenAIAdaptor({
      fetchFn: deps.fetchFn,
      forceStreamOption: deps.forceStreamOption,
      azureDefaultApiVersion: deps.azureDefaultApiVersion,
      relayTimeoutSeconds: deps.relayTimeoutSeconds,
      streamingTimeoutSeconds: deps.streamingTimeoutSeconds,
      streamScannerMaxBufferMb: deps.streamScannerMaxBufferMb,
      pingIntervalEnabled: deps.pingIntervalEnabled,
      pingIntervalSeconds: deps.pingIntervalSeconds,
    });
  }

  getRequestUrl(info: RelayInfo): string {
    const meta = info.channelMeta;
    if (!meta) {
      throw new Error('channelMeta is not initialized');
    }
    const baseUrl = meta.channelBaseUrl.replace(/\/+$/, '');

    // Custom (`8`): `{model}` template
    if (meta.channelType === ChannelType.Custom) {
      return meta.channelBaseUrl
        .split('{model}')
        .join(encodeURIComponent(meta.upstreamModelName));
    }

    // Azure (`3`)
    if (meta.channelType === ChannelType.Azure) {
      const apiVersion =
        info.requestQueryApiVersion ||
        meta.apiVersion ||
        this.deps.azureDefaultApiVersion;

      if (
        info.relayMode === RelayMode.Responses ||
        info.relayMode === RelayMode.ResponsesCompact
      ) {
        const suffix =
          info.relayMode === RelayMode.ResponsesCompact ? '/compact' : '';
        const customVer =
          typeof meta.channelOtherSettings.azure_responses_version === 'string'
            ? meta.channelOtherSettings.azure_responses_version.trim()
            : '';
        if (baseUrl.includes('cognitiveservices.azure.com')) {
          const ver = customVer || apiVersion;
          return `${baseUrl}/openai/responses${suffix}?api-version=${encodeURIComponent(ver)}`;
        }
        const ver = customVer || 'preview';
        return `${baseUrl}/openai/v1/responses${suffix}?api-version=${encodeURIComponent(ver)}`;
      }

      let taskPath = info.requestPathname;
      if (taskPath.startsWith('/v1/')) {
        taskPath = taskPath.slice(4);
      } else if (taskPath.startsWith('/')) {
        taskPath = taskPath.slice(1);
      }
      if (
        info.relayMode === RelayMode.Embeddings ||
        taskPath.endsWith('/embeddings')
      ) {
        taskPath = 'embeddings';
      } else if (
        info.relayFormat === RELAY_FORMAT_CLAUDE ||
        info.relayMode === RelayMode.Gemini
      ) {
        taskPath = 'chat/completions';
      }

      let deploymentModel = meta.upstreamModelName;
      if (
        meta.channelCreateTime > 0 &&
        meta.channelCreateTime < AZURE_NO_REMOVE_DOT_UNIX_SEC
      ) {
        deploymentModel = deploymentModel.split('.').join('');
      }
      const encodedModel = encodeURIComponent(deploymentModel);

      if (baseUrl.startsWith('https://gateway.ai.cloudflare.com')) {
        return `${baseUrl}/${encodedModel}/${taskPath}?api-version=${encodeURIComponent(apiVersion)}`;
      }
      return `${baseUrl}/openai/deployments/${encodedModel}/${taskPath}?api-version=${encodeURIComponent(apiVersion)}`;
    }

    let requestPath = info.requestPathname || info.requestUrlPath;
    if (info.relayMode === RelayMode.Decisions) {
      requestPath = baseUrl.endsWith('/v1') ? '/decisions' : '/v1/decisions';
    } else if (info.relayMode === RelayMode.Embeddings) {
      requestPath = '/v1/embeddings';
    } else if (
      info.relayMode === RelayMode.Responses ||
      info.relayMode === RelayMode.ResponsesCompact
    ) {
      requestPath =
        info.relayMode === RelayMode.ResponsesCompact
          ? '/v1/responses/compact'
          : '/v1/responses';
    } else if (
      info.relayFormat === RELAY_FORMAT_CLAUDE ||
      info.relayMode === RelayMode.Gemini
    ) {
      requestPath = '/v1/chat/completions';
    }

    if (
      baseUrl.startsWith('https://gateway.ai.cloudflare.com') &&
      requestPath.startsWith('/v1')
    ) {
      requestPath = requestPath.slice(3);
    }
    if (!requestPath.startsWith('/')) {
      requestPath = `/${requestPath}`;
    }
    return `${baseUrl}${requestPath}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    const meta = info.channelMeta;
    if (!meta) {
      return;
    }

    if (meta.channelType === ChannelType.Azure) {
      headers.set('api-key', meta.apiKey);
      return;
    }

    headers.set('Authorization', `Bearer ${meta.apiKey}`);
    if (meta.channelType === ChannelType.OpenRouter) {
      headers.set('HTTP-Referer', 'https://www.newapi.ai');
      headers.set('X-OpenRouter-Title', 'New API');
    }
    if (meta.organization) {
      headers.set('OpenAI-Organization', meta.organization);
    }
  }

  protected normalizeOpenAIChatPayload(
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const meta = info.channelMeta;
    const out: GeneralOpenAIRequest = createOpenAIChatRequest({
      ...structuredClone(request),
      model: info.getUpstreamModelName(),
    });

    if (
      out.stream &&
      this.deps.forceStreamOption &&
      meta?.supportStreamOptions
    ) {
      out.stream_options = {
        ...out.stream_options,
        include_usage: true,
      };
    } else if (meta && !meta.supportStreamOptions) {
      delete out.stream_options;
    }

    if (meta?.channelType === ChannelType.OpenRouter) {
      (out as Record<string, unknown>).usage = {include: true};
    }

    const rInfo = isOpenAIReasoningModel(out.model);
    if (rInfo.isReasoning) {
      if (
        out.max_tokens !== undefined &&
        out.max_completion_tokens === undefined
      ) {
        out.max_completion_tokens = out.max_tokens;
      }
      delete out.max_tokens;
      delete out.temperature;
      delete out.top_p;
      delete out.logprobs;
      delete out.top_logprobs;
      for (const msg of out.messages ?? []) {
        if (msg.role === 'system' && rInfo.allowDeveloperRole) {
          msg.role = 'developer';
        } else if (msg.role === 'developer' && !rInfo.allowDeveloperRole) {
          msg.role = 'system';
        }
      }
    }

    return out;
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    return this.normalizeOpenAIChatPayload(info, request);
  }

  override async convertClaudeRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    const converted = await convertRequest<GeneralOpenAIRequest>(
      info,
      RELAY_FORMAT_OPENAI,
      request,
    );
    return this.normalizeOpenAIChatPayload(info, converted.value);
  }

  override async convertGeminiRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    const converted = await convertRequest<GeneralOpenAIRequest>(
      info,
      RELAY_FORMAT_OPENAI,
      request,
    );
    return this.normalizeOpenAIChatPayload(info, converted.value);
  }

  override convertOpenAIResponsesRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): OpenAIResponsesRequest {
    return createOpenAIResponsesRequest({
      ...(structuredClone(request) as OpenAIResponsesRequest),
      model: info.getUpstreamModelName(),
    });
  }

  override convertEmbeddingRequest(
    _req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): EmbeddingRequest {
    return {
      ...structuredClone(request),
      model: info.getUpstreamModelName(),
    };
  }

  override convertRerankRequest(
    _req: Request,
    _relayMode: RelayModeValue,
    request: RerankRequest,
  ): RerankRequest {
    return structuredClone(request);
  }

  override convertAudioRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Uint8Array | string {
    if (typeof request === 'string' || request instanceof Uint8Array) {
      return request;
    }
    return JSON.stringify({
      ...(isPlainRecord(request) ? structuredClone(request) : {}),
      model: info.getUpstreamModelName(),
    });
  }

  override convertImageRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    return {
      ...(isPlainRecord(request) ? structuredClone(request) : {}),
      model: info.getUpstreamModelName(),
    };
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (
      info.relayMode === RelayMode.ImagesGenerations ||
      info.relayMode === RelayMode.ImagesEdits
    ) {
      captureUpstreamRequestId(res.req, upstreamResp.headers);
      return handleImageRelayResponse({
        req,
        res,
        upstreamResp,
        info,
        streamScannerMaxBufferMb: this.deps.streamScannerMaxBufferMb,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        pingIntervalEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
      });
    }

    if (
      info.relayMode === RelayMode.AudioSpeech ||
      info.relayMode === RelayMode.AudioTranscription ||
      info.relayMode === RelayMode.AudioTranslation
    ) {
      captureUpstreamRequestId(res.req, upstreamResp.headers);
      return handleAudioRelayResponse({
        req,
        res,
        upstreamResp,
        info,
        streamScannerMaxBufferMb: this.deps.streamScannerMaxBufferMb,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        pingIntervalEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
      });
    }
    if (
      info.relayMode === RelayMode.ToolsSearch ||
      info.relayMode === RelayMode.ToolsFetch
    ) {
      captureUpstreamRequestId(res.req, upstreamResp.headers);
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      info.setFirstResponseTime();
      res
        .status(upstreamResp.status)
        .setHeader(
          'Content-Type',
          upstreamResp.headers.get('Content-Type') || 'application/json',
        )
        .send(Buffer.from(rawBytes));
      return {
        usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
        error: null,
      };
    }

    if (
      info.relayMode === RelayMode.Responses ||
      info.relayMode === RelayMode.ResponsesCompact ||
      info.relayMode === RelayMode.AlphaSearch
    ) {
      return handleOpenAIResponsesResponse({
        res,
        upstreamResp,
        info,
        deps: this.deps,
      });
    }

    if (info.relayMode === RelayMode.Decisions) {
      captureUpstreamRequestId(req, upstreamResp.headers);
      return this.legacyOpenAi.doResponse(req, res, upstreamResp, info);
    }

    // Preserve exact Phase 3 & Phase 4 behavior for same-protocol OpenAI/Embeddings/Rerank requests
    if (
      (info.relayFormat === RELAY_FORMAT_OPENAI ||
        info.relayFormat === RELAY_FORMAT_EMBEDDING ||
        info.relayFormat === RELAY_FORMAT_RERANK) &&
      !info.channelMeta?.channelSetting.force_format &&
      !info.channelMeta?.channelSetting.thinking_to_content &&
      info.channelMeta?.channelType !== ChannelType.Azure
    ) {
      return this.legacyOpenAi.doResponse(req, res, upstreamResp, info);
    }
    if (
      info.channelMeta?.channelType === ChannelType.Azure &&
      info.relayFormat === RELAY_FORMAT_OPENAI &&
      !info.channelMeta?.channelSetting.force_format &&
      info.isStream
    ) {
      return this.legacyOpenAi.doResponse(req, res, upstreamResp, info);
    }

    const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();

    // Embeddings / Rerank / Moderations sync passthrough
    if (
      info.relayMode === RelayMode.Embeddings ||
      info.relayMode === RelayMode.Rerank ||
      info.relayMode === RelayMode.Moderations
    ) {
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        // Keep empty fallback
      }
      info.setFirstResponseTime();
      res
        .status(upstreamResp.status)
        .setHeader(
          'Content-Type',
          upstreamResp.headers.get('Content-Type') || 'application/json',
        )
        .send(Buffer.from(rawBytes));

      const u = isPlainRecord(parsed.usage) ? parsed.usage : undefined;
      const promptTokens =
        typeof u?.prompt_tokens === 'number'
          ? u.prompt_tokens
          : typeof u?.total_tokens === 'number'
            ? u.total_tokens
            : info.getEstimatePromptTokens();
      const compTokens =
        typeof u?.completion_tokens === 'number' ? u.completion_tokens : 0;
      return {
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: compTokens,
          total_tokens: promptTokens + compTokens,
        },
        error: null,
      };
    }

    if (ct.includes('text/event-stream') || info.isStream) {
      return deliverConvertedSseStream({
        res,
        upstreamResp,
        info,
        upstreamFormat: RELAY_FORMAT_OPENAI,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        maxBufferMb: this.deps.streamScannerMaxBufferMb,
        pingEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
        parseFrame: (dataStr) => {
          try {
            return JSON.parse(dataStr) as Record<string, unknown>;
          } catch {
            return null;
          }
        },
      });
    }

    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8'));
    } catch {
      return {
        usage: null,
        error: new NewApiError('invalid OpenAI upstream JSON response', {
          statusCode: 502,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
      };
    }

    // OpenRouter enterprise envelope unwrap (`{"success": true, "data": ...}`)
    if (
      info.channelMeta?.channelType === ChannelType.OpenRouter &&
      info.channelMeta.channelOtherSettings.openrouter_enterprise === true &&
      isPlainRecord(parsed) &&
      parsed.success === true &&
      isPlainRecord(parsed.data)
    ) {
      parsed = parsed.data;
    }

    // Azure Bing web search billing
    if (
      info.channelMeta?.channelType === ChannelType.Azure &&
      isPlainRecord(parsed) &&
      isPlainRecord(parsed.tool_usage) &&
      isPlainRecord(parsed.tool_usage.web_search) &&
      typeof parsed.tool_usage.web_search.num_requests === 'number'
    ) {
      info.setBillableToolCount(
        'bing_web_search',
        parsed.tool_usage.web_search.num_requests,
      );
    }

    const dto = createOpenAITextResponse(parsed as OpenAITextResponse);
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      rawBytes,
      usageFromChatUsage(dto.usage),
    );
  }

  getModelList(): readonly string[] {
    return OPENAI_MODEL_LIST;
  }

  getChannelName(): string {
    return this.channelLabel;
  }
}

// --- 2. Moonshot (`25`), VolcEngine (`45`), ZhipuV4 (`26`), Zhipu v3 (`16`), Ali (`17`), MiniMax (`35`) ---

export class MoonshotAdaptor extends FullOpenAIAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'moonshot');
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  override getRequestUrl(info: RelayInfo): string {
    const rawBase = (
      info.channelMeta?.channelBaseUrl || 'https://api.moonshot.cn'
    ).trim();
    const special = CHANNEL_SPECIAL_BASES[rawBase];
    if (special) {
      if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
        return `${special.claudeBaseUrl}/v1/messages`;
      }
      return `${special.openAIBaseUrl}/chat/completions`;
    }
    const base = rawBase.replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/v1/responses`;
    }
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return `${base}/anthropic/v1/messages`;
    }
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/v1/rerank`;
    }
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/v1/embeddings`;
    }
    if (info.relayMode === RelayMode.Completions) {
      return `${base}/v1/completions`;
    }
    return `${base}/v1/chat/completions`;
  }

  override setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void {
    if (
      info.relayFormat === RELAY_FORMAT_CLAUDE &&
      info.relayMode !== RelayMode.Responses
    ) {
      this.claudeDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    super.setupRequestHeader(req, headers, info);
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (
      out.model.toLowerCase().startsWith('kimi-k2.6') &&
      out.temperature !== undefined &&
      out.temperature !== 1
    ) {
      out.temperature = 1;
    }
    return out;
  }

  override convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    const cReq = this.claudeDelegate.convertClaudeRequest(req, info, request);
    return Promise.resolve(cReq as unknown as GeneralOpenAIRequest);
  }

  override async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (
      info.relayFormat === RELAY_FORMAT_CLAUDE &&
      info.relayMode !== RelayMode.Responses
    ) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    return super.doResponse(req, res, upstreamResp, info);
  }

  override getModelList(): readonly string[] {
    return [
      'kimi-k2-thinking',
      'kimi-k2.5',
      'moonshot-v1-8k',
      'moonshot-v1-32k',
      'moonshot-v1-128k',
    ];
  }
}

export class VolcEngineAdaptor extends FullOpenAIAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'volcengine');
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  private getSpecialBase(info: RelayInfo) {
    const rawBase = (info.channelMeta?.channelBaseUrl ?? '').trim();
    return CHANNEL_SPECIAL_BASES[rawBase];
  }

  override getRequestUrl(info: RelayInfo): string {
    const special = this.getSpecialBase(info);
    if (special) {
      if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
        return `${special.claudeBaseUrl}/v1/messages`;
      }
      return `${special.openAIBaseUrl}/chat/completions`;
    }
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://ark.cn-beijing.volces.com'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/api/v3/embeddings`;
    }
    if (
      info.relayMode === RelayMode.ImagesGenerations ||
      info.relayMode === RelayMode.ImagesEdits
    ) {
      return `${base}/api/v3/images/generations`;
    }
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/api/v3/rerank`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/api/v3/responses`;
    }
    if (info.getUpstreamModelName().startsWith('bot')) {
      return `${base}/api/v3/bots/chat/completions`;
    }
    return `${base}/api/v3/chat/completions`;
  }

  override setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void {
    if (this.getSpecialBase(info) && info.relayFormat === RELAY_FORMAT_CLAUDE) {
      this.claudeDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    super.setupRequestHeader(req, headers, info);
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (
      out.model.toLowerCase().startsWith('deepseek') &&
      out.model.toLowerCase().endsWith('-thinking')
    ) {
      out.model = out.model.slice(0, -'-thinking'.length);
      if (info.channelMeta) {
        info.channelMeta.upstreamModelName = out.model;
      }
      (out as Record<string, unknown>).thinking = {type: 'enabled'};
    }
    return out;
  }

  override async convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    if (this.getSpecialBase(info)) {
      return this.claudeDelegate.convertClaudeRequest(
        req,
        info,
        request,
      ) as unknown as GeneralOpenAIRequest;
    }
    return super.convertClaudeRequest(req, info, request);
  }

  override async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (this.getSpecialBase(info) && info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    return super.doResponse(req, res, upstreamResp, info);
  }

  override getModelList(): readonly string[] {
    return [
      'doubao-1-5-pro-32k-250115',
      'doubao-1-5-lite-32k-250115',
      'deepseek-r1-250120',
    ];
  }
}

export class ZhipuV4Adaptor extends FullOpenAIAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'zhipu_4v');
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  override getRequestUrl(info: RelayInfo): string {
    const rawBase = (
      info.channelMeta?.channelBaseUrl || 'https://open.bigmodel.cn'
    ).trim();
    const special = CHANNEL_SPECIAL_BASES[rawBase];
    if (special) {
      if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
        return `${special.claudeBaseUrl}/v1/messages`;
      }
      if (info.relayMode === RelayMode.Embeddings) {
        return `${special.openAIBaseUrl}/embeddings`;
      }
      if (info.relayMode === RelayMode.ImagesGenerations) {
        return `${special.openAIBaseUrl}/images/generations`;
      }
      return `${special.openAIBaseUrl}/chat/completions`;
    }
    const base = rawBase.replace(/\/+$/, '');
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return `${base}/api/anthropic/v1/messages`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/api/v1/responses`;
    }
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/api/paas/v4/embeddings`;
    }
    if (info.relayMode === RelayMode.ImagesGenerations) {
      return `${base}/api/paas/v4/images/generations`;
    }
    return `${base}/api/paas/v4/chat/completions`;
  }

  override setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void {
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      this.claudeDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    super.setupRequestHeader(req, headers, info);
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (out.top_p !== undefined && out.top_p >= 1) {
      out.top_p = 0.99;
    }
    if (out.web_search_options) {
      delete out.web_search_options;
      out.tools = [
        ...(out.tools ?? []),
        {
          type: 'web_search',
          web_search: {
            enable: true,
            search_engine: 'search_std',
            search_result: true,
          },
        },
      ];
    }
    return out;
  }

  override async convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    return this.claudeDelegate.convertClaudeRequest(
      req,
      info,
      request,
    ) as unknown as GeneralOpenAIRequest;
  }

  override async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (
      info.relayFormat === RELAY_FORMAT_CLAUDE &&
      info.relayMode !== RelayMode.Responses
    ) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    return super.doResponse(req, res, upstreamResp, info);
  }

  override getModelList(): readonly string[] {
    return ['glm-4-plus', 'glm-4-air', 'glm-4-flash', 'glm-4.5'];
  }
}

export class ZhipuV3Adaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://open.bigmodel.cn'
    ).replace(/\/+$/, '');
    const action = info.isStream ? 'sse-invoke' : 'invoke';
    return `${base}/api/paas/v3/model-api/${encodeURIComponent(info.getUpstreamModelName())}/${action}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    const jwt = signZhipuV3Jwt(info.channelMeta?.apiKey ?? '');
    // Zhipu v3 expects bare JWT without "Bearer " prefix
    headers.set('Authorization', jwt);
  }

  override convertOpenAIRequest(
    _req: Request,
    _info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Record<string, unknown> {
    const prompt: Array<{role: string; content: string}> = [];
    for (const m of request.messages ?? []) {
      const txt =
        typeof m.content === 'string'
          ? m.content
          : JSON.stringify(m.content ?? '');
      if (m.role === 'system') {
        prompt.push({role: 'system', content: txt});
        prompt.push({role: 'user', content: 'Okay'});
      } else {
        prompt.push({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: txt,
        });
      }
    }
    return {
      prompt,
      ...(request.temperature !== undefined
        ? {temperature: request.temperature}
        : {}),
      ...(request.top_p !== undefined ? {top_p: request.top_p} : {}),
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const raw = (await upstreamResp.json()) as {
      data?: {
        choices?: Array<{content?: string}>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };
    };
    const text = raw.data?.choices?.[0]?.content ?? '';
    const u = raw.data?.usage ?? {};
    const usage = {
      prompt_tokens: u.prompt_tokens ?? info.getEstimatePromptTokens(),
      completion_tokens: u.completion_tokens ?? 0,
      total_tokens:
        u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-zhipu-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: text},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['chatglm_turbo', 'chatglm_pro', 'chatglm_std', 'chatglm_lite'];
  }

  getChannelName(): string {
    return 'zhipu';
  }
}

const ALI_ANTHROPIC_SUBSTRINGS = [
  'qwen',
  'deepseek-v4',
  'kimi',
  'glm',
  'minimax-m',
] as const;

function supportsAliAnthropicMessages(modelName: string): boolean {
  const lower = modelName.toLowerCase();
  return ALI_ANTHROPIC_SUBSTRINGS.some((sub) => lower.includes(sub));
}

export class AliAdaptor extends FullOpenAIAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'ali');
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  private useNativeAnthropic(info: RelayInfo): boolean {
    return (
      info.relayFormat === RELAY_FORMAT_CLAUDE &&
      supportsAliAnthropicMessages(info.getUpstreamModelName())
    );
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://dashscope.aliyuncs.com'
    ).replace(/\/+$/, '');
    if (this.useNativeAnthropic(info)) {
      return `${base}/apps/anthropic/v1/messages`;
    }
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/api/v1/services/rerank/text-rerank/text-rerank`;
    }
    if (info.relayMode === RelayMode.Embeddings) {
      const m = info.getUpstreamModelName().toLowerCase();
      if (
        m.includes('vl-embedding') ||
        m.includes('embedding-vision') ||
        m.startsWith('multimodal-embedding')
      ) {
        return `${base}/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding`;
      }
      return `${base}/compatible-mode/v1/embeddings`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/compatible-mode/v1/responses`;
    }
    if (info.relayMode === RelayMode.Completions) {
      return `${base}/compatible-mode/v1/completions`;
    }
    return `${base}/compatible-mode/v1/chat/completions`;
  }

  override setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void {
    if (this.useNativeAnthropic(info)) {
      this.claudeDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    super.setupRequestHeader(req, headers, info);
    if (info.isStream) {
      headers.set('X-DashScope-SSE', 'enable');
    }
    const plugin = (info.channelMeta?.apiVersion ?? '').trim();
    if (plugin !== '') {
      headers.set('X-DashScope-Plugin', plugin);
    }
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (out.top_p !== undefined) {
      out.top_p = Math.min(0.99, Math.max(0.01, out.top_p));
    }
    if (!isQwenThinkingBudgetModel(out.model)) {
      delete out.thinking_budget;
    }
    if (out.web_search_options) {
      delete out.web_search_options;
      (out as Record<string, unknown>).enable_search = true;
    }
    return out;
  }

  override async convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    if (this.useNativeAnthropic(info)) {
      const cReq = this.claudeDelegate.convertClaudeRequest(req, info, request);
      return cReq as unknown as GeneralOpenAIRequest;
    }
    return super.convertClaudeRequest(req, info, request);
  }

  override convertRerankRequest(
    _req: Request,
    _relayMode: RelayModeValue,
    request: RerankRequest,
  ): RerankRequest {
    return {
      model: request.model,
      input: {
        query: request.query,
        documents: request.documents,
      },
      parameters: {
        ...(request.top_n !== undefined ? {top_n: request.top_n} : {}),
        return_documents: Boolean(request.return_documents),
      },
    } as unknown as RerankRequest;
  }

  override convertImageRequest(): never {
    return this.unsupportedEndpoint(
      'sync Images (use the Alibaba asynchronous task endpoint)',
    );
  }

  override async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (this.useNativeAnthropic(info)) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    return super.doResponse(req, res, upstreamResp, info);
  }

  override getModelList(): readonly string[] {
    return ['qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen3-max', 'qwq-plus'];
  }
}

export class MiniMaxAdaptor extends FullOpenAIAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'minimax');
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.minimax.chat'
    ).replace(/\/+$/, '');
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return `${base}/anthropic/v1/messages`;
    }
    if (info.relayMode === RelayMode.ImagesGenerations) {
      return `${base}/v1/image_generation`;
    }
    return `${base}/v1/text/chatcompletion_v2`;
  }

  override setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void {
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      this.claudeDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    super.setupRequestHeader(req, headers, info);
  }

  override async convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    return this.claudeDelegate.convertClaudeRequest(
      req,
      info,
      request,
    ) as unknown as GeneralOpenAIRequest;
  }

  override async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (
      info.relayFormat === RELAY_FORMAT_CLAUDE &&
      info.relayMode !== RelayMode.Responses
    ) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    return super.doResponse(req, res, upstreamResp, info);
  }

  override getModelList(): readonly string[] {
    return ['MiniMax-Text-01', 'MiniMax-M1', 'abab6.5s-chat'];
  }
}

// --- 3. Tencent Dispatch (`23`: Native TC3-HMAC-SHA256 vs TokenHub OpenAI) ---

export class TencentDispatchAdaptor extends BaseChannelAdaptor {
  private readonly openAiDelegate: FullOpenAIAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
    this.openAiDelegate = new FullOpenAIAdaptor(deps, 'tencent');
  }

  private isNativeTc3Mode(info: RelayInfo): boolean {
    return (info.channelMeta?.apiKey ?? '').includes('|');
  }

  getRequestUrl(info: RelayInfo): string {
    if (!this.isNativeTc3Mode(info)) {
      const curBase = info.channelMeta?.channelBaseUrl ?? '';
      if (
        info.channelMeta &&
        (curBase === '' || curBase.includes('hunyuan.tencentcloudapi.com'))
      ) {
        info.channelMeta.channelBaseUrl = 'https://tokenhub.tencentmaas.com';
      }
      return this.openAiDelegate.getRequestUrl(info);
    }
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://hunyuan.tencentcloudapi.com'
    ).replace(/\/+$/, '');
    return `${base}/`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    if (!this.isNativeTc3Mode(info)) {
      this.openAiDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    setupCommonApiHeaders(req, headers, info);
    headers.set('Content-Type', 'application/json');
    headers.delete('authorization');
  }

  signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): void {
    if (!this.isNativeTc3Mode(params.info)) {
      return;
    }
    const parts = (params.info.channelMeta?.apiKey ?? '')
      .split('|')
      .map((s) => s.trim());
    if (parts.length < 3 || !parts[1] || !parts[2]) {
      throw new NewApiError(
        'Tencent native key must be "<AppId>|<SecretId>|<SecretKey>"',
        {
          statusCode: 500,
          errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
        },
      );
    }
    signTencentTc3({
      headers: params.headers,
      host: params.url.host,
      body: params.body,
      secretId: parts[1],
      secretKey: parts[2],
    });
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): unknown {
    if (!this.isNativeTc3Mode(info)) {
      return this.openAiDelegate.convertOpenAIRequest(req, info, request);
    }
    return {
      Model: info.getUpstreamModelName(),
      Stream: Boolean(request.stream),
      Messages: (request.messages ?? []).map((m) => ({
        Role:
          m.role === 'assistant'
            ? 'assistant'
            : m.role === 'system'
              ? 'system'
              : 'user',
        Content:
          typeof m.content === 'string'
            ? m.content
            : JSON.stringify(m.content ?? ''),
      })),
      ...(request.top_p !== undefined ? {TopP: request.top_p} : {}),
      ...(request.temperature !== undefined
        ? {Temperature: request.temperature}
        : {}),
    };
  }

  override async convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    const chat = await convertRequest<GeneralOpenAIRequest>(
      info,
      RELAY_FORMAT_OPENAI,
      request,
    );
    return this.convertOpenAIRequest(req, info, chat.value);
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (!this.isNativeTc3Mode(info)) {
      return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
    }

    const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
    if (ct.includes('text/event-stream') || info.isStream) {
      return deliverConvertedSseStream({
        res,
        upstreamResp,
        info,
        upstreamFormat: RELAY_FORMAT_OPENAI,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        maxBufferMb: this.deps.streamScannerMaxBufferMb,
        pingEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
        parseFrame: (dataStr) => {
          try {
            const p = JSON.parse(dataStr) as Record<string, unknown>;
            const inner = isPlainRecord(p.Response) ? p.Response : p;
            const ch = Array.isArray(inner.Choices)
              ? (inner.Choices[0] as Record<string, unknown> | undefined)
              : undefined;
            const delta = isPlainRecord(ch?.Delta) ? ch.Delta : {};
            const u = isPlainRecord(inner.Usage) ? inner.Usage : undefined;
            return createOpenAIStreamResponse({
              id: String(inner.Id ?? 'chatcmpl-tencent'),
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: info.originModelName,
              choices: [
                {
                  index: 0,
                  delta: {
                    ...(typeof delta.Content === 'string'
                      ? {content: delta.Content}
                      : {}),
                  },
                  finish_reason:
                    typeof ch?.FinishReason === 'string' &&
                    ch.FinishReason !== ''
                      ? ch.FinishReason
                      : null,
                },
              ],
              ...(u
                ? {
                    usage: {
                      prompt_tokens: Number(u.PromptTokens ?? 0),
                      completion_tokens: Number(u.CompletionTokens ?? 0),
                      total_tokens: Number(u.TotalTokens ?? 0),
                    },
                  }
                : {}),
            });
          } catch {
            return null;
          }
        },
      });
    }

    const raw = (await upstreamResp.json()) as Record<string, unknown>;
    const respObj = isPlainRecord(raw.Response) ? raw.Response : raw;
    if (isPlainRecord(respObj.Error)) {
      return {
        usage: null,
        error: new NewApiError(
          String(respObj.Error.Message ?? 'Tencent Hunyuan API error'),
          {statusCode: 400},
        ),
      };
    }
    const choices = Array.isArray(respObj.Choices) ? respObj.Choices : [];
    const firstMsg = isPlainRecord(choices[0]?.Message)
      ? (choices[0].Message as Record<string, unknown>)
      : {};
    const uObj = isPlainRecord(respObj.Usage) ? respObj.Usage : {};
    const usage = {
      prompt_tokens: Number(uObj.PromptTokens ?? 0),
      completion_tokens: Number(uObj.CompletionTokens ?? 0),
      total_tokens: Number(uObj.TotalTokens ?? 0),
    };
    const dto = createOpenAITextResponse({
      id: String(respObj.Id ?? `chatcmpl-tc-${Date.now()}`),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: String(firstMsg.Content ?? ''),
          },
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['hunyuan-pro', 'hunyuan-standard', 'hunyuan-lite', 'hunyuan-turbo'];
  }

  getChannelName(): string {
    return 'tencent';
  }
}

// --- 4. Baidu (`15`) & BaiduV2 (`46`) ---

const baiduTokenCache = new Map<string, {token: string; expiresAtMs: number}>();

export class BaiduAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://aip.baidubce.com'
    ).replace(/\/+$/, '');
    const model = info.getUpstreamModelName().toLowerCase();
    const endpoint =
      model === 'ernie-4.0-8k' ? 'completions_pro' : model.replace(/\./g, '_');
    const task =
      info.relayMode === RelayMode.Embeddings ? 'embeddings' : 'chat';
    return `${base}/rpc/2.0/ai_custom/v1/wenxinworkshop/${task}/${endpoint}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
  }

  async signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): Promise<void> {
    const rawKey = params.info.channelMeta?.apiKey ?? '';
    const parts = rawKey.split('|').map((s) => s.trim());
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      params.url.searchParams.set('access_token', rawKey);
      return;
    }
    const cacheKey = `${parts[0]}|${parts[1]}`;
    const nowMs = Date.now();
    const cached = baiduTokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - nowMs > 60_000) {
      params.url.searchParams.set('access_token', cached.token);
      return;
    }
    const fetchImpl = this.deps.fetchFn ?? fetch;
    const base = (
      params.info.channelMeta?.channelBaseUrl || 'https://aip.baidubce.com'
    ).replace(/\/+$/, '');
    const tokenUrl = `${base}/oauth/2.0/token?grant_type=client_credentials&client_id=${encodeURIComponent(parts[0])}&client_secret=${encodeURIComponent(parts[1])}`;
    const resp = await fetchImpl(tokenUrl, {method: 'POST'});
    const data = (await resp.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new NewApiError('Baidu OAuth2 token exchange failed', {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      });
    }
    baiduTokenCache.set(cacheKey, {
      token: data.access_token,
      expiresAtMs: nowMs + (data.expires_in ?? 86400) * 1000,
    });
    params.url.searchParams.set('access_token', data.access_token);
  }

  override convertOpenAIRequest(
    _req: Request,
    _info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Record<string, unknown> {
    let system = '';
    const messages: Array<{role: string; content: string}> = [];
    for (const m of request.messages ?? []) {
      const txt = typeof m.content === 'string' ? m.content : '';
      if (m.role === 'system') {
        system = txt;
      } else {
        messages.push({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: txt,
        });
      }
    }
    return {
      messages,
      ...(system !== '' ? {system} : {}),
      ...(request.stream ? {stream: true} : {}),
      ...(request.temperature !== undefined
        ? {temperature: request.temperature}
        : {}),
      ...(request.max_tokens !== undefined
        ? {max_output_tokens: Math.max(2, request.max_tokens)}
        : {}),
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as {
      id?: string;
      result?: string;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };
    const usage = {
      prompt_tokens: data.usage?.prompt_tokens ?? 0,
      completion_tokens: data.usage?.completion_tokens ?? 0,
      total_tokens: data.usage?.total_tokens ?? 0,
    };
    const dto = createOpenAITextResponse({
      id: data.id || `chatcmpl-baidu-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: data.result ?? ''},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['ERNIE-4.0-8K', 'ERNIE-3.5-8K', 'ERNIE-Speed-8K'];
  }

  getChannelName(): string {
    return 'baidu';
  }
}

export class BaiduV2Adaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'volcengine');
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://qianfan.baidubce.com'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/v2/embeddings`;
    }
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/v2/rerank`;
    }
    if (info.relayMode === RelayMode.ImagesGenerations) {
      return `${base}/v2/images/generations`;
    }
    return `${base}/v2/chat/completions`;
  }

  override setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void {
    setupCommonApiHeaders(req, headers, info);
    const parts = (info.channelMeta?.apiKey ?? '').split('|');
    headers.set('Authorization', `Bearer ${parts[0] ?? ''}`);
    if (parts[1]) {
      headers.set('appid', parts[1]);
    }
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (out.model.endsWith('-search')) {
      out.model = out.model.slice(0, -'-search'.length);
      (out as Record<string, unknown>).web_search = {
        enable: true,
        enable_citation: true,
        enable_trace: true,
        enable_status: false,
      };
    }
    return out;
  }

  override getModelList(): readonly string[] {
    return ['ernie-4.0-8k-latest', 'ernie-3.5-8k', 'deepseek-r1'];
  }
}

// --- 5. xAI (`48`), Mistral (`42`), Perplexity (`27`), SiliconFlow (`40`), Submodel (`53`) ---

export class XaiAdaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'xai');
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (out.model.endsWith('-search')) {
      out.model = out.model.slice(0, -'-search'.length);
      (out as Record<string, unknown>).search_parameters = {mode: 'on'};
    }
    if (out.model.toLowerCase().startsWith('grok-3-mini')) {
      if (
        out.max_tokens !== undefined &&
        out.max_completion_tokens === undefined
      ) {
        out.max_completion_tokens = out.max_tokens;
        delete out.max_tokens;
      }
      if (out.model.endsWith('-high')) {
        out.model = out.model.slice(0, -5);
        out.reasoning_effort = 'high';
      } else if (out.model.endsWith('-low')) {
        out.model = out.model.slice(0, -4);
        out.reasoning_effort = 'low';
      }
    }
    return out;
  }

  override getModelList(): readonly string[] {
    return ['grok-3', 'grok-3-mini', 'grok-2-vision-1212'];
  }
}

export class MistralAdaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'mistral');
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (
      out.max_completion_tokens !== undefined &&
      out.max_tokens === undefined
    ) {
      out.max_tokens = out.max_completion_tokens;
      delete out.max_completion_tokens;
    }
    const idMap = new Map<string, string>();
    const toMistralId = (orig: string): string => {
      if (/^[a-zA-Z0-9]{9}$/.test(orig)) {
        return orig;
      }
      const existing = idMap.get(orig);
      if (existing) {
        return existing;
      }
      const clean = orig
        .replace(/[^a-zA-Z0-9]/g, '')
        .padEnd(9, '0')
        .slice(0, 9);
      idMap.set(orig, clean);
      return clean;
    };
    for (const m of out.messages ?? []) {
      if (m.tool_call_id) {
        m.tool_call_id = toMistralId(m.tool_call_id);
      }
      for (const tc of m.tool_calls ?? []) {
        if (tc.id) {
          tc.id = toMistralId(tc.id);
        }
      }
    }
    return out;
  }

  override getModelList(): readonly string[] {
    return ['mistral-large-latest', 'mistral-small-latest', 'codestral-latest'];
  }
}

export class PerplexityAdaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'perplexity');
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.perplexity.ai'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/v1/responses`;
    }
    // Perplexity Chat omits `/v1`!
    return `${base}/chat/completions`;
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const out = super.convertOpenAIRequest(req, info, request);
    if (out.top_p !== undefined && out.top_p >= 1) {
      out.top_p = 0.99;
    }
    return out;
  }

  override getModelList(): readonly string[] {
    return ['sonar', 'sonar-pro', 'sonar-reasoning', 'sonar-reasoning-pro'];
  }
}

export class SiliconFlowAdaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'siliconflow');
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.siliconflow.cn'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/v1/rerank`;
    }
    return super.getRequestUrl(info);
  }

  outboundImageCount(rawBody: string): number | undefined {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (isPlainRecord(parsed) && typeof parsed.batch_size === 'number') {
        return Math.max(1, Math.trunc(parsed.batch_size));
      }
    } catch {
      // Ignore
    }
    return undefined;
  }

  override convertImageRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    const r = isPlainRecord(request) ? request : {};
    return {
      model: info.getUpstreamModelName(),
      prompt: r.prompt ?? '',
      image_size: r.size ?? '1024x1024',
      batch_size: typeof r.n === 'number' ? r.n : 1,
    };
  }

  override getModelList(): readonly string[] {
    return [
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen2.5-72B-Instruct',
      'BAAI/bge-reranker-v2-m3',
    ];
  }
}

export class SubmodelAdaptor extends BaseChannelAdaptor {
  private readonly openAiDelegate: FullOpenAIAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
    this.openAiDelegate = new FullOpenAIAdaptor(deps, 'submodel');
  }

  getRequestUrl(info: RelayInfo): string {
    if (
      info.relayMode !== RelayMode.ChatCompletions &&
      info.relayMode !== RelayMode.Completions
    ) {
      return this.unsupportedEndpoint('non-Chat');
    }
    return this.openAiDelegate.getRequestUrl(info);
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    this.openAiDelegate.setupRequestHeader(req, headers, info);
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    return this.openAiDelegate.convertOpenAIRequest(req, info, request);
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
  }

  getModelList(): readonly string[] {
    return [
      'NousResearch/Hermes-4-405B-FP8',
      'Qwen/Qwen3-235B-A22B-Instruct-2507',
    ];
  }

  getChannelName(): string {
    return 'submodel';
  }
}

// --- 6. Cohere (`34`), Jina (`38`), Cloudflare (`39`), MokaAI (`44`), PaLM (`11`) ---

export class CohereAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.cohere.ai'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/v1/rerank`;
    }
    return `${base}/v1/chat`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('Authorization', `Bearer ${info.channelMeta?.apiKey ?? ''}`);
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Record<string, unknown> {
    const msgs = request.messages ?? [];
    const chatHistory: Array<{role: string; message: string}> = [];
    let finalMessage = '';
    for (let i = 0; i < msgs.length; i += 1) {
      const m = msgs[i]!;
      const txt = typeof m.content === 'string' ? m.content : '';
      if (i === msgs.length - 1 && m.role !== 'system') {
        finalMessage = txt;
      } else {
        chatHistory.push({
          role:
            m.role === 'assistant'
              ? 'CHATBOT'
              : m.role === 'system'
                ? 'SYSTEM'
                : 'USER',
          message: txt,
        });
      }
    }
    return {
      model: info.getUpstreamModelName(),
      message: finalMessage,
      ...(chatHistory.length > 0 ? {chat_history: chatHistory} : {}),
      max_tokens: request.max_tokens ?? 4000,
      ...(request.stream ? {stream: true} : {}),
    };
  }

  override convertRerankRequest(
    _req: Request,
    _relayMode: RelayModeValue,
    request: RerankRequest,
  ): RerankRequest {
    return structuredClone(request);
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (info.relayMode === RelayMode.Rerank) {
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      info.setFirstResponseTime();
      res
        .status(upstreamResp.status)
        .setHeader('Content-Type', 'application/json')
        .send(Buffer.from(rawBytes));
      return {
        usage: {
          prompt_tokens: info.getEstimatePromptTokens(),
          completion_tokens: 0,
          total_tokens: info.getEstimatePromptTokens(),
        },
        error: null,
      };
    }

    const data = (await upstreamResp.json()) as {
      text?: string;
      meta?: {billed_units?: {input_tokens?: number; output_tokens?: number}};
    };
    const inTok = data.meta?.billed_units?.input_tokens ?? 0;
    const outTok = data.meta?.billed_units?.output_tokens ?? 0;
    const usage = {
      prompt_tokens: inTok,
      completion_tokens: outTok,
      total_tokens: inTok + outTok,
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-cohere-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: data.text ?? ''},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['command-r', 'command-r-plus', 'rerank-v3.5'];
  }

  getChannelName(): string {
    return 'cohere';
  }
}

export class JinaAdaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'jina');
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.jina.ai'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.Rerank) {
      return `${base}/v1/rerank`;
    }
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/v1/embeddings`;
    }
    return this.unsupportedEndpoint('Chat');
  }

  override convertEmbeddingRequest(
    req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): EmbeddingRequest {
    const out = super.convertEmbeddingRequest(req, info, request);
    delete out.encoding_format;
    return out;
  }

  override getModelList(): readonly string[] {
    return ['jina-embeddings-v3', 'jina-reranker-v2-base-multilingual'];
  }
}

export class CloudflareAdaptor extends FullOpenAIAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps, 'cloudflare');
  }

  override getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.cloudflare.com'
    ).replace(/\/+$/, '');
    const accountId = info.channelMeta?.apiVersion ?? '';
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1/embeddings`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1/responses`;
    }
    if (info.relayMode === RelayMode.Completions) {
      return `${base}/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${info.getUpstreamModelName()}`;
    }
    return `${base}/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1/chat/completions`;
  }

  override getModelList(): readonly string[] {
    return ['@cf/meta/llama-3.1-8b-instruct', '@cf/baai/bge-base-en-v1.5'];
  }
}

export class MokaAIAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.moka.ai'
    ).replace(/\/+$/, '');
    return `${base}/embeddings`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('Authorization', `Bearer ${info.channelMeta?.apiKey ?? ''}`);
  }

  override convertEmbeddingRequest(
    _req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): EmbeddingRequest {
    const arr = Array.isArray(request.input)
      ? request.input.map(String)
      : [String(request.input ?? '')];
    return {
      model: info.getUpstreamModelName(),
      input: arr,
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as Record<string, unknown>;
    data.model = 'baidu-embedding';
    info.setFirstResponseTime();
    res.status(200).json(data);
    return {
      usage: {
        prompt_tokens: info.getEstimatePromptTokens(),
        completion_tokens: 0,
        total_tokens: info.getEstimatePromptTokens(),
      },
      error: null,
    };
  }

  getModelList(): readonly string[] {
    return ['m3e-large', 'm3e-base', 'm3e-small'];
  }

  getChannelName(): string {
    return 'mokaai';
  }
}

export class PaLMAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl ||
      'https://generativelanguage.googleapis.com'
    ).replace(/\/+$/, '');
    return `${base}/v1beta2/models/chat-bison-001:generateMessage`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('x-goog-api-key', info.channelMeta?.apiKey ?? '');
  }

  override convertOpenAIRequest(
    _req: Request,
    _info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    return request;
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as {
      candidates?: Array<{content?: string}>;
    };
    const text = data.candidates?.[0]?.content ?? '';
    const usage = {
      prompt_tokens: info.getEstimatePromptTokens(),
      completion_tokens: 0,
      total_tokens: info.getEstimatePromptTokens(),
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-palm-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: text},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['PaLM-2'];
  }

  getChannelName(): string {
    return 'palm';
  }
}

// --- 7. Ollama (`4`), Replicate (`56`), Dify (`37`), Coze (`49`), Jimeng (`51`), Xunfei (`18`) ---

export class OllamaAdaptor extends BaseChannelAdaptor {
  private readonly openAiDelegate: FullOpenAIAdaptor;
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
    this.openAiDelegate = new FullOpenAIAdaptor(deps, 'ollama');
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  private useOpenAIChat(info: RelayInfo): boolean {
    return Boolean(info.channelMeta?.channelOtherSettings.ollama_openai_chat);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'http://localhost:11434'
    ).replace(/\/+$/, '');
    if (
      info.relayMode === RelayMode.Responses ||
      info.relayMode === RelayMode.ResponsesCompact
    ) {
      return info.relayMode === RelayMode.ResponsesCompact
        ? `${base}/v1/responses/compact`
        : `${base}/v1/responses`;
    }
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return `${base}/v1/messages`;
    }
    if (info.relayMode === RelayMode.Embeddings) {
      return `${base}/api/embed`;
    }
    if (info.relayMode === RelayMode.Completions) {
      return `${base}/api/generate`;
    }
    if (this.useOpenAIChat(info)) {
      return `${base}/v1/chat/completions`;
    }
    return `${base}/api/chat`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    const key = info.channelMeta?.apiKey ?? '';
    if (key !== '') {
      headers.set('Authorization', `Bearer ${key}`);
    }
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      const ver = req.header('anthropic-version') || '2023-06-01';
      headers.set('anthropic-version', ver);
    }
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): unknown {
    if (this.useOpenAIChat(info)) {
      return this.openAiDelegate.convertOpenAIRequest(req, info, request);
    }
    const options: Record<string, unknown> = {};
    if (request.temperature !== undefined) {
      options.temperature = request.temperature;
    }
    if (request.top_p !== undefined) {
      options.top_p = request.top_p;
    }
    if (request.top_k !== undefined) {
      options.top_k = request.top_k;
    }
    if (request.seed !== undefined) {
      options.seed = request.seed;
    }
    const maxPred = request.max_completion_tokens ?? request.max_tokens;
    if (maxPred !== undefined) {
      options.num_predict = maxPred;
    }
    return {
      model: info.getUpstreamModelName(),
      stream: Boolean(request.stream),
      messages: (request.messages ?? []).map((m) => ({
        role: m.role,
        content:
          typeof m.content === 'string'
            ? m.content
            : JSON.stringify(m.content ?? ''),
      })),
      ...(Object.keys(options).length > 0 ? {options} : {}),
      ...(request.reasoning_effort
        ? {think: request.reasoning_effort !== 'none'}
        : {}),
    };
  }

  override convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): ClaudeRequest {
    return this.claudeDelegate.convertClaudeRequest(req, info, request);
  }

  override convertOpenAIResponsesRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): OpenAIResponsesRequest {
    return this.openAiDelegate.convertOpenAIResponsesRequest(
      req,
      info,
      request,
    );
  }

  override convertEmbeddingRequest(
    _req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): Record<string, unknown> {
    return {
      model: info.getUpstreamModelName(),
      input: request.input,
    };
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (
      info.relayMode === RelayMode.Responses ||
      info.relayMode === RelayMode.ResponsesCompact ||
      this.useOpenAIChat(info)
    ) {
      return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
    }
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }

    if (info.relayMode === RelayMode.Embeddings) {
      const data = (await upstreamResp.json()) as {
        embeddings?: number[][];
        prompt_eval_count?: number;
      };
      const pt = data.prompt_eval_count ?? info.getEstimatePromptTokens();
      const oaiEmb = {
        object: 'list',
        model: info.originModelName,
        data: (data.embeddings ?? []).map((emb, idx) => ({
          object: 'embedding',
          index: idx,
          embedding: emb,
        })),
        usage: {prompt_tokens: pt, completion_tokens: 0, total_tokens: pt},
      };
      info.setFirstResponseTime();
      res.status(200).json(oaiEmb);
      return {usage: oaiEmb.usage, error: null};
    }

    if (info.isStream) {
      let promptEval = 0;
      let compEval = 0;
      await runStreamScannerHandler({
        res,
        upstreamBody: upstreamResp.body,
        info,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        maxBufferMb: this.deps.streamScannerMaxBufferMb,
        pingEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
        abortAttempt: () => info.attemptAbortController.abort(),
        onLine: async (line) => {
          const trimmed = line.trim();
          if (!trimmed) {
            return true;
          }
          const rawJson = trimmed.startsWith('data:')
            ? trimmed.slice(5).trim()
            : trimmed;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(rawJson) as Record<string, unknown>;
          } catch {
            return true;
          }
          if (typeof obj.prompt_eval_count === 'number') {
            promptEval = obj.prompt_eval_count;
          }
          if (typeof obj.eval_count === 'number') {
            compEval = obj.eval_count;
          }
          const msg = isPlainRecord(obj.message) ? obj.message : {};
          const text =
            typeof msg.content === 'string'
              ? msg.content
              : typeof obj.response === 'string'
                ? obj.response
                : '';
          const done = Boolean(obj.done);
          setEventStreamHeaders(res);
          info.setFirstResponseTime();
          const chunk = createOpenAIStreamResponse({
            id: `chatcmpl-ollama-${info.requestId}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: info.originModelName,
            choices: [
              {
                index: 0,
                delta: text !== '' ? {content: text} : {},
                finish_reason: done ? 'stop' : null,
              },
            ],
            ...(done
              ? {
                  usage: {
                    prompt_tokens: promptEval,
                    completion_tokens: compEval,
                    total_tokens: promptEval + compEval,
                  },
                }
              : {}),
          });
          await writeSseLine(res, `data: ${JSON.stringify(chunk)}\n\n`);
          if (done) {
            await writeSseLine(res, 'data: [DONE]\n\n');
            return false;
          }
          return true;
        },
      });
      if (hasSseHeadersCommitted(res) && !res.writableEnded) {
        res.end();
      }
      return {
        usage: {
          prompt_tokens: promptEval || info.getEstimatePromptTokens(),
          completion_tokens: compEval,
          total_tokens:
            (promptEval || info.getEstimatePromptTokens()) + compEval,
        },
        error: null,
      };
    }

    const data = (await upstreamResp.json()) as {
      message?: {content?: string; thinking?: string};
      response?: string;
      prompt_eval_count?: number;
      eval_count?: number;
    };
    const pt = data.prompt_eval_count ?? info.getEstimatePromptTokens();
    const ct = data.eval_count ?? 0;
    const usage = {
      prompt_tokens: pt,
      completion_tokens: ct,
      total_tokens: pt + ct,
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-ollama-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: data.message?.content ?? data.response ?? '',
            ...(data.message?.thinking
              ? {reasoning_content: data.message.thinking}
              : {}),
          },
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['llama3.3', 'qwen2.5:7b', 'deepseek-r1:7b', 'nomic-embed-text'];
  }

  getChannelName(): string {
    return 'ollama';
  }
}

export class ReplicateAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    if (
      info.relayMode !== RelayMode.ImagesGenerations &&
      info.relayMode !== RelayMode.ImagesEdits
    ) {
      return this.unsupportedEndpoint('non-Images');
    }
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.replicate.com'
    ).replace(/\/+$/, '');
    const model =
      info.getUpstreamModelName() || 'black-forest-labs/flux-1.1-pro';
    return `${base}/v1/models/${model}/predictions`;
  }

  setupRequestHeader(_req: Request, headers: Headers, info: RelayInfo): void {
    headers.set('Authorization', `Bearer ${info.channelMeta?.apiKey ?? ''}`);
    headers.set('Prefer', 'wait');
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'application/json');
  }

  outboundImageCount(rawBody: string): number | undefined {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (
        isPlainRecord(parsed) &&
        isPlainRecord(parsed.input) &&
        typeof parsed.input.num_outputs === 'number'
      ) {
        return Math.max(1, Math.trunc(parsed.input.num_outputs));
      }
    } catch {
      // Ignore
    }
    return undefined;
  }

  override convertImageRequest(
    _req: Request,
    _info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    const r = isPlainRecord(request) ? request : {};
    return {
      input: {
        prompt: r.prompt ?? '',
        ...(typeof r.n === 'number' ? {num_outputs: r.n} : {}),
      },
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as {output?: string | string[]};
    const urls = Array.isArray(data.output)
      ? data.output
      : typeof data.output === 'string'
        ? [data.output]
        : [];
    info.setFirstResponseTime();
    const imgPayload = {
      created: Math.floor(Date.now() / 1000),
      data: urls.map((url) => ({url})),
    };
    info.settledImageCount = resolveSyncImageChargeCount(
      imgPayload,
      info.imageRequestCount,
    );
    res.status(200).json(imgPayload);
    return {usage: createEmptyUsage(), error: null};
  }

  getModelList(): readonly string[] {
    return ['black-forest-labs/flux-1.1-pro', 'black-forest-labs/flux-schnell'];
  }

  getChannelName(): string {
    return 'replicate';
  }
}

export class DifyAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.dify.ai'
    ).replace(/\/+$/, '');
    return `${base}/v1/chat-messages`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('Authorization', `Bearer ${info.channelMeta?.apiKey ?? ''}`);
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Record<string, unknown> {
    const queryLines = (request.messages ?? []).map((m) => {
      const role = m.role.toUpperCase();
      const txt = typeof m.content === 'string' ? m.content : '';
      return `${role}: ${txt}`;
    });
    return {
      inputs: {},
      query: queryLines.join('\n'),
      response_mode: info.isStream ? 'streaming' : 'blocking',
      user: request.user || `user_${info.userId}`,
      auto_generate_name: false,
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as {
      answer?: string;
      metadata?: {
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };
    };
    const u = data.metadata?.usage ?? {};
    const usage = {
      prompt_tokens: u.prompt_tokens ?? info.getEstimatePromptTokens(),
      completion_tokens: u.completion_tokens ?? 0,
      total_tokens: u.total_tokens ?? 0,
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-dify-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: data.answer ?? ''},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['dify-chatflow'];
  }

  getChannelName(): string {
    return 'dify';
  }
}

export class CozeAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.coze.cn'
    ).replace(/\/+$/, '');
    return `${base}/v3/chat`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('Authorization', `Bearer ${info.channelMeta?.apiKey ?? ''}`);
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Record<string, unknown> {
    const botId =
      info.channelMeta?.channelOtherSettings.bot_id ||
      info.channelMeta?.other ||
      info.getUpstreamModelName().replace(/^bot-/, '');
    const additionalMessages = (request.messages ?? [])
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content:
          typeof m.content === 'string'
            ? m.content
            : JSON.stringify(m.content ?? ''),
        content_type: 'text',
      }));
    return {
      bot_id: String(botId || info.getUpstreamModelName()),
      user_id: String(request.user || `user_${info.userId || 1}`),
      additional_messages: additionalMessages,
      stream: Boolean(request.stream),
    };
  }

  override async doRequest(
    req: Request,
    _res: Response,
    info: RelayInfo,
    requestBody: Uint8Array | string,
    abortSignal?: AbortSignal,
  ): Promise<globalThis.Response> {
    const createResp = await doStandardUpstreamRequest({
      adaptor: this,
      deps: this.deps,
      req,
      info,
      requestBody,
      abortSignal,
    });

    if (info.isStream || !createResp.ok) {
      return createResp;
    }

    // Non-streaming Coze polling: /v3/chat -> /v3/chat/retrieve -> /v3/chat/message/list
    const created = (await createResp.json()) as {
      code?: number;
      msg?: string;
      data?: {
        id?: string;
        conversation_id?: string;
        status?: string;
        usage?: {
          input_count?: number;
          output_count?: number;
          token_count?: number;
        };
      };
    };
    if (created.code && created.code !== 0) {
      throw new NewApiError(created.msg || `Coze error code ${created.code}`, {
        statusCode: 400,
      });
    }
    const chatId = created.data?.id ?? '';
    const convId = created.data?.conversation_id ?? '';
    if (!chatId || !convId) {
      return new globalThis.Response(JSON.stringify(created), {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      });
    }

    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.coze.cn'
    ).replace(/\/+$/, '');
    const fetchImpl = this.deps.fetchFn ?? fetch;
    const authHeaders = {
      Authorization: `Bearer ${info.channelMeta?.apiKey ?? ''}`,
      'Content-Type': 'application/json',
    };

    let latestUsage = created.data?.usage;
    let status = created.data?.status ?? 'in_progress';
    for (let poll = 0; poll < 60 && status !== 'completed'; poll += 1) {
      if (
        status === 'failed' ||
        status === 'canceled' ||
        status === 'requires_action'
      ) {
        throw new NewApiError(`Coze chat ended with status "${status}"`, {
          statusCode: 502,
          errorCode: ERROR_CODE_DO_REQUEST_FAILED,
        });
      }
      const retrieveUrl = `${base}/v3/chat/retrieve?conversation_id=${encodeURIComponent(convId)}&chat_id=${encodeURIComponent(chatId)}`;
      const retResp = await fetchImpl(retrieveUrl, {
        method: 'GET',
        headers: authHeaders,
        signal: abortSignal,
      });
      const retJson = (await retResp.json()) as {
        data?: {
          status?: string;
          usage?: {
            input_count?: number;
            output_count?: number;
            token_count?: number;
          };
        };
      };
      status = retJson.data?.status ?? 'completed';
      if (retJson.data?.usage) {
        latestUsage = retJson.data.usage;
      }
      if (status !== 'completed') {
        await new Promise((r) => setTimeout(r, 20));
      }
    }

    const listUrl = `${base}/v3/chat/message/list?conversation_id=${encodeURIComponent(convId)}&chat_id=${encodeURIComponent(chatId)}`;
    const listResp = await fetchImpl(listUrl, {
      method: 'GET',
      headers: authHeaders,
      signal: abortSignal,
    });
    const listJson = (await listResp.json()) as {
      data?: Array<{type?: string; content?: string}>;
    };

    return new globalThis.Response(
      JSON.stringify({
        messages: listJson.data ?? [],
        usage: latestUsage,
      }),
      {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      },
    );
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (info.isStream) {
      let currentEv = '';
      let inTok = 0;
      let outTok = 0;
      await runStreamScannerHandler({
        res,
        upstreamBody: upstreamResp.body,
        info,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        maxBufferMb: this.deps.streamScannerMaxBufferMb,
        pingEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
        abortAttempt: () => info.attemptAbortController.abort(),
        onLine: async (line) => {
          if (line.startsWith('event:')) {
            currentEv = line.slice(6).trim();
            return true;
          }
          if (!line.startsWith('data:')) {
            return true;
          }
          const dStr = line.slice(5).trim();
          if (dStr === '[DONE]') {
            await writeSseLine(res, 'data: [DONE]\n\n');
            return false;
          }
          try {
            const obj = JSON.parse(dStr) as Record<string, unknown>;
            if (
              currentEv === 'conversation.message.delta' &&
              obj.type === 'answer'
            ) {
              setEventStreamHeaders(res);
              info.setFirstResponseTime();
              const ch = createOpenAIStreamResponse({
                id: `chatcmpl-coze-${info.requestId}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: info.originModelName,
                choices: [
                  {
                    index: 0,
                    delta: {content: String(obj.content ?? '')},
                    finish_reason: null,
                  },
                ],
              });
              await writeSseLine(res, `data: ${JSON.stringify(ch)}\n\n`);
            } else if (
              currentEv === 'conversation.chat.completed' &&
              isPlainRecord(obj.usage)
            ) {
              inTok = Number(obj.usage.input_count ?? 0);
              outTok = Number(obj.usage.output_count ?? 0);
              setEventStreamHeaders(res);
              info.setFirstResponseTime();
              const ch = createOpenAIStreamResponse({
                id: `chatcmpl-coze-${info.requestId}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: info.originModelName,
                choices: [{index: 0, delta: {}, finish_reason: 'stop'}],
                usage: {
                  prompt_tokens: inTok,
                  completion_tokens: outTok,
                  total_tokens: inTok + outTok,
                },
              });
              await writeSseLine(res, `data: ${JSON.stringify(ch)}\n\n`);
            }
          } catch {
            // Ignore malformed line
          }
          return true;
        },
      });
      if (hasSseHeadersCommitted(res) && !res.writableEnded) {
        res.end();
      }
      return {
        usage: {
          prompt_tokens: inTok,
          completion_tokens: outTok,
          total_tokens: inTok + outTok,
        },
        error: null,
      };
    }

    const data = (await upstreamResp.json()) as {
      messages?: Array<{type?: string; content?: string}>;
      usage?: {
        input_count?: number;
        output_count?: number;
        token_count?: number;
      };
    };
    const answer =
      data.messages?.find((m) => m.type === 'answer')?.content ?? '';
    const inCount = data.usage?.input_count ?? info.getEstimatePromptTokens();
    const outCount = data.usage?.output_count ?? 0;
    const usage = {
      prompt_tokens: inCount,
      completion_tokens: outCount,
      total_tokens: data.usage?.token_count ?? inCount + outCount,
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-coze-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: answer},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['coze-bot'];
  }

  getChannelName(): string {
    return 'coze';
  }
}

export class JimengAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://visual.volcengineapi.com'
    ).replace(/\/+$/, '');
    return `${base}/?Action=CVProcess&Version=2022-08-31`;
  }

  setupRequestHeader(_req: Request, headers: Headers): void {
    headers.set('Content-Type', 'application/json');
  }

  signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): void {
    const parts = (params.info.channelMeta?.apiKey ?? '')
      .split('|')
      .map((s) => s.trim());
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new NewApiError('Jimeng key must be "<ak>|<sk>"', {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      });
    }
    signJimengRequest({
      headers: params.headers,
      host: params.url.host,
      body: params.body,
      accessKey: parts[0],
      secretKey: parts[1],
    });
  }

  override convertImageRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    const r = isPlainRecord(request) ? request : {};
    return {
      req_key: info.getUpstreamModelName() || 'jimeng_high_aes_general_v21_L',
      prompt: r.prompt ?? '',
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as {
      code?: number;
      message?: string;
      data?: {image_urls?: string[]; binary_data_base64?: string[]};
    };
    if (data.code !== undefined && data.code !== 10000) {
      return {
        usage: null,
        error: new NewApiError(data.message || `Jimeng error ${data.code}`, {
          statusCode: 400,
        }),
      };
    }
    info.setFirstResponseTime();
    const items = [
      ...(data.data?.image_urls ?? []).map((url) => ({url})),
      ...(data.data?.binary_data_base64 ?? []).map((b64) => ({b64_json: b64})),
    ];
    res.status(200).json({
      created: Math.floor(Date.now() / 1000),
      data: items,
    });
    return {usage: createEmptyUsage(), error: null};
  }

  getModelList(): readonly string[] {
    return ['jimeng_high_aes_general_v21_L'];
  }

  getChannelName(): string {
    return 'jimeng';
  }
}

export class XunfeiAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const parts = (info.channelMeta?.apiKey ?? '')
      .split('|')
      .map((s) => s.trim());
    if (parts.length < 3 || !parts[1] || !parts[2]) {
      throw new NewApiError(
        'Xunfei Spark key must be "<APPID>|<APISecret>|<APIKey>"',
        {
          statusCode: 500,
          errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
        },
      );
    }
    const ver =
      info.requestQueryApiVersion || info.channelMeta?.apiVersion || 'v3.5';
    return buildXunfeiSignedUrl({
      baseUrl:
        info.channelMeta?.channelBaseUrl || 'https://spark-api.xf-yun.com',
      apiVersion: ver,
      apiSecret: parts[1],
      apiKey: parts[2],
    });
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Record<string, unknown> {
    const appId = (info.channelMeta?.apiKey ?? '').split('|')[0]?.trim() ?? '';
    return {
      header: {app_id: appId},
      parameter: {chat: {domain: 'generalv3.5'}},
      payload: {
        message: {
          text: (request.messages ?? []).map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: typeof m.content === 'string' ? m.content : '',
          })),
        },
      },
    };
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const data = (await upstreamResp.json()) as {
      payload?: {
        choices?: {text?: Array<{content?: string}>};
        usage?: {
          text?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };
      };
    };
    const text = data.payload?.choices?.text?.[0]?.content ?? '';
    const u = data.payload?.usage?.text ?? {};
    const usage = {
      prompt_tokens: u.prompt_tokens ?? info.getEstimatePromptTokens(),
      completion_tokens: u.completion_tokens ?? 0,
      total_tokens: u.total_tokens ?? 0,
    };
    const dto = createOpenAITextResponse({
      id: `chatcmpl-xunfei-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: info.originModelName,
      choices: [
        {
          index: 0,
          message: {role: 'assistant', content: text},
          finish_reason: 'stop',
        },
      ],
      usage,
    });
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      undefined,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return ['SparkDesk', 'SparkDesk-v3.5', 'SparkDesk-v4.0'];
  }

  getChannelName(): string {
    return 'xunfei';
  }
}
