import {
  claudeUsageFromOpenAI,
  usageFromChatUsage,
  usageFromResponsesUsage,
} from './billing_usage.js';
import {
  isClaudeThinkingAdapterEnabled,
  isResponsesCustomTool,
  namespacedToolName,
  resolveClaudeDefaultMaxTokens,
  resolveUpstreamModelName,
  restoreResponsesToolName,
  type ConvMeta,
  type ResponsesToolState,
} from './convmeta.js';
import {claudeMediaBlockFromBase64} from './convert_claude_openai.js';
import {
  isGeminiSupportedMimeType,
  wrapGeminiFunctionResponseMap,
} from './convert_gemini_openai.js';
import {
  createOpenAIChatRequest,
  createOpenAIStreamResponse,
  createOpenAITextResponse,
  mergeUsageNonZero,
  parseDataUrlOrUrl,
  type ChatCompletionsStreamResponse,
  type ChatMessage,
  type GeneralOpenAIRequest,
  type MediaContentPart,
  type OpenAITextResponse,
  type ToolCallRequest,
  type ToolCallResponse,
  type Usage,
} from './dto.js';
import {
  claudeSourceToFileSource,
  createClaudeRequest,
  createClaudeResponse,
  type ClaudeMediaMessage,
  type ClaudeMessage,
  type ClaudeRequest,
  type ClaudeResponse,
} from './dto_claude.js';
import {
  normalizeGeminiChatRequest,
  type GeminiChatContent,
  type GeminiChatRequest,
  type GeminiPart,
} from './dto_gemini.js';
import {
  createOpenAIResponsesRequest,
  createOpenAIResponsesResponse,
  createResponsesStreamEvent,
  normalizeResponsesOutputForJson,
  type ChatToResponsesStreamEvent,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  type ResponsesOutput,
  type ResponsesStreamEvent,
} from './dto_responses.js';
import {resolveBase64Data} from './media.js';
import {
  openAIFinishReasonToClaudeStopReason,
  openAIFinishReasonToResponsesStatus,
  responsesStatusToOpenAIFinishReason,
} from './reasonmap.js';
import {
  applyReasoningToClaude,
  applyReasoningToGemini,
  applyReasoningToOpenAIChat,
  applyReasoningToOpenAIResponses,
  effectiveEffort,
  fromClaude,
  fromOpenAIChat,
  fromOpenAIResponses,
  mergeExplicitAndSuffix,
  parseClaudeModelSuffix,
} from './reasoning.js';
import {cleanGeminiSchema, hasGeminiSchemaMisfits} from './toolconv.js';
import {
  CONVERSION_DIAGNOSTIC_ERROR,
  CONVERSION_DIAGNOSTIC_WARNING,
  type ConversionDiagnostic,
  type FileSource,
} from './types.js';
import {
  decodeBase64Text,
  generateHexId,
  isPlainRecord,
  isTextMimeType,
  normalizeMimeType,
  runeSlice,
  unixNowSeconds,
} from './util.js';

const GEMINI_THOUGHT_SIGNATURE_BYPASS = 'context_engineering_is_the_way_to_go';

const GEMINI_HARM_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
] as const;

function isNonEmptyStatefulValue(val: unknown): boolean {
  if (val === undefined || val === null) {
    return false;
  }
  if (typeof val === 'string') {
    return val.trim() !== '';
  }
  if (Array.isArray(val)) {
    return val.length > 0;
  }
  if (isPlainRecord(val)) {
    return Object.keys(val).length > 0;
  }
  return true;
}

/** Rejects stateful `/v1/responses` fields that cannot be converted to stateless upstream APIs. */
export function validateResponsesStatefulFields(
  req: OpenAIResponsesRequest,
): void {
  const unsupported: string[] = [];
  if (isNonEmptyStatefulValue(req.conversation)) {
    unsupported.push('conversation');
  }
  if (isNonEmptyStatefulValue(req.previous_response_id)) {
    unsupported.push('previous_response_id');
  }
  if (isNonEmptyStatefulValue(req.prompt)) {
    unsupported.push('prompt');
  }
  if (isNonEmptyStatefulValue(req.context_management)) {
    unsupported.push('context_management');
  }
  if (unsupported.length > 0) {
    throw new Error(
      `responses to chat conversion does not support stateful fields: ${unsupported.join(', ')}`,
    );
  }
}

function normalizeResponsesImageDetail(detail: unknown): string {
  if (typeof detail !== 'string') {
    return 'auto';
  }
  const d = detail.trim().toLowerCase();
  if (d === 'low' || d === 'high' || d === 'auto' || d === 'original') {
    return d;
  }
  return 'auto';
}

function extractInstructionsString(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return '';
  }
  if (typeof raw === 'string') {
    return raw;
  }
  throw new Error('invalid instructions: expected string');
}

function parseInputItems(rawInput: unknown): Array<Record<string, unknown>> {
  if (rawInput === undefined || rawInput === null) {
    return [];
  }
  if (typeof rawInput === 'string') {
    return [{role: 'user', content: rawInput}];
  }
  if (!Array.isArray(rawInput)) {
    throw new Error('invalid responses input: expected string or array');
  }
  const items: Array<Record<string, unknown>> = [];
  for (const elem of rawInput) {
    if (isPlainRecord(elem)) {
      items.push(elem);
    } else if (typeof elem === 'string') {
      items.push({role: 'user', content: elem});
    }
  }
  return items;
}

function extractCallId(item: Record<string, unknown>): string {
  if (typeof item.call_id === 'string' && item.call_id.trim() !== '') {
    return item.call_id.trim();
  }
  if (typeof item.id === 'string' && item.id.trim() !== '') {
    return item.id.trim();
  }
  return `call_${generateHexId()}`;
}

function extractResponsesCallName(item: Record<string, unknown>): string {
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const ns = typeof item.namespace === 'string' ? item.namespace.trim() : '';
  return namespacedToolName(ns, name);
}

function stringifyArgumentsField(rawArgs: unknown): string {
  if (typeof rawArgs === 'string') {
    return rawArgs;
  }
  if (rawArgs === undefined || rawArgs === null) {
    return '{}';
  }
  return JSON.stringify(rawArgs);
}

function objectValueFromField(
  rawVal: unknown,
  fallbackKey = 'arguments',
): Record<string, unknown> {
  if (isPlainRecord(rawVal)) {
    return {...rawVal};
  }
  if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    if (trimmed === '') {
      return {};
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed)) {
        return parsed;
      }
      return {[fallbackKey]: parsed};
    } catch {
      return {[fallbackKey]: rawVal};
    }
  }
  if (rawVal === undefined || rawVal === null) {
    return {};
  }
  return {[fallbackKey]: rawVal};
}

function responsesContentPartToFileSource(part: Record<string, unknown>): {
  source?: FileSource;
  filename?: string;
  fileId?: string;
} {
  const pType = typeof part.type === 'string' ? part.type.trim() : '';
  if (pType === 'input_image') {
    const img = part.image_url;
    const urlStr =
      typeof img === 'string'
        ? img
        : isPlainRecord(img) && typeof img.url === 'string'
          ? img.url
          : '';
    if (urlStr === '') {
      return {};
    }
    return {source: parseDataUrlOrUrl(urlStr)};
  }
  if (pType === 'input_file') {
    const filename =
      typeof part.filename === 'string' && part.filename !== ''
        ? part.filename
        : undefined;
    const fileId =
      typeof part.file_id === 'string' && part.file_id !== ''
        ? part.file_id
        : undefined;
    const dataOrUrl =
      typeof part.file_data === 'string' && part.file_data !== ''
        ? part.file_data
        : typeof part.file_url === 'string' && part.file_url !== ''
          ? part.file_url
          : '';
    if (dataOrUrl === '') {
      return {filename, fileId};
    }
    return {source: parseDataUrlOrUrl(dataOrUrl), filename, fileId};
  }
  if (pType === 'input_audio') {
    const aud = isPlainRecord(part.input_audio) ? part.input_audio : undefined;
    if (!aud || typeof aud.data !== 'string' || aud.data === '') {
      return {};
    }
    const fmt =
      typeof aud.format === 'string' && aud.format !== '' ? aud.format : 'wav';
    return {source: {base64Data: aud.data, mimeType: `audio/${fmt}`}};
  }
  if (pType === 'input_video') {
    const vid = part.video_url;
    const urlStr =
      typeof vid === 'string'
        ? vid
        : isPlainRecord(vid) && typeof vid.url === 'string'
          ? vid.url
          : '';
    if (urlStr === '') {
      return {};
    }
    return {source: parseDataUrlOrUrl(urlStr)};
  }
  return {};
}

function extractChatStringText(content: ChatMessage['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text!)
      .join('\n');
  }
  return '';
}

/**
 * Direct Request Converter: `openai -> openai_responses` (`ChatCompletionsRequestToResponsesRequest`).
 */
