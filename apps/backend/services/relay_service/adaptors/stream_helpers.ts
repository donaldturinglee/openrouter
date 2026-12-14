import type {Response} from 'express';
import {
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  ResponsesBufferedAccumulator,
  convertResponse,
  convertStreamResponseChunk,
  createEmptyUsage,
  createOpenAIStreamResponse,
  finalizeStreamResponse,
  isPlainRecord,
  newResponseStreamState,
  type ChatCompletionsStreamResponse,
  type ChatToResponsesStreamEvent,
  type ClaudeResponse,
  type RelayFormat,
  type ResponsesStreamEvent,
  type Usage,
} from '@openrouter/relaykit';
import {count} from '@openrouter/tokenkit';

import {captureUpstreamRequestId} from '../../../framework/web/request_context.js';
import type {DoResponseResult, RelayInfo} from '../service/relay_info.js';
import {
  hasSseHeadersCommitted,
  runStreamScannerHandler,
  setEventStreamHeaders,
  writeSseLine,
} from '../service/stream_scanner.js';

/** Mutable state for `ChannelSettings.thinking_to_content` (`<think>...</think>` injection). */
export interface ThinkingToContentState {
  isFirstThinking: boolean;
  hasSentThinking: boolean;
  closedThinking: boolean;
}

/** Creates initial `ThinkingToContentState` for OpenAI SSE streaming. */
export function createThinkingToContentState(): ThinkingToContentState {
  return {
    isFirstThinking: true,
    hasSentThinking: false,
    closedThinking: false,
  };
}

/**
 * Applies `thinking_to_content` (`<think>\n...\n</think>\n`) on an OpenAI Chat stream chunk,
 * returning one or two chunks to emit downstream (`openai/relay-openai.go:42-102`).
 */
export function applyThinkingToContentOnChunk(
  chunk: ChatCompletionsStreamResponse,
  state: ThinkingToContentState,
): ChatCompletionsStreamResponse[] {
  const choice = chunk.choices?.[0];
  if (!choice?.delta) {
    return [chunk];
  }
  const delta = choice.delta;
  const thinking = delta.reasoning_content ?? delta.reasoning ?? '';
  const hasContent = typeof delta.content === 'string' && delta.content !== '';

  const out: ChatCompletionsStreamResponse[] = [];

  if (thinking !== '') {
    const wrapped = state.isFirstThinking ? `<think>\n${thinking}` : thinking;
    state.isFirstThinking = false;
    state.hasSentThinking = true;

    const copy = structuredClone(chunk);
    const copyDelta = copy.choices[0]!.delta;
    delete copyDelta.reasoning_content;
    delete copyDelta.reasoning;
    copyDelta.content = hasContent
      ? `${wrapped}\n</think>\n${delta.content}`
      : wrapped;
    if (hasContent) {
      state.closedThinking = true;
    }
    return [copy];
  }

  if (hasContent && state.hasSentThinking && !state.closedThinking) {
    state.closedThinking = true;
    out.push(
      createOpenAIStreamResponse({
        id: chunk.id,
        object: 'chat.completion.chunk',
        created: chunk.created,
        model: chunk.model,
        choices: [
          {
            index: choice.index ?? 0,
            delta: {content: '\n</think>\n'},
            finish_reason: null,
          },
        ],
      }),
    );
  }

  out.push(chunk);
  return out;
}

/** Writes a single converted stream item to `res` in the client's `RelayFormat` SSE framing. */
export async function writeFormattedStreamItem(
  res: Response,
  info: RelayInfo,
  clientFormat: RelayFormat,
  itemValue: unknown,
  thinkingState?: ThinkingToContentState,
): Promise<void> {
  if (info.earlyKeepAlive) {
    await info.earlyKeepAlive.stop();
    info.earlyKeepAlive = null;
  }
  setEventStreamHeaders(res);
  info.setFirstResponseTime();
  info.incrSendResponseCount();

  if (clientFormat === RELAY_FORMAT_CLAUDE) {
    const ev = itemValue as ClaudeResponse;
    const evType = ev.type || 'message';
    await writeSseLine(
      res,
      `event: ${evType}\ndata: ${JSON.stringify(ev)}\n\n`,
    );
    return;
  }

  if (clientFormat === RELAY_FORMAT_OPENAI_RESPONSES) {
    if (
      isPlainRecord(itemValue) &&
      typeof itemValue.type === 'string' &&
      isPlainRecord(itemValue.payload)
    ) {
      const wrapped = itemValue as unknown as ChatToResponsesStreamEvent;
      await writeSseLine(
        res,
        `event: ${wrapped.type}\ndata: ${JSON.stringify(wrapped.payload)}\n\n`,
      );
      return;
    }
    const ev = itemValue as ResponsesStreamEvent;
    const evType = ev.type || 'response.output_text.delta';
    await writeSseLine(
      res,
      `event: ${evType}\ndata: ${JSON.stringify(ev)}\n\n`,
    );
    return;
  }

  if (clientFormat === RELAY_FORMAT_GEMINI) {
    await writeSseLine(res, `data: ${JSON.stringify(itemValue)}\n\n`);
    return;
  }

  // OpenAI Chat / Completions format
  if (
    thinkingState &&
    info.channelMeta?.channelSetting.thinking_to_content &&
    isPlainRecord(itemValue) &&
    Array.isArray(itemValue.choices)
  ) {
    const transformed = applyThinkingToContentOnChunk(
      itemValue as unknown as ChatCompletionsStreamResponse,
      thinkingState,
    );
    for (const ch of transformed) {
      await writeSseLine(res, `data: ${JSON.stringify(ch)}\n\n`);
    }
    return;
  }

  await writeSseLine(res, `data: ${JSON.stringify(itemValue)}\n\n`);
}

