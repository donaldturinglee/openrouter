import type {Request, Response} from 'express';
import {
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_OPENAI,
  convertRequest,
  isPlainRecord,
  type ClaudeRequest,
  type GeminiChatRequest,
  type GeneralOpenAIRequest,
} from '@openrouter/relaykit';

import {isGeminiRemoveFunctionResponseIdEnabled} from '../../system_service/service/model_settings.js';
import {RelayMode} from '../domain/relay_mode.js';
import {OpenAIAdaptor} from '../service/openai_adaptor.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {
  BaseChannelAdaptor,
  setupCommonApiHeaders,
  type AdaptorRuntimeDeps,
} from './base_adaptor.js';
import {
  CLAUDE_MODEL_LIST,
  ClaudeAdaptor,
  applyCommonClaudeHeaders,
} from './claude_adaptor.js';
import {
  GEMINI_MODEL_LIST,
  GeminiAdaptor,
  extractGeminiImagenCount,
  stripGeminiFunctionIdsInPlace,
} from './gemini_adaptor.js';
import {getVertexAccessToken, parseVertexServiceAccountKey} from './signing.js';

type VertexRequestMode = 'claude' | 'gemini' | 'opensource';

const VERTEX_CLAUDE_MODEL_MAP: Readonly<Record<string, string>> = {
  'claude-3-5-sonnet-20241022': 'claude-3-5-sonnet-v2@20241022',
  'claude-3-5-sonnet-20240620': 'claude-3-5-sonnet@20240620',
  'claude-3-5-haiku-20241022': 'claude-3-5-haiku@20241022',
  'claude-3-7-sonnet-20250219': 'claude-3-7-sonnet@20250219',
  'claude-sonnet-4-20250514': 'claude-sonnet-4@20250514',
  'claude-opus-4-20250514': 'claude-opus-4@20250514',
  'claude-sonnet-4-5-20250929': 'claude-sonnet-4-5@20250929',
  'claude-opus-4-5-20251101': 'claude-opus-4-5@20251101',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5@20251001',
};

function detectVertexMode(upstreamModel: string): VertexRequestMode {
  const lower = upstreamModel.trim().toLowerCase();
  if (lower.startsWith('claude')) {
    return 'claude';
  }
  if (lower.includes('llama') || lower.includes('-maas')) {
    return 'opensource';
  }
  return 'gemini';
}

/** Resolves per-model Vertex region from `channel.other` (plain string or `{"default": "...", "<model>": "..."}`). */
export function resolveVertexRegion(
  rawOther: string | undefined,
  originModelName: string,
): string {
  const trimmed = (rawOther ?? '').trim();
  if (trimmed === '') {
    return 'global';
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed)) {
        const specific = parsed[originModelName];
        if (typeof specific === 'string' && specific.trim() !== '') {
          return specific.trim();
        }
        if (
          typeof parsed.default === 'string' &&
          parsed.default.trim() !== ''
        ) {
          return parsed.default.trim();
        }
      }
    } catch {
      // Fallback to plain string
    }
  }
  return trimmed;
}

function resolveVertexBaseHost(customBase: string, region: string): string {
  const trimmed = customBase.replace(/\/+$/, '');
  if (trimmed !== '') {
    return trimmed;
  }
  if (region === 'global') {
    return 'https://aiplatform.googleapis.com';
  }
  if (region === 'us' || region === 'eu') {
    return `https://aiplatform.${region}.rep.googleapis.com`;
  }
  return `https://${region}-aiplatform.googleapis.com`;
}

function mapVertexClaudeModelId(model: string): string {
  if (VERTEX_CLAUDE_MODEL_MAP[model]) {
    return VERTEX_CLAUDE_MODEL_MAP[model];
  }
  const datedMatch = /^(claude-[a-z0-9.-]+)-(\d{8})$/i.exec(model);
  if (datedMatch) {
    return `${datedMatch[1]}@${datedMatch[2]}`;
  }
  return model;
}