export async function openAIChatRequestToResponses(
  req: GeneralOpenAIRequest,
  info: ConvMeta | null | undefined,
): Promise<{
  value: OpenAIResponsesRequest;
  diagnostics: ConversionDiagnostic[];
}> {
  if (!req) {
    throw new Error('request is nil');
  }
  const model = resolveUpstreamModelName(info, req.model) || req.model;
  if (!model || model.trim() === '') {
    throw new Error('model is required');
  }
  if (req.n !== undefined && req.n > 1) {
    throw new Error('n>1 is not supported in responses compatibility mode');
  }

  const diagnostics: ConversionDiagnostic[] = [];
  const instructionsParts: string[] = [];
  const inputItems: Array<Record<string, unknown>> = [];

  for (const msg of req.messages ?? []) {
    if (!msg || typeof msg !== 'object') {
      continue;
    }
    const role = (msg.role ?? 'user').trim().toLowerCase() || 'user';

    if (role === 'system' || role === 'developer') {
      const sysText = extractChatStringText(msg.content).trim();
      if (sysText !== '') {
        instructionsParts.push(sysText);
      }
      continue;
    }

    if (role === 'tool' || role === 'function') {
      const output =
        msg.content === undefined || msg.content === null
          ? ''
          : typeof msg.content === 'string'
            ? msg.content
            : JSON.stringify(msg.content);
      if (!msg.tool_call_id || msg.tool_call_id.trim() === '') {
        inputItems.push({
          role: 'user',
          content: `[tool_output_missing_call_id] ${output}`,
        });
      } else {
        inputItems.push({
          type: 'function_call_output',
          call_id: msg.tool_call_id,
          output,
        });
      }
      continue;
    }

    const emitAssistantTools = () => {
      if (role !== 'assistant' || !Array.isArray(msg.tool_calls)) {
        return;
      }
      for (const tc of msg.tool_calls) {
        if (!tc?.function?.name) {
          continue;
        }
        const callId = tc.id || `call_${generateHexId()}`;
        inputItems.push({
          type: 'function_call',
          call_id: callId,
          name: tc.function.name,
          arguments: tc.function.arguments ?? '{}',
        });
      }
    };

    if (msg.content === undefined || msg.content === null) {
      if (
        role !== 'assistant' ||
        !Array.isArray(msg.tool_calls) ||
        msg.tool_calls.length === 0
      ) {
        inputItems.push({role, content: ''});
      }
      emitAssistantTools();
      continue;
    }

    if (typeof msg.content === 'string') {
      if (
        msg.content !== '' ||
        role !== 'assistant' ||
        !Array.isArray(msg.tool_calls) ||
        msg.tool_calls.length === 0
      ) {
        inputItems.push({role, content: msg.content});
      }
      emitAssistantTools();
      continue;
    }

    if (Array.isArray(msg.content)) {
      const parts: Array<Record<string, unknown>> = [];
      for (const part of msg.content) {
        if (!part) {
          continue;
        }
        if (part.type === 'text') {
          parts.push({
            type: role === 'assistant' ? 'output_text' : 'input_text',
            text: part.text ?? '',
          });
        } else if (part.type === 'image_url' && part.image_url) {
          const url =
            typeof part.image_url === 'string'
              ? part.image_url
              : part.image_url.url;
          const rawDetail =
            typeof part.image_url === 'object'
              ? part.image_url.detail
              : undefined;
          parts.push({
            type: 'input_image',
            image_url: url,
            detail: normalizeResponsesImageDetail(rawDetail),
          });
        } else if (part.type === 'input_audio' && part.input_audio) {
          parts.push({
            type: 'input_audio',
            input_audio: part.input_audio,
          });
        } else if (part.type === 'file' && part.file) {
          parts.push({
            type: 'input_file',
            ...(part.file.filename ? {filename: part.file.filename} : {}),
            ...(part.file.file_data ? {file_data: part.file.file_data} : {}),
            ...(part.file.file_id ? {file_id: part.file.file_id} : {}),
          });
        } else if (part.type === 'video_url' && part.video_url) {
          parts.push({
            type: 'input_video',
            video_url: part.video_url,
          });
        }
      }
      if (parts.length > 0 || role !== 'assistant') {
        inputItems.push({role, content: parts});
      }
      emitAssistantTools();
    }
  }

  const out: OpenAIResponsesRequest = createOpenAIResponsesRequest({
    model,
    input: inputItems,
  });

  if (instructionsParts.length > 0) {
    out.instructions = instructionsParts.join('\n\n');
  }

  const maxOut = req.max_completion_tokens ?? req.max_tokens;
  if (maxOut !== undefined) {
    out.max_output_tokens = maxOut;
  }
  if (req.stream !== undefined) {
    out.stream = req.stream;
  }
  if (req.temperature !== undefined) {
    out.temperature = req.temperature;
  }
  if (req.top_p !== undefined) {
    out.top_p = req.top_p;
  }
  if (req.frequency_penalty !== undefined) {
    out.frequency_penalty = req.frequency_penalty;
  }
  if (req.presence_penalty !== undefined) {
    out.presence_penalty = req.presence_penalty;
  }
  if (req.user !== undefined) {
    out.user = req.user;
  }
  if (req.store !== undefined) {
    out.store = req.store;
  }
  if (req.metadata !== undefined) {
    out.metadata = req.metadata;
  }
  if (req.prompt_cache_key !== undefined) {
    out.prompt_cache_key = String(req.prompt_cache_key);
  }
  if (req.enable_thinking !== undefined) {
    out.enable_thinking = req.enable_thinking;
  }
  if (req.thinking_budget !== undefined) {
    out.thinking_budget = req.thinking_budget;
  }
  if (typeof req.service_tier === 'string') {
    out.service_tier = req.service_tier;
  }
  if (req.safety_identifier !== undefined) {
    out.safety_identifier = req.safety_identifier;
  }

  if (
    isPlainRecord(req.response_format) &&
    typeof req.response_format.type === 'string'
  ) {
    const rfType = req.response_format.type;
    if (
      rfType === 'json_schema' &&
      isPlainRecord(req.response_format.json_schema)
    ) {
      const jsObj = req.response_format.json_schema;
      const formatObj: Record<string, unknown> = {type: 'json_schema'};
      for (const [k, v] of Object.entries(jsObj)) {
        if (k === 'type') {
          continue;
        }
        if (k === 'json_schema' && isPlainRecord(v)) {
          for (const [nk, nv] of Object.entries(v)) {
            if (nk !== 'type') {
              formatObj[nk] = nv;
            }
          }
        } else {
          formatObj[k] = v;
        }
      }
      out.text = {format: formatObj};
    } else {
      out.text = {format: {type: rfType}};
    }
  }

  const extracted = fromOpenAIChat(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  applyReasoningToOpenAIResponses(out, extracted.intent);
  const eff = effectiveEffort(extracted.intent);
  if (eff !== '') {
    info?.setReasoningEffort(eff);
  }
  if (out.reasoningConversion) {
    info?.setReasoningState?.(out.reasoningConversion);
  }

  return {value: out, diagnostics};
}

async function responsesFilePartToChatContent(
  part: Record<string, unknown>,
  path: string,
): Promise<{part?: MediaContentPart; diagnostic?: ConversionDiagnostic}> {
  const {source, filename, fileId} = responsesContentPartToFileSource(part);
  if (!source) {
    if (fileId) {
      return {
        part: {
          type: 'file',
          file: {
            file_id: fileId,
            ...(filename ? {filename} : {}),
          },
        },
      };
    }
    return {};
  }

  const resolved =
    source.base64Data && source.mimeType
      ? {base64Data: source.base64Data, mimeType: source.mimeType}
      : await resolveBase64Data(source, 'responses_to_chat_file');
  const mime = normalizeMimeType(resolved.mimeType);

  if (mime === 'application/pdf') {
    return {
      part: {
        type: 'file',
        file: {
          filename: filename || 'document.pdf',
          file_data: `data:application/pdf;base64,${resolved.base64Data}`,
        },
      },
    };
  }

  if (isTextMimeType(mime)) {
    const decoded = decodeBase64Text(resolved.base64Data);
    if (decoded === null) {
      return {
        diagnostic: {
          code: 'unsupported_media_type',
          path,
          message: `failed to decode UTF-8 text attachment (${mime})`,
          severity: CONVERSION_DIAGNOSTIC_ERROR,
        },
      };
    }
    return {part: {type: 'text', text: decoded}};
  }

  return {
    diagnostic: {
      code: 'unsupported_media_type',
      path,
      message: `OpenAI Chat Completions does not support file MIME type "${mime || resolved.mimeType}"`,
      severity: CONVERSION_DIAGNOSTIC_ERROR,
    },
  };
}

function convertResponsesImagePartToChat(
  part: Record<string, unknown>,
): MediaContentPart | undefined {
  const rawImg = part.image_url;
  const url =
    typeof rawImg === 'string'
      ? rawImg
      : isPlainRecord(rawImg) && typeof rawImg.url === 'string'
        ? rawImg.url
        : '';
  if (url === '') {
    return undefined;
  }
  const detailFromObj =
    isPlainRecord(rawImg) && typeof rawImg.detail === 'string'
      ? rawImg.detail
      : undefined;
  return {
    type: 'image_url',
    image_url: {
      url,
      ...(detailFromObj && detailFromObj !== 'original'
        ? {detail: detailFromObj}
        : {}),
    },
  };
}

/**
 * Direct Request Converter: `openai_responses -> openai` (`ResponsesRequestToChatCompletionsRequest`).
 */
export async function openAIResponsesRequestToChat(
  req: OpenAIResponsesRequest,
  info: ConvMeta | null | undefined,
): Promise<{value: GeneralOpenAIRequest; diagnostics: ConversionDiagnostic[]}> {
  if (!req) {
    throw new Error('request is nil');
  }
  if (!req.model || req.model.trim() === '') {
    throw new Error('model is required');
  }
  validateResponsesStatefulFields(req);

  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const model = resolveUpstreamModelName(info, req.model) || req.model;
  const messages: ChatMessage[] = [];

  const instructions = extractInstructionsString(req.instructions);
  if (instructions.trim() !== '') {
    messages.push({role: 'system', content: instructions});
  }

  let pendingToolMedia: MediaContentPart[] = [];
  const flushPendingToolMedia = () => {
    if (pendingToolMedia.length > 0) {
      messages.push({
        role: 'user',
        content: pendingToolMedia,
      });
      pendingToolMedia = [];
    }
  };

  if (typeof req.input === 'string') {
    messages.push({role: 'user', content: req.input});
  } else {
    const items = parseInputItems(req.input);
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx]!;
      const itemType = typeof item.type === 'string' ? item.type.trim() : '';

      const isToolOutput =
        itemType === 'function_call_output' ||
        itemType === 'custom_tool_call_output';
      if (!isToolOutput) {
        flushPendingToolMedia();
      }

      if (itemType === 'function_call' || itemType === 'custom_tool_call') {
        const callId = extractCallId(item);
        const name = extractResponsesCallName(item);
        const argsStr =
          itemType === 'custom_tool_call'
            ? JSON.stringify({
                input:
                  typeof item.input === 'string'
                    ? item.input
                    : item.input !== null && item.input !== undefined
                      ? JSON.stringify(item.input)
                      : '',
              })
            : stringifyArgumentsField(item.arguments);

        const tc: ToolCallRequest = {
          id: callId,
          type: 'function',
          function: {name, arguments: argsStr},
        };
        const last = messages.at(-1);
        if (last && last.role === 'assistant') {
          last.tool_calls = [...(last.tool_calls ?? []), tc];
        } else {
          messages.push({
            role: 'assistant',
            content: '',
            tool_calls: [tc],
          });
        }
        continue;
      }

      if (isToolOutput) {
        const callId = extractCallId(item);
        const rawOut = item.output;
        if (Array.isArray(rawOut)) {
          const texts: string[] = [];
          const labels: string[] = [];
          for (let pIdx = 0; pIdx < rawOut.length; pIdx += 1) {
            const p = rawOut[pIdx];
            if (!isPlainRecord(p)) {
              continue;
            }
            const pType = typeof p.type === 'string' ? p.type.trim() : '';
            if (
              pType === 'input_text' ||
              pType === 'output_text' ||
              pType === 'text'
            ) {
              if (typeof p.text === 'string' && p.text !== '') {
                texts.push(p.text);
              }
            } else if (pType === 'input_image') {
              labels.push('[image]');
              const imgPart = convertResponsesImagePartToChat(p);
              if (imgPart) {
                pendingToolMedia.push(imgPart);
              }
            } else if (pType === 'input_file') {
              labels.push('[file]');
              const converted = await responsesFilePartToChatContent(
                p,
                `input[${idx}].output[${pIdx}]`,
              );
              if (converted.diagnostic) {
                diagnostics.push(converted.diagnostic);
              } else if (converted.part) {
                pendingToolMedia.push(converted.part);
              }
            } else if (
              pType === 'input_audio' &&
              isPlainRecord(p.input_audio)
            ) {
              labels.push('[audio]');
              pendingToolMedia.push({
                type: 'input_audio',
                input_audio: {
                  data: String(p.input_audio.data ?? ''),
                  format: String(p.input_audio.format ?? 'wav'),
                },
              });
            } else if (pType === 'input_video' && p.video_url) {
              labels.push('[video]');
              pendingToolMedia.push({
                type: 'video_url',
                video_url:
                  typeof p.video_url === 'string'
                    ? {url: p.video_url}
                    : (p.video_url as {url: string}),
              });
            }
          }
          const toolText =
            texts.length > 0 ? texts.join('\n') : labels.join(' ');
          messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: toolText,
          });
        } else {
          messages.push({
            role: 'tool',
            tool_call_id: callId,
            content:
              typeof rawOut === 'string'
                ? rawOut
                : rawOut !== null && rawOut !== undefined
                  ? JSON.stringify(rawOut)
                  : '',
          });
        }
        continue;
      }

      // Skip reasoning items (represented via reasoning intent or upstream stateless history)
      if (itemType === 'reasoning') {
        continue;
      }

      const role =
        typeof item.role === 'string' && item.role.trim() !== ''
          ? item.role.trim()
          : 'user';
      const rawContent = item.content;
      if (typeof rawContent === 'string') {
        messages.push({role, content: rawContent});
        continue;
      }
      if (!Array.isArray(rawContent)) {
        continue;
      }

      const chatParts: MediaContentPart[] = [];
      let allText = true;
      let sawFile = false;

      for (let pIdx = 0; pIdx < rawContent.length; pIdx += 1) {
        const part = rawContent[pIdx];
        if (!isPlainRecord(part)) {
          continue;
        }
        const pType = typeof part.type === 'string' ? part.type.trim() : '';
        if (
          pType === 'input_text' ||
          pType === 'output_text' ||
          pType === 'text'
        ) {
          if (typeof part.text === 'string') {
            chatParts.push({type: 'text', text: part.text});
          }
        } else if (pType === 'input_image') {
          allText = false;
          const imgPart = convertResponsesImagePartToChat(part);
          if (imgPart) {
            chatParts.push(imgPart);
          }
        } else if (pType === 'input_file') {
          sawFile = true;
          const converted = await responsesFilePartToChatContent(
            part,
            `input[${idx}].content[${pIdx}]`,
          );
          if (converted.diagnostic) {
            diagnostics.push(converted.diagnostic);
            allText = false;
          } else if (converted.part) {
            if (converted.part.type !== 'text') {
              allText = false;
            }
            chatParts.push(converted.part);
          }
        } else if (pType === 'input_audio' && isPlainRecord(part.input_audio)) {
          allText = false;
          chatParts.push({
            type: 'input_audio',
            input_audio: {
              data: String(part.input_audio.data ?? ''),
              format: String(part.input_audio.format ?? 'wav'),
            },
          });
        } else if (pType === 'input_video' && part.video_url) {
          allText = false;
          chatParts.push({
            type: 'video_url',
            video_url:
              typeof part.video_url === 'string'
                ? {url: part.video_url}
                : (part.video_url as {url: string}),
          });
        }
      }

      if (chatParts.length === 0) {
        messages.push({role, content: sawFile ? '[file]' : ''});
      } else if (allText) {
        messages.push({
          role,
          content: chatParts.map((p) => p.text ?? '').join('\n'),
        });
      } else {
        messages.push({role, content: chatParts});
      }
    }
    flushPendingToolMedia();
  }

  const out: GeneralOpenAIRequest = createOpenAIChatRequest({
    model,
    messages,
  });

  if (req.max_output_tokens !== undefined) {
    out.max_completion_tokens = req.max_output_tokens;
  }
  if (req.stream !== undefined) {
    out.stream = req.stream;
  }
  if (req.stream_options !== undefined) {
    out.stream_options = req.stream_options;
  }
  if (req.temperature !== undefined) {
    out.temperature = req.temperature;
  }
  if (req.top_p !== undefined) {
    out.top_p = req.top_p;
  }
  if (req.top_logprobs !== undefined) {
    out.top_logprobs = req.top_logprobs;
  }
  if (req.user !== undefined) {
    out.user =
      typeof req.user === 'string' ? req.user : JSON.stringify(req.user);
  }
  if (req.store !== undefined) {
    out.store = Boolean(req.store);
  }
  if (req.metadata !== undefined) {
    out.metadata = req.metadata;
  }
  if (req.safety_identifier !== undefined) {
    out.safety_identifier = req.safety_identifier;
  }
  if (req.prompt_cache_retention !== undefined) {
    out.prompt_cache_retention = req.prompt_cache_retention;
  }
  if (req.enable_thinking !== undefined) {
    out.enable_thinking = req.enable_thinking;
  }
  if (req.thinking_budget !== undefined) {
    out.thinking_budget = req.thinking_budget;
  }
  if (req.frequency_penalty !== undefined) {
    out.frequency_penalty = req.frequency_penalty;
  }
  if (req.presence_penalty !== undefined) {
    out.presence_penalty = req.presence_penalty;
  }
  if (typeof req.service_tier === 'string') {
    out.service_tier = req.service_tier;
  }
  if (req.prompt_cache_key !== undefined) {
    out.prompt_cache_key = req.prompt_cache_key;
  }

  if (isPlainRecord(req.text) && isPlainRecord(req.text.format)) {
    const fmt = req.text.format;
    if (typeof fmt.type === 'string') {
      if (fmt.type === 'json_schema') {
        out.response_format = {
          type: 'json_schema',
          json_schema: {...fmt},
        };
      } else {
        out.response_format = {type: fmt.type};
      }
    }
  }

  const extracted = fromOpenAIResponses(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  applyReasoningToOpenAIChat(
    out,
    extracted.intent,
    Boolean(options?.openRouterDialect),
  );
  const eff = effectiveEffort(extracted.intent);
  if (eff !== '') {
    info?.setReasoningEffort(eff);
  }
  if (out.reasoningConversion) {
    info?.setReasoningState?.(out.reasoningConversion);
  }

  return {value: out, diagnostics};
}

