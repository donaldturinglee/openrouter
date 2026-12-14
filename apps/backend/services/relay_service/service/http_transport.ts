import * as https from 'node:https';
import type {Request, Response} from 'express';
import {
  ERROR_CODE_DO_REQUEST_FAILED,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  isPlainRecord,
  type RelayFormat,
} from '@openrouter/relaykit';

import type {ChannelSettingsJson} from '../../channel_service/domain/channel.js';
import type {RequestPluginHeaderEffect} from './param_override.js';
import type {RelayInfo} from './relay_info.js';

/** Maximum allowed `http2_connection_shards` per channel (`MaxHTTP2ConnectionShards = 8`). */
export const MAX_HTTP2_CONNECTION_SHARDS = 8;

/** Resolved per-channel HTTP transport policy (`service/http_transport_policy.go`). */
export interface ResolvedHttpTransportPolicy {
  readonly protocol: 'auto' | 'http1';
  readonly shards: number;
  readonly tlsInsecureSkipVerify: boolean;
  readonly proxy: string;
}

/**
 * Save-time validator for channel HTTP transport settings (`ValidateHTTPTransport`).
 * Returns an error string if invalid, or `undefined` when valid.
 */
export function validateHttpTransportSettings(
  setting: ChannelSettingsJson | null | undefined,
): string | undefined {
  if (!setting) {
    return undefined;
  }
  const proto = setting.http_protocol ?? '';
  if (proto !== '' && proto !== 'auto' && proto !== 'http1') {
    return `invalid http_protocol "${String(proto)}": must be "auto" or "http1"`;
  }
  if (setting.http2_connection_shards !== undefined) {
    const shards = setting.http2_connection_shards;
    if (
      typeof shards !== 'number' ||
      !Number.isInteger(shards) ||
      shards < 0 ||
      shards > MAX_HTTP2_CONNECTION_SHARDS
    ) {
      return `http2_connection_shards must be an integer between 0 and ${MAX_HTTP2_CONNECTION_SHARDS}`;
    }
    if (proto === 'http1' && shards > 1) {
      return 'http2_connection_shards > 1 cannot be combined with http_protocol "http1"';
    }
  }
  return undefined;
}

/** Resolves effective runtime HTTP transport policy (`ResolveHTTPTransportPolicy`). */
export function resolveHttpTransportPolicy(
  setting: ChannelSettingsJson | null | undefined,
): ResolvedHttpTransportPolicy {
  const rawProto = (setting?.http_protocol ?? '').trim().toLowerCase();
  const protocol: 'auto' | 'http1' = rawProto === 'http1' ? 'http1' : 'auto';
  const rawShards = setting?.http2_connection_shards ?? 1;
  const clampedShards =
    protocol === 'http1'
      ? 1
      : Math.min(
          MAX_HTTP2_CONNECTION_SHARDS,
          Math.max(1, Math.trunc(Number(rawShards) || 1)),
        );
  return {
    protocol,
    shards: clampedShards,
    tlsInsecureSkipVerify: Boolean(setting?.tls_insecure_skip_verify),
    proxy: typeof setting?.proxy === 'string' ? setting.proxy.trim() : '',
  };
}

const originShardCounters = new Map<string, number>();

/** Selects the round-robin HTTP/2 connection shard index (`0 .. shards-1`) for `urlStr`. */
export function nextHttp2ShardIndex(urlStr: string, shards: number): number {
  if (shards <= 1) {
    return 0;
  }
  let originKey = urlStr;
  try {
    originKey = new URL(urlStr).origin;
  } catch {
    // Keep raw URL fallback
  }
  const cur = originShardCounters.get(originKey) ?? 0;
  originShardCounters.set(originKey, (cur + 1) >>> 0);
  return cur % shards;
}

/** Optional `RequestSigner` interface (`SignUpstreamRequest` runs LAST right before HTTP dispatch). */
export interface UpstreamRequestSigner {
  signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): Promise<void> | void;
}