/**
 * Google Vertex AI `ChannelAdaptor` (`ChannelType.VertexAi = 41`, `APITypeVertexAi = 19`),
 * auto-switching between Claude (`rawPredict`/`streamRawPredict`), Gemini (incl. Imagen &
 * `remove_function_response_id_enabled`), and OpenSource MaaS (`endpoints/openapi/chat/completions`),
 * with GCP Service Account RS256 JWT OAuth2 and Express `api_key` auth modes.
 */
export class VertexAiAdaptor extends BaseChannelAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;
  private readonly geminiDelegate: GeminiAdaptor;
  private readonly openAiDelegate: OpenAIAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
    this.claudeDelegate = new ClaudeAdaptor(deps);
    this.geminiDelegate = new GeminiAdaptor(deps);
    this.openAiDelegate = new OpenAIAdaptor(deps);
  }

  private isApiKeyMode(info: RelayInfo): boolean {
    const kt = (info.channelMeta?.channelOtherSettings.vertex_key_type ?? '')
      .trim()
      .toLowerCase();
    return kt === 'api_key';
  }

  getRequestUrl(info: RelayInfo): string {
    const meta = info.channelMeta;
    const model = info.getUpstreamModelName();
    const mode = detectVertexMode(model);
    const region = resolveVertexRegion(meta?.apiVersion, info.originModelName);
    const baseHost = resolveVertexBaseHost(meta?.channelBaseUrl ?? '', region);
    const apiKeyMode = this.isApiKeyMode(info);

    let projectId: string;
    if (apiKeyMode) {
      const configuredPid = meta?.channelOtherSettings.vertex_project_id;
      projectId = typeof configuredPid === 'string' ? configuredPid.trim() : '';
    } else {
      projectId = parseVertexServiceAccountKey(meta?.apiKey ?? '').project_id;
    }

    if (mode === 'opensource') {
      if (apiKeyMode) {
        throw new NewApiError(
          'Vertex AI OpenSource MaaS endpoints require service-account JSON credentials',
          {
            statusCode: 400,
            errorCode: ERROR_CODE_INVALID_REQUEST,
            skipRetry: true,
          },
        );
      }
      return `${baseHost}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/endpoints/openapi/chat/completions`;
    }

    const appendExpressKey = (urlStr: string): string => {
      if (!apiKeyMode) {
        return urlStr;
      }
      const sep = urlStr.includes('?') ? '&' : '?';
      return `${urlStr}${sep}key=${encodeURIComponent(meta?.apiKey ?? '')}`;
    };

    const projectSegment =
      projectId !== ''
        ? `/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}`
        : '';

    if (mode === 'claude') {
      const mappedModel = mapVertexClaudeModelId(model);
      const action = info.isStream ? 'streamRawPredict?alt=sse' : 'rawPredict';
      return appendExpressKey(
        `${baseHost}/v1${projectSegment}/publishers/anthropic/models/${encodeURIComponent(mappedModel)}:${action}`,
      );
    }

    const ver =
      (meta?.channelOtherSettings.vertex_api_version ?? '').trim() || 'v1';
    const cleanModel = model.replace(/^models\//, '');
    const isImagen =
      info.relayMode === RelayMode.ImagesGenerations ||
      cleanModel.toLowerCase().startsWith('imagen');
    const action = isImagen
      ? 'predict'
      : info.isStream
        ? 'streamGenerateContent?alt=sse'
        : 'generateContent';

    return appendExpressKey(
      `${baseHost}/${ver}${projectSegment}/publishers/google/models/${encodeURIComponent(cleanModel)}:${action}`,
    );
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('Content-Type', 'application/json');
    const mode = detectVertexMode(info.getUpstreamModelName());
    if (mode === 'claude') {
      applyCommonClaudeHeaders(req, headers, info, this.deps.optionCenter);
    }
  }

  async signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): Promise<void> {
    if (this.isApiKeyMode(params.info)) {
      return;
    }
    // Skip overwriting Authorization if explicit HeaderOverride set a custom token
    if (params.headers.has('authorization')) {
      return;
    }
    const creds = parseVertexServiceAccountKey(
      params.info.channelMeta?.apiKey ?? '',
    );
    const token = await getVertexAccessToken(creds, this.deps.fetchFn);
    params.headers.set('Authorization', `Bearer ${token}`);
    if (!params.headers.has('x-goog-user-project')) {
      params.headers.set('x-goog-user-project', creds.project_id);
    }
  }

  outboundImageCount(rawBody: string): number | undefined {
    return extractGeminiImagenCount(rawBody);
  }

  private wrapVertexClaudeBody(
    claudeReq: ClaudeRequest,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {
      ...claudeReq,
      anthropic_version: 'vertex-2023-10-16',
    };
    delete out.model;
    delete out.reasoningConversion;
    return out;
  }

  override async convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Promise<unknown> {
    const mode = detectVertexMode(info.getUpstreamModelName());
    if (mode === 'opensource') {
      return this.openAiDelegate.convertOpenAIRequest(req, info, request);
    }
    if (mode === 'claude') {
      const cReq = await this.claudeDelegate.convertOpenAIRequest(
        req,
        info,
        request,
      );
      return this.wrapVertexClaudeBody(cReq);
    }
    const gReq = await this.geminiDelegate.convertOpenAIRequest(
      req,
      info,
      request,
    );
    if (isGeminiRemoveFunctionResponseIdEnabled(this.deps.optionCenter)) {
      stripGeminiFunctionIdsInPlace(gReq);
    }
    return gReq;
  }

  override async convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    const mode = detectVertexMode(info.getUpstreamModelName());
    if (mode === 'claude') {
      const cReq = this.claudeDelegate.convertClaudeRequest(req, info, request);
      return this.wrapVertexClaudeBody(cReq);
    }
    if (mode === 'opensource') {
      const converted = await convertRequest<GeneralOpenAIRequest>(
        info,
        RELAY_FORMAT_OPENAI,
        request,
      );
      return this.openAiDelegate.convertOpenAIRequest(
        req,
        info,
        converted.value,
      );
    }
    return this.geminiDelegate.convertClaudeRequest(req, info, request);
  }

  override async convertOpenAIResponsesRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    const mode = detectVertexMode(info.getUpstreamModelName());
    if (mode === 'claude') {
      const cReq = await this.claudeDelegate.convertOpenAIResponsesRequest(
        req,
        info,
        request,
      );
      return this.wrapVertexClaudeBody(cReq);
    }
    if (mode === 'opensource') {
      const converted = await convertRequest<GeneralOpenAIRequest>(
        info,
        RELAY_FORMAT_OPENAI,
        request,
      );
      return this.openAiDelegate.convertOpenAIRequest(
        req,
        info,
        converted.value,
      );
    }
    return this.geminiDelegate.convertOpenAIResponsesRequest(
      req,
      info,
      request,
    );
  }

  override async convertGeminiRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<unknown> {
    const mode = detectVertexMode(info.getUpstreamModelName());
    if (mode === 'gemini') {
      const gReq = this.geminiDelegate.convertGeminiRequest(
        req,
        info,
        request,
      ) as GeminiChatRequest;
      if (isGeminiRemoveFunctionResponseIdEnabled(this.deps.optionCenter)) {
        stripGeminiFunctionIdsInPlace(gReq);
      }
      return gReq;
    }
    if (mode === 'claude') {
      const cReq = await this.claudeDelegate.convertGeminiRequest(
        req,
        info,
        request,
      );
      return this.wrapVertexClaudeBody(cReq);
    }
    const converted = await convertRequest<GeneralOpenAIRequest>(
      info,
      RELAY_FORMAT_OPENAI,
      request,
    );
    return this.openAiDelegate.convertOpenAIRequest(req, info, converted.value);
  }

  override convertImageRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): unknown {
    return this.geminiDelegate.convertImageRequest(req, info, request);
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const mode = detectVertexMode(info.getUpstreamModelName());
    if (mode === 'claude') {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }
    if (mode === 'opensource') {
      return this.openAiDelegate.doResponse(req, res, upstreamResp, info);
    }
    return this.geminiDelegate.doResponse(req, res, upstreamResp, info);
  }

  getModelList(): readonly string[] {
    return [
      'meta/llama3-405b-instruct-maas',
      ...CLAUDE_MODEL_LIST,
      ...GEMINI_MODEL_LIST,
    ];
  }

  getChannelName(): string {
    return 'vertex-ai';
  }
}
