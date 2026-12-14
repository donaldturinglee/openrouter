import {
  geminiUsageFromOpenAI,
  usageFromGeminiMetadata,
} from './billing_usage.js';
import {resolveUpstreamModelName, type ConvMeta} from './convmeta.js';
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
  createGeminiChatResponse,
  normalizeGeminiChatRequest,
  type GeminiChatCandidate,
  type GeminiChatContent,
  type GeminiChatRequest,
  type GeminiChatResponse,
  type GeminiGroundingMetadata,
  type GeminiPart,
  type GeminiPartialArg,
} from './dto_gemini.js';
import {decodeBase64FileData, resolveBase64Data} from './media.js';
import {
  geminiFinishReasonToOpenAIFinishReason,
  openAIFinishReasonToGeminiFinishReason,
} from './reasonmap.js';
import {
  applyReasoningToGemini,
  applyReasoningToOpenAIChat,
  fromGemini,
  fromOpenAIChat,
  mergeExplicitAndSuffix,
  parseGeminiModelSuffix,
  parseModelModifiers,
} from './reasoning.js';
import {cleanGeminiSchema, hasGeminiSchemaMisfits} from './toolconv.js';
import {
  CONVERSION_DIAGNOSTIC_ERROR,
  CONVERSION_DIAGNOSTIC_WARNING,
  FINISH_REASON_STOP,
  FINISH_REASON_TOOL_CALLS,
  type ConversionDiagnostic,
} from './types.js';
import {
  decodeBase64Text,
  generateHexId,
  isPlainRecord,
  isTextMimeType,
  normalizeMimeType,
  runeLength,
  unixNowSeconds,
  utf8ByteOffsetToRuneIndex,
} from './util.js';

const GEMINI_THOUGHT_SIGNATURE_BYPASS = 'context_engineering_is_the_way_to_go';

const GEMINI_HARM_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
] as const;

const GEMINI_SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

const GEMINI_SUPPORTED_APP_MIMES = new Set([
  'application/pdf',
  'application/json',
  'application/x-javascript',
  'application/x-typescript',
  'application/x-python-code',
  'application/x-ipynb+json',
  'application/rtf',
]);

const CHAT_SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** Checks whether `mimeType` is accepted by Gemini `inlineData` (`sharedgemini.IsSupportedMimeType`). */
export function isGeminiSupportedMimeType(mimeType: string): boolean {
  const norm = normalizeMimeType(mimeType);
  if (
    GEMINI_SUPPORTED_IMAGE_MIMES.has(norm) ||
    GEMINI_SUPPORTED_APP_MIMES.has(norm) ||
    norm.startsWith('text/') ||
    norm.startsWith('audio/') ||
    norm.startsWith('video/')
  ) {
    return true;
  }
  return false;
}

/** Wraps a JSON value into a `Record<string, unknown>` suitable for `GeminiFunctionResponse.response`. */
export function wrapGeminiFunctionResponseMap(
  rawText: string,
): Record<string, unknown> {
  if (rawText.trim() === '') {
    return {content: ''};
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (isPlainRecord(parsed)) {
      return parsed;
    }
    if (Array.isArray(parsed)) {
      return {result: parsed};
    }
    return {content: rawText};
  } catch {
    return {content: rawText};
  }
}

const MARKDOWN_DATA_IMAGE_REGEX = /!\[[^\]]*\]\((data:[^)\s]+)\)/g;

async function expandTextAndMarkdownImagesToGeminiParts(
  text: string,
  attachThoughtSignature: boolean,
): Promise<{parts: GeminiPart[]; attachedSignature: boolean}> {
  const parts: GeminiPart[] = [];
  let lastIdx = 0;
  let attachedSignature = false;
  MARKDOWN_DATA_IMAGE_REGEX.lastIndex = 0;
  let match = MARKDOWN_DATA_IMAGE_REGEX.exec(text);

  while (match !== null) {
    const before = text.slice(lastIdx, match.index);
    if (before !== '') {
      parts.push({text: before});
    }
    const dataUri = match[1]!;
    const decoded = await decodeBase64FileData(dataUri);
    const imgPart: GeminiPart = {
      inlineData: {
        mimeType: normalizeMimeType(decoded.mimeType) || 'image/png',
        data: decoded.base64Data,
      },
      ...(attachThoughtSignature
        ? {thoughtSignature: GEMINI_THOUGHT_SIGNATURE_BYPASS}
        : {}),
    };
    if (attachThoughtSignature) {
      attachedSignature = true;
    }
    parts.push(imgPart);
    lastIdx = match.index + match[0].length;
    match = MARKDOWN_DATA_IMAGE_REGEX.exec(text);
  }

  const trailing = text.slice(lastIdx);
  if (trailing !== '' || parts.length === 0) {
    if (trailing !== '') {
      parts.push({text: trailing});
    }
  }
  return {parts, attachedSignature};
}

/**
 * Direct Request Converter: `openai -> gemini` (`OpenAIChatRequestToGeminiGenerateContent`).
 */
