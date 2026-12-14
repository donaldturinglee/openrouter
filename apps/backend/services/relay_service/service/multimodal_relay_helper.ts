import type {Request, Response} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_OPENAI_AUDIO,
  RELAY_FORMAT_OPENAI_IMAGE,
  TOKEN_TYPE_TEXT_NUMBER,
  TOKEN_TYPE_TOKENIZER,
  isPlainRecord,
  type RelayFormat,
  type TokenCountMeta,
  type Usage,
} from '@openrouter/relaykit';

import {
  extractMultipartBoundary,
  getFirstMultipartField,
  parseMultipartFormData,
  rebuildMultipartWithFieldOverrides,
} from '../../../framework/web/multipart.js';
import {
  countImagesInResponsePayload,
  extractImageResponseUsage,
  filterImageEntriesWithPayload,
  resolveStreamImageChargeCount,
  resolveSyncImageChargeCount,
} from '../../billing_service/service/image_billing_service.js';
import {
  resolveImageRequestCount,
  validateRequestBillingMultipliers,
} from '../../billing_service/service/request_validation.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {RelayMode, type RelayModeValue} from '../domain/relay_mode.js';
import {
  convertAudioDurationToTokens,
  parseAudioContainerDurationSeconds,
} from './audio_container_parser.js';
import {
  assertSameBillingFields,
  isRequestPluginProtectedHeader,
  type RequestPluginHooks,
} from './http_transport.js';
import type {EarlyStreamKeepAlive} from './openai_adaptor.js';
import {
  applyParamOverrideWithRelayInfo,
  removeDisabledFields,
} from './param_override.js';
import {
  StreamEndReason,
  type ChannelAdaptor,
  type DoResponseResult,
  type RelayInfo,
} from './relay_info.js';
import {
  hasSseHeadersCommitted,
  runStreamScannerHandler,
  setEventStreamHeaders,
  writeSseLine,
} from './stream_scanner.js';
import {isGlobalDisableStoreEnabled} from '../../system_service/service/model_settings.js';

export interface MultimodalParsedPayload {
  readonly relayFormat: RelayFormat;
  readonly relayMode: RelayModeValue;
  readonly isStream: boolean;
  readonly shouldIncludeUsage: boolean;
  readonly reasoningEffort: string;
  readonly imageRequestCount: number;
  readonly audioDurationSeconds?: readonly number[];
  readonly tokenCountMeta: TokenCountMeta;
  readonly buildAttemptBody: (
    req: Request,
    adaptor: ChannelAdaptor,
    info: RelayInfo,
    rawBodyBytes: Buffer,
    ctx: {
      optionCenter: OptionCenter;
      requestPluginHooks?: RequestPluginHooks;
    },
  ) => Promise<Uint8Array | string>;
}

function invalidRequestError(message: string): NewApiError {
  return new NewApiError(message, {
    statusCode: 400,
    errorType: 'invalid_request_error',
    errorCode: ERROR_CODE_INVALID_REQUEST,
    skipRetry: true,
    localError: true,
  });
}

function isNonEmptyStr(val: unknown): val is string {
  return typeof val === 'string' && val.trim() !== '';
}

/**
 * Parses and validates Phase 6 Image (`POST /v1/images/generations`, `POST /v1/images/edits`)
 * and Audio (`POST /v1/audio/speech`, `POST /v1/audio/transcriptions`, `POST /v1/audio/translations`) payloads.
 *
 * Enforces `ROADMAP.md:278, 282`: `dall-e`, `tts-1`, and `whisper-1` are ONLY defaults for picking a channel
 * in `Distribute`; any request body that actually omits `model` is rejected with HTTP 400!
 */
