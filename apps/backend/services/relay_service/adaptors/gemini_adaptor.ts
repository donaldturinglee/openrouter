import type {Request, Response} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_GEMINI,
  applyReasoningToGemini,
  convertRequest,
  createEmptyUsage,
  createGeminiChatRequest,
  createGeminiChatResponse,
  fromGemini,
  isPlainRecord,
  usageFromGeminiMetadata,
  type EmbeddingRequest,
  type GeminiBatchEmbeddingRequest,
  type GeminiChatRequest,
  type GeminiChatResponse,
  type GeneralOpenAIRequest,
} from '@openrouter/relaykit';

import {
  getGeminiVersionSetting,
  isGeminiRemoveFunctionResponseIdEnabled,
} from '../../system_service/service/model_settings.js';
import {RelayMode} from '../domain/relay_mode.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {
  BaseChannelAdaptor,
  setupCommonApiHeaders,
  type AdaptorRuntimeDeps,
} from './base_adaptor.js';
import {
  deliverConvertedSseStream,
  deliverConvertedSyncResponse,
} from './stream_helpers.js';

export const GEMINI_MODEL_LIST = [
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-2.0-flash-exp',
  'gemini-3-pro-image',
  'imagen-3.0-generate-002',
  'text-embedding-004',
  'gemini-embedding-001',
] as const;

const GEMINI_OUTPUT_DIM_MODELS = new Set([
  'text-embedding-004',
  'gemini-embedding-exp-03-07',
  'gemini-embedding-001',
]);

/** Strips `functionCall.id` and `functionResponse.id` when `remove_function_response_id_enabled` is true. */
export function stripGeminiFunctionIdsInPlace(req: GeminiChatRequest): void {
  for (const content of req.contents ?? []) {
    for (const part of content.parts ?? []) {
      if (part.functionCall && 'id' in part.functionCall) {
        delete part.functionCall.id;
      }
      if (part.functionResponse && 'id' in part.functionResponse) {
        delete part.functionResponse.id;
      }
    }
  }
}

/** Records Gemini `groundingMetadata` search queries onto `info.builtInToolCounts`. */
export function applyGeminiGroundingBilling(
  info: RelayInfo,
  resp: GeminiChatResponse,
): void {
  const uniqueQueries = new Set<string>();
  for (const cand of resp.candidates ?? []) {
    const gm = cand.groundingMetadata;
    if (!gm) {
      continue;
    }
    for (const q of gm.webSearchQueries ?? []) {
      if (typeof q === 'string' && q.trim() !== '') {
        uniqueQueries.add(q.trim());
      }
    }
    for (const q of gm.imageSearchQueries ?? []) {
      if (typeof q === 'string' && q.trim() !== '') {
        uniqueQueries.add(q.trim());
      }
    }
  }
  if (uniqueQueries.size > 0) {
    info.setBillableToolCount('google_search', uniqueQueries.size);
    info.setBillableToolCount('google_search_grounded_prompt', 1);
  }
}

/** Extracts Imagen `parameters.sampleCount` (defaulting to `4` when `instances` is present). */
export function extractGeminiImagenCount(rawBody: string): number | undefined {
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!isPlainRecord(parsed)) {
      return undefined;
    }
    if (
      isPlainRecord(parsed.parameters) &&
      typeof parsed.parameters.sampleCount === 'number'
    ) {
      return Math.max(1, Math.trunc(parsed.parameters.sampleCount));
    }
    if (Array.isArray(parsed.instances)) {
      return 4;
    }
  } catch {
    // Ignore invalid JSON
  }
  return undefined;
}

/** Builds a Gemini Imagen `:predict` payload from an OpenAI `ImageRequest`. */
export function buildGeminiImagenRequest(
  rawReq: unknown,
): Record<string, unknown> {
  const r = isPlainRecord(rawReq) ? rawReq : {};
  const prompt = typeof r.prompt === 'string' ? r.prompt : '';
  const n = typeof r.n === 'number' && r.n > 0 ? Math.trunc(r.n) : 1;
  const size = typeof r.size === 'string' ? r.size.trim() : '1024x1024';

  const sizeMap: Record<string, string> = {
    '1024x1024': '1:1',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
    '1024x1792': '9:16',
    '1792x1024': '16:9',
  };
  let aspectRatio = sizeMap[size] ?? '1:1';
  if (!sizeMap[size] && /^\d+x\d+$/.test(size)) {
    const [w, h] = size.split('x');
    aspectRatio = `${w}:${h}`;
  }
  const qual = typeof r.quality === 'string' ? r.quality.toLowerCase() : '';
  const imageSize =
    qual === 'hd' || qual === 'high' || qual === '2k' ? '2K' : '1K';

  return {
    instances: [{prompt}],
    parameters: {
      sampleCount: n,
      aspectRatio,
      personGeneration: 'allow_adult',
      imageSize,
    },
  };
}