export async function openAIChatRequestToGemini(
  req: GeneralOpenAIRequest,
  info: ConvMeta | null | undefined,
): Promise<{value: GeminiChatRequest; diagnostics: ConversionDiagnostic[]}> {
  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const upstreamModel = resolveUpstreamModelName(info, req.model) || req.model;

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
  const maxOut = req.max_completion_tokens ?? req.max_tokens;
  if (maxOut !== undefined) {
    out.generationConfig.maxOutputTokens = maxOut;
  }
  if (req.seed !== undefined) {
    out.generationConfig.seed = Math.trunc(req.seed);
  }
  if (options?.gemini?.supportsImagine?.(upstreamModel)) {
    out.generationConfig.responseModalities = ['TEXT', 'IMAGE'];
  }
  if (typeof req.stop === 'string' && req.stop !== '') {
    out.generationConfig.stopSequences = [req.stop];
  } else if (Array.isArray(req.stop) && req.stop.length > 0) {
    out.generationConfig.stopSequences = req.stop.map(String).slice(0, 5);
  }

  // Parse `extra_body.google` (strictly rejecting camelCase keys!)
  if (isPlainRecord(req.extra_body) && isPlainRecord(req.extra_body.google)) {
    const googleExtra = req.extra_body.google;
    for (const forbidden of [
      'thinkingConfig',
      'thinkingBudget',
      'imageConfig',
      'aspectRatio',
      'imageSize',
    ]) {
      if (googleExtra[forbidden] !== undefined) {
        throw new Error(
          `extra_body.google.${forbidden} must use snake_case in OpenAI compatibility mode`,
        );
      }
    }
    if (isPlainRecord(googleExtra.thinking_config)) {
      const tc = googleExtra.thinking_config;
      for (const forbidden of [
        'thinkingBudget',
        'includeThoughts',
        'thinkingLevel',
      ]) {
        if (tc[forbidden] !== undefined) {
          throw new Error(
            `extra_body.google.thinking_config.${forbidden} must use snake_case`,
          );
        }
      }
      out.generationConfig.thinkingConfig = {
        ...(typeof tc.thinking_budget === 'number'
          ? {thinkingBudget: Math.trunc(tc.thinking_budget)}
          : {}),
        ...(typeof tc.include_thoughts === 'boolean'
          ? {includeThoughts: tc.include_thoughts}
          : {}),
        ...(typeof tc.thinking_level === 'string'
          ? {thinkingLevel: tc.thinking_level}
          : {}),
      };
    }
    if (isPlainRecord(googleExtra.image_config)) {
      out.generationConfig.imageConfig = {
        ...(typeof googleExtra.image_config.aspect_ratio === 'string'
          ? {aspectRatio: googleExtra.image_config.aspect_ratio}
          : {}),
        ...(typeof googleExtra.image_config.image_size === 'string'
          ? {imageSize: googleExtra.image_config.image_size}
          : {}),
      };
    }
  }

  const extractedReasoning = fromOpenAIChat(req, info?.reasoningState());
  diagnostics.push(...extractedReasoning.diagnostics);
  if (!out.generationConfig.thinkingConfig) {
    diagnostics.push(
      ...applyReasoningToGemini(
        out,
        upstreamModel,
        extractedReasoning.intent,
        options,
      ),
    );
  }

  // Safety settings
  if (options?.gemini?.safetySetting) {
    const safetyList: Array<{category: string; threshold: string}> = [];
    for (const cat of GEMINI_HARM_CATEGORIES) {
      const thresh = options.gemini.safetySetting(cat);
      if (thresh && thresh !== '') {
        safetyList.push({category: cat, threshold: thresh});
      }
    }
    if (safetyList.length > 0) {
      out.safetySettings = safetyList;
    }
  }

  // Structured output `response_format`
  if (req.response_format) {
    const rfType = req.response_format.type;
    if (rfType === 'json_object' || rfType === 'json_schema') {
      out.generationConfig.responseMimeType = 'application/json';
      if (
        rfType === 'json_schema' &&
        req.response_format.json_schema !== undefined
      ) {
        const rawSchemaWrapper = req.response_format.json_schema;
        const innerSchema =
          isPlainRecord(rawSchemaWrapper) &&
          rawSchemaWrapper.schema !== undefined
            ? rawSchemaWrapper.schema
            : rawSchemaWrapper;
        const misfits = hasGeminiSchemaMisfits(innerSchema);
        const supportsJsonSchema = Boolean(
          options?.gemini?.supportsJsonSchema?.(upstreamModel),
        );
        if (misfits && supportsJsonSchema) {
          out.generationConfig.responseJsonSchema = innerSchema;
        } else {
          if (misfits) {
            diagnostics.push({
              code: 'gemini_schema_keyword_dropped',
              path: 'response_format.json_schema',
              message:
                'dropped JSON Schema keywords outside Gemini OpenAPI subset',
              severity: CONVERSION_DIAGNOSTIC_WARNING,
            });
          }
          const cleaned = cleanGeminiSchema(innerSchema);
          if (cleaned) {
            out.generationConfig.responseSchema = cleaned;
          }
        }
      }
    }
  }

  if (Object.keys(out.generationConfig).length === 0) {
    delete out.generationConfig;
  }

  const systemTexts: string[] = [];
  const contents: GeminiChatContent[] = [];
  const toolCallNamesById = new Map<string, string>();
  const thoughtSigEnabled =
    options?.gemini?.functionCallThoughtSignatureEnabled ?? true;

  for (const msg of req.messages ?? []) {
    if (!msg) {
      continue;
    }
    const role = (msg.role ?? '').trim().toLowerCase();
    if (role === 'system' || role === 'developer') {
      const txt =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p) => p.type === 'text' && typeof p.text === 'string')
                .map((p) => p.text!)
                .join('\n')
            : '';
      if (txt !== '') {
        systemTexts.push(txt);
      }
      continue;
    }

    if (role === 'tool' || role === 'function') {
      const callId = msg.tool_call_id ?? '';
      const fnName = msg.name || toolCallNamesById.get(callId) || 'tool';
      const contentStr =
        typeof msg.content === 'string'
          ? msg.content
          : msg.content !== null && msg.content !== undefined
            ? JSON.stringify(msg.content)
            : '';
      const frPart: GeminiPart = {
        functionResponse: {
          ...(callId ? {id: callId} : {}),
          name: fnName,
          response: wrapGeminiFunctionResponseMap(contentStr),
        },
      };
      const last = contents.at(-1);
      if (last && last.role !== 'model') {
        last.parts.push(frPart);
      } else {
        contents.push({role: 'user', parts: [frPart]});
      }
      continue;
    }

    const geminiRole =
      role === 'assistant' || role === 'model' ? 'model' : 'user';
    const shouldAttachSig = geminiRole === 'model' && thoughtSigEnabled;
    let signatureAttached = false;
    const parts: GeminiPart[] = [];

    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!tc?.function?.name) {
          continue;
        }
        if (tc.id) {
          toolCallNamesById.set(tc.id, tc.function.name);
        }
        let parsedArgs: Record<string, unknown> = {};
        if (tc.function.arguments && tc.function.arguments.trim() !== '') {
          let rawParsed: unknown;
          try {
            rawParsed = JSON.parse(tc.function.arguments);
          } catch {
            throw new Error(
              `invalid JSON in tool_calls function arguments for "${tc.function.name}"`,
            );
          }
          if (!isPlainRecord(rawParsed)) {
            throw new Error(
              `tool_calls arguments for "${tc.function.name}" must be a JSON object`,
            );
          }
          parsedArgs = rawParsed;
        }
        const fcPart: GeminiPart = {
          functionCall: {
            ...(tc.id ? {id: tc.id} : {}),
            name: tc.function.name,
            args: parsedArgs,
          },
        };
        if (shouldAttachSig && !signatureAttached) {
          fcPart.thoughtSignature = GEMINI_THOUGHT_SIGNATURE_BYPASS;
          signatureAttached = true;
        }
        parts.push(fcPart);
      }
    }

    if (typeof msg.content === 'string' && msg.content !== '') {
      const expanded = await expandTextAndMarkdownImagesToGeminiParts(
        msg.content,
        shouldAttachSig,
      );
      if (expanded.attachedSignature) {
        signatureAttached = true;
      }
      parts.push(...expanded.parts);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part.type === 'text' &&
          typeof part.text === 'string' &&
          part.text !== ''
        ) {
          const expanded = await expandTextAndMarkdownImagesToGeminiParts(
            part.text,
            shouldAttachSig,
          );
          if (expanded.attachedSignature) {
            signatureAttached = true;
          }
          parts.push(...expanded.parts);
        } else if (part.type === 'image_url' && part.image_url) {
          const urlStr =
            typeof part.image_url === 'string'
              ? part.image_url
              : part.image_url.url;
          const src = parseDataUrlOrUrl(urlStr);
          const resolved =
            src.base64Data && src.mimeType
              ? {base64Data: src.base64Data, mimeType: src.mimeType}
              : await resolveBase64Data(src, 'openai_to_gemini_image');
          const mime = normalizeMimeType(resolved.mimeType) || 'image/png';
          if (!isGeminiSupportedMimeType(mime)) {
            throw new Error(`unsupported Gemini media MIME type "${mime}"`);
          }
          parts.push({
            inlineData: {mimeType: mime, data: resolved.base64Data},
          });
        } else if (part.type === 'input_audio' && part.input_audio?.data) {
          const mime = part.input_audio.format
            ? `audio/${part.input_audio.format.toLowerCase()}`
            : 'audio/wav';
          parts.push({
            inlineData: {mimeType: mime, data: part.input_audio.data},
          });
        } else if (part.type === 'file' && part.file?.file_data) {
          const src = parseDataUrlOrUrl(part.file.file_data);
          const resolved =
            src.base64Data && src.mimeType
              ? {base64Data: src.base64Data, mimeType: src.mimeType}
              : await resolveBase64Data(src, 'openai_to_gemini_file');
          const mime = normalizeMimeType(resolved.mimeType);
          if (!isGeminiSupportedMimeType(mime)) {
            throw new Error(`unsupported Gemini file MIME type "${mime}"`);
          }
          parts.push({
            inlineData: {mimeType: mime, data: resolved.base64Data},
          });
        } else if (part.type === 'video_url' && part.video_url) {
          const urlStr =
            typeof part.video_url === 'string'
              ? part.video_url
              : part.video_url.url;
          const src = parseDataUrlOrUrl(urlStr);
          const resolved =
            src.base64Data && src.mimeType
              ? {base64Data: src.base64Data, mimeType: src.mimeType}
              : await resolveBase64Data(src, 'openai_to_gemini_video');
          const mime = normalizeMimeType(resolved.mimeType) || 'video/mp4';
          if (!isGeminiSupportedMimeType(mime)) {
            throw new Error(`unsupported Gemini video MIME type "${mime}"`);
          }
          parts.push({
            inlineData: {mimeType: mime, data: resolved.base64Data},
          });
        }
      }
    }

    if (shouldAttachSig && !signatureAttached) {
      const firstText = parts.find(
        (p) => typeof p.text === 'string' && p.text !== '',
      );
      if (firstText) {
        firstText.thoughtSignature = GEMINI_THOUGHT_SIGNATURE_BYPASS;
      }
    }

    if (parts.length > 0) {
      contents.push({role: geminiRole, parts});
    }
  }

  if (systemTexts.length > 0) {
    out.systemInstruction = {
      parts: [{text: systemTexts.join('\n')}],
    };
  }
  out.contents = contents;
  return {value: out, diagnostics};
}

