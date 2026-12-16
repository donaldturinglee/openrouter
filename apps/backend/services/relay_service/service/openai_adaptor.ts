import type {Request, Response} from 'express';
import {
  ERROR_CODE_API_NOT_IMPLEMENTED,
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_BAD_RESPONSE_STATUS_CODE,
  ERROR_CODE_CHANNEL_HEADER_OVERRIDE_INVALID,
  ERROR_CODE_CHANNEL_PARAM_OVERRIDE_INVALID,
  ERROR_CODE_DO_REQUEST_FAILED,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  createEmptyUsage,
  isPlainRecord,
  mergeUsageNonZero,
  serializeOpenAIRequest,
  usageFromDecisionResponse,
  validUsage,
  type ChatCompletionsStreamResponse,
  type CompletionsStreamResponse,
  type EmbeddingRequest,
  type GeneralOpenAIRequest,
  type OpenAIErrorPayload,
  type OpenAITextResponse,
  type RerankRequest,
  type RerankResponse,
  type Usage,
} from '@openrouter/relaykit';
import {count, estimate} from '@openrouter/tokenkit';

import {captureUpstreamRequestId} from '../../../framework/web/request_context.js';
import {ChannelType} from '../../channel_service/domain/channel.js';
import {RelayMode, type RelayModeValue} from '../domain/relay_mode.js';
import {
  type ChannelAdaptor,
  type DoResponseResult,
  type RelayInfo,
} from './relay_info.js';
import {
  EarlyStreamKeepAlive,
  runStreamScannerHandler,
} from './stream_scanner.js';

/** Unix timestamp `2025-05-10T00:00:00Z` before which Azure deployment names strip `.` (`constant/azure.go`). */
export const AZURE_NO_REMOVE_DOT_UNIX_SEC = 1746835200;

const HOP_BY_HOP_AND_CREDENTIAL_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'host',
  'content-length',
  'accept-encoding',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
]);

export interface OpenAIAdaptorOptions {
  readonly fetchFn?: typeof fetch;
  readonly forceStreamOption: boolean;
  readonly azureDefaultApiVersion: string;
  readonly relayTimeoutSeconds: number;
  readonly streamingTimeoutSeconds: number;
  readonly streamScannerMaxBufferMb: number;
  readonly pingIntervalEnabled: boolean;
  readonly pingIntervalSeconds: number;
}

function isReasoningModel(modelName: string): {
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

function applyParamOverride(
  payload: Record<string, unknown>,
  overrideObj: Record<string, unknown> | null,
  rawStr?: string,
): void {
  if (
    rawStr &&
    rawStr.trim() !== '' &&
    rawStr.trim() !== '{}' &&
    !overrideObj
  ) {
    throw new NewApiError('invalid channel param_override JSON', {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_PARAM_OVERRIDE_INVALID,
    });
  }
  if (!overrideObj) {
    return;
  }
  for (const [k, v] of Object.entries(overrideObj)) {
    payload[k] = v;
  }
}

function applyHeaderOverrides(
  req: Request,
  headers: Headers,
  overrideObj: Record<string, unknown> | null,
  rawStr: string | undefined,
  apiKey: string,
): void {
  if (
    rawStr &&
    rawStr.trim() !== '' &&
    rawStr.trim() !== '{}' &&
    !overrideObj
  ) {
    throw new NewApiError('invalid channel header_override JSON', {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_HEADER_OVERRIDE_INVALID,
    });
  }
  if (!overrideObj) {
    return;
  }

  // Pass 1: passthrough rules (`"*"` or `"re:<pattern>"` / `"regex:<pattern>"`)
  for (const [ruleKey, ruleVal] of Object.entries(overrideObj)) {
    if (ruleKey === '*' && ruleVal === '*') {
      for (const [inKey, inVal] of Object.entries(req.headers)) {
        if (
          !inVal ||
          HOP_BY_HOP_AND_CREDENTIAL_HEADERS.has(inKey.toLowerCase())
        ) {
          continue;
        }
        headers.set(inKey, Array.isArray(inVal) ? inVal.join(', ') : inVal);
      }
    } else if (ruleKey.startsWith('re:') || ruleKey.startsWith('regex:')) {
      const pattern = ruleKey.slice(ruleKey.indexOf(':') + 1);
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, 'i');
      } catch {
        throw new NewApiError(`invalid header_override regex: ${pattern}`, {
          statusCode: 500,
          errorCode: ERROR_CODE_CHANNEL_HEADER_OVERRIDE_INVALID,
        });
      }
      for (const [inKey, inVal] of Object.entries(req.headers)) {
        if (
          !inVal ||
          HOP_BY_HOP_AND_CREDENTIAL_HEADERS.has(inKey.toLowerCase())
        ) {
          continue;
        }
        if (regex.test(inKey)) {
          headers.set(inKey, Array.isArray(inVal) ? inVal.join(', ') : inVal);
        }
      }
    }
  }

  // Pass 2: explicit header keys win over passthrough and adaptor defaults
  for (const [key, rawVal] of Object.entries(overrideObj)) {
    if (
      key === '*' ||
      key.startsWith('re:') ||
      key.startsWith('regex:') ||
      rawVal === undefined
    ) {
      continue;
    }
    if (rawVal === null || rawVal === '') {
      headers.delete(key);
      continue;
    }
    const strVal = String(rawVal);
    if (strVal.startsWith('{client_header:') && strVal.endsWith('}')) {
      const clientHeaderName = strVal.slice(15, -1).trim();
      const clientVal = req.header(clientHeaderName);
      if (clientVal !== undefined) {
        // Never interpolate `{api_key}` inside untrusted client header values!
        headers.set(key, clientVal);
      }
      continue;
    }
    headers.set(key, strVal.split('{api_key}').join(apiKey));
  }
}

