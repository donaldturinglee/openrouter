import * as crypto from 'node:crypto';
import type {Request, Response} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_CHANNEL_INVALID_KEY,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  convertRequest,
  createOpenAIResponsesRequest,
  createOpenAIResponsesResponse,
  createOpenAITextResponse,
  createResponsesStreamEvent,
  isPlainRecord,
  parseDeepSeekV4ThinkingSuffix,
  usageFromChatUsage,
  usageFromResponsesUsage,
  type ClaudeRequest,
  type GeneralOpenAIRequest,
  type OpenAIResponsesCompactionResponse,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  type OpenAITextResponse,
  type ResponsesStreamEvent,
} from '@openrouter/relaykit';

import {captureUpstreamRequestId} from '../../../framework/web/request_context.js';
import {RelayMode} from '../domain/relay_mode.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {ResponsesUsageAccumulator} from '../service/responses_usage_accumulator.js';
import {
  hasSseHeadersCommitted,
  runStreamScannerHandler,
  setEventStreamHeaders,
  writeSseLine,
} from '../service/stream_scanner.js';
import {
  BaseChannelAdaptor,
  setupCommonApiHeaders,
  type AdaptorRuntimeDeps,
} from './base_adaptor.js';
import {ClaudeAdaptor} from './claude_adaptor.js';
import {
  deliverConvertedSseStream,
  deliverConvertedSyncResponse,
} from './stream_helpers.js';
import {count} from '@openrouter/tokenkit';

export const DEEPSEEK_MODEL_LIST = [
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
] as const;

export const CODEX_MODEL_LIST = [
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex-spark',
  'codex-auto-review',
] as const;

