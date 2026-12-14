import type {Request, Response} from 'express';
import {
  CONVERTER_NONE,
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  convertRequestById,
  createClaudeResponse,
  createGeminiChatResponse,
  isPlainRecord,
  lookupRequestConverter,
  mergeClaudeUsageNonZero,
  usageFromClaudeAPIUsage,
  usageFromGeminiMetadata,
  type ClaudeRequest,
  type ClaudeResponse,
  type ClaudeUsage,
  type EmbeddingRequest,
  type GeminiChatRequest,
  type GeminiChatResponse,
  type GeneralOpenAIRequest,
  type OpenAIResponsesRequest,
  type RelayFormat,
  type RerankRequest,
  type RerankResponse,
} from '@openrouter/relaykit';

import {captureUpstreamRequestId} from '../../../framework/web/request_context.js';
import {
  ChannelType,
  type AdvancedCustomConfigJson,
  type AdvancedCustomRouteJson,
} from '../../channel_service/domain/channel.js';
import {RelayMode, type RelayModeValue} from '../domain/relay_mode.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {
  BaseChannelAdaptor,
  setupCommonApiHeaders,
  type AdaptorRuntimeDeps,
} from './base_adaptor.js';
import {
  ClaudeAdaptor,
  applyClaudeServerToolBilling,
  applyCommonClaudeHeaders,
} from './claude_adaptor.js';
import {handleOpenAIResponsesResponse} from './deepseek_and_codex_adaptors.js';
import {GeminiAdaptor, applyGeminiGroundingBilling} from './gemini_adaptor.js';
import {FullOpenAIAdaptor} from './providers_adaptor.js';
import {
  deliverConvertedSseStream,
  deliverConvertedSyncResponse,
} from './stream_helpers.js';

// --- 1. `NewAPI` (`60`) & `Sub2API` (`59`) Gateway Chaining Adaptors ---

/**
 * `NewAPI` (`ChannelType.NewAPI = 60`, `APITypeNewAPI = 37`) & `Sub2API` (`59`, `APITypeSub2API = 36`)
 * meta-gateway chaining adaptor: forwards Chat, Completions, Responses, Compact, AlphaSearch,
 * DeepSeekTools, Claude Messages, Gemini, Embeddings, and Images natively without cross-protocol loss,
 * while explicitly rejecting Rerank and Audio (`endpoint not supported`).
 */
export class NewApiAdaptor extends BaseChannelAdaptor {
  private readonly openAiDelegate: FullOpenAIAdaptor;
  private readonly claudeDelegate: ClaudeAdaptor;
  private readonly geminiDelegate: GeminiAdaptor;

  constructor(
    deps: AdaptorRuntimeDeps,
    private readonly gatewayLabel: 'newapi' | 'sub2api' = 'newapi',
  ) {
    super(deps);
    this.openAiDelegate = new FullOpenAIAdaptor(deps, gatewayLabel);
    this.claudeDelegate = new ClaudeAdaptor(deps);
    this.geminiDelegate = new GeminiAdaptor(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (info.channelMeta?.channelBaseUrl ?? '').replace(/\/+$/, '');
    if (info.relayMode === RelayMode.AlphaSearch) {
      return `${base}/v1/alpha/search`;
    }
    if (info.relayMode === RelayMode.ToolsSearch) {
      return `${base}/v1/tools/search`;
    }
    if (info.relayMode === RelayMode.ToolsFetch) {
      return `${base}/v1/tools/fetch`;
    }
    if (info.relayMode === RelayMode.ResponsesCompact) {
      return `${base}/v1/responses/compact`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/v1/responses`;
    }
    if (info.relayMode === RelayMode.Gemini) {
      const origPath = info.requestUrlPath.startsWith('/')
        ? info.requestUrlPath
        : `/${info.requestUrlPath}`;
      if (info.channelMeta?.isModelMapped) {
        const replaced = origPath.replace(
          /(\/models\/)([^:?/]+)/,
          `$1${encodeURIComponent(info.getUpstreamModelName())}`,
        );
        return `${base}${replaced}`;
      }
      return `${base}${origPath}`;
    }
    const reqPath = info.requestUrlPath.startsWith('/')
      ? info.requestUrlPath
      : `/${info.requestUrlPath}`;
    return `${base}${reqPath}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    const apiKey = info.channelMeta?.apiKey ?? '';
    headers.set('Authorization', `Bearer ${apiKey}`);

    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      headers.set('x-api-key', apiKey);
      const clientVer = (req.header('anthropic-version') ?? '').trim();
      headers.set('anthropic-version', clientVer || '2023-06-01');
      applyCommonClaudeHeaders(req, headers, info, this.deps.optionCenter);
    } else if (info.relayFormat === RELAY_FORMAT_GEMINI) {
      headers.set('x-goog-api-key', apiKey);
    }
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    return this.openAiDelegate.convertOpenAIRequest(req, info, request);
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

  override convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): ClaudeRequest {
    return this.claudeDelegate.convertClaudeRequest(req, info, request);
  }

  override convertGeminiRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): GeminiChatRequest {
    return this.geminiDelegate.convertGeminiRequest(req, info, request);
  }