export function parseMultimodalProtocolPayload(params: {
  req: Request;
  rawBytes: Buffer;
  relayMode: RelayModeValue;
  requestPluginHooks?: RequestPluginHooks;
}): MultimodalParsedPayload {
  const {req, rawBytes, relayMode} = params;
  const contentType = req.header('Content-Type') ?? '';
  const isMultipart = extractMultipartBoundary(contentType) !== null;

  // --- 1. Image Generations (`POST /v1/images/generations`) & Image Edits (`POST /v1/images/edits`) ---
  if (
    relayMode === RelayMode.ImagesGenerations ||
    relayMode === RelayMode.ImagesEdits
  ) {
    if (isMultipart) {
      if (relayMode !== RelayMode.ImagesEdits) {
        throw invalidRequestError(
          'multipart/form-data is only supported on /v1/images/edits',
        );
      }
      let form;
      try {
        form = parseMultipartFormData(rawBytes, contentType);
      } catch (err) {
        throw invalidRequestError(
          err instanceof Error
            ? err.message
            : 'Invalid multipart/form-data body',
        );
      }
      const rawModel = (getFirstMultipartField(form, 'model') ?? '').trim();
      if (!rawModel) {
        throw invalidRequestError('field model is required');
      }
      const promptStr = getFirstMultipartField(form, 'prompt') ?? '';
      if (!promptStr.trim()) {
        throw invalidRequestError('field prompt is required');
      }
      const hasImageFile = form.files.some(
        (f) => f.fieldName === 'image' || f.fieldName === 'image[]',
      );
      if (!hasImageFile) {
        throw invalidRequestError('multipart image file upload is required');
      }

      const rawN = getFirstMultipartField(form, 'n');
      const parsedN =
        rawN !== undefined && rawN.trim() !== ''
          ? resolveImageRequestCount(Number(rawN.trim()))
          : 1;
      const isStream =
        (getFirstMultipartField(form, 'stream') ?? '').trim().toLowerCase() ===
        'true';

      return {
        relayFormat: RELAY_FORMAT_OPENAI_IMAGE,
        relayMode,
        isStream,
        shouldIncludeUsage: false,
        reasoningEffort: '',
        imageRequestCount: parsedN,
        tokenCountMeta: {
          combineText: promptStr,
          tokenType: TOKEN_TYPE_TOKENIZER,
          messagesCount: 0,
          nameCount: 0,
          toolsCount: 0,
          maxTokens: 0,
          files: [],
        },
        buildAttemptBody: async (_curReq, _adaptor, info) => {
          const rebuilt = rebuildMultipartWithFieldOverrides(form, {
            model: info.getUpstreamModelName(),
            group: null,
          });
          info.outboundContentTypeOverride = rebuilt.contentType;
          return rebuilt.body;
        },
      };
    }

    // JSON Image Generations or Image Edits
    let rawRecord: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
      if (!isPlainRecord(parsed)) {
        throw new Error('Request body must be a JSON object');
      }
      rawRecord = parsed;
    } catch (err) {
      throw invalidRequestError(
        err instanceof Error ? err.message : 'Invalid JSON request body',
      );
    }

    const bodyModel =
      typeof rawRecord.model === 'string' ? rawRecord.model.trim() : '';
    if (!bodyModel) {
      throw invalidRequestError('field model is required');
    }

    const promptStr =
      typeof rawRecord.prompt === 'string' ? rawRecord.prompt : '';
    if (!promptStr.trim()) {
      throw invalidRequestError('field prompt is required');
    }

    validateRequestBillingMultipliers(rawRecord);
    const imageRequestCount =
      rawRecord.n !== undefined && rawRecord.n !== null
        ? resolveImageRequestCount(rawRecord.n)
        : 1;
    const isStream = Boolean(rawRecord.stream);

    return {
      relayFormat: RELAY_FORMAT_OPENAI_IMAGE,
      relayMode,
      isStream,
      shouldIncludeUsage: false,
      reasoningEffort: '',
      imageRequestCount,
      tokenCountMeta: {
        combineText: promptStr,
        tokenType: TOKEN_TYPE_TOKENIZER,
        messagesCount: 0,
        nameCount: 0,
        toolsCount: 0,
        maxTokens: 0,
        files: [],
      },
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        info.clientRequestedImageStream = isStream;
        const cloned = structuredClone(rawRecord);
        delete cloned.group;
        const converted = await adaptor.convertImageRequest(
          curReq,
          info,
          cloned,
        );
        let jsonText =
          typeof converted === 'string' ? converted : JSON.stringify(converted);
        jsonText = removeDisabledFields(
          jsonText,
          info.channelMeta?.channelOtherSettings,
          false,
          isGlobalDisableStoreEnabled(ctx.optionCenter),
        );
        if (ctx.requestPluginHooks?.outbound) {
          const outRes = await ctx.requestPluginHooks.outbound(
            curReq,
            info,
            jsonText,
          );
          assertSameBillingFields(jsonText, outRes.jsonBody);
          for (const eff of outRes.headerEffects ?? []) {
            if (!isRequestPluginProtectedHeader(eff.name)) {
              info.requestPluginHeaders.push(eff);
            }
          }
          jsonText = outRes.jsonBody;
        }
        if (
          info.channelMeta?.paramOverride &&
          Object.keys(info.channelMeta.paramOverride).length > 0
        ) {
          const overridden = applyParamOverrideWithRelayInfo(
            jsonText,
            info.channelMeta.paramOverride,
            info,
            curReq,
          );
          info.runtimeHeadersOverride = overridden.runtimeHeadersOverride;
          info.useRuntimeHeadersOverride = true;
          info.paramOverrideAudit = overridden.audit;
          jsonText = overridden.jsonText;
        }
        await ctx.requestPluginHooks?.egress?.(
          curReq,
          info,
          jsonText,
          info.requestPluginHeaders,
        );
        return jsonText;
      },
    };
  }

  // --- 2. Audio Speech (`POST /v1/audio/speech`) ---
  if (relayMode === RelayMode.AudioSpeech) {
    let rawRecord: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
      if (!isPlainRecord(parsed)) {
        throw new Error('Request body must be a JSON object');
      }
      rawRecord = parsed;
    } catch (err) {
      throw invalidRequestError(
        err instanceof Error ? err.message : 'Invalid JSON request body',
      );
    }

    const bodyModel =
      typeof rawRecord.model === 'string' ? rawRecord.model.trim() : '';
    if (!bodyModel) {
      throw invalidRequestError('field model is required');
    }
    const inputText =
      typeof rawRecord.input === 'string' ? rawRecord.input : '';
    if (inputText === '') {
      throw invalidRequestError('field input is required');
    }
    if (!isNonEmptyStr(rawRecord.voice)) {
      throw invalidRequestError('field voice is required');
    }

    validateRequestBillingMultipliers(rawRecord);
    // `ROADMAP.md:175, 282`: input counted in Unicode characters (`TOKEN_TYPE_TEXT_NUMBER`),
    // EXCEPT `gpt` models (e.g. `gpt-4o-mini-tts`), which use the tokenizer!
    const usesTokenizer = bodyModel.toLowerCase().includes('gpt');
    const isStream =
      rawRecord.stream === true || rawRecord.stream_format === 'sse';

    return {
      relayFormat: RELAY_FORMAT_OPENAI_AUDIO,
      relayMode,
      isStream,
      shouldIncludeUsage: false,
      reasoningEffort: '',
      imageRequestCount: 0,
      tokenCountMeta: {
        combineText: inputText,
        tokenType: usesTokenizer
          ? TOKEN_TYPE_TOKENIZER
          : TOKEN_TYPE_TEXT_NUMBER,
        messagesCount: 0,
        nameCount: 0,
        toolsCount: 0,
        maxTokens: 0,
        files: [],
      },
      buildAttemptBody: async (curReq, adaptor, info, _raw, ctx) => {
        const cloned = structuredClone(rawRecord);
        delete cloned.group;
        cloned.model = info.getUpstreamModelName();
        let jsonText: string;
        try {
          const converted = adaptor.convertAudioRequest(curReq, info, cloned);
          jsonText =
            typeof converted === 'string'
              ? converted
              : Buffer.from(converted).toString('utf8');
        } catch {
          jsonText = JSON.stringify(cloned);
        }
        jsonText = removeDisabledFields(
          jsonText,
          info.channelMeta?.channelOtherSettings,
          false,
          isGlobalDisableStoreEnabled(ctx.optionCenter),
        );
        if (
          info.channelMeta?.paramOverride &&
          Object.keys(info.channelMeta.paramOverride).length > 0
        ) {
          const overridden = applyParamOverrideWithRelayInfo(
            jsonText,
            info.channelMeta.paramOverride,
            info,
            curReq,
          );
          info.runtimeHeadersOverride = overridden.runtimeHeadersOverride;
          info.useRuntimeHeadersOverride = true;
          info.paramOverrideAudit = overridden.audit;
          jsonText = overridden.jsonText;
        }
        return jsonText;
      },
    };
  }

  // --- 3. Audio Transcriptions & Translations (`POST /v1/audio/transcriptions`, `POST /v1/audio/translations`) ---
  if (!isMultipart) {
    throw invalidRequestError(
      'Audio transcription/translation requires multipart/form-data',
    );
  }

  let form;
  try {
    form = parseMultipartFormData(rawBytes, contentType);
  } catch (err) {
    throw invalidRequestError(
      err instanceof Error ? err.message : 'Invalid multipart/form-data body',
    );
  }

  const bodyModel = (getFirstMultipartField(form, 'model') ?? '').trim();
  if (!bodyModel) {
    throw invalidRequestError('field model is required');
  }

  const audioFile = form.files.find((f) => f.fieldName === 'file');
  if (!audioFile || audioFile.data.length === 0) {
    throw invalidRequestError('multipart audio "file" upload is required');
  }

  // Parse audio container duration in pure TypeScript (`.webm` explicitly throws 400 `AudioDurationParseError`!)
  const durationSeconds = parseAudioContainerDurationSeconds(
    audioFile.data,
    audioFile.fileName || audioFile.contentType,
  );
  const isStream =
    (getFirstMultipartField(form, 'stream') ?? '').trim().toLowerCase() ===
    'true';

  return {
    relayFormat: RELAY_FORMAT_OPENAI_AUDIO,
    relayMode,
    isStream,
    shouldIncludeUsage: false,
    reasoningEffort: '',
    imageRequestCount: 0,
    audioDurationSeconds: [durationSeconds],
    tokenCountMeta: {
      combineText: '',
      tokenType: TOKEN_TYPE_TOKENIZER,
      messagesCount: 0,
      nameCount: 0,
      toolsCount: 0,
      maxTokens: 0,
      files: [],
    },
    buildAttemptBody: async (_curReq, _adaptor, info) => {
      const rebuilt = rebuildMultipartWithFieldOverrides(form, {
        model: info.getUpstreamModelName(),
        group: null,
      });
      info.outboundContentTypeOverride = rebuilt.contentType;
      return rebuilt.body;
    },
  };
}