/**
 * Google Gemini `ChannelAdaptor` (`ChannelType.Gemini = 24`, `APITypeGemini = 9`).
 */
export class GeminiAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  override init(info: RelayInfo): void {
    if (info.relayMode === RelayMode.Gemini && info.isStream) {
      info.disablePing = true;
    }
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl ||
      'https://generativelanguage.googleapis.com'
    ).replace(/\/+$/, '');
    const model = info.getUpstreamModelName().replace(/^models\//, '');
    const version =
      info.channelMeta?.apiVersion?.trim() ||
      getGeminiVersionSetting(this.deps.optionCenter, model);

    let action = info.isStream
      ? 'streamGenerateContent?alt=sse'
      : 'generateContent';

    const lowerModel = model.toLowerCase();
    if (
      info.relayMode === RelayMode.ImagesGenerations ||
      lowerModel.startsWith('imagen')
    ) {
      action = 'predict';
    } else if (info.relayMode === RelayMode.Embeddings) {
      action = 'batchEmbedContents';
    } else if (info.requestPathname.includes(':embedContent')) {
      action = 'embedContent';
    } else if (info.requestPathname.includes(':batchEmbedContents')) {
      action = 'batchEmbedContents';
    }

    return `${base}/${version}/models/${encodeURIComponent(model)}:${action}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('x-goog-api-key', info.channelMeta?.apiKey ?? '');
  }

  outboundImageCount(rawBody: string): number | undefined {
    return extractGeminiImagenCount(rawBody);
  }

  override convertGeminiRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): GeminiChatRequest {
    const gemReq = createGeminiChatRequest(
      request as Record<string, unknown> | GeminiChatRequest,
    );
    if (gemReq.contents.length > 0 && !gemReq.contents[0]!.role) {
      gemReq.contents[0]!.role = 'user';
    }
    for (const c of gemReq.contents) {
      for (const p of c.parts) {
        if (
          p.fileData?.fileUri &&
          (p.fileData.fileUri.includes('youtube.com/') ||
            p.fileData.fileUri.includes('youtu.be/')) &&
          !p.fileData.mimeType
        ) {
          p.fileData.mimeType = 'video/webm';
        }
      }
    }
    const rState = info.reasoningState();
    if (rState) {
      const extracted = fromGemini(gemReq, rState);
      applyReasoningToGemini(
        gemReq,
        info.getUpstreamModelName(),
        extracted.intent,
        info.convOptions(),
      );
    }
    if (isGeminiRemoveFunctionResponseIdEnabled(this.deps.optionCenter)) {
      stripGeminiFunctionIdsInPlace(gemReq);
    }
    return gemReq;
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Promise<GeminiChatRequest> {
    return convertRequest<GeminiChatRequest>(
      info,
      RELAY_FORMAT_GEMINI,
      request,
    ).then((r) => {
      if (isGeminiRemoveFunctionResponseIdEnabled(this.deps.optionCenter)) {
        stripGeminiFunctionIdsInPlace(r.value);
      }
      return r.value;
    });
  }

  override convertClaudeRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeminiChatRequest> {
    return convertRequest<GeminiChatRequest>(
      info,
      RELAY_FORMAT_GEMINI,
      request,
    ).then((r) => {
      if (isGeminiRemoveFunctionResponseIdEnabled(this.deps.optionCenter)) {
        stripGeminiFunctionIdsInPlace(r.value);
      }
      return r.value;
    });
  }

  override convertOpenAIResponsesRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeminiChatRequest> {
    return convertRequest<GeminiChatRequest>(
      info,
      RELAY_FORMAT_GEMINI,
      request,
    ).then((r) => {
      if (isGeminiRemoveFunctionResponseIdEnabled(this.deps.optionCenter)) {
        stripGeminiFunctionIdsInPlace(r.value);
      }
      return r.value;
    });
  }

  override convertEmbeddingRequest(
    _req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): GeminiBatchEmbeddingRequest {
    const model = info.getUpstreamModelName().replace(/^models\//, '');
    const rawInputs = Array.isArray(request.input)
      ? request.input
      : [request.input];
    const texts: string[] = [];
    for (const item of rawInputs) {
      if (typeof item !== 'string') {
        throw new NewApiError(
          'Gemini embeddings require string or string[] input',
          {
            statusCode: 400,
            errorCode: ERROR_CODE_INVALID_REQUEST,
            errorType: 'invalid_request_error',
            skipRetry: true,
          },
        );
      }
      texts.push(item);
    }
    const allowDims =
      typeof request.dimensions === 'number' &&
      request.dimensions > 0 &&
      GEMINI_OUTPUT_DIM_MODELS.has(model);

    return {
      requests: texts.map((text) => ({
        model: `models/${model}`,
        content: {parts: [{text}]},
        ...(allowDims ? {outputDimensionality: request.dimensions} : {}),
      })),
    };
  }

  override convertImageRequest(
    _req: Request,
    _info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    return buildGeminiImagenRequest(request);
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();

    // Embeddings (`:embedContent` or `:batchEmbedContents`)
    if (
      info.relayMode === RelayMode.Embeddings ||
      info.requestPathname.includes(':embedContent') ||
      info.requestPathname.includes(':batchEmbedContents')
    ) {
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      const parsed = JSON.parse(
        Buffer.from(rawBytes).toString('utf8'),
      ) as Record<string, unknown>;
      info.setFirstResponseTime();

      if (info.relayMode === RelayMode.Embeddings) {
        const embs = Array.isArray(parsed.embeddings)
          ? parsed.embeddings
          : isPlainRecord(parsed.embedding)
            ? [parsed.embedding]
            : [];
        const oaiEmbResp = {
          object: 'list',
          model: info.originModelName,
          data: embs.map((e, idx) => ({
            object: 'embedding',
            index: idx,
            embedding:
              isPlainRecord(e) && Array.isArray(e.values) ? e.values : [],
          })),
          usage: {
            prompt_tokens: info.getEstimatePromptTokens(),
            completion_tokens: 0,
            total_tokens: info.getEstimatePromptTokens(),
          },
        };
        res
          .status(200)
          .setHeader('Content-Type', 'application/json')
          .send(JSON.stringify(oaiEmbResp));
        return {usage: oaiEmbResp.usage, error: null};
      }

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

    // Imagen `:predict`
    if (
      info.relayMode === RelayMode.ImagesGenerations ||
      info.getUpstreamModelName().toLowerCase().startsWith('imagen')
    ) {
      const data = (await upstreamResp.json()) as {
        predictions?: Array<{bytesBase64Encoded?: string}>;
      };
      const preds = (data.predictions ?? []).filter((p) =>
        Boolean(p.bytesBase64Encoded),
      );
      info.setFirstResponseTime();
      const imgResp = {
        created: Math.floor(Date.now() / 1000),
        data: preds.map((p) => ({b64_json: p.bytesBase64Encoded})),
      };
      res.status(200).json(imgResp);
      const promptTokens = Math.max(1, preds.length) * 258;
      return {
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 0,
          total_tokens: promptTokens,
        },
        error: null,
      };
    }

    // Streaming SSE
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
            const parsed = JSON.parse(dataStr) as GeminiChatResponse;
            const gemChunk = createGeminiChatResponse(parsed);
            applyGeminiGroundingBilling(info, gemChunk);
            return gemChunk;
          } catch {
            return null;
          }
        },
      });
    }

    // Non-streaming JSON
    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8'));
    } catch {
      return {
        usage: null,
        error: new NewApiError('invalid Gemini upstream JSON response', {
          statusCode: 502,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
      };
    }
    const gemResp = createGeminiChatResponse(parsed as GeminiChatResponse);
    applyGeminiGroundingBilling(info, gemResp);
    const usage =
      usageFromGeminiMetadata(
        gemResp.usageMetadata,
        info.getEstimatePromptTokens(),
      ) ?? createEmptyUsage();
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      gemResp,
      rawBytes,
      usage,
    );
  }

  getModelList(): readonly string[] {
    return GEMINI_MODEL_LIST;
  }

  getChannelName(): string {
    return 'google gemini';
  }
}
