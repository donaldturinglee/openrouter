import {
  claudeUsageFromOpenAI,
  mergeClaudeUsageNonZero,
  usageFromClaudeAPIUsage,
} from './billing_usage.js';
import {
  isClaudeThinkingAdapterEnabled,
  resolveClaudeDefaultMaxTokens,
  resolveUpstreamModelName,
  type ClaudeConvertInfo,
  type ConvMeta,
} from './convmeta.js';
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
import {resolveBase64Data} from './media.js';
import {
  claudeStopReasonToOpenAIFinishReason,
  openAIFinishReasonToClaudeStopReason,
} from './reasonmap.js';
import {
  applyReasoningToClaude,
  applyReasoningToOpenAIChat,
  effectiveEffort,
  fromClaude,
  fromOpenAIChat,
  mergeExplicitAndSuffix,
  parseClaudeModelSuffix,
} from './reasoning.js';
import {
  CONVERSION_DIAGNOSTIC_ERROR,
  type ConversionDiagnostic,
} from './types.js';
import {
  decodeBase64Text,
  generateHexId,
  isPlainRecord,
  isTextMimeType,
  normalizeMimeType,
  runeLength,
  runeSlice,
  unixNowSeconds,
} from './util.js';

const SUPPORTED_CLAUDE_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const HOSTED_CLAUDE_STREAM_BLOCKS = new Set([
  'server_tool_use',
  'mcp_tool_use',
  'web_search_tool_result',
  'mcp_tool_result',
  'code_execution_tool_result',
  'web_fetch_tool_result',
]);

/**
 * Converts resolved `(base64Data, mimeType)` into an Anthropic `image` or `document` content block,
 * decoding `text/*` and `application/json` attachments into UTF-8 text inside `relaykit` (`sharedclaude.MediaBlock`).
 */
export function claudeMediaBlockFromBase64(
  base64Data: string,
  mimeType: string,
  declaredImage: boolean,
  path: string,
): {block?: ClaudeMediaMessage; diagnostic?: ConversionDiagnostic} {
  const mediaType = normalizeMimeType(mimeType);

  if (mediaType === 'application/pdf') {
    return {
      block: {
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: base64Data,
        },
      },
    };
  }

  if (isTextMimeType(mediaType)) {
    const decoded = decodeBase64Text(base64Data);
    if (decoded === null) {
      return {
        diagnostic: {
          code: 'unsupported_media_type',
          path,
          message: `failed to decode UTF-8 text attachment (${mediaType})`,
          severity: CONVERSION_DIAGNOSTIC_ERROR,
        },
      };
    }
    return {
      block: {
        type: 'document',
        source: {
          type: 'text',
          media_type: 'text/plain',
          data: decoded,
        },
      },
    };
  }

  if (mediaType === '' && declaredImage) {
    return {
      block: {
        type: 'image',
        source: {
          type: 'base64',
          media_type: mimeType,
          data: base64Data,
        },
      },
    };
  }

  if (mediaType === 'application/octet-stream' && declaredImage) {
    return {
      diagnostic: {
        code: 'unsupported_media_type',
        path,
        message: 'the image format could not be identified',
        severity: CONVERSION_DIAGNOSTIC_ERROR,
      },
    };
  }

  if (SUPPORTED_CLAUDE_IMAGE_MIMES.has(mediaType)) {
    return {
      block: {
        type: 'image',
        source: {
          type: 'base64',
          media_type: mediaType,
          data: base64Data,
        },
      },
    };
  }

  return {
    diagnostic: {
      code: 'unsupported_media_type',
      path,
      message: `Anthropic Messages does not support media type "${mediaType || mimeType}"`,
      severity: CONVERSION_DIAGNOSTIC_ERROR,
    },
  };
}

function parseToolInputMap(
  rawArgs: string | undefined,
): Record<string, unknown> {
  if (!rawArgs || rawArgs.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(rawArgs) as unknown;
    if (isPlainRecord(parsed)) {
      return parsed;
    }
    return {arguments: parsed};
  } catch {
    return {};
  }
}

function normalizeOpenAIRoleForClaude(msg: ChatMessage): string {
  const raw = (msg.role ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'user') {
    return 'user';
  }
  if (raw === 'system' || raw === 'developer') {
    return 'system';
  }
  if (raw === 'assistant') {
    return 'assistant';
  }
  if (raw === 'tool' || raw === 'function') {
    return msg.tool_call_id ? 'tool' : 'user';
  }
  return 'user';
}