/**
 * Handles upstream responses for `ImagesGenerations` and `ImagesEdits` (`ROADMAP.md:280`):
 * - Sync JSON: counts payload images (`object` or `array` `max(urlCount, b64Count)`, never `data.length`),
 *   keeping `reservedCount` on `0` or `> 128`.
 * - JSON re-emitted as SSE (`clientRequestedImageStream && !upstreamIsSse`): drops entries without payload!
 * - Real SSE stream: tracks produced image count across frames; charges extras even on `client_gone`,
 *   and lowers count below reservation ONLY when upstream ends cleanly with `done` or `eof`.
 */
export async function handleImageRelayResponse(params: {
  req: Request;
  res: Response;
  upstreamResp: globalThis.Response;
  info: RelayInfo;
  streamScannerMaxBufferMb: number;
  streamingTimeoutSeconds: number;
  pingIntervalEnabled: boolean;
  pingIntervalSeconds: number;
}): Promise<DoResponseResult> {
  const {req, res, upstreamResp, info} = params;
  const contentType = (
    upstreamResp.headers.get('content-type') ?? ''
  ).toLowerCase();
  const upstreamIsSse = contentType.includes('text/event-stream');

  if (upstreamIsSse) {
    let producedUrlCount = 0;
    let producedB64Count = 0;
    let producedCompletedEvents = 0;
    let streamUsage: Usage | null = null;

    await runStreamScannerHandler({
      req,
      res,
      upstreamResp,
      abortController: info.attemptAbortController,
      info,
      maxBufferMb: params.streamScannerMaxBufferMb,
      streamingTimeoutSeconds: params.streamingTimeoutSeconds,
      pingIntervalEnabled: params.pingIntervalEnabled,
      pingIntervalSeconds: params.pingIntervalSeconds,
      earlyKeepAlive: info.earlyKeepAlive as EarlyStreamKeepAlive | null,
      onDataLine: async (dataStr, ctrl) => {
        try {
          const frame = JSON.parse(dataStr) as unknown;
          if (isPlainRecord(frame)) {
            if (isPlainRecord(frame.usage)) {
              streamUsage = extractImageResponseUsage(
                frame,
                info.getEstimatePromptTokens(),
              );
            }

            const eventType = typeof frame.type === 'string' ? frame.type : '';
            const isPartialEvent =
              eventType.endsWith('.partial_image') ||
              typeof frame.partial_image_index === 'number';

            if (!isPartialEvent) {
              if (frame.data !== undefined) {
                const c = countImagesInResponsePayload(frame);
                if (c > 0) {
                  producedCompletedEvents += c;
                }
              } else {
                const hasUrl = isNonEmptyStr(frame.url);
                const hasB64 = isNonEmptyStr(frame.b64_json);
                if (hasUrl) {
                  producedUrlCount += 1;
                }
                if (hasB64) {
                  producedB64Count += 1;
                }
              }
            }
          }
        } catch {
          // Forward non-JSON data line verbatim
        }

        if (!info.isChannelTest) {
          await ctrl.writeSseData(dataStr);
        }
      },
    });

    if (
      !info.isChannelTest &&
      hasSseHeadersCommitted(res) &&
      !res.writableEnded
    ) {
      try {
        await writeSseLine(res, 'data: [DONE]\n\n');
      } catch {
        // Client already disconnected
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
    }

    const totalProduced =
      producedCompletedEvents + Math.max(producedUrlCount, producedB64Count);
    const endReason = info.streamStatus?.endReason ?? StreamEndReason.Eof;
    info.settledImageCount = resolveStreamImageChargeCount({
      producedCount: totalProduced,
      reservedCount: info.imageRequestCount,
      endReason,
    });

    return {
      usage: streamUsage ?? {
        prompt_tokens: info.getEstimatePromptTokens(),
        completion_tokens: 0,
        total_tokens: info.getEstimatePromptTokens(),
      },
      error: null,
    };
  }

  // Upstream returned synchronous JSON
  const rawBytes = Buffer.from(await upstreamResp.arrayBuffer());
  info.setFirstResponseTime();
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawBytes.toString('utf8')) as unknown;
    if (!isPlainRecord(raw)) {
      throw new Error('Upstream image response is not a JSON object');
    }
    parsed = raw;
  } catch {
    return {
      usage: null,
      error: new NewApiError('invalid upstream image JSON response body', {
        statusCode: 500,
        errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
      }),
    };
  }

  if (
    isPlainRecord(parsed.error) &&
    (parsed.error.message || parsed.error.type)
  ) {
    return {
      usage: null,
      error: NewApiError.fromOpenAIError(
        {
          message: String(parsed.error.message ?? 'Upstream image error'),
          type: String(parsed.error.type ?? 'upstream_error'),
          code:
            parsed.error.code !== undefined
              ? String(parsed.error.code)
              : undefined,
        },
        upstreamResp.status || 500,
      ),
    };
  }

  // Normalize Vertex/Gemini Imagen `{predictions: [{bytesBase64Encoded}]}` to OpenAI `{created, data}`
  if (parsed.data === undefined && Array.isArray(parsed.predictions)) {
    const convertedData: Array<Record<string, string>> = [];
    for (const pred of parsed.predictions) {
      if (isPlainRecord(pred)) {
        if (isNonEmptyStr(pred.bytesBase64Encoded)) {
          convertedData.push({b64_json: pred.bytesBase64Encoded});
        } else if (isNonEmptyStr(pred.gcsUri)) {
          convertedData.push({url: pred.gcsUri});
        }
      }
    }
    parsed = {
      created: Math.floor(Date.now() / 1000),
      data: convertedData,
    };
  }

  info.settledImageCount = resolveSyncImageChargeCount(
    parsed,
    info.imageRequestCount,
  );
  const usage = extractImageResponseUsage(
    parsed,
    info.getEstimatePromptTokens(),
  );

  if (!info.isChannelTest) {
    if (info.clientRequestedImageStream) {
      // JSON re-emitted as SSE MUST drop entries without a non-empty `url` or `b64_json` (`ROADMAP.md:280`)
      const validEntries = filterImageEntriesWithPayload(parsed.data);
      setEventStreamHeaders(res);
      for (let i = 0; i < validEntries.length; i += 1) {
        const entry = validEntries[i]!;
        const frame = {
          type:
            info.relayMode === RelayMode.ImagesEdits
              ? 'image_edit.completed'
              : 'image_generation.completed',
          index: i,
          ...entry,
        };
        await writeSseLine(res, `data: ${JSON.stringify(frame)}\n\n`);
        info.incrSendResponseCount();
      }
      await writeSseLine(res, 'data: [DONE]\n\n');
      if (!res.writableEnded) {
        res.end();
      }
    } else {
      res
        .status(upstreamResp.status || 200)
        .setHeader('Content-Type', 'application/json')
        .send(
          parsed.predictions === undefined && rawBytes.length > 0
            ? rawBytes
            : Buffer.from(JSON.stringify(parsed), 'utf8'),
        );
      info.incrSendResponseCount();
    }
  }

  return {usage, error: null};
}