/**
 * Direct Request Converter: `gemini -> openai` (`GeminiGenerateContentRequestToOpenAIChat`).
 */
export async function geminiRequestToOpenAIChat(
  rawReq: GeminiChatRequest,
  info: ConvMeta | null | undefined,
): Promise<{value: GeneralOpenAIRequest; diagnostics: ConversionDiagnostic[]}> {
  const req = normalizeGeminiChatRequest(rawReq);
  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const model = resolveUpstreamModelName(info, req.model ?? '');
  const originModel = info?.getOriginModelName() ?? req.model ?? '';

  const extracted = fromGemini(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  let intent = extracted.intent;

  const strippedMods = parseModelModifiers(originModel).base;
  if (
    options?.gemini?.thinkingAdapterEnabled &&
    !options?.preserveThinkingSuffix?.(originModel) &&
    !options?.preserveThinkingSuffix?.(strippedMods)
  ) {
    const legacy = parseGeminiModelSuffix(strippedMods, true);
    if (legacy.error) {
      throw new Error(legacy.error);
    }
    if (legacy.found) {
      const merged = mergeExplicitAndSuffix(intent, legacy.intent);
      intent = merged.intent;
      diagnostics.push(...merged.diagnostics);
    }
  }

  const out: GeneralOpenAIRequest = createOpenAIChatRequest({
    model,
    messages: [],
    ...(info?.getIsStream() ? {stream: true} : {}),
  });

  const gen = req.generationConfig;
  if (gen) {
    if (gen.temperature !== undefined) {
      out.temperature = gen.temperature;
    }
    if (gen.topP !== undefined) {
      out.top_p = gen.topP;
    }
    if (gen.topK !== undefined) {
      out.top_k = Math.trunc(gen.topK);
    }
    if (gen.maxOutputTokens !== undefined) {
      out.max_tokens = gen.maxOutputTokens;
    }
    if (Array.isArray(gen.stopSequences) && gen.stopSequences.length > 0) {
      out.stop = gen.stopSequences.slice(0, 4);
    }
    if (gen.candidateCount !== undefined) {
      out.n = gen.candidateCount;
    }
    if (gen.responseMimeType === 'application/json') {
      if (
        gen.responseJsonSchema !== undefined ||
        gen.responseSchema !== undefined
      ) {
        out.response_format = {
          type: 'json_schema',
          json_schema: {
            name: 'response',
            schema: gen.responseJsonSchema ?? gen.responseSchema,
          },
        };
      } else {
        out.response_format = {type: 'json_object'};
      }
    }
  }

  applyReasoningToOpenAIChat(out, intent, Boolean(options?.openRouterDialect));

  const messages: ChatMessage[] = [];
  if (req.systemInstruction?.parts?.length) {
    const sysText = req.systemInstruction.parts
      .filter((p) => typeof p.text === 'string' && p.text !== '')
      .map((p) => p.text!)
      .join('\n');
    if (sysText !== '') {
      messages.push({role: 'system', content: sysText});
    }
  }

  // Correlate Gemini `functionCall` / `functionResponse` IDs
  const reservedIds = new Set<string>();
  for (const c of req.contents ?? []) {
    for (const p of c.parts ?? []) {
      if (p.functionCall?.id) {
        reservedIds.add(p.functionCall.id);
      }
      if (p.functionResponse?.id) {
        reservedIds.add(p.functionResponse.id);
      }
    }
  }
  let nextAutoCallNum = 1;
  const allocCallId = (): string => {
    while (reservedIds.has(`call_${nextAutoCallNum}`)) {
      nextAutoCallNum += 1;
    }
    const id = `call_${nextAutoCallNum}`;
    reservedIds.add(id);
    nextAutoCallNum += 1;
    return id;
  };
  const pendingCalls: Array<{id: string; name: string}> = [];

  for (let cIdx = 0; cIdx < (req.contents ?? []).length; cIdx += 1) {
    const content = req.contents[cIdx]!;
    const rawRole = (content.role ?? 'user').toLowerCase();
    const oaiRole =
      rawRole === 'model'
        ? 'assistant'
        : rawRole === 'function'
          ? 'function'
          : 'user';

    const mediaParts: MediaContentPart[] = [];
    const thoughtTexts: string[] = [];
    const toolCalls: ToolCallRequest[] = [];

    for (let pIdx = 0; pIdx < (content.parts ?? []).length; pIdx += 1) {
      const part = content.parts[pIdx]!;
      const partPath = `contents[${cIdx}].parts[${pIdx}]`;

      if (part.thought && typeof part.text === 'string' && part.text !== '') {
        thoughtTexts.push(part.text);
        continue;
      }

      if (typeof part.text === 'string' && part.text !== '') {
        mediaParts.push({type: 'text', text: part.text});
        continue;
      }

      if (part.inlineData) {
        const mime = normalizeMimeType(part.inlineData.mimeType);
        const data = part.inlineData.data ?? '';
        if (CHAT_SUPPORTED_IMAGE_MIMES.has(mime)) {
          mediaParts.push({
            type: 'image_url',
            image_url: {url: `data:${mime};base64,${data}`, detail: 'auto'},
          });
        } else if (mime === 'application/pdf') {
          mediaParts.push({
            type: 'file',
            file: {
              filename: 'document.pdf',
              file_data: `data:application/pdf;base64,${data}`,
            },
          });
        } else if (isTextMimeType(mime)) {
          const decoded = decodeBase64Text(data);
          if (decoded !== null) {
            mediaParts.push({type: 'text', text: decoded});
          } else {
            diagnostics.push({
              code: 'unsupported_media_type',
              path: partPath,
              message: `invalid UTF-8 in Gemini inlineData (${mime})`,
              severity: CONVERSION_DIAGNOSTIC_ERROR,
            });
          }
        } else if (
          mime === 'audio/wav' ||
          mime === 'audio/x-wav' ||
          mime === 'audio/wave'
        ) {
          mediaParts.push({
            type: 'input_audio',
            input_audio: {data, format: 'wav'},
          });
        } else if (mime === 'audio/mp3' || mime === 'audio/mpeg') {
          mediaParts.push({
            type: 'input_audio',
            input_audio: {data, format: 'mp3'},
          });
        } else {
          diagnostics.push({
            code: 'unsupported_media_type',
            path: partPath,
            message: `Gemini inlineData MIME "${mime}" cannot be represented in OpenAI Chat`,
            severity: CONVERSION_DIAGNOSTIC_ERROR,
          });
        }
        continue;
      }

      if (part.fileData?.fileUri) {
        const mime = normalizeMimeType(part.fileData.mimeType);
        if (mime === '' || CHAT_SUPPORTED_IMAGE_MIMES.has(mime)) {
          mediaParts.push({
            type: 'image_url',
            image_url: {url: part.fileData.fileUri, detail: 'auto'},
          });
        } else {
          diagnostics.push({
            code: 'unsupported_media_type',
            path: partPath,
            message: `Gemini fileData MIME "${mime}" cannot be represented in OpenAI Chat`,
            severity: CONVERSION_DIAGNOSTIC_ERROR,
          });
        }
        continue;
      }

      if (part.functionCall) {
        const callId = part.functionCall.id || allocCallId();
        pendingCalls.push({id: callId, name: part.functionCall.name});
        toolCalls.push({
          id: callId,
          type: 'function',
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
        continue;
      }

      if (part.functionResponse) {
        let matchedId = part.functionResponse.id ?? '';
        if (!matchedId) {
          const matchIdx = pendingCalls.findIndex(
            (c) =>
              !part.functionResponse!.name ||
              c.name === part.functionResponse!.name,
          );
          if (matchIdx >= 0) {
            matchedId = pendingCalls[matchIdx]!.id;
            pendingCalls.splice(matchIdx, 1);
          } else {
            matchedId = allocCallId();
          }
        }
        messages.push({
          role: 'tool',
          tool_call_id: matchedId,
          content: JSON.stringify(part.functionResponse.response ?? {}),
        });
      }
    }

    if (
      mediaParts.length > 0 ||
      toolCalls.length > 0 ||
      thoughtTexts.length > 0
    ) {
      let finalContent: string | MediaContentPart[] | undefined;
      if (mediaParts.length === 1 && mediaParts[0]!.type === 'text') {
        finalContent = mediaParts[0]!.text ?? '';
      } else if (mediaParts.length > 0) {
        finalContent = mediaParts;
      }
      messages.push({
        role: oaiRole,
        ...(finalContent !== undefined ? {content: finalContent} : {}),
        ...(thoughtTexts.length > 0
          ? {reasoning_content: thoughtTexts.join('\n')}
          : {}),
        ...(toolCalls.length > 0 ? {tool_calls: toolCalls} : {}),
      });
    }
  }

  out.messages = messages;
  return {value: out, diagnostics};
}

function buildGroundingAnnotations(
  gm: GeminiGroundingMetadata | undefined,
  partTexts: Map<number, {text: string; runeStart: number}>,
): Array<Record<string, unknown>> {
  if (
    !gm ||
    !Array.isArray(gm.groundingSupports) ||
    !Array.isArray(gm.groundingChunks)
  ) {
    return [];
  }
  const annotations: Array<Record<string, unknown>> = [];
  for (const sup of gm.groundingSupports) {
    if (!sup?.segment || !Array.isArray(sup.groundingChunkIndices)) {
      continue;
    }
    const pIdx = sup.segment.partIndex ?? 0;
    const partSpan = partTexts.get(pIdx);
    const segText = partSpan?.text ?? sup.segment.text ?? '';
    const baseRune = partSpan?.runeStart ?? 0;
    const startRune =
      sup.segment.startIndex !== undefined
        ? baseRune + utf8ByteOffsetToRuneIndex(segText, sup.segment.startIndex)
        : undefined;
    const endRune =
      sup.segment.endIndex !== undefined
        ? baseRune + utf8ByteOffsetToRuneIndex(segText, sup.segment.endIndex)
        : undefined;

    for (const chunkIdx of sup.groundingChunkIndices) {
      const chunk = gm.groundingChunks[chunkIdx];
      const uri = chunk?.web?.uri;
      if (!uri) {
        continue;
      }
      annotations.push({
        type: 'url_citation',
        url_citation: {
          url: uri,
          ...(chunk.web?.title ? {title: chunk.web.title} : {}),
          ...(startRune !== undefined ? {start_index: startRune} : {}),
          ...(endRune !== undefined ? {end_index: endRune} : {}),
        },
      });
    }
  }
  return annotations;
}

/**
 * Direct Non-Streaming Response Converter: `gemini -> openai` (`ResponseGeminiChat2OpenAI`).
 */
export function geminiResponseToOpenAIChat(
  resp: GeminiChatResponse,
  info: ConvMeta | null | undefined,
): {value: OpenAITextResponse; usage: Usage | null} {
  const model =
    info && info.hasChannelMeta() ? info.getUpstreamModelName() : '';
  const choices: OpenAITextResponse['choices'] = [];

  for (let cIdx = 0; cIdx < (resp.candidates ?? []).length; cIdx += 1) {
    const cand = resp.candidates![cIdx]!;
    let contentText = '';
    let reasoningText = '';
    let lastWasPlainText = false;
    const toolCalls: ToolCallResponse[] = [];
    const partTexts = new Map<number, {text: string; runeStart: number}>();

    const appendPiece = (
      piece: string,
      isPlainText: boolean,
      pIdx?: number,
    ) => {
      if (piece === '') {
        return;
      }
      if (contentText !== '' && (!lastWasPlainText || !isPlainText)) {
        contentText += '\n';
      }
      if (pIdx !== undefined && isPlainText) {
        partTexts.set(pIdx, {text: piece, runeStart: runeLength(contentText)});
      }
      contentText += piece;
      lastWasPlainText = isPlainText;
    };

    const parts = cand.content?.parts ?? [];
    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
      const part = parts[pIdx]!;
      if (part.thought && typeof part.text === 'string') {
        reasoningText =
          reasoningText === '' ? part.text : `${reasoningText}\n${part.text}`;
      } else if (part.functionCall) {
        toolCalls.push({
          id: part.functionCall.id || `call_${generateHexId()}`,
          type: 'function',
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      } else if (part.inlineData) {
        const mime = part.inlineData.mimeType || 'application/octet-stream';
        const tag = mime.toLowerCase().startsWith('image')
          ? '![image]'
          : '[media]';
        appendPiece(
          `${tag}(data:${mime};base64,${part.inlineData.data})`,
          false,
        );
      } else if (part.executableCode) {
        const lang = (part.executableCode.language ?? '').toLowerCase();
        appendPiece(
          `\`\`\`${lang}\n${part.executableCode.code ?? ''}\n\`\`\``,
          false,
        );
      } else if (part.codeExecutionResult) {
        appendPiece(
          `\`\`\`output\n${part.codeExecutionResult.output ?? ''}\n\`\`\``,
          false,
        );
      } else if (typeof part.text === 'string' && part.text !== '') {
        appendPiece(part.text, true, pIdx);
      }
    }

    const annotations = buildGroundingAnnotations(
      cand.groundingMetadata,
      partTexts,
    );
    const finishReason = geminiFinishReasonToOpenAIFinishReason(
      cand.finishReason,
      toolCalls.length > 0,
    );

    choices.push({
      index: cand.index ?? cIdx,
      message: {
        role: 'assistant',
        content: contentText,
        ...(reasoningText !== '' ? {reasoning_content: reasoningText} : {}),
        ...(toolCalls.length > 0 ? {tool_calls: toolCalls} : {}),
        ...(annotations.length > 0 ? {annotations} : {}),
      },
      finish_reason: finishReason,
    });
  }

  const usage = resp.usageMetadata
    ? usageFromGeminiMetadata(resp.usageMetadata)
    : null;

  const out = createOpenAITextResponse({
    id: `chatcmpl-${generateHexId()}`,
    object: 'chat.completion',
    created: unixNowSeconds(),
    model,
    choices,
    ...(usage ? {usage} : {}),
  });

  return {value: out, usage};
}

function applyJsonPathPartialArg(
  root: Record<string, unknown>,
  arg: GeminiPartialArg,
): void {
  const rawPath = (arg.jsonPath ?? '').trim();
  if (!rawPath.startsWith('$')) {
    return;
  }
  const tokens: Array<string | number> = [];
  let i = 1;
  while (i < rawPath.length) {
    if (rawPath[i] === '.') {
      i += 1;
      const start = i;
      while (i < rawPath.length && rawPath[i] !== '.' && rawPath[i] !== '[') {
        i += 1;
      }
      if (i > start) {
        tokens.push(rawPath.slice(start, i));
      }
    } else if (rawPath[i] === '[') {
      const closeIdx = rawPath.indexOf(']', i);
      if (closeIdx === -1) {
        break;
      }
      const inner = rawPath.slice(i + 1, closeIdx).trim();
      if (
        (inner.startsWith("'") && inner.endsWith("'")) ||
        (inner.startsWith('"') && inner.endsWith('"'))
      ) {
        tokens.push(inner.slice(1, -1));
      } else {
        const idx = Number(inner);
        if (Number.isInteger(idx) && idx >= 0 && idx <= 4095) {
          tokens.push(idx);
        }
      }
      i = closeIdx + 1;
    } else {
      i += 1;
    }
  }

  if (tokens.length === 0) {
    return;
  }

  let val: unknown = null;
  if (arg.stringValue !== undefined) {
    val = arg.stringValue;
  } else if (arg.numberValue !== undefined) {
    val = arg.numberValue;
  } else if (arg.boolValue !== undefined) {
    val = arg.boolValue;
  } else if (arg.nullValue !== undefined) {
    val = null;
  }

  let cur: Record<string, unknown> | unknown[] = root;
  for (let t = 0; t < tokens.length - 1; t += 1) {
    const key = tokens[t]!;
    const nextKey = tokens[t + 1]!;
    if (Array.isArray(cur) && typeof key === 'number') {
      if (cur[key] === undefined || cur[key] === null) {
        cur[key] = typeof nextKey === 'number' ? [] : {};
      }
      cur = cur[key] as Record<string, unknown> | unknown[];
    } else if (!Array.isArray(cur)) {
      const strKey = String(key);
      if (cur[strKey] === undefined || cur[strKey] === null) {
        cur[strKey] = typeof nextKey === 'number' ? [] : {};
      }
      cur = cur[strKey] as Record<string, unknown> | unknown[];
    }
  }

  const leaf = tokens.at(-1)!;
  if (Array.isArray(cur) && typeof leaf === 'number') {
    if (typeof val === 'string' && typeof cur[leaf] === 'string') {
      cur[leaf] = `${cur[leaf]}${val}`;
    } else {
      cur[leaf] = val;
    }
  } else if (!Array.isArray(cur)) {
    const strLeaf = String(leaf);
    if (typeof val === 'string' && typeof cur[strLeaf] === 'string') {
      cur[strLeaf] = `${cur[strLeaf]}${val}`;
    } else {
      cur[strLeaf] = val;
    }
  }
}

interface PartialGeminiFunctionCallState {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** Stateful stream state for `gemini -> openai` SSE conversion (`GeminiToChatStreamState`). */
export class GeminiToChatStreamState {
  readonly id: string;
  readonly created: number;
  model: string;
  private sawToolCall = false;
  private finishEmitted = false;
  private nextToolIndexByCand = new Map<number, number>();
  private toolIndexByCallId = new Map<string, number>();
  private activePartialByCand = new Map<
    number,
    PartialGeminiFunctionCallState
  >();
  private latestUsage: Usage | null = null;
  private accumulatedText = '';

  constructor(options?: {id?: string; model?: string; created?: number}) {
    this.id = options?.id || `chatcmpl-${generateHexId()}`;
    this.created = options?.created || unixNowSeconds();
    this.model = options?.model ?? '';
  }

  streamUsage(): Usage | null {
    return this.latestUsage;
  }

  setStreamUsage(u: Usage): void {
    this.latestUsage = u;
  }

  usageText(): string {
    return this.accumulatedText;
  }

  convertChunk(
    resp: GeminiChatResponse,
    info: ConvMeta | null | undefined,
  ): {chunks: ChatCompletionsStreamResponse[]; usage: Usage | null} {
    const model =
      (info && info.hasChannelMeta() ? info.getUpstreamModelName() : '') ||
      this.model;
    this.model = model;

    if (resp.usageMetadata) {
      const nextU = usageFromGeminiMetadata(resp.usageMetadata);
      if (nextU) {
        if (!this.latestUsage) {
          this.latestUsage = nextU;
        } else {
          mergeUsageNonZero(this.latestUsage, nextU);
        }
      }
    }

    const chunks: ChatCompletionsStreamResponse[] = [];
    let deferredStopCandIdx: number | null = null;

    for (let i = 0; i < (resp.candidates ?? []).length; i += 1) {
      const cand: GeminiChatCandidate = resp.candidates![i]!;
      const candIdx = cand.index ?? i;
      let deltaContent = '';
      let deltaReasoning = '';
      const deltaTools: ToolCallResponse[] = [];
      const partTexts = new Map<number, {text: string; runeStart: number}>();

      const parts = cand.content?.parts ?? [];
      for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
        const part = parts[pIdx]!;
        if (part.thought && typeof part.text === 'string') {
          deltaReasoning += part.text;
          this.accumulatedText += part.text;
        } else if (part.functionCall) {
          const fc = part.functionCall;
          const isPartial =
            fc.willContinue !== undefined ||
            (Array.isArray(fc.partialArgs) && fc.partialArgs.length > 0) ||
            this.activePartialByCand.has(candIdx);

          if (isPartial) {
            let pState = this.activePartialByCand.get(candIdx);
            if (!pState) {
              pState = {
                id: fc.id || `call_${generateHexId()}`,
                name: fc.name,
                args: isPlainRecord(fc.args) ? {...fc.args} : {},
              };
              this.activePartialByCand.set(candIdx, pState);
            }
            if (fc.name) {
              pState.name = fc.name;
            }
            for (const pArg of fc.partialArgs ?? []) {
              applyJsonPathPartialArg(pState.args, pArg);
            }
            if (!fc.willContinue) {
              this.activePartialByCand.delete(candIdx);
              const tIdx = this.allocToolIndex(candIdx, pState.id);
              const argsJson = JSON.stringify(pState.args);
              this.sawToolCall = true;
              this.accumulatedText += pState.name + argsJson;
              deltaTools.push({
                index: tIdx,
                id: pState.id,
                type: 'function',
                function: {name: pState.name, arguments: argsJson},
              });
            }
          } else {
            const callId = fc.id || `call_${generateHexId()}`;
            const tIdx = this.allocToolIndex(candIdx, fc.id);
            const argsJson = JSON.stringify(fc.args ?? {});
            this.sawToolCall = true;
            this.accumulatedText += fc.name + argsJson;
            deltaTools.push({
              index: tIdx,
              id: callId,
              type: 'function',
              function: {name: fc.name, arguments: argsJson},
            });
          }
        } else if (part.inlineData) {
          const mime = part.inlineData.mimeType || 'application/octet-stream';
          const tag = mime.toLowerCase().startsWith('image')
            ? '![image]'
            : '[media]';
          const md = `${tag}(data:${mime};base64,${part.inlineData.data})`;
          deltaContent += md;
          this.accumulatedText += md;
        } else if (typeof part.text === 'string' && part.text !== '') {
          partTexts.set(pIdx, {
            text: part.text,
            runeStart: runeLength(deltaContent),
          });
          deltaContent += part.text;
          this.accumulatedText += part.text;
        }
      }

      const annotations = buildGroundingAnnotations(
        cand.groundingMetadata,
        partTexts,
      );

      let chunkFinishReason: string | null = null;
      if (cand.finishReason) {
        if (cand.finishReason.toUpperCase() === 'STOP') {
          deferredStopCandIdx = candIdx;
        } else {
          chunkFinishReason = geminiFinishReasonToOpenAIFinishReason(
            cand.finishReason,
            this.sawToolCall,
          );
          this.finishEmitted = true;
        }
      }

      if (
        deltaContent !== '' ||
        deltaReasoning !== '' ||
        deltaTools.length > 0 ||
        annotations.length > 0 ||
        chunkFinishReason !== null
      ) {
        chunks.push(
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model,
            choices: [
              {
                index: candIdx,
                delta: {
                  ...(deltaContent !== '' ? {content: deltaContent} : {}),
                  ...(deltaReasoning !== ''
                    ? {reasoning_content: deltaReasoning}
                    : {}),
                  ...(deltaTools.length > 0 ? {tool_calls: deltaTools} : {}),
                  ...(annotations.length > 0 ? {annotations} : {}),
                },
                finish_reason: chunkFinishReason,
              },
            ],
          }),
        );
      }
    }

    if (deferredStopCandIdx !== null) {
      this.finishEmitted = true;
      chunks.push(
        createOpenAIStreamResponse({
          id: this.id,
          object: 'chat.completion.chunk',
          created: this.created,
          model,
          choices: [
            {
              index: deferredStopCandIdx,
              delta: {},
              finish_reason: this.sawToolCall
                ? FINISH_REASON_TOOL_CALLS
                : FINISH_REASON_STOP,
            },
          ],
          ...(this.latestUsage ? {usage: this.latestUsage} : {}),
        }),
      );
    }

    return {chunks, usage: this.latestUsage};
  }

  finalize(info: ConvMeta | null | undefined): {
    chunks: ChatCompletionsStreamResponse[];
    usage: Usage | null;
  } {
    if (this.activePartialByCand.size > 0) {
      throw new Error(
        'incomplete Gemini streamed partial function call at EOF',
      );
    }
    if (this.finishEmitted) {
      return {chunks: [], usage: this.latestUsage};
    }
    this.finishEmitted = true;
    const model =
      (info && info.hasChannelMeta() ? info.getUpstreamModelName() : '') ||
      this.model;
    return {
      chunks: [
        createOpenAIStreamResponse({
          id: this.id,
          object: 'chat.completion.chunk',
          created: this.created,
          model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: this.sawToolCall
                ? FINISH_REASON_TOOL_CALLS
                : FINISH_REASON_STOP,
            },
          ],
          ...(this.latestUsage ? {usage: this.latestUsage} : {}),
        }),
      ],
      usage: this.latestUsage,
    };
  }

  private allocToolIndex(candIdx: number, callId?: string): number {
    if (callId && this.toolIndexByCallId.has(callId)) {
      return this.toolIndexByCallId.get(callId)!;
    }
    const idx = this.nextToolIndexByCand.get(candIdx) ?? 0;
    this.nextToolIndexByCand.set(candIdx, idx + 1);
    if (callId) {
      this.toolIndexByCallId.set(callId, idx);
    }
    return idx;
  }
}

