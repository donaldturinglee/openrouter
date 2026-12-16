import {
  cacheCreationTokensTotal,
  createEmptyUsage,
  mergeUsageNonZero,
  type BillingUsage,
  type Usage,
} from './dto.js';
import type {ClaudeUsage} from './dto_claude.js';
import type {
  GeminiModalityTokensDetail,
  GeminiUsageMetadata,
} from './dto_gemini.js';
import {deepCloneValue, isPlainRecord} from './util.js';

/** Billing usage dialect sources (`new-api/relaykit/dto/billing_usage.go`). */
export const BILLING_USAGE_SOURCE_CLAUDE_MESSAGES = 'claude_messages';
export const BILLING_USAGE_SOURCE_GEMINI_CHAT = 'gemini_chat';
export const BILLING_USAGE_SOURCE_OAI_CHAT = 'oai_chat';
export const BILLING_USAGE_SOURCE_OAI_RESPONSES = 'oai_responses';
export const BILLING_USAGE_SOURCE_OAI_DECISIONS = 'oai_decisions';

/** Billing usage semantic modes. */
export const BILLING_USAGE_SEMANTIC_ANTHROPIC = 'anthropic';
export const BILLING_USAGE_SEMANTIC_GEMINI = 'gemini';
export const BILLING_USAGE_SEMANTIC_OPENAI = 'openai';