/** Custom fetch override used by unit/integration tests or custom proxy agents. */
export type UpstreamFetchImpl = (
  url: string,
  init: RequestInit & {
    transportPolicy?: ResolvedHttpTransportPolicy;
    shardIndex?: number;
  },
) => Promise<globalThis.Response>;

let customUpstreamFetch: UpstreamFetchImpl | null = null;

/** Registers an optional custom upstream fetch dispatcher (pass `null` to restore native `fetch`). */
export function setCustomUpstreamFetch(fn: UpstreamFetchImpl | null): void {
  customUpstreamFetch = fn;
}

/**
 * Executes an upstream HTTP request with per-channel transport policy and strict `redirect: 'manual'`
 * so 3xx responses are NEVER auto-followed (`keepUpstreamRedirectResponse`).
 */
export async function executeUpstreamHttpRequest(params: {
  url: string;
  method?: string;
  headers: Headers;
  body?: Uint8Array | string | null;
  info: RelayInfo;
  abortSignal?: AbortSignal;
}): Promise<globalThis.Response> {
  const policy = resolveHttpTransportPolicy(
    params.info.channelMeta?.channelSetting,
  );
  const shardIndex = nextHttp2ShardIndex(params.url, policy.shards);
  const method = params.method ?? 'POST';

  const bodyInit: NonNullable<RequestInit['body']> | undefined =
    params.body === undefined || params.body === null
      ? undefined
      : typeof params.body === 'string'
        ? params.body
        : Buffer.from(params.body);

  const init: RequestInit & {
    transportPolicy?: ResolvedHttpTransportPolicy;
    shardIndex?: number;
  } = {
    method,
    headers: params.headers,
    ...(bodyInit !== undefined && method !== 'GET' && method !== 'HEAD'
      ? {body: bodyInit}
      : {}),
    redirect: 'manual',
    signal: params.abortSignal ?? params.info.attemptAbortController.signal,
    transportPolicy: policy,
    shardIndex,
  };

  try {
    if (customUpstreamFetch) {
      return await customUpstreamFetch(params.url, init);
    }

    // When `tlsInsecureSkipVerify` is enabled on an `https:` target without custom dispatcher,
    // use `node:https` with `rejectUnauthorized: false` so self-signed local engines (vLLM/Ollama) work.
    if (policy.tlsInsecureSkipVerify && params.url.startsWith('https://')) {
      return await executeInsecureHttpsRequest(
        params.url,
        method,
        params.headers,
        params.body,
        init.signal ?? undefined,
      );
    }

    return await fetch(params.url, init);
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

function executeInsecureHttpsRequest(
  urlStr: string,
  method: string,
  headers: Headers,
  body: Uint8Array | string | null | undefined,
  signal?: AbortSignal,
): Promise<globalThis.Response> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const headerObj: Record<string, string> = {};
    headers.forEach((v, k) => {
      headerObj[k] = v;
    });

    const req = https.request(
      parsedUrl,
      {
        method,
        headers: headerObj,
        rejectUnauthorized: false,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const respHeaders = new Headers();
          for (const [hk, hv] of Object.entries(res.headers)) {
            if (typeof hv === 'string') {
              respHeaders.set(hk, hv);
            } else if (Array.isArray(hv)) {
              respHeaders.set(hk, hv.join(', '));
            }
          }
          resolve(
            new globalThis.Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              statusText: res.statusMessage ?? '',
              headers: respHeaders,
            }),
          );
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (
      body !== undefined &&
      body !== null &&
      method !== 'GET' &&
      method !== 'HEAD'
    ) {
      req.write(typeof body === 'string' ? body : Buffer.from(body));
    }
    req.end();
  });
}

// --- Pluggable Request-Plugin & Pre-Auth `:predictLongRunning` Hooks (Phase 9 Ready) ---

const PROTECTED_PLUGIN_HEADERS = new Set<string>([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'content-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
]);

