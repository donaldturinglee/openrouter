import * as crypto from 'node:crypto';
import type * as http from 'node:http';
import type {Duplex} from 'node:stream';
import type {Request} from 'express';
import WebSocket, {WebSocketServer, type RawData} from 'ws';
import {
  ERROR_CODE_GET_CHANNEL_FAILED,
  ERROR_CODE_INSUFFICIENT_USER_QUOTA,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_OPENAI_REALTIME,
  RELAY_FORMAT_OPENAI_RESPONSES,
  createOpenAIResponsesRequest,
  extractOpenAIResponsesTokenCountMeta,
  isPlainRecord,
  type OpenAIResponsesRequest,
  type ResponsesStreamEvent,
  type Usage,
} from '@openrouter/relaykit';
import {estimate} from '@openrouter/tokenkit';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {USER_STATUS} from '../../../../api/enums/user_status.js';
import {
  checkTokenClientIpAllowed,
  SPECIFIC_CHANNEL_VERSION_HEADER,
} from '../../../../framework/security/token_auth_middleware.js';
import {setupContextForSelectedChannel} from '../../../../framework/web/distribute_middleware.js';
import type {RateLimiterSuite} from '../../../../framework/web/rate_limit.js';
import type {AppConfig} from '../../../../infrastructure/configuration/application.js';
import type {WsManager} from '../../../../infrastructure/websocket/websocket_manager.js';
import {
  quotaRoundChecked,
  type QuotaClamp,
} from '../../../billing_service/domain/quota_math.js';
import type {QuotaAccountingStore} from '../../../billing_service/repository/quota_reserve_repository.js';
import {
  preConsumeBilling,
  settleBilling,
  type BillingSessionDeps,
  type SubscriptionProviderHooks,
} from '../../../billing_service/service/billing_session.js';
import type {UserNotificationService} from '../../../billing_service/service/notification_service.js';
import {
  prepareModelPricing,
  resolveGroupRatioInfo,
} from '../../../billing_service/service/pricing_engine.js';
import {validateRequestBillingMultipliers} from '../../../billing_service/service/request_validation.js';
import {
  calculateAudioQuota,
  calculateTextQuotaSummary,
} from '../../../billing_service/service/text_quota_service.js';
import {evaluateTieredExpr} from '../../../billing_service/service/tiered_expr_runtime.js';
import {
  TOOL_PRICE_OPTION_KEY,
  buildToolPriceIndex,
} from '../../../billing_service/service/tool_pricing.js';
import {
  CHANNEL_STATUS_ENABLED,
  ChannelType,
  resolveChannelBaseUrl,
} from '../../../channel_service/domain/channel.js';
import type {ChannelCacheManager} from '../../../channel_service/service/channel_cache_service.js';
import {
  ChannelConstraints,
  PIN_RANK_TOKEN,
  RetryParam,
  containsGroupRatio,
  getUserUsableGroups,
  resolveChainedModelMapping,
  selectChannelForRequest,
  tokenModelLimitAllows,
  type ChannelAffinityResolver,
} from '../../../channel_service/service/channel_select_service.js';
import {isGlobalDisableStoreEnabled} from '../../../system_service/service/model_settings.js';
import type {OptionCenter} from '../../../system_service/service/option_service.js';
import {
  TOKEN_STATUS_DISABLED,
  parseTokenAllowIps,
  parseTokenAutoGroups,
  parseTokenModelLimitsMap,
  type TokenRow,
} from '../../../token_service/domain/token.js';
import type {TokenCacheManager} from '../../../token_service/service/token_cache_service.js';
import type {
  AuthCacheManager,
  CachedUserSnapshot,
} from '../../../user_service/service/auth_cache_service.js';
import {channelTypeToApiType, getAdaptor} from '../../adaptors/api_type.js';
import {doStandardUpstreamRequest} from '../../adaptors/base_adaptor.js';
import {RelayMode} from '../../domain/relay_mode.js';
import type {RequestPluginHooks} from '../../service/http_transport.js';
import type {LogService} from '../../service/log_service.js';
import {applyReasoningModelSuffix} from '../../service/model_modifiers.js';
import {parseUpstreamRelayError} from '../../service/openai_adaptor.js';
import {
  applyHeaderOverride,
  applyParamOverrideWithRelayInfo,
  removeDisabledFields,
} from '../../service/param_override.js';
import {RelayInfo} from '../../service/relay_info.js';
import {ResponsesUsageAccumulator} from '../../service/responses_usage_accumulator.js';
import {estimateRequestToken} from '../../service/token_counter_service.js';

/** Advertised WebSocket subprotocols (`ROADMAP.md:286`). */
export const ADVERTISED_WS_SUBPROTOCOLS = ['realtime', 'responses'] as const;

export interface UpstreamWebSocketDialerOptions {
  readonly headers: Record<string, string>;
  readonly protocols?: string[];
}

export type UpstreamWebSocketDialer = (
  url: string,
  options: UpstreamWebSocketDialerOptions,
) => WebSocket;

export interface WsRelayGatewayDeps {
  readonly config: AppConfig;
  readonly optionCenter: OptionCenter;
  readonly authCache: AuthCacheManager;
  readonly tokenCache: TokenCacheManager;
  readonly channelCache: ChannelCacheManager;
  readonly quotaStore: QuotaAccountingStore;
  readonly logService: LogService;
  readonly wsManager: WsManager;
  readonly rateLimiters?: RateLimiterSuite;
  readonly notificationService?: UserNotificationService;
  readonly subscriptionHooks?: SubscriptionProviderHooks;
  readonly requestPluginHooks?: RequestPluginHooks;
  readonly affinityResolver?: ChannelAffinityResolver;
  readonly fetchFn?: typeof fetch;
  readonly wsDialer?: UpstreamWebSocketDialer;
  readonly nowSeconds?: () => number;
  readonly onLog?: (line: string) => void;
}

interface VerifiedWsTokenContext {
  readonly rawKey: string;
  readonly pinnedChannelId: number | null;
  readonly token: TokenRow;
  readonly user: CachedUserSnapshot;
  readonly usingGroup: string;
  readonly tokenAutoGroups: string[];
  readonly tokenCrossGroupRetry: boolean;
  readonly tokenModelLimitsEnabled: boolean;
  readonly tokenModelLimits: Record<string, boolean>;
  readonly clientIp: string;
}

function extractClientIpFromIncomingMessage(req: http.IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  const firstXff = Array.isArray(xff)
    ? (xff[0] ?? '')
    : typeof xff === 'string'
      ? (xff.split(',')[0] ?? '')
      : '';
  const trimmed = firstXff.trim();
  if (trimmed !== '') {
    return trimmed;
  }
  return req.socket?.remoteAddress ?? '';
}

function extractWsCredentialFromUpgrade(req: http.IncomingMessage): {
  rawKey: string;
  pinnedChannelId: number | null;
  invalidChannelPin: boolean;
} {
  let effectiveKey = '';
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.trim() !== '') {
    const trimmed = authHeader.trim();
    effectiveKey = trimmed.toLowerCase().startsWith('bearer ')
      ? trimmed.slice(7).trim()
      : trimmed;
  }

  // `Sec-WebSocket-Protocol: openai-insecure-api-key.<key>` overrides `Authorization` (`ROADMAP.md:147`)
  const protoHeader = req.headers['sec-websocket-protocol'];
  const joinedProto = Array.isArray(protoHeader)
    ? protoHeader.join(',')
    : (protoHeader ?? '');
  if (joinedProto !== '') {
    const prefix = 'openai-insecure-api-key.';
    for (const part of joinedProto.split(',')) {
      const p = part.trim();
      if (p.startsWith(prefix) && p.length > prefix.length) {
        effectiveKey = p.slice(prefix.length);
        break;
      }
    }
  }

  if (effectiveKey.startsWith('sk-')) {
    effectiveKey = effectiveKey.slice(3);
  }

  const dashParts = effectiveKey.split('-');
  const rawKey = dashParts[0] ?? '';
  if (dashParts.length > 1 && (dashParts[1] ?? '') !== '') {
    const parsedPin = Number(dashParts[1]);
    if (!Number.isInteger(parsedPin) || parsedPin <= 0) {
      return {rawKey, pinnedChannelId: null, invalidChannelPin: true};
    }
    return {rawKey, pinnedChannelId: parsedPin, invalidChannelPin: false};
  }
  return {rawKey, pinnedChannelId: null, invalidChannelPin: false};
}