function omitTrailingAssistantPrefill<T>(
  items: T[],
  isUserItem: (item: T) => boolean,
  isPureAssistantText: (item: T) => boolean,
  diagnostics: ConversionDiagnostic[],
): T[] {
  let end = items.length;
  while (end > 0 && isPureAssistantText(items[end - 1]!)) {
    end -= 1;
  }
  if (end < items.length && end > 0 && isUserItem(items[end - 1]!)) {
    diagnostics.push({
      code: 'trailing_assistant_omitted',
      path: 'input',
      message: 'trailing assistant message without tool calls was omitted',
      severity: CONVERSION_DIAGNOSTIC_WARNING,
    });
    return items.slice(0, end);
  }
  return items;
}

/**
 * Direct Request Converter: `openai_responses -> claude` (`OpenAIResponsesRequestToClaudeMessages`).
 */
export async function openAIResponsesRequestToClaude(
  req: OpenAIResponsesRequest,
  info: ConvMeta | null | undefined,
): Promise<{value: ClaudeRequest; diagnostics: ConversionDiagnostic[]}> {
  if (!req) {
    throw new Error('request is nil');
  }
  if (!req.model || req.model.trim() === '') {
    throw new Error('model is required');
  }
  validateResponsesStatefulFields(req);

  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const model = resolveUpstreamModelName(info, req.model) || req.model;

  const out: ClaudeRequest = createClaudeRequest({
    model,
    messages: [],
    ...(req.temperature !== undefined ? {temperature: req.temperature} : {}),
    ...(req.top_p !== undefined ? {top_p: req.top_p} : {}),
    ...(req.stream !== undefined ? {stream: req.stream} : {}),
    ...(req.max_output_tokens && req.max_output_tokens > 0
      ? {max_tokens: req.max_output_tokens}
      : {}),
  });

  const extracted = fromOpenAIResponses(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  diagnostics.push(...applyReasoningToClaude(out, extracted.intent, options));

  if (out.max_tokens === undefined) {
    if (options?.claude?.defaultMaxTokens === null) {
      throw new Error('max_tokens is required for Claude Messages');
    }
    const defMax = resolveClaudeDefaultMaxTokens(options, out.model);
    out.max_tokens = defMax ?? 8192;
  }

  const systemBlocks: ClaudeMediaMessage[] = [];
  const instructions = extractInstructionsString(req.instructions);
  if (instructions.trim() !== '') {
    systemBlocks.push({type: 'text', text: instructions});
  }

  const claudeMessages: ClaudeMessage[] = [];
  const appendToolUse = (block: ClaudeMediaMessage) => {
    const last = claudeMessages.at(-1);
    if (last && last.role === 'assistant') {
      if (typeof last.content === 'string') {
        last.content =
          last.content !== ''
            ? [{type: 'text', text: last.content}, block]
            : [block];
      } else {
        last.content.push(block);
      }
    } else {
      claudeMessages.push({role: 'assistant', content: [block]});
    }
  };

  const appendToolResult = (block: ClaudeMediaMessage) => {
    const last = claudeMessages.at(-1);
    if (last && last.role === 'user') {
      if (typeof last.content === 'string') {
        last.content =
          last.content !== ''
            ? [{type: 'text', text: last.content}, block]
            : [block];
      } else {
        last.content.push(block);
      }
    } else {
      claudeMessages.push({role: 'user', content: [block]});
    }
  };

  const convertPartsToClaude = async (
    rawParts: unknown,
    basePath: string,
  ): Promise<ClaudeMediaMessage[]> => {
    if (typeof rawParts === 'string') {
      return rawParts !== '' ? [{type: 'text', text: rawParts}] : [];
    }
    if (!Array.isArray(rawParts)) {
      return [];
    }
    const blocks: ClaudeMediaMessage[] = [];
    for (let pIdx = 0; pIdx < rawParts.length; pIdx += 1) {
      const p = rawParts[pIdx];
      if (!isPlainRecord(p)) {
        continue;
      }
      const pType = typeof p.type === 'string' ? p.type.trim() : '';
      if (
        pType === 'input_text' ||
        pType === 'output_text' ||
        pType === 'text'
      ) {
        if (typeof p.text === 'string' && p.text !== '') {
          blocks.push({type: 'text', text: p.text});
        }
      } else if (pType === 'input_image' || pType === 'input_file') {
        const {source} = responsesContentPartToFileSource(p);
        if (!source) {
          continue;
        }
        const resolved =
          source.base64Data && source.mimeType
            ? {base64Data: source.base64Data, mimeType: source.mimeType}
            : await resolveBase64Data(source, 'responses_to_claude_media');
        const built = claudeMediaBlockFromBase64(
          resolved.base64Data,
          resolved.mimeType,
          pType === 'input_image',
          `${basePath}[${pIdx}]`,
        );
        if (built.diagnostic) {
          diagnostics.push(built.diagnostic);
        } else if (built.block) {
          blocks.push(built.block);
        }
      } else if (pType === 'input_audio' || pType === 'input_video') {
        diagnostics.push({
          code: 'unsupported_media_type',
          path: `${basePath}[${pIdx}]`,
          message: `Claude Messages cannot carry ${pType} content; the part was omitted`,
          severity: CONVERSION_DIAGNOSTIC_ERROR,
        });
      }
    }
    return blocks;
  };

  const items = parseInputItems(req.input);
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const itemType = typeof item.type === 'string' ? item.type.trim() : '';

    if (itemType === 'function_call') {
      appendToolUse({
        type: 'tool_use',
        id: extractCallId(item),
        name: extractResponsesCallName(item),
        input: objectValueFromField(item.arguments, 'arguments'),
      });
      continue;
    }

    if (itemType === 'custom_tool_call') {
      const rawName = typeof item.name === 'string' ? item.name.trim() : '';
      if (rawName === '') {
        throw new Error('custom_tool_call requires non-empty name');
      }
      appendToolUse({
        type: 'tool_use',
        id: extractCallId(item),
        name: extractResponsesCallName(item),
        input: {
          input:
            typeof item.input === 'string'
              ? item.input
              : item.input !== null && item.input !== undefined
                ? JSON.stringify(item.input)
                : '',
        },
      });
      continue;
    }

    if (
      itemType === 'function_call_output' ||
      itemType === 'custom_tool_call_output'
    ) {
      const rawOut = item.output;
      let content: unknown;
      if (Array.isArray(rawOut) && rawOut.length > 0) {
        const blocks = await convertPartsToClaude(
          rawOut,
          `input[${idx}].output`,
        );
        content = blocks.length > 0 ? blocks : JSON.stringify(rawOut);
      } else if (typeof rawOut === 'string') {
        content = rawOut;
      } else if (rawOut !== null && rawOut !== undefined) {
        content = JSON.stringify(rawOut);
      } else {
        content = '';
      }
      appendToolResult({
        type: 'tool_result',
        tool_use_id: extractCallId(item),
        content,
      });
      continue;
    }

    if (itemType === 'reasoning') {
      continue;
    }

    const rawRole =
      typeof item.role === 'string' ? item.role.trim().toLowerCase() : 'user';
    if (rawRole === 'system' || rawRole === 'developer') {
      const sysParts = await convertPartsToClaude(
        item.content,
        `input[${idx}].content`,
      );
      for (const sp of sysParts) {
        if (sp.type === 'text' && sp.text) {
          systemBlocks.push(sp);
        }
      }
      continue;
    }

    const role = rawRole === 'assistant' ? 'assistant' : 'user';
    const blocks = await convertPartsToClaude(
      item.content,
      `input[${idx}].content`,
    );
    claudeMessages.push({
      role,
      content: blocks.length > 0 ? blocks : [{type: 'text', text: '...'}],
    });
  }

  let finalMessages = omitTrailingAssistantPrefill(
    claudeMessages,
    (m) => m.role === 'user',
    (m) => {
      if (m.role !== 'assistant') {
        return false;
      }
      if (typeof m.content === 'string') {
        return true;
      }
      return !m.content.some((b) => b.type === 'tool_use');
    },
    diagnostics,
  );

  if (systemBlocks.length > 0) {
    out.system = systemBlocks;
  }

  if (
    (finalMessages.length > 0 || systemBlocks.length > 0) &&
    (finalMessages.length === 0 || finalMessages[0]!.role !== 'user')
  ) {
    finalMessages = [
      {role: 'user', content: [{type: 'text', text: '...'}]},
      ...finalMessages,
    ];
  }

  out.messages = finalMessages;
  return {value: out, diagnostics};
}

/**
 * Direct Request Converter: `claude -> openai_responses` (`ClaudeMessagesRequestToOpenAIResponses`).
 */
export async function claudeRequestToResponses(
  req: ClaudeRequest,
  info: ConvMeta | null | undefined,
): Promise<{
  value: OpenAIResponsesRequest;
  diagnostics: ConversionDiagnostic[];
}> {
  if (!req || !req.model || req.model.trim() === '') {
    throw new Error('model is required');
  }

  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  let model = resolveUpstreamModelName(info, req.model) || req.model;
  const originModel = info?.getOriginModelName() ?? req.model;

  if (
    info &&
    !options?.openRouterDialect &&
    originModel.toLowerCase().endsWith('-thinking') &&
    !model.toLowerCase().endsWith('-thinking')
  ) {
    model = `${model}-thinking`;
  }

  const out: OpenAIResponsesRequest = createOpenAIResponsesRequest({
    model,
    input: [],
    ...(req.metadata !== undefined ? {metadata: req.metadata} : {}),
    ...(req.service_tier !== undefined ? {service_tier: req.service_tier} : {}),
    ...(req.stream !== undefined ? {stream: req.stream} : {}),
    ...(req.temperature !== undefined ? {temperature: req.temperature} : {}),
    ...(req.top_p !== undefined ? {top_p: req.top_p} : {}),
  });

  const maxOut = req.max_tokens ?? req.max_tokens_to_sample;
  if (maxOut !== undefined) {
    out.max_output_tokens = maxOut;
  }

  const extracted = fromClaude(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  let intent = extracted.intent;
  if (
    isClaudeThinkingAdapterEnabled(options) &&
    !options?.preserveThinkingSuffix?.(originModel)
  ) {
    const legacy = parseClaudeModelSuffix(originModel, true);
    if (legacy.error) {
      throw new Error(legacy.error);
    }
    if (legacy.found) {
      const merged = mergeExplicitAndSuffix(intent, legacy.intent);
      intent = merged.intent;
      diagnostics.push(...merged.diagnostics);
    }
  }
  applyReasoningToOpenAIResponses(out, intent);
  const eff = effectiveEffort(intent);
  if (eff !== '') {
    info?.setReasoningEffort(eff);
  }
  if (out.reasoningConversion) {
    info?.setReasoningState?.(out.reasoningConversion);
  }

  if (typeof req.system === 'string' && req.system !== '') {
    out.instructions = req.system;
  } else if (Array.isArray(req.system)) {
    const sysTexts: string[] = [];
    for (const block of req.system) {
      if (
        (!block.type || block.type === 'text' || block.type === 'input_text') &&
        typeof block.text === 'string' &&
        block.text !== ''
      ) {
        sysTexts.push(block.text);
      }
    }
    if (sysTexts.length > 0) {
      out.instructions = sysTexts.join('');
    }
  }

  const inputItems: Array<Record<string, unknown>> = [];
  for (const msg of req.messages ?? []) {
    if (!msg) {
      continue;
    }
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      inputItems.push({role, content: msg.content});
      continue;
    }
    if (!Array.isArray(msg.content)) {
      continue;
    }

    let pendingParts: Array<Record<string, unknown>> = [];
    const flushParts = () => {
      if (pendingParts.length > 0) {
        inputItems.push({role, content: pendingParts});
        pendingParts = [];
      }
    };

    for (const block of msg.content) {
      if (!block) {
        continue;
      }
      const bType = block.type ?? 'text';
      if (bType === 'text' || bType === 'input_text') {
        pendingParts.push({
          type: role === 'assistant' ? 'output_text' : 'input_text',
          text: block.text ?? '',
        });
      } else if (bType === 'image') {
        const src = claudeSourceToFileSource(block.source);
        if (src) {
          const url =
            src.url ??
            `data:${src.mimeType || 'image/png'};base64,${src.base64Data ?? ''}`;
          pendingParts.push({
            type: 'input_image',
            image_url: url,
            detail: 'auto',
          });
        }
      } else if (bType === 'document') {
        const src = claudeSourceToFileSource(block.source);
        if (src) {
          const fileData =
            src.url ??
            `data:${src.mimeType || 'application/pdf'};base64,${src.base64Data ?? ''}`;
          pendingParts.push({
            type: 'input_file',
            file_data: fileData,
          });
        } else if (
          block.source?.type === 'text' &&
          typeof block.source.data === 'string'
        ) {
          pendingParts.push({
            type: role === 'assistant' ? 'output_text' : 'input_text',
            text: block.source.data,
          });
        }
      } else if (bType === 'tool_use') {
        flushParts();
        inputItems.push({
          type: 'function_call',
          call_id: block.id || `call_${generateHexId()}`,
          name: block.name ?? '',
          arguments: JSON.stringify(block.input ?? {}),
        });
      } else if (bType === 'tool_result') {
        flushParts();
        let output: unknown = '';
        if (typeof block.content === 'string') {
          output = block.content;
        } else if (Array.isArray(block.content)) {
          const outParts: Array<Record<string, unknown>> = [];
          for (const sub of block.content) {
            if (!isPlainRecord(sub)) {
              continue;
            }
            if (sub.type === 'text' && typeof sub.text === 'string') {
              outParts.push({type: 'input_text', text: sub.text});
            } else if (sub.type === 'image' && isPlainRecord(sub.source)) {
              const src = claudeSourceToFileSource(sub.source);
              if (src) {
                outParts.push({
                  type: 'input_image',
                  image_url:
                    src.url ??
                    `data:${src.mimeType || 'image/png'};base64,${src.base64Data ?? ''}`,
                  detail: 'auto',
                });
              }
            } else if (sub.type === 'document' && isPlainRecord(sub.source)) {
              const src = claudeSourceToFileSource(sub.source);
              if (src) {
                outParts.push({
                  type: 'input_file',
                  file_data:
                    src.url ??
                    `data:${src.mimeType || 'application/pdf'};base64,${src.base64Data ?? ''}`,
                });
              }
            }
          }
          output =
            outParts.length > 0 ? outParts : JSON.stringify(block.content);
        } else if (block.content !== null && block.content !== undefined) {
          output = JSON.stringify(block.content);
        }
        inputItems.push({
          type: 'function_call_output',
          call_id: block.tool_use_id ?? '',
          output,
        });
      }
    }
    flushParts();
  }

  out.input = inputItems;
  return {value: out, diagnostics};
}