/** Returns true when `claudeUsage` has at least one non-zero token count (`HasClaudeUsageTokens`). */
export function hasClaudeUsageTokens(
  usage: ClaudeUsage | null | undefined,
): boolean {
  if (!usage) {
    return false;
  }
  return (
    (usage.input_tokens ?? 0) > 0 ||
    (usage.output_tokens ?? 0) > 0 ||
    (usage.cache_read_input_tokens ?? 0) > 0 ||
    (usage.cache_creation_input_tokens ?? 0) > 0 ||
    (usage.claude_cache_creation_5_m_tokens ?? 0) > 0 ||
    (usage.claude_cache_creation_1_h_tokens ?? 0) > 0 ||
    (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) > 0 ||
    (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0
  );
}

/** Returns true when `usage` has at least one non-zero OpenAI token count (`HasOpenAIUsageTokens`). */
export function hasOpenAIUsageTokens(
  usage: Partial<Usage> | null | undefined,
): boolean {
  if (!usage) {
    return false;
  }
  return (
    (usage.prompt_tokens ?? 0) > 0 ||
    (usage.completion_tokens ?? 0) > 0 ||
    (usage.input_tokens ?? 0) > 0 ||
    (usage.output_tokens ?? 0) > 0 ||
    (usage.total_tokens ?? 0) > 0 ||
    (usage.prompt_tokens_details?.cached_tokens ?? 0) > 0 ||
    cacheCreationTokensTotal(usage.prompt_tokens_details) > 0
  );
}

/** Returns true when `metadata` has at least one non-zero Gemini token count (`HasGeminiUsageMetadataTokens`). */
export function hasGeminiUsageMetadataTokens(
  metadata: GeminiUsageMetadata | null | undefined,
): boolean {
  if (!metadata) {
    return false;
  }
  return (
    (metadata.promptTokenCount ?? 0) > 0 ||
    (metadata.toolUsePromptTokenCount ?? 0) > 0 ||
    (metadata.candidatesTokenCount ?? 0) > 0 ||
    (metadata.thoughtsTokenCount ?? 0) > 0 ||
    (metadata.totalTokenCount ?? 0) > 0 ||
    (metadata.cachedContentTokenCount ?? 0) > 0
  );
}

/** Splits Claude total cache creation tokens into `(5m, 1h)` (`NormalizeCacheCreationSplit`). */
export function normalizeCacheCreationSplit(
  total: number,
  tokens5m: number,
  tokens1h: number,
): {tokens5m: number; tokens1h: number} {
  const safe5m = Math.max(0, tokens5m);
  const safe1h = Math.max(0, tokens1h);
  const remainder = Math.max(0, total - safe5m - safe1h);
  return {
    tokens5m: safe5m + remainder,
    tokens1h: safe1h,
  };
}

/** Normalizes an OpenAI Chat `Usage` into a canonical `Usage` with `BillingUsage` attached (`UsageFromChatUsage`). */
export function usageFromChatUsage(
  src: Partial<Usage> | null | undefined,
): Usage {
  if (!src) {
    return createEmptyUsage();
  }
  const prompt = src.prompt_tokens ?? src.input_tokens ?? 0;
  const completion = src.completion_tokens ?? src.output_tokens ?? 0;
  const total = src.total_tokens || prompt + completion;
  const details = deepCloneValue(
    src.prompt_tokens_details ?? src.input_tokens_details,
  );
  const outDetails = deepCloneValue(
    src.completion_tokens_details ?? src.output_tokens_details,
  );

  const out: Usage = {
    ...deepCloneValue(src as Usage),
    prompt_tokens: prompt,
    completion_tokens: completion,
    input_tokens: prompt,
    output_tokens: completion,
    total_tokens: total,
    ...(details
      ? {prompt_tokens_details: details, input_tokens_details: details}
      : {}),
    ...(outDetails ? {completion_tokens_details: outDetails} : {}),
  };

  if (!out.billing_usage && hasOpenAIUsageTokens(out)) {
    out.billing_usage = {
      source: BILLING_USAGE_SOURCE_OAI_CHAT,
      semantic: BILLING_USAGE_SEMANTIC_OPENAI,
      prompt_tokens: prompt,
      completion_tokens: completion,
      cached_tokens: details?.cached_tokens ?? 0,
      cache_write_tokens: cacheCreationTokensTotal(details),
    };
  }
  return out;
}

/** Normalizes an OpenAI Responses `Usage` into a canonical `Usage` (`UsageFromResponsesUsage`). */
export function usageFromResponsesUsage(
  src: Partial<Usage> | null | undefined,
): Usage {
  if (!src) {
    return createEmptyUsage();
  }
  const prompt = src.input_tokens ?? src.prompt_tokens ?? 0;
  const completion = src.output_tokens ?? src.completion_tokens ?? 0;
  const total = src.total_tokens || prompt + completion;
  const inDetails = deepCloneValue(
    src.input_tokens_details ?? src.prompt_tokens_details,
  );
  const outDetails = deepCloneValue(
    src.output_tokens_details ?? src.completion_tokens_details,
  );

  const out: Usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    input_tokens: prompt,
    output_tokens: completion,
    total_tokens: total,
    ...(inDetails
      ? {prompt_tokens_details: inDetails, input_tokens_details: inDetails}
      : {}),
    ...(outDetails
      ? {
          completion_tokens_details: outDetails,
          output_tokens_details: outDetails,
        }
      : {}),
    ...(src.billing_usage
      ? {billing_usage: deepCloneValue(src.billing_usage)}
      : {}),
  };

  if (!out.billing_usage && hasOpenAIUsageTokens(out)) {
    out.billing_usage = {
      source: BILLING_USAGE_SOURCE_OAI_RESPONSES,
      semantic: BILLING_USAGE_SEMANTIC_OPENAI,
      prompt_tokens: prompt,
      completion_tokens: completion,
      cached_tokens: inDetails?.cached_tokens ?? 0,
      cache_write_tokens: cacheCreationTokensTotal(inDetails),
    };
  }
  return out;
}

/**
 * Converts an Anthropic `ClaudeUsage` into a canonical OpenAI-semantic `Usage`
 * (`UsageFromClaudeAPIUsage`): OpenAI `prompt_tokens` INCLUDE cache reads and writes,
 * while `billing_usage` preserves the exact Anthropic snapshot for settlement or 2-hop roundtrips.
 */