  override convertEmbeddingRequest(
    req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): EmbeddingRequest {
    return this.openAiDelegate.convertEmbeddingRequest(req, info, request);
  }

  override convertImageRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    return this.openAiDelegate.convertImageRequest(req, info, request);
  }

  override convertRerankRequest(): never {
    return this.unsupportedEndpoint('Rerank');
  }

  override convertAudioRequest(): never {
    return this.unsupportedEndpoint('Audio');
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
      info.relayMode === RelayMode.AlphaSearch ||
      info.relayMode === RelayMode.ToolsSearch ||
      info.relayMode === RelayMode.ToolsFetch
    ) {
      return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
    }
    if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    if (info.relayFormat === RELAY_FORMAT_GEMINI) {
      return this.geminiDelegate.doResponse(req, res, upstreamResp, info);
    }
    return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
  }

  getModelList(): readonly string[] {
    return [];
  }

  getChannelName(): string {
    return this.gatewayLabel;
  }
}

// --- 2. `AdvancedCustom` (`58`) + `vLLM` (`62`) + `SGLang` (`63`) Declarative Adaptor ---

/** Normalized route entry for `AdvancedCustom`, `vLLM`, and `SGLang`. */
export interface NormalizedAdvancedRoute {
  incomingPath: string;
  upstreamPath: string;
  converter: string;
  models: string[];
  passThroughBodyEnabled: boolean;
  auth: {
    type: 'default' | 'none' | 'header' | 'query';
    name?: string;
    value?: string;
  };
}

/** Allowed converter IDs in `AdvancedCustom` (`IsAdvancedCustomConverterAllowed`). */
export const ALLOWED_ADVANCED_CUSTOM_CONVERTERS = new Set<string>([
  '',
  'none',
  'jina_rerank_to_sglang',
  'anthropic_messages_to_openai_chat_completions',
  'claude_messages_to_openai_responses',
  'openai_chat_completions_to_anthropic_messages',
  'openai_chat_completions_to_openai_responses',
  'openai_chat_completions_to_gemini_generate_content',
  'openai_responses_to_openai_chat_completions',
  'openai_responses_to_gemini_generate_content',
  'gemini_generate_content_to_openai_chat_completions',
  'gemini_generate_content_to_openai_responses',
]);

/** Checks whether `converter` permits `pass_through_body_enabled` (`SupportsPassThroughBody`). */
export function advancedRouteSupportsPassThrough(converter: string): boolean {
  const c = converter.trim();
  return c === '' || c === 'none' || c === 'jina_rerank_to_sglang';
}

