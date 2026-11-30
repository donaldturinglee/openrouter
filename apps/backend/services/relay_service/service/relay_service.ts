import type {Request, Response} from 'express';
import {eq, sql} from 'drizzle-orm';
import {
  ERROR_CODE_CHANNEL_MODEL_MAPPED_ERROR,
  ERROR_CODE_CHANNEL_NO_AVAILABLE_KEY,
  ERROR_CODE_GET_CHANNEL_FAILED,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_EMBEDDING,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_RERANK,
  extractEmbeddingTokenCountMeta,
  extractOpenAITokenCountMeta,
  extractRerankTokenCountMeta,
  serializeOpenAIRequest,
  type EmbeddingRequest,
  type GeneralOpenAIRequest,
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
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  channels,
} from '../../channel_service/domain/channel.js';
import {findChannelById} from '../../channel_service/repository/channel_repository.js';
import type {ChannelCacheManager} from '../../channel_service/service/channel_cache_service.js';
import {
  ChannelConstraints,
  selectChannelForRequest,
  type ChannelAffinityResolver,
} from '../../channel_service/service/channel_select_service.js';
import {
  DEFAULT_MODEL_PRICE,
  DEFAULT_MODEL_RATIO,
  formatMatchingModelName,
  resolveCompletionRatioInfo,
} from '../../system_service/service/default_ratios.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {tokens} from '../../token_service/domain/token.js';
import type {TokenCacheManager} from '../../token_service/service/token_cache_service.js';
import {users} from '../../user_service/domain/user.js';
import type {AuthCacheManager} from '../../user_service/service/auth_cache_service.js';
import {
  RelayMode,
  path2RelayMode,
  type RelayModeValue,
} from '../domain/relay_mode.js';
import type {LogService} from './log_service.js';
import {
  EarlyStreamKeepAlive,
  OpenAIAdaptor,
  applyParamOverride,
  parseUpstreamRelayError,
} from './openai_adaptor.js';
import {RelayInfo, type ChannelAdaptor} from './relay_info.js';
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

const MAX_INT32 = 2_147_483_647;
const MAX_BOUNDED_REQUEST_TOKENS = Math.floor(MAX_INT32 / 2);

/** Rounds half away from zero (`Math.round` is forbidden per Cross-Phase Rule 2). */
function roundHalfAwayFromZeroClampedInt32(value: number): number {
  if (!Number.isFinite(value) || value === 0) {
    return 0;
  }
  const rounded = value > 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
  return Math.max(-2_147_483_648, Math.min(MAX_INT32, rounded));
}

function parseJsonOptionRecord(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // Ignore malformed option map
  }
  return {};
}

export interface RelayServiceDeps {
  readonly db: DatabaseClient;
  readonly config: AppConfig;
  readonly optionCenter: OptionCenter;
  readonly channelCache: ChannelCacheManager;
  readonly tokenCache: TokenCacheManager;
  readonly authCache: AuthCacheManager;
  readonly logService: LogService;
  readonly affinityResolver?: ChannelAffinityResolver;
  readonly fetchFn?: typeof fetch;
  readonly onLog?: (line: string) => void;
}

interface ParsedProtocolPayload {
  readonly relayFormat: RelayFormat;
  readonly relayMode: RelayModeValue;
  readonly isStream: boolean;
  readonly reasoningEffort: string;
  readonly tokenCountMeta: TokenCountMeta;
  readonly buildAttemptBody: (
    req: Request,
    adaptor: ChannelAdaptor,
    info: RelayInfo,
    rawBodyBytes: Buffer,
  ) => Uint8Array | string;
}