function extractStringText(content: ChatMessage['content']): string {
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
 * Direct Request Converter: `openai -> claude` (`OpenAIChatRequestToClaudeMessages`).
 */
export async function openAIChatRequestToClaudeMessages(
  info: ConvMeta | null | undefined,
  req: GeneralOpenAIRequest,
): Promise<{value: ClaudeRequest; diagnostics: ConversionDiagnostic[]}> {
  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const model = resolveUpstreamModelName(info, req.model) || req.model;

  const out: ClaudeRequest = createClaudeRequest({
    model,
    messages: [],
  });

  if (req.temperature !== undefined) {
    out.temperature = req.temperature;
  }
  if (req.top_p !== undefined) {
    out.top_p = req.top_p;
  }
  if (req.top_k !== undefined) {
    out.top_k = req.top_k;
  }
  if (req.stream) {
    out.stream = true;
  }

  const candidateMax =
    req.max_completion_tokens && req.max_completion_tokens > 0
      ? req.max_completion_tokens
      : req.max_tokens && req.max_tokens > 0
        ? req.max_tokens
        : undefined;
  if (candidateMax !== undefined) {
    out.max_tokens = candidateMax;
  }

  const extractedReasoning = fromOpenAIChat(req, info?.reasoningState());
  diagnostics.push(...extractedReasoning.diagnostics);
  const claudeReasoningDiags = applyReasoningToClaude(
    out,
    extractedReasoning.intent,
    options,
  );
  diagnostics.push(...claudeReasoningDiags);

  if (out.max_tokens === undefined) {
    const defMax = resolveClaudeDefaultMaxTokens(options, out.model);
    if (defMax !== undefined) {
      out.max_tokens = defMax;
    } else {
      out.max_tokens = 8192;
    }
  }

  if (typeof req.stop === 'string' && req.stop !== '') {
    out.stop_sequences = [req.stop];
  } else if (Array.isArray(req.stop) && req.stop.length > 0) {
    out.stop_sequences = req.stop.map(String);
  }

  // Normalize roles & coalesce consecutive non-tool string messages
  const coalesced: ChatMessage[] = [];
  for (const rawMsg of req.messages ?? []) {
    if (!rawMsg || typeof rawMsg !== 'object') {
      continue;
    }
    const normRole = normalizeOpenAIRoleForClaude(rawMsg);
    const copyMsg: ChatMessage = {...rawMsg, role: normRole};
    const prev = coalesced.at(-1);

    if (
      prev &&
      prev.role === normRole &&
      normRole !== 'tool' &&
      (typeof prev.content === 'string' ||
        prev.content === null ||
        prev.content === undefined) &&
      (typeof copyMsg.content === 'string' ||
        copyMsg.content === null ||
        copyMsg.content === undefined)
    ) {
      const prevText = typeof prev.content === 'string' ? prev.content : '';
      const currText =
        typeof copyMsg.content === 'string' ? copyMsg.content : '';
      const prevTools = Array.isArray(prev.tool_calls) ? prev.tool_calls : [];
      const currTools = Array.isArray(copyMsg.tool_calls)
        ? copyMsg.tool_calls
        : [];
      if (prevTools.length > 0 || currTools.length > 0) {
        prev.tool_calls = [...prevTools, ...currTools] as ToolCallRequest[];
        const texts = [prevText, currText].filter(
          (t) => t !== '' && t !== '...',
        );
        prev.content = texts.join(' ');
      } else {
        prev.content =
          prevText !== '' && currText !== ''
            ? `${prevText} ${currText}`
            : prevText || currText;
      }
      continue;
    }
    coalesced.push(copyMsg);
  }

  const systemBlocks: ClaudeMediaMessage[] = [];
  const claudeMessages: ClaudeMessage[] = [];

  for (let mIdx = 0; mIdx < coalesced.length; mIdx += 1) {
    const msg = coalesced[mIdx]!;
    if (msg.role === 'system') {
      const sysText = extractStringText(msg.content);
      if (sysText !== '') {
        systemBlocks.push({type: 'text', text: sysText});
      }
      continue;
    }

    if (
      claudeMessages.length === 0 &&
      msg.role !== 'user' &&
      msg.role !== 'tool'
    ) {
      claudeMessages.push({
        role: 'user',
        content: [{type: 'text', text: '...'}],
      });
    }

    if (msg.role === 'tool') {
      const toolResultBlock: ClaudeMediaMessage = {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id ?? '',
        content:
          typeof msg.content === 'string'
            ? msg.content
            : msg.content !== null && msg.content !== undefined
              ? JSON.stringify(msg.content)
              : '',
      };
      const last = claudeMessages.at(-1);
      if (last && last.role === 'user') {
        if (typeof last.content === 'string') {
          last.content =
            last.content !== ''
              ? [{type: 'text', text: last.content}, toolResultBlock]
              : [toolResultBlock];
        } else {
          last.content.push(toolResultBlock);
        }
      } else {
        claudeMessages.push({
          role: 'user',
          content: [toolResultBlock],
        });
      }
      continue;
    }

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (typeof msg.content === 'string' && toolCalls.length === 0) {
      claudeMessages.push({
        role: msg.role,
        content: msg.content !== '' ? msg.content : '...',
      });
      continue;
    }

    const blocks: ClaudeMediaMessage[] = [];
    if (typeof msg.content === 'string' && msg.content !== '') {
      blocks.push({type: 'text', text: msg.content});
    } else if (Array.isArray(msg.content)) {
      for (let pIdx = 0; pIdx < msg.content.length; pIdx += 1) {
        const part = msg.content[pIdx]!;
        const partPath = `messages[${mIdx}].content[${pIdx}]`;
        if (part.type === 'text') {
          if (typeof part.text === 'string' && part.text !== '') {
            blocks.push({
              type: 'text',
              text: part.text,
              ...(part.cache_control !== undefined
                ? {cache_control: part.cache_control}
                : {}),
            });
          }
        } else if (part.type === 'image_url' && part.image_url) {
          const urlStr =
            typeof part.image_url === 'string'
              ? part.image_url
              : part.image_url.url;
          const src = parseDataUrlOrUrl(urlStr);
          const resolved =
            src.base64Data && src.mimeType
              ? {base64Data: src.base64Data, mimeType: src.mimeType}
              : await resolveBase64Data(src, 'openai_to_claude_image');
          const built = claudeMediaBlockFromBase64(
            resolved.base64Data,
            resolved.mimeType,
            true,
            partPath,
          );
          if (built.diagnostic) {
            diagnostics.push(built.diagnostic);
          } else if (built.block) {
            blocks.push(built.block);
          }
        } else if (part.type === 'file' && part.file?.file_data) {
          const src = parseDataUrlOrUrl(part.file.file_data);
          const resolved =
            src.base64Data && src.mimeType
              ? {base64Data: src.base64Data, mimeType: src.mimeType}
              : await resolveBase64Data(src, 'openai_to_claude_file');
          const built = claudeMediaBlockFromBase64(
            resolved.base64Data,
            resolved.mimeType,
            false,
            partPath,
          );
          if (built.diagnostic) {
            diagnostics.push(built.diagnostic);
          } else if (built.block) {
            blocks.push(built.block);
          }
        } else if (part.type === 'input_audio' || part.type === 'video_url') {
          diagnostics.push({
            code: 'unsupported_media_type',
            path: partPath,
            message: `Anthropic Messages does not support ${part.type} attachments`,
            severity: CONVERSION_DIAGNOSTIC_ERROR,
          });
        }
      }
    }

    for (const tc of toolCalls) {
      if (!tc) {
        continue;
      }
      blocks.push({
        type: 'tool_use',
        id: tc.id || `toolu_${generateHexId()}`,
        name: tc.function?.name ?? '',
        input: parseToolInputMap(tc.function?.arguments),
      });
    }

    if (blocks.length === 0) {
      blocks.push({type: 'text', text: '...'});
    }

    claudeMessages.push({
      role: msg.role,
      content: blocks,
    });
  }

  if (systemBlocks.length > 0) {
    out.system = systemBlocks;
    if (claudeMessages.length === 0) {
      claudeMessages.push({
        role: 'user',
        content: [{type: 'text', text: '...'}],
      });
    }
  }

  out.messages = claudeMessages;
  return {value: out, diagnostics};
}

/**
 * Direct Request Converter: `claude -> openai` (`ClaudeMessagesRequestToOpenAIChat`).
 */
export async function claudeMessagesRequestToOpenAIChat(
  req: ClaudeRequest,
  info: ConvMeta | null | undefined,
): Promise<{value: GeneralOpenAIRequest; diagnostics: ConversionDiagnostic[]}> {
  const diagnostics: ConversionDiagnostic[] = [];
  const options = info?.convOptions();
  const openRouterDialect = Boolean(options?.openRouterDialect);
  let model = resolveUpstreamModelName(info, req.model) || req.model;

  const extracted = fromClaude(req, info?.reasoningState());
  diagnostics.push(...extracted.diagnostics);
  let intent = extracted.intent;

  const originName = info?.getOriginModelName() ?? req.model;
  if (
    isClaudeThinkingAdapterEnabled(options) &&
    !options?.preserveThinkingSuffix?.(originName)
  ) {
    const legacy = parseClaudeModelSuffix(originName, true);
    if (legacy.error) {
      throw new Error(legacy.error);
    }
    if (legacy.found) {
      const merged = mergeExplicitAndSuffix(intent, legacy.intent);
      intent = merged.intent;
      diagnostics.push(...merged.diagnostics);
    }
  }

  const eff = effectiveEffort(intent);
  if (eff !== '') {
    info?.setReasoningEffort(eff);
  }
  if (
    !openRouterDialect &&
    originName.endsWith('-thinking') &&
    !model.endsWith('-thinking') &&
    !(info?.hasChannelMeta() && info.getUpstreamModelName() !== '')
  ) {
    model = `${model}-thinking`;
  }

  const out: GeneralOpenAIRequest = createOpenAIChatRequest({
    model,
    messages: [],
  });

  if (req.temperature !== undefined) {
    out.temperature = req.temperature;
  }
  if (req.max_tokens !== undefined) {
    out.max_tokens = req.max_tokens;
  } else if (req.max_tokens_to_sample !== undefined) {
    out.max_tokens = req.max_tokens_to_sample;
  }
  if (req.top_p !== undefined) {
    out.top_p = req.top_p;
  }
  if (req.top_k !== undefined) {
    out.top_k = req.top_k;
  }
  if (req.stream !== undefined) {
    out.stream = req.stream;
  }
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length > 0) {
    out.stop =
      req.stop_sequences.length === 1
        ? req.stop_sequences[0]
        : [...req.stop_sequences];
  }

  if (
    openRouterDialect &&
    isPlainRecord(req.output_config) &&
    typeof req.output_config.effort === 'string'
  ) {
    out.verbosity = req.output_config.effort;
  }
  applyReasoningToOpenAIChat(out, intent, openRouterDialect);

  const messages: ChatMessage[] = [];
  if (typeof req.system === 'string' && req.system !== '') {
    messages.push({role: 'system', content: req.system});
  } else if (Array.isArray(req.system) && req.system.length > 0) {
    if (openRouterDialect && model.startsWith('anthropic/claude')) {
      const sysParts: MediaContentPart[] = [];
      for (const blk of req.system) {
        if (typeof blk.text === 'string' && blk.text !== '') {
          sysParts.push({
            type: 'text',
            text: blk.text,
            ...(blk.cache_control !== undefined
              ? {cache_control: blk.cache_control}
              : {}),
          });
        }
      }
      if (sysParts.length > 0) {
        messages.push({role: 'system', content: sysParts});
      }
    } else {
      const joined = req.system
        .filter((b) => typeof b.text === 'string' && b.text !== '')
        .map((b) => b.text!)
        .join('\n');
      if (joined !== '') {
        messages.push({role: 'system', content: joined});
      }
    }
  }

  // First pass: collect tool_use id -> name mapping
  const toolNamesById = new Map<string, string>();
  for (const msg of req.messages ?? []) {
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool_use' && block.id && block.name) {
          toolNamesById.set(block.id, block.name);
        }
      }
    }
  }

  for (let mIdx = 0; mIdx < (req.messages ?? []).length; mIdx += 1) {
    const msg = req.messages![mIdx]!;
    if (typeof msg.content === 'string') {
      messages.push({role: msg.role, content: msg.content});
      continue;
    }
    if (!Array.isArray(msg.content)) {
      continue;
    }

    const contentParts: MediaContentPart[] = [];
    const toolCalls: ToolCallRequest[] = [];
    const hoistedToolImages: MediaContentPart[] = [];

    for (let bIdx = 0; bIdx < msg.content.length; bIdx += 1) {
      const block = msg.content[bIdx]!;
      const bPath = `messages[${mIdx}].content[${bIdx}]`;

      if (block.type === 'text' || block.type === 'input_text') {
        if (typeof block.text === 'string') {
          contentParts.push({
            type: 'text',
            text: block.text,
            ...(block.cache_control !== undefined
              ? {cache_control: block.cache_control}
              : {}),
          });
        }
      } else if (block.type === 'image') {
        const src = block.source;
        if (!src || src.type === 'file' || src.type === '') {
          diagnostics.push({
            code: 'unsupported_media_source',
            path: bPath,
            message:
              'Claude file image source cannot be represented in OpenAI Chat',
            severity: CONVERSION_DIAGNOSTIC_ERROR,
          });
          continue;
        }
        const url =
          src.type === 'url' && typeof src.url === 'string'
            ? src.url
            : `data:${src.media_type ?? 'image/png'};base64,${String(src.data ?? '')}`;
        contentParts.push({
          type: 'image_url',
          image_url: {url},
        });
      } else if (block.type === 'document') {
        const src = block.source;
        if (src?.type === 'text' && typeof src.data === 'string') {
          contentParts.push({type: 'text', text: src.data});
        } else if (
          src?.type === 'base64' &&
          normalizeMimeType(src.media_type) === 'application/pdf' &&
          typeof src.data === 'string'
        ) {
          contentParts.push({
            type: 'file',
            file: {
              filename: 'document.pdf',
              file_data: `data:application/pdf;base64,${src.data}`,
            },
          });
        } else {
          diagnostics.push({
            code: 'unsupported_media_source',
            path: bPath,
            message: 'unsupported Claude document source for OpenAI Chat',
            severity: CONVERSION_DIAGNOSTIC_ERROR,
          });
        }
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id ?? `call_${generateHexId()}`,
          type: 'function',
          function: {
            name: block.name ?? '',
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      } else if (block.type === 'tool_result') {
        const toolCallId = block.tool_use_id ?? '';
        const resolvedName = toolNamesById.get(toolCallId);
        let toolContentStr = '';

        if (typeof block.content === 'string') {
          toolContentStr = block.content;
        } else if (Array.isArray(block.content)) {
          let onlyTextAndValidImages = true;
          const subTexts: string[] = [];
          const subImages: MediaContentPart[] = [];

          for (const sub of block.content) {
            if (!isPlainRecord(sub)) {
              onlyTextAndValidImages = false;
              break;
            }
            if (
              (sub.type === 'text' || sub.type === 'input_text') &&
              typeof sub.text === 'string'
            ) {
              subTexts.push(sub.text);
            } else if (sub.type === 'image' && isPlainRecord(sub.source)) {
              const fSrc = claudeSourceToFileSource(sub.source);
              if (!fSrc) {
                onlyTextAndValidImages = false;
                break;
              }
              const imgUrl =
                fSrc.url ??
                `data:${fSrc.mimeType || 'image/png'};base64,${fSrc.base64Data ?? ''}`;
              subImages.push({type: 'image_url', image_url: {url: imgUrl}});
            } else {
              onlyTextAndValidImages = false;
              break;
            }
          }

          if (onlyTextAndValidImages) {
            toolContentStr =
              subTexts.length > 0 ? subTexts.join('\n') : '[image]';
            hoistedToolImages.push(...subImages);
          } else {
            toolContentStr = JSON.stringify(block.content);
          }
        } else if (block.content !== undefined && block.content !== null) {
          toolContentStr = JSON.stringify(block.content);
        }

        messages.push({
          role: 'tool',
          ...(resolvedName ? {name: resolvedName} : {}),
          tool_call_id: toolCallId,
          content: toolContentStr,
        });
      }
    }

    contentParts.unshift(...hoistedToolImages);

    if (contentParts.length > 0 || toolCalls.length > 0) {
      let finalContent: string | MediaContentPart[] | undefined;
      if (
        contentParts.length === 1 &&
        contentParts[0]!.type === 'text' &&
        contentParts[0]!.cache_control === undefined &&
        typeof contentParts[0]!.text === 'string'
      ) {
        finalContent = contentParts[0]!.text;
      } else if (contentParts.length > 0) {
        finalContent = contentParts;
      }

      messages.push({
        role: msg.role,
        ...(finalContent !== undefined ? {content: finalContent} : {}),
        ...(toolCalls.length > 0 ? {tool_calls: toolCalls} : {}),
      });
    }
  }

  out.messages = messages;
  return {value: out, diagnostics};
}

