import type {Request, Response} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_CHANNEL_INVALID_KEY,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  convertStreamResponseChunk,
  createClaudeResponse,
  createOpenAITextResponse,
  finalizeStreamResponse,
  isPlainRecord,
  mergeClaudeUsageNonZero,
  newResponseStreamState,
  usageFromClaudeAPIUsage,
  type ClaudeRequest,
  type ClaudeResponse,
  type ClaudeUsage,
  type GeneralOpenAIRequest,
} from '@openrouter/relaykit';

import {captureUpstreamRequestId} from '../../../framework/web/request_context.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {
  BaseChannelAdaptor,
  setupCommonApiHeaders,
  type AdaptorRuntimeDeps,
} from './base_adaptor.js';
import {
  CLAUDE_MODEL_LIST,
  ClaudeAdaptor,
  applyClaudeServerToolBilling,
  applyCommonClaudeHeaders,
} from './claude_adaptor.js';
import {decodeAwsEventStreamPayloads, signAwsSigV4} from './signing.js';
import {
  createThinkingToContentState,
  deliverConvertedSyncResponse,
  writeFormattedStreamDone,
  writeFormattedStreamItem,
} from './stream_helpers.js';

const AWS_MODEL_ID_MAP: Readonly<Record<string, string>> = {
  'claude-sonnet-4-6': 'anthropic.claude-sonnet-4-6',
  'claude-opus-4-6': 'anthropic.claude-opus-4-6-v1',
  'claude-sonnet-4-5-20250929': 'anthropic.claude-sonnet-4-5-20250929-v1:0',
  'claude-sonnet-4-5': 'anthropic.claude-sonnet-4-5-20250929-v1:0',
  'claude-opus-4-5-20251101': 'anthropic.claude-opus-4-5-20251101-v1:0',
  'claude-opus-4-5': 'anthropic.claude-opus-4-5-20251101-v1:0',
  'claude-haiku-4-5-20251001': 'anthropic.claude-haiku-4-5-20251001-v1:0',
  'claude-haiku-4-5': 'anthropic.claude-haiku-4-5-20251001-v1:0',
  'claude-sonnet-4-20250514': 'anthropic.claude-sonnet-4-20250514-v1:0',
  'claude-opus-4-20250514': 'anthropic.claude-opus-4-20250514-v1:0',
  'claude-3-7-sonnet-20250219': 'anthropic.claude-3-7-sonnet-20250219-v1:0',
  'claude-3-5-sonnet-20241022': 'anthropic.claude-3-5-sonnet-20241022-v2:0',
  'claude-3-5-haiku-20241022': 'anthropic.claude-3-5-haiku-20241022-v1:0',
  'claude-3-opus-20240229': 'anthropic.claude-3-opus-20240229-v1:0',
  'claude-3-haiku-20240307': 'anthropic.claude-3-haiku-20240307-v1:0',
  'nova-pro': 'amazon.nova-pro-v1:0',
  'nova-lite': 'amazon.nova-lite-v1:0',
  'nova-micro': 'amazon.nova-micro-v1:0',
  'nova-premier': 'amazon.nova-premier-v1:0',
};

interface ParsedAwsKey {
  mode: 'sigv4' | 'api_key';
  accessKeyId?: string;
  secretAccessKey?: string;
  apiKey?: string;
  region: string;
}

function parseAwsKey(rawKey: string): ParsedAwsKey {
  const parts = rawKey.split('|').map((s) => s.trim());
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    if (!/^[a-z0-9-]+$/i.test(parts[2])) {
      throw new NewApiError(`invalid AWS region "${parts[2]}"`, {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      });
    }
    return {
      mode: 'sigv4',
      accessKeyId: parts[0],
      secretAccessKey: parts[1],
      region: parts[2].toLowerCase(),
    };
  }
  if (parts.length === 2 && parts[0] && parts[1]) {
    if (!/^[a-z0-9-]+$/i.test(parts[1])) {
      throw new NewApiError(`invalid AWS region "${parts[1]}"`, {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      });
    }
    return {
      mode: 'api_key',
      apiKey: parts[0],
      region: parts[1].toLowerCase(),
    };
  }
  throw new NewApiError(
    'AWS Bedrock key must be "<AK>|<SK>|<Region>" or "<ApiKey>|<Region>"',
    {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
    },
  );
}

function isMantleMode(info: RelayInfo): boolean {
  const otherSettings = info.channelMeta?.channelOtherSettings;
  const rawMode =
    (otherSettings?.aws_bedrock_mode as string | undefined) ||
    (otherSettings?.aws_api_type as string | undefined) ||
    '';
  return rawMode.trim().toLowerCase() === 'mantle';
}