function hasCaseInsensitiveKey(
  obj: Record<string, unknown> | null | undefined,
  targetLower: string,
): boolean {
  if (!obj) {
    return false;
  }
  return Object.keys(obj).some((k) => k.toLowerCase() === targetLower);
}

function extractChatChoiceContent(
  msg: Record<string, unknown> | undefined,
): string {
  if (!msg) {
    return '';
  }
  let out = '';
  if (typeof msg.content === 'string') {
    out += msg.content;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (
        part &&
        typeof part === 'object' &&
        typeof (part as {text?: unknown}).text === 'string'
      ) {
        out += (part as {text: string}).text;
      }
    }
  }
  if (typeof msg.reasoning_content === 'string') {
    out += msg.reasoning_content;
  } else if (typeof msg.reasoning === 'string') {
    out += msg.reasoning;
  }
  return out;
}

/**
 * OpenAI-compatible `ChannelAdaptor` (`new-api/relay/channel/openai`),
 * supporting Standard OpenAI (`1`), Azure OpenAI (`3`), Custom (`8` with `{model}` template),
 * OpenRouter (`20`), and all OpenAI-compatible provider channels.
 */
export class OpenAIAdaptor implements ChannelAdaptor {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: OpenAIAdaptorOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  init(_info: RelayInfo): void {
    // Stateless per-adaptor; per-attempt state lives on `info.channelMeta`.
  }

