import type {Request} from 'express';

import type {BackendLanguage} from '../../api/enums/language.js';
import type {AuthenticatedActor} from '../security/auth_middleware.js';
import type {RelayAuthState} from '../security/token_auth_middleware.js';
import type {ActiveAffinitySessionContext} from '../../services/channel_service/service/channel_affinity_service.js';
import type {SelectedChannelState} from './distribute_middleware.js';

/** Route classification tag written to access logs and error formatters. */
export type RouteTag = 'api' | 'old_api' | 'relay' | 'web';

/** Per-request metadata attached to Express requests. */
export interface RequestContextState {
  requestId: string;
  upstreamRequestId?: string;
  clientIp: string;
  routeTag: RouteTag;
  acceptLanguage: BackendLanguage | '';
  userSettingLoaded: boolean;
  userSettingLanguage?: string;
  userId?: number;
  userRole?: number;
  actor?: AuthenticatedActor;
  relayAuth?: RelayAuthState;
  selectedChannel?: SelectedChannelState;
  affinitySession?: ActiveAffinitySessionContext;
  expectedTaskPluginKey?: string;
  taskArtifactAccessToken?: string;
  bodyTempFiles: string[];
}

const REQUEST_CONTEXT_SYMBOL = Symbol('openrouter.requestContext');

type RequestWithContext = Request & {
  [REQUEST_CONTEXT_SYMBOL]?: RequestContextState;
};

/** Retrieves (or lazily initializes) the per-request state attached to `req`. */
export function getRequestContext(req: Request): RequestContextState {
  const carrier = req as RequestWithContext;
  if (!carrier[REQUEST_CONTEXT_SYMBOL]) {
    carrier[REQUEST_CONTEXT_SYMBOL] = {
      requestId: '',
      clientIp: '',
      routeTag: 'web',
      acceptLanguage: '',
      userSettingLoaded: false,
      bodyTempFiles: [],
    };
  }
  return carrier[REQUEST_CONTEXT_SYMBOL];
}

/** Merges fields into the per-request state attached to `req`. */
export function updateRequestContext(
  req: Request,
  patch: Partial<RequestContextState>,
): RequestContextState {
  const current = getRequestContext(req);
  Object.assign(current, patch);
  return current;
}

/** Captures an upstream response's `X-Oneapi-Request-Id` header for persistence in `logs.upstream_request_id`. */
export function captureUpstreamRequestId(
  req: Request,
  upstreamHeaders: Headers | Record<string, string | string[] | undefined>,
): string | undefined {
  let raw: string | undefined;
  if (upstreamHeaders instanceof Headers) {
    raw = upstreamHeaders.get('X-Oneapi-Request-Id') ?? undefined;
  } else {
    const candidate =
      upstreamHeaders['x-oneapi-request-id'] ??
      upstreamHeaders['X-Oneapi-Request-Id'];
    raw = Array.isArray(candidate) ? candidate[0] : candidate;
  }
  const trimmed = raw?.trim();
  if (trimmed) {
    updateRequestContext(req, {upstreamRequestId: trimmed});
    return trimmed;
  }
  return undefined;
}