/** Shared helper handling native `/v1/responses` & `/v1/responses/compact` responses (`OaiResponsesHandler` / `OaiResponsesStreamHandler`). */
export async function handleOpenAIResponsesResponse(params: {
  res: Response;
  upstreamResp: globalThis.Response;
  info: RelayInfo;
  deps: AdaptorRuntimeDeps;
  normalizeSglangTimestamps?: boolean;
  onWebSearchActionBilling?: (actionType: string) => void;
}): Promise<DoResponseResult> {
  const {res, upstreamResp, info, deps} = params;
  captureUpstreamRequestId(res.req, upstreamResp.headers);

  // Compaction sync endpoint (`/v1/responses/compact`)
  if (info.relayMode === RelayMode.ResponsesCompact) {
    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    let parsed: OpenAIResponsesCompactionResponse;
    try {
      parsed = JSON.parse(
        Buffer.from(rawBytes).toString('utf8'),
      ) as OpenAIResponsesCompactionResponse;
    } catch {
      return {
        usage: null,
        error: new NewApiError('invalid responses compaction JSON', {
          statusCode: 502,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
      };
    }
    info.setFirstResponseTime();
    res
      .status(upstreamResp.status)
      .setHeader('Content-Type', 'application/json')
      .send(Buffer.from(rawBytes));
    return {
      usage: usageFromResponsesUsage(parsed.usage),
      error: null,
    };
  }

  // Alpha Search (`/v1/alpha/search`): raw passthrough + 1 `web_search_preview` call
  if (info.relayMode === RelayMode.AlphaSearch) {
    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    info.setFirstResponseTime();
    info.setBillableToolCount('web_search_preview', 1);
    res
      .status(upstreamResp.status)
      .setHeader(
        'Content-Type',
        upstreamResp.headers.get('Content-Type') || 'application/json',
      )
      .send(Buffer.from(rawBytes));
    return {
      usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
      error: null,
    };
  }

  const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
  const isUpstreamSse = ct.includes('text/event-stream');

  // If client format is NOT `openai_responses` (e.g. Chat/Claude -> Responses auto-upgrade),
  // convert sync or SSE stream (including `ResponsesBufferedAccumulator` when !info.isStream)!
  if (info.relayFormat !== RELAY_FORMAT_OPENAI_RESPONSES) {
    if (isUpstreamSse) {
      return deliverConvertedSseStream({
        res,
        upstreamResp,
        info,
        upstreamFormat: RELAY_FORMAT_OPENAI_RESPONSES,
        streamingTimeoutSeconds: deps.streamingTimeoutSeconds,
        maxBufferMb: deps.streamScannerMaxBufferMb,
        pingEnabled: deps.pingIntervalEnabled,
        pingIntervalSeconds: deps.pingIntervalSeconds,
        parseFrame: (dataStr, eventName) => {
          try {
            const ev = JSON.parse(dataStr) as ResponsesStreamEvent;
            if (!ev.type && eventName) {
              ev.type = eventName;
            }
            return createResponsesStreamEvent(ev);
          } catch {
            return null;
          }
        },
      });
    }
    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    const parsed = JSON.parse(
      Buffer.from(rawBytes).toString('utf8'),
    ) as OpenAIResponsesResponse;
    const respDto = createOpenAIResponsesResponse(parsed);
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      respDto,
      undefined,
      usageFromResponsesUsage(respDto.usage),
    );
  }

  // Native `openai_responses` client
  if (isUpstreamSse && info.isStream) {
    const usageAcc = new ResponsesUsageAccumulator(info, (m, txt) =>
      count(m, txt),
    );
    let currentEvent = '';

    await runStreamScannerHandler({
      res,
      upstreamBody: upstreamResp.body,
      info,
      streamingTimeoutSeconds: deps.streamingTimeoutSeconds,
      maxBufferMb: deps.streamScannerMaxBufferMb,
      pingEnabled: deps.pingIntervalEnabled && !info.disablePing,
      pingIntervalSeconds: deps.pingIntervalSeconds,
      abortAttempt: () => info.attemptAbortController.abort(),
      onLine: async (line) => {
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          return true;
        }
        if (!line.startsWith('data:')) {
          return true;
        }
        const dataStr = line.slice(5).trim();
        if (dataStr === '') {
          return true;
        }
        if (dataStr === '[DONE]') {
          if (info.hasSentResponse()) {
            await writeSseLine(res, 'data: [DONE]\n\n');
          }
          return false;
        }

        let outDataStr = dataStr;
        try {
          const ev = JSON.parse(dataStr) as ResponsesStreamEvent;
          if (!ev.type && currentEvent) {
            ev.type = currentEvent;
          }
          if (params.normalizeSglangTimestamps) {
            if (typeof ev.created_at === 'number') {
              ev.created_at = Math.trunc(ev.created_at);
            }
            if (ev.response && typeof ev.response.created_at === 'number') {
              ev.response.created_at = Math.trunc(ev.response.created_at);
            }
            outDataStr = JSON.stringify(ev);
          }
          usageAcc.observe(ev);
          if (
            params.onWebSearchActionBilling &&
            ev.type === 'response.output_item.done' &&
            ev.item?.type === 'web_search_call'
          ) {
            const actType =
              isPlainRecord(ev.item.action) &&
              typeof ev.item.action.type === 'string'
                ? ev.item.action.type
                : 'search';
            params.onWebSearchActionBilling(actType);
          }
        } catch {
          // Forward unparseable event payload verbatim
        }

        if (info.earlyKeepAlive) {
          await info.earlyKeepAlive.stop();
          info.earlyKeepAlive = null;
        }
        setEventStreamHeaders(res);
        info.setFirstResponseTime();
        if (currentEvent !== '') {
          await writeSseLine(
            res,
            `event: ${currentEvent}\ndata: ${outDataStr}\n\n`,
          );
          currentEvent = '';
        } else {
          await writeSseLine(res, `data: ${outDataStr}\n\n`);
        }
        return true;
      },
    });

    if (hasSseHeadersCommitted(res) && !res.writableEnded) {
      res.end();
    }
    return {usage: usageAcc.finish(), error: null};
  }

  // Non-streaming client against streaming-only Responses upstream (e.g. Codex)
  if (isUpstreamSse && !info.isStream) {
    return deliverConvertedSseStream({
      res,
      upstreamResp,
      info,
      upstreamFormat: RELAY_FORMAT_OPENAI_RESPONSES,
      streamingTimeoutSeconds: deps.streamingTimeoutSeconds,
      maxBufferMb: deps.streamScannerMaxBufferMb,
      pingEnabled: false,
      pingIntervalSeconds: deps.pingIntervalSeconds,
      parseFrame: (dataStr, eventName) => {
        try {
          const ev = JSON.parse(dataStr) as ResponsesStreamEvent;
          if (!ev.type && eventName) {
            ev.type = eventName;
          }
          return createResponsesStreamEvent(ev);
        } catch {
          return null;
        }
      },
    });
  }

  const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
  let parsed: OpenAIResponsesResponse;
  try {
    parsed = JSON.parse(
      Buffer.from(rawBytes).toString('utf8'),
    ) as OpenAIResponsesResponse;
  } catch {
    return {
      usage: null,
      error: new NewApiError('invalid OpenAI Responses JSON', {
        statusCode: 502,
        errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
      }),
    };
  }

  if (
    params.normalizeSglangTimestamps &&
    typeof parsed.created_at === 'number'
  ) {
    parsed.created_at = Math.trunc(parsed.created_at);
  }
  for (const item of parsed.output ?? []) {
    if (item.type === 'web_search_call') {
      if (params.onWebSearchActionBilling) {
        const actType =
          isPlainRecord(item.action) && typeof item.action.type === 'string'
            ? item.action.type
            : 'search';
        params.onWebSearchActionBilling(actType);
      } else {
        info.countBillableToolCall('web_search_call', '');
      }
    } else if (item.type === 'file_search_call') {
      info.countBillableToolCall('file_search_call', '');
    } else if (item.type === 'function_call' && item.name) {
      info.countBillableToolCall('function_call', item.name);
    }
  }

  info.setFirstResponseTime();
  const bodyToSend = params.normalizeSglangTimestamps
    ? Buffer.from(JSON.stringify(parsed), 'utf8')
    : Buffer.from(rawBytes);
  res
    .status(upstreamResp.status)
    .setHeader('Content-Type', 'application/json')
    .send(bodyToSend);

  return {
    usage: usageFromResponsesUsage(parsed.usage),
    error: null,
  };
}