  getRequestUrl(info: RelayInfo): string {
    const meta = info.channelMeta;
    if (!meta) {
      throw new Error('channelMeta is not initialized');
    }
    const baseUrl = meta.channelBaseUrl.replace(/\/+$/, '');

    // 1. Custom (`ChannelType.Custom = 8`): `base_url` IS the full endpoint URL with `{model}` placeholder!
    if (meta.channelType === ChannelType.Custom) {
      return meta.channelBaseUrl
        .split('{model}')
        .join(encodeURIComponent(meta.upstreamModelName));
    }

    // 2. Azure OpenAI (`ChannelType.Azure = 3`): deployment-based URL + `api-version` precedence
    if (meta.channelType === ChannelType.Azure) {
      const apiVersion =
        info.requestQueryApiVersion ||
        meta.apiVersion ||
        this.opts.azureDefaultApiVersion;
      let taskPath = info.requestPathname;
      if (taskPath.startsWith('/v1/')) {
        taskPath = taskPath.slice(4);
      } else if (taskPath.startsWith('/')) {
        taskPath = taskPath.slice(1);
      }
      if (info.relayFormat === RELAY_FORMAT_CLAUDE && taskPath === 'messages') {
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

    // 3. Standard OpenAI (`1`), OpenRouter (`20`), and OpenAI-compatible channels
    let requestPath = info.requestUrlPath;
    if (
      info.relayFormat === RELAY_FORMAT_CLAUDE ||
      info.relayFormat === RELAY_FORMAT_GEMINI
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
    const meta = info.channelMeta;
    if (!meta) {
      return;
    }

    const reqContentType = req.header('Content-Type');
    headers.set('Content-Type', reqContentType || 'application/json');

    const reqAccept = req.header('Accept');
    if (reqAccept) {
      headers.set('Accept', reqAccept);
    } else if (info.isStream) {
      headers.set('Accept', 'text/event-stream');
    }

    if (meta.channelType === ChannelType.Azure) {
      headers.set('api-key', meta.apiKey);
      return;
    }

    if (!hasCaseInsensitiveKey(meta.headersOverride, 'authorization')) {
      headers.set('Authorization', `Bearer ${meta.apiKey}`);
    }

    if (meta.channelType === ChannelType.OpenAI && meta.organization) {
      headers.set('OpenAI-Organization', meta.organization);
    }

    if (meta.channelType === ChannelType.OpenRouter) {
      if (!headers.has('HTTP-Referer')) {
        headers.set('HTTP-Referer', 'https://www.newapi.ai');
      }
      if (!headers.has('X-OpenRouter-Title')) {
        headers.set('X-OpenRouter-Title', 'New API');
      }
    }
  }

  convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const meta = info.channelMeta!;
    const out: GeneralOpenAIRequest = structuredClone(request);
    out.model = meta.upstreamModelName;
    delete out.group;

    // System prompt injection / override from `ChannelSettings`
    const sysPrompt = meta.channelSetting.system_prompt?.trim();
    if (sysPrompt && Array.isArray(out.messages)) {
      const firstSystemIdx = out.messages.findIndex((m) => m.role === 'system');
      if (firstSystemIdx === -1) {
        out.messages = [{role: 'system', content: sysPrompt}, ...out.messages];
      } else if (meta.channelSetting.system_prompt_override) {
        out.messages[firstSystemIdx] = {
          ...out.messages[firstSystemIdx]!,
          content: sysPrompt,
        };
        info.isSystemPromptOverwritten = true;
      }
    }

    // Track original `shouldIncludeUsage` before mutating `stream_options`
    if (out.stream) {
      info.shouldIncludeUsage =
        out.stream_options === undefined
          ? true
          : Boolean(out.stream_options.include_usage);
    }

    // Strip disabled fields unless passthrough or explicitly allowed
    if (!meta.channelSetting.pass_through_body_enabled) {
      if (!meta.channelOtherSettings.allow_service_tier) {
        delete out.service_tier;
      }
      if (!meta.channelOtherSettings.allow_inference_geo) {
        delete out.inference_geo;
      }
      if (!meta.channelOtherSettings.allow_speed) {
        delete out.speed;
      }
      if (!meta.channelOtherSettings.allow_safety_identifier) {
        delete out.safety_identifier;
      }
      if (
        out.stream_options &&
        !meta.channelOtherSettings.allow_include_obfuscation
      ) {
        delete out.stream_options.include_obfuscation;
      }
      if (meta.channelOtherSettings.disable_store) {
        delete out.store;
      }
    }

    if (meta.channelType === ChannelType.OpenRouter) {
      delete out.stream_options;
      if (out.usage === undefined) {
        out.usage = {include: true};
      }
      if (out.reasoning_effort && out.reasoning === undefined) {
        out.reasoning = {effort: out.reasoning_effort};
        delete out.reasoning_effort;
      }
      return out;
    }

    if (meta.supportStreamOptions) {
      if (out.stream && this.opts.forceStreamOption) {
        out.stream_options = {
          ...out.stream_options,
          include_usage: true,
        };
      }
    } else {
      delete out.stream_options;
    }

    delete out.reasoning;

    // Reasoning model capability normalization (`o1` / `o3` / `o4` / `gpt-5*` / `gpt-6*`)
    const caps = isReasoningModel(meta.upstreamModelName);
    if (caps.isReasoning) {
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
      if (
        caps.allowDeveloperRole &&
        Array.isArray(out.messages) &&
        out.messages[0]?.role === 'system'
      ) {
        out.messages[0] = {...out.messages[0], role: 'developer'};
      }
    }

    return out;
  }

  convertRerankRequest(
    _req: Request,
    _relayMode: RelayModeValue,
    request: RerankRequest,
  ): RerankRequest {
    return structuredClone(request);
  }

  convertEmbeddingRequest(
    _req: Request,
    info: RelayInfo,
    request: EmbeddingRequest,
  ): EmbeddingRequest {
    const out = structuredClone(request);
    out.model = info.getUpstreamModelName();
    return out;
  }

  convertAudioRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): Uint8Array | string {
    throw new NewApiError('Audio relay is implemented in Phase 6', {
      statusCode: 501,
      errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
      skipRetry: true,
      localError: true,
    });
  }

  convertImageRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    throw new NewApiError('Image relay is implemented in Phase 6', {
      statusCode: 501,
      errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
      skipRetry: true,
      localError: true,
    });
  }

  convertOpenAIResponsesRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    throw new NewApiError(
      'Responses protocol conversion is implemented in Phase 5',
      {
        statusCode: 501,
        errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
        skipRetry: true,
        localError: true,
      },
    );
  }

  convertClaudeRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    throw new NewApiError(
      'Claude protocol conversion is implemented in Phase 5',
      {
        statusCode: 501,
        errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
        skipRetry: true,
        localError: true,
      },
    );
  }

  convertGeminiRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    throw new NewApiError(
      'Gemini protocol conversion is implemented in Phase 5',
      {
        statusCode: 501,
        errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
        skipRetry: true,
        localError: true,
      },
    );
  }

  async doRequest(
    req: Request,
    _res: Response,
    info: RelayInfo,
    requestBody: Uint8Array | string,
    abortSignal?: AbortSignal,
  ): Promise<globalThis.Response> {
    const meta = info.channelMeta!;
    const url = this.getRequestUrl(info);
    const headers = new Headers();
    this.setupRequestHeader(req, headers, info);

    applyHeaderOverrides(
      req,
      headers,
      meta.headersOverride,
      undefined,
      meta.apiKey,
    );

    const signals: AbortSignal[] = [];
    if (abortSignal) {
      signals.push(abortSignal);
    }
    if (this.opts.relayTimeoutSeconds > 0) {
      signals.push(AbortSignal.timeout(this.opts.relayTimeoutSeconds * 1000));
    }
    const combinedSignal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);

    try {
      const bodyInit: Buffer | string =
        typeof requestBody === 'string'
          ? requestBody
          : Buffer.from(
              requestBody.buffer,
              requestBody.byteOffset,
              requestBody.byteLength,
            );
      const resp = await this.fetchFn(url, {
        method: req.method || 'POST',
        headers,
        body: bodyInit,
        redirect: 'manual',
        signal: combinedSignal,
      });
      captureUpstreamRequestId(req, resp.headers);
      return resp;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new NewApiError(`request to upstream failed: ${rawMsg}`, {
        statusCode: 500,
        errorCode: ERROR_CODE_DO_REQUEST_FAILED,
      });
    }
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const contentType = (
      upstreamResp.headers.get('content-type') ?? ''
    ).toLowerCase();
    if (info.relayMode === RelayMode.Decisions) {
      return this.handleSyncJsonResponse(res, upstreamResp, info);
    }
    if (contentType.startsWith('text/event-stream')) {
      info.isStream = true;
    }

    if (info.isStream) {
      return this.handleStreamResponse(req, res, upstreamResp, info);
    }

    if (info.relayMode === RelayMode.Rerank) {
      return this.handleRerankSyncResponse(res, upstreamResp, info);
    }

    return this.handleSyncJsonResponse(res, upstreamResp, info);
  }

  private async handleRerankSyncResponse(
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const rawText = await upstreamResp.text();
    info.setFirstResponseTime();
    let parsed: RerankResponse;
    try {
      parsed = JSON.parse(rawText) as RerankResponse;
    } catch {
      return {
        usage: null,
        error: new NewApiError('invalid upstream rerank JSON body', {
          statusCode: 500,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
      };
    }

    const usage = createEmptyUsage();
    if (parsed.usage) {
      mergeUsageNonZero(usage, parsed.usage);
      if (usage.prompt_tokens === 0 && usage.total_tokens > 0) {
        usage.prompt_tokens = usage.total_tokens;
      }
    }
    if (usage.prompt_tokens === 0) {
      usage.prompt_tokens = info.getEstimatePromptTokens();
      usage.total_tokens = usage.prompt_tokens;
      info.localCountTokens = true;
    }
    parsed.usage = usage;

    if (!info.isChannelTest) {
      res.status(200).json(parsed);
    }
    return {usage, error: null};
  }

  private async handleSyncJsonResponse(
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const meta = info.channelMeta!;
    const rawBytes = Buffer.from(await upstreamResp.arrayBuffer());
    info.setFirstResponseTime();
    const rawText = rawBytes.toString('utf8');

    const decisions = info.relayMode === RelayMode.Decisions;
    let parsedObj: Record<string, unknown>;
    try {
      const payload: unknown = JSON.parse(rawText);
      if (!isPlainRecord(payload)) throw new Error('Expected an object');
      parsedObj = payload;
    } catch {
      return {
        usage: null,
        error: new NewApiError('invalid upstream JSON response body', {
          statusCode: decisions ? 502 : 500,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
      };
    }

    // OpenRouter enterprise `{success, data}` wrapper
    if (
      meta.channelType === ChannelType.OpenRouter &&
      meta.channelOtherSettings.openrouter_enterprise &&
      typeof parsedObj.success === 'boolean'
    ) {
      if (
        !parsedObj.success ||
        !parsedObj.data ||
        typeof parsedObj.data !== 'object'
      ) {
        return {
          usage: null,
          error: new NewApiError(
            'upstream OpenRouter enterprise response failed',
            {
              statusCode: 500,
              errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
            },
          ),
        };
      }
      parsedObj = parsedObj.data as Record<string, unknown>;
    }

    // Detect OpenAI error object inside HTTP 200 payload (`simpleResponse.GetOpenAIError()`)
    if (
      parsedObj.error &&
      typeof parsedObj.error === 'object' &&
      !Array.isArray(parsedObj.error)
    ) {
      const errObj = parsedObj.error as Partial<OpenAIErrorPayload>;
      if (errObj.type || errObj.message) {
        return {
          usage: null,
          error: NewApiError.fromOpenAIError(
            {
              message: errObj.message ?? 'Upstream error in 200 response',
              type: errObj.type ?? 'upstream_error',
              param: errObj.param,
              code: errObj.code,
            },
            decisions ? 502 : upstreamResp.status || 500,
          ),
        };
      }
    }

    const textResp = parsedObj as unknown as OpenAITextResponse;
    if (typeof textResp.model === 'string' && textResp.model !== '') {
      if (textResp.model !== info.originModelName || meta.isModelMapped) {
        info.responseModel = {
          requested_model: info.originModelName,
          upstream_model: meta.upstreamModelName,
          returned_model: textResp.model,
        };
      }
    }

    if (decisions) {
      const usage = usageFromDecisionResponse(parsedObj);
      if (!usage) {
        return {
          usage: null,
          error: new NewApiError('Invalid upstream Decisions response', {
            statusCode: 502,
            errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
          }),
        };
      }
      this.sendSyncJson(res, upstreamResp, info, rawBytes);
      return {usage, error: null};
    }

    const usage = createEmptyUsage();
    if (textResp.usage && typeof textResp.usage === 'object') {
      mergeUsageNonZero(usage, textResp.usage);
    }

    if (Array.isArray(textResp.choices)) {
      for (const ch of textResp.choices) {
        const msgObj = ch?.message as
          {tool_calls?: Array<{function?: {name?: unknown}}>} | undefined;
        if (Array.isArray(msgObj?.tool_calls)) {
          for (const tc of msgObj.tool_calls) {
            if (typeof tc?.function?.name === 'string' && tc.function.name) {
              info.countBillableToolCall('function_call', tc.function.name);
            }
          }
        }
      }
    }

    // Extract llama.cpp `timings.cache_n` on OpenAI channel when `cached_tokens` is unset
    if (
      meta.channelType === ChannelType.OpenAI &&
      typeof textResp.timings?.cache_n === 'number' &&
      textResp.timings.cache_n > 0 &&
      !usage.prompt_tokens_details?.cached_tokens
    ) {
      usage.prompt_tokens_details = {
        ...usage.prompt_tokens_details,
        cached_tokens: textResp.timings.cache_n,
      };
    }

    let patchedBodyBytes: Buffer = rawBytes;
    if (usage.prompt_tokens === 0 && usage.completion_tokens === 0) {
      let completionTokens = 0;
      if (Array.isArray(textResp.choices)) {
        for (const ch of textResp.choices) {
          if (typeof ch.text === 'string' && ch.text !== '') {
            completionTokens += count(meta.upstreamModelName, ch.text);
          } else if (ch.message && typeof ch.message === 'object') {
            const combined = extractChatChoiceContent(
              ch.message as unknown as Record<string, unknown>,
            );
            if (combined !== '') {
              completionTokens += count(meta.upstreamModelName, combined);
            }
          }
        }
      }
      usage.prompt_tokens = info.getEstimatePromptTokens();
      usage.completion_tokens = completionTokens;
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
      info.localCountTokens = true;
      parsedObj.usage = usage;
      patchedBodyBytes = Buffer.from(JSON.stringify(parsedObj), 'utf8');
    } else if (usage.prompt_tokens === 0) {
      usage.prompt_tokens = info.getEstimatePromptTokens();
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
      parsedObj.usage = usage;
      patchedBodyBytes = Buffer.from(JSON.stringify(parsedObj), 'utf8');
    } else if (usage.total_tokens === 0) {
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    }

    this.sendSyncJson(res, upstreamResp, info, patchedBodyBytes);
    return {usage, error: null};
  }

  private sendSyncJson(
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
    body: Buffer,
  ): void {
    if (!info.isChannelTest) {
      // Forward safe upstream headers without `Content-Length` or `X-Oneapi-Request-Id`
      upstreamResp.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (
          lower === 'content-length' ||
          lower === 'transfer-encoding' ||
          lower === 'content-encoding' ||
          lower === 'connection' ||
          lower === 'x-oneapi-request-id'
        ) {
          return;
        }
        res.setHeader(key, val);
      });
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.status(upstreamResp.status || 200).send(body);
    }
  }

  private async handleStreamResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const meta = info.channelMeta!;
    const abortController = info.attemptAbortController;

    const usage = createEmptyUsage();
    let containStreamUsage = false;
    let lastStreamData: string | null = null;
    let secondLastStreamData: string | null = null;
    let accumulatedText = '';
    let maxToolCount = 0;
    const countedStreamTools = new Set<string>();
    let lastChunkId = `chatcmpl-${info.requestId || 'stream'}`;
    let lastChunkModel = meta.upstreamModelName;
    let lastChunkCreated = Math.floor(Date.now() / 1000);
    let thinkingOpen = false;

    const transformChunkForClient = (rawData: string): string => {
      if (!meta.channelSetting.thinking_to_content) {
        return rawData;
      }
      try {
        const chunk = JSON.parse(rawData) as ChatCompletionsStreamResponse;
        let mutated = false;
        for (const ch of chunk.choices ?? []) {
          const reasoning =
            ch.delta?.reasoning_content ?? ch.delta?.reasoning ?? '';
          if (reasoning) {
            const prefix = thinkingOpen ? '' : '<think>\n';
            thinkingOpen = true;
            ch.delta.content = `${prefix}${reasoning}${ch.delta.content ?? ''}`;
            delete ch.delta.reasoning_content;
            delete ch.delta.reasoning;
            mutated = true;
          } else if (thinkingOpen && ch.delta?.content) {
            thinkingOpen = false;
            ch.delta.content = `\n</think>\n${ch.delta.content}`;
            mutated = true;
          }
        }
        return mutated ? JSON.stringify(chunk) : rawData;
      } catch {
        return rawData;
      }
    };

    const accumulateFromData = (rawData: string): void => {
      try {
        if (info.relayMode === RelayMode.Completions) {
          const comp = JSON.parse(rawData) as CompletionsStreamResponse;
          for (const ch of comp.choices ?? []) {
            if (typeof ch.text === 'string') {
              accumulatedText += ch.text;
            }
          }
          if (comp.usage && validUsage(comp.usage)) {
            containStreamUsage = true;
            mergeUsageNonZero(usage, comp.usage);
          }
          return;
        }

        const chunk = JSON.parse(rawData) as ChatCompletionsStreamResponse;
        if (chunk.id) {
          lastChunkId = chunk.id;
        }
        if (chunk.model) {
          lastChunkModel = chunk.model;
          if (chunk.model !== info.originModelName || meta.isModelMapped) {
            info.responseModel = {
              requested_model: info.originModelName,
              upstream_model: meta.upstreamModelName,
              returned_model: chunk.model,
            };
          }
        }
        if (typeof chunk.created === 'number' && chunk.created > 0) {
          lastChunkCreated = chunk.created;
        }

        for (const ch of chunk.choices ?? []) {
          const delta = ch.delta;
          if (!delta) {
            continue;
          }
          if (typeof delta.content === 'string') {
            accumulatedText += delta.content;
          }
          if (typeof delta.reasoning_content === 'string') {
            accumulatedText += delta.reasoning_content;
          } else if (typeof delta.reasoning === 'string') {
            accumulatedText += delta.reasoning;
          }
          if (Array.isArray(delta.tool_calls)) {
            if (delta.tool_calls.length > maxToolCount) {
              maxToolCount = delta.tool_calls.length;
            }
            for (const tc of delta.tool_calls) {
              if (tc?.function?.name) {
                accumulatedText += tc.function.name;
                const dedupKey = `${ch.index ?? 0}:${tc.index ?? 0}`;
                if (!countedStreamTools.has(dedupKey)) {
                  countedStreamTools.add(dedupKey);
                  info.countBillableToolCall('function_call', tc.function.name);
                }
              }
              if (tc?.function?.arguments) {
                accumulatedText += tc.function.arguments;
              }
            }
          }
        }
      } catch {
        // Non-JSON vendor event frame; forwarded verbatim
      }
    };

    const {writeSseFrame} = await runStreamScannerHandler({
      req,
      res,
      upstreamResp,
      abortController,
      info,
      maxBufferMb: this.opts.streamScannerMaxBufferMb,
      streamingTimeoutSeconds: this.opts.streamingTimeoutSeconds,
      pingIntervalEnabled: this.opts.pingIntervalEnabled,
      pingIntervalSeconds: this.opts.pingIntervalSeconds,
      earlyKeepAlive: info.earlyKeepAlive as EarlyStreamKeepAlive | null,
      onDataLine: async (data, ctrl) => {
        if (lastStreamData !== null && !info.isChannelTest) {
          await ctrl.writeSseData(transformChunkForClient(lastStreamData));
        }
        secondLastStreamData = lastStreamData;
        lastStreamData = data;
        accumulateFromData(data);
      },
    });

    // Inspect final `lastStreamData` (`handleLastResponse`, `relay-openai.go:149-190`)
    let suppressLastChunk = false;
    if (lastStreamData !== null) {
      try {
        const lastParsed = JSON.parse(
          lastStreamData,
        ) as ChatCompletionsStreamResponse;
        if (lastParsed.usage && validUsage(lastParsed.usage)) {
          containStreamUsage = true;
          mergeUsageNonZero(usage, lastParsed.usage);
          const hasDeltaPayload = (lastParsed.choices ?? []).some(
            (c) =>
              Boolean(c.delta?.content) ||
              Boolean(c.delta?.reasoning_content) ||
              Boolean(c.delta?.reasoning) ||
              Boolean(c.delta?.tool_calls && c.delta.tool_calls.length > 0) ||
              c.finish_reason !== null,
          );
          if (!info.shouldIncludeUsage && !hasDeltaPayload) {
            suppressLastChunk = true;
          }
        }
      } catch {
        // Keep raw lastStreamData
      }

      if (!suppressLastChunk && !info.isChannelTest && !res.writableEnded) {
        try {
          await writeSseFrame(
            `data: ${transformChunkForClient(lastStreamData)}\n\n`,
          );
          info.incrSendResponseCount();
        } catch {
          // Client already gone
        }
      }
    }

    // Tier 2 fallback: check `secondLastStreamData` for complete usage
    if (!containStreamUsage && secondLastStreamData !== null) {
      try {
        const secondParsed = JSON.parse(secondLastStreamData) as {
          usage?: Usage | null;
        };
        if (
          secondParsed.usage &&
          secondParsed.usage.prompt_tokens > 0 &&
          (secondParsed.usage.completion_tokens > 0 ||
            secondParsed.usage.total_tokens > 0)
        ) {
          containStreamUsage = true;
          mergeUsageNonZero(usage, secondParsed.usage);
        }
      } catch {
        // Fall through to Tier 3 local estimation
      }
    }

    // Tier 3 fallback: `tokenkit.estimate(upstreamModelName, responseText) + toolCount * 7`
    if (!containStreamUsage) {
      info.localCountTokens = true;
      usage.prompt_tokens = info.getEstimatePromptTokens();
      const estimatedCompletion = estimate(
        meta.upstreamModelName,
        accumulatedText,
      );
      usage.completion_tokens = estimatedCompletion;
      usage.total_tokens = usage.prompt_tokens + estimatedCompletion;
      usage.completion_tokens += maxToolCount * 7;
    } else if (usage.prompt_tokens === 0) {
      usage.prompt_tokens = info.getEstimatePromptTokens();
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    }

    if (!info.isChannelTest && !res.writableEnded) {
      try {
        if (info.shouldIncludeUsage && !containStreamUsage) {
          const syntheticUsageChunk: ChatCompletionsStreamResponse = {
            id: lastChunkId,
            object: 'chat.completion.chunk',
            created: lastChunkCreated,
            model: lastChunkModel,
            choices: [],
            usage,
          };
          await writeSseFrame(
            `data: ${JSON.stringify(syntheticUsageChunk)}\n\n`,
          );
          info.incrSendResponseCount();
        }
        await writeSseFrame('data: [DONE]\n\n');
      } catch {
        // Client already gone
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
    }

    return {usage, error: null};
  }

  getModelList(): readonly string[] {
    return [
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4.1',
      'gpt-4.1-mini',
      'gpt-4.1-nano',
      'gpt-4-turbo',
      'gpt-4',
      'gpt-3.5-turbo',
      'o1',
      'o1-mini',
      'o3',
      'o3-mini',
      'o4-mini',
      'gpt-6-luna',
      'text-embedding-3-small',
      'text-embedding-3-large',
      'text-embedding-ada-002',
      'text-moderation-latest',
      'text-moderation-stable',
      'omni-moderation-latest',
    ];
  }

  getChannelName(): string {
    return 'openai';
  }
}

/** Parses upstream HTTP error body into a `NewApiError` (`service/error.go:RelayErrorHandler`). */
export async function parseUpstreamRelayError(
  upstreamResp: globalThis.Response,
  showBodyWhenFail = false,
): Promise<NewApiError> {
  const statusCode = upstreamResp.status || 500;
  let bodyText: string;
  try {
    bodyText = await upstreamResp.text();
  } catch {
    return new NewApiError(`bad response status code ${statusCode}`, {
      statusCode,
      errorCode: ERROR_CODE_BAD_RESPONSE_STATUS_CODE,
    });
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(bodyText) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    } else if (
      Array.isArray(raw) &&
      raw[0] &&
      typeof raw[0] === 'object' &&
      !Array.isArray(raw[0])
    ) {
      parsed = raw[0] as Record<string, unknown>;
    }
  } catch {
    const msg = showBodyWhenFail
      ? `bad response status code ${statusCode}, body: ${bodyText}`
      : `bad response status code ${statusCode}`;
    return new NewApiError(msg, {
      statusCode,
      errorCode: ERROR_CODE_BAD_RESPONSE_STATUS_CODE,
    });
  }

  if (parsed) {
    if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      !Array.isArray(parsed.error)
    ) {
      const errObj = parsed.error as Partial<OpenAIErrorPayload>;
      const baseMsg =
        typeof errObj.message === 'string' && errObj.message !== ''
          ? errObj.message
          : `bad response status code ${statusCode}`;
      return NewApiError.fromOpenAIError(
        {
          message: showBodyWhenFail
            ? `bad response status code ${statusCode}, message: ${baseMsg}, body: ${bodyText}`
            : baseMsg,
          type: errObj.type || 'upstream_error',
          param: errObj.param,
          code: errObj.code,
        },
        statusCode,
      );
    }

    const fallbackMsg =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.msg === 'string'
            ? parsed.msg
            : typeof parsed.detail === 'string'
              ? parsed.detail
              : '';

    const finalMsg =
      fallbackMsg !== ''
        ? showBodyWhenFail
          ? `bad response status code ${statusCode}, message: ${fallbackMsg}, body: ${bodyText}`
          : fallbackMsg
        : showBodyWhenFail
          ? `bad response status code ${statusCode}, body: ${bodyText}`
          : `bad response status code ${statusCode}`;

    return new NewApiError(finalMsg, {
      statusCode,
      errorCode: ERROR_CODE_BAD_RESPONSE_STATUS_CODE,
    });
  }

  return new NewApiError(`bad response status code ${statusCode}`, {
    statusCode,
    errorCode: ERROR_CODE_BAD_RESPONSE_STATUS_CODE,
  });
}

export {applyParamOverride, EarlyStreamKeepAlive, serializeOpenAIRequest};