function resolveInvokeModelId(modelName: string, region: string): string {
  if (
    modelName.startsWith('us.') ||
    modelName.startsWith('eu.') ||
    modelName.startsWith('apac.') ||
    modelName.startsWith('anthropic.') ||
    modelName.startsWith('amazon.')
  ) {
    return modelName;
  }
  const baseId =
    AWS_MODEL_ID_MAP[modelName] ??
    (modelName.startsWith('claude-')
      ? `anthropic.${modelName}`
      : modelName.startsWith('nova-')
        ? `amazon.${modelName}-v1:0`
        : modelName);

  if (region.startsWith('us-')) {
    return `us.${baseId}`;
  }
  if (region.startsWith('eu-')) {
    return `eu.${baseId}`;
  }
  if (region.startsWith('ap-')) {
    return `apac.${baseId}`;
  }
  return baseId;
}

function resolveMantleModelId(modelName: string): string {
  const normalized =
    modelName === 'claude-haiku-4-5-20251001' ? 'claude-haiku-4-5' : modelName;
  if (normalized.startsWith('anthropic.')) {
    return normalized;
  }
  if (normalized.startsWith('claude-')) {
    return `anthropic.${normalized}`;
  }
  return normalized;
}

function isNovaModel(modelName: string): boolean {
  return modelName.toLowerCase().includes('nova-');
}

function convertOpenAIToNovaRequest(
  req: GeneralOpenAIRequest,
): Record<string, unknown> {
  const systemBlocks: Array<{text: string}> = [];
  const messages: Array<{role: string; content: Array<{text: string}>}> = [];

  for (const m of req.messages ?? []) {
    const txt =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter((p) => p.type === 'text' && p.text)
              .map((p) => p.text!)
              .join('\n')
          : '';
    if (m.role === 'system' || m.role === 'developer') {
      if (txt !== '') {
        systemBlocks.push({text: txt});
      }
    } else {
      messages.push({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: [{text: txt || '...'}],
      });
    }
  }

  const inferenceConfig: Record<string, unknown> = {};
  const maxOut = req.max_completion_tokens ?? req.max_tokens;
  if (maxOut !== undefined) {
    inferenceConfig.maxTokens = maxOut;
  }
  if (req.temperature !== undefined) {
    inferenceConfig.temperature = req.temperature;
  }
  if (req.top_p !== undefined) {
    inferenceConfig.topP = req.top_p;
  }
  if (req.top_k !== undefined) {
    inferenceConfig.topK = req.top_k;
  }
  if (typeof req.stop === 'string') {
    inferenceConfig.stopSequences = [req.stop];
  } else if (Array.isArray(req.stop)) {
    inferenceConfig.stopSequences = req.stop.map(String);
  }

  return {
    schemaVersion: 'messages-v1',
    messages,
    ...(systemBlocks.length > 0 ? {system: systemBlocks} : {}),
    ...(Object.keys(inferenceConfig).length > 0 ? {inferenceConfig} : {}),
  };
}

/**
 * AWS Bedrock `ChannelAdaptor` (`ChannelType.Aws = 33`, `APITypeAws = 13`),
 * supporting both `InvokeModel` (Claude + Amazon Nova + AWS SigV4 / Bearer) and `Mantle`
 * (`bedrock-mantle` 3-part SigV4 `RequestSigner` or 2-part `x-api-key`).
 */
export class AwsBedrockAdaptor extends BaseChannelAdaptor {
  private readonly claudeDelegate: ClaudeAdaptor;

  constructor(deps: AdaptorRuntimeDeps) {
    super(deps);
    this.claudeDelegate = new ClaudeAdaptor(deps);
  }

  getRequestUrl(info: RelayInfo): string {
    const parsedKey = parseAwsKey(info.channelMeta?.apiKey ?? '');
    const customBase = (info.channelMeta?.channelBaseUrl ?? '').replace(
      /\/+$/,
      '',
    );

    if (isMantleMode(info)) {
      if (isNovaModel(info.getUpstreamModelName())) {
        throw new NewApiError(
          'Amazon Nova models are not supported in Bedrock Mantle mode',
          {
            statusCode: 400,
            errorCode: ERROR_CODE_INVALID_REQUEST,
            skipRetry: true,
          },
        );
      }
      const base =
        customBase || `https://bedrock-mantle.${parsedKey.region}.api.aws`;
      if (base.endsWith('/anthropic/v1/messages')) {
        return base;
      }
      if (base.endsWith('/anthropic')) {
        return `${base}/v1/messages`;
      }
      return `${base}/anthropic/v1/messages`;
    }

    const modelId = resolveInvokeModelId(
      info.getUpstreamModelName(),
      parsedKey.region,
    );
    const base =
      customBase || `https://bedrock-runtime.${parsedKey.region}.amazonaws.com`;
    const isNova = isNovaModel(modelId);
    const action =
      info.isStream && !isNova ? 'invoke-with-response-stream' : 'invoke';
    return `${base}/model/${encodeURIComponent(modelId)}/${action}`;
  }