/**
 * Direct Request Converter: `openai_responses -> gemini` (`OpenAIResponsesRequestToGeminiChat`).
 */
export async function openAIResponsesRequestToGemini(
  req: OpenAIResponsesRequest,
  info: ConvMeta | null | undefined,
): Promise<{value: GeminiChatRequest; diagnostics: ConversionDiagnostic[]}> {
  if (!req) {
    throw new Error('request is nil');
  }
  if (!req.model || req.model.trim() === '') {
    throw new Error('model is required');
  }
  validateResponsesStatefulFields(req);

  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const upstreamModel = resolveUpstreamModelName(info, req.model) || req.model;
  const bareLowerModel = upstreamModel
    .trim()
    .toLowerCase()
    .replace(/^models\//, '');
  const toolMediaInFunctionResponse =
    !bareLowerModel.startsWith('gemini-1.') &&
    !bareLowerModel.startsWith('gemini-2.');
  const attachThoughtSig = Boolean(
    options?.gemini?.functionCallThoughtSignatureEnabled,
  );

  const out: GeminiChatRequest = normalizeGeminiChatRequest({
    contents: [],
    generationConfig: {},
  });
  out.generationConfig = out.generationConfig ?? {};

  if (req.temperature !== undefined) {
    out.generationConfig.temperature = req.temperature;
  }
  if (req.top_p !== undefined) {
    out.generationConfig.topP = req.top_p;
  }
  if (req.max_output_tokens !== undefined) {
    out.generationConfig.maxOutputTokens = req.max_output_tokens;
  }
  if (options?.gemini?.supportsImagine?.(upstreamModel)) {
    out.generationConfig.responseModalities = ['TEXT', 'IMAGE'];
  }

  if (isPlainRecord(req.text) && isPlainRecord(req.text.format)) {
    const fmt = req.text.format;
    if (fmt.type === 'json_object' || fmt.type === 'json_schema') {
      out.generationConfig.responseMimeType = 'application/json';
      if (fmt.type === 'json_schema' && fmt.schema !== undefined) {
        const misfits = hasGeminiSchemaMisfits(fmt.schema);
        if (misfits && options?.gemini?.supportsJsonSchema?.(upstreamModel)) {
          out.generationConfig.responseJsonSchema = fmt.schema;
        } else {
          out.generationConfig.responseSchema = cleanGeminiSchema(
            fmt.schema,
            0,
          );
          if (misfits) {
            diagnostics.push({
              code: 'gemini_schema_keyword_dropped',
              path: 'text.format.schema',
              message:
                'dropped unsupported JSON Schema keywords for Gemini responseSchema',
              severity: CONVERSION_DIAGNOSTIC_WARNING,
            });
          }
        }
      }
    }
  }

  const extracted = fromOpenAIResponses(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  diagnostics.push(
    ...applyReasoningToGemini(out, upstreamModel, extracted.intent, options),
  );

  if (options?.gemini?.safetySetting) {
    const safetySettings: Array<{category: string; threshold: string}> = [];
    for (const cat of GEMINI_HARM_CATEGORIES) {
      const thresh = options.gemini.safetySetting(cat);
      if (thresh && thresh !== '') {
        safetySettings.push({category: cat, threshold: thresh});
      }
    }
    if (safetySettings.length > 0) {
      out.safetySettings = safetySettings;
    }
  }

  const systemTexts: string[] = [];
  const instructions = extractInstructionsString(req.instructions);
  if (instructions.trim() !== '') {
    systemTexts.push(instructions);
  }

  const contents: GeminiChatContent[] = [];
  const callNames = new Map<string, string>();

  const insertModelFunctionCall = (part: GeminiPart) => {
    const last = contents.at(-1);
    if (last && last.role === 'model') {
      let insertIdx = 0;
      while (
        insertIdx < last.parts.length &&
        last.parts[insertIdx]!.functionCall !== undefined
      ) {
        insertIdx += 1;
      }
      last.parts.splice(insertIdx, 0, part);
    } else {
      contents.push({role: 'model', parts: [part]});
    }
  };

  const insertUserFunctionResponse = (
    part: GeminiPart,
    hoistedMedia: GeminiPart[],
  ) => {
    const last = contents.at(-1);
    if (last && last.role === 'user') {
      let insertIdx = 0;
      while (
        insertIdx < last.parts.length &&
        last.parts[insertIdx]!.functionResponse !== undefined
      ) {
        insertIdx += 1;
      }
      last.parts.splice(insertIdx, 0, part);
      if (hoistedMedia.length > 0) {
        last.parts.push(...hoistedMedia);
      }
    } else {
      contents.push({
        role: 'user',
        parts: [part, ...hoistedMedia],
      });
    }
  };

  const resolveGeminiInlineMedia = async (
    part: Record<string, unknown>,
  ): Promise<GeminiPart | undefined> => {
    const {source} = responsesContentPartToFileSource(part);
    if (!source) {
      return undefined;
    }
    const resolved =
      source.base64Data && source.mimeType
        ? {base64Data: source.base64Data, mimeType: source.mimeType}
        : await resolveBase64Data(source, 'responses_to_gemini_media');
    const mime = normalizeMimeType(resolved.mimeType);
    if (!isGeminiSupportedMimeType(mime)) {
      throw new Error(
        `unsupported Gemini MIME type "${mime || resolved.mimeType}"`,
      );
    }
    return {
      inlineData: {mimeType: mime, data: resolved.base64Data},
    };
  };

  const items = parseInputItems(req.input);
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const itemType = typeof item.type === 'string' ? item.type.trim() : '';

    if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const callId = extractCallId(item);
      const name = extractResponsesCallName(item);
      callNames.set(callId, name);
      const args =
        itemType === 'custom_tool_call'
          ? {
              input:
                typeof item.input === 'string'
                  ? item.input
                  : item.input !== null && item.input !== undefined
                    ? JSON.stringify(item.input)
                    : '',
            }
          : objectValueFromField(item.arguments, 'arguments');
      const fcPart: GeminiPart = {
        functionCall: {
          id: callId,
          name,
          args,
        },
        ...(attachThoughtSig
          ? {thoughtSignature: GEMINI_THOUGHT_SIGNATURE_BYPASS}
          : {}),
      };
      insertModelFunctionCall(fcPart);
      continue;
    }

    if (
      itemType === 'function_call_output' ||
      itemType === 'custom_tool_call_output'
    ) {
      const callId = extractCallId(item);
      const explicitName =
        typeof item.name === 'string' && item.name.trim() !== ''
          ? item.name.trim()
          : '';
      const name = explicitName || callNames.get(callId) || callId;
      const rawOut = item.output;
      const hoistedMedia: GeminiPart[] = [];
      const embeddedParts: GeminiPart[] = [];
      let responseMap: Record<string, unknown>;

      if (Array.isArray(rawOut)) {
        const texts: string[] = [];
        for (let pIdx = 0; pIdx < rawOut.length; pIdx += 1) {
          const p = rawOut[pIdx];
          if (!isPlainRecord(p)) {
            continue;
          }
          const pType = typeof p.type === 'string' ? p.type.trim() : '';
          if (
            pType === 'input_text' ||
            pType === 'output_text' ||
            pType === 'text'
          ) {
            if (typeof p.text === 'string' && p.text !== '') {
              texts.push(p.text);
            }
          } else if (
            pType === 'input_image' ||
            pType === 'input_file' ||
            pType === 'input_audio' ||
            pType === 'input_video'
          ) {
            if (
              toolMediaInFunctionResponse &&
              (pType === 'input_audio' || pType === 'input_video')
            ) {
              diagnostics.push({
                code: 'unsupported_media_type',
                path: `input[${idx}].output[${pIdx}]`,
                message: `Gemini functionResponse.parts does not support ${pType}`,
                severity: CONVERSION_DIAGNOSTIC_ERROR,
              });
              continue;
            }
            const inlinePart = await resolveGeminiInlineMedia(p);
            if (inlinePart) {
              if (toolMediaInFunctionResponse) {
                embeddedParts.push(inlinePart);
              } else {
                hoistedMedia.push(inlinePart);
              }
            }
          }
        }
        responseMap = wrapGeminiFunctionResponseMap(texts.join('\n'));
      } else {
        const strOut =
          typeof rawOut === 'string'
            ? rawOut
            : rawOut !== null && rawOut !== undefined
              ? JSON.stringify(rawOut)
              : '';
        responseMap = wrapGeminiFunctionResponseMap(strOut);
      }

      const frPart: GeminiPart = {
        functionResponse: {
          id: callId,
          name,
          response: responseMap,
          ...(embeddedParts.length > 0 ? {parts: embeddedParts} : {}),
        },
      };
      insertUserFunctionResponse(frPart, hoistedMedia);
      continue;
    }

    if (itemType === 'reasoning') {
      continue;
    }

    const rawRole =
      typeof item.role === 'string' ? item.role.trim().toLowerCase() : 'user';
    if (rawRole === 'system' || rawRole === 'developer') {
      if (typeof item.content === 'string' && item.content !== '') {
        systemTexts.push(item.content);
      } else if (Array.isArray(item.content)) {
        for (const p of item.content) {
          if (isPlainRecord(p) && typeof p.text === 'string' && p.text !== '') {
            systemTexts.push(p.text);
          }
        }
      }
      continue;
    }

    const geminiRole = rawRole === 'assistant' ? 'model' : 'user';
    const parts: GeminiPart[] = [];
    if (typeof item.content === 'string') {
      if (item.content !== '') {
        parts.push({text: item.content});
      }
    } else if (Array.isArray(item.content)) {
      for (const p of item.content) {
        if (!isPlainRecord(p)) {
          continue;
        }
        const pType = typeof p.type === 'string' ? p.type.trim() : '';
        if (
          pType === 'input_text' ||
          pType === 'output_text' ||
          pType === 'text'
        ) {
          if (typeof p.text === 'string' && p.text !== '') {
            parts.push({text: p.text});
          }
        } else if (
          pType === 'input_image' ||
          pType === 'input_file' ||
          pType === 'input_audio' ||
          pType === 'input_video'
        ) {
          const mediaPart = await resolveGeminiInlineMedia(p);
          if (mediaPart) {
            parts.push(mediaPart);
          }
        }
      }
    }

    if (geminiRole === 'model' && attachThoughtSig && parts.length > 0) {
      const firstText = parts.find(
        (p) => typeof p.text === 'string' && p.text !== '',
      );
      if (firstText) {
        firstText.thoughtSignature = GEMINI_THOUGHT_SIGNATURE_BYPASS;
      }
    }

    if (parts.length > 0) {
      const last = contents.at(-1);
      if (last && last.role === geminiRole) {
        last.parts.push(...parts);
      } else {
        contents.push({role: geminiRole, parts});
      }
    }
  }

  out.contents = omitTrailingAssistantPrefill(
    contents,
    (c) => c.role === 'user',
    (c) =>
      c.role === 'model' && !c.parts.some((p) => p.functionCall !== undefined),
    diagnostics,
  );

  if (systemTexts.length > 0) {
    out.systemInstruction = {
      parts: [{text: systemTexts.join('\n')}],
    };
  }

  return {value: out, diagnostics};
}