export function usageFromClaudeAPIUsage(
  claudeUsage: ClaudeUsage | null | undefined,
): Usage {
  if (!claudeUsage) {
    return createEmptyUsage();
  }
  const inputTokens = Math.max(0, claudeUsage.input_tokens ?? 0);
  const outputTokens = Math.max(0, claudeUsage.output_tokens ?? 0);
  const cacheRead = Math.max(0, claudeUsage.cache_read_input_tokens ?? 0);
  const rawCacheCreate = Math.max(
    0,
    claudeUsage.cache_creation_input_tokens ?? 0,
  );
  const raw5m = Math.max(
    claudeUsage.claude_cache_creation_5_m_tokens ?? 0,
    claudeUsage.cache_creation?.ephemeral_5m_input_tokens ?? 0,
    0,
  );
  const raw1h = Math.max(
    claudeUsage.claude_cache_creation_1_h_tokens ?? 0,
    claudeUsage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    0,
  );

  const hasSplit = raw5m > 0 || raw1h > 0;
  const split = hasSplit
    ? normalizeCacheCreationSplit(rawCacheCreate, raw5m, raw1h)
    : {tokens5m: 0, tokens1h: 0};
  const cacheCreationTokens = hasSplit
    ? Math.max(rawCacheCreate, split.tokens5m + split.tokens1h)
    : rawCacheCreate;

  const totalInput = inputTokens + cacheRead + cacheCreationTokens;
  const total = totalInput + outputTokens;

  const billingUsage: BillingUsage | undefined = hasClaudeUsageTokens(
    claudeUsage,
  )
    ? {
        source: BILLING_USAGE_SOURCE_CLAUDE_MESSAGES,
        semantic: BILLING_USAGE_SEMANTIC_ANTHROPIC,
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        cached_tokens: cacheRead,
        cache_write_tokens: cacheCreationTokens,
        claude_usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreationTokens,
          ...(hasSplit
            ? {
                cache_creation: {
                  ephemeral_5m_input_tokens: split.tokens5m,
                  ephemeral_1h_input_tokens: split.tokens1h,
                },
              }
            : {}),
        },
      }
    : undefined;

  return {
    prompt_tokens: totalInput,
    completion_tokens: outputTokens,
    input_tokens: totalInput,
    output_tokens: outputTokens,
    total_tokens: total,
    usage_semantic: BILLING_USAGE_SEMANTIC_OPENAI,
    usage_source: 'anthropic',
    prompt_tokens_details: {
      cached_tokens: cacheRead,
      cached_creation_tokens: cacheCreationTokens,
      cache_write_tokens: cacheCreationTokens,
    },
    ...(hasSplit
      ? {
          claude_cache_creation_5_m_tokens: split.tokens5m,
          claude_cache_creation_1_h_tokens: split.tokens1h,
        }
      : {}),
    ...(billingUsage ? {billing_usage: billingUsage} : {}),
  };
}

/**
 * Converts a canonical `Usage` into an Anthropic `ClaudeUsage` (`sharedclaude.UsageFromOpenAI`).
 * Restores `billing_usage.claude_usage` losslessly when present; otherwise subtracts cache tokens from OpenAI `prompt_tokens`.
 */