/** Built-in preset routes for `vLLM` (`62`) and `SGLang` (`63`) (`GetAdvancedCustomPreset`). */
export function getAdvancedCustomPresetRoutes(
  channelType: number,
): NormalizedAdvancedRoute[] {
  if (channelType !== ChannelType.VLLM && channelType !== ChannelType.SGLang) {
    return [];
  }

  const basePaths = [
    '/v1/chat/completions',
    '/v1/completions',
    '/v1/responses',
    '/v1/embeddings',
    '/v1/messages',
    '/v1/models',
  ];

  const routes: NormalizedAdvancedRoute[] = basePaths.map((p) => ({
    incomingPath: p,
    upstreamPath: p,
    converter: 'none',
    models: [],
    passThroughBodyEnabled: false,
    auth: {
      type: 'header',
      name: 'Authorization',
      value: 'Bearer {api_key}',
    },
  }));

  if (channelType === ChannelType.SGLang) {
    for (const rerankIn of ['/v1/rerank', '/rerank']) {
      routes.push({
        incomingPath: rerankIn,
        upstreamPath: '/v1/rerank',
        converter: 'jina_rerank_to_sglang',
        models: [],
        passThroughBodyEnabled: false,
        auth: {
          type: 'header',
          name: 'Authorization',
          value: 'Bearer {api_key}',
        },
      });
    }
  }

  return routes;
}

function normalizeRouteEntry(
  raw: AdvancedCustomRouteJson,
  fallbackPath = '',
): NormalizedAdvancedRoute | null {
  if (raw.enabled === false) {
    return null;
  }
  const incomingPath = String(
    raw.incoming_path ?? raw.path ?? fallbackPath,
  ).trim();
  if (!incomingPath.startsWith('/')) {
    return null;
  }
  const upstreamPath = String(
    raw.upstream_path ?? raw.upstream_url ?? incomingPath,
  ).trim();
  const converter = String(raw.converter ?? 'none').trim() || 'none';
  const models = Array.isArray(raw.models)
    ? raw.models.filter(
        (m): m is string => typeof m === 'string' && m.trim() !== '',
      )
    : [];

  let auth: NormalizedAdvancedRoute['auth'] = {type: 'default'};
  if (isPlainRecord(raw.auth)) {
    const rawAuth = raw.auth as Record<string, unknown>;
    const aType = String(rawAuth.type ?? rawAuth.mode ?? '')
      .trim()
      .toLowerCase();
    if (aType === 'none') {
      auth = {type: 'none'};
    } else if (aType === 'header') {
      auth = {
        type: 'header',
        name: String(rawAuth.name ?? rawAuth.header_name ?? 'Authorization'),
        value: String(
          rawAuth.value ?? rawAuth.value_template ?? 'Bearer {api_key}',
        ),
      };
    } else if (aType === 'query') {
      auth = {
        type: 'query',
        name: String(rawAuth.name ?? rawAuth.query_param ?? 'key'),
        value: String(rawAuth.value ?? rawAuth.value_template ?? '{api_key}'),
      };
    }
  }

  return {
    incomingPath,
    upstreamPath,
    converter,
    models,
    passThroughBodyEnabled: Boolean(raw.pass_through_body_enabled),
    auth,
  };
}

/** Extracts normalized routes for an `AdvancedCustom`, `vLLM`, or `SGLang` channel. */
export function resolveAdvancedCustomRoutes(
  config: AdvancedCustomConfigJson | undefined,
  channelType: number,
): NormalizedAdvancedRoute[] {
  const explicit: NormalizedAdvancedRoute[] = [];
  if (config) {
    if (Array.isArray(config.advanced_routes)) {
      for (const r of config.advanced_routes) {
        if (isPlainRecord(r)) {
          const norm = normalizeRouteEntry(r as AdvancedCustomRouteJson);
          if (norm) {
            explicit.push(norm);
          }
        }
      }
    } else if (Array.isArray(config.routes)) {
      for (const r of config.routes) {
        if (isPlainRecord(r)) {
          const norm = normalizeRouteEntry(r as AdvancedCustomRouteJson);
          if (norm) {
            explicit.push(norm);
          }
        }
      }
    } else if (isPlainRecord(config.routes)) {
      for (const [pathKey, r] of Object.entries(config.routes)) {
        if (isPlainRecord(r)) {
          const norm = normalizeRouteEntry(
            r as AdvancedCustomRouteJson,
            pathKey,
          );
          if (norm) {
            explicit.push(norm);
          }
        }
      }
    }
  }

  if (explicit.length > 0) {
    return explicit;
  }
  return getAdvancedCustomPresetRoutes(channelType);
}