/**
 * DeepSeek `ChannelAdaptor` (`ChannelType.DeepSeek = 43`, `APITypeDeepSeek = 21`),
 * supporting Chat (`/v1/chat/completions`), FIM (`/beta/completions`), Anthropic (`/anthropic/v1/messages`),
 * Responses (`/responses`), Tools (`/v1/tools/{search,fetch}`), V4 thinking suffixes, and `finalizeResponsesRequest`.
 */
export class DeepSeekAdaptor extends BaseChannelAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  private isAnthropicPath(info: RelayInfo): boolean {
    return (
      info.relayFormat === RELAY_FORMAT_CLAUDE &&
      info.relayMode !== RelayMode.Responses &&
      info.relayMode !== RelayMode.ResponsesCompact &&
      info.relayMode !== RelayMode.ToolsSearch &&
      info.relayMode !== RelayMode.ToolsFetch
    );
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://api.deepseek.com'
    ).replace(/\/+$/, '');

    if (info.relayMode === RelayMode.ToolsSearch) {
      return `${base}/v1/tools/search`;
    }
    if (info.relayMode === RelayMode.ToolsFetch) {
      return `${base}/v1/tools/fetch`;
    }
    if (this.isAnthropicPath(info)) {
      return `${base}/anthropic/v1/messages`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/responses`;
    }
    if (info.relayMode === RelayMode.Completions) {
      return base.endsWith('/beta')
        ? `${base}/completions`
        : `${base}/beta/completions`;
    }
    return `${base}/v1/chat/completions`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    if (this.isAnthropicPath(info)) {
      this.claudeDelegate.setupRequestHeader(req, headers, info);
      return;
    }
    setupCommonApiHeaders(req, headers, info);
    headers.set('Authorization', `Bearer ${info.channelMeta?.apiKey ?? ''}`);
  }

  private applyV4SuffixAndModel(info: RelayInfo): {
    baseModel: string;
    v4: ReturnType<typeof parseDeepSeekV4ThinkingSuffix>;
  } {
    const rawUpstream = info.getUpstreamModelName();
    const v4 = parseDeepSeekV4ThinkingSuffix(rawUpstream);
    if (v4.found && info.channelMeta) {
      info.channelMeta.upstreamModelName = v4.baseModel;
    }
    return {baseModel: v4.found ? v4.baseModel : rawUpstream, v4};
  }

  override convertOpenAIRequest(
    _req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): GeneralOpenAIRequest {
    const {baseModel, v4} = this.applyV4SuffixAndModel(info);
    const out: GeneralOpenAIRequest = {
      ...structuredClone(request),
      model: baseModel,
    };
    for (const msg of out.messages ?? []) {
      if (msg.role === 'developer') {
        msg.role = 'system';
      }
    }
    if (v4.found) {
      (out as Record<string, unknown>).thinking = {type: v4.thinkingType};
      if (v4.effort !== 'none' && v4.effort !== '') {
        out.reasoning_effort = v4.effort;
      } else {
        delete out.reasoning_effort;
      }
      delete out.reasoning;
    }
    return out;
  }

  override convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): ClaudeRequest {
    const {baseModel, v4} = this.applyV4SuffixAndModel(info);
    const out = this.claudeDelegate.convertClaudeRequest(req, info, request);
    out.model = baseModel;
    if (v4.found) {
      out.thinking = {type: v4.thinkingType};
      if (v4.effort !== 'none' && v4.effort !== '') {
        out.output_config = {
          ...(isPlainRecord(out.output_config) ? out.output_config : {}),
          effort: v4.effort,
        };
      }
    }
    return out;
  }

  override convertOpenAIResponsesRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): OpenAIResponsesRequest {
    const {baseModel, v4} = this.applyV4SuffixAndModel(info);
    const out = createOpenAIResponsesRequest({
      ...(structuredClone(request) as OpenAIResponsesRequest),
      model: baseModel,
    });
    if (v4.found) {
      out.reasoning = {
        ...(isPlainRecord(out.reasoning) ? out.reasoning : {}),
        effort: v4.effort || 'none',
      };
    }
    return out;
  }

  override async convertGeminiRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<GeneralOpenAIRequest> {
    const chatRes = await convertRequest<GeneralOpenAIRequest>(
      info,
      RELAY_FORMAT_OPENAI,
      request,
    );
    return this.convertOpenAIRequest(req, info, chatRes.value);
  }

  /**
   * Injects placeholder `reasoning` items before assistant tool-call turns or post-tool assistant messages
   * when targeting official `https://api.deepseek.com` with `reasoning.effort != "none"` (`FinalizeResponsesRequest`).
   */
  finalizeResponsesRequest(info: RelayInfo, jsonBody: string): string {
    const rawBase =
      info.channelMeta?.channelBaseUrl || 'https://api.deepseek.com';
    let isOfficialDeepSeek: boolean;
    try {
      const u = new URL(rawBase);
      isOfficialDeepSeek =
        u.hostname === 'api.deepseek.com' &&
        (u.port === '' || u.port === '443');
    } catch {
      isOfficialDeepSeek = false;
    }
    if (!isOfficialDeepSeek) {
      return jsonBody;
    }

    let doc: unknown;
    try {
      doc = JSON.parse(jsonBody);
    } catch {
      return jsonBody;
    }
    if (!isPlainRecord(doc) || !Array.isArray(doc.input)) {
      return jsonBody;
    }
    if (isPlainRecord(doc.reasoning) && doc.reasoning.effort === 'none') {
      return jsonBody;
    }

    const inputItems = doc.input as Array<Record<string, unknown>>;
    const normalized: Array<Record<string, unknown>> = [];
    let sawToolOutputInTurn = false;
    let hasReasoningInCurrentTurn = false;

    const hasValidReasoningText = (item: Record<string, unknown>): boolean => {
      if (item.type !== 'reasoning') {
        return false;
      }
      if (Array.isArray(item.content)) {
        return item.content.some(
          (c) =>
            isPlainRecord(c) && typeof c.text === 'string' && c.text.length > 0,
        );
      }
      return false;
    };

    for (const item of inputItems) {
      if (!isPlainRecord(item)) {
        normalized.push(item);
        continue;
      }
      const t = typeof item.type === 'string' ? item.type : '';
      const role = typeof item.role === 'string' ? item.role : '';

      if (t === 'reasoning') {
        if (!hasValidReasoningText(item)) {
          normalized.push({
            ...item,
            content: [{type: 'reasoning_text', text: ' '}],
          });
        } else {
          normalized.push(item);
        }
        hasReasoningInCurrentTurn = true;
        continue;
      }

      if (t === 'function_call_output' || t === 'custom_tool_call_output') {
        sawToolOutputInTurn = true;
        hasReasoningInCurrentTurn = false;
        normalized.push(item);
        continue;
      }

      if (role === 'user') {
        sawToolOutputInTurn = false;
        hasReasoningInCurrentTurn = false;
        normalized.push(item);
        continue;
      }

      const isAssistantToolCall =
        t === 'function_call' || t === 'custom_tool_call';
      const isPostToolAssistantMsg =
        role === 'assistant' && sawToolOutputInTurn;

      if (
        (isAssistantToolCall || isPostToolAssistantMsg) &&
        !hasReasoningInCurrentTurn
      ) {
        normalized.push({
          type: 'reasoning',
          content: [{type: 'reasoning_text', text: ' '}],
        });
        hasReasoningInCurrentTurn = true;
      }

      normalized.push(item);
    }

    doc.input = normalized;
    return JSON.stringify(doc);
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (
      info.relayMode === RelayMode.ToolsSearch ||
      info.relayMode === RelayMode.ToolsFetch
    ) {
      captureUpstreamRequestId(res.req, upstreamResp.headers);
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      info.setFirstResponseTime();
      res
        .status(upstreamResp.status)
        .setHeader(
          'Content-Type',
          upstreamResp.headers.get('Content-Type') || 'application/json',
        )
        .send(Buffer.from(rawBytes));
      return {
        usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0},
        error: null,
      };
    }

    if (this.isAnthropicPath(info)) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }

    if (info.relayMode === RelayMode.Responses) {
      return handleOpenAIResponsesResponse({
        res,
        upstreamResp,
        info,
        deps: this.deps,
        onWebSearchActionBilling: (actType) => {
          if (actType === 'open_page') {
            info.setBillableToolCount(
              'deepseek_fetch',
              (info.builtInToolCounts.deepseek_fetch ?? 0) + 1,
            );
          } else {
            info.setBillableToolCount(
              'deepseek_search',
              (info.builtInToolCounts.deepseek_search ?? 0) + 1,
            );
          }
        },
      });
    }

    const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
    if (ct.includes('text/event-stream') || info.isStream) {
      return deliverConvertedSseStream({
        res,
        upstreamResp,
        info,
        upstreamFormat: RELAY_FORMAT_OPENAI,
        streamingTimeoutSeconds: this.deps.streamingTimeoutSeconds,
        maxBufferMb: this.deps.streamScannerMaxBufferMb,
        pingEnabled: this.deps.pingIntervalEnabled,
        pingIntervalSeconds: this.deps.pingIntervalSeconds,
        parseFrame: (dataStr) => {
          try {
            const parsed = JSON.parse(dataStr) as Record<string, unknown>;
            if (
              isPlainRecord(parsed.usage) &&
              typeof parsed.usage.prompt_cache_hit_tokens === 'number'
            ) {
              const hit = parsed.usage.prompt_cache_hit_tokens;
              parsed.usage.prompt_tokens_details = {
                ...(isPlainRecord(parsed.usage.prompt_tokens_details)
                  ? parsed.usage.prompt_tokens_details
                  : {}),
                cached_tokens: hit,
              };
            }
            return parsed;
          } catch {
            return null;
          }
        },
      });
    }

    const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    const parsed = JSON.parse(
      Buffer.from(rawBytes).toString('utf8'),
    ) as OpenAITextResponse & {usage?: Record<string, unknown>};
    if (
      parsed.usage &&
      typeof parsed.usage.prompt_cache_hit_tokens === 'number'
    ) {
      const hit = parsed.usage.prompt_cache_hit_tokens;
      parsed.usage.prompt_tokens_details = {
        ...parsed.usage.prompt_tokens_details,
        cached_tokens: hit,
      };
    }
    const dto = createOpenAITextResponse(parsed);
    return deliverConvertedSyncResponse(
      res,
      upstreamResp,
      info,
      dto,
      rawBytes,
      usageFromChatUsage(dto.usage),
    );
  }

  getModelList(): readonly string[] {
    return DEEPSEEK_MODEL_LIST;
  }

  getChannelName(): string {
    return 'deepseek';
  }
}

