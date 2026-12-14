import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {
  ChannelType,
  resolveChannelBaseUrl,
  type ChannelOtherSettingsJson,
  type ChannelSettingsJson,
} from '../../services/channel_service/domain/channel.js';
import type {
  CachedChannelEntry,
  ChannelCacheManager,
} from '../../services/channel_service/service/channel_cache_service.js';
import type {ChannelAffinityService} from '../../services/channel_service/service/channel_affinity_service.js';
import {
  ChannelConstraints,
  RetryParam,
  getUserUsableGroups,
  resolveChainedModelMapping,
  selectChannelForRequest,
  tokenModelLimitAllows,
  type ChannelAffinityResolver,
} from '../../services/channel_service/service/channel_select_service.js';
import type {OptionCenter} from '../../services/system_service/service/option_service.js';
import {sendOpenAiError} from '../security/token_auth_middleware.js';
import {
  getOrLoadRequestBodyStorage,
  readBodyJsonFields,
} from './body_storage.js';
import {
  extractMultipartBoundary,
  getFirstMultipartField,
  parseMultipartFormData,
} from './multipart.js';
import {getRequestContext, updateRequestContext} from './request_context.js';

/** Selected channel + key + mapped upstream model state attached to `RequestContextState.selectedChannel`. */
export interface SelectedChannelState {
  readonly channelId: number;
  readonly channelName: string;
  readonly channelType: number;
  readonly channelCreatedTime: number;
  readonly selectedGroup: string;
  readonly originModelName: string;
  readonly upstreamModelName: string;
  readonly isModelMapped: boolean;
  readonly apiKey: string;
  readonly isMultiKey: boolean;
  readonly multiKeyIndex: number;
  readonly baseUrl: string;
  readonly organization?: string;
  readonly autoBan: boolean;
  readonly modelMappingRaw: string;
  readonly statusCodeMappingRaw: string;
  readonly paramOverrideRaw: string;
  readonly headerOverrideRaw: string;
  readonly setting: ChannelSettingsJson;
  readonly otherSettings: ChannelOtherSettingsJson;
  readonly other: string;
  readonly apiVersion?: string;
  readonly region?: string;
  readonly plugin?: string;
  readonly botId?: string;
  readonly retryParam: RetryParam;
}

/** Extracts the Gemini model ID from `/v1beta/models/<model>:generateContent` or `/v1/models/<model>:...`. */
export function extractModelNameFromGeminiPath(pathname: string): string {
  const prefix = '/models/';
  const idx = pathname.indexOf(prefix);
  if (idx === -1) {
    return '';
  }
  const start = idx + prefix.length;
  if (start >= pathname.length) {
    return '';
  }
  const rest = pathname.slice(start);
  const colonIdx = rest.indexOf(':');
  return colonIdx === -1 ? rest : rest.slice(0, colonIdx);
}

async function parseModelAndGroupFromBody(
  req: Request,
  optionCenter: OptionCenter,
): Promise<{model: string; group: string}> {
  const contentType = (req.header('Content-Type') ?? '').toLowerCase();
  const storage = await getOrLoadRequestBodyStorage(req, {
    diskCacheEnabled: optionCenter.getBool(
      'performance_setting.disk_cache_enabled',
      false,
    ),
    diskCacheThresholdMb: optionCenter.getInt(
      'performance_setting.disk_cache_threshold_mb',
      10,
    ),
    diskCacheMaxSizeMb: optionCenter.getInt(
      'performance_setting.disk_cache_max_size_mb',
      1024,
    ),
    diskCachePath: optionCenter.get('performance_setting.disk_cache_path'),
  });

  if (
    contentType.startsWith('application/json') ||
    contentType === '' ||
    contentType.includes('+json')
  ) {
    const fields = await readBodyJsonFields(storage, ['model', 'group'], {
      checkDuplicateModelKey: true,
    });
    if (
      fields.model !== undefined &&
      fields.model !== null &&
      typeof fields.model !== 'string'
    ) {
      throw new Error('field model must be a string');
    }
    if (
      fields.group !== undefined &&
      fields.group !== null &&
      typeof fields.group !== 'string'
    ) {
      throw new Error('field group must be a string');
    }
    return {
      model: typeof fields.model === 'string' ? fields.model : '',
      group: typeof fields.group === 'string' ? fields.group : '',
    };
  }

  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    const raw = (await storage.bytes()).toString('utf8');
    const params = new URLSearchParams(raw);
    return {
      model: params.get('model') ?? '',
      group: params.get('group') ?? '',
    };
  }

  if (extractMultipartBoundary(contentType) !== null) {
    const rawBytes = await storage.bytes();
    const form = parseMultipartFormData(
      rawBytes,
      req.header('Content-Type') ?? '',
    );
    return {
      model: (getFirstMultipartField(form, 'model') ?? '').trim(),
      group: (getFirstMultipartField(form, 'group') ?? '').trim(),
    };
  }

  return {model: '', group: ''};
}