function incomingPathMatches(routePath: string, reqPathname: string): boolean {
  if (routePath === reqPathname) {
    return true;
  }
  // `:generateContent` in routePath matches both `:generateContent` and `:streamGenerateContent`
  if (routePath.endsWith(':generateContent')) {
    const streamVariant = `${routePath.slice(0, -':generateContent'.length)}:streamGenerateContent`;
    if (
      pathPatternMatches(routePath, reqPathname) ||
      pathPatternMatches(streamVariant, reqPathname)
    ) {
      return true;
    }
  }
  return pathPatternMatches(routePath, reqPathname);
}

function pathPatternMatches(pattern: string, actual: string): boolean {
  if (!pattern.includes('{model}')) {
    return pattern === actual;
  }
  const escaped = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace('\\{model\\}', '([^/:]+)');
  return new RegExp(`^${escaped}$`).test(actual);
}

function modelMatchesRouteRule(models: string[], originModel: string): boolean {
  if (models.length === 0) {
    return true;
  }
  for (const rawRule of models) {
    const rule = rawRule.trim();
    if (rule.toLowerCase().startsWith('re:')) {
      const pat = rule.slice(3);
      try {
        if (pat !== '' && new RegExp(pat).test(originModel)) {
          return true;
        }
      } catch {
        // Ignore invalid regex
      }
    } else if (rule === originModel) {
      return true;
    }
  }
  return false;
}

/** Matches `(incomingPath, originModelName)` against configured `AdvancedCustom` routes (`MatchPathForModel`). */
export function matchAdvancedCustomRoute(
  config: AdvancedCustomConfigJson | undefined,
  channelType: number,
  incomingPath: string,
  originModelName: string,
): NormalizedAdvancedRoute | null {
  const cleanPath = incomingPath.split('?')[0] || incomingPath;
  const routes = resolveAdvancedCustomRoutes(config, channelType);

  // Check specific model routes before catch-all `models: []` routes on the same path
  for (const route of routes) {
    if (
      route.models.length > 0 &&
      incomingPathMatches(route.incomingPath, cleanPath) &&
      modelMatchesRouteRule(route.models, originModelName)
    ) {
      return route;
    }
  }
  for (const route of routes) {
    if (
      route.models.length === 0 &&
      incomingPathMatches(route.incomingPath, cleanPath)
    ) {
      return route;
    }
  }
  return null;
}

/**
 * Declarative `AdvancedCustom` (`58`), `vLLM` (`62`), `SGLang` (`63`), and `ProviderPlugin` (`61`) adaptor.
 */
export class AdvancedCustomAdaptor extends BaseChannelAdaptor {
  private readonly openAiDelegate: FullOpenAIAdaptor;
  private readonly claudeDelegate: ClaudeAdaptor;
  private readonly geminiDelegate: GeminiAdaptor;
  private activeRoute: NormalizedAdvancedRoute | null = null;
  private lastRerankRequest: RerankRequest | null = null;

  constructor(
    deps: AdaptorRuntimeDeps,
    private readonly label = 'advanced-custom',
  ) {
    super(deps);
    this.openAiDelegate = new FullOpenAIAdaptor(deps, label);
    this.claudeDelegate = new ClaudeAdaptor(deps);
    this.geminiDelegate = new GeminiAdaptor(deps);
  }

  override init(info: RelayInfo): void {
    const meta = info.channelMeta;
    this.activeRoute = matchAdvancedCustomRoute(
      meta?.channelOtherSettings.advanced_custom,
      meta?.channelType ?? ChannelType.AdvancedCustom,
      info.requestPathname,
      info.originModelName,
    );
    if (
      this.activeRoute?.passThroughBodyEnabled &&
      advancedRouteSupportsPassThrough(this.activeRoute.converter) &&
      meta
    ) {
      meta.channelSetting = {
        ...meta.channelSetting,
        pass_through_body_enabled: true,
      };
    }
  }