// --- Codex / ChatGPT Subscription Channel (`ChannelType.Codex = 57`, `APITypeCodex = 34`) ---

/** Stored OAuth credential JSON inside `channels.key` for Codex (`ChannelType.Codex = 57`). */
export interface CodexOAuthKey {
  id_token?: string;
  access_token: string;
  refresh_token?: string;
  account_id?: string;
  last_refresh?: string;
  email?: string;
  type?: string;
  expired?: string;
}

/** Parses `CodexOAuthKey` from `channels.key`. */
export function parseCodexOAuthKey(rawKey: string): CodexOAuthKey {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed) && typeof parsed.access_token === 'string') {
        return {
          id_token:
            typeof parsed.id_token === 'string' ? parsed.id_token : undefined,
          access_token: parsed.access_token,
          refresh_token:
            typeof parsed.refresh_token === 'string'
              ? parsed.refresh_token
              : undefined,
          account_id:
            typeof parsed.account_id === 'string'
              ? parsed.account_id
              : undefined,
          last_refresh:
            typeof parsed.last_refresh === 'string'
              ? parsed.last_refresh
              : undefined,
          email: typeof parsed.email === 'string' ? parsed.email : undefined,
          type: typeof parsed.type === 'string' ? parsed.type : 'codex',
          expired:
            typeof parsed.expired === 'string' ? parsed.expired : undefined,
        };
      }
    } catch {
      // Fall through to error
    }
  }
  throw new NewApiError(
    'Codex channel key must be valid OAuth JSON containing "access_token"',
    {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
    },
  );
}

function decodeJwtPayloadClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.');
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const obj = JSON.parse(decoded) as unknown;
    return isPlainRecord(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Refreshes a Codex `OAuthKey` against `https://auth.openai.com/oauth/token`
 * (`client_id=app_EMoamEEZ73f0CkXaXp7hrann`) and backfills `account_id` / `email` from JWT claims.
 */
export async function refreshCodexOAuthToken(
  current: CodexOAuthKey,
  fetchFn: typeof fetch = fetch,
): Promise<CodexOAuthKey> {
  if (!current.refresh_token) {
    throw new Error('Codex credential does not contain a refresh_token');
  }
  const resp = await fetchFn('https://auth.openai.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: current.refresh_token,
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
    }).toString(),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(
      `Codex OAuth token refresh failed (${resp.status}): ${text}`,
    );
  }

  const data = (await resp.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new Error('Codex OAuth refresh response missing access_token');
  }

  const now = new Date();
  const expiresSec =
    typeof data.expires_in === 'number' ? data.expires_in : 3600;
  const expDate = new Date(now.getTime() + expiresSec * 1000);

  let accountId = current.account_id;
  let email = current.email;
  const claims =
    decodeJwtPayloadClaims(data.id_token ?? '') ??
    decodeJwtPayloadClaims(data.access_token);
  if (claims) {
    if (!email && typeof claims.email === 'string') {
      email = claims.email;
    }
    const authClaim = claims['https://api.openai.com/auth'];
    if (
      !accountId &&
      isPlainRecord(authClaim) &&
      typeof authClaim.chatgpt_account_id === 'string'
    ) {
      accountId = authClaim.chatgpt_account_id;
    }
  }

  return {
    ...current,
    ...(data.id_token ? {id_token: data.id_token} : {}),
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? current.refresh_token,
    ...(accountId ? {account_id: accountId} : {}),
    ...(email ? {email} : {}),
    type: current.type || 'codex',
    last_refresh: now.toISOString(),
    expired: expDate.toISOString(),
  };
}