/** Writes the terminal SSE marker if the client protocol uses `data: [DONE]` (`openai` & `openai_responses`). */
export async function writeFormattedStreamDone(
  res: Response,
  clientFormat: RelayFormat,
): Promise<void> {
  if (
    clientFormat === RELAY_FORMAT_OPENAI ||
    clientFormat === RELAY_FORMAT_OPENAI_RESPONSES
  ) {
    await writeSseLine(res, 'data: [DONE]\n\n');
  }
}

/**
 * Converts a non-streaming upstream DTO (`upstreamFormat`) to `info.relayFormat`,
 * writes the JSON response to `res`, and returns `DoResponseResult`.
 */
export function deliverConvertedSyncResponse(
  res: Response,
  upstreamResp: globalThis.Response,
  info: RelayInfo,
  upstreamDto: unknown,
  fallbackRawBytes?: Uint8Array,
  explicitUsage?: Usage | null,
): DoResponseResult {
  captureUpstreamRequestId(res.req, upstreamResp.headers);
  info.setFirstResponseTime();

  const clientFormat = info.relayFormat;
  const converted = convertResponse(info, clientFormat, upstreamDto);
  const usage = explicitUsage ?? converted.usage ?? createEmptyUsage();
  if (usage.prompt_tokens === 0 && info.getEstimatePromptTokens() > 0) {
    usage.prompt_tokens = info.getEstimatePromptTokens();
    usage.input_tokens = usage.prompt_tokens;
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  }

  // Preserve raw bytes when same-protocol OpenAI without force_format
  if (
    fallbackRawBytes &&
    converted.from === clientFormat &&
    !info.channelMeta?.channelSetting.force_format &&
    !info.channelMeta?.channelSetting.thinking_to_content
  ) {
    res
      .status(upstreamResp.status)
      .setHeader(
        'Content-Type',
        upstreamResp.headers.get('Content-Type') || 'application/json',
      )
      .send(Buffer.from(fallbackRawBytes));
    return {usage, error: null};
  }

  // Apply `thinking_to_content` (`<think>...</think>`) on non-streaming OpenAI Chat responses
  let payloadToSend: unknown = converted.value;
  if (
    clientFormat === RELAY_FORMAT_OPENAI &&
    info.channelMeta?.channelSetting.thinking_to_content &&
    isPlainRecord(payloadToSend) &&
    Array.isArray(payloadToSend.choices)
  ) {
    const cloned = structuredClone(payloadToSend);
    for (const ch of cloned.choices as Array<Record<string, unknown>>) {
      if (!isPlainRecord(ch.message)) {
        continue;
      }
      const msg = ch.message;
      const thinking =
        typeof msg.reasoning_content === 'string' &&
        msg.reasoning_content !== ''
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string' && msg.reasoning !== ''
            ? msg.reasoning
            : '';
      if (thinking !== '') {
        const prevContent = typeof msg.content === 'string' ? msg.content : '';
        msg.content =
          prevContent !== ''
            ? `<think>${thinking}</think>\n${prevContent}`
            : `<think>${thinking}</think>`;
        delete msg.reasoning_content;
        delete msg.reasoning;
      }
    }
    payloadToSend = cloned;
  }

  res
    .status(upstreamResp.status)
    .setHeader('Content-Type', 'application/json; charset=utf-8')
    .send(JSON.stringify(payloadToSend));
  return {usage, error: null};
}

/**
 * Drives `runStreamScannerHandler` over an upstream SSE stream in `upstreamFormat`,
 * converting chunks to `info.relayFormat` (or buffering via `ResponsesBufferedAccumulator`
 * when `!info.isStream` and `upstreamFormat === 'openai_responses'`).
 */