function parseGeminiArgs(rawArgs: string | undefined): Record<string, unknown> {
  if (!rawArgs || rawArgs.trim() === '' || rawArgs.trim() === 'null') {
    return {};
  }
  try {
    const parsed = JSON.parse(rawArgs) as unknown;
    if (isPlainRecord(parsed)) {
      return parsed;
    }
    return {arguments: rawArgs};
  } catch {
    return {arguments: rawArgs};
  }
}

/**
 * Direct Non-Streaming Response Converter: `openai -> gemini` (`ResponseOpenAI2Gemini`).
 */
export function openAIChatResponseToGemini(resp: OpenAITextResponse): {
  value: GeminiChatResponse;
  usage: Usage | null;
} {
  const candidates: GeminiChatCandidate[] = [];
  for (const choice of resp.choices ?? []) {
    const parts: GeminiPart[] = [];
    const msg = choice.message;
    if (msg) {
      const reasoning = msg.reasoning_content || msg.reasoning || '';
      if (reasoning !== '') {
        parts.push({text: reasoning, thought: true});
      }
      const txt =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p) => p.type === 'text' && typeof p.text === 'string')
                .map((p) => p.text!)
                .join('\n')
            : '';
      if (txt !== '') {
        parts.push({text: txt});
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          parts.push({
            functionCall: {
              ...(tc.id ? {id: tc.id} : {}),
              name: tc.function?.name ?? '',
              args: parseGeminiArgs(tc.function?.arguments),
            },
          });
        }
      }
    } else if (typeof choice.text === 'string' && choice.text !== '') {
      parts.push({text: choice.text});
    }

    candidates.push({
      index: choice.index ?? 0,
      content: {role: 'model', parts},
      finishReason: openAIFinishReasonToGeminiFinishReason(
        choice.finish_reason,
      ),
      safetyRatings: [],
    });
  }

  const usageMetadata = geminiUsageFromOpenAI(resp.usage);
  const out = createGeminiChatResponse({
    candidates,
    ...(usageMetadata ? {usageMetadata} : {}),
  });
  return {value: out, usage: resp.usage ?? null};
}