async function resolveModelRequest(
  req: Request,
  optionCenter: OptionCenter,
): Promise<{model: string; group: string; shouldSelectChannel: boolean}> {
  const pathname = req.originalUrl.split('?')[0] || req.path;
  let model = '';
  let group = '';
  let shouldSelectChannel = true;

  if (pathname.includes('/mj/')) {
    if (
      pathname.endsWith('/fetch') ||
      pathname.includes('/list-by-condition') ||
      pathname.endsWith('/notify') ||
      pathname.endsWith('/image-seed')
    ) {
      shouldSelectChannel = false;
    } else {
      model = 'midjourney';
    }
  } else if (pathname.includes('/v1/videos/') && pathname.endsWith('/remix')) {
    shouldSelectChannel = false;
  } else if (
    (pathname.includes('/v1/videos') ||
      pathname.includes('/v1/video/generations')) &&
    req.method === 'GET'
  ) {
    shouldSelectChannel = false;
  } else if (
    pathname.startsWith('/v1beta/models/') ||
    pathname.startsWith('/v1/models/')
  ) {
    model = extractModelNameFromGeminiPath(pathname);
  } else if (req.method !== 'GET') {
    const parsed = await parseModelAndGroupFromBody(req, optionCenter);
    model = parsed.model;
    group = parsed.group;
  }

  if (pathname.startsWith('/v1/realtime')) {
    model = typeof req.query.model === 'string' ? req.query.model : model;
  }
  if (pathname.startsWith('/v1/moderations') && model === '') {
    model = 'text-moderation-stable';
  }
  if (
    pathname.startsWith('/v1/engines/') &&
    pathname.endsWith('/embeddings') &&
    model === ''
  ) {
    const engineMatch = /^\/v1\/engines\/([^/]+)\/embeddings$/.exec(pathname);
    if (engineMatch?.[1]) {
      model = decodeURIComponent(engineMatch[1]);
    }
  }
  if (pathname.startsWith('/v1/tools/search')) {
    model = 'deepseek-search';
  } else if (pathname.startsWith('/v1/tools/fetch')) {
    model = 'deepseek-fetch';
  }
  if (pathname.startsWith('/v1/images/generations') && model === '') {
    model = 'dall-e';
  }
  if (pathname.startsWith('/v1/audio/speech') && model === '') {
    model = 'tts-1';
  } else if (
    (pathname.startsWith('/v1/audio/translations') ||
      pathname.startsWith('/v1/audio/transcriptions')) &&
    model === ''
  ) {
    model = 'whisper-1';
  }
  if (pathname.startsWith('/pg/chat/completions') && model === '') {
    const parsed = await parseModelAndGroupFromBody(req, optionCenter);
    model = parsed.model;
    group = parsed.group;
  }

  return {model, group, shouldSelectChannel};
}

/**
 * Populates `SelectedChannelState` for a chosen `CachedChannelEntry`, rotating multi-key credentials
 * and resolving chained `model_mapping` (with cycle detection).
 */
