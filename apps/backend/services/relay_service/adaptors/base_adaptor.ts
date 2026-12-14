import type {Request, Response} from 'express';
import {
  ERROR_CODE_API_NOT_IMPLEMENTED,
  ERROR_CODE_DO_REQUEST_FAILED,
  NewApiError,
  type EmbeddingRequest,
  type GeneralOpenAIRequest,
  type RerankRequest,
} from '@openrouter/relaykit';

import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {RelayModeValue} from '../domain/relay_mode.js';
import {
  executeUpstreamHttpRequest,
  nextHttp2ShardIndex,
  resolveHttpTransportPolicy,
} from '../service/http_transport.js';
import {applyHeaderOverride} from '../service/param_override.js';
import type {
  ChannelAdaptor,
  DoResponseResult,
  RelayInfo,
} from '../service/relay_info.js';

/** Shared runtime dependencies passed to provider adaptors. */
export interface AdaptorRuntimeDeps {
  readonly optionCenter: OptionCenter;
  readonly fetchFn?: typeof fetch;
  readonly forceStreamOption: boolean;
  readonly azureDefaultApiVersion: string;
  readonly relayTimeoutSeconds: number;
  readonly streamingTimeoutSeconds: number;
  readonly streamScannerMaxBufferMb: number;
  readonly pingIntervalEnabled: boolean;
  readonly pingIntervalSeconds: number;
}

/** Standard `SetupApiRequestHeader` helper (`Content-Type` + `Accept` default). */
export function setupCommonApiHeaders(
  req: Request,
  headers: Headers,
  info: RelayInfo,
): void {
  const reqCt = info.outboundContentTypeOverride ?? req.header('Content-Type');
  headers.set('Content-Type', reqCt || 'application/json');

  const reqAccept = req.header('Accept');
  if (reqAccept) {
    headers.set('Accept', reqAccept);
  } else if (info.isStream) {
    headers.set('Accept', 'text/event-stream');
  }
}

/**
 * Executes the exact `new-api` outbound request pipeline (`DoApiRequest`):
 * `getRequestUrl` -> `setupRequestHeader` -> `applyHeaderOverride` -> `signUpstreamRequest` -> HTTP dispatch (`redirect: 'manual'`).
 */
export async function doStandardUpstreamRequest(params: {
  adaptor: ChannelAdaptor;
  deps: AdaptorRuntimeDeps;
  req: Request;
  info: RelayInfo;
  requestBody: Uint8Array | string;
  method?: string;
  abortSignal?: AbortSignal;
}): Promise<globalThis.Response> {
  const {adaptor, deps, req, info, requestBody, abortSignal} = params;
  const method = params.method ?? 'POST';
  const rawUrl = adaptor.getRequestUrl(info);
  const url = new URL(rawUrl);
  const headers = new Headers();

  adaptor.setupRequestHeader(req, headers, info);

  applyHeaderOverride({
    headers,
    info,
    req,
    effectiveHeaderOverride: info.useRuntimeHeadersOverride
      ? info.runtimeHeadersOverride
      : info.channelMeta?.headersOverride,
    pluginHeaderEffects: info.requestPluginHeaders,
  });

  if (adaptor.signUpstreamRequest) {
    await adaptor.signUpstreamRequest({
      req,
      info,
      method,
      url,
      headers,
      body: requestBody,
    });
  }

  const finalUrl = url.toString();

  if (deps.fetchFn) {
    const policy = resolveHttpTransportPolicy(info.channelMeta?.channelSetting);
    nextHttp2ShardIndex(finalUrl, policy.shards);
    const bodyInit: NonNullable<RequestInit['body']> | undefined =
      method === 'GET' || method === 'HEAD'
        ? undefined
        : typeof requestBody === 'string'
          ? requestBody
          : Buffer.from(requestBody);
    try {
      return await deps.fetchFn(finalUrl, {
        method,
        headers,
        ...(bodyInit !== undefined ? {body: bodyInit} : {}),
        redirect: 'manual',
        signal: abortSignal ?? info.attemptAbortController.signal,
      });
    } catch (err) {
      throw new NewApiError(
        err instanceof Error ? err.message : 'upstream HTTP request failed',
        {
          statusCode: 500,
          errorCode: ERROR_CODE_DO_REQUEST_FAILED,
          errorType: 'new_api_error',
        },
      );
    }
  }

  return executeUpstreamHttpRequest({
    url: finalUrl,
    method,
    headers,
    body: requestBody,
    info,
    abortSignal,
  });
}

/** Base class providing default `501` unimplemented stubs for unsupported endpoint methods. */
export abstract class BaseChannelAdaptor implements ChannelAdaptor {
  constructor(protected readonly deps: AdaptorRuntimeDeps) {}

  init(_info: RelayInfo): void {
    // Subclasses override when per-attempt initialization is needed
  }

  abstract getRequestUrl(info: RelayInfo): string;
  abstract setupRequestHeader(
    req: Request,
    headers: Headers,
    info: RelayInfo,
  ): void;

  protected unsupportedEndpoint(label: string): never {
    throw new NewApiError(
      `${this.getChannelName()}: ${label} endpoint not supported`,
      {
        statusCode: 400,
        errorCode: ERROR_CODE_API_NOT_IMPLEMENTED,
        errorType: 'invalid_request_error',
        skipRetry: true,
      },
    );
  }

  convertOpenAIRequest(
    _req: Request,
    _info: RelayInfo,
    _request: GeneralOpenAIRequest,
  ): unknown {
    return this.unsupportedEndpoint('OpenAI Chat');
  }

  convertRerankRequest(
    _req: Request,
    _relayMode: RelayModeValue,
    _request: RerankRequest,
  ): unknown {
    return this.unsupportedEndpoint('Rerank');
  }

  convertEmbeddingRequest(
    _req: Request,
    _info: RelayInfo,
    _request: EmbeddingRequest,
  ): unknown {
    return this.unsupportedEndpoint('Embeddings');
  }

  convertAudioRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): Uint8Array | string {
    return this.unsupportedEndpoint('Audio');
  }

  convertImageRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    return this.unsupportedEndpoint('Images');
  }

  convertOpenAIResponsesRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    return this.unsupportedEndpoint('Responses');
  }

  convertClaudeRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    return this.unsupportedEndpoint('Claude Messages');
  }

  convertGeminiRequest(
    _req: Request,
    _info: RelayInfo,
    _request: unknown,
  ): unknown {
    return this.unsupportedEndpoint('Gemini');
  }

  async doRequest(
    req: Request,
    _res: Response,
    info: RelayInfo,
    requestBody: Uint8Array | string,
    abortSignal?: AbortSignal,
  ): Promise<globalThis.Response> {
    return doStandardUpstreamRequest({
      adaptor: this,
      deps: this.deps,
      req,
      info,
      requestBody,
      abortSignal,
    });
  }

  abstract doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult>;

  abstract getModelList(): readonly string[];
  abstract getChannelName(): string;
}