function flattenChatAnnotationsForResponses(
  annotations: unknown,
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(annotations) || annotations.length === 0) {
    return undefined;
  }
  const out: Array<Record<string, unknown>> = [];
  for (const ann of annotations) {
    if (!isPlainRecord(ann)) {
      continue;
    }
    if (ann.type === 'url_citation' && isPlainRecord(ann.url_citation)) {
      out.push({
        type: 'url_citation',
        ...ann.url_citation,
      });
    } else {
      out.push({...ann});
    }
  }
  return out.length > 0 ? out : undefined;
}

function unwrapCustomToolInput(rawArguments: string | undefined): string {
  if (!rawArguments) {
    return '';
  }
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    if (isPlainRecord(parsed) && typeof parsed.input === 'string') {
      return parsed.input;
    }
  } catch {
    // Keep raw string when not a JSON wrapper object
  }
  return rawArguments;
}

/**
 * Direct Non-Streaming Response Converter: `openai -> openai_responses` (`ChatCompletionsResponseToResponsesResponseWithTools`).
 */
export function openAIChatResponseToResponses(
  resp: OpenAITextResponse,
  info: ConvMeta | null | undefined,
): {value: OpenAIResponsesResponse; usage: Usage | null} {
  const id = resp.id || `resp_${generateHexId()}`;
  const choice = resp.choices?.[0];
  const {status, incompleteReason} = openAIFinishReasonToResponsesStatus(
    choice?.finish_reason,
  );
  const itemStatus = status === 'incomplete' ? 'incomplete' : 'completed';
  const toolState = info?.responsesToolState();
  const output: ResponsesOutput[] = [];

  if (choice?.message) {
    const msg = choice.message;
    const reasoning = msg.reasoning_content || msg.reasoning || '';
    if (reasoning !== '') {
      output.push(
        normalizeResponsesOutputForJson({
          type: 'reasoning',
          id: `${id}_reasoning_0`,
          status: itemStatus,
          summary: [{type: 'summary_text', text: reasoning}],
        }),
      );
    }

    const text = extractChatStringText(msg.content);
    if (
      text !== '' ||
      (!reasoning && (!msg.tool_calls || msg.tool_calls.length === 0))
    ) {
      const anns = flattenChatAnnotationsForResponses(msg.annotations);
      output.push({
        type: 'message',
        id: `${id}_msg_0`,
        status: itemStatus,
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text,
            annotations: anns ?? [],
          },
        ],
      });
    }

    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const upstreamName = tc.function?.name ?? '';
        const callId = tc.id || `call_${generateHexId()}`;
        const restored = restoreResponsesToolName(toolState, upstreamName);
        if (isResponsesCustomTool(toolState, upstreamName)) {
          output.push(
            normalizeResponsesOutputForJson({
              type: 'custom_tool_call',
              id: callId,
              status: itemStatus,
              call_id: callId,
              name: restored.name,
              ...(restored.namespace ? {namespace: restored.namespace} : {}),
              input: unwrapCustomToolInput(tc.function?.arguments),
            }),
          );
        } else {
          output.push({
            type: 'function_call',
            id: callId,
            status: itemStatus,
            call_id: callId,
            name: restored.name,
            ...(restored.namespace ? {namespace: restored.namespace} : {}),
            arguments: tc.function?.arguments ?? '{}',
          });
        }
      }
    }
  }

  const usage = resp.usage ? usageFromChatUsage(resp.usage) : null;
  const createdNum =
    typeof resp.created === 'number'
      ? resp.created
      : typeof resp.created === 'string' && resp.created.trim() !== ''
        ? Math.trunc(Number(resp.created)) || unixNowSeconds()
        : unixNowSeconds();
  const out = createOpenAIResponsesResponse({
    id,
    object: 'response',
    created_at: createdNum,
    status,
    ...(incompleteReason
      ? {incomplete_details: {reason: incompleteReason}}
      : {}),
    model: resp.model ?? '',
    output,
    ...(usage ? {usage} : {}),
  });

  return {value: out, usage};
}

interface ActiveChatToResponsesTool {
  slotIndex: number;
  callId: string;
  upstreamName: string;
  restoredName: string;
  namespace?: string;
  isCustom: boolean;
  announced: boolean;
  outputIndex: number;
  arguments: string;
  closed: boolean;
}

/** Stateful stream state for `openai -> openai_responses` SSE conversion (`ChatToResponsesStreamState`). */
export class ChatToResponsesStreamState {
  id: string;
  model: string;
  createdAt: number;
  readonly emitSequenceNumber: boolean;
  private seq = 0;
  private createdSent = false;
  private nextOutputIndex = 0;
  private status = 'completed';
  private incompleteReason?: string;
  private usage: Usage | null = null;
  private accumulatedText = '';

  private reasoningOpen = false;
  private reasoningOutputIndex = -1;
  private reasoningItemId = '';
  private reasoningSegment = 0;
  private reasoningText = '';

  private messageOpen = false;
  private messageOutputIndex = -1;
  private messageItemId = '';
  private messageSegment = 0;
  private messageText = '';
  private messageAnnotations: Array<Record<string, unknown>> = [];

  private readonly toolsBySlot = new Map<number, ActiveChatToResponsesTool>();
  private readonly completedOutput: ResponsesOutput[] = [];
  private finalized = false;

  constructor(options?: {
    id?: string;
    model?: string;
    created?: number;
    emitSequenceNumber?: boolean;
  }) {
    this.id = options?.id || `resp_${generateHexId()}`;
    this.model = options?.model ?? '';
    this.createdAt = options?.created || unixNowSeconds();
    this.emitSequenceNumber = Boolean(options?.emitSequenceNumber);
  }

  streamUsage(): Usage | null {
    return this.usage;
  }

  setStreamUsage(u: Usage): void {
    this.usage = u;
  }

  usageText(): string {
    return this.accumulatedText;
  }

  private wrapEvent(payload: ResponsesStreamEvent): ChatToResponsesStreamEvent {
    const withSeq: ResponsesStreamEvent = this.emitSequenceNumber
      ? {...payload, sequence_number: this.seq++}
      : payload;
    return {
      type: withSeq.type,
      payload: createResponsesStreamEvent(withSeq),
    };
  }

  private ensureCreated(events: ChatToResponsesStreamEvent[]): void {
    if (this.createdSent) {
      return;
    }
    this.createdSent = true;
    events.push(
      this.wrapEvent({
        type: 'response.created',
        response: createOpenAIResponsesResponse({
          id: this.id,
          object: 'response',
          created_at: this.createdAt,
          status: 'in_progress',
          model: this.model,
          output: [],
        }),
      }),
    );
  }