/** Builds standard Codex WHAM headers (`usage`, `rate-limit-reset-credits`, `consume`). */
export function buildCodexWhamHeaders(
  oauth: CodexOAuthKey,
): Record<string, string> {
  return {
    Authorization: `Bearer ${oauth.access_token}`,
    ...(oauth.account_id ? {'chatgpt-account-id': oauth.account_id} : {}),
    Accept: 'application/json',
    originator: 'codex_cli_rs',
  };
}

/** Generates a random UUIDv4 for Codex rate-limit reset credit consumption. */
export function generateCodexRedeemRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Codex / ChatGPT Subscription `ChannelAdaptor` (`ChannelType.Codex = 57`, `APITypeCodex = 34`).
 */
export class CodexAdaptor extends BaseChannelAdaptor {
  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const base = (
      info.channelMeta?.channelBaseUrl || 'https://chatgpt.com'
    ).replace(/\/+$/, '');
    if (info.relayMode === RelayMode.ResponsesCompact) {
      return `${base}/backend-api/codex/responses/compact`;
    }
    if (info.relayMode === RelayMode.AlphaSearch) {
      return `${base}/backend-api/codex/alpha/search`;
    }
    if (info.relayMode === RelayMode.Responses) {
      return `${base}/backend-api/codex/responses`;
    }
    return this.unsupportedEndpoint('non-Responses');
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    const oauth = parseCodexOAuthKey(info.channelMeta?.apiKey ?? '');
    headers.set('Content-Type', 'application/json');
    headers.set(
      'Accept',
      info.isStream || info.relayMode === RelayMode.Responses
        ? 'text/event-stream'
        : 'application/json',
    );
    headers.set('Authorization', `Bearer ${oauth.access_token}`);
    if (oauth.account_id) {
      headers.set('chatgpt-account-id', oauth.account_id);
    }
    const clientBeta = req.header('OpenAI-Beta');
    headers.set('OpenAI-Beta', clientBeta || 'responses=experimental');
    const clientOriginator = req.header('originator');
    headers.set('originator', clientOriginator || 'codex_cli_rs');
  }

  override convertOpenAIResponsesRequest(
    _req: Request,
    info: RelayInfo,
    request: unknown,
  ): OpenAIResponsesRequest {
    const out = createOpenAIResponsesRequest({
      ...(structuredClone(request) as OpenAIResponsesRequest),
      model: info.getUpstreamModelName(),
    });

    const sysPrompt = (
      info.channelMeta?.channelSetting.system_prompt ?? ''
    ).trim();
    const sysOverride = Boolean(
      info.channelMeta?.channelSetting.system_prompt_override,
    );
    const existingInstr =
      typeof out.instructions === 'string' ? out.instructions.trim() : '';

    if (sysPrompt !== '') {
      if (existingInstr === '') {
        out.instructions = sysPrompt;
      } else if (sysOverride && !existingInstr.startsWith(sysPrompt)) {
        info.isSystemPromptOverwritten = true;
        out.instructions = `${sysPrompt}\n${existingInstr}`;
      }
    }
    if (out.instructions === undefined || out.instructions === null) {
      out.instructions = '';
    }

    if (info.relayMode === RelayMode.Responses) {
      out.store = false;
      delete out.max_output_tokens;
      delete out.temperature;
      delete out.frequency_penalty;
      delete out.presence_penalty;
      // Codex backend streams SSE; if client is non-streaming, ResponsesBufferedAccumulator buffers it seamlessly!
      out.stream = true;
    }

    return out;
  }

  async doResponse(
    _req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    return handleOpenAIResponsesResponse({
      res,
      upstreamResp,
      info,
      deps: this.deps,
    });
  }

  getModelList(): readonly string[] {
    return CODEX_MODEL_LIST;
  }

  getChannelName(): string {
    return 'codex';
  }
}