/** Checks whether `headerName` is protected from `requestplugin.outbound` mutation. */
export function isRequestPluginProtectedHeader(headerName: string): boolean {
  return PROTECTED_PLUGIN_HEADERS.has(headerName.trim().toLowerCase());
}

const IMMUTABLE_BILLING_FIELDS = [
  'model',
  'stream',
  'stream_options',
  'n',
  'size',
  'quality',
  'resolution',
  'seconds',
  'duration',
  'service_tier',
] as const;

/** Verifies that `requestplugin.outbound` did not mutate billing-sensitive JSON fields (`SameBillingFields`). */
export function assertSameBillingFields(
  beforeJson: string,
  afterJson: string,
): void {
  if (beforeJson === afterJson) {
    return;
  }
  const before = JSON.parse(beforeJson) as unknown;
  const after = JSON.parse(afterJson) as unknown;
  if (!isPlainRecord(before) || !isPlainRecord(after)) {
    return;
  }
  for (const field of IMMUTABLE_BILLING_FIELDS) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      throw new NewApiError(
        `request plugin cannot modify billing field "${field}"`,
        {
          statusCode: 400,
          errorCode: ERROR_CODE_INVALID_REQUEST,
          errorType: 'invalid_request_error',
          skipRetry: true,
        },
      );
    }
  }
  const beforeCand = isPlainRecord(before.generationConfig)
    ? before.generationConfig.candidateCount
    : undefined;
  const afterCand = isPlainRecord(after.generationConfig)
    ? after.generationConfig.candidateCount
    : undefined;
  if (JSON.stringify(beforeCand) !== JSON.stringify(afterCand)) {
    throw new NewApiError(
      'request plugin cannot modify billing field "generationConfig.candidateCount"',
      {
        statusCode: 400,
        errorCode: ERROR_CODE_INVALID_REQUEST,
        errorType: 'invalid_request_error',
        skipRetry: true,
      },
    );
  }
}

/** Pluggable request-plugin lifecycle hooks (`ingress`, `request`, `outbound`, `passThrough`, `egress`, `reply`, `report`). */
export interface RequestPluginHooks {
  ingress?: (
    req: Request,
    format: RelayFormat,
    rawBody: string,
  ) => Promise<string> | string;
  request?: (
    info: RelayInfo,
    currentEffort: string,
  ) => {effort: string; override?: boolean} | null | undefined;
  outbound?: (
    req: Request,
    info: RelayInfo,
    jsonBody: string,
  ) =>
    | Promise<{
        jsonBody: string;
        headerEffects?: RequestPluginHeaderEffect[];
      }>
    | {
        jsonBody: string;
        headerEffects?: RequestPluginHeaderEffect[];
      };
  passThrough?: (
    req: Request,
    info: RelayInfo,
    rawBody: Uint8Array | string | null,
  ) => Promise<void> | void;
  egress?: (
    req: Request,
    info: RelayInfo,
    finalJsonBody: string,
    headerEffects: readonly RequestPluginHeaderEffect[],
  ) => Promise<void> | void;
  /** Transforms non-streaming or SSE streaming upstream responses (`reply` stage + UTF-16 hold-back window). */
  transformUpstreamResponse?: (
    req: Request,
    info: RelayInfo,
    upstreamResp: globalThis.Response,
  ) => Promise<globalThis.Response>;
  /** Pre-auth `/v1beta/models/*:predictLongRunning` plugin dispatcher; returns `true` if handled. */
  predictLongRunning?: (
    req: Request,
    res: Response,
  ) => Promise<boolean> | boolean;
  /** Phase 9 `openai_image` plugin bridge on `/v1/images/{generations,edits}`; returns `true` if handled. */
  openAiImage?: (req: Request, res: Response) => Promise<boolean> | boolean;
  /** Phase 9 `openai_responses` async plugin bridge on `POST /v1/responses`; returns `true` if handled. */
  openAiResponsesBackground?: (
    req: Request,
    res: Response,
  ) => Promise<boolean> | boolean;
}