  private closeOpenDeltas(
    events: ChatToResponsesStreamEvent[],
    itemStatus: string,
    toolState?: ResponsesToolState,
  ): void {
    if (this.reasoningOpen) {
      this.reasoningOpen = false;
      events.push(
        this.wrapEvent({
          type: 'response.reasoning_summary_text.done',
          item_id: this.reasoningItemId,
          output_index: this.reasoningOutputIndex,
          summary_index: 0,
          text: this.reasoningText,
        }),
      );
      events.push(
        this.wrapEvent({
          type: 'response.reasoning_summary_part.done',
          item_id: this.reasoningItemId,
          output_index: this.reasoningOutputIndex,
          summary_index: 0,
          part: {type: 'summary_text', text: this.reasoningText},
        }),
      );
      const item = normalizeResponsesOutputForJson({
        type: 'reasoning',
        id: this.reasoningItemId,
        status: itemStatus,
        summary: [{type: 'summary_text', text: this.reasoningText}],
      });
      this.completedOutput.push(item);
      events.push(
        this.wrapEvent({
          type: 'response.output_item.done',
          output_index: this.reasoningOutputIndex,
          item,
        }),
      );
      this.reasoningSegment += 1;
      this.reasoningText = '';
    }

    if (this.messageOpen) {
      this.messageOpen = false;
      events.push(
        this.wrapEvent({
          type: 'response.output_text.done',
          item_id: this.messageItemId,
          output_index: this.messageOutputIndex,
          content_index: 0,
          text: this.messageText,
        }),
      );
      const item: ResponsesOutput = {
        type: 'message',
        id: this.messageItemId,
        status: itemStatus,
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: this.messageText,
            annotations: [...this.messageAnnotations],
          },
        ],
      };
      this.completedOutput.push(item);
      events.push(
        this.wrapEvent({
          type: 'response.output_item.done',
          output_index: this.messageOutputIndex,
          item,
        }),
      );
      this.messageSegment += 1;
      this.messageText = '';
      this.messageAnnotations = [];
    }

    for (const tool of this.toolsBySlot.values()) {
      if (tool.closed) {
        continue;
      }
      if (!tool.announced && tool.upstreamName !== '') {
        this.announceTool(tool, events, toolState);
      }
      if (!tool.announced) {
        continue;
      }
      tool.closed = true;
      if (tool.isCustom) {
        const unwrapped = unwrapCustomToolInput(tool.arguments);
        if (unwrapped !== '') {
          events.push(
            this.wrapEvent({
              type: 'response.custom_tool_call_input.delta',
              item_id: tool.callId,
              output_index: tool.outputIndex,
              delta: unwrapped,
            }),
          );
        }
        events.push(
          this.wrapEvent({
            type: 'response.custom_tool_call_input.done',
            item_id: tool.callId,
            output_index: tool.outputIndex,
            input: unwrapped,
          }),
        );
        const item = normalizeResponsesOutputForJson({
          type: 'custom_tool_call',
          id: tool.callId,
          status: itemStatus,
          call_id: tool.callId,
          name: tool.restoredName,
          ...(tool.namespace ? {namespace: tool.namespace} : {}),
          input: unwrapped,
        });
        this.completedOutput.push(item);
        events.push(
          this.wrapEvent({
            type: 'response.output_item.done',
            output_index: tool.outputIndex,
            item,
          }),
        );
      } else {
        const args = tool.arguments || '{}';
        events.push(
          this.wrapEvent({
            type: 'response.function_call_arguments.done',
            item_id: tool.callId,
            output_index: tool.outputIndex,
            arguments: args,
            ...(this.emitSequenceNumber ? {name: tool.restoredName} : {}),
          }),
        );
        const item: ResponsesOutput = {
          type: 'function_call',
          id: tool.callId,
          status: itemStatus,
          call_id: tool.callId,
          name: tool.restoredName,
          ...(tool.namespace ? {namespace: tool.namespace} : {}),
          arguments: args,
        };
        this.completedOutput.push(item);
        events.push(
          this.wrapEvent({
            type: 'response.output_item.done',
            output_index: tool.outputIndex,
            item,
          }),
        );
      }
    }
  }

  private announceTool(
    tool: ActiveChatToResponsesTool,
    events: ChatToResponsesStreamEvent[],
    toolState?: ResponsesToolState,
  ): void {
    const restored = restoreResponsesToolName(toolState, tool.upstreamName);
    tool.restoredName = restored.name;
    tool.namespace = restored.namespace;
    tool.isCustom = isResponsesCustomTool(toolState, tool.upstreamName);
    tool.outputIndex = this.nextOutputIndex++;
    tool.announced = true;

    const addedItem: ResponsesOutput = tool.isCustom
      ? normalizeResponsesOutputForJson({
          type: 'custom_tool_call',
          id: tool.callId,
          status: 'in_progress',
          call_id: tool.callId,
          name: tool.restoredName,
          ...(tool.namespace ? {namespace: tool.namespace} : {}),
          input: '',
        })
      : {
          type: 'function_call',
          id: tool.callId,
          status: 'in_progress',
          call_id: tool.callId,
          name: tool.restoredName,
          ...(tool.namespace ? {namespace: tool.namespace} : {}),
          arguments: '',
        };

    events.push(
      this.wrapEvent({
        type: 'response.output_item.added',
        output_index: tool.outputIndex,
        item: addedItem,
      }),
    );

    if (!tool.isCustom && tool.arguments !== '') {
      events.push(
        this.wrapEvent({
          type: 'response.function_call_arguments.delta',
          item_id: tool.callId,
          output_index: tool.outputIndex,
          delta: tool.arguments,
        }),
      );
    }
  }

  convertChunk(
    chunk: ChatCompletionsStreamResponse,
    info: ConvMeta | null | undefined,
  ): {events: ChatToResponsesStreamEvent[]; usage: Usage | null} {
    if (chunk.id && !this.createdSent) {
      this.id = chunk.id;
    }
    if (chunk.model) {
      this.model = chunk.model;
    }
    if (chunk.usage) {
      const normU = usageFromChatUsage(chunk.usage);
      if (!this.usage) {
        this.usage = normU;
      } else {
        mergeUsageNonZero(this.usage, normU);
      }
    }

    const toolState = info?.responsesToolState();
    const events: ChatToResponsesStreamEvent[] = [];
    this.ensureCreated(events);

    const choice = chunk.choices?.[0];
    if (choice?.delta) {
      const delta = choice.delta;
      const reasoning = delta.reasoning_content ?? delta.reasoning ?? '';
      if (reasoning !== '') {
        if (!this.reasoningOpen) {
          this.reasoningOpen = true;
          this.reasoningOutputIndex = this.nextOutputIndex++;
          this.reasoningItemId = `${this.id}_reasoning_${this.reasoningSegment}`;
          events.push(
            this.wrapEvent({
              type: 'response.output_item.added',
              output_index: this.reasoningOutputIndex,
              item: normalizeResponsesOutputForJson({
                type: 'reasoning',
                id: this.reasoningItemId,
                status: 'in_progress',
                summary: [],
              }),
            }),
          );
          events.push(
            this.wrapEvent({
              type: 'response.reasoning_summary_part.added',
              item_id: this.reasoningItemId,
              output_index: this.reasoningOutputIndex,
              summary_index: 0,
              part: {type: 'summary_text', text: ''},
            }),
          );
        }
        this.reasoningText += reasoning;
        this.accumulatedText += reasoning;
        events.push(
          this.wrapEvent({
            type: 'response.reasoning_summary_text.delta',
            item_id: this.reasoningItemId,
            output_index: this.reasoningOutputIndex,
            summary_index: 0,
            delta: reasoning,
          }),
        );
      }

      if (typeof delta.content === 'string' && delta.content !== '') {
        if (this.reasoningOpen) {
          // Close reasoning before opening message so item order matches emission
          this.closeOpenDeltas(events, 'completed', toolState);
        }
        if (!this.messageOpen) {
          this.messageOpen = true;
          this.messageOutputIndex = this.nextOutputIndex++;
          this.messageItemId = `${this.id}_msg_${this.messageSegment}`;
          events.push(
            this.wrapEvent({
              type: 'response.output_item.added',
              output_index: this.messageOutputIndex,
              item: {
                type: 'message',
                id: this.messageItemId,
                status: 'in_progress',
                role: 'assistant',
                content: [],
              },
            }),
          );
          events.push(
            this.wrapEvent({
              type: 'response.content_part.added',
              item_id: this.messageItemId,
              output_index: this.messageOutputIndex,
              content_index: 0,
              part: {type: 'output_text', text: '', annotations: []},
            }),
          );
        }
        this.messageText += delta.content;
        this.accumulatedText += delta.content;
        events.push(
          this.wrapEvent({
            type: 'response.output_text.delta',
            item_id: this.messageItemId,
            output_index: this.messageOutputIndex,
            content_index: 0,
            delta: delta.content,
          }),
        );
      }

      if (Array.isArray(delta.annotations) && delta.annotations.length > 0) {
        const flattened = flattenChatAnnotationsForResponses(delta.annotations);
        if (flattened) {
          if (!this.messageOpen) {
            this.messageOpen = true;
            this.messageOutputIndex = this.nextOutputIndex++;
            this.messageItemId = `${this.id}_msg_${this.messageSegment}`;
            events.push(
              this.wrapEvent({
                type: 'response.output_item.added',
                output_index: this.messageOutputIndex,
                item: {
                  type: 'message',
                  id: this.messageItemId,
                  status: 'in_progress',
                  role: 'assistant',
                  content: [],
                },
              }),
            );
          }
          for (const ann of flattened) {
            const annIdx = this.messageAnnotations.length;
            this.messageAnnotations.push(ann);
            events.push(
              this.wrapEvent({
                type: 'response.output_text.annotation.added',
                item_id: this.messageItemId,
                output_index: this.messageOutputIndex,
                content_index: 0,
                annotation_index: annIdx,
                annotation: ann,
              }),
            );
          }
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const slot = tc.index ?? 0;
          let entry = this.toolsBySlot.get(slot);
          if (!entry || entry.closed) {
            entry = {
              slotIndex: slot,
              callId: tc.id || `call_${generateHexId()}`,
              upstreamName: tc.function?.name ?? '',
              restoredName: tc.function?.name ?? '',
              isCustom: false,
              announced: false,
              outputIndex: -1,
              arguments: '',
              closed: false,
            };
            this.toolsBySlot.set(slot, entry);
          } else {
            if (tc.id) {
              entry.callId = tc.id;
            }
            if (tc.function?.name) {
              entry.upstreamName += tc.function.name;
            }
          }

          const argDelta = tc.function?.arguments ?? '';
          if (argDelta !== '') {
            entry.arguments += argDelta;
            this.accumulatedText += argDelta;
          }

          if (!entry.announced && entry.upstreamName !== '') {
            this.announceTool(entry, events, toolState);
          } else if (entry.announced && !entry.isCustom && argDelta !== '') {
            events.push(
              this.wrapEvent({
                type: 'response.function_call_arguments.delta',
                item_id: entry.callId,
                output_index: entry.outputIndex,
                delta: argDelta,
              }),
            );
          }
        }
      }
    }

    if (choice?.finish_reason) {
      const mapped = openAIFinishReasonToResponsesStatus(choice.finish_reason);
      this.status = mapped.status;
      this.incompleteReason = mapped.incompleteReason;
      const itemStatus =
        this.status === 'incomplete' ? 'incomplete' : 'completed';
      this.closeOpenDeltas(events, itemStatus, toolState);
    }

    return {events, usage: this.usage};
  }

  finalize(info: ConvMeta | null | undefined): {
    events: ChatToResponsesStreamEvent[];
    usage: Usage | null;
  } {
    if (this.finalized) {
      return {events: [], usage: this.usage};
    }
    this.finalized = true;
    const events: ChatToResponsesStreamEvent[] = [];
    this.ensureCreated(events);
    const itemStatus =
      this.status === 'incomplete' ? 'incomplete' : 'completed';
    this.closeOpenDeltas(events, itemStatus, info?.responsesToolState());

    const terminalType =
      this.status === 'incomplete'
        ? 'response.incomplete'
        : 'response.completed';
    events.push(
      this.wrapEvent({
        type: terminalType,
        response: createOpenAIResponsesResponse({
          id: this.id,
          object: 'response',
          created_at: this.createdAt,
          status: this.status,
          ...(this.incompleteReason
            ? {incomplete_details: {reason: this.incompleteReason}}
            : {}),
          model: this.model,
          output: [...this.completedOutput],
          ...(this.usage ? {usage: this.usage} : {}),
        }),
      }),
    );

    return {events, usage: this.usage};
  }

  /** Emits structured `error` and `response.failed` events when upstream streaming aborts mid-stream. */
  fail(
    code: string,
    message: string,
    param?: string,
  ): ChatToResponsesStreamEvent[] {
    if (this.finalized) {
      return [];
    }
    this.finalized = true;
    const events: ChatToResponsesStreamEvent[] = [];
    this.ensureCreated(events);
    this.closeOpenDeltas(events, 'failed');

    events.push(
      this.wrapEvent({
        type: 'error',
        code,
        message,
        ...(param ? {param} : {}),
      }),
    );
    events.push(
      this.wrapEvent({
        type: 'response.failed',
        response: createOpenAIResponsesResponse({
          id: this.id,
          object: 'response',
          created_at: this.createdAt,
          status: 'failed',
          error: {code, message, ...(param ? {param} : {})},
          model: this.model,
          output: [...this.completedOutput],
          ...(this.usage ? {usage: this.usage} : {}),
        }),
      }),
    );
    return events;
  }
}

function appendParagraphSeparated(existing: string, next: string): string {
  if (next === '') {
    return existing;
  }
  if (existing === '') {
    return next;
  }
  if (existing.endsWith('\n') || next.startsWith('\n')) {
    return `${existing}${next}`;
  }
  return `${existing}\n\n${next}`;
}

function responsesAnnotationToChatCitation(
  ann: Record<string, unknown>,
): Record<string, unknown> {
  if (isPlainRecord(ann.url_citation)) {
    return ann;
  }
  const {type: _type, ...rest} = ann;
  return {
    type: 'url_citation',
    url_citation: rest,
  };
}

/**
 * Direct Non-Streaming Response Converter: `openai_responses -> openai` (`ResponsesResponseToChatCompletionsResponse`).
 */