function parseAndValidateProtocolPayload(
  rawBytes: Buffer,
  relayMode: RelayModeValue,
  originModelName: string,
): ParsedProtocolPayload {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBytes.toString('utf8'));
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

  if (relayMode === RelayMode.Embeddings) {
    const embReq = rawJson as EmbeddingRequest;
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
      relayMode,
      isStream: false,
      reasoningEffort: '',
      tokenCountMeta: extractEmbeddingTokenCountMeta(embReq),
      buildAttemptBody: (req, adaptor, info, raw) => {
        if (info.channelMeta?.channelSetting.pass_through_body_enabled) {
          return raw;
        }
        const converted = adaptor.convertEmbeddingRequest(
          req,
          info,
          embReq,
        ) as Record<string, unknown>;
        applyParamOverride(
          converted,
          info.channelMeta?.paramOverride ?? null,
          undefined,
        );
        return JSON.stringify(converted);
      },
    };
  }

  if (relayMode === RelayMode.Rerank) {
    const rerankReq = rawJson as RerankRequest;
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
      relayMode,
      isStream: false,
      reasoningEffort: '',
      tokenCountMeta: extractRerankTokenCountMeta(rerankReq),
      buildAttemptBody: (req, adaptor, info, raw) => {
        if (info.channelMeta?.channelSetting.pass_through_body_enabled) {
          return raw;
        }
        const converted = adaptor.convertRerankRequest(
          req,
          relayMode,
          rerankReq,
        ) as Record<string, unknown>;
        converted.model = info.getUpstreamModelName();
        applyParamOverride(
          converted,
          info.channelMeta?.paramOverride ?? null,
          undefined,
        );
        return JSON.stringify(converted);
      },
    };
  }

  // OpenAI text path: Chat Completions, Legacy Completions, Moderations
  const oaiReq = rawJson as GeneralOpenAIRequest;
  oaiReq.model = originModelName || oaiReq.model;

  if (relayMode === RelayMode.ChatCompletions) {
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
  } else if (relayMode === RelayMode.Completions) {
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
  } else if (relayMode === RelayMode.Moderations) {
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

  // Bound request token multipliers (`ROADMAP.md` Cross-Phase Rule 2)
  for (const fieldName of [
    'max_tokens',
    'max_completion_tokens',
    'min_tokens',
  ] as const) {
    const val = oaiReq[fieldName];
    if (val !== undefined && val !== null) {
      if (
        typeof val !== 'number' ||
        !Number.isFinite(val) ||
        val < 0 ||
        val > MAX_BOUNDED_REQUEST_TOKENS
      ) {
        throw new NewApiError(
          `${fieldName} must be between 0 and ${MAX_BOUNDED_REQUEST_TOKENS}`,
          {
            statusCode: 400,
            errorType: 'invalid_request_error',
            errorCode: ERROR_CODE_INVALID_REQUEST,
            skipRetry: true,
            localError: true,
          },
        );
      }
    }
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

  return {
    relayFormat: RELAY_FORMAT_OPENAI,
    relayMode,
    isStream: Boolean(oaiReq.stream),
    reasoningEffort:
      typeof oaiReq.reasoning_effort === 'string'
        ? oaiReq.reasoning_effort
        : '',
    tokenCountMeta: extractOpenAITokenCountMeta(oaiReq),
    buildAttemptBody: (req, adaptor, info, raw) => {
      if (info.channelMeta?.channelSetting.pass_through_body_enabled) {
        return raw;
      }
      const converted = adaptor.convertOpenAIRequest(
        req,
        info,
        oaiReq,
      ) as GeneralOpenAIRequest;
      applyParamOverride(
        converted as Record<string, unknown>,
        info.channelMeta?.paramOverride ?? null,
        undefined,
      );
      return serializeOpenAIRequest(converted);
    },
  };
}

/**
 * Core Phase 3 OpenAI-compatible sync + SSE streaming relay service
 * (`new-api/controller/relay.go`, `controller/playground.go`, `service/relay_error.go`, `service/channel.go`).
 */
export class RelayService {
  constructor(private readonly deps: RelayServiceDeps) {}

  private createAdaptorForChannel(_channelType: number): ChannelAdaptor {
    return new OpenAIAdaptor({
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
    });
  }

  private computeBasicQuota(
    modelName: string,
    usingGroup: string,
    usage: Usage,
  ): {
    quota: number;
    modelRatio: number;
    groupRatio: number;
    completionRatio: number;
    modelPrice: number;
  } {
    const quotaPerUnit = Math.max(
      1,
      this.deps.optionCenter.getInt('QuotaPerUnit', 500_000),
    );
    const groupRatios = parseJsonOptionRecord(
      this.deps.optionCenter.get('GroupRatio'),
    );
    const groupRatio = groupRatios[usingGroup] ?? 1;

    const customPrices = parseJsonOptionRecord(
      this.deps.optionCenter.get('ModelPrice'),
    );
    const matchName = formatMatchingModelName(modelName);
    const fixedPrice =
      customPrices[modelName] ??
      customPrices[matchName] ??
      DEFAULT_MODEL_PRICE[modelName] ??
      DEFAULT_MODEL_PRICE[matchName];

    if (fixedPrice !== undefined && fixedPrice >= 0) {
      const quota = roundHalfAwayFromZeroClampedInt32(
        fixedPrice * quotaPerUnit * groupRatio,
      );
      return {
        quota: Math.max(0, quota),
        modelRatio: 1,
        groupRatio,
        completionRatio: 1,
        modelPrice: fixedPrice,
      };
    }

    const customRatios = parseJsonOptionRecord(
      this.deps.optionCenter.get('ModelRatio'),
    );
    const modelRatio =
      customRatios[modelName] ??
      customRatios[matchName] ??
      DEFAULT_MODEL_RATIO[modelName] ??
      DEFAULT_MODEL_RATIO[matchName] ??
      1;

    const customCompRatios = parseJsonOptionRecord(
      this.deps.optionCenter.get('CompletionRatio'),
    );
    const compInfo = resolveCompletionRatioInfo(
      modelName,
      customCompRatios[modelName] ?? customCompRatios[matchName],
    );
    const completionRatio = compInfo.ratio;

    const weightedTokens =
      usage.prompt_tokens + usage.completion_tokens * completionRatio;
    const rawQuota =
      (weightedTokens / 500_000) * quotaPerUnit * modelRatio * groupRatio;
    let quota = roundHalfAwayFromZeroClampedInt32(rawQuota);
    if (
      quota === 0 &&
      modelRatio > 0 &&
      groupRatio > 0 &&
      (usage.prompt_tokens > 0 || usage.completion_tokens > 0)
    ) {
      quota = 1;
    }

    return {
      quota: Math.max(0, quota),
      modelRatio,
      groupRatio,
      completionRatio,
      modelPrice: -1,
    };
  }

  private async settleRelayConsumption(
    info: RelayInfo,
    channelId: number,
    usage: Usage,
    upstreamRequestId: string | undefined,
  ): Promise<void> {
    const pricing = this.computeBasicQuota(
      info.originModelName,
      info.usingGroup,
      usage,
    );
    const quotaDelta = pricing.quota;

    if (quotaDelta > 0) {
      await this.deps.db
        .update(users)
        .set({
          quota: sql`GREATEST(0, ${users.quota} - ${quotaDelta})`,
          usedQuota: sql`${users.usedQuota} + ${quotaDelta}`,
          requestCount: sql`${users.requestCount} + 1`,
        })
        .where(eq(users.id, info.userId));

      await this.deps.db
        .update(channels)
        .set({
          usedQuota: sql`${channels.usedQuota} + ${quotaDelta}`,
        })
        .where(eq(channels.id, channelId));

      if (!info.isPlayground && info.tokenId > 0) {
        const nowSec = Math.floor(Date.now() / 1000);
        if (info.tokenUnlimited) {
          await this.deps.db
            .update(tokens)
            .set({
              usedQuota: sql`${tokens.usedQuota} + ${quotaDelta}`,
              accessedTime: nowSec,
            })
            .where(eq(tokens.id, info.tokenId));
        } else {
          await this.deps.db
            .update(tokens)
            .set({
              remainQuota: sql`GREATEST(0, ${tokens.remainQuota} - ${quotaDelta})`,
              usedQuota: sql`${tokens.usedQuota} + ${quotaDelta}`,
              accessedTime: nowSec,
            })
            .where(eq(tokens.id, info.tokenId));
        }
        if (info.tokenKey) {
          await this.deps.tokenCache
            .applyTokenQuotaDelta(
              info.tokenKey,
              info.tokenUnlimited ? 0 : -quotaDelta,
              quotaDelta,
              nowSec,
            )
            .catch(() => undefined);
        }
      }
    } else {
      await this.deps.db
        .update(users)
        .set({
          requestCount: sql`${users.requestCount} + 1`,
        })
        .where(eq(users.id, info.userId));
    }

    const useTimeSeconds = Math.floor((Date.now() - info.startTimeMs) / 1000);
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;

    await this.deps.logService.recordConsumeLog({
      info,
      channelId,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      quota: quotaDelta,
      useTimeSeconds,
      upstreamRequestId,
      modelRatio: pricing.modelRatio,
      groupRatio: pricing.groupRatio,
      completionRatio: pricing.completionRatio,
      cacheTokens: cachedTokens,
      modelPrice: pricing.modelPrice,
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
      void this.deps.channelCache
        .updateChannelOrKeyStatus({
          channelId: selected.channelId,
          usingKey: selected.isMultiKey ? selected.apiKey : '',
          status: CHANNEL_STATUS_AUTO_DISABLED,
          reason: maskedReason,
        })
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

  /** Executes the full OpenAI-compatible sync/SSE relay request with immediate retry loop. */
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
      parsedProtocol = parseAndValidateProtocolPayload(
        rawBodyBytes,
        relayMode,
        initialChannel.originModelName,
      );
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
    info.reasoningEffort = parsedProtocol.reasoningEffort;

    try {
      info.estimatePromptTokens = await estimateRequestToken(
        {
          model: info.originModelName,
          relayFormat: info.relayFormat,
          relayMode: info.relayMode,
          isStream: info.isStream,
          meta: parsedProtocol.tokenCountMeta,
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
      sendOpenAiError(res, 400, msg, ERROR_CODE_INVALID_REQUEST);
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
    // Safety cap against infinite `channel:*` retry loops if every channel has broken config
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

      if (!isFirstAttempt) {
        // Reselect channel on retry (`controller/relay.go:getChannel`)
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

      info.initChannelMeta(currentSelected);
      const adaptor = this.createAdaptorForChannel(currentSelected.channelType);
      adaptor.init(info);

      let attemptError: NewApiError | null = null;
      let attemptUsage: Usage | null = null;

      try {
        // Validate raw override JSON syntax before sending (`channel:param_override_invalid` / `channel:header_override_invalid`)
        if (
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

        const outboundBody = parsedProtocol.buildAttemptBody(
          req,
          adaptor,
          info,
          rawBodyBytes,
        );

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
          // 3. 2xx upstream response -> sync JSON or SSE `StreamScannerHandler`
          const respResult = await adaptor.doResponse(
            req,
            res,
            upstreamResp,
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
        attemptError =
          err instanceof NewApiError
            ? err
            : new NewApiError(
                err instanceof Error ? err.message : String(err),
                {statusCode: 500},
              );
      }

      if (!attemptError) {
        if (info.earlyKeepAlive) {
          await info.earlyKeepAlive.stop();
          info.earlyKeepAlive = null;
        }
        info.lastError = null;
        if (attemptUsage) {
          await this.settleRelayConsumption(
            info,
            currentSelected.channelId,
            attemptUsage,
            getRequestContext(req).upstreamRequestId,
          );
        }
        await this.maybeAutoEnableChannel(
          currentSelected.channelId,
          currentSelected.isMultiKey ? currentSelected.apiKey : '',
          observedStatusBefore,
        );
        return;
      }

      lastError = attemptError;
      info.lastError = attemptError;
      this.processChannelFailure(
        info,
        currentSelected,
        attemptError,
        getRequestContext(req).upstreamRequestId,
      );

      // Once response bytes were already sent to the client (mid-stream failure), never retry on another channel!
      if (info.hasSentResponse() || res.writableEnded) {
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

    const finalErr =
      lastError ??
      new NewApiError('Relay request failed', {
        statusCode: 500,
      });
    const maskedMessage = finalErr.maskSensitiveError([
      currentSelected.apiKey,
      currentSelected.baseUrl,
    ]);
    const finalMessageWithReqId = ctx.requestId
      ? `${maskedMessage} (request id: ${ctx.requestId})`
      : maskedMessage;

    if (hasSseHeadersCommitted(res)) {
      await writeRelayStreamError(res, {
        message: finalMessageWithReqId,
        type: finalErr.errorType || 'new_api_error',
        param: finalErr.param || '',
        code: finalErr.errorCode || '',
      });
      return;
    }

    if (!res.headersSent) {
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