export async function setupContextForSelectedChannel(params: {
  channelCache: ChannelCacheManager;
  channel: CachedChannelEntry;
  originModelName: string;
  selectedGroup: string;
  retryParam: RetryParam;
}): Promise<SelectedChannelState> {
  const {channelCache, channel, originModelName, selectedGroup, retryParam} =
    params;

  const keySelection = await channelCache.selectNextEnabledKey(channel);
  const mapped = resolveChainedModelMapping(
    originModelName,
    channel.row.modelMapping,
  );

  let apiVersion: string | undefined;
  let region: string | undefined;
  let plugin: string | undefined;
  let botId: string | undefined;

  switch (channel.row.type) {
    case ChannelType.Azure:
    case ChannelType.Xunfei:
    case ChannelType.Gemini:
    case ChannelType.Cloudflare:
    case ChannelType.MokaAI:
      apiVersion = channel.row.other;
      break;
    case ChannelType.VertexAi:
      region = channel.row.other;
      break;
    case ChannelType.Ali:
      plugin = channel.row.other;
      break;
    case ChannelType.Coze:
      botId = channel.row.other;
      break;
    default:
      break;
  }

  return {
    channelId: channel.row.id,
    channelName: channel.row.name,
    channelType: channel.row.type,
    channelCreatedTime: channel.row.createdTime,
    selectedGroup,
    originModelName,
    upstreamModelName: mapped.upstreamModelName,
    isModelMapped: mapped.isModelMapped,
    apiKey: keySelection.key,
    isMultiKey: keySelection.isMultiKey,
    multiKeyIndex: keySelection.index,
    baseUrl: resolveChannelBaseUrl(channel.row),
    organization: channel.row.openaiOrganization || undefined,
    autoBan: (channel.row.autoBan ?? 1) === 1,
    modelMappingRaw: channel.row.modelMapping ?? '',
    statusCodeMappingRaw: channel.row.statusCodeMapping ?? '',
    paramOverrideRaw: channel.row.paramOverride ?? '',
    headerOverrideRaw: channel.row.headerOverride ?? '',
    setting: channel.parsedSetting,
    otherSettings: channel.parsedOtherSettings,
    other: channel.row.other,
    apiVersion,
    region,
    plugin,
    botId,
    retryParam,
  };
}

/** Dependencies for `createDistributeMiddleware`. */
export interface DistributeMiddlewareDeps {
  channelCache: ChannelCacheManager;
  optionCenter: OptionCenter;
  affinityResolver?: ChannelAffinityResolver;
  affinityService?: ChannelAffinityService;
  onWarnLog?: (message: string) => void;
}

/**
 * Relay `Distribute` middleware (`new-api/middleware/distributor.go`):
 * parses the target model (rejecting duplicate top-level `"model"` keys), enforces the token's model allowlist
 * unless a channel is pinned, runs `selectChannelForRequest`, and prepares `SelectedChannelState`.
 */