export async function deliverConvertedSseStream(params: {
  res: Response;
  upstreamResp: globalThis.Response;
  info: RelayInfo;
  upstreamFormat: RelayFormat;
  parseFrame: (dataPayload: string, eventName: string) => unknown | null;
  streamingTimeoutSeconds: number;
  maxBufferMb: number;
  pingEnabled: boolean;
  pingIntervalSeconds: number;
}): Promise<DoResponseResult> {
  const {res, upstreamResp, info, upstreamFormat, parseFrame} = params;
  captureUpstreamRequestId(res.req, upstreamResp.headers);

  // Buffered stream -> non-streaming client (`ResponsesBufferedAccumulator`)
  if (!info.isStream && upstreamFormat === RELAY_FORMAT_OPENAI_RESPONSES) {
    const bufferedAcc = new ResponsesBufferedAccumulator();
    let currentEventName = '';

    await runStreamScannerHandler({
      res,
      upstreamBody: upstreamResp.body,
      info,
      streamingTimeoutSeconds: params.streamingTimeoutSeconds,
      maxBufferMb: params.maxBufferMb,
      pingEnabled: false,
      pingIntervalSeconds: params.pingIntervalSeconds,
      abortAttempt: () => info.attemptAbortController.abort(),
      onLine: async (line) => {
        if (line.startsWith('event:')) {
          currentEventName = line.slice(6).trim();
          return true;
        }
        if (!line.startsWith('data:')) {
          return true;
        }
        const dataStr = line.slice(5).trim();
        if (dataStr === '' || dataStr === '[DONE]') {
          return dataStr !== '[DONE]';
        }
        const parsed = parseFrame(dataStr, currentEventName);
        currentEventName = '';
        if (parsed && isPlainRecord(parsed)) {
          bufferedAcc.observe(parsed as unknown as ResponsesStreamEvent);
        }
        return true;
      },
    });

    const assembled = bufferedAcc.buildResponse(info.getUpstreamModelName());
    return deliverConvertedSyncResponse(res, upstreamResp, info, assembled);
  }

  const clientFormat = info.relayFormat;
  const streamState = newResponseStreamState(upstreamFormat, clientFormat, {
    id: `resp_${info.requestId || Date.now()}`,
    model: info.originModelName,
    includeUsage: info.shouldIncludeUsage,
    emitSequenceNumber: clientFormat === RELAY_FORMAT_OPENAI_RESPONSES,
  });
  const thinkingState = createThinkingToContentState();
  let currentEventName = '';
  let rawAccumulatedText = '';

  await runStreamScannerHandler({
    res,
    upstreamBody: upstreamResp.body,
    info,
    streamingTimeoutSeconds: params.streamingTimeoutSeconds,
    maxBufferMb: params.maxBufferMb,
    pingEnabled: params.pingEnabled && !info.disablePing,
    pingIntervalSeconds: params.pingIntervalSeconds,
    abortAttempt: () => info.attemptAbortController.abort(),
    onLine: async (line) => {
      if (line.startsWith('event:')) {
        currentEventName = line.slice(6).trim();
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
        return false;
      }
      const frame = parseFrame(dataStr, currentEventName);
      currentEventName = '';
      if (!frame) {
        return true;
      }

      // Same-protocol fast path for OpenAI when force_format and thinking_to_content are off
      if (
        upstreamFormat === RELAY_FORMAT_OPENAI &&
        clientFormat === RELAY_FORMAT_OPENAI &&
        !info.channelMeta?.channelSetting.force_format &&
        !info.channelMeta?.channelSetting.thinking_to_content
      ) {
        if (info.earlyKeepAlive) {
          await info.earlyKeepAlive.stop();
          info.earlyKeepAlive = null;
        }
        setEventStreamHeaders(res);
        info.setFirstResponseTime();
        // Record usage via passthrough state
        const results = convertStreamResponseChunk(info, streamState, frame);
        if (isPlainRecord(frame) && Array.isArray(frame.choices)) {
          const d = (frame.choices[0] as Record<string, unknown> | undefined)
            ?.delta as Record<string, unknown> | undefined;
          if (typeof d?.content === 'string') {
            rawAccumulatedText += d.content;
          }
        }
        if (results.length > 0) {
          await writeSseLine(res, `data: ${dataStr}\n\n`);
        }
        return true;
      }

      const convertedItems = convertStreamResponseChunk(
        info,
        streamState,
        frame,
      );
      for (const item of convertedItems) {
        await writeFormattedStreamItem(
          res,
          info,
          clientFormat,
          item.value,
          thinkingState,
        );
      }
      return true;
    },
  });

  const tailItems = finalizeStreamResponse(info, streamState);
  for (const item of tailItems) {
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
  if (hasSseHeadersCommitted(res) && !res.writableEnded) {
    res.end();
  }

  let finalUsage = streamState.usage();
  if (
    !finalUsage ||
    (finalUsage.prompt_tokens === 0 && finalUsage.completion_tokens === 0)
  ) {
    const textForCount = streamState.usageText() || rawAccumulatedText;
    const compTokens =
      textForCount !== ''
        ? count(info.getUpstreamModelName(), textForCount)
        : 0;
    finalUsage = {
      prompt_tokens: info.getEstimatePromptTokens(),
      completion_tokens: compTokens,
      total_tokens: info.getEstimatePromptTokens() + compTokens,
    };
  } else if (
    finalUsage.prompt_tokens === 0 &&
    info.getEstimatePromptTokens() > 0
  ) {
    finalUsage = {
      ...finalUsage,
      prompt_tokens: info.getEstimatePromptTokens(),
      total_tokens:
        info.getEstimatePromptTokens() + finalUsage.completion_tokens,
    };
  }

  return {usage: finalUsage, error: null};
}