  setupRequestHeader(req: Request, headers: Headers, info: RelayInfo): void {
    setupCommonApiHeaders(req, headers, info);
    headers.set('Content-Type', 'application/json');
    const parsedKey = parseAwsKey(info.channelMeta?.apiKey ?? '');

    if (isMantleMode(info)) {
      const clientVer = (req.header('anthropic-version') ?? '').trim();
      headers.set('anthropic-version', clientVer || '2023-06-01');
      applyCommonClaudeHeaders(req, headers, info, this.deps.optionCenter);
      if (parsedKey.mode === 'api_key' && parsedKey.apiKey) {
        headers.set('x-api-key', parsedKey.apiKey);
      } else {
        headers.delete('authorization');
        headers.delete('x-api-key');
      }
      return;
    }

    if (parsedKey.mode === 'api_key' && parsedKey.apiKey) {
      headers.set('Authorization', `Bearer ${parsedKey.apiKey}`);
    } else {
      headers.delete('authorization');
    }
  }

  signUpstreamRequest(params: {
    req: Request;
    info: RelayInfo;
    method: string;
    url: URL;
    headers: Headers;
    body: Uint8Array | string;
  }): void {
    const parsedKey = parseAwsKey(params.info.channelMeta?.apiKey ?? '');
    if (
      parsedKey.mode !== 'sigv4' ||
      !parsedKey.accessKeyId ||
      !parsedKey.secretAccessKey
    ) {
      return;
    }
    const service = isMantleMode(params.info) ? 'bedrock-mantle' : 'bedrock';
    signAwsSigV4({
      method: params.method,
      url: params.url,
      headers: params.headers,
      body: params.body,
      accessKeyId: parsedKey.accessKeyId,
      secretAccessKey: parsedKey.secretAccessKey,
      region: parsedKey.region,
      service,
    });
  }

  private wrapClaudeBodyForAws(
    req: Request,
    info: RelayInfo,
    claudeReq: ClaudeRequest,
  ): Record<string, unknown> {
    if (isMantleMode(info)) {
      const out: Record<string, unknown> = {
        ...claudeReq,
        model: resolveMantleModelId(info.getUpstreamModelName()),
      };
      delete out.anthropic_version;
      delete out.anthropic_beta;
      delete out.reasoningConversion;
      return out;
    }

    // InvokeModel Claude payload (`bedrock-2023-05-31`)
    const tempHeaders = new Headers();
    applyCommonClaudeHeaders(req, tempHeaders, info, this.deps.optionCenter);
    const betaHeader = tempHeaders.get('anthropic-beta') ?? '';
    const betas = betaHeader
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');

    const out: Record<string, unknown> = {
      ...claudeReq,
      anthropic_version: 'bedrock-2023-05-31',
      ...(betas.length > 0 ? {anthropic_beta: betas} : {}),
    };
    delete out.model;
    delete out.stream;
    delete out.reasoningConversion;
    return out;
  }

  override convertClaudeRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Record<string, unknown> {
    const converted = this.claudeDelegate.convertClaudeRequest(
      req,
      info,
      request,
    );
    return this.wrapClaudeBodyForAws(req, info, converted);
  }

  override async convertOpenAIRequest(
    req: Request,
    info: RelayInfo,
    request: GeneralOpenAIRequest,
  ): Promise<Record<string, unknown>> {
    if (!isMantleMode(info) && isNovaModel(info.getUpstreamModelName())) {
      return convertOpenAIToNovaRequest(request);
    }
    const claudeReq = await this.claudeDelegate.convertOpenAIRequest(
      req,
      info,
      request,
    );
    return this.wrapClaudeBodyForAws(req, info, claudeReq);
  }

  override async convertOpenAIResponsesRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<Record<string, unknown>> {
    const claudeReq = await this.claudeDelegate.convertOpenAIResponsesRequest(
      req,
      info,
      request,
    );
    return this.wrapClaudeBodyForAws(req, info, claudeReq);
  }

  override async convertGeminiRequest(
    req: Request,
    info: RelayInfo,
    request: unknown,
  ): Promise<Record<string, unknown>> {
    const claudeReq = await this.claudeDelegate.convertGeminiRequest(
      req,
      info,
      request,
    );
    return this.wrapClaudeBodyForAws(req, info, claudeReq);
  }