/**
 * Handles upstream responses for `AudioSpeech`, `AudioTranscription`, and `AudioTranslation` (`ROADMAP.md:284`):
 * - `AudioSpeech` (non-streaming binary audio): parses output container duration -> `QuotaRound(ceil(duration) / 60 * 1000)`,
 *   falling back to ~1 token per 1,000 bytes (`Math.max(1, Math.round(bytes.length / 1000))`) when duration cannot be read.
 * - `AudioTranscription` / `AudioTranslation` (and SSE audio): uses up-front 1,000 tokens/min estimate as fallback,
 *   replacing it whenever upstream returns `usage` with `total_tokens > 0`.
 */
export async function handleAudioRelayResponse(params: {
  req: Request;
  res: Response;
  upstreamResp: globalThis.Response;
  info: RelayInfo;
  streamScannerMaxBufferMb: number;
  streamingTimeoutSeconds: number;
  pingIntervalEnabled: boolean;
  pingIntervalSeconds: number;
}): Promise<DoResponseResult> {
  const {req, res, upstreamResp, info} = params;
  const rawContentType = upstreamResp.headers.get('content-type') ?? '';
  const contentType = rawContentType.toLowerCase();

  // 1. SSE streaming audio / transcription response
  if (contentType.includes('text/event-stream')) {
    let upstreamUsage: Usage | null = null;
    await runStreamScannerHandler({
      req,
      res,
      upstreamResp,
      abortController: info.attemptAbortController,
      info,
      maxBufferMb: params.streamScannerMaxBufferMb,
      streamingTimeoutSeconds: params.streamingTimeoutSeconds,
      pingIntervalEnabled: params.pingIntervalEnabled,
      pingIntervalSeconds: params.pingIntervalSeconds,
      earlyKeepAlive: info.earlyKeepAlive as EarlyStreamKeepAlive | null,
      onDataLine: async (dataStr, ctrl) => {
        try {
          const parsed = JSON.parse(dataStr) as unknown;
          if (isPlainRecord(parsed) && isPlainRecord(parsed.usage)) {
            const u = parsed.usage;
            const pt =
              typeof u.prompt_tokens === 'number'
                ? u.prompt_tokens
                : typeof u.input_tokens === 'number'
                  ? u.input_tokens
                  : 0;
            const ct =
              typeof u.completion_tokens === 'number'
                ? u.completion_tokens
                : typeof u.output_tokens === 'number'
                  ? u.output_tokens
                  : 0;
            const tt =
              typeof u.total_tokens === 'number' ? u.total_tokens : pt + ct;
            if (tt > 0) {
              const outDetails = isPlainRecord(u.output_token_details)
                ? u.output_token_details
                : isPlainRecord(u.completion_tokens_details)
                  ? u.completion_tokens_details
                  : null;
              const outAudio =
                outDetails && typeof outDetails.audio_tokens === 'number'
                  ? outDetails.audio_tokens
                  : undefined;
              upstreamUsage = {
                prompt_tokens: pt,
                completion_tokens: ct,
                total_tokens: tt,
                ...(outAudio !== undefined
                  ? {completion_tokens_details: {audio_tokens: outAudio}}
                  : {}),
              };
            }
          }
        } catch {
          // Forward verbatim
        }
        if (!info.isChannelTest) {
          await ctrl.writeSseData(dataStr);
        }
      },
    });

    if (
      !info.isChannelTest &&
      hasSseHeadersCommitted(res) &&
      !res.writableEnded
    ) {
      res.end();
    }

    return {
      usage: upstreamUsage ?? {
        prompt_tokens: info.getEstimatePromptTokens(),
        completion_tokens: 0,
        total_tokens: info.getEstimatePromptTokens(),
      },
      error: null,
    };
  }

  const rawBytes = Buffer.from(await upstreamResp.arrayBuffer());
  info.setFirstResponseTime();

  // 2. Non-streaming `POST /v1/audio/speech`: binary audio output
  if (info.relayMode === RelayMode.AudioSpeech) {
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
        if (
          isPlainRecord(parsed) &&
          isPlainRecord(parsed.error) &&
          (parsed.error.message || parsed.error.type)
        ) {
          return {
            usage: null,
            error: NewApiError.fromOpenAIError(
              {
                message: String(parsed.error.message ?? 'Upstream audio error'),
                type: String(parsed.error.type ?? 'upstream_error'),
                code:
                  parsed.error.code !== undefined
                    ? String(parsed.error.code)
                    : undefined,
              },
              upstreamResp.status || 500,
            ),
          };
        }
      } catch {
        // Treat as binary payload
      }
    }

    let outputAudioTokens = 0;
    if (rawBytes.length > 0) {
      try {
        const outDurationSec = parseAudioContainerDurationSeconds(
          rawBytes,
          rawContentType,
        );
        outputAudioTokens = convertAudioDurationToTokens(outDurationSec);
      } catch {
        // Fallback when output audio duration cannot be parsed (`ROADMAP.md:284`: ~1 token per 1,000 bytes)
        outputAudioTokens = Math.max(1, Math.round(rawBytes.length / 1000));
      }
    }

    if (!info.isChannelTest) {
      res
        .status(upstreamResp.status || 200)
        .setHeader('Content-Type', rawContentType || 'audio/mpeg')
        .send(rawBytes);
      info.incrSendResponseCount();
    }

    const promptTokens = info.getEstimatePromptTokens();
    return {
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: outputAudioTokens,
        total_tokens: promptTokens + outputAudioTokens,
        ...(outputAudioTokens > 0
          ? {completion_tokens_details: {audio_tokens: outputAudioTokens}}
          : {}),
      },
      error: null,
    };
  }

  // 3. `POST /v1/audio/transcriptions` and `POST /v1/audio/translations` (JSON or plain text / SRT / VTT)
  let upstreamUsage: Usage | null = null;
  if (contentType.includes('application/json') || rawBytes[0] === 0x7b) {
    try {
      const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
      if (isPlainRecord(parsed)) {
        if (
          isPlainRecord(parsed.error) &&
          (parsed.error.message || parsed.error.type)
        ) {
          return {
            usage: null,
            error: NewApiError.fromOpenAIError(
              {
                message: String(parsed.error.message ?? 'Upstream audio error'),
                type: String(parsed.error.type ?? 'upstream_error'),
                code:
                  parsed.error.code !== undefined
                    ? String(parsed.error.code)
                    : undefined,
              },
              upstreamResp.status || 500,
            ),
          };
        }
        if (isPlainRecord(parsed.usage)) {
          const u = parsed.usage;
          const pt =
            typeof u.prompt_tokens === 'number'
              ? u.prompt_tokens
              : typeof u.input_tokens === 'number'
                ? u.input_tokens
                : 0;
          const ct =
            typeof u.completion_tokens === 'number'
              ? u.completion_tokens
              : typeof u.output_tokens === 'number'
                ? u.output_tokens
                : 0;
          const tt =
            typeof u.total_tokens === 'number' ? u.total_tokens : pt + ct;
          // Replace the 1,000 tokens/min duration estimate ONLY when upstream usage has `total_tokens > 0` (`ROADMAP.md:284`)
          if (tt > 0) {
            const inDetails = isPlainRecord(u.input_token_details)
              ? u.input_token_details
              : isPlainRecord(u.prompt_tokens_details)
                ? u.prompt_tokens_details
                : null;
            const inAudio =
              inDetails && typeof inDetails.audio_tokens === 'number'
                ? inDetails.audio_tokens
                : undefined;
            upstreamUsage = {
              prompt_tokens: pt || tt,
              completion_tokens: ct,
              total_tokens: tt,
              ...(inAudio !== undefined
                ? {prompt_tokens_details: {audio_tokens: inAudio}}
                : {}),
            };
          }
        }
      }
    } catch {
      // Non-JSON text/SRT/VTT response
    }
  }

  if (!info.isChannelTest) {
    res
      .status(upstreamResp.status || 200)
      .setHeader('Content-Type', rawContentType || 'application/json')
      .send(rawBytes);
    info.incrSendResponseCount();
  }

  const fallbackTokens = info.getEstimatePromptTokens();
  return {
    usage: upstreamUsage ?? {
      prompt_tokens: fallbackTokens,
      completion_tokens: 0,
      total_tokens: fallbackTokens,
    },
    error: null,
  };
}