function writeHttpUpgradeError(
  socket: Duplex,
  statusCode: number,
  message: string,
  code = '',
  extraHeaders: Record<string, string> = {},
): void {
  const statusText =
    statusCode === 400
      ? 'Bad Request'
      : statusCode === 401
        ? 'Unauthorized'
        : statusCode === 403
          ? 'Forbidden'
          : statusCode === 404
            ? 'Not Found'
            : statusCode === 429
              ? 'Too Many Requests'
              : 'Internal Server Error';
  const body = JSON.stringify({
    error: {
      message,
      type: 'new_api_error',
      param: '',
      code,
    },
  });
  const extraLines = Object.entries(extraHeaders)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
        `Content-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
        `Connection: close\r\n` +
        extraLines +
        `\r\n` +
        body,
    );
  } catch {
    // Ignore socket write errors during rejection
  } finally {
    socket.destroy();
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

function toWebSocketBaseUrl(httpBaseUrl: string): string {
  const trimmed = httpBaseUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) {
    return `wss://${trimmed.slice('https://'.length)}`;
  }
  if (trimmed.startsWith('http://')) {
    return `ws://${trimmed.slice('http://'.length)}`;
  }
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) {
    return trimmed;
  }
  return `wss://${trimmed}`;
}

/**
 * Converts PCM16 (24kHz) or G.711 (8kHz) Realtime audio duration in seconds to tokens (`ROADMAP.md:287`):
 * - Input: `duration / 60 * 100 / 0.06`
 * - Output: `duration / 60 * 200 / 0.24`
 */
export function convertRealtimeAudioDurationToTokens(
  durationSeconds: number,
  direction: 'input' | 'output',
): number {
  const clamped = Math.max(
    0,
    Number.isFinite(durationSeconds) ? durationSeconds : 0,
  );
  if (clamped === 0) {
    return 0;
  }
  const raw =
    direction === 'input'
      ? ((clamped / 60) * 100) / 0.06
      : ((clamped / 60) * 200) / 0.24;
  return Math.max(0, quotaRoundChecked(raw).quota);
}

/** Computes audio bytes per second for Realtime audio formats (`pcm16` @ 24kHz = 48,000 B/s; `g711_*` @ 8kHz = 8,000 B/s). */
export function realtimeAudioBytesPerSecond(format: string): number {
  const norm = format.trim().toLowerCase();
  if (norm === 'g711_ulaw' || norm === 'g711_alaw' || norm.startsWith('g711')) {
    return 8_000;
  }
  // Default `pcm16`: 24,000 Hz * 2 bytes/sample = 48,000 bytes/sec
  return 48_000;
}

