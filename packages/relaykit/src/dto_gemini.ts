import {
  detectFileTypeFromMime,
  type BillingUsage,
  type ReasoningConversionState,
} from './dto.js';
import {
  FILE_TYPE_FILE,
  RELAY_FORMAT_GEMINI,
  TOKEN_TYPE_TOKENIZER,
  tagRelayFormat,
  type FileMeta,
  type TokenCountMeta,
} from './types.js';
import {isPlainRecord} from './util.js';

/** Inline base64 media payload in a Gemini `Part` (`inlineData` / `inline_data`). */
export interface GeminiInlineData {
  mimeType: string;
  data: string;
}

/** Remote URI media payload in a Gemini `Part` (`fileData` / `file_data`). */
export interface GeminiFileData {
  mimeType?: string;
  fileUri?: string;
}

/** Partial JSONPath argument delta emitted by Gemini streaming function calls. */
export interface GeminiPartialArg {
  jsonPath: string;
  numberValue?: number;
  stringValue?: string;
  boolValue?: boolean;
  nullValue?: unknown;
  willContinue?: boolean;
}

/** Function invocation part in a Gemini `Content`. */
export interface GeminiFunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown> | unknown;
  partialArgs?: GeminiPartialArg[];
  willContinue?: boolean;
}

/** Function result part in a Gemini `Content`. */
export interface GeminiFunctionResponse {
  id?: string;
  name: string;
  response: Record<string, unknown>;
  willContinue?: unknown;
  scheduling?: unknown;
  parts?: GeminiPart[];
}

/** Single part inside a Gemini `Content` (`dto.GeminiPart`). */
export interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: GeminiInlineData;
  fileData?: GeminiFileData;
  functionCall?: GeminiFunctionCall;
  thoughtSignature?: unknown;
  functionResponse?: GeminiFunctionResponse;
  mediaResolution?: {level?: string; [key: string]: unknown};
  mediaProcessing?: unknown;
  videoMetadata?: unknown;
  executableCode?: {language?: string; code?: string};
  codeExecutionResult?: {outcome?: string; output?: string};
  [key: string]: unknown;
}

/** Single turn or `systemInstruction` in a Gemini request/response (`dto.GeminiChatContent`). */
export interface GeminiChatContent {
  role?: string;
  parts: GeminiPart[];
}

/** Safety threshold configuration item in a Gemini request. */
export interface GeminiSafetySetting {
  category: string;
  threshold: string;
}

/** Thinking configuration inside Gemini `generationConfig` (accepts camelCase and snake_case). */
export interface GeminiThinkingConfig {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string;
  include_thoughts?: boolean;
  thinking_budget?: number;
  thinking_level?: string;
}

/** Generation configuration in a Gemini `generateContent` request (`dto.GeminiChatGenerationConfig`). */
export interface GeminiChatGenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  candidateCount?: number;
  stopSequences?: string[];
  responseMimeType?: string;
  responseSchema?: unknown;
  responseJsonSchema?: unknown;
  presencePenalty?: number;
  frequencyPenalty?: number;
  responseLogprobs?: boolean;
  logprobs?: number;
  enableEnhancedCivicAnswers?: boolean;
  mediaResolution?: string;
  mediaProcessing?: unknown;
  seed?: number;
  responseModalities?: string[];
  thinkingConfig?: GeminiThinkingConfig;
  speechConfig?: unknown;
  imageConfig?: unknown;
  [key: string]: unknown;
}

/** Tool declaration entry in Gemini `tools` (`dto.GeminiChatTool`). */
export interface GeminiChatTool {
  googleSearch?: unknown;
  googleSearchRetrieval?: unknown;
  googleMaps?: unknown;
  enterpriseWebSearch?: unknown;
  codeExecution?: unknown;
  functionDeclarations?: Array<{
    name: string;
    description?: string;
    parameters?: unknown;
    parametersJsonSchema?: unknown;
  }>;
  urlContext?: unknown;
  fileSearch?: unknown;
  computerUse?: unknown;
  retrieval?: unknown;
  [key: string]: unknown;
}

/** Gemini `toolConfig` controlling function calling mode (`AUTO`, `ANY`, `NONE`). */
export interface GeminiToolConfig {
  functionCallingConfig?: {
    mode?: string;
    allowedFunctionNames?: string[];
    streamFunctionCallArguments?: boolean;
  };
  retrievalConfig?: {
    latLng?: {latitude?: number; longitude?: number};
    languageCode?: string;
  };
  includeServerSideToolInvocations?: boolean;
}