export function openAIResponsesResponseToChat(resp: OpenAIResponsesResponse): {
  value: OpenAITextResponse;
  usage: Usage;
} {
  let contentText = '';
  let fallbackText = '';
  let reasoningText = '';
  const toolCalls: ToolCallResponse[] = [];
  const annotations: Array<Record<string, unknown>> = [];

  for (const item of resp.output ?? []) {
    if (!item) {
      continue;
    }
    if (item.type === 'reasoning') {
      const contentPiece = Array.isArray(item.content)
        ? item.content
            .filter((p) => typeof p.text === 'string' && p.text !== '')
            .map((p) => p.text!)
            .join('\n\n')
        : '';
      const summaryPiece =
        contentPiece === '' && Array.isArray(item.summary)
          ? item.summary
              .filter((s) => typeof s.text === 'string' && s.text !== '')
              .map((s) => s.text)
              .join('\n\n')
          : contentPiece;
      reasoningText = appendParagraphSeparated(reasoningText, summaryPiece);
    } else if (item.type === 'message') {
      const isAssistant = !item.role || item.role === 'assistant';
      for (const part of item.content ?? []) {
        if (typeof part.text === 'string' && part.text !== '') {
          if (isAssistant && part.type === 'output_text') {
            contentText = appendParagraphSeparated(contentText, part.text);
          } else {
            fallbackText = appendParagraphSeparated(fallbackText, part.text);
          }
        }
        if (Array.isArray(part.annotations)) {
          for (const ann of part.annotations) {
            if (isPlainRecord(ann)) {
              annotations.push(responsesAnnotationToChatCitation(ann));
            }
          }
        }
      }
    } else if (
      item.type === 'function_call' ||
      item.type === 'custom_tool_call'
    ) {
      const callId = item.call_id || item.id || `call_${generateHexId()}`;
      const fnName = namespacedToolName(item.namespace, item.name ?? '');
      const args =
        item.type === 'custom_tool_call'
          ? JSON.stringify({input: item.input ?? ''})
          : (item.arguments ?? '{}');
      toolCalls.push({
        id: callId,
        type: 'function',
        function: {name: fnName, arguments: args},
      });
    }
  }

  const finalContent = contentText !== '' ? contentText : fallbackText;
  const finishReason = responsesStatusToOpenAIFinishReason(
    resp.status,
    resp.incomplete_details?.reason,
    toolCalls.length > 0,
  );
  const usage = usageFromResponsesUsage(resp.usage);

  const out = createOpenAITextResponse({
    id: resp.id || `chatcmpl-${generateHexId()}`,
    object: 'chat.completion',
    created: Math.trunc(resp.created_at || unixNowSeconds()),
    model: resp.model ?? '',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: finalContent,
          ...(reasoningText !== '' ? {reasoning_content: reasoningText} : {}),
          ...(toolCalls.length > 0 ? {tool_calls: toolCalls} : {}),
          ...(annotations.length > 0 ? {annotations} : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage,
  });

  return {value: out, usage};
}

interface ResponsesToChatToolEntry {
  index: number;
  callId: string;
  itemId: string;
  name: string;
  isCustom: boolean;
  started: boolean;
  sentArgs: string;
}

/** Stateful stream state for `openai_responses -> openai` SSE conversion (`ResponsesToChatStreamState`). */
export class ResponsesToChatStreamState {
  id: string;
  model: string;
  created: number;
  readonly includeUsage: boolean;
  private startSent = false;
  private finishSent = false;
  private usage: Usage | null = null;
  private streamedText = false;
  private streamedReasoning = false;
  private needReasoningBreak = false;
  private nextToolIndex = 0;
  private readonly toolsByOutputIdx = new Map<
    number,
    ResponsesToChatToolEntry
  >();
  private readonly toolsByItemId = new Map<string, ResponsesToChatToolEntry>();
  private accumulatedText = '';

  constructor(options?: {
    id?: string;
    model?: string;
    created?: number;
    includeUsage?: boolean;
  }) {
    this.id = options?.id || `chatcmpl-${generateHexId()}`;
    this.model = options?.model ?? '';
    this.created = options?.created || unixNowSeconds();
    this.includeUsage = Boolean(options?.includeUsage);
  }

  streamUsage(): Usage | null {
    return this.usage;
  }

  setStreamUsage(u: Usage): void {
    this.usage = u;
  }

  usageText(): string {
    return this.accumulatedText;
  }

  private ensureStart(chunks: ChatCompletionsStreamResponse[]): void {
    if (this.startSent) {
      return;
    }
    this.startSent = true;
    chunks.push(
      createOpenAIStreamResponse({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [
          {
            index: 0,
            delta: {role: 'assistant', content: ''},
            finish_reason: null,
          },
        ],
      }),
    );
  }

  private getOrCreateTool(
    outputIdx?: number,
    itemId?: string,
    callId?: string,
    name?: string,
    isCustom = false,
  ): ResponsesToChatToolEntry {
    if (outputIdx !== undefined && this.toolsByOutputIdx.has(outputIdx)) {
      return this.toolsByOutputIdx.get(outputIdx)!;
    }
    if (itemId && this.toolsByItemId.has(itemId)) {
      return this.toolsByItemId.get(itemId)!;
    }
    const entry: ResponsesToChatToolEntry = {
      index: this.nextToolIndex++,
      callId: callId || itemId || `call_${generateHexId()}`,
      itemId: itemId ?? '',
      name: name ?? '',
      isCustom,
      started: false,
      sentArgs: '',
    };
    if (outputIdx !== undefined) {
      this.toolsByOutputIdx.set(outputIdx, entry);
    }
    if (itemId) {
      this.toolsByItemId.set(itemId, entry);
    }
    return entry;
  }

  convertChunk(event: ResponsesStreamEvent): {
    chunks: ChatCompletionsStreamResponse[];
    usage: Usage | null;
  } {
    const t = event.type ?? '';
    if (t === 'response.failed' || t === 'response.error' || t === 'error') {
      const msg =
        event.message ||
        (isPlainRecord(event.error) && typeof event.error.message === 'string'
          ? event.error.message
          : '') ||
        (isPlainRecord(event.response?.error) &&
        typeof event.response.error.message === 'string'
          ? event.response.error.message
          : 'responses stream failed');
      throw new Error(`responses stream error: ${msg}`);
    }

    if (event.response) {
      if (event.response.id) {
        this.id = event.response.id;
      }
      if (event.response.model) {
        this.model = event.response.model;
      }
      if (event.response.created_at) {
        this.created = Math.trunc(event.response.created_at);
      }
      if (event.response.usage) {
        const u = usageFromResponsesUsage(event.response.usage);
        if (!this.usage) {
          this.usage = u;
        } else {
          mergeUsageNonZero(this.usage, u);
        }
      }
    }

    const chunks: ChatCompletionsStreamResponse[] = [];

    if (t === 'response.created') {
      this.ensureStart(chunks);
      return {chunks, usage: this.usage};
    }

    if (
      t === 'response.reasoning_summary_text.delta' ||
      t === 'response.reasoning_text.delta'
    ) {
      const delta = event.delta ?? '';
      if (delta !== '') {
        this.ensureStart(chunks);
        const piece =
          this.needReasoningBreak && this.streamedReasoning
            ? `\n\n${delta}`
            : delta;
        this.needReasoningBreak = false;
        this.streamedReasoning = true;
        this.accumulatedText += piece;
        chunks.push(
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model: this.model,
            choices: [
              {
                index: 0,
                delta: {reasoning_content: piece},
                finish_reason: null,
              },
            ],
          }),
        );
      }
      return {chunks, usage: this.usage};
    }

    if (
      t === 'response.reasoning_summary_text.done' ||
      t === 'response.reasoning_text.done'
    ) {
      if (this.streamedReasoning) {
        this.needReasoningBreak = true;
      }
      return {chunks, usage: this.usage};
    }

    if (t === 'response.output_text.delta') {
      const delta = event.delta ?? '';
      if (delta !== '') {
        this.ensureStart(chunks);
        this.streamedText = true;
        this.accumulatedText += delta;
        chunks.push(
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model: this.model,
            choices: [{index: 0, delta: {content: delta}, finish_reason: null}],
          }),
        );
      }
      return {chunks, usage: this.usage};
    }

    if (t === 'response.output_text.annotation.added' && event.annotation) {
      this.ensureStart(chunks);
      chunks.push(
        createOpenAIStreamResponse({
          id: this.id,
          object: 'chat.completion.chunk',
          created: this.created,
          model: this.model,
          choices: [
            {
              index: 0,
              delta: {
                annotations: [
                  responsesAnnotationToChatCitation(event.annotation),
                ],
              },
              finish_reason: null,
            },
          ],
        }),
      );
      return {chunks, usage: this.usage};
    }

    if (
      (t === 'response.output_item.added' ||
        t === 'response.output_item.done') &&
      event.item &&
      (event.item.type === 'function_call' ||
        event.item.type === 'custom_tool_call')
    ) {
      this.ensureStart(chunks);
      const isCustom = event.item.type === 'custom_tool_call';
      const fnName = namespacedToolName(
        event.item.namespace,
        event.item.name ?? '',
      );
      const entry = this.getOrCreateTool(
        event.output_index,
        event.item.id,
        event.item.call_id || event.item.id,
        fnName,
        isCustom,
      );
      if (fnName) {
        entry.name = fnName;
      }
      if (event.item.call_id) {
        entry.callId = event.item.call_id;
      }

      if (!entry.started && entry.name !== '') {
        entry.started = true;
        chunks.push(
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model: this.model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: entry.index,
                      id: entry.callId,
                      type: 'function',
                      function: {name: entry.name, arguments: ''},
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
      }

      if (t === 'response.output_item.done') {
        const fullArgs = isCustom
          ? JSON.stringify({input: event.item.input ?? ''})
          : (event.item.arguments ?? '');
        if (fullArgs !== '' && entry.sentArgs === '') {
          entry.sentArgs = fullArgs;
          this.accumulatedText += fullArgs;
          chunks.push(
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: entry.index,
                        type: 'function',
                        function: {arguments: fullArgs},
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
          );
        }
      }
      return {chunks, usage: this.usage};
    }

    if (t === 'response.function_call_arguments.delta') {
      const delta = event.delta ?? '';
      if (delta !== '') {
        this.ensureStart(chunks);
        const entry = this.getOrCreateTool(event.output_index, event.item_id);
        entry.sentArgs += delta;
        this.accumulatedText += delta;
        chunks.push(
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model: this.model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: entry.index,
                      ...(entry.started
                        ? {}
                        : {
                            id: entry.callId,
                            function: {name: entry.name, arguments: delta},
                          }),
                      type: 'function',
                      ...(entry.started ? {function: {arguments: delta}} : {}),
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        entry.started = true;
      }
      return {chunks, usage: this.usage};
    }

    if (t === 'response.custom_tool_call_input.done') {
      const entry = this.getOrCreateTool(
        event.output_index,
        event.item_id,
        undefined,
        event.name,
        true,
      );
      if (entry.sentArgs === '') {
        const wrapped = JSON.stringify({input: event.input ?? ''});
        entry.sentArgs = wrapped;
        this.accumulatedText += wrapped;
        this.ensureStart(chunks);
        chunks.push(
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model: this.model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: entry.index,
                      type: 'function',
                      function: {arguments: wrapped},
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
      }
      return {chunks, usage: this.usage};
    }

    if (
      t === 'response.completed' ||
      t === 'response.done' ||
      t === 'response.incomplete'
    ) {
      if (event.response) {
        const syncConverted = openAIResponsesResponseToChat(
          event.response,
        ).value;
        const syncMsg = syncConverted.choices[0]?.message;
        if (!this.streamedReasoning && syncMsg?.reasoning_content) {
          this.ensureStart(chunks);
          this.streamedReasoning = true;
          chunks.push(
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {reasoning_content: syncMsg.reasoning_content},
                  finish_reason: null,
                },
              ],
            }),
          );
        }
        if (
          !this.streamedText &&
          typeof syncMsg?.content === 'string' &&
          syncMsg.content !== ''
        ) {
          this.ensureStart(chunks);
          this.streamedText = true;
          chunks.push(
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {content: syncMsg.content},
                  finish_reason: null,
                },
              ],
            }),
          );
        }
        if (
          this.nextToolIndex === 0 &&
          Array.isArray(syncMsg?.tool_calls) &&
          syncMsg.tool_calls.length > 0
        ) {
          this.ensureStart(chunks);
          this.nextToolIndex = syncMsg.tool_calls.length;
          chunks.push(
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: syncMsg.tool_calls.map((tc, idx) => ({
                      ...tc,
                      index: idx,
                    })),
                  },
                  finish_reason: null,
                },
              ],
            }),
          );
        }
      }
      chunks.push(...this.emitTerminalChunks(event.response));
      return {chunks, usage: this.usage};
    }

    return {chunks, usage: this.usage};
  }

  private emitTerminalChunks(
    resp?: OpenAIResponsesResponse,
  ): ChatCompletionsStreamResponse[] {
    if (this.finishSent) {
      return [];
    }
    this.finishSent = true;
    const chunks: ChatCompletionsStreamResponse[] = [];
    this.ensureStart(chunks);
    const finishReason = responsesStatusToOpenAIFinishReason(
      resp?.status,
      resp?.incomplete_details?.reason,
      this.nextToolIndex > 0,
    );
    chunks.push(
      createOpenAIStreamResponse({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [{index: 0, delta: {}, finish_reason: finishReason}],
        ...(!this.includeUsage && this.usage ? {usage: this.usage} : {}),
      }),
    );
    if (this.includeUsage && this.usage) {
      chunks.push(
        createOpenAIStreamResponse({
          id: this.id,
          object: 'chat.completion.chunk',
          created: this.created,
          model: this.model,
          choices: [],
          usage: this.usage,
        }),
      );
    }
    return chunks;
  }

  finalize(): {chunks: ChatCompletionsStreamResponse[]; usage: Usage | null} {
    return {chunks: this.emitTerminalChunks(), usage: this.usage};
  }
}