function decodeBase64ByteLength(b64: string): number {
  const trimmed = b64.trim();
  if (!trimmed) {
    return 0;
  }
  let padding = 0;
  if (trimmed.endsWith('==')) {
    padding = 2;
  } else if (trimmed.endsWith('=')) {
    padding = 1;
  }
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

interface RealtimeTokenBreakdown {
  inputTextTokens: number;
  inputAudioTokens: number;
  inputCachedTokens: number;
  outputTextTokens: number;
  outputAudioTokens: number;
}

function createFakeExpressRequestForHeaders(
  incomingReq: http.IncomingMessage,
): Request {
  return {
    headers: incomingReq.headers,
    header(name: string): string | undefined {
      const val = incomingReq.headers[name.toLowerCase()];
      if (Array.isArray(val)) {
        return val.join(', ');
      }
      return val;
    },
  } as unknown as Request;
}

/**
 * Attaches the Phase 6 WebSocket upgrade gateway (`GET /v1/realtime` and `GET /v1/responses`)
 * to a Node `http.Server`, advertising `["realtime", "responses"]` subprotocols and registering
 * active connections in `WsManager` for cluster-wide channel-close eviction.
 */
export class WsRelayGateway {
  private readonly wss: WebSocketServer;
  private readonly nowSeconds: () => number;
  private readonly wsDialer: UpstreamWebSocketDialer;

  constructor(private readonly deps: WsRelayGatewayDeps) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.wsDialer =
      deps.wsDialer ??
      ((url, options) =>
        new WebSocket(url, options.protocols, {
          headers: options.headers,
        }));

    this.wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols: Set<string>) => {
        for (const advertised of ADVERTISED_WS_SUBPROTOCOLS) {
          if (protocols.has(advertised)) {
            return advertised;
          }
        }
        // If client sent only `openai-insecure-api-key.<key>`, echo it back so browser WebSockets succeed!
        for (const offered of protocols) {
          if (offered.startsWith('openai-insecure-api-key.')) {
            return offered;
          }
        }
        return false;
      },
    });
  }

  /** Attaches the `'upgrade'` listener onto `server`. */
  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      void this.handleHttpUpgrade(req, socket, head);
    });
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

  private async verifyTokenForWs(req: http.IncomingMessage): Promise<
    | {ok: true; auth: VerifiedWsTokenContext}
    | {
        ok: false;
        statusCode: number;
        message: string;
        code?: string;
        extraHeaders?: Record<string, string>;
      }
  > {
    const extracted = extractWsCredentialFromUpgrade(req);
    if (!extracted.rawKey) {
      return {
        ok: false,
        statusCode: 401,
        message: 'No API token provided',
        code: 'invalid_api_key',
      };
    }

    let token: TokenRow | null | undefined;
    try {
      token = await this.deps.tokenCache.getTokenByKey(extracted.rawKey);
    } catch {
      return {
        ok: false,
        statusCode: 401,
        message: 'Invalid API token',
        code: 'invalid_api_key',
      };
    }
    if (!token) {
      return {
        ok: false,
        statusCode: 401,
        message: 'Invalid API token',
        code: 'invalid_api_key',
      };
    }

    if (token.status === TOKEN_STATUS_DISABLED) {
      return {
        ok: false,
        statusCode: 401,
        message: 'API token has been disabled',
        code: 'token_disabled',
      };
    }
    const nowSec = this.nowSeconds();
    if (token.expiredTime !== -1 && token.expiredTime < nowSec) {
      return {
        ok: false,
        statusCode: 401,
        message: 'API token has expired',
        code: 'token_expired',
      };
    }
    if (!token.unlimitedQuota && token.remainQuota <= 0) {
      return {
        ok: false,
        statusCode: 403,
        message: 'API token quota exhausted',
        code: ERROR_CODE_INSUFFICIENT_USER_QUOTA,
      };
    }

    const clientIp = extractClientIpFromIncomingMessage(req);
    const allowIps = parseTokenAllowIps(token.allowIps);
    if (allowIps.length > 0) {
      const ipDecision = checkTokenClientIpAllowed(clientIp, allowIps);
      if (ipDecision !== 'allowed') {
        return {
          ok: false,
          statusCode: 403,
          message: 'Client IP is not permitted for this token',
          code: 'ip_not_allowed',
        };
      }
    }

    const user = await this.deps.authCache.getUserCache(token.userId);
    if (!user || user.status !== USER_STATUS.ENABLED) {
      return {
        ok: false,
        statusCode: 403,
        message: 'User account is disabled or does not exist',
        code: 'user_disabled',
      };
    }

    if (extracted.invalidChannelPin) {
      if (user.role < USER_ROLE.ADMIN) {
        return {
          ok: false,
          statusCode: 403,
          message: 'Insufficient permissions to pin channel',
          extraHeaders: {
            'Specific-Channel-Version': SPECIFIC_CHANNEL_VERSION_HEADER,
          },
        };
      }
      return {
        ok: false,
        statusCode: 400,
        message: 'Invalid pinned channel ID',
      };
    }

    if (extracted.pinnedChannelId !== null && user.role < USER_ROLE.ADMIN) {
      return {
        ok: false,
        statusCode: 403,
        message: 'Insufficient permissions to pin channel',
        extraHeaders: {
          'Specific-Channel-Version': SPECIFIC_CHANNEL_VERSION_HEADER,
        },
      };
    }

    const userGroup = user.group || 'default';
    const usingGroup = token.group.trim() || userGroup;
    if (usingGroup !== 'auto') {
      const usableGroups = getUserUsableGroups(
        this.deps.optionCenter,
        userGroup,
      );
      if (
        !usableGroups[usingGroup] &&
        !containsGroupRatio(this.deps.optionCenter, usingGroup)
      ) {
        return {
          ok: false,
          statusCode: 403,
          message: `Access to group ${usingGroup} denied`,
        };
      }
    }

    return {
      ok: true,
      auth: {
        rawKey: extracted.rawKey,
        pinnedChannelId: extracted.pinnedChannelId,
        token,
        user,
        usingGroup,
        tokenAutoGroups: parseTokenAutoGroups(token.autoGroups),
        tokenCrossGroupRetry: Boolean(token.crossGroupRetry),
        tokenModelLimitsEnabled: Boolean(token.modelLimitsEnabled),
        tokenModelLimits: parseTokenModelLimitsMap(token.modelLimits),
        clientIp,
      },
    };
  }

  private async handleHttpUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (pathname !== '/v1/realtime' && pathname !== '/v1/responses') {
      writeHttpUpgradeError(
        socket,
        404,
        `WebSocket route not found: ${pathname}`,
      );
      return;
    }

    const verified = await this.verifyTokenForWs(req);
    if (!verified.ok) {
      writeHttpUpgradeError(
        socket,
        verified.statusCode,
        verified.message,
        verified.code ?? '',
        verified.extraHeaders ?? {},
      );
      return;
    }

    if (pathname === '/v1/realtime') {
      await this.handleRealtimeUpgrade(
        req,
        socket,
        head,
        parsedUrl,
        verified.auth,
      );
      return;
    }

    await this.handleResponsesUpgrade(req, socket, head, verified.auth);
  }

  private async handleRealtimeUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    parsedUrl: URL,
    auth: VerifiedWsTokenContext,
  ): Promise<void> {
    const modelName = (parsedUrl.searchParams.get('model') ?? '').trim();
    if (!modelName) {
      writeHttpUpgradeError(
        socket,
        400,
        'Query parameter "model" is required for /v1/realtime',
        ERROR_CODE_INVALID_REQUEST,
      );
      return;
    }

    if (
      auth.pinnedChannelId === null &&
      auth.tokenModelLimitsEnabled &&
      !tokenModelLimitAllows(auth.tokenModelLimits, modelName)
    ) {
      writeHttpUpgradeError(
        socket,
        403,
        `Token has no permission to use model: ${modelName}`,
        'model_not_allowed',
      );
      return;
    }

    // Validate pricing up-front before WebSocket upgrade (`fixed()` expressions are forbidden on Realtime: `ROADMAP.md:287`)
    let preparedPricing;
    try {
      preparedPricing = prepareModelPricing({
        originModelName: modelName,
        userGroup: auth.user.group || 'default',
        usingGroup:
          auth.usingGroup === 'auto'
            ? auth.user.group || 'default'
            : auth.usingGroup,
        promptTokens: 0,
        relayFormat: RELAY_FORMAT_OPENAI_REALTIME,
        userSetting: auth.user.parsedSetting,
        optionCenter: this.deps.optionCenter,
        onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
      });
    } catch (err) {
      const apiErr =
        err instanceof NewApiError
          ? err
          : new NewApiError(err instanceof Error ? err.message : String(err), {
              statusCode: 400,
            });
      writeHttpUpgradeError(
        socket,
        apiErr.statusCode || 400,
        apiErr.message,
        String(apiErr.errorCode || ''),
      );
      return;
    }

    // Check wallet balance > 0 up-front before upgrading
    if (!preparedPricing.priceData.freeModel && auth.user.quota <= 0) {
      writeHttpUpgradeError(
        socket,
        403,
        'Insufficient user quota',
        ERROR_CODE_INSUFFICIENT_USER_QUOTA,
      );
      return;
    }

    const constraints = new ChannelConstraints();
    if (auth.pinnedChannelId !== null) {
      constraints.addPin({
        channelId: auth.pinnedChannelId,
        source: 'token',
        rank: PIN_RANK_TOKEN,
        retryMode: 'single_attempt',
      });
    }
    constraints.addFilter({kind: 'request_path', requestPath: '/v1/realtime'});

    const retryParam = new RetryParam({
      tokenGroup: auth.usingGroup,
      userGroup: auth.user.group || 'default',
      modelName,
      requestPath: '/v1/realtime',
      tokenAutoGroups: auth.tokenAutoGroups,
      tokenCrossGroupRetry: auth.tokenCrossGroupRetry,
    });

    const selection = await selectChannelForRequest({
      channelCache: this.deps.channelCache,
      optionCenter: this.deps.optionCenter,
      constraints,
      modelName,
      retryParam,
      affinityResolver: this.deps.affinityResolver,
      onWarnLog: this.deps.onLog,
    });
    if (!selection.ok) {
      writeHttpUpgradeError(
        socket,
        selection.error.statusCode,
        selection.error.message,
        ERROR_CODE_GET_CHANNEL_FAILED,
      );
      return;
    }

    let selectedChannel;
    try {
      selectedChannel = await setupContextForSelectedChannel({
        channelCache: this.deps.channelCache,
        channel: selection.channel,
        originModelName: modelName,
        selectedGroup: selection.selectedGroup || auth.usingGroup,
        retryParam,
      });
    } catch (err) {
      writeHttpUpgradeError(
        socket,
        500,
        err instanceof Error ? err.message : 'Failed to initialize channel',
      );
      return;
    }

    // Re-prepare pricing with the actual selected group if auto-group resolved to a concrete group
    try {
      preparedPricing = prepareModelPricing({
        originModelName: modelName,
        userGroup: auth.user.group || 'default',
        usingGroup: selectedChannel.selectedGroup,
        promptTokens: 0,
        relayFormat: RELAY_FORMAT_OPENAI_REALTIME,
        userSetting: auth.user.parsedSetting,
        optionCenter: this.deps.optionCenter,
        onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
      });
    } catch (err) {
      const apiErr =
        err instanceof NewApiError
          ? err
          : new NewApiError(err instanceof Error ? err.message : String(err), {
              statusCode: 400,
            });
      writeHttpUpgradeError(
        socket,
        apiErr.statusCode || 400,
        apiErr.message,
        String(apiErr.errorCode || ''),
      );
      return;
    }

    const requestId = crypto.randomUUID();
    const startTimeMs = Date.now();
    const info = new RelayInfo({
      requestId,
      userId: auth.user.id,
      username: auth.user.username,
      userGroup: auth.user.group || 'default',
      usingGroup: selectedChannel.selectedGroup,
      recordIpLog: false,
      clientIp: auth.clientIp,
      tokenId: auth.token.id,
      tokenKey: auth.token.key,
      tokenName: auth.token.name,
      tokenGroup: auth.usingGroup,
      tokenUnlimited: auth.token.unlimitedQuota,
      isPlayground: false,
      relayMode: RelayMode.Realtime,
      relayFormat: RELAY_FORMAT_OPENAI_REALTIME,
      rawOriginalUrl: req.url ?? '/v1/realtime',
      originModelName: modelName,
      startTimeMs,
    });
    info.billingModelName = preparedPricing.billingModelName;
    info.priceData = preparedPricing.priceData;
    info.tieredSnapshot = preparedPricing.tieredSnapshot;
    info.userEmail = auth.user.email;
    info.userSetting = auth.user.parsedSetting;
    info.userQuota = auth.user.quota;
    info.tokenRemainQuota = auth.token.remainQuota;
    info.initChannelMeta(selectedChannel);

    // Build upstream WebSocket URL and headers
    const upstreamWsUrl = this.buildRealtimeUpstreamWsUrl(info);
    const headerBag = new Headers();
    if (selectedChannel.channelType === ChannelType.Azure) {
      headerBag.set('api-key', selectedChannel.apiKey);
    } else {
      headerBag.set('Authorization', `Bearer ${selectedChannel.apiKey}`);
    }
    headerBag.set('OpenAI-Beta', 'realtime=v1');
    if (selectedChannel.organization) {
      headerBag.set('OpenAI-Organization', selectedChannel.organization);
    }
    applyHeaderOverride({
      headers: headerBag,
      info,
      req: createFakeExpressRequestForHeaders(req),
      effectiveHeaderOverride: info.channelMeta?.headersOverride,
      pluginHeaderEffects: [],
    });

    const upstreamHeaders: Record<string, string> = {};
    headerBag.forEach((value, key) => {
      upstreamHeaders[key] = value;
    });

    let upstreamWs: WebSocket;
    try {
      upstreamWs = this.wsDialer(upstreamWsUrl, {
        headers: upstreamHeaders,
      });
    } catch (err) {
      writeHttpUpgradeError(
        socket,
        502,
        err instanceof Error
          ? err.message
          : 'Failed to connect upstream WebSocket',
      );
      return;
    }

    const earlyUpstreamFrames: Array<{data: RawData; isBinary: boolean}> = [];
    const bufferEarlyMessage = (data: RawData, isBinary: boolean): void => {
      earlyUpstreamFrames.push({data, isBinary});
    };
    upstreamWs.on('message', bufferEarlyMessage);

    const upstreamOpenResult = await new Promise<
      {ok: true} | {ok: false; statusCode: number; message: string}
    >((resolve) => {
      const onOpen = (): void => {
        cleanup();
        resolve({ok: true});
      };
      const onUnexpected = (
        _clientReq: http.ClientRequest,
        upRes: http.IncomingMessage,
      ): void => {
        const chunks: Buffer[] = [];
        upRes.on('data', (c: Buffer) => chunks.push(c));
        upRes.on('end', () => {
          cleanup();
          const txt = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: false,
            statusCode: upRes.statusCode || 502,
            message:
              txt ||
              `Upstream rejected WebSocket handshake (${upRes.statusCode ?? 502})`,
          });
        });
      };
      const onError = (err: Error): void => {
        cleanup();
        resolve({
          ok: false,
          statusCode: 502,
          message: err.message || 'Upstream WebSocket connection failed',
        });
      };
      const cleanup = (): void => {
        upstreamWs.off('open', onOpen);
        upstreamWs.off('unexpected-response', onUnexpected);
        upstreamWs.off('error', onError);
      };
      upstreamWs.once('open', onOpen);
      upstreamWs.once('unexpected-response', onUnexpected);
      upstreamWs.once('error', onError);
    });

    if (!upstreamOpenResult.ok) {
      upstreamWs.off('message', bufferEarlyMessage);
      try {
        upstreamWs.terminate();
      } catch {
        // Ignore
      }
      writeHttpUpgradeError(
        socket,
        upstreamOpenResult.statusCode,
        upstreamOpenResult.message,
      );
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      upstreamWs.off('message', bufferEarlyMessage);
      this.bridgeRealtimeSession({
        clientWs,
        upstreamWs,
        earlyUpstreamFrames,
        info,
        auth,
        channelId: selectedChannel.channelId,
      });
    });
  }

  private buildRealtimeUpstreamWsUrl(info: RelayInfo): string {
    const meta = info.channelMeta!;
    const rawBase = meta.channelBaseUrl || 'https://api.openai.com';

    if (meta.channelType === ChannelType.Custom) {
      return toWebSocketBaseUrl(
        rawBase
          .split('{model}')
          .join(encodeURIComponent(meta.upstreamModelName)),
      );
    }

    const wsBase = toWebSocketBaseUrl(rawBase);
    if (meta.channelType === ChannelType.Azure) {
      const apiVer = meta.apiVersion || this.deps.config.azureDefaultApiVersion;
      return `${wsBase}/openai/realtime?api-version=${encodeURIComponent(apiVer)}&deployment=${encodeURIComponent(meta.upstreamModelName)}`;
    }
    return `${wsBase}/v1/realtime?model=${encodeURIComponent(meta.upstreamModelName)}`;
  }

  private computeRealtimeQuotaForBreakdown(
    info: RelayInfo,
    breakdown: RealtimeTokenBreakdown,
  ): {quota: number; clamp: QuotaClamp | null} {
    const quotaPerUnit = Math.max(
      1,
      this.deps.optionCenter.getFloat('QuotaPerUnit', 500_000),
    );
    const groupRatio = info.priceData.groupRatioInfo.groupRatio;

    if (info.tieredSnapshot !== null) {
      const promptTotal =
        breakdown.inputTextTokens +
        breakdown.inputAudioTokens +
        breakdown.inputCachedTokens;
      const evalOut = evaluateTieredExpr(info.tieredSnapshot.exprString, {
        p: breakdown.inputTextTokens,
        c: breakdown.outputTextTokens,
        len: promptTotal,
        cr: breakdown.inputCachedTokens,
        ai: breakdown.inputAudioTokens,
        ao: breakdown.outputAudioTokens,
      });
      const raw =
        (evalOut.rawCost / 1_000_000) *
        info.tieredSnapshot.quotaPerUnit *
        groupRatio;
      return quotaRoundChecked(raw, (line) =>
        this.deps.onLog?.(`[SYS_ERR] ${line}`),
      );
    }

    const effectiveInputText =
      breakdown.inputTextTokens +
      Math.round(breakdown.inputCachedTokens * info.priceData.cacheRatio);

    return calculateAudioQuota({
      inputTextTokens: effectiveInputText,
      inputAudioTokens: breakdown.inputAudioTokens,
      outputTextTokens: breakdown.outputTextTokens,
      outputAudioTokens: breakdown.outputAudioTokens,
      usePrice: info.priceData.usePrice,
      modelPrice: info.priceData.modelPrice,
      modelRatio: info.priceData.modelRatio,
      completionRatio: info.priceData.completionRatio,
      audioRatio: info.priceData.audioRatio,
      audioCompletionRatio: info.priceData.audioCompletionRatio,
      groupRatio,
      quotaPerUnit,
      onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
    });
  }

  private bridgeRealtimeSession(params: {
    clientWs: WebSocket;
    upstreamWs: WebSocket;
    earlyUpstreamFrames: ReadonlyArray<{data: RawData; isBinary: boolean}>;
    info: RelayInfo;
    auth: VerifiedWsTokenContext;
    channelId: number;
  }): void {
    const {clientWs, upstreamWs, earlyUpstreamFrames, info, auth, channelId} =
      params;
    const sessionId = `rt-${info.requestId}`;

    const unregister = this.deps.wsManager.register({
      id: sessionId,
      kind: 'realtime',
      userId: auth.user.id,
      channelId,
      close: (code, reason) => {
        try {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.close(code, reason);
          } else {
            clientWs.terminate();
          }
        } catch {
          // Ignore
        }
        try {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.close(code, reason);
          } else {
            upstreamWs.terminate();
          }
        } catch {
          // Ignore
        }
      },
    });

    let inputAudioFormat = 'pcm16';
    let outputAudioFormat = 'pcm16';
    let pendingTurnInputAudioBytes = 0;
    let pendingTurnOutputAudioBytes = 0;
    let pendingTurnInputTextChars = 0;
    let pendingTurnOutputTextChars = 0;

    const sessionTotals: RealtimeTokenBreakdown = {
      inputTextTokens: 0,
      inputAudioTokens: 0,
      inputCachedTokens: 0,
      outputTextTokens: 0,
      outputAudioTokens: 0,
    };

    let sessionDebitedQuota = 0;
    let closedAndSettled = false;
    let billingQueue: Promise<void> = Promise.resolve();

    const enqueueBillingStep = (fn: () => Promise<void>): Promise<void> => {
      billingQueue = billingQueue.then(fn, fn);
      return billingQueue;
    };

    // `PreWssConsumeQuota`: run on each `response.done` (`ROADMAP.md:287`)
    const handleResponseDoneBilling = (
      eventObj: Record<string, unknown>,
    ): void => {
      const respObj = isPlainRecord(eventObj.response) ? eventObj.response : {};
      const usageObj = isPlainRecord(respObj.usage) ? respObj.usage : null;

      let turnBreakdown: RealtimeTokenBreakdown;
      if (usageObj) {
        const inDetails = isPlainRecord(usageObj.input_token_details)
          ? usageObj.input_token_details
          : {};
        const outDetails = isPlainRecord(usageObj.output_token_details)
          ? usageObj.output_token_details
          : {};
        const totalIn =
          typeof usageObj.input_tokens === 'number' ? usageObj.input_tokens : 0;
        const totalOut =
          typeof usageObj.output_tokens === 'number'
            ? usageObj.output_tokens
            : 0;
        const inAudio =
          typeof inDetails.audio_tokens === 'number'
            ? inDetails.audio_tokens
            : 0;
        const inCached =
          typeof inDetails.cached_tokens === 'number'
            ? inDetails.cached_tokens
            : 0;
        const inText =
          typeof inDetails.text_tokens === 'number'
            ? inDetails.text_tokens
            : Math.max(0, totalIn - inAudio - inCached);
        const outAudio =
          typeof outDetails.audio_tokens === 'number'
            ? outDetails.audio_tokens
            : 0;
        const outText =
          typeof outDetails.text_tokens === 'number'
            ? outDetails.text_tokens
            : Math.max(0, totalOut - outAudio);

        turnBreakdown = {
          inputTextTokens: Math.max(0, inText - inCached),
          inputAudioTokens: Math.max(0, inAudio),
          inputCachedTokens: Math.max(0, inCached),
          outputTextTokens: Math.max(0, outText),
          outputAudioTokens: Math.max(0, outAudio),
        };
      } else {
        const inDurSec =
          pendingTurnInputAudioBytes /
          realtimeAudioBytesPerSecond(inputAudioFormat);
        const outDurSec =
          pendingTurnOutputAudioBytes /
          realtimeAudioBytesPerSecond(outputAudioFormat);
        turnBreakdown = {
          inputTextTokens: Math.ceil(pendingTurnInputTextChars / 4),
          inputAudioTokens: convertRealtimeAudioDurationToTokens(
            inDurSec,
            'input',
          ),
          inputCachedTokens: 0,
          outputTextTokens: Math.ceil(pendingTurnOutputTextChars / 4),
          outputAudioTokens: convertRealtimeAudioDurationToTokens(
            outDurSec,
            'output',
          ),
        };
      }

      pendingTurnInputAudioBytes = 0;
      pendingTurnOutputAudioBytes = 0;
      pendingTurnInputTextChars = 0;
      pendingTurnOutputTextChars = 0;

      sessionTotals.inputTextTokens += turnBreakdown.inputTextTokens;
      sessionTotals.inputAudioTokens += turnBreakdown.inputAudioTokens;
      sessionTotals.inputCachedTokens += turnBreakdown.inputCachedTokens;
      sessionTotals.outputTextTokens += turnBreakdown.outputTextTokens;
      sessionTotals.outputAudioTokens += turnBreakdown.outputAudioTokens;

      // Per-call prices charge NOTHING on `response.done` (charged once per session at close: `ROADMAP.md:287`)
      if (info.priceData.usePrice || info.priceData.freeModel) {
        return;
      }

      void enqueueBillingStep(async () => {
        if (closedAndSettled) {
          return;
        }
        const currentBalance = await this.deps.quotaStore.getUserQuota(
          auth.user.id,
          false,
        );
        if (currentBalance <= 0) {
          clientWs.close(1008, 'insufficient_user_quota');
          upstreamWs.close(1008, 'insufficient_user_quota');
          return;
        }
        if (!auth.token.unlimitedQuota) {
          const freshTok = await this.deps.tokenCache.getTokenByKey(
            auth.rawKey,
          );
          if (!freshTok || freshTok.remainQuota <= 0) {
            clientWs.close(1008, 'token_quota_exhausted');
            upstreamWs.close(1008, 'token_quota_exhausted');
            return;
          }
        }

        const cumulative = this.computeRealtimeQuotaForBreakdown(
          info,
          sessionTotals,
        );
        info.noteQuotaClamp(cumulative.clamp);
        const delta = cumulative.quota - sessionDebitedQuota;
        if (delta <= 0) {
          return;
        }
        await this.deps.quotaStore.decreaseUserQuota(
          auth.user.id,
          delta,
          false,
        );
        if (auth.token.id > 0) {
          await this.deps.quotaStore.decreaseTokenQuota(
            auth.token.id,
            auth.token.key,
            delta,
          );
        }
        sessionDebitedQuota += delta;
      });
    };

    // `PostWssConsumeQuota`: settle session total once at close (`ROADMAP.md:287`)
    const finalizeSessionAtClose = (): void => {
      if (closedAndSettled) {
        return;
      }
      closedAndSettled = true;
      unregister();

      void enqueueBillingStep(async () => {
        // Fold any trailing partial audio/text produced before disconnect into `sessionTotals`
        if (
          pendingTurnInputAudioBytes > 0 ||
          pendingTurnOutputAudioBytes > 0 ||
          pendingTurnInputTextChars > 0 ||
          pendingTurnOutputTextChars > 0
        ) {
          const inDur =
            pendingTurnInputAudioBytes /
            realtimeAudioBytesPerSecond(inputAudioFormat);
          const outDur =
            pendingTurnOutputAudioBytes /
            realtimeAudioBytesPerSecond(outputAudioFormat);
          sessionTotals.inputTextTokens += Math.ceil(
            pendingTurnInputTextChars / 4,
          );
          sessionTotals.inputAudioTokens +=
            convertRealtimeAudioDurationToTokens(inDur, 'input');
          sessionTotals.outputTextTokens += Math.ceil(
            pendingTurnOutputTextChars / 4,
          );
          sessionTotals.outputAudioTokens +=
            convertRealtimeAudioDurationToTokens(outDur, 'output');
          pendingTurnInputAudioBytes = 0;
          pendingTurnOutputAudioBytes = 0;
          pendingTurnInputTextChars = 0;
          pendingTurnOutputTextChars = 0;
        }

        let sessionTotalQuota = 0;
        if (!info.priceData.freeModel) {
          const totalRes = this.computeRealtimeQuotaForBreakdown(
            info,
            sessionTotals,
          );
          info.noteQuotaClamp(totalRes.clamp);
          sessionTotalQuota = totalRes.quota;
        }

        const residualDelta = sessionTotalQuota - sessionDebitedQuota;
        if (residualDelta > 0) {
          await this.deps.quotaStore.decreaseUserQuota(
            auth.user.id,
            residualDelta,
            false,
          );
          if (auth.token.id > 0) {
            await this.deps.quotaStore.decreaseTokenQuota(
              auth.token.id,
              auth.token.key,
              residualDelta,
            );
          }
        } else if (residualDelta < 0) {
          await this.deps.quotaStore.increaseUserQuota(
            auth.user.id,
            -residualDelta,
            false,
          );
          if (auth.token.id > 0) {
            await this.deps.quotaStore.increaseTokenQuota(
              auth.token.id,
              auth.token.key,
              -residualDelta,
            );
          }
        }
        sessionDebitedQuota = sessionTotalQuota;

        await this.deps.quotaStore.updateUserUsedQuotaAndRequestCount(
          auth.user.id,
          sessionTotalQuota,
        );
        if (sessionTotalQuota > 0) {
          await this.deps.quotaStore.updateChannelUsedQuota(
            channelId,
            sessionTotalQuota,
          );
        }

        const promptTokens =
          sessionTotals.inputTextTokens +
          sessionTotals.inputAudioTokens +
          sessionTotals.inputCachedTokens;
        const completionTokens =
          sessionTotals.outputTextTokens + sessionTotals.outputAudioTokens;
        const useTimeSeconds = Math.floor(
          (Date.now() - info.startTimeMs) / 1000,
        );
        const userGroupRatio = info.priceData.groupRatioInfo.hasSpecialRatio
          ? info.priceData.groupRatioInfo.groupSpecialRatio
          : -1;

        await this.deps.logService.recordConsumeLog({
          info,
          channelId,
          promptTokens,
          completionTokens,
          quota: sessionTotalQuota,
          useTimeSeconds,
          modelRatio: info.priceData.modelRatio,
          groupRatio: info.priceData.groupRatioInfo.groupRatio,
          completionRatio: info.priceData.completionRatio,
          cacheTokens: sessionTotals.inputCachedTokens,
          cacheRatio: info.priceData.cacheRatio,
          modelPrice: info.priceData.usePrice ? info.priceData.modelPrice : 0,
          userGroupRatio,
        });
      }).catch((err) => {
        this.deps.onLog?.(
          `[REALTIME_SETTLE_ERR] request_id=${info.requestId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    };

    clientWs.on('message', (data: RawData, isBinary: boolean) => {
      const buf = rawDataToBuffer(data);
      if (!isBinary) {
        try {
          const parsed = JSON.parse(buf.toString('utf8')) as unknown;
          if (isPlainRecord(parsed)) {
            if (
              parsed.type === 'session.update' &&
              isPlainRecord(parsed.session)
            ) {
              if (typeof parsed.session.input_audio_format === 'string') {
                inputAudioFormat = parsed.session.input_audio_format;
              }
              if (typeof parsed.session.output_audio_format === 'string') {
                outputAudioFormat = parsed.session.output_audio_format;
              }
            } else if (
              parsed.type === 'input_audio_buffer.append' &&
              typeof parsed.audio === 'string'
            ) {
              pendingTurnInputAudioBytes += decodeBase64ByteLength(
                parsed.audio,
              );
            } else if (
              parsed.type === 'conversation.item.create' &&
              isPlainRecord(parsed.item) &&
              Array.isArray(parsed.item.content)
            ) {
              for (const c of parsed.item.content) {
                if (isPlainRecord(c)) {
                  if (typeof c.text === 'string') {
                    pendingTurnInputTextChars += c.text.length;
                  }
                  if (typeof c.audio === 'string') {
                    pendingTurnInputAudioBytes += decodeBase64ByteLength(
                      c.audio,
                    );
                  }
                }
              }
            }
          }
        } catch {
          // Forward verbatim even if non-JSON
        }
      }
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(buf, {binary: isBinary});
      }
    });

    const onUpstreamMessage = (data: RawData, isBinary: boolean): void => {
      info.setFirstResponseTime();
      const buf = rawDataToBuffer(data);
      if (!isBinary) {
        try {
          const parsed = JSON.parse(buf.toString('utf8')) as unknown;
          if (isPlainRecord(parsed)) {
            if (
              (parsed.type === 'session.created' ||
                parsed.type === 'session.updated') &&
              isPlainRecord(parsed.session)
            ) {
              if (typeof parsed.session.input_audio_format === 'string') {
                inputAudioFormat = parsed.session.input_audio_format;
              }
              if (typeof parsed.session.output_audio_format === 'string') {
                outputAudioFormat = parsed.session.output_audio_format;
              }
            } else if (
              (parsed.type === 'response.audio.delta' ||
                parsed.type === 'response.output_audio.delta') &&
              typeof parsed.delta === 'string'
            ) {
              pendingTurnOutputAudioBytes += decodeBase64ByteLength(
                parsed.delta,
              );
            } else if (
              (parsed.type === 'response.text.delta' ||
                parsed.type === 'response.audio_transcript.delta' ||
                parsed.type === 'response.output_text.delta') &&
              typeof parsed.delta === 'string'
            ) {
              pendingTurnOutputTextChars += parsed.delta.length;
            } else if (parsed.type === 'response.done') {
              handleResponseDoneBilling(parsed);
            }
          }
        } catch {
          // Forward verbatim
        }
      }
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(buf, {binary: isBinary});
      }
    };

    upstreamWs.on('message', onUpstreamMessage);
    for (const early of earlyUpstreamFrames) {
      onUpstreamMessage(early.data, early.isBinary);
    }

    clientWs.on('close', (code, reason) => {
      try {
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.close(
            code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006
              ? code
              : 1000,
            reason.toString('utf8').slice(0, 120),
          );
        }
      } catch {
        // Ignore
      }
      finalizeSessionAtClose();
    });

    upstreamWs.on('close', (code, reason) => {
      try {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(
            code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006
              ? code
              : 1000,
            reason.toString('utf8').slice(0, 120),
          );
        }
      } catch {
        // Ignore
      }
      finalizeSessionAtClose();
    });

    clientWs.on('error', () => {
      finalizeSessionAtClose();
    });
    upstreamWs.on('error', () => {
      finalizeSessionAtClose();
    });
  }

  private async handleResponsesUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    initialAuth: VerifiedWsTokenContext,
  ): Promise<void> {
    this.wss.handleUpgrade(req, socket, head, (clientWs) => {
      this.runResponsesWsSession(req, clientWs, initialAuth);
    });
  }

  private runResponsesWsSession(
    upgradeReq: http.IncomingMessage,
    clientWs: WebSocket,
    initialAuth: VerifiedWsTokenContext,
  ): void {
    const sessionId = `resp-ws-${crypto.randomUUID()}`;

    const unregister = this.deps.wsManager.register({
      id: sessionId,
      kind: 'responses',
      userId: initialAuth.user.id,
      channelId: 0,
      close: (code, reason) => {
        try {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.close(code, reason);
          } else {
            clientWs.terminate();
          }
        } catch {
          // Ignore
        }
      },
    });

    interface LockedResponsesContext {
      readonly lockedModel: string;
      readonly upstreamModelName: string;
      readonly channelId: number;
      readonly channelType: number;
      readonly channelName: string;
      readonly channelCreatedTime: number;
      readonly selectedGroup: string;
      readonly apiKey: string;
      readonly isMultiKey: boolean;
      readonly multiKeyIndex: number;
      readonly baseUrl: string;
      readonly headerOverrideRaw: string;
      readonly paramOverrideRaw: string;
      readonly statusCodeMappingRaw: string;
      readonly modelMappingRaw: string;
      readonly proxy: string;
      readonly routeSignature: string;
    }

    let lockedContext: LockedResponsesContext | null = null;
    let activeTurnAbort: AbortController | null = null;

    const sendWsEvent = (payload: Record<string, unknown>): void => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const sendWsError = (
      status: number,
      code: string,
      message: string,
      eventId?: string,
    ): void => {
      sendWsEvent({
        type: 'error',
        status,
        ...(eventId ? {event_id: eventId} : {}),
        error: {
          type: status >= 500 ? 'server_error' : 'invalid_request_error',
          code,
          message,
        },
      });
    };

    const computeRouteSignature = (
      channelType: number,
      otherSettingsRaw: string,
    ): string => `${channelType}:${otherSettingsRaw}`;

    const handleResponseCreate = async (
      envelope: Record<string, unknown>,
    ): Promise<void> => {
      const eventId =
        typeof envelope.event_id === 'string' ? envelope.event_id : undefined;

      // Serialize ONE active `response.create` per connection; overlap returns 409 (`ROADMAP.md:288`)
      if (activeTurnAbort !== null) {
        sendWsError(
          409,
          'conflict',
          'Another response.create is already active on this WebSocket connection',
          eventId,
        );
        return;
      }

      const turnAbort = new AbortController();
      activeTurnAbort = turnAbort;

      let turnInfo: RelayInfo | null = null;

      try {
        // 1. Re-verify token and user live on EVERY turn (`ROADMAP.md:288`)
        const rechecked = await this.verifyTokenForWs(upgradeReq);
        if (!rechecked.ok) {
          sendWsError(
            rechecked.statusCode,
            rechecked.code || 'unauthorized',
            rechecked.message,
            eventId,
          );
          clientWs.close(1008, rechecked.message.slice(0, 120));
          return;
        }
        const liveAuth = rechecked.auth;

        // Recheck rate limit if configured
        if (this.deps.rateLimiters) {
          const rlAllowed = await this.checkInternalTurnRateLimit(
            upgradeReq,
            liveAuth.clientIp,
          );
          if (!rlAllowed) {
            sendWsError(
              429,
              'rate_limit_exceeded',
              'Rate limit exceeded',
              eventId,
            );
            return;
          }
        }

        const innerPayload = isPlainRecord(envelope.response)
          ? structuredClone(envelope.response)
          : (() => {
              const copy = structuredClone(envelope);
              delete copy.type;
              delete copy.event_id;
              return copy;
            })();

        const requestedModel =
          typeof innerPayload.model === 'string'
            ? innerPayload.model.trim()
            : (lockedContext?.lockedModel ?? '');
        if (!requestedModel) {
          sendWsError(
            400,
            ERROR_CODE_INVALID_REQUEST,
            'field model is required in response.create',
            eventId,
          );
          return;
        }

        validateRequestBillingMultipliers(innerPayload);

        let selectedState;
        if (lockedContext === null) {
          // First turn: enforce model allowlist, filter by `FilterResponsesWebSocket`, select & lock context!
          if (
            liveAuth.pinnedChannelId === null &&
            liveAuth.tokenModelLimitsEnabled &&
            !tokenModelLimitAllows(liveAuth.tokenModelLimits, requestedModel)
          ) {
            sendWsError(
              403,
              'model_not_allowed',
              `Token has no permission to use model: ${requestedModel}`,
              eventId,
            );
            return;
          }

          const constraints = new ChannelConstraints();
          if (liveAuth.pinnedChannelId !== null) {
            constraints.addPin({
              channelId: liveAuth.pinnedChannelId,
              source: 'token',
              rank: PIN_RANK_TOKEN,
              retryMode: 'single_attempt',
            });
          }
          constraints.addFilter({
            kind: 'request_path',
            requestPath: '/v1/responses',
          });
          constraints.addFilter({kind: 'responses_websocket'});

          const retryParam = new RetryParam({
            tokenGroup: liveAuth.usingGroup,
            userGroup: liveAuth.user.group || 'default',
            modelName: requestedModel,
            requestPath: '/v1/responses',
            tokenAutoGroups: liveAuth.tokenAutoGroups,
            tokenCrossGroupRetry: liveAuth.tokenCrossGroupRetry,
          });

          const selection = await selectChannelForRequest({
            channelCache: this.deps.channelCache,
            optionCenter: this.deps.optionCenter,
            constraints,
            modelName: requestedModel,
            retryParam,
            affinityResolver: this.deps.affinityResolver,
            onWarnLog: this.deps.onLog,
          });
          if (!selection.ok) {
            sendWsError(
              selection.error.statusCode,
              ERROR_CODE_GET_CHANNEL_FAILED,
              selection.error.message,
              eventId,
            );
            return;
          }

          selectedState = await setupContextForSelectedChannel({
            channelCache: this.deps.channelCache,
            channel: selection.channel,
            originModelName: requestedModel,
            selectedGroup: selection.selectedGroup || liveAuth.usingGroup,
            retryParam,
          });

          lockedContext = {
            lockedModel: requestedModel,
            upstreamModelName: selectedState.upstreamModelName,
            channelId: selectedState.channelId,
            channelType: selectedState.channelType,
            channelName: selectedState.channelName,
            channelCreatedTime: selectedState.channelCreatedTime,
            selectedGroup: selectedState.selectedGroup,
            apiKey: selectedState.apiKey,
            isMultiKey: selectedState.isMultiKey,
            multiKeyIndex: selectedState.multiKeyIndex,
            baseUrl: selectedState.baseUrl,
            headerOverrideRaw: selectedState.headerOverrideRaw,
            paramOverrideRaw: selectedState.paramOverrideRaw,
            statusCodeMappingRaw: selectedState.statusCodeMappingRaw,
            modelMappingRaw: selectedState.modelMappingRaw,
            proxy: selectedState.setting.proxy ?? '',
            routeSignature: computeRouteSignature(
              selectedState.channelType,
              JSON.stringify(selectedState.otherSettings ?? {}),
            ),
          };
          this.deps.wsManager.bindChannel(sessionId, selectedState.channelId);
        } else {
          // Later turns: verify `model`, `base_url`, `header_override`, `proxy`, and route have NOT drifted (`ROADMAP.md:288`)
          if (requestedModel !== lockedContext.lockedModel) {
            sendWsError(
              400,
              'context_drift',
              `Model drift detected on Responses WebSocket: locked to "${lockedContext.lockedModel}", got "${requestedModel}"`,
              eventId,
            );
            clientWs.close(1008, 'model drift detected');
            return;
          }

          const liveChannel = await this.deps.channelCache.cacheGetChannel(
            lockedContext.channelId,
          );
          if (
            !liveChannel ||
            liveChannel.row.status !== CHANNEL_STATUS_ENABLED ||
            !liveChannel.parsedSetting.responses_websocket_enabled
          ) {
            sendWsError(
              503,
              'channel_unavailable',
              'Locked channel is no longer enabled for Responses WebSocket',
              eventId,
            );
            clientWs.close(1008, 'channel disabled');
            return;
          }

          const liveBaseUrl = resolveChannelBaseUrl(liveChannel.row);
          const liveHeaderOverride = liveChannel.row.headerOverride ?? '';
          const liveProxy = liveChannel.parsedSetting.proxy ?? '';
          const liveMapped = resolveChainedModelMapping(
            lockedContext.lockedModel,
            liveChannel.modelMapping,
          );
          const liveRouteSig = computeRouteSignature(
            liveChannel.row.type,
            JSON.stringify(liveChannel.parsedOtherSettings ?? {}),
          );

          if (
            liveBaseUrl !== lockedContext.baseUrl ||
            liveHeaderOverride !== lockedContext.headerOverrideRaw ||
            liveProxy !== lockedContext.proxy ||
            liveMapped.upstreamModelName !== lockedContext.upstreamModelName ||
            liveRouteSig !== lockedContext.routeSignature
          ) {
            sendWsError(
              409,
              'context_drift',
              'Locked channel configuration (base_url, header_override, proxy, or route) drifted',
              eventId,
            );
            clientWs.close(1008, 'channel configuration drifted');
            return;
          }

          const retryParam = new RetryParam({
            tokenGroup: lockedContext.selectedGroup,
            userGroup: liveAuth.user.group || 'default',
            modelName: lockedContext.lockedModel,
            requestPath: '/v1/responses',
            tokenAutoGroups: [],
            tokenCrossGroupRetry: false,
          });
          selectedState = {
            channelId: lockedContext.channelId,
            channelName: liveChannel.row.name,
            channelType: liveChannel.row.type,
            channelCreatedTime: liveChannel.row.createdTime,
            selectedGroup: lockedContext.selectedGroup,
            originModelName: lockedContext.lockedModel,
            upstreamModelName: lockedContext.upstreamModelName,
            isModelMapped: liveMapped.isModelMapped,
            apiKey: lockedContext.apiKey,
            isMultiKey: lockedContext.isMultiKey,
            multiKeyIndex: lockedContext.multiKeyIndex,
            baseUrl: liveBaseUrl,
            organization: liveChannel.row.openaiOrganization || undefined,
            autoBan: Boolean(liveChannel.row.autoBan ?? 1),
            modelMappingRaw: liveChannel.row.modelMapping ?? '',
            statusCodeMappingRaw: liveChannel.row.statusCodeMapping ?? '',
            paramOverrideRaw: liveChannel.row.paramOverride ?? '',
            headerOverrideRaw: liveHeaderOverride,
            setting: liveChannel.parsedSetting,
            otherSettings: liveChannel.parsedOtherSettings,
            other: liveChannel.row.other,
            apiVersion: liveChannel.row.other || undefined,
            retryParam,
          };
        }

        const turnChannelId = selectedState.channelId;

        const respDto = createOpenAIResponsesRequest({
          ...(innerPayload as unknown as OpenAIResponsesRequest),
          model: lockedContext.lockedModel,
          stream: true,
        });
        if (
          respDto.input === undefined ||
          respDto.input === null ||
          (typeof respDto.input === 'string' && respDto.input === '')
        ) {
          sendWsError(
            400,
            ERROR_CODE_INVALID_REQUEST,
            'field input is required in response.create',
            eventId,
          );
          return;
        }

        const turnRequestId = crypto.randomUUID();
        const turnStartMs = Date.now();
        turnInfo = new RelayInfo({
          requestId: turnRequestId,
          userId: liveAuth.user.id,
          username: liveAuth.user.username,
          userGroup: liveAuth.user.group || 'default',
          usingGroup: selectedState.selectedGroup,
          recordIpLog: false,
          clientIp: liveAuth.clientIp,
          tokenId: liveAuth.token.id,
          tokenKey: liveAuth.token.key,
          tokenName: liveAuth.token.name,
          tokenGroup: liveAuth.usingGroup,
          tokenUnlimited: liveAuth.token.unlimitedQuota,
          isPlayground: false,
          relayMode: RelayMode.Responses,
          relayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
          rawOriginalUrl: '/v1/responses',
          originModelName: lockedContext.lockedModel,
          startTimeMs: turnStartMs,
        });
        turnInfo.isStream = true;
        turnInfo.userEmail = liveAuth.user.email;
        turnInfo.userSetting = liveAuth.user.parsedSetting;
        turnInfo.userQuota = liveAuth.user.quota;
        turnInfo.tokenRemainQuota = liveAuth.token.remainQuota;
        turnInfo.activeToolPriceIndex = buildToolPriceIndex(
          this.deps.optionCenter.get(TOOL_PRICE_OPTION_KEY),
        );
        turnInfo.initChannelMeta(selectedState);

        const tokenMeta = extractOpenAIResponsesTokenCountMeta(respDto);
        turnInfo.estimatePromptTokens = await estimateRequestToken(
          {
            model: turnInfo.originModelName,
            relayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
            relayMode: RelayMode.Responses,
            isStream: true,
            meta: tokenMeta,
          },
          {
            countToken: this.deps.config.countToken,
            getMediaToken: this.deps.config.getMediaToken,
            getMediaTokenNotStream: this.deps.config.getMediaTokenNotStream,
            fetchFn: this.deps.fetchFn,
          },
        );

        const groupRatioInfo = resolveGroupRatioInfo(
          this.deps.optionCenter,
          turnInfo.userGroup,
          turnInfo.usingGroup,
        );
        void groupRatioInfo;

        const prepared = prepareModelPricing({
          originModelName: turnInfo.originModelName,
          userGroup: turnInfo.userGroup,
          usingGroup: turnInfo.usingGroup,
          promptTokens: turnInfo.estimatePromptTokens,
          relayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
          userSetting: turnInfo.userSetting,
          tokenCountMeta: tokenMeta,
          optionCenter: this.deps.optionCenter,
          onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
        });
        turnInfo.billingModelName = prepared.billingModelName;
        turnInfo.priceData = prepared.priceData;
        turnInfo.tieredSnapshot = prepared.tieredSnapshot;

        if (!turnInfo.priceData.freeModel) {
          await preConsumeBilling(
            turnInfo.priceData.quotaToPreConsume,
            turnInfo,
            this.getBillingSessionDeps(),
          );
        }

        // Prepare outbound `/v1/responses` payload through adaptor + disabled fields + ParamOverride
        const {apiType} = channelTypeToApiType(
          selectedState.channelType,
          Boolean(selectedState.setting.task_plugin_key),
        );
        const adaptor = getAdaptor(apiType, {
          optionCenter: this.deps.optionCenter,
          fetchFn: this.deps.fetchFn,
          forceStreamOption: this.deps.config.forceStreamOption,
          azureDefaultApiVersion: this.deps.config.azureDefaultApiVersion,
          relayTimeoutSeconds: this.deps.config.relayTimeoutSeconds,
          streamingTimeoutSeconds: this.deps.config.streamingTimeoutSeconds,
          streamScannerMaxBufferMb: this.deps.config.streamScannerMaxBufferMb,
          pingIntervalEnabled: false,
          pingIntervalSeconds: 60,
        });
        if (!adaptor) {
          throw new NewApiError(
            `No adaptor available for channel type ${selectedState.channelType}`,
            {statusCode: 500},
          );
        }
        adaptor.init(turnInfo);

        const fakeReq = createFakeExpressRequestForHeaders(upgradeReq);
        const attemptDto = structuredClone(respDto);
        applyReasoningModelSuffix(
          turnInfo,
          attemptDto as unknown as Record<string, unknown>,
          this.deps.optionCenter,
          this.deps.requestPluginHooks?.request,
        );
        const converted = await adaptor.convertOpenAIResponsesRequest(
          fakeReq,
          turnInfo,
          attemptDto,
        );
        let jsonText =
          typeof converted === 'string' ? converted : JSON.stringify(converted);
        jsonText = removeDisabledFields(
          jsonText,
          turnInfo.channelMeta?.channelOtherSettings,
          false,
          isGlobalDisableStoreEnabled(this.deps.optionCenter),
        );
        if (
          turnInfo.channelMeta?.paramOverride &&
          Object.keys(turnInfo.channelMeta.paramOverride).length > 0
        ) {
          const overridden = applyParamOverrideWithRelayInfo(
            jsonText,
            turnInfo.channelMeta.paramOverride,
            turnInfo,
            fakeReq,
          );
          turnInfo.runtimeHeadersOverride = overridden.runtimeHeadersOverride;
          turnInfo.useRuntimeHeadersOverride = true;
          turnInfo.paramOverrideAudit = overridden.audit;
          jsonText = overridden.jsonText;
        }
        if (adaptor.finalizeResponsesRequest) {
          jsonText = adaptor.finalizeResponsesRequest(turnInfo, jsonText);
        }

        const upstreamResp = await doStandardUpstreamRequest({
          adaptor,
          deps: {
            optionCenter: this.deps.optionCenter,
            fetchFn: this.deps.fetchFn,
            forceStreamOption: this.deps.config.forceStreamOption,
            azureDefaultApiVersion: this.deps.config.azureDefaultApiVersion,
            relayTimeoutSeconds: this.deps.config.relayTimeoutSeconds,
            streamingTimeoutSeconds: this.deps.config.streamingTimeoutSeconds,
            streamScannerMaxBufferMb: this.deps.config.streamScannerMaxBufferMb,
            pingIntervalEnabled: false,
            pingIntervalSeconds: 60,
          },
          req: fakeReq,
          info: turnInfo,
          requestBody: jsonText,
          abortSignal: turnAbort.signal,
        });

        if (upstreamResp.status < 200 || upstreamResp.status >= 300) {
          const upErr = await parseUpstreamRelayError(upstreamResp, false);
          if (turnInfo.billing) {
            await turnInfo.billing.refund();
          }
          sendWsError(
            upErr.statusCode || 502,
            String(upErr.errorCode || 'upstream_error'),
            upErr.maskSensitiveError([
              selectedState.apiKey,
              selectedState.baseUrl,
            ]),
            eventId,
          );
          return;
        }

        const acc = new ResponsesUsageAccumulator(turnInfo, estimate);
        await this.forwardUpstreamResponsesToWsClient(
          upstreamResp,
          clientWs,
          turnInfo,
          acc,
          turnAbort.signal,
        );

        const finalUsage = acc.finish();
        await this.settleWsTurnConsumption(turnInfo, turnChannelId, finalUsage);
      } catch (err) {
        if (turnAbort.signal.aborted) {
          // Cancelled via `response.cancel` or socket disconnect: settle partial or refund if nothing produced
          if (turnInfo?.billing) {
            await turnInfo.billing.refund();
          }
          sendWsEvent({
            type: 'response.cancelled',
            ...(eventId ? {event_id: eventId} : {}),
          });
          return;
        }
        if (turnInfo?.billing) {
          await turnInfo.billing.refund();
        }
        const apiErr =
          err instanceof NewApiError
            ? err
            : new NewApiError(
                err instanceof Error ? err.message : String(err),
                {statusCode: 500},
              );
        sendWsError(
          apiErr.statusCode || 500,
          String(apiErr.errorCode || 'internal_error'),
          apiErr.message,
          eventId,
        );
      } finally {
        if (activeTurnAbort === turnAbort) {
          activeTurnAbort = null;
        }
      }
    };

    clientWs.on('message', (data: RawData) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToBuffer(data).toString('utf8'));
      } catch {
        sendWsError(
          400,
          ERROR_CODE_INVALID_REQUEST,
          'Invalid JSON WebSocket frame',
        );
        return;
      }
      if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') {
        sendWsError(
          400,
          ERROR_CODE_INVALID_REQUEST,
          'WebSocket event must be a JSON object with a string "type"',
        );
        return;
      }

      if (parsed.type === 'response.create') {
        void handleResponseCreate(parsed);
        return;
      }

      if (parsed.type === 'response.cancel') {
        if (activeTurnAbort !== null) {
          activeTurnAbort.abort();
        } else {
          sendWsError(
            404,
            'no_active_response',
            'No active response.create to cancel',
            typeof parsed.event_id === 'string' ? parsed.event_id : undefined,
          );
        }
        return;
      }

      sendWsError(
        400,
        ERROR_CODE_INVALID_REQUEST,
        `Unsupported Responses WebSocket client event type: ${parsed.type}`,
        typeof parsed.event_id === 'string' ? parsed.event_id : undefined,
      );
    });

    clientWs.on('close', () => {
      if (activeTurnAbort !== null) {
        activeTurnAbort.abort();
      }
      unregister();
    });
    clientWs.on('error', () => {
      if (activeTurnAbort !== null) {
        activeTurnAbort.abort();
      }
      unregister();
    });
  }

  private async checkInternalTurnRateLimit(
    upgradeReq: http.IncomingMessage,
    clientIp: string,
  ): Promise<boolean> {
    if (!this.deps.rateLimiters) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const fakeReq = {
        ip: clientIp,
        headers: upgradeReq.headers,
        path: '/v1/responses',
        originalUrl: '/v1/responses',
        method: 'POST',
        header(name: string) {
          const v = upgradeReq.headers[name.toLowerCase()];
          return Array.isArray(v) ? v.join(', ') : v;
        },
      } as unknown as Request;

      const fakeRes = {
        statusCode: 200,
        setHeader() {
          return this;
        },
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json() {
          resolve(false);
          return this;
        },
        send() {
          resolve(false);
          return this;
        },
      };

      try {
        this.deps.rateLimiters!.globalApi(
          fakeReq,
          fakeRes as unknown as Parameters<RateLimiterSuite['globalApi']>[1],
          () => resolve(true),
        );
      } catch {
        resolve(true);
      }
    });
  }

  private async forwardUpstreamResponsesToWsClient(
    upstreamResp: globalThis.Response,
    clientWs: WebSocket,
    info: RelayInfo,
    acc: ResponsesUsageAccumulator,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const ct = (upstreamResp.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.includes('text/event-stream') || !upstreamResp.body) {
      const rawText = await upstreamResp.text();
      info.setFirstResponseTime();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return;
      }
      if (isPlainRecord(parsed)) {
        const ev = parsed.type
          ? (parsed as unknown as ResponsesStreamEvent)
          : ({
              type: 'response.completed',
              response: parsed,
            } as unknown as ResponsesStreamEvent);
        acc.observe(ev);
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify(ev));
        }
      }
      return;
    }

    const reader = upstreamResp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (!abortSignal.aborted) {
        const {done, value} = await reader.read();
        if (done) {
          break;
        }
        info.setFirstResponseTime();
        buffer += decoder.decode(value, {stream: true});

        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          nlIdx = buffer.indexOf('\n');

          if (!line.startsWith('data:')) {
            continue;
          }
          const dataStr = line.slice(5).trim();
          if (dataStr === '' || dataStr === '[DONE]') {
            continue;
          }
          try {
            const parsedFrame = JSON.parse(dataStr) as unknown;
            if (isPlainRecord(parsedFrame)) {
              acc.observe(parsedFrame as unknown as ResponsesStreamEvent);
            }
          } catch {
            // Forward non-JSON data line verbatim
          }
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(dataStr);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async settleWsTurnConsumption(
    info: RelayInfo,
    channelId: number,
    usage: Usage,
  ): Promise<void> {
    const summary = calculateTextQuotaSummary({
      billingModelName: info.getBillingModelName(),
      priceData: info.priceData,
      tieredSnapshot: info.tieredSnapshot,
      usage,
      estimatePromptTokens: info.getEstimatePromptTokens(),
      finalRequestRelayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
      channelType: info.channelMeta?.channelType ?? 0,
      isResponsesMode: true,
      builtInToolCounts: info.builtInToolCounts,
      optionCenter: this.deps.optionCenter,
      onSysError: (line) => this.deps.onLog?.(`[SYS_ERR] ${line}`),
      onWarn: (msg) =>
        this.deps.onLog?.(`[WARN] [request_id=${info.requestId}] ${msg}`),
    });

    info.noteQuotaClamp(summary.firstClamp);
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
      modelRatio: summary.modelRatio,
      groupRatio: summary.groupRatio,
      completionRatio: summary.completionRatio,
      cacheTokens: summary.cacheTokens,
      cacheRatio: summary.cacheRatio,
      modelPrice: summary.modelPrice,
      userGroupRatio,
      quotaSummary: summary,
    });
  }
}