function claudeCitationsToChatAnnotations(
  citations: unknown,
  blockText: string,
  cumulativeRuneOffset: number,
): Array<Record<string, unknown>> {
  if (!Array.isArray(citations)) {
    return [];
  }
  const out: Array<Record<string, unknown>> = [];
  for (const cit of citations) {
    if (!isPlainRecord(cit) || typeof cit.url !== 'string' || cit.url === '') {
      continue;
    }
    const citedText =
      typeof cit.cited_text === 'string' ? cit.cited_text : undefined;
    let startIdx: number | undefined;
    let endIdx: number | undefined;
    if (citedText && blockText.includes(citedText)) {
      const idx = blockText.indexOf(citedText);
      const prefixRunes = runeLength(blockText.slice(0, idx));
      startIdx = cumulativeRuneOffset + prefixRunes;
      endIdx = startIdx + runeLength(citedText);
    }
    out.push({
      type: 'url_citation',
      url_citation: {
        url: cit.url,
        ...(typeof cit.title === 'string' ? {title: cit.title} : {}),
        ...(citedText !== undefined ? {cited_text: citedText} : {}),
        ...(startIdx !== undefined ? {start_index: startIdx} : {}),
        ...(endIdx !== undefined ? {end_index: endIdx} : {}),
        ...(typeof cit.encrypted_index === 'string'
          ? {encrypted_index: cit.encrypted_index}
          : {}),
      },
    });
  }
  return out;
}