export function claudeUsageFromOpenAI(
  usage: Partial<Usage> | null | undefined,
): ClaudeUsage {
  if (!usage) {
    return {input_tokens: 0, output_tokens: 0};
  }

  if (
    usage.billing_usage &&
    (usage.billing_usage.source === BILLING_USAGE_SOURCE_CLAUDE_MESSAGES ||
      usage.billing_usage.semantic === BILLING_USAGE_SEMANTIC_ANTHROPIC) &&
    isPlainRecord(usage.billing_usage.claude_usage)
  ) {
    const raw = usage.billing_usage.claude_usage;
    return {
      input_tokens: Number(raw.input_tokens ?? 0),
      output_tokens: Number(raw.output_tokens ?? usage.completion_tokens ?? 0),
      ...(raw.cache_read_input_tokens !== undefined
        ? {cache_read_input_tokens: Number(raw.cache_read_input_tokens)}
        : {}),
      ...(raw.cache_creation_input_tokens !== undefined
        ? {cache_creation_input_tokens: Number(raw.cache_creation_input_tokens)}
        : {}),
      ...(isPlainRecord(raw.cache_creation)
        ? {cache_creation: raw.cache_creation as ClaudeUsage['cache_creation']}
        : {}),
      billing_usage: deepCloneValue(usage.billing_usage),
    };
  }

  const cachedTokens =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.input_tokens_details?.cached_tokens ??
    0;
  const cacheCreationTokens = cacheCreationTokensTotal(
    usage.prompt_tokens_details ?? usage.input_tokens_details,
  );
  const rawPrompt = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const inputTokens =
    usage.usage_semantic === BILLING_USAGE_SEMANTIC_ANTHROPIC
      ? rawPrompt
      : Math.max(0, rawPrompt - cachedTokens - cacheCreationTokens);
  const outputTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;

  const t5m = usage.claude_cache_creation_5_m_tokens ?? 0;
  const t1h = usage.claude_cache_creation_1_h_tokens ?? 0;

  const billing: BillingUsage | undefined =
    usage.billing_usage ??
    (hasOpenAIUsageTokens(usage)
      ? {
          source: BILLING_USAGE_SOURCE_OAI_CHAT,
          semantic: BILLING_USAGE_SEMANTIC_OPENAI,
          prompt_tokens: rawPrompt,
          completion_tokens: outputTokens,
          cached_tokens: cachedTokens,
          cache_write_tokens: cacheCreationTokens,
        }
      : undefined);

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cachedTokens > 0 ? {cache_read_input_tokens: cachedTokens} : {}),
    ...(cacheCreationTokens > 0
      ? {cache_creation_input_tokens: cacheCreationTokens}
      : {}),
    ...(t5m > 0 || t1h > 0
      ? {
          cache_creation: {
            ...(t5m > 0 ? {ephemeral_5m_input_tokens: t5m} : {}),
            ...(t1h > 0 ? {ephemeral_1h_input_tokens: t1h} : {}),
          },
        }
      : {}),
    ...(billing ? {billing_usage: deepCloneValue(billing)} : {}),
  };
}

function sumGeminiModality(
  lists: Array<GeminiModalityTokensDetail[] | undefined>,
  modalityUpper: string,
): number {
  let sum = 0;
  for (const list of lists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list) {
      if (
        item &&
        typeof item.modality === 'string' &&
        item.modality.toUpperCase() === modalityUpper &&
        typeof item.tokenCount === 'number'
      ) {
        sum += item.tokenCount;
      }
    }
  }
  return sum;
}

/** Converts Gemini `usageMetadata` into a canonical `Usage` (`UsageFromGeminiMetadata`). */
export function usageFromGeminiMetadata(
  metadata: GeminiUsageMetadata | null | undefined,
  fallbackPromptTokens = 0,
): Usage | null {
  if (!metadata) {
    if (fallbackPromptTokens <= 0) {
      return null;
    }
    return {
      prompt_tokens: fallbackPromptTokens,
      completion_tokens: 0,
      total_tokens: fallbackPromptTokens,
      prompt_tokens_details: {text_tokens: fallbackPromptTokens},
    };
  }

  let promptTokens =
    (metadata.promptTokenCount ?? 0) + (metadata.toolUsePromptTokenCount ?? 0);
  if (promptTokens <= 0 && fallbackPromptTokens > 0) {
    promptTokens = fallbackPromptTokens;
  }

  const thoughtsTokens = metadata.thoughtsTokenCount ?? 0;
  let completionTokens = (metadata.candidatesTokenCount ?? 0) + thoughtsTokens;
  if (completionTokens <= 0 && (metadata.totalTokenCount ?? 0) > promptTokens) {
    completionTokens = (metadata.totalTokenCount ?? 0) - promptTokens;
  }
  const totalTokens =
    metadata.totalTokenCount && metadata.totalTokenCount > 0
      ? metadata.totalTokenCount
      : promptTokens + completionTokens;

  const inAudio = sumGeminiModality(
    [metadata.promptTokensDetails, metadata.toolUsePromptTokensDetails],
    'AUDIO',
  );
  const inImage = sumGeminiModality(
    [metadata.promptTokensDetails, metadata.toolUsePromptTokensDetails],
    'IMAGE',
  );
  let inText = sumGeminiModality(
    [metadata.promptTokensDetails, metadata.toolUsePromptTokensDetails],
    'TEXT',
  );
  if (promptTokens > 0 && inText === 0 && inAudio === 0) {
    inText = Math.max(0, promptTokens - inImage);
  }

  const outAudio = sumGeminiModality(
    [metadata.candidatesTokensDetails],
    'AUDIO',
  );
  const outImage = sumGeminiModality(
    [metadata.candidatesTokensDetails],
    'IMAGE',
  );
  const outText = sumGeminiModality([metadata.candidatesTokensDetails], 'TEXT');

  const cached = metadata.cachedContentTokenCount ?? 0;
  const billing: BillingUsage | undefined =
    metadata.billing_usage ??
    (hasGeminiUsageMetadataTokens(metadata)
      ? {
          source: BILLING_USAGE_SOURCE_GEMINI_CHAT,
          semantic: BILLING_USAGE_SEMANTIC_GEMINI,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          cached_tokens: cached,
          gemini_usage: deepCloneValue(metadata) as Record<string, unknown>,
        }
      : undefined);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    input_tokens: promptTokens,
    output_tokens: completionTokens,
    total_tokens: totalTokens,
    prompt_tokens_details: {
      ...(cached > 0 ? {cached_tokens: cached} : {}),
      ...(inText > 0 ? {text_tokens: inText} : {}),
      ...(inAudio > 0 ? {audio_tokens: inAudio} : {}),
      ...(inImage > 0 ? {image_tokens: inImage} : {}),
    },
    completion_tokens_details: {
      ...(thoughtsTokens > 0 ? {reasoning_tokens: thoughtsTokens} : {}),
      ...(outText > 0 ? {text_tokens: outText} : {}),
      ...(outAudio > 0 ? {audio_tokens: outAudio} : {}),
      ...(outImage > 0 ? {image_tokens: outImage} : {}),
    },
    ...(billing ? {billing_usage: billing} : {}),
  };
}