interface PendingChatToGeminiTool {
  id: string;
  name: string;
  arguments: string;
}

/** Stateful stream state for `openai -> gemini` SSE conversion (`ChatToGeminiStreamState`). */
export class ChatToGeminiStreamState {
  private readonly toolsByChoice = new Map<number, PendingChatToGeminiTool[]>();
  private readonly finishedChoices = new Set<number>();
  private seenChoices = new Set<number>();
  private usage: Usage | null = null;
  private usageEmitted = false;

  streamUsage(): Usage | null {
    return this.usage;
  }

  setStreamUsage(u: Usage): void {
    this.usage = u;
  }

  convertChunk(chunk: ChatCompletionsStreamResponse): {
    chunks: GeminiChatResponse[];
    usage: Usage | null;
  } {
    if (chunk.usage) {
      if (!this.usage) {
        this.usage = {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0};
      }
      mergeUsageNonZero(this.usage, chunk.usage);
    }

    const candidates: GeminiChatCandidate[] = [];
    for (const choice of chunk.choices ?? []) {
      const cIdx = choice.index ?? 0;
      this.seenChoices.add(cIdx);
      const delta = choice.delta ?? {};

      if (this.finishedChoices.has(cIdx)) {
        if (
          delta.content ||
          delta.reasoning_content ||
          (delta.tool_calls && delta.tool_calls.length > 0)
        ) {
          throw new Error(
            `received trailing delta after finish_reason on choice ${cIdx}`,
          );
        }
      }

      const parts: GeminiPart[] = [];
      const reasoning = delta.reasoning_content ?? delta.reasoning ?? '';
      if (reasoning !== '') {
        parts.push({text: reasoning, thought: true});
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        parts.push({text: delta.content});
      }

      if (Array.isArray(delta.tool_calls)) {
        let list = this.toolsByChoice.get(cIdx);
        if (!list) {
          list = [];
          this.toolsByChoice.set(cIdx, list);
        }
        for (const tc of delta.tool_calls) {
          const slot = tc.index ?? list.length;
          while (list.length <= slot) {
            list.push({id: '', name: '', arguments: ''});
          }
          const entry = list[slot]!;
          if (tc.id) {
            entry.id = tc.id;
          }
          if (tc.function?.name) {
            entry.name += tc.function.name;
          }
          if (tc.function?.arguments) {
            entry.arguments += tc.function.arguments;
          }
        }
      }

      if (choice.finish_reason) {
        this.finishedChoices.add(cIdx);
        const bufferedTools = this.toolsByChoice.get(cIdx) ?? [];
        for (const bt of bufferedTools) {
          if (!bt.name) {
            throw new Error(
              'OpenAI stream tool_call ended without function name',
            );
          }
          parts.push({
            functionCall: {
              ...(bt.id ? {id: bt.id} : {}),
              name: bt.name,
              args: parseGeminiArgs(bt.arguments),
            },
          });
        }
        this.toolsByChoice.delete(cIdx);
        candidates.push({
          index: cIdx,
          content: {role: 'model', parts},
          finishReason: openAIFinishReasonToGeminiFinishReason(
            choice.finish_reason,
          ),
          safetyRatings: [],
        });
      } else if (parts.length > 0) {
        candidates.push({
          index: cIdx,
          content: {role: 'model', parts},
          safetyRatings: [],
        });
      }
    }

    const usageMetadata = this.usage
      ? geminiUsageFromOpenAI(this.usage)
      : undefined;

    if (candidates.length > 0) {
      if (usageMetadata) {
        this.usageEmitted = true;
      }
      return {
        chunks: [
          createGeminiChatResponse({
            candidates,
            ...(usageMetadata ? {usageMetadata} : {}),
          }),
        ],
        usage: this.usage,
      };
    }

    // Trailing usage-only chunk
    if (
      (!chunk.choices || chunk.choices.length === 0) &&
      usageMetadata &&
      this.finishedChoices.size > 0
    ) {
      this.usageEmitted = true;
      return {
        chunks: [
          createGeminiChatResponse({
            candidates: [],
            usageMetadata,
          }),
        ],
        usage: this.usage,
      };
    }

    return {chunks: [], usage: this.usage};
  }