  async doResponse(
    req: Request,
    res: Response,
    upstreamResp: globalThis.Response,
    info: RelayInfo,
  ): Promise<DoResponseResult> {
    if (isMantleMode(info)) {
      return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
    }

    const modelName = info.getUpstreamModelName();
    if (isNovaModel(modelName)) {
      const rawBytes = new Uint8Array(await upstreamResp.arrayBuffer());
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8'));
      } catch {
        return {
          usage: null,
          error: new NewApiError('invalid Amazon Nova JSON response', {
            statusCode: 502,
            errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
          }),
        };
      }
      const p = isPlainRecord(parsed) ? parsed : {};
      const outMsg =
        isPlainRecord(p.output) && isPlainRecord(p.output.message)
          ? p.output.message
          : {};
      const contentArr = Array.isArray(outMsg.content) ? outMsg.content : [];
      const text = contentArr
        .filter((c) => isPlainRecord(c) && typeof c.text === 'string')
        .map((c) => (c as {text: string}).text)
        .join('');
      const stopReason = p.stopReason === 'max_tokens' ? 'length' : 'stop';
      const uRaw = isPlainRecord(p.usage) ? p.usage : {};
      const promptTokens = Number(uRaw.inputTokens ?? 0);
      const compTokens = Number(uRaw.outputTokens ?? 0);
      const totalTokens = Number(uRaw.totalTokens ?? promptTokens + compTokens);
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: compTokens,
        total_tokens: totalTokens,
      };
      const oaiResp = createOpenAITextResponse({
        id: `chatcmpl-nova-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: info.originModelName,
        choices: [
          {
            index: 0,
            message: {role: 'assistant', content: text},
            finish_reason: stopReason,
          },
        ],
        usage,
      });
      return deliverConvertedSyncResponse(
        res,
        upstreamResp,
        info,
        oaiResp,
        undefined,
        usage,
      );
    }

    const ct = (upstreamResp.headers.get('Content-Type') ?? '').toLowerCase();
    if (
      ct.includes('application/vnd.amazon.eventstream') ||
      ct.includes('text/event-stream') ||
      info.isStream
    ) {
      captureUpstreamRequestId(res.req, upstreamResp.headers);
      const rawBuf = Buffer.from(await upstreamResp.arrayBuffer());
      const innerPayloads = decodeAwsEventStreamPayloads(rawBuf);
      const clientFormat = info.relayFormat;
      const streamState = newResponseStreamState(
        RELAY_FORMAT_CLAUDE,
        clientFormat,
        {
          id: `resp_${info.requestId || Date.now()}`,
          model: info.originModelName,
          includeUsage: info.shouldIncludeUsage,
          emitSequenceNumber: clientFormat === 'openai_responses',
        },
      );
      const thinkingState = createThinkingToContentState();
      let mergedClaudeUsage: ClaudeUsage | null = null;

      for (const payloadStr of innerPayloads) {
        let evObj: unknown;
        try {
          evObj = JSON.parse(payloadStr);
        } catch {
          continue;
        }
        if (!isPlainRecord(evObj)) {
          continue;
        }
        const ev = createClaudeResponse(evObj as unknown as ClaudeResponse);
        const u = ev.usage ?? ev.message?.usage;
        if (u) {
          mergedClaudeUsage = mergeClaudeUsageNonZero(mergedClaudeUsage, u);
          applyClaudeServerToolBilling(info, mergedClaudeUsage ?? undefined);
        }
        if (ev.type === 'message_delta' && mergedClaudeUsage) {
          ev.usage = {...mergedClaudeUsage};
        }
        for (const item of convertStreamResponseChunk(info, streamState, ev)) {
          await writeFormattedStreamItem(
            res,
            info,
            clientFormat,
            item.value,
            thinkingState,
          );
        }
      }

      for (const item of finalizeStreamResponse(info, streamState)) {
        await writeFormattedStreamItem(
          res,
          info,
          clientFormat,
          item.value,
          thinkingState,
        );
      }
      if (info.hasSentResponse()) {
        await writeFormattedStreamDone(res, clientFormat);
      }

      const usage = mergedClaudeUsage
        ? usageFromClaudeAPIUsage(mergedClaudeUsage)
        : streamState.usage();
      return {usage, error: null};
    }

    return this.claudeDelegate.doResponse(req, res, upstreamResp, info);
  }

  getModelList(): readonly string[] {
    return [
      ...CLAUDE_MODEL_LIST,
      'nova-pro',
      'nova-lite',
      'nova-micro',
      'nova-premier',
    ];
  }

  getChannelName(): string {
    return 'aws';
  }
}