/** Converts a canonical `Usage` into a `GeminiUsageMetadata` (`ResponseOpenAI2Gemini`). */
export function geminiUsageFromOpenAI(
  usage: Partial<Usage> | null | undefined,
): GeminiUsageMetadata | undefined {
  if (!usage) {
    return undefined;
  }
  if (
    usage.billing_usage &&
    (usage.billing_usage.source === BILLING_USAGE_SOURCE_GEMINI_CHAT ||
      usage.billing_usage.semantic === BILLING_USAGE_SEMANTIC_GEMINI) &&
    isPlainRecord(usage.billing_usage.gemini_usage)
  ) {
    const restored = deepCloneValue(
      usage.billing_usage.gemini_usage,
    ) as GeminiUsageMetadata;
    restored.billing_usage = deepCloneValue(usage.billing_usage);
    return restored;
  }

  const prompt = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const completion = usage.completion_tokens ?? usage.output_tokens ?? 0;
  const thoughts = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  const candidates = Math.max(0, completion - thoughts);
  const total = usage.total_tokens || prompt + completion;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;

  return {
    promptTokenCount: prompt,
    candidatesTokenCount: candidates,
    totalTokenCount: total,
    ...(thoughts > 0 ? {thoughtsTokenCount: thoughts} : {}),
    ...(cached > 0 ? {cachedContentTokenCount: cached} : {}),
    ...(usage.billing_usage
      ? {billing_usage: deepCloneValue(usage.billing_usage)}
      : hasOpenAIUsageTokens(usage)
        ? {
            billing_usage: {
              source: BILLING_USAGE_SOURCE_OAI_CHAT,
              semantic: BILLING_USAGE_SEMANTIC_OPENAI,
              prompt_tokens: prompt,
              completion_tokens: completion,
              cached_tokens: cached,
            },
          }
        : {}),
  };
}