  private ensureMatchedRoute(info: RelayInfo): NormalizedAdvancedRoute {
    if (!this.activeRoute) {
      this.init(info);
    }
    if (!this.activeRoute) {
      throw new NewApiError(
        `no AdvancedCustom route matched (${info.requestPathname}, model="${info.originModelName}")`,
        {
          statusCode: 400,
          errorCode: ERROR_CODE_INVALID_REQUEST,
          skipRetry: true,
        },
      );
    }
    if (!ALLOWED_ADVANCED_CUSTOM_CONVERTERS.has(this.activeRoute.converter)) {
      throw new NewApiError(
        `unsupported AdvancedCustom converter "${this.activeRoute.converter}"`,
        {
          statusCode: 400,
          errorCode: ERROR_CODE_INVALID_REQUEST,
          skipRetry: true,
        },
      );
    }
    return this.activeRoute;
  }

  private resolveTargetUpstreamFormat(
    info: RelayInfo,
    route: NormalizedAdvancedRoute,
  ): RelayFormat {
    const conv = route.converter;
    if (!conv || conv === CONVERTER_NONE || conv === 'jina_rerank_to_sglang') {
      return info.relayFormat;
    }
    const spec = lookupRequestConverter(conv);
    return spec?.to ?? info.relayFormat;
  }