function chatAnnotationsToClaudeCitations(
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
      ...(typeof inner.encrypted_index === 'string'
        ? {encrypted_index: inner.encrypted_index}
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Direct Non-Streaming Response Converter: `claude -> openai` (`ResponseClaude2OpenAI`).
 */
export function claudeResponseToOpenAIChat(resp: ClaudeResponse): {
  value: OpenAITextResponse;
  usage: Usage;
} {
  let responseText = '';
  let reasoningText = '';
  const toolCalls: ToolCallResponse[] = [];
  const annotations: Array<Record<string, unknown>> = [];
  let cumulativeRunes = 0;

  for (const block of resp.content ?? []) {
    if (!block) {
      continue;
    }
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      if (block.thinking !== '') {
        reasoningText = block.thinking;
      }
    } else if (block.type === 'text' && typeof block.text === 'string') {
      annotations.push(
        ...claudeCitationsToChatAnnotations(
          block.citations,
          block.text,
          cumulativeRunes,
        ),
      );
      responseText += block.text;
      cumulativeRunes += runeLength(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? `call_${generateHexId()}`,
        type: 'function',
        function: {
          name: block.name ?? '',
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const rawClaudeUsage = resp.usage ?? resp.message?.usage;
  const usage = usageFromClaudeAPIUsage(rawClaudeUsage);

  const message: ChatMessage = {
    role: 'assistant',
    content: responseText,
    ...(reasoningText !== '' ? {reasoning_content: reasoningText} : {}),
    ...(toolCalls.length > 0 ? {tool_calls: toolCalls} : {}),
    ...(annotations.length > 0 ? {annotations} : {}),
  };

  const out = createOpenAITextResponse({
    id: resp.id || `chatcmpl-${generateHexId()}`,
    object: 'chat.completion',
    created: unixNowSeconds(),
    model: resp.model ?? '',
    choices: [
      {
        index: 0,
        message,
        finish_reason:
          claudeStopReasonToOpenAIFinishReason(resp.stop_reason) || 'stop',
      },
    ],
    usage,
  });

  return {value: out, usage};
}

/** Stateful stream state for `claude -> openai` SSE conversion (`ClaudeToChatStreamState`). */
export class ClaudeToChatStreamState {
  id = '';
  model = '';
  created: number;
  private nextToolIndex = 0;
  private readonly toolIndexByBlock = new Map<number, number>();
  private readonly blockTypeByIndex = new Map<number, string>();
  private claudeUsage: ReturnType<typeof mergeClaudeUsageNonZero> = null;
  private canonicalUsage: Usage | null = null;
  private accumulatedText = '';

  constructor(options?: {id?: string; model?: string; created?: number}) {
    this.id = options?.id || `chatcmpl-${generateHexId()}`;
    this.model = options?.model ?? '';
    this.created = options?.created || unixNowSeconds();
  }

  streamUsage(): Usage | null {
    return this.canonicalUsage;
  }

  setStreamUsage(u: Usage): void {
    this.canonicalUsage = u;
  }

  usageText(): string {
    return this.accumulatedText;
  }

  convertChunk(event: ClaudeResponse): {
    chunks: ChatCompletionsStreamResponse[];
    usage: Usage | null;
  } {
    const incomingUsage = event.usage ?? event.message?.usage;
    if (incomingUsage) {
      this.claudeUsage = mergeClaudeUsageNonZero(
        this.claudeUsage,
        incomingUsage,
      );
      if (this.claudeUsage) {
        this.canonicalUsage = usageFromClaudeAPIUsage(this.claudeUsage);
      }
    }

    if (event.type === 'message_start') {
      if (event.message?.id) {
        this.id = event.message.id;
      }
      if (event.message?.model) {
        this.model = event.message.model;
      }
      return {
        chunks: [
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
            ...(this.canonicalUsage ? {usage: this.canonicalUsage} : {}),
          }),
        ],
        usage: this.canonicalUsage,
      };
    }

    if (event.type === 'content_block_start' && event.content_block) {
      const cb = event.content_block;
      const bType = cb.type ?? '';
      if (event.index !== undefined) {
        this.blockTypeByIndex.set(event.index, bType);
      }
      if (HOSTED_CLAUDE_STREAM_BLOCKS.has(bType)) {
        return {chunks: [], usage: this.canonicalUsage};
      }
      if (bType === 'tool_use' && event.index !== undefined) {
        const toolIdx = this.nextToolIndex;
        this.nextToolIndex += 1;
        this.toolIndexByBlock.set(event.index, toolIdx);
        return {
          chunks: [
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
                        index: toolIdx,
                        id: cb.id ?? `call_${generateHexId()}`,
                        type: 'function',
                        function: {
                          name: cb.name ?? '',
                          arguments: '',
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }
      if (bType === 'text' && cb.text !== undefined) {
        this.accumulatedText += cb.text;
        const anns = claudeCitationsToChatAnnotations(cb.citations, cb.text, 0);
        return {
          chunks: [
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    content: cb.text,
                    ...(anns.length > 0 ? {annotations: anns} : {}),
                  },
                  finish_reason: null,
                },
              ],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }
      if (bType === 'thinking') {
        return {
          chunks: [
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [{index: 0, delta: {}, finish_reason: null}],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }
      return {chunks: [], usage: this.canonicalUsage};
    }

    if (event.type === 'content_block_delta' && event.delta) {
      const d = event.delta;
      const dType = d.type ?? '';
      if (
        event.index !== undefined &&
        HOSTED_CLAUDE_STREAM_BLOCKS.has(
          this.blockTypeByIndex.get(event.index) ?? '',
        )
      ) {
        return {chunks: [], usage: this.canonicalUsage};
      }

      if (dType === 'text_delta' || d.text !== undefined) {
        const text = d.text ?? '';
        this.accumulatedText += text;
        return {
          chunks: [
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {index: 0, delta: {content: text}, finish_reason: null},
              ],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }

      if (
        dType === 'input_json_delta' &&
        event.index !== undefined &&
        d.partial_json !== undefined
      ) {
        const toolIdx = this.toolIndexByBlock.get(event.index);
        if (toolIdx === undefined) {
          return {chunks: [], usage: this.canonicalUsage};
        }
        this.accumulatedText += d.partial_json;
        return {
          chunks: [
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
                        index: toolIdx,
                        type: 'function',
                        function: {arguments: d.partial_json},
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }

      if (dType === 'thinking_delta' && d.thinking !== undefined) {
        this.accumulatedText += d.thinking;
        return {
          chunks: [
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {reasoning_content: d.thinking},
                  finish_reason: null,
                },
              ],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }

      if (dType === 'signature_delta') {
        return {
          chunks: [
            createOpenAIStreamResponse({
              id: this.id,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [
                {
                  index: 0,
                  delta: {reasoning_content: '\n'},
                  finish_reason: null,
                },
              ],
            }),
          ],
          usage: this.canonicalUsage,
        };
      }

      if (dType === 'citations_delta' && d.citation) {
        const anns = claudeCitationsToChatAnnotations([d.citation], '', 0);
        if (anns.length > 0) {
          return {
            chunks: [
              createOpenAIStreamResponse({
                id: this.id,
                object: 'chat.completion.chunk',
                created: this.created,
                model: this.model,
                choices: [
                  {index: 0, delta: {annotations: anns}, finish_reason: null},
                ],
              }),
            ],
            usage: this.canonicalUsage,
          };
        }
      }
      return {chunks: [], usage: this.canonicalUsage};
    }

    if (event.type === 'message_delta') {
      const finishReason =
        event.delta?.stop_reason && event.delta.stop_reason !== 'null'
          ? claudeStopReasonToOpenAIFinishReason(event.delta.stop_reason)
          : null;
      return {
        chunks: [
          createOpenAIStreamResponse({
            id: this.id,
            object: 'chat.completion.chunk',
            created: this.created,
            model: this.model,
            choices: [{index: 0, delta: {}, finish_reason: finishReason}],
            ...(this.canonicalUsage ? {usage: this.canonicalUsage} : {}),
          }),
        ],
        usage: this.canonicalUsage,
      };
    }

    return {chunks: [], usage: this.canonicalUsage};
  }
}

/**
 * Direct Non-Streaming Response Converter: `openai -> claude` (`ResponseOpenAI2Claude`).
 */
export function openAIChatResponseToClaude(resp: OpenAITextResponse): {
  value: ClaudeResponse;
  usage: Usage;
} {
  const blocks: ClaudeMediaMessage[] = [];
  let stopReason = 'end_turn';

  for (const choice of resp.choices ?? []) {
    if (choice.finish_reason) {
      stopReason =
        openAIFinishReasonToClaudeStopReason(choice.finish_reason) ||
        stopReason;
    }
    const msg = choice.message;
    if (!msg) {
      if (typeof choice.text === 'string' && choice.text !== '') {
        blocks.push({type: 'text', text: choice.text});
      }
      continue;
    }
    const reasoning = msg.reasoning_content || msg.reasoning || '';
    if (reasoning !== '') {
      blocks.push({type: 'thinking', thinking: reasoning});
    }
    const textContent = extractStringText(msg.content);
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (textContent !== '' || (reasoning === '' && toolCalls.length === 0)) {
      const citations = chatAnnotationsToClaudeCitations(
        msg.annotations,
        textContent,
      );
      blocks.push({
        type: 'text',
        text: textContent,
        ...(citations ? {citations} : {}),
      });
    }

    for (const tc of toolCalls) {
      blocks.push({
        type: 'tool_use',
        id: tc.id || `toolu_${generateHexId()}`,
        name: tc.function?.name ?? '',
        input: parseToolInputMap(tc.function?.arguments),
      });
    }
  }

  const claudeUsage = claudeUsageFromOpenAI(resp.usage);
  const canonicalUsage: Usage = resp.usage
    ? {...resp.usage}
    : {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0};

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

function closeOpenClaudeBlocks(
  state: ClaudeConvertInfo,
  events: ClaudeResponse[],
): void {
  const curType = state.lastMessagesType ?? 'none';
  if (curType === 'none') {
    return;
  }
  const curIdx = state.index ?? 0;

  if (curType === 'tools') {
    const toolList = state.toolCalls ?? [];
    for (const entry of toolList) {
      if (!entry.started && entry.name !== '') {
        if (!entry.id) {
          entry.id = `toolu_${generateHexId()}`;
        }
        entry.started = true;
        events.push(
          createClaudeResponse({
            type: 'content_block_start',
            index: entry.blockIndex,
            content_block: {
              type: 'tool_use',
              id: entry.id,
              name: entry.name,
              input: {},
            },
          }),
        );
        if (entry.pendingArguments !== '') {
          events.push(
            createClaudeResponse({
              type: 'content_block_delta',
              index: entry.blockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: entry.pendingArguments,
              },
            }),
          );
          entry.pendingArguments = '';
        }
      }
      if (entry.started) {
        events.push(
          createClaudeResponse({
            type: 'content_block_stop',
            index: entry.blockIndex,
          }),
        );
      }
    }
    state.index = curIdx + toolList.length;
    state.toolCalls = [];
    state.toolCallByIndex = {};
    state.toolCallById = {};
  } else {
    events.push(
      createClaudeResponse({
        type: 'content_block_stop',
        index: curIdx,
      }),
    );
    state.index = curIdx + 1;
  }
  state.lastMessagesType = 'none';
}

/**
 * Direct Stateful Stream Converter: `openai -> claude` (`StreamResponseOpenAI2Claude`),
 * holding block closure on split-usage streams until the trailing usage-only chunk or `finalizeOpenAIChatStreamToClaude`.
 */
export function openAIChatStreamChunkToClaude(
  chunk: ChatCompletionsStreamResponse,
  info: ConvMeta,
): {events: ClaudeResponse[]; usage: Usage | null} {
  const state = info.ensureClaudeConvertInfo();
  if (state.done) {
    return {events: [], usage: state.usage ?? null};
  }

  if (chunk.usage) {
    if (!state.usage) {
      state.usage = {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0};
    }
    mergeUsageNonZero(state.usage, chunk.usage);
  }

  const events: ClaudeResponse[] = [];

  if (!state.messageStartSent) {
    state.messageStartSent = true;
    state.index = state.index ?? 0;
    const startUsage = state.usage
      ? claudeUsageFromOpenAI(state.usage)
      : {
          input_tokens: info.getEstimatePromptTokens(),
          output_tokens: 0,
        };
    events.push(
      createClaudeResponse({
        type: 'message_start',
        message: {
          id: chunk.id || `msg_${generateHexId()}`,
          type: 'message',
          role: 'assistant',
          model: chunk.model || info.getOriginModelName(),
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: startUsage,
        },
      }),
    );
  }

  let sawFinishChunk = false;
  for (const choice of chunk.choices ?? []) {
    if (choice.finish_reason) {
      sawFinishChunk = true;
      state.finishReason =
        openAIFinishReasonToClaudeStopReason(choice.finish_reason) ||
        'end_turn';
    }
    const delta = choice.delta;
    if (!delta) {
      continue;
    }

    const reasoning = delta.reasoning_content ?? delta.reasoning ?? '';
    if (reasoning !== '') {
      if (state.lastMessagesType !== 'thinking') {
        closeOpenClaudeBlocks(state, events);
        state.lastMessagesType = 'thinking';
        events.push(
          createClaudeResponse({
            type: 'content_block_start',
            index: state.index ?? 0,
            content_block: {type: 'thinking', thinking: ''},
          }),
        );
      }
      events.push(
        createClaudeResponse({
          type: 'content_block_delta',
          index: state.index ?? 0,
          delta: {type: 'thinking_delta', thinking: reasoning},
        }),
      );
    }

    if (typeof delta.content === 'string' && delta.content !== '') {
      if (state.lastMessagesType !== 'text') {
        closeOpenClaudeBlocks(state, events);
        state.lastMessagesType = 'text';
        events.push(
          createClaudeResponse({
            type: 'content_block_start',
            index: state.index ?? 0,
            content_block: {type: 'text', text: ''},
          }),
        );
      }
      events.push(
        createClaudeResponse({
          type: 'content_block_delta',
          index: state.index ?? 0,
          delta: {type: 'text_delta', text: delta.content},
        }),
      );
    }

    if (Array.isArray(delta.annotations) && delta.annotations.length > 0) {
      const cits = chatAnnotationsToClaudeCitations(delta.annotations, '');
      if (cits) {
        if (state.lastMessagesType !== 'text') {
          closeOpenClaudeBlocks(state, events);
          state.lastMessagesType = 'text';
          events.push(
            createClaudeResponse({
              type: 'content_block_start',
              index: state.index ?? 0,
              content_block: {type: 'text', text: ''},
            }),
          );
        }
        for (const cit of cits) {
          events.push(
            createClaudeResponse({
              type: 'content_block_delta',
              index: state.index ?? 0,
              delta: {type: 'citations_delta', citation: cit},
            }),
          );
        }
      }
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      if (state.lastMessagesType !== 'tools') {
        closeOpenClaudeBlocks(state, events);
        state.lastMessagesType = 'tools';
        state.toolCallBaseIndex = state.index ?? 0;
        state.toolCalls = [];
        state.toolCallByIndex = {};
        state.toolCallById = {};
      }
      const toolCalls = state.toolCalls!;
      const byIndex = state.toolCallByIndex!;
      const byId = state.toolCallById!;
      const baseIdx = state.toolCallBaseIndex ?? 0;

      for (const tc of delta.tool_calls) {
        let slotIdx: number | undefined;
        if (tc.id && byId[tc.id] !== undefined) {
          slotIdx = byId[tc.id];
        } else if (tc.index !== undefined && byIndex[tc.index] !== undefined) {
          slotIdx = byIndex[tc.index];
        }
        if (slotIdx === undefined) {
          slotIdx = toolCalls.length;
          toolCalls.push({
            id: tc.id ?? '',
            name: tc.function?.name ?? '',
            started: false,
            pendingArguments: '',
            blockIndex: baseIdx + slotIdx,
          });
        }
        const entry = toolCalls[slotIdx]!;
        if (tc.id) {
          entry.id = tc.id;
          byId[tc.id] = slotIdx;
        }
        if (tc.index !== undefined) {
          byIndex[tc.index] = slotIdx;
        }
        if (tc.function?.name) {
          entry.name = tc.function.name;
        }
        if (tc.function?.arguments) {
          entry.pendingArguments += tc.function.arguments;
        }

        if (!entry.started && entry.id !== '' && entry.name !== '') {
          entry.started = true;
          events.push(
            createClaudeResponse({
              type: 'content_block_start',
              index: entry.blockIndex,
              content_block: {
                type: 'tool_use',
                id: entry.id,
                name: entry.name,
                input: {},
              },
            }),
          );
        }
        if (entry.started && entry.pendingArguments !== '') {
          events.push(
            createClaudeResponse({
              type: 'content_block_delta',
              index: entry.blockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: entry.pendingArguments,
              },
            }),
          );
          entry.pendingArguments = '';
        }
      }
    }
  }

  const isUsageOnlyChunk =
    (!chunk.choices || chunk.choices.length === 0) && Boolean(chunk.usage);

  if ((sawFinishChunk && chunk.usage) || isUsageOnlyChunk) {
    events.push(...emitClaudeTerminalEvents(state));
  }

  return {events, usage: state.usage ?? null};
}

function emitClaudeTerminalEvents(state: ClaudeConvertInfo): ClaudeResponse[] {
  if (state.done) {
    return [];
  }
  const events: ClaudeResponse[] = [];
  closeOpenClaudeBlocks(state, events);
  const finalClaudeUsage = claudeUsageFromOpenAI(state.usage);
  events.push(
    createClaudeResponse({
      type: 'message_delta',
      delta: {
        stop_reason: state.finishReason || 'end_turn',
        stop_sequence: null,
      },
      usage: finalClaudeUsage,
    }),
  );
  events.push(createClaudeResponse({type: 'message_stop'}));
  state.done = true;
  return events;
}

/** Finalizes an `openai -> claude` SSE stream (`FinalizeStreamResponseOpenAI2Claude`). */
export function finalizeOpenAIChatStreamToClaude(info: ConvMeta): {
  events: ClaudeResponse[];
  usage: Usage | null;
} {
  const state = info.ensureClaudeConvertInfo();
  if (!state.messageStartSent || state.done) {
    return {events: [], usage: state.usage ?? null};
  }
  const events = emitClaudeTerminalEvents(state);
  return {events, usage: state.usage ?? null};
}