/** Merges non-zero Anthropic `ClaudeUsage` counters (`MergeClaudeUsageNonZero`). */
export function mergeClaudeUsageNonZero(
  current: ClaudeUsage | null | undefined,
  incoming: ClaudeUsage | null | undefined,
): ClaudeUsage | null {
  if (!incoming) {
    return current ? deepCloneValue(current) : null;
  }
  const dst: ClaudeUsage = current
    ? deepCloneValue(current)
    : {input_tokens: 0, output_tokens: 0};

  if (incoming.input_tokens > 0) {
    dst.input_tokens = incoming.input_tokens;
  }
  if (incoming.output_tokens > 0) {
    dst.output_tokens = incoming.output_tokens;
  }
  if ((incoming.cache_read_input_tokens ?? 0) > 0) {
    dst.cache_read_input_tokens = incoming.cache_read_input_tokens;
  }
  if ((incoming.cache_creation_input_tokens ?? 0) > 0) {
    dst.cache_creation_input_tokens = incoming.cache_creation_input_tokens;
  }
  if (incoming.cache_creation) {
    dst.cache_creation = {...incoming.cache_creation};
    dst.claude_cache_creation_5_m_tokens =
      incoming.cache_creation.ephemeral_5m_input_tokens ?? 0;
    dst.claude_cache_creation_1_h_tokens =
      incoming.cache_creation.ephemeral_1h_input_tokens ?? 0;
  } else {
    if ((incoming.claude_cache_creation_5_m_tokens ?? 0) > 0) {
      dst.claude_cache_creation_5_m_tokens =
        incoming.claude_cache_creation_5_m_tokens;
    }
    if ((incoming.claude_cache_creation_1_h_tokens ?? 0) > 0) {
      dst.claude_cache_creation_1_h_tokens =
        incoming.claude_cache_creation_1_h_tokens;
    }
  }
  if (incoming.server_tool_use) {
    dst.server_tool_use = {...dst.server_tool_use, ...incoming.server_tool_use};
  }
  return dst;
}

/**
 * Decisions includes both cache categories in input_tokens and never bills outputs.
 * Keep this internal view separate from the provider's unmodified response body.
 */
export function usageFromDecisionResponse(response: unknown): Usage | null {
  if (
    !isPlainRecord(response) ||
    !Array.isArray(response.answers) ||
    response.answers.length === 0 ||
    !response.answers.every(
      (answer) => isPlainRecord(answer) && typeof answer.type === 'string',
    ) ||
    !isPlainRecord(response.usage)
  )
    return null;
  const input = response.usage.input_tokens;
  const details = response.usage.input_tokens_details;
  if (details !== undefined && details !== null && !isPlainRecord(details))
    return null;
  const cached = details?.cached_tokens ?? 0;
  const written = details?.cache_write_tokens ?? 0;
  const validCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (
    !validCount(input) ||
    !validCount(cached) ||
    !validCount(written) ||
    cached + written > input
  )
    return null;
  const usage = usageFromResponsesUsage({
    input_tokens: input,
    input_tokens_details: {cached_tokens: cached, cache_write_tokens: written},
  });
  if (usage.billing_usage)
    usage.billing_usage.source = BILLING_USAGE_SOURCE_OAI_DECISIONS;
  return usage;
}

/** Extracts canonical `Usage` from any protocol response object (`canonicalUsageFromResponse`). */
export function canonicalUsageFromResponse(response: unknown): Usage | null {
  if (!isPlainRecord(response)) {
    return null;
  }
  if (isPlainRecord(response.usageMetadata)) {
    return usageFromGeminiMetadata(
      response.usageMetadata as GeminiUsageMetadata,
    );
  }
  if (
    (response.type === 'message' ||
      response.type === 'message_start' ||
      response.type === 'message_delta' ||
      Array.isArray(response.content)) &&
    (isPlainRecord(response.usage) ||
      (isPlainRecord(response.message) &&
        isPlainRecord(response.message.usage)))
  ) {
    const cu = (response.usage ??
      (response.message as Record<string, unknown>).usage) as ClaudeUsage;
    return usageFromClaudeAPIUsage(cu);
  }
  if (Array.isArray(response.answers))
    return usageFromDecisionResponse(response);
  if (response.object === 'response' && isPlainRecord(response.usage)) {
    return usageFromResponsesUsage(response.usage as Partial<Usage>);
  }
  if (isPlainRecord(response.usage)) {
    const u = createEmptyUsage();
    mergeUsageNonZero(u, response.usage as Partial<Usage>);
    return usageFromChatUsage(u);
  }
  return null;
}
