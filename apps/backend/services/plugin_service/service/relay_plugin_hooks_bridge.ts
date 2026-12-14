import type {Request, Response} from 'express';
import {NewApiError} from '@openrouter/relaykit';

import {sendOpenAiError} from '../../../framework/security/token_auth_middleware.js';
import {getOrLoadRequestBodyStorage} from '../../../framework/web/body_storage.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {getRequestContext} from '../../../framework/web/request_context.js';
import type {RequestPluginHooks} from '../../relay_service/service/http_transport.js';
import type {RequestPluginHeaderEffect} from '../../relay_service/service/param_override.js';
import type {RelayInfo} from '../../relay_service/service/relay_info.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {AsyncTaskAndPluginService} from './async_task_and_plugin_service.js';
import type {RequestPluginPipelineService} from './request_plugin_pipeline.js';

function extractFlatReqHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') {
      out[k.toLowerCase()] = v;
    } else if (Array.isArray(v) && v.length > 0) {
      out[k.toLowerCase()] = v.join(', ');
    }
  }
  return out;
}

async function readRelayJsonBody(
  req: Request,
  optionCenter: OptionCenter,
): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  const carrier = req as Request & {rawBodyBuffer?: Buffer};
  if (carrier.rawBodyBuffer && carrier.rawBodyBuffer.byteLength > 0) {
    try {
      return JSON.parse(carrier.rawBodyBuffer.toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      return {};
    }
  }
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
  const bytes = await storage.bytes();
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function rewriteSseDeltaPayload(
  parsedEvent: Record<string, unknown>,
  newText: string,
): Record<string, unknown> {
  const copy = structuredClone(parsedEvent);
  if (Array.isArray(copy.choices) && copy.choices[0]) {
    const ch0 = copy.choices[0] as Record<string, unknown>;
    if (ch0.delta && typeof ch0.delta === 'object') {
      (ch0.delta as Record<string, unknown>).content = newText;
    }
  } else if (
    copy.delta &&
    typeof copy.delta === 'object' &&
    typeof (copy.delta as Record<string, unknown>).text === 'string'
  ) {
    (copy.delta as Record<string, unknown>).text = newText;
  } else if (typeof copy.delta === 'string') {
    copy.delta = newText;
  }
  return copy;
}

function extractSseDeltaText(
  parsedEvent: Record<string, unknown>,
): string | null {
  if (Array.isArray(parsedEvent.choices) && parsedEvent.choices[0]) {
    const ch0 = parsedEvent.choices[0] as Record<string, unknown>;
    if (ch0.delta && typeof ch0.delta === 'object') {
      const c = (ch0.delta as Record<string, unknown>).content;
      if (typeof c === 'string') return c;
    }
  }
  if (
    parsedEvent.delta &&
    typeof parsedEvent.delta === 'object' &&
    typeof (parsedEvent.delta as Record<string, unknown>).text === 'string'
  ) {
    return (parsedEvent.delta as Record<string, unknown>).text as string;
  }
  if (typeof parsedEvent.delta === 'string') {
    return parsedEvent.delta;
  }
  return null;
}

/**
 * Composes Phase 9's 6-stage `RequestPluginPipelineService` and host protocol bridges (`openai_responses`,
 * `openai_image`, `:predictLongRunning`) into `RequestPluginHooks`, chaining any custom `userHooks` passed to `createApp`.
 */
export function buildPhase9RequestPluginHooks(deps: {
  requestPipeline: RequestPluginPipelineService;
  taskPluginService: AsyncTaskAndPluginService;
  optionCenter: OptionCenter;
  tokenAuthMiddleware: (
    req: Request,
    res: Response,
    next: (err?: unknown) => void,
  ) => void;
  userHooks?: RequestPluginHooks;
}): RequestPluginHooks {
  const {requestPipeline, taskPluginService, optionCenter, userHooks} = deps;

  return {
    ingress: async (req, format, rawBody) => {
      let current = rawBody;
      const ra = getRequestContext(req).relayAuth;
      const instances = requestPipeline.getConfiguredInstances();
      if (instances.length > 0) {
        const res = await requestPipeline.runBodyStage({
          stage: 'ingress',
          stageGuard: 'ingress',
          rawBodyJson: current,
          headers: extractFlatReqHeaders(req),
          ...(ra?.usingGroup ? {userGroup: ra.usingGroup} : {}),
        });
        current = res.rawBodyJson;
      }
      if (userHooks?.ingress) {
        current = await userHooks.ingress(req, format, current);
      }
      return current;
    },

    ...(userHooks?.request ? {request: userHooks.request} : {}),

    outbound: async (req, info, jsonBody) => {
      let currentBody = jsonBody;
      const headerEffects: RequestPluginHeaderEffect[] = [];

      const instances = requestPipeline.getConfiguredInstances();
      if (instances.length > 0) {
        const initialHeaders = extractFlatReqHeaders(req);
        const lateRes = await requestPipeline.runBodyStage({
          stage: 'late_ingress',
          stageGuard: 'priced_late_ingress',
          rawBodyJson: currentBody,
          headers: initialHeaders,
          userGroup: info.usingGroup,
          channelId: info.getChannelId(),
        });
        const outRes = await requestPipeline.runBodyStage({
          stage: 'outbound',
          stageGuard: 'outbound',
          rawBodyJson: lateRes.rawBodyJson,
          headers: lateRes.headers,
          userGroup: info.usingGroup,
          channelId: info.getChannelId(),
        });
        currentBody = outRes.rawBodyJson;

        for (const [hk, hv] of Object.entries(outRes.headers)) {
          if (initialHeaders[hk] !== hv) {
            headerEffects.push({action: 'set', name: hk, value: hv});
          }
        }
        for (const oldHk of Object.keys(initialHeaders)) {
          if (!(oldHk in outRes.headers)) {
            headerEffects.push({action: 'remove', name: oldHk});
          }
        }
      }

      if (userHooks?.outbound) {
        const customOut = await userHooks.outbound(req, info, currentBody);
        currentBody = customOut.jsonBody;
        if (customOut.headerEffects) {
          headerEffects.push(...customOut.headerEffects);
        }
      }

      return {jsonBody: currentBody, headerEffects};
    },

    ...(userHooks?.passThrough ? {passThrough: userHooks.passThrough} : {}),

    egress: async (req, info, finalJsonBody, headerEffects) => {
      const instances = requestPipeline.getConfiguredInstances();
      if (instances.length > 0) {
        await requestPipeline.runBodyStage({
          stage: 'egress',
          stageGuard: 'unrestricted',
          rawBodyJson: finalJsonBody,
          userGroup: info.usingGroup,
          channelId: info.getChannelId(),
        });
      }
      if (userHooks?.egress) {
        await userHooks.egress(req, info, finalJsonBody, headerEffects);
      }
    },

    transformUpstreamResponse: async (
      req: Request,
      info: RelayInfo,
      upstreamResp: globalThis.Response,
    ): Promise<globalThis.Response> => {
      if (userHooks?.transformUpstreamResponse) {
        return userHooks.transformUpstreamResponse(req, info, upstreamResp);
      }
      const instances = requestPipeline.getConfiguredInstances();
      if (instances.length === 0) {
        return upstreamResp;
      }

      const ct = (upstreamResp.headers.get('content-type') ?? '').toLowerCase();
      const isSse = ct.includes('text/event-stream') || info.isStream;

      if (!isSse) {
        const rawText = await upstreamResp.text();
        let parsed: Record<string, unknown> | null = null;
        try {
          const obj = JSON.parse(rawText) as unknown;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }

        if (!parsed) {
          const inspected = await requestPipeline.inspectReplyText({
            text: rawText,
            userGroup: info.usingGroup,
            channelId: info.getChannelId(),
          });
          if (inspected.blockedReason) {
            throw new NewApiError(inspected.blockedReason, {
              statusCode: 400,
              errorCode: 'response_rejected',
              errorType: 'invalid_request_error',
              skipRetry: true,
            });
          }
          return new globalThis.Response(inspected.text, {
            status: upstreamResp.status,
            statusText: upstreamResp.statusText,
            headers: upstreamResp.headers,
          });
        }

        // Inspect OpenAI `choices[*].message.content`, Anthropic `content[*].text`, or Responses `output`
        if (Array.isArray(parsed.choices)) {
          for (const ch of parsed.choices) {
            if (ch && typeof ch === 'object') {
              const msg = (ch as Record<string, unknown>).message;
              if (
                msg &&
                typeof msg === 'object' &&
                typeof (msg as Record<string, unknown>).content === 'string'
              ) {
                const inspected = await requestPipeline.inspectReplyText({
                  text: (msg as Record<string, unknown>).content as string,
                  userGroup: info.usingGroup,
                  channelId: info.getChannelId(),
                });
                if (inspected.blockedReason) {
                  throw new NewApiError(inspected.blockedReason, {
                    statusCode: 400,
                    errorCode: 'response_rejected',
                    errorType: 'invalid_request_error',
                    skipRetry: true,
                  });
                }
                (msg as Record<string, unknown>).content = inspected.text;
              }
            }
          }
        }
        if (Array.isArray(parsed.content)) {
          for (const blk of parsed.content) {
            if (
              blk &&
              typeof blk === 'object' &&
              typeof (blk as Record<string, unknown>).text === 'string'
            ) {
              const inspected = await requestPipeline.inspectReplyText({
                text: (blk as Record<string, unknown>).text as string,
                userGroup: info.usingGroup,
                channelId: info.getChannelId(),
              });
              if (inspected.blockedReason) {
                throw new NewApiError(inspected.blockedReason, {
                  statusCode: 400,
                  errorCode: 'response_rejected',
                  errorType: 'invalid_request_error',
                  skipRetry: true,
                });
              }
              (blk as Record<string, unknown>).text = inspected.text;
            }
          }
        }

        const finalBody = JSON.stringify(parsed);
        requestPipeline.enqueueReportStage({
          requestId: getRequestContext(req).requestId || '',
          model: info.originModelName,
          userGroup: info.usingGroup,
          channelId: info.getChannelId(),
          statusCode: upstreamResp.status,
          requestBodyJson: '{}',
          responseBodyCapture: finalBody,
        });

        const nextHeaders = new Headers(upstreamResp.headers);
        nextHeaders.delete('content-length');
        return new globalThis.Response(finalBody, {
          status: upstreamResp.status,
          statusText: upstreamResp.statusText,
          headers: nextHeaders,
        });
      }

      // SSE Streaming `reply` with UTF-16 sliding hold-back window (`ROADMAP.md:382-383, 399`)!
      const filter = requestPipeline.createStreamingReplyFilter({
        userGroup: info.usingGroup,
        channelId: info.getChannelId(),
      });
      if (!filter || !upstreamResp.body) {
        return upstreamResp;
      }

      const reader = upstreamResp.body.getReader();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let lineBuf = '';
      let lastDeltaTemplate: Record<string, unknown> | null = null;

      const transformedStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (true) {
            const nlIdx = lineBuf.indexOf('\n');
            if (nlIdx !== -1) {
              const rawLine = lineBuf.slice(0, nlIdx).replace(/\r$/, '');
              lineBuf = lineBuf.slice(nlIdx + 1);

              if (!rawLine.startsWith('data:')) {
                controller.enqueue(encoder.encode(`${rawLine}\n`));
                continue;
              }

              const dataStr = rawLine.slice(5).trim();
              if (dataStr === '[DONE]') {
                const flushed = await filter.flushFinal();
                if (flushed.action === 'stop') {
                  const errPayload = JSON.stringify({
                    error: {
                      message: flushed.reason,
                      type: 'invalid_request_error',
                      code: 'response_rejected',
                    },
                  });
                  controller.enqueue(
                    encoder.encode(`data: ${errPayload}\n\ndata: [DONE]\n\n`),
                  );
                  controller.close();
                  return;
                }
                if (flushed.text && lastDeltaTemplate) {
                  const tailEvent = rewriteSseDeltaPayload(
                    lastDeltaTemplate,
                    flushed.text,
                  );
                  controller.enqueue(
                    encoder.encode(`data: ${JSON.stringify(tailEvent)}\n\n`),
                  );
                }
                controller.enqueue(encoder.encode('data: [DONE]\n'));
                continue;
              }

              let parsedEv: Record<string, unknown> | null = null;
              try {
                const obj = JSON.parse(dataStr) as unknown;
                if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                  parsedEv = obj as Record<string, unknown>;
                }
              } catch {
                parsedEv = null;
              }

              if (!parsedEv) {
                controller.enqueue(encoder.encode(`${rawLine}\n`));
                continue;
              }

              const deltaText = extractSseDeltaText(parsedEv);
              if (deltaText === null) {
                // Flush any held-back prefix before non-content finish/usage chunk so ordering stays intact!
                if (
                  Array.isArray(parsedEv.choices) &&
                  parsedEv.choices[0] &&
                  (parsedEv.choices[0] as Record<string, unknown>).finish_reason
                ) {
                  const flushed = await filter.flushFinal();
                  if (flushed.action === 'stop') {
                    const errPayload = JSON.stringify({
                      error: {
                        message: flushed.reason,
                        type: 'invalid_request_error',
                        code: 'response_rejected',
                      },
                    });
                    controller.enqueue(
                      encoder.encode(`data: ${errPayload}\n\ndata: [DONE]\n\n`),
                    );
                    controller.close();
                    return;
                  }
                  if (flushed.text && lastDeltaTemplate) {
                    const tailEv = rewriteSseDeltaPayload(
                      lastDeltaTemplate,
                      flushed.text,
                    );
                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify(tailEv)}\n\n`),
                    );
                  }
                }
                controller.enqueue(encoder.encode(`${rawLine}\n`));
                continue;
              }

              lastDeltaTemplate = parsedEv;
              const pushed = await filter.pushDelta(deltaText);
              if (pushed.action === 'stop') {
                const errPayload = JSON.stringify({
                  error: {
                    message: pushed.reason,
                    type: 'invalid_request_error',
                    code: 'response_rejected',
                  },
                });
                controller.enqueue(
                  encoder.encode(`data: ${errPayload}\n\ndata: [DONE]\n\n`),
                );
                await reader.cancel().catch(() => undefined);
                controller.close();
                return;
              }

              if (pushed.text.length > 0) {
                const rewritten = rewriteSseDeltaPayload(parsedEv, pushed.text);
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify(rewritten)}\n`),
                );
              }
              continue;
            }

            const {done, value} = await reader.read();
            if (done) {
              lineBuf += decoder.decode();
              const flushed = await filter.flushFinal();
              if (flushed.action === 'stop') {
                const errPayload = JSON.stringify({
                  error: {
                    message: flushed.reason,
                    type: 'invalid_request_error',
                    code: 'response_rejected',
                  },
                });
                controller.enqueue(
                  encoder.encode(`data: ${errPayload}\n\ndata: [DONE]\n\n`),
                );
              } else if (flushed.text && lastDeltaTemplate) {
                const tailEv = rewriteSseDeltaPayload(
                  lastDeltaTemplate,
                  flushed.text,
                );
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify(tailEv)}\n\n`),
                );
              }
              if (lineBuf.length > 0) {
                controller.enqueue(encoder.encode(lineBuf));
                lineBuf = '';
              }
              controller.close();
              return;
            }
            lineBuf += decoder.decode(value, {stream: true});
          }
        },
      });

      const nextHeaders = new Headers(upstreamResp.headers);
      nextHeaders.delete('content-length');
      return new globalThis.Response(transformedStream, {
        status: upstreamResp.status,
        statusText: upstreamResp.statusText,
        headers: nextHeaders,
      });
    },

    openAiResponsesBackground: async (req, res) => {
      if (userHooks?.openAiResponsesBackground) {
        const customHandled = await userHooks.openAiResponsesBackground(
          req,
          res,
        );
        if (customHandled) return true;
      }
      const body = await readRelayJsonBody(req, optionCenter);
      if (body.background !== true) {
        return false;
      }
      const ra = getRequestContext(req).relayAuth;
      if (!ra) {
        sendOpenAiError(res, 401, 'Unauthorized');
        return true;
      }

      let releaseSlot: (() => void) | null = null;
      try {
        releaseSlot = taskPluginService.acquireResponsesObservationSlot({
          pluginKey: 'openai_responses',
          userId: ra.user.id,
          tokenId: ra.token.id,
        });
      } catch (err) {
        if (err instanceof ResponseError && err.statusCode === 429) {
          sendOpenAiError(res, 429, err.message, 'rate_limit_exceeded');
          return true;
        }
        throw err;
      }

      try {
        const submitted = await taskPluginService.submitAsyncTask({
          pluginKey: 'openai_responses',
          relayAuth: ra,
          body,
          headers: extractFlatReqHeaders(req),
          taskIdPrefix: 'resp',
        });
        res.status(200).json({
          id: submitted.task!.taskId,
          object: 'response',
          model: submitted.task!.model,
          status: 'in_progress',
        });
        return true;
      } catch (err) {
        releaseSlot();
        throw err;
      } finally {
        // Hold observation slot only if `hold_observation_ms` is requested in tests, else release on submission complete
        const holdMs = Number(body._hold_observation_ms ?? 0);
        if (holdMs > 0) {
          setTimeout(() => releaseSlot?.(), Math.min(5000, holdMs)).unref?.();
        } else {
          releaseSlot?.();
        }
      }
    },

    openAiImage: async (req, res) => {
      if (userHooks?.openAiImage) {
        const customHandled = await userHooks.openAiImage(req, res);
        if (customHandled) return true;
      }
      if (taskPluginService.currentRoutingGeneration.generation === 0) {
        await taskPluginService.reloadRoutingGeneration();
      }
      const bridge =
        taskPluginService.currentRoutingGeneration.pluginsByKey.get(
          'openai_image',
        );
      if (
        !bridge ||
        !bridge.enabled ||
        !bridge.active ||
        (bridge.meta.models ?? []).length === 0
      ) {
        return false;
      }
      const body = await readRelayJsonBody(req, optionCenter);
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      if (!model || !(bridge.meta.models ?? []).includes(model)) {
        return false;
      }
      const ra = getRequestContext(req).relayAuth;
      if (!ra) return false;

      const submitted = await taskPluginService.submitAsyncTask({
        pluginKey: 'openai_image',
        relayAuth: ra,
        body,
        headers: extractFlatReqHeaders(req),
        taskIdPrefix: 'imgtask',
      });
      const polled = await taskPluginService.pollSingleTask(submitted.task!);
      let parsedData: {data?: unknown[]; url?: string} = {};
      try {
        parsedData = JSON.parse(polled.task.data || '{}') as typeof parsedData;
      } catch {
        parsedData = {};
      }
      res.status(200).json({
        created: polled.task.finishTime || polled.task.submitTime,
        data: Array.isArray(parsedData.data)
          ? parsedData.data
          : [{url: parsedData.url ?? ''}],
      });
      return true;
    },

    predictLongRunning: async (req, res) => {
      if (userHooks?.predictLongRunning) {
        return userHooks.predictLongRunning(req, res);
      }
      const pathname = (req.originalUrl || req.url).split('?')[0] || req.path;
      const m = /^\/v1beta\/models\/([^/:]+):predictLongRunning$/.exec(
        pathname,
      );
      const model = m?.[1] ? decodeURIComponent(m[1]) : '';
      if (!model) {
        return false;
      }
      if (taskPluginService.currentRoutingGeneration.generation === 0) {
        await taskPluginService.reloadRoutingGeneration();
      }
      const matchedPlugin =
        taskPluginService.currentRoutingGeneration.pluginsByModel.get(model);
      if (!matchedPlugin || !matchedPlugin.enabled || !matchedPlugin.active) {
        return false;
      }

      // Run TokenAuth after confirming an enabled plugin handles this `:predictLongRunning` model (`ROADMAP.md:388`)!
      await new Promise<void>((resolve, reject) => {
        deps.tokenAuthMiddleware(req, res, (err?: unknown) => {
          if (err) reject(err);
          else resolve();
        });
      });
      if (res.headersSent) return true;
      const ra = getRequestContext(req).relayAuth;
      if (!ra) {
        sendOpenAiError(res, 401, 'Unauthorized');
        return true;
      }

      const body = await readRelayJsonBody(req, optionCenter);
      const submitted = await taskPluginService.submitAsyncTask({
        pluginKey: matchedPlugin.key,
        relayAuth: ra,
        body: {...body, model},
        headers: extractFlatReqHeaders(req),
        action: 'predictLongRunning',
        taskIdPrefix: 'op',
      });
      res.status(200).json({
        name: `operations/${submitted.task!.taskId}`,
        done: false,
        metadata: {task_id: submitted.task!.taskId, model},
      });
      return true;
    },
  };
}
