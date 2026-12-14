import type {Request, Response} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  applyReasoningToClaude,
  convertRequest,
  createClaudeRequest,
  createClaudeResponse,
  fromClaude,
  isPlainRecord,
  mergeClaudeUsageNonZero,
  usageFromClaudeAPIUsage,
  type ClaudeRequest,
  type ClaudeResponse,
  type ClaudeUsage,
  type GeneralOpenAIRequest,
} from '@openrouter/relaykit';

import {
  getClaudeDefaultMaxTokens,
  writeClaudeModelHeaders,
} from '../../system_service/service/model_settings.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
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

export const CLAUDE_MODEL_LIST = [
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-5',
  'claude-opus-4-5-20251101',
  'claude-opus-4-5',
  'claude-haiku-4-5-20251001',
  'claude-haiku-4-5',
  'claude-sonnet-4-20250514',
  'claude-opus-4-20250514',
  'claude-3-7-sonnet-20250219',
  'claude-3-5-sonnet-20241022',
  'claude-3-5-haiku-20241022',
  'claude-3-opus-20240229',
  'claude-3-haiku-20240307',
] as const;

/**
 * Joins repeated incoming `anthropic-beta` headers with `,` and merges per-model
 * `claude.model_headers_settings` (`CommonClaudeHeadersOperation`).
 */
export function applyCommonClaudeHeaders(
  req: Request,
  headers: Headers,
  info: RelayInfo,
  optionCenter: OptionCenter,
): void {
  const rawBeta = req.headers['anthropic-beta'];
  const joinedBeta = Array.isArray(rawBeta)
    ? rawBeta
        .map((v) => v.trim())
        .filter((v) => v !== '')
        .join(', ')
    : typeof rawBeta === 'string'
      ? rawBeta.trim()
      : '';
  if (joinedBeta !== '') {
    headers.set('anthropic-beta', joinedBeta);
  }
  writeClaudeModelHeaders(optionCenter, info.originModelName, headers);
}

/** Records billable Anthropic `server_tool_use` counts on `info`. */
export function applyClaudeServerToolBilling(
  info: RelayInfo,
  claudeUsage: ClaudeUsage | undefined,
): void {
  const stu = claudeUsage?.server_tool_use;
  if (!stu) {
    return;
  }
  if (
    typeof stu.web_search_requests === 'number' &&
    stu.web_search_requests > 0
  ) {
    info.setBillableToolCount('web_search', stu.web_search_requests);
  }
  if (
    typeof stu.web_fetch_requests === 'number' &&
    stu.web_fetch_requests > 0
  ) {
    info.setBillableToolCount('web_fetch', stu.web_fetch_requests);
  }
  if (
    typeof stu.code_execution_requests === 'number' &&
    stu.code_execution_requests > 0
  ) {
    info.setBillableToolCount('code_execution', stu.code_execution_requests);
  }
  if (
    typeof stu.tool_search_requests === 'number' &&
    stu.tool_search_requests > 0
  ) {
    info.setBillableToolCount('tool_search', stu.tool_search_requests);
  }
}

/**
 * Anthropic Claude `ChannelAdaptor` (`ChannelType.Anthropic = 14`, `APITypeAnthropic = 1`).
 */
export class ClaudeAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.anthropic.com'
    ).replace(/\/+$/, '');
    const withPath = base.endsWith('/v1/messages')
      ? base
      : `${base}/v1/messages`;
    const wantBetaQuery =
      info.isClaudeBetaQuery ||
      Boolean(info.channelMeta?.channelOtherSettings.claude_beta_query);
    return wantBetaQuery ? `${withPath}?beta=true` : withPath;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    const apiKey = info.channelMeta?.apiKey ?? '';
    headers.set('x-api-key', apiKey);
    const clientVer = (req.header('anthropic-version') ?? '').trim();
    headers.set('anthropic-version', clientVer || '2023-06-01');
    applyCommonClaudeHeaders(req, headers, info, this.deps.optionCenter);
  }

  override convertClaudeRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): ClaudeRequest {
    const claudeReq = createClaudeRequest({
      ...(request as ClaudeRequest),
      model: info.getUpstreamModelName(),
    });
    if (!claudeReq.max_tokens || claudeReq.max_tokens <= 0) {
      claudeReq.max_tokens = getClaudeDefaultMaxTokens(
        this.deps.optionCenter,
        claudeReq.model,
      );
    }
    const reasoningState = info.reasoningState();
    if (reasoningState) {
      const extracted = fromClaude(claudeReq, reasoningState);
      applyReasoningToClaude(claudeReq, extracted.intent, info.convOptions());
    }
    return claudeReq;
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Promise<ClaudeRequest> {
    return convertRequest<ClaudeRequest>(
      info,
      RELAY_FORMAT_CLAUDE,
      request,
    ).then((r) => r.value);
  }

  override convertOpenAIResponsesRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<ClaudeRequest> {
    return convertRequest<ClaudeRequest>(
      info,
      RELAY_FORMAT_CLAUDE,
      request,
    ).then((r) => r.value);
  }

  override convertGeminiRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<ClaudeRequest> {
    return convertRequest<ClaudeRequest>(
      info,
      RELAY_FORMAT_CLAUDE,
      request,
    ).then((r) => r.value);
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
    const isUpstreamSse = ct.includes('text/event-stream') || info.isStream;

    if (isUpstreamSse) {
      let mergedClaudeUsage: ClaudeUsage | null = null;
      const skipUsagePatch = Boolean(
        info.channelMeta?.channelSetting.pass_through_body_enabled,
      );

      const resResult = await deliverConvertedSseStream({
        res,
        upstreamResp,
        info,
        upstreamFormat: RELAY_FORMAT_CLAUDE,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        maxBufferMb: this.deps.streamScannerMaxBufferMb,
        pingEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
        parseFrame: (dataStr, eventName) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            return null;
          }
          if (!isPlainRecord(parsed)) {
            return null;
          }
          if (!parsed.type && eventName) {
            parsed.type = eventName;
          }
          if (parsed.type === 'ping') {
            return null;
          }
          const ev = createClaudeResponse(parsed as unknown as ClaudeResponse);
          const u = ev.usage ?? ev.message?.usage;
          if (u) {
            mergedClaudeUsage = mergeClaudeUsageNonZero(mergedClaudeUsage, u);
            applyClaudeServerToolBilling(info, mergedClaudeUsage ?? undefined);
          }
          if (
            ev.type === 'message_delta' &&
            !skipUsagePatch &&
            mergedClaudeUsage
          ) {
            ev.usage = {...mergedClaudeUsage};
          }
          return ev;
        },
      });

      if (mergedClaudeUsage) {
        return {
          usage: usageFromClaudeAPIUsage(mergedClaudeUsage),
          error: resResult.error,
        };
      }
      return resResult;
    }

    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8'));
    } catch {
      return {
        usage: null,
        error: new NewApiError('invalid Claude upstream JSON response', {
          statusCode: 502,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
      };
    }
    const claudeResp = createClaudeResponse(parsed as ClaudeResponse);
    applyClaudeServerToolBilling(info, claudeResp.usage);
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      claudeResp,
      rawBytes,
      usageFromClaudeAPIUsage(claudeResp.usage),
    );
  }

  getModelList(): readonly string[] {
    return CLAUDE_MODEL_LIST;
  }

  getChannelName(): string {
    return 'claude';
  }
}