/** Google Gemini `generateContent` / `streamGenerateContent` request DTO (`dto.GeminiChatRequest`). */
export interface GeminiChatRequest {
  model?: string;
  requests?: GeminiChatRequest[];
  contents: GeminiChatContent[];
  safetySettings?: GeminiSafetySetting[];
  generationConfig?: GeminiChatGenerationConfig;
  tools?: GeminiChatTool[] | GeminiChatTool;
  toolConfig?: GeminiToolConfig;
  systemInstruction?: GeminiChatContent;
  cachedContent?: string;
  continuationToken?: unknown;
  reasoningConversion?: ReasoningConversionState;
  [key: string]: unknown;
}

function normalizeGeminiPart(raw: Record<string, unknown>): GeminiPart {
  const part: GeminiPart = {...raw};
  const inlineRaw = raw.inlineData ?? raw.inline_data;
  if (isPlainRecord(inlineRaw)) {
    part.inlineData = {
      mimeType: String(inlineRaw.mimeType ?? inlineRaw.mime_type ?? ''),
      data: String(inlineRaw.data ?? ''),
    };
    delete (part as Record<string, unknown>).inline_data;
  }
  const fileRaw = raw.fileData ?? raw.file_data;
  if (isPlainRecord(fileRaw)) {
    part.fileData = {
      mimeType:
        typeof (fileRaw.mimeType ?? fileRaw.mime_type) === 'string'
          ? String(fileRaw.mimeType ?? fileRaw.mime_type)
          : undefined,
      fileUri:
        typeof (fileRaw.fileUri ?? fileRaw.file_uri) === 'string'
          ? String(fileRaw.fileUri ?? fileRaw.file_uri)
          : undefined,
    };
    delete (part as Record<string, unknown>).file_data;
  }
  const fcRaw = raw.functionCall ?? raw.function_call;
  if (isPlainRecord(fcRaw)) {
    part.functionCall = {
      ...(typeof fcRaw.id === 'string' ? {id: fcRaw.id} : {}),
      name: String(fcRaw.name ?? ''),
      args: fcRaw.args ?? {},
      ...(Array.isArray(fcRaw.partialArgs)
        ? {partialArgs: fcRaw.partialArgs as GeminiPartialArg[]}
        : Array.isArray(fcRaw.partial_args)
          ? {partialArgs: fcRaw.partial_args as GeminiPartialArg[]}
          : {}),
      ...(typeof (fcRaw.willContinue ?? fcRaw.will_continue) === 'boolean'
        ? {willContinue: Boolean(fcRaw.willContinue ?? fcRaw.will_continue)}
        : {}),
    };
    delete (part as Record<string, unknown>).function_call;
  }
  const frRaw = raw.functionResponse ?? raw.function_response;
  if (isPlainRecord(frRaw)) {
    part.functionResponse = {
      ...(frRaw.id !== undefined ? {id: String(frRaw.id)} : {}),
      name: String(frRaw.name ?? ''),
      response: isPlainRecord(frRaw.response) ? {...frRaw.response} : {},
      ...(Array.isArray(frRaw.parts)
        ? {
            parts: frRaw.parts
              .filter(isPlainRecord)
              .map((p) => normalizeGeminiPart(p)),
          }
        : {}),
    };
    delete (part as Record<string, unknown>).function_response;
  }
  if (
    raw.thought_signature !== undefined &&
    part.thoughtSignature === undefined
  ) {
    part.thoughtSignature = raw.thought_signature;
    delete (part as Record<string, unknown>).thought_signature;
  }
  return part;
}

function normalizeGenerationConfig(
  raw: Record<string, unknown>,
): GeminiChatGenerationConfig {
  const cfg: GeminiChatGenerationConfig = {...raw};
  if (raw.top_p !== undefined && cfg.topP === undefined) {
    cfg.topP = Number(raw.top_p);
    delete cfg.top_p;
  }
  if (raw.top_k !== undefined && cfg.topK === undefined) {
    cfg.topK = Number(raw.top_k);
    delete cfg.top_k;
  }
  if (
    raw.max_output_tokens !== undefined &&
    cfg.maxOutputTokens === undefined
  ) {
    cfg.maxOutputTokens = Number(raw.max_output_tokens);
    delete cfg.max_output_tokens;
  }
  if (raw.candidate_count !== undefined && cfg.candidateCount === undefined) {
    cfg.candidateCount = Number(raw.candidate_count);
    delete cfg.candidate_count;
  }
  if (Array.isArray(raw.stop_sequences) && cfg.stopSequences === undefined) {
    cfg.stopSequences = raw.stop_sequences.map(String);
    delete cfg.stop_sequences;
  }
  if (
    typeof raw.response_mime_type === 'string' &&
    cfg.responseMimeType === undefined
  ) {
    cfg.responseMimeType = raw.response_mime_type;
    delete cfg.response_mime_type;
  }
  if (raw.response_schema !== undefined && cfg.responseSchema === undefined) {
    cfg.responseSchema = raw.response_schema;
    delete cfg.response_schema;
  }
  if (
    raw.response_json_schema !== undefined &&
    cfg.responseJsonSchema === undefined
  ) {
    cfg.responseJsonSchema = raw.response_json_schema;
    delete cfg.response_json_schema;
  }
  if (
    Array.isArray(raw.response_modalities) &&
    cfg.responseModalities === undefined
  ) {
    cfg.responseModalities = raw.response_modalities.map(String);
    delete cfg.response_modalities;
  }
  const tcRaw = raw.thinkingConfig ?? raw.thinking_config;
  if (isPlainRecord(tcRaw)) {
    const tc: GeminiThinkingConfig = {};
    const inc = tcRaw.includeThoughts ?? tcRaw.include_thoughts;
    if (typeof inc === 'boolean') {
      tc.includeThoughts = inc;
    }
    const bud = tcRaw.thinkingBudget ?? tcRaw.thinking_budget;
    if (typeof bud === 'number' && Number.isFinite(bud)) {
      tc.thinkingBudget = Math.trunc(bud);
    }
    const lvl = tcRaw.thinkingLevel ?? tcRaw.thinking_level;
    if (typeof lvl === 'string') {
      tc.thinkingLevel = lvl;
    }
    cfg.thinkingConfig = tc;
    delete cfg.thinking_config;
  }
  return cfg;
}