export function createDistributeMiddleware(
  deps: DistributeMiddlewareDeps,
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const ctx = getRequestContext(req);
      const relayAuth = ctx.relayAuth;
      if (!relayAuth) {
        sendOpenAiError(res, 401, 'Invalid token');
        return;
      }

      const fullPath = req.originalUrl.split('?')[0] || req.path;
      const constraints = relayAuth.constraints ?? new ChannelConstraints();
      constraints.addFilter({
        kind: 'request_path',
        requestPath: fullPath,
      });
      constraints.addFilter({
        kind: 'task_plugin_identity',
        taskPluginKey: ctx.expectedTaskPluginKey ?? '',
        requestPath: fullPath,
      });

      let modelRequest: {
        model: string;
        group: string;
        shouldSelectChannel: boolean;
      };
      try {
        modelRequest = await resolveModelRequest(req, deps.optionCenter);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Invalid request payload';
        sendOpenAiError(res, 400, `Invalid request: ${msg}`, 'invalid_request');
        return;
      }

      const pinned = constraints.resolvedPin().found;
      if (!pinned) {
        if (relayAuth.tokenModelLimitsEnabled) {
          const limits = relayAuth.tokenModelLimits;
          if (Object.keys(limits).length === 0) {
            sendOpenAiError(res, 403, 'This token has no access to any model');
            return;
          }
          if (!tokenModelLimitAllows(limits, modelRequest.model)) {
            sendOpenAiError(
              res,
              403,
              `This token has no access to model ${modelRequest.model}`,
            );
            return;
          }
        }

        if (modelRequest.shouldSelectChannel) {
          if (!modelRequest.model) {
            sendOpenAiError(res, 400, 'Model name is required');
            return;
          }
          if (
            fullPath.startsWith('/pg/chat/completions') &&
            modelRequest.group !== ''
          ) {
            const usable = getUserUsableGroups(
              deps.optionCenter,
              relayAuth.usingGroup,
            );
            if (
              !Object.prototype.hasOwnProperty.call(
                usable,
                modelRequest.group,
              ) &&
              modelRequest.group !== relayAuth.usingGroup
            ) {
              sendOpenAiError(res, 403, 'No permission to use this group');
              return;
            }
            relayAuth.usingGroup = modelRequest.group;
          }
        }
      }

      const retryParam = new RetryParam({
        tokenGroup: relayAuth.usingGroup,
        userGroup: relayAuth.user.group || 'default',
        modelName: modelRequest.model,
        requestPath: fullPath,
        retry: 0,
        tokenAutoGroups: relayAuth.tokenAutoGroups,
        tokenCrossGroupRetry: relayAuth.tokenCrossGroupRetry,
      });

      if (pinned || modelRequest.shouldSelectChannel) {
        let affinitySession = ctx.affinitySession;
        if (!pinned && deps.affinityService) {
          let parsedJsonBody: unknown;
          const ct = (req.header('Content-Type') ?? '').toLowerCase();
          if (ct.includes('json') || ct === '') {
            try {
              const st = await getOrLoadRequestBodyStorage(req, {
                diskCacheEnabled: false,
                diskCacheThresholdMb: 10,
                diskCacheMaxSizeMb: 1024,
                diskCachePath: '',
              });
              const rawStr = (await st.bytes()).toString('utf8').trim();
              if (rawStr.startsWith('{')) {
                parsedJsonBody = JSON.parse(rawStr) as unknown;
              }
            } catch {
              parsedJsonBody = undefined;
            }
          }
          const flatHeaders: Record<string, string | undefined> = {};
          for (const [hk, hv] of Object.entries(req.headers)) {
            if (typeof hv === 'string') flatHeaders[hk] = hv;
            else if (Array.isArray(hv) && hv[0]) flatHeaders[hk] = hv[0];
          }
          affinitySession = await deps.affinityService.evaluateRequestAffinity({
            modelName: modelRequest.model,
            requestPath: fullPath,
            usingGroup: relayAuth.usingGroup,
            headers: flatHeaders,
            parsedBody: parsedJsonBody,
            contextInts: {
              user_id: relayAuth.user.id,
              token_id: relayAuth.token.id,
            },
            contextStrings: {
              using_group: relayAuth.usingGroup,
              user_group: relayAuth.user.group,
              username: relayAuth.user.username,
              client_ip: ctx.clientIp,
              request_id: ctx.requestId,
              token_name: relayAuth.token.name,
            },
          });
          updateRequestContext(req, {affinitySession});
        }

        const runSelect = () =>
          selectChannelForRequest({
            channelCache: deps.channelCache,
            optionCenter: deps.optionCenter,
            constraints,
            modelName: modelRequest.model,
            retryParam,
            affinityResolver: deps.affinityResolver ?? deps.affinityService,
            onWarnLog: deps.onWarnLog,
          });
        const selection =
          affinitySession && deps.affinityService
            ? await deps.affinityService.runWithSessionContext(
                affinitySession,
                runSelect,
              )
            : await runSelect();
        if (!selection.ok) {
          sendOpenAiError(
            res,
            selection.error.statusCode,
            selection.error.message,
            selection.error.code,
          );
          return;
        }

        try {
          const selectedState = await setupContextForSelectedChannel({
            channelCache: deps.channelCache,
            channel: selection.channel,
            originModelName: modelRequest.model,
            selectedGroup: selection.selectedGroup || relayAuth.usingGroup,
            retryParam,
          });
          updateRequestContext(req, {selectedChannel: selectedState});
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Failed to initialize channel';
          const status = msg === 'model_mapping_contains_cycle' ? 500 : 503;
          sendOpenAiError(res, status, msg, msg);
          return;
        }
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