  getRequestUrl(info: RelayInfo): string {
    const route = this.ensureMatchedRoute(info);
    const modelEncoded = encodeURIComponent(info.getUpstreamModelName());
    let upPath = route.upstreamPath.split('{model}').join(modelEncoded);

    if (
      info.isStream &&
      (route.converter ===
        'openai_chat_completions_to_gemini_generate_content' ||
        route.converter === 'openai_responses_to_gemini_generate_content')
    ) {
      upPath = upPath.replace(':generateContent', ':streamGenerateContent');
      if (!upPath.includes('alt=sse')) {
        upPath += upPath.includes('?') ? '&alt=sse' : '?alt=sse';
      }
    }

    if (upPath.startsWith('http://') || upPath.startsWith('https://')) {
      return upPath;
    }
    const base = (info.channelMeta?.channelBaseUrl ?? '').replace(/\/+$/, '');
    if (!base) {
      throw new NewApiError(
        'AdvancedCustom relative upstream_path requires channel base_url',
        {
          statusCode: 500,
          errorCode: ERROR_CODE_INVALID_REQUEST,
          skipRetry: true,
        },
      );
    }
    return `${base}${upPath.startsWith('/') ? upPath : `/${upPath}`}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    const route = this.ensureMatchedRoute(info);
    const apiKey = info.channelMeta?.apiKey ?? '';

    if (route.auth.type === 'default') {
      if (apiKey !== '') {
        headers.set('Authorization', `Bearer ${apiKey}`);
      }
    } else if (route.auth.type === 'header' && route.auth.name) {
      const val = (route.auth.value ?? '')
        .replaceAll('{api_key}', apiKey)
        .trim();
      if (
        val !== '' &&
        !(apiKey === '' && route.auth.value === 'Bearer {api_key}')
      ) {
        headers.set(route.auth.name, val);
      }
    }

    const targetFmt = this.resolveTargetUpstreamFormat(info, route);
    if (targetFmt === RELAY_FORMAT_CLAUDE) {
      const clientVer = (req.header('anthropic-version') ?? '').trim();
      if (!headers.has('anthropic-version')) {
        headers.set('anthropic-version', clientVer || '2023-06-01');
      }
      applyCommonClaudeHeaders(req, headers, info, this.deps.optionCenter);
    }
  }

  signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): void {
    const route = this.ensureMatchedRoute(params.info);
    if (route.auth.type === 'query' && route.auth.name) {
      const apiKey = params.info.channelMeta?.apiKey ?? '';
      const val = (route.auth.value ?? '').replaceAll('{api_key}', apiKey);
      params.url.searchParams.set(route.auth.name, val);
    }
  }

  override async doRequest(
    req: Request,
    res: Response,
    info: RelayInfo,
    requestBody: Uint8Array | string,
    abortSignal?: AbortSignal,
  ): Promise<globalThis.Response> {
    const route = this.ensureMatchedRoute(info);
    if (
      info.channelMeta?.channelSetting.pass_through_body_enabled &&
      !advancedRouteSupportsPassThrough(route.converter)
    ) {
      throw new NewApiError(
        'advanced custom converter routes cannot be used with pass-through request body',
        {
          statusCode: 400,
          errorCode: ERROR_CODE_INVALID_REQUEST,
          skipRetry: true,
        },
      );
    }
    return super.doRequest(req, res, info, requestBody, abortSignal);
  }

  private async runConfiguredConverterOrNative(
    info: RelayInfo,
    request: unknown,
    nativeFn: () => unknown,
  ): Promise<unknown> {
    const route = this.ensureMatchedRoute(info);
    if (!route.converter || route.converter === CONVERTER_NONE) {
      return nativeFn();
    }
    const res = await convertRequestById(info, route.converter, request);
    return res.value;
  }

  override convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Promise<unknown> {
    return this.runConfiguredConverterOrNative(info, request, () =>
      this.openAiDelegate.convertOpenAIRequest(req, info, request),
    );
  }

  override convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    return this.runConfiguredConverterOrNative(info, request, () =>
      this.claudeDelegate.convertClaudeRequest(req, info, request),
    );
  }

  override convertOpenAIResponsesRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    return this.runConfiguredConverterOrNative(info, request, () =>
      this.openAiDelegate.convertOpenAIResponsesRequest(req, info, request),
    );
  }

  override convertGeminiRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    return this.runConfiguredConverterOrNative(info, request, () =>
      this.geminiDelegate.convertGeminiRequest(req, info, request),
    );
  }

  override convertEmbeddingRequest(
    req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): EmbeddingRequest {
    this.ensureMatchedRoute(info);
    return this.openAiDelegate.convertEmbeddingRequest(req, info, request);
  }

  override convertRerankRequest(
    _req: Request,
    _relayMode: RelayModeValue,
    request: RerankRequest,
  ): RerankRequest {
    this.lastRerankRequest = request;
    return {
      model: request.model,
      query: request.query,
      documents: request.documents,
      ...(request.top_n !== undefined ? {top_n: request.top_n} : {}),
      ...(request.return_documents !== undefined
        ? {return_documents: request.return_documents}
        : {}),
    };
  }

  override convertImageRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    this.ensureMatchedRoute(info);
    return this.openAiDelegate.convertImageRequest(req, info, request);
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const route = this.ensureMatchedRoute(info);

    // SGLang array Rerank response normalization (`jina_rerank_to_sglang`)
    if (route.converter === 'jina_rerank_to_sglang') {
      captureUpstreamRequestId(res.req, upstreamResp.headers);
      const raw = (await upstreamResp.json()) as unknown;
      const promptTokens = info.getEstimatePromptTokens();
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 0,
        total_tokens: promptTokens,
      };
      info.setFirstResponseTime();

      if (Array.isArray(raw)) {
        const docs = this.lastRerankRequest?.documents ?? [];
        const returnDocs = Boolean(this.lastRerankRequest?.return_documents);
        const rerankResp: RerankResponse = {
          id: `rerank-${info.requestId || Date.now()}`,
          model: info.originModelName,
          results: raw.map((entry, idx) => {
            const obj = isPlainRecord(entry) ? entry : {};
            const docIdx = typeof obj.index === 'number' ? obj.index : idx;
            const score =
              typeof obj.relevance_score === 'number'
                ? obj.relevance_score
                : Number(obj.score ?? 0);
            const rawDoc = docs[docIdx];
            const docText =
              typeof rawDoc === 'string'
                ? rawDoc
                : isPlainRecord(rawDoc) && typeof rawDoc.text === 'string'
                  ? rawDoc.text
                  : '';
            return {
              index: docIdx,
              relevance_score: score,
              ...(returnDocs ? {document: {text: docText}} : {}),
            };
          }),
          usage,
        };
        res.status(200).json(rerankResp);
        return {usage, error: null};
      }

      res.status(upstreamResp.status).json(raw);
      return {usage, error: null};
    }

    const upstreamFormat = this.resolveTargetUpstreamFormat(info, route);
    const isSglang = info.channelMeta?.channelType === ChannelType.SGLang;

    if (
      upstreamFormat === RELAY_FORMAT_OPENAI_RESPONSES ||
      info.relayMode === RelayMode.ResponsesCompact ||
      info.relayMode === RelayMode.AlphaSearch
    ) {
      return handleOpenAIResponsesResponse({
        res,
        upstreamResp,
        info,
        deps: this.deps,
        normalizeSglangTimestamps: isSglang,
      });
    }

    if (upstreamFormat === RELAY_FORMAT_CLAUDE) {
      const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
      if (ct.includes('text/event-stream') || info.isStream) {
        let mergedU: ClaudeUsage | null = null;
        const streamRes = await deliverConvertedSseStream({
          res,
          upstreamResp,
          info,
          upstreamFormat: RELAY_FORMAT_CLAUDE,
          streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
          maxBufferMb: this.deps.streamScannerMaxBufferMb,
          pingEnabled: this.deps.pingIntervalEnabled,
          pingIntervalSeconds: this.deps.pingIntervalSeconds,
          parseFrame: (dataStr, evName) => {
            try {
              const p = JSON.parse(dataStr) as ClaudeResponse;
              if (!p.type && evName) {
                p.type = evName;
              }
              if (p.type === 'ping') {
                return null;
              }
              const ev = createClaudeResponse(p);
              const u = ev.usage ?? ev.message?.usage;
              if (u) {
                mergedU = mergeClaudeUsageNonZero(mergedU, u);
                applyClaudeServerToolBilling(info, mergedU ?? undefined);
              }
              if (ev.type === 'message_delta' && mergedU) {
                ev.usage = {...mergedU};
              }
              return ev;
            } catch {
              return null;
            }
          },
        });
        return {
          usage: mergedU ? usageFromClaudeAPIUsage(mergedU) : streamRes.usage,
          error: streamRes.error,
        };
      }
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }

    if (upstreamFormat === RELAY_FORMAT_GEMINI) {
      const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
      if (ct.includes('text/event-stream') || info.isStream) {
        return deliverConvertedSseStream({
          res,
          upstreamResp,
          info,
          upstreamFormat: RELAY_FORMAT_GEMINI,
          streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
          maxBufferMb: this.deps.streamScannerMaxBufferMb,
          pingEnabled: this.deps.pingIntervalEnabled,
          pingIntervalSeconds: this.deps.pingIntervalSeconds,
          parseFrame: (dataStr) => {
            try {
              const g = createGeminiChatResponse(
                JSON.parse(dataStr) as GeminiChatResponse,
              );
              applyGeminiGroundingBilling(info, g);
              return g;
            } catch {
              return null;
            }
          },
        });
      }
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      let parsed: GeminiChatResponse;
      try {
        parsed = JSON.parse(
          Buffer.from(rawBytes).toString('utf8'),
        ) as GeminiChatResponse;
      } catch {
        return {
          usage: null,
          error: new NewApiError('invalid Gemini JSON response', {
            statusCode: 502,
            errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
          }),
        };
      }
      const gResp = createGeminiChatResponse(parsed);
      applyGeminiGroundingBilling(info, gResp);
      return deliverConvertedSyncResponse(
        res,
        upstreamResp,
        info,
        gResp,
        rawBytes,
        usageFromGeminiMetadata(
          gResp.usageMetadata,
          info.getEstimatePromptTokens(),
        ),
      );
    }

    return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
  }

  getModelList(): readonly string[] {
    return [];
  }

  getChannelName(): string {
    return this.label;
  }
}