/** Alias for `normalizeGeminiChatRequest` matching the `create*Request` factory convention. */
export function createGeminiChatRequest(
  raw: Record<string, unknown> | GeminiChatRequest,
): GeminiChatRequest {
  return normalizeGeminiChatRequest(raw);
}

/** Normalizes camelCase & snake_case aliases on a `GeminiChatRequest` and tags it with `RELAY_FORMAT_GEMINI`. */
export function normalizeGeminiChatRequest(
  raw: Record<string, unknown> | GeminiChatRequest,
): GeminiChatRequest {
  const src = raw as Record<string, unknown>;
  const contentsRaw = Array.isArray(src.contents) ? src.contents : [];
  const contents: GeminiChatContent[] = contentsRaw
    .filter(isPlainRecord)
    .map((c) => ({
      ...(typeof c.role === 'string' ? {role: c.role} : {}),
      parts: Array.isArray(c.parts)
        ? c.parts.filter(isPlainRecord).map(normalizeGeminiPart)
        : [],
    }));

  const out: GeminiChatRequest = {
    ...src,
    contents,
  };

  const sysRaw =
    src.systemInstruction ?? src.system_instruction ?? src.systemInstructions;
  if (isPlainRecord(sysRaw)) {
    out.systemInstruction = {
      ...(typeof sysRaw.role === 'string' ? {role: sysRaw.role} : {}),
      parts: Array.isArray(sysRaw.parts)
        ? sysRaw.parts.filter(isPlainRecord).map(normalizeGeminiPart)
        : [],
    };
    delete (out as Record<string, unknown>).system_instruction;
    delete (out as Record<string, unknown>).systemInstructions;
  }

  const genRaw = src.generationConfig ?? src.generation_config;
  if (isPlainRecord(genRaw)) {
    out.generationConfig = normalizeGenerationConfig(genRaw);
    delete (out as Record<string, unknown>).generation_config;
  }

  const safetyRaw = src.safetySettings ?? src.safety_settings;
  if (Array.isArray(safetyRaw)) {
    out.safetySettings = safetyRaw as GeminiSafetySetting[];
    delete (out as Record<string, unknown>).safety_settings;
  }

  const tcRaw = src.toolConfig ?? src.tool_config;
  if (isPlainRecord(tcRaw)) {
    out.toolConfig = tcRaw as GeminiToolConfig;
    delete (out as Record<string, unknown>).tool_config;
  }

  return tagRelayFormat(RELAY_FORMAT_GEMINI, out);
}

/** Serializes a `GeminiChatRequest` to JSON, omitting internal `model` and `reasoningConversion` fields. */
export function serializeGeminiChatRequest(req: GeminiChatRequest): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req)) {
    if (v === undefined || k === 'reasoningConversion' || k === 'model') {
      continue;
    }
    out[k] = v;
  }
  return JSON.stringify(out);
}

/** Per-modality token count entry inside `GeminiUsageMetadata`. */
export interface GeminiModalityTokensDetail {
  modality: string;
  tokenCount: number;
}

/** Gemini `usageMetadata` block (`dto.GeminiUsageMetadata`). */
export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  toolUsePromptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  promptTokensDetails?: GeminiModalityTokensDetail[];
  toolUsePromptTokensDetails?: GeminiModalityTokensDetail[];
  candidatesTokensDetails?: GeminiModalityTokensDetail[];
  billing_usage?: BillingUsage;
}