  finalize(): {chunks: GeminiChatResponse[]; usage: Usage | null} {
    const candidates: GeminiChatCandidate[] = [];
    for (const cIdx of this.seenChoices) {
      if (this.finishedChoices.has(cIdx)) {
        continue;
      }
      this.finishedChoices.add(cIdx);
      const parts: GeminiPart[] = [];
      for (const bt of this.toolsByChoice.get(cIdx) ?? []) {
        if (!bt.name) {
          throw new Error(
            'OpenAI stream tool_call ended without function name',
          );
        }
        parts.push({
          functionCall: {
            ...(bt.id ? {id: bt.id} : {}),
            name: bt.name,
            args: parseGeminiArgs(bt.arguments),
          },
        });
      }
      this.toolsByChoice.delete(cIdx);
      candidates.push({
        index: cIdx,
        content: {role: 'model', parts},
        finishReason: 'STOP',
        safetyRatings: [],
      });
    }

    const usageMetadata = this.usage
      ? geminiUsageFromOpenAI(this.usage)
      : undefined;

    if (candidates.length > 0) {
      this.usageEmitted = Boolean(usageMetadata);
      return {
        chunks: [
          createGeminiChatResponse({
            candidates,
            ...(usageMetadata ? {usageMetadata} : {}),
          }),
        ],
        usage: this.usage,
      };
    }

    if (usageMetadata && !this.usageEmitted) {
      this.usageEmitted = true;
      return {
        chunks: [createGeminiChatResponse({candidates: [], usageMetadata})],
        usage: this.usage,
      };
    }

    return {chunks: [], usage: this.usage};
  }
}