function responsesAnnotationsToClaudeCitations(
  annotations: unknown,
  fullText: string,
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(annotations) || annotations.length === 0) {
    return undefined;
  }
  const out: Array<Record<string, unknown>> = [];
  for (const ann of annotations) {
    if (!isPlainRecord(ann)) {
      continue;
    }
    const inner = isPlainRecord(ann.url_citation) ? ann.url_citation : ann;
    if (typeof inner.url !== 'string' || inner.url === '') {
      continue;
    }
    let citedText =
      typeof inner.cited_text === 'string' ? inner.cited_text : undefined;
    if (
      !citedText &&
      typeof inner.start_index === 'number' &&
      typeof inner.end_index === 'number' &&
      inner.end_index > inner.start_index
    ) {
      citedText = runeSlice(fullText, inner.start_index, inner.end_index);
    }
    out.push({
      type: 'web_search_result_location',
      url: inner.url,
      ...(typeof inner.title === 'string' ? {title: inner.title} : {}),
      ...(citedText !== undefined ? {cited_text: citedText} : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function parseResponsesToolInputForClaude(
  item: ResponsesOutput,
): Record<string, unknown> {
  if (item.type === 'custom_tool_call') {
    return {input: item.input ?? ''};
  }
  const raw = item.arguments ?? '';
  if (raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isPlainRecord(parsed)) {
      return parsed;
    }
    return {input: raw};
  } catch {
    return {input: raw};
  }
}

/**
 * Direct Non-Streaming Response Converter: `openai_responses -> claude` (`ResponsesResponseToClaudeMessagesResponse`).
 */
export function openAIResponsesResponseToClaude(
  resp: OpenAIResponsesResponse,
): {value: ClaudeResponse; usage: Usage} {
  const blocks: ClaudeMediaMessage[] = [];
  let sawToolCall = false;

  for (const item of resp.output ?? []) {
    if (!item) {
      continue;
    }
    if (item.type === 'reasoning') {
      const contentPiece = Array.isArray(item.content)
        ? item.content
            .filter((p) => typeof p.text === 'string' && p.text !== '')
            .map((p) => p.text!)
            .join('\n\n')
        : '';
      const thinking =
        contentPiece === '' && Array.isArray(item.summary)
          ? item.summary
              .filter((s) => typeof s.text === 'string' && s.text !== '')
              .map((s) => s.text)
              .join('\n\n')
          : contentPiece;
      if (thinking !== '') {
        blocks.push({type: 'thinking', thinking});
      }
    } else if (item.type === 'message') {
      if (item.role && item.role !== 'assistant') {
        continue;
      }
      for (const part of item.content ?? []) {
        if (part.type === 'output_text' && typeof part.text === 'string') {
          const citations = responsesAnnotationsToClaudeCitations(
            part.annotations,
            part.text,
          );
          blocks.push({
            type: 'text',
            text: part.text,
            ...(citations ? {citations} : {}),
          });
        }
      }
    } else if (
      item.type === 'function_call' ||
      item.type === 'custom_tool_call'
    ) {
      sawToolCall = true;
      blocks.push({
        type: 'tool_use',
        id: item.call_id || item.id || `toolu_${generateHexId()}`,
        name: namespacedToolName(item.namespace, item.name ?? ''),
        input: parseResponsesToolInputForClaude(item),
      });
    }
  }

  if (blocks.length === 0) {
    blocks.push({type: 'text', text: ''});
  }

  const oaiFinish = responsesStatusToOpenAIFinishReason(
    resp.status,
    resp.incomplete_details?.reason,
    sawToolCall,
  );
  const stopReason =
    openAIFinishReasonToClaudeStopReason(oaiFinish) || 'end_turn';
  const canonicalUsage = usageFromResponsesUsage(resp.usage);
  const claudeUsage = claudeUsageFromOpenAI(canonicalUsage);

  const out = createClaudeResponse({
    id: resp.id || `msg_${generateHexId()}`,
    type: 'message',
    role: 'assistant',
    model: resp.model ?? '',
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: claudeUsage,
  });

  return {value: out, usage: canonicalUsage};
}

interface ResponsesToClaudeBlockState {
  claudeIndex: number;
  kind: 'thinking' | 'text' | 'tool_use';
  callId: string;
  name: string;
  isCustom: boolean;
  started: boolean;
  stopped: boolean;
  buffer: string;
  sentChars: number;
}

/** Stateful stream state for `openai_responses -> claude` SSE conversion (`ResponsesToClaudeStreamState`). */
export class ResponsesToClaudeStreamState {
  id: string;
  model: string;
  private messageStartSent = false;
  private done = false;
  private nextClaudeIndex = 0;
  private sawToolCall = false;
  private usage: Usage | null = null;
  private readonly blocksByOutputIdx = new Map<
    number,
    ResponsesToClaudeBlockState
  >();
  private readonly blocksByItemId = new Map<
    string,
    ResponsesToClaudeBlockState
  >();
  private lastByKind: Partial<
    Record<'thinking' | 'text' | 'tool_use', ResponsesToClaudeBlockState>
  > = {};
  private accumulatedText = '';

  constructor(options?: {id?: string; model?: string}) {
    this.id = options?.id || `msg_${generateHexId()}`;
    this.model = options?.model ?? '';
  }

  streamUsage(): Usage | null {
    return this.usage;
  }

  setStreamUsage(u: Usage): void {
    this.usage = u;
  }

  usageText(): string {
    return this.accumulatedText;
  }

  private ensureMessageStart(
    events: ClaudeResponse[],
    info: ConvMeta | null | undefined,
  ): void {
    if (this.messageStartSent) {
      return;
    }
    this.messageStartSent = true;
    const startUsage = this.usage
      ? claudeUsageFromOpenAI(this.usage)
      : {
          input_tokens: info?.getEstimatePromptTokens() ?? 0,
          output_tokens: 0,
        };
    events.push(
      createClaudeResponse({
        type: 'message_start',
        message: {
          id: this.id,
          type: 'message',
          role: 'assistant',
          model: this.model || info?.getOriginModelName() || '',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: startUsage,
        },
      }),
    );
  }

  private resolveBlock(
    kind: 'thinking' | 'text' | 'tool_use',
    outputIdx?: number,
    itemId?: string,
  ): ResponsesToClaudeBlockState {
    if (outputIdx !== undefined && this.blocksByOutputIdx.has(outputIdx)) {
      return this.blocksByOutputIdx.get(outputIdx)!;
    }
    if (itemId && this.blocksByItemId.has(itemId)) {
      return this.blocksByItemId.get(itemId)!;
    }
    const existing = this.lastByKind[kind];
    if (existing && !existing.stopped && outputIdx === undefined && !itemId) {
      return existing;
    }
    const block: ResponsesToClaudeBlockState = {
      claudeIndex: -1,
      kind,
      callId: itemId || `toolu_${generateHexId()}`,
      name: '',
      isCustom: false,
      started: false,
      stopped: false,
      buffer: '',
      sentChars: 0,
    };
    if (outputIdx !== undefined) {
      this.blocksByOutputIdx.set(outputIdx, block);
    }
    if (itemId) {
      this.blocksByItemId.set(itemId, block);
    }
    this.lastByKind[kind] = block;
    return block;
  }

  private startBlockIfReady(
    block: ResponsesToClaudeBlockState,
    events: ClaudeResponse[],
    info: ConvMeta | null | undefined,
  ): boolean {
    if (block.started) {
      return true;
    }
    if (block.kind === 'tool_use' && block.name === '') {
      return false;
    }
    this.ensureMessageStart(events, info);
    block.claudeIndex = this.nextClaudeIndex++;
    block.started = true;
    if (block.kind === 'thinking') {
      events.push(
        createClaudeResponse({
          type: 'content_block_start',
          index: block.claudeIndex,
          content_block: {type: 'thinking', thinking: ''},
        }),
      );
    } else if (block.kind === 'text') {
      events.push(
        createClaudeResponse({
          type: 'content_block_start',
          index: block.claudeIndex,
          content_block: {type: 'text', text: ''},
        }),
      );
    } else {
      this.sawToolCall = true;
      events.push(
        createClaudeResponse({
          type: 'content_block_start',
          index: block.claudeIndex,
          content_block: {
            type: 'tool_use',
            id: block.callId,
            name: block.name,
            input: {},
          },
        }),
      );
    }
    return true;
  }

  private flushBlockDelta(
    block: ResponsesToClaudeBlockState,
    events: ClaudeResponse[],
    info: ConvMeta | null | undefined,
  ): void {
    if (!this.startBlockIfReady(block, events, info)) {
      return;
    }
    if (block.buffer.length <= block.sentChars) {
      return;
    }
    const unsent = block.buffer.slice(block.sentChars);
    block.sentChars = block.buffer.length;
    this.accumulatedText += unsent;

    if (block.kind === 'thinking') {
      events.push(
        createClaudeResponse({
          type: 'content_block_delta',
          index: block.claudeIndex,
          delta: {type: 'thinking_delta', thinking: unsent},
        }),
      );
    } else if (block.kind === 'text') {
      events.push(
        createClaudeResponse({
          type: 'content_block_delta',
          index: block.claudeIndex,
          delta: {type: 'text_delta', text: unsent},
        }),
      );
    } else {
      events.push(
        createClaudeResponse({
          type: 'content_block_delta',
          index: block.claudeIndex,
          delta: {type: 'input_json_delta', partial_json: unsent},
        }),
      );
    }
  }

  private stopBlock(
    block: ResponsesToClaudeBlockState,
    events: ClaudeResponse[],
    info: ConvMeta | null | undefined,
  ): void {
    if (block.stopped) {
      return;
    }
    this.flushBlockDelta(block, events, info);
    if (block.started) {
      block.stopped = true;
      events.push(
        createClaudeResponse({
          type: 'content_block_stop',
          index: block.claudeIndex,
        }),
      );
    }
  }

  convertChunk(
    event: ResponsesStreamEvent,
    info: ConvMeta | null | undefined,
  ): {events: ClaudeResponse[]; usage: Usage | null} {
    if (this.done) {
      return {events: [], usage: this.usage};
    }

    const t = event.type ?? '';
    if (t === 'response.failed' || t === 'response.error' || t === 'error') {
      const msg =
        event.message ||
        (isPlainRecord(event.error) && typeof event.error.message === 'string'
          ? event.error.message
          : 'responses stream failed');
      throw new Error(`responses stream error: ${msg}`);
    }

    if (event.response) {
      if (event.response.id) {
        this.id = event.response.id;
      }
      if (event.response.model) {
        this.model = event.response.model;
      }
      if (event.response.usage) {
        const u = usageFromResponsesUsage(event.response.usage);
        if (!this.usage) {
          this.usage = u;
        } else {
          mergeUsageNonZero(this.usage, u);
        }
      }
    }

    const events: ClaudeResponse[] = [];

    if (t === 'response.created') {
      this.ensureMessageStart(events, info);
      return {events, usage: this.usage};
    }

    if (
      t === 'response.output_item.added' ||
      t === 'response.output_item.done'
    ) {
      const item = event.item;
      if (item) {
        if (item.type === 'reasoning') {
          const block = this.resolveBlock(
            'thinking',
            event.output_index,
            item.id,
          );
          if (t === 'response.output_item.done') {
            const text = Array.isArray(item.summary)
              ? item.summary.map((s) => s.text).join('\n\n')
              : '';
            if (text.length > block.buffer.length) {
              block.buffer = text;
            }
            this.stopBlock(block, events, info);
          }
        } else if (item.type === 'message') {
          const block = this.resolveBlock('text', event.output_index, item.id);
          if (t === 'response.output_item.done') {
            const text = Array.isArray(item.content)
              ? item.content
                  .filter((p) => p.type === 'output_text' && p.text)
                  .map((p) => p.text!)
                  .join('')
              : '';
            if (text.length > block.buffer.length) {
              block.buffer = text;
            }
            this.stopBlock(block, events, info);
          }
        } else if (
          item.type === 'function_call' ||
          item.type === 'custom_tool_call'
        ) {
          const block = this.resolveBlock(
            'tool_use',
            event.output_index,
            item.id,
          );
          block.isCustom = item.type === 'custom_tool_call';
          if (item.call_id || item.id) {
            block.callId = item.call_id || item.id!;
          }
          if (item.name) {
            block.name = namespacedToolName(item.namespace, item.name);
          }
          this.startBlockIfReady(block, events, info);
          if (t === 'response.output_item.done') {
            const fullJson = block.isCustom
              ? JSON.stringify({input: item.input ?? ''})
              : (item.arguments ?? '');
            if (fullJson.length > block.buffer.length) {
              block.buffer = fullJson;
            }
            this.stopBlock(block, events, info);
          }
        }
      }
      return {events, usage: this.usage};
    }

    if (
      t === 'response.reasoning_summary_text.delta' ||
      t === 'response.reasoning_text.delta'
    ) {
      if (event.delta) {
        const block = this.resolveBlock(
          'thinking',
          event.output_index,
          event.item_id,
        );
        block.buffer += event.delta;
        this.flushBlockDelta(block, events, info);
      }
      return {events, usage: this.usage};
    }

    if (t === 'response.output_text.delta') {
      if (event.delta) {
        const block = this.resolveBlock(
          'text',
          event.output_index,
          event.item_id,
        );
        block.buffer += event.delta;
        this.flushBlockDelta(block, events, info);
      }
      return {events, usage: this.usage};
    }

    if (t === 'response.output_text.annotation.added' && event.annotation) {
      const cits = responsesAnnotationsToClaudeCitations(
        [event.annotation],
        '',
      );
      if (cits && cits.length > 0) {
        const block = this.resolveBlock(
          'text',
          event.output_index,
          event.item_id,
        );
        this.startBlockIfReady(block, events, info);
        for (const cit of cits) {
          events.push(
            createClaudeResponse({
              type: 'content_block_delta',
              index: block.claudeIndex,
              delta: {type: 'citations_delta', citation: cit},
            }),
          );
        }
      }
      return {events, usage: this.usage};
    }

    if (t === 'response.function_call_arguments.delta') {
      if (event.delta) {
        const block = this.resolveBlock(
          'tool_use',
          event.output_index,
          event.item_id,
        );
        block.buffer += event.delta;
        this.flushBlockDelta(block, events, info);
      }
      return {events, usage: this.usage};
    }

    if (t === 'response.custom_tool_call_input.done') {
      const block = this.resolveBlock(
        'tool_use',
        event.output_index,
        event.item_id,
      );
      block.isCustom = true;
      const wrapped = JSON.stringify({input: event.input ?? ''});
      if (wrapped.length > block.buffer.length) {
        block.buffer = wrapped;
      }
      this.flushBlockDelta(block, events, info);
      return {events, usage: this.usage};
    }

    if (
      t === 'response.completed' ||
      t === 'response.done' ||
      t === 'response.incomplete'
    ) {
      if (event.response) {
        for (
          let idx = 0;
          idx < (event.response.output ?? []).length;
          idx += 1
        ) {
          const item = event.response.output[idx]!;
          if (item.type === 'message') {
            const block = this.resolveBlock('text', idx, item.id);
            const fullText = (item.content ?? [])
              .filter((p) => p.type === 'output_text' && p.text)
              .map((p) => p.text!)
              .join('');
            if (fullText.length > block.buffer.length) {
              block.buffer = fullText;
            }
          } else if (
            item.type === 'function_call' ||
            item.type === 'custom_tool_call'
          ) {
            const block = this.resolveBlock('tool_use', idx, item.id);
            if (!block.name && item.name) {
              block.name = namespacedToolName(item.namespace, item.name);
            }
            const fullArgs =
              item.type === 'custom_tool_call'
                ? JSON.stringify({input: item.input ?? ''})
                : (item.arguments ?? '');
            if (fullArgs.length > block.buffer.length) {
              block.buffer = fullArgs;
            }
          }
        }
      }
      events.push(...this.emitTerminal(info, event.response));
      return {events, usage: this.usage};
    }

    return {events, usage: this.usage};
  }

  private emitTerminal(
    info: ConvMeta | null | undefined,
    resp?: OpenAIResponsesResponse,
  ): ClaudeResponse[] {
    if (this.done) {
      return [];
    }
    this.done = true;
    if (info) {
      info.ensureClaudeConvertInfo().done = true;
    }

    const events: ClaudeResponse[] = [];
    this.ensureMessageStart(events, info);

    const uniqueBlocks = new Set<ResponsesToClaudeBlockState>([
      ...this.blocksByOutputIdx.values(),
      ...this.blocksByItemId.values(),
      ...Object.values(this.lastByKind).filter(
        (b): b is ResponsesToClaudeBlockState => b !== undefined,
      ),
    ]);
    for (const block of uniqueBlocks) {
      this.stopBlock(block, events, info);
    }

    const oaiFinish = responsesStatusToOpenAIFinishReason(
      resp?.status,
      resp?.incomplete_details?.reason,
      this.sawToolCall,
    );
    const stopReason =
      openAIFinishReasonToClaudeStopReason(oaiFinish) || 'end_turn';
    const claudeUsage = claudeUsageFromOpenAI(this.usage);

    events.push(
      createClaudeResponse({
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
        },
        usage: claudeUsage,
      }),
    );
    events.push(createClaudeResponse({type: 'message_stop'}));
    return events;
  }

  finalize(info: ConvMeta | null | undefined): {
    events: ClaudeResponse[];
    usage: Usage | null;
  } {
    return {events: this.emitTerminal(info), usage: this.usage};
  }
}