/** Grounding metadata returned by Gemini Google Search grounding. */
export interface GeminiGroundingMetadata {
  webSearchQueries?: string[];
  imageSearchQueries?: string[];
  retrievalQueries?: string[];
  groundingChunks?: Array<{
    web?: {uri?: string; title?: string};
    [key: string]: unknown;
  }>;
  groundingSupports?: Array<{
    segment?: {
      partIndex?: number;
      startIndex?: number;
      endIndex?: number;
      text?: string;
    };
    groundingChunkIndices?: number[];
    [key: string]: unknown;
  }>;
  searchEntryPoint?: unknown;
  retrievalMetadata?: unknown;
  sourceFlaggingUris?: unknown;
  googleMapsWidgetContextToken?: string;
}

/** Single candidate in a `GeminiChatResponse`. */
export interface GeminiChatCandidate {
  content?: GeminiChatContent;
  finishReason?: string | null;
  continuationToken?: unknown;
  index?: number;
  safetyRatings?: Array<{category: string; probability: string}>;
  groundingMetadata?: GeminiGroundingMetadata;
}

/** Google Gemini `generateContent` / `streamGenerateContent` response DTO (`dto.GeminiChatResponse`). */
export interface GeminiChatResponse {
  candidates?: GeminiChatCandidate[];
  promptFeedback?: {
    safetyRatings?: Array<{category: string; probability: string}>;
    blockReason?: string;
  };
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
  responseId?: string;
  [key: string]: unknown;
}

/** Tags a `GeminiChatResponse` with `RELAY_FORMAT_GEMINI`. */
export function createGeminiChatResponse(
  resp: GeminiChatResponse,
): GeminiChatResponse {
  return tagRelayFormat(RELAY_FORMAT_GEMINI, resp);
}

/** Single Gemini `:embedContent` request DTO. */
export interface GeminiEmbeddingRequest {
  model?: string;
  content: GeminiChatContent;
  taskType?: string;
  title?: string;
  outputDimensionality?: number;
  [key: string]: unknown;
}

/** Batch Gemini `:batchEmbedContents` request DTO. */
export interface GeminiBatchEmbeddingRequest {
  requests: GeminiEmbeddingRequest[];
  [key: string]: unknown;
}

/** Extracts `TokenCountMeta` from a `GeminiChatRequest` (`dto/gemini.go:GetTokenCountMeta`). */
export function extractGeminiTokenCountMeta(
  req: GeminiChatRequest,
): TokenCountMeta {
  const texts: string[] = [];
  const files: FileMeta[] = [];

  for (const part of req.systemInstruction?.parts ?? []) {
    if (typeof part.text === 'string' && part.text !== '') {
      texts.push(part.text);
    }
  }

  const defaultDetail = req.generationConfig?.mediaResolution;

  for (const content of req.contents ?? []) {
    for (const part of content.parts ?? []) {
      if (typeof part.text === 'string' && part.text !== '') {
        texts.push(part.text);
      }
      if (part.functionCall) {
        if (part.functionCall.name) {
          texts.push(part.functionCall.name);
        }
        if (part.functionCall.args !== undefined) {
          texts.push(JSON.stringify(part.functionCall.args));
        }
      }
      const mediaParts: GeminiPart[] = [part];
      if (part.functionResponse) {
        if (part.functionResponse.name) {
          texts.push(part.functionResponse.name);
        }
        if (isPlainRecord(part.functionResponse.response)) {
          for (const key of Object.keys(
            part.functionResponse.response,
          ).sort()) {
            const val = part.functionResponse.response[key];
            texts.push(typeof val === 'string' ? val : JSON.stringify(val));
          }
        }
        if (Array.isArray(part.functionResponse.parts)) {
          mediaParts.push(...part.functionResponse.parts);
        }
      }

      for (const mp of mediaParts) {
        if (mp.inlineData && mp.inlineData.data) {
          const ft =
            detectFileTypeFromMime(mp.inlineData.mimeType) || FILE_TYPE_FILE;
          const detail = mp.mediaResolution?.level || defaultDetail;
          files.push({
            fileType: ft,
            detail,
            source: {
              base64Data: mp.inlineData.data,
              mimeType: mp.inlineData.mimeType,
            },
          });
        }
      }
    }
  }

  let toolsCount = 0;
  if (req.tools !== undefined && req.tools !== null) {
    texts.push(JSON.stringify(req.tools));
    const arr = Array.isArray(req.tools) ? req.tools : [req.tools];
    for (const t of arr) {
      if (Array.isArray(t?.functionDeclarations)) {
        toolsCount += t.functionDeclarations.length;
      } else {
        toolsCount += 1;
      }
    }
  }

  return {
    combineText: texts.join('\n'),
    tokenType: TOKEN_TYPE_TOKENIZER,
    messagesCount: req.contents?.length ?? 0,
    nameCount: 0,
    toolsCount,
    maxTokens: Math.max(0, req.generationConfig?.maxOutputTokens ?? 0),
    files,
  };
}
