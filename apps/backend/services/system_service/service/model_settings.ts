import {
  normalizeToolLossPolicy,
  type ConvOptions,
  type WebSearchEncoder,
} from '@openrouter/relaykit';

import {
  ChannelType,
  type ChannelOtherSettingsJson,
} from '../../channel_service/domain/channel.js';
import type {OptionCenter} from './option_service.js';

/** Policy controlling automatic OpenAI Chat / Claude Messages -> Responses upgrade. */
export interface ChatCompletionsToResponsesPolicy {
  enabled: boolean;
  all_channels?: boolean;
  channel_ids?: number[];
  channel_types?: number[];
  model_patterns?: string[];
}

function parseJsonObjectOrFallback<T>(raw: string, fallback: T): T {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return fallback;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as T;
    }
  } catch {
    // Ignore malformed JSON and use fallback
  }
  return fallback;
}

function parseStringArrayOrFallback(
  raw: string,
  fallback: readonly string[],
): string[] {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return [...fallback];
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string');
    }
  } catch {
    // Ignore malformed JSON
  }
  return [...fallback];
}

const DEFAULT_THINKING_BLACKLIST = [
  'moonshotai/kimi-k2-thinking',
  'kimi-k2-thinking',
] as const;

const DEFAULT_EFFORT_TAIL_MODEL_IDS = [
  'gpt-5.1-codex-max',
  'qwen-image-edit-max',
  'qwen-max',
  'stable-diffusion-3-medium',
  'yi-medium',
] as const;

const DEFAULT_GEMINI_IMAGINE_MODELS = [
  'gemini-2.0-flash-exp-image-generation',
  'gemini-2.0-flash-exp',
  'gemini-3-pro-image-preview',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-image-preview',
] as const;

// --- 1. Global Model Settings (`model_setting.global`) ---

/** Checks whether global request body passthrough (`global.pass_through_request_enabled`) is active. */
export function isGlobalPassThroughRequestEnabled(
  options: OptionCenter,
): boolean {
  return options.get('global.pass_through_request_enabled') === 'true';
}

/** Checks whether global `store` stripping (`global.disable_store`) is enabled. */
export function isGlobalDisableStoreEnabled(options: OptionCenter): boolean {
  return (
    options.get('global.disable_store') === 'true' ||
    options.get('DisableStore') === 'true'
  );
}

/** Reads `global.thinking_model_blacklist`. */
export function getThinkingModelBlacklist(options: OptionCenter): string[] {
  return parseStringArrayOrFallback(
    options.get('global.thinking_model_blacklist'),
    DEFAULT_THINKING_BLACKLIST,
  );
}

/**
 * Checks whether `modelName` matches `global.thinking_model_blacklist` (`ShouldPreserveThinkingSuffix`).
 * Supports exact trimmed match and `re:<pattern>` regex entries.
 */
export function shouldPreserveThinkingSuffix(
  options: OptionCenter,
  modelName: string,
): boolean {
  const target = modelName.trim();
  if (target === '') {
    return false;
  }
  for (const rawEntry of getThinkingModelBlacklist(options)) {
    const entry = rawEntry.trim();
    if (entry === '') {
      continue;
    }
    if (entry.toLowerCase().startsWith('re:')) {
      const pattern = entry.slice(3);
      if (pattern === '') {
        continue;
      }
      try {
        if (new RegExp(pattern).test(target)) {
          return true;
        }
      } catch {
        // Ignore invalid user regex at runtime
      }
    } else if (entry === target) {
      return true;
    }
  }
  return false;
}

/** Reads `global.effort_tail_model_ids`. */
export function getEffortTailModelIds(options: OptionCenter): string[] {
  return parseStringArrayOrFallback(
    options.get('global.effort_tail_model_ids'),
    DEFAULT_EFFORT_TAIL_MODEL_IDS,
  );
}

/**
 * Checks whether `modelName` (or its bare name after `/`) is listed in `global.effort_tail_model_ids`
 * (`ShouldPreserveEffortTail`).
 */
export function shouldPreserveEffortTail(
  options: OptionCenter,
  modelName: string,
): boolean {
  const trimmed = modelName.trim();
  if (trimmed === '') {
    return false;
  }
  const slashIdx = trimmed.lastIndexOf('/');
  const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const allowSet = new Set(
    getEffortTailModelIds(options).map((id) => id.trim()),
  );
  return allowSet.has(trimmed) || allowSet.has(bare);
}

/** Reads `global.chat_completions_to_responses_policy`. */
export function getChatCompletionsToResponsesPolicy(
  options: OptionCenter,
): ChatCompletionsToResponsesPolicy {
  return parseJsonObjectOrFallback<ChatCompletionsToResponsesPolicy>(
    options.get('global.chat_completions_to_responses_policy'),
    {enabled: false, all_channels: true},
  );
}

/**
 * Evaluates `ChatCompletionsToResponsesPolicy` (`ShouldChatCompletionsUseResponsesGlobal`).
 * Never activates under passthrough mode; requires `enabled == true`, matching channel scope,
 * and at least one matching regex in `model_patterns`.
 */
export function shouldChatCompletionsUseResponses(
  options: OptionCenter,
  channelId: number,
  channelType: number,
  originModelName: string,
  passThroughActive: boolean,
): boolean {
  if (passThroughActive) {
    return false;
  }
  const policy = getChatCompletionsToResponsesPolicy(options);
  if (!policy.enabled) {
    return false;
  }

  const channelMatched =
    policy.all_channels === true ||
    (channelId > 0 &&
      Array.isArray(policy.channel_ids) &&
      policy.channel_ids.includes(channelId)) ||
    (channelType > 0 &&
      Array.isArray(policy.channel_types) &&
      policy.channel_types.includes(channelType));
  if (!channelMatched) {
    return false;
  }

  const patterns = policy.model_patterns ?? [];
  if (patterns.length === 0) {
    return false;
  }
  for (const rawPat of patterns) {
    const pat = rawPat.trim();
    if (pat === '') {
      continue;
    }
    try {
      if (new RegExp(pat).test(originModelName)) {
        return true;
      }
    } catch {
      // Ignore invalid regex patterns at runtime
    }
  }
  return false;
}

// --- 2. Claude Model Settings (`model_setting.claude`) ---

/** Reads `claude.model_headers_settings` (`map<modelName, map<headerName, string[]>>`). */
export function getClaudeModelHeadersSettings(
  options: OptionCenter,
): Record<string, Record<string, string[]>> {
  return parseJsonObjectOrFallback<Record<string, Record<string, string[]>>>(
    options.get('claude.model_headers_settings'),
    {},
  );
}

/**
 * Merges configured per-model Claude headers (such as `anthropic-beta` flags) onto `headers`
 * (`ClaudeSettings.WriteHeaders`), deduplicating comma-separated list tokens in order.
 */
export function writeClaudeModelHeaders(
  options: OptionCenter,
  originModelName: string,
  headers: Headers,
): void {
  const allSettings = getClaudeModelHeadersSettings(options);
  const modelHeaders = allSettings[originModelName];
  if (!modelHeaders || typeof modelHeaders !== 'object') {
    return;
  }

  for (const [headerKey, configuredValues] of Object.entries(modelHeaders)) {
    if (!Array.isArray(configuredValues) || configuredValues.length === 0) {
      continue;
    }
    const existingRaw = headers.get(headerKey) ?? '';
    const merged: string[] = [];
    const seen = new Set<string>();

    const pushTokens = (raw: string) => {
      for (const token of raw.split(',')) {
        const trimmed = token.trim();
        if (trimmed !== '' && !seen.has(trimmed)) {
          seen.add(trimmed);
          merged.push(trimmed);
        }
      }
    };

    if (existingRaw !== '') {
      pushTokens(existingRaw);
    }
    for (const val of configuredValues) {
      if (typeof val === 'string') {
        pushTokens(val);
      }
    }

    if (merged.length > 0) {
      headers.set(headerKey, merged.join(','));
    }
  }
}

/** Resolves `claude.default_max_tokens` for `modelName` (falling back to `"default"` or `8192`). */
export function getClaudeDefaultMaxTokens(
  options: OptionCenter,
  modelName: string,
): number {
  const map = parseJsonObjectOrFallback<Record<string, number>>(
    options.get('claude.default_max_tokens'),
    {default: 8192},
  );
  if (typeof map[modelName] === 'number' && map[modelName] >= 0) {
    return Math.trunc(map[modelName]);
  }
  if (typeof map.default === 'number' && map.default >= 0) {
    return Math.trunc(map.default);
  }
  return 8192;
}

/** Checks `claude.thinking_adapter_enabled` (default `true`). */
export function isClaudeThinkingAdapterEnabledOption(
  options: OptionCenter,
): boolean {
  return options.get('claude.thinking_adapter_enabled') !== 'false';
}

/** Reads `claude.thinking_adapter_budget_tokens_percentage` (default `0.8`). */
export function getClaudeThinkingAdapterBudgetPercentage(
  options: OptionCenter,
): number {
  return options.getFloat(
    'claude.thinking_adapter_budget_tokens_percentage',
    0.8,
  );
}

// --- 3. Gemini Model Settings (`model_setting.gemini`) ---

/** Resolves `gemini.safety_settings` for `category` (falling back to `"default"` or `"OFF"`). */
export function getGeminiSafetySetting(
  options: OptionCenter,
  category: string,
): string {
  const map = parseJsonObjectOrFallback<Record<string, string>>(
    options.get('gemini.safety_settings'),
    {default: 'OFF'},
  );
  if (typeof map[category] === 'string') {
    return map[category];
  }
  if (typeof map.default === 'string') {
    return map.default;
  }
  return 'OFF';
}

/** Resolves `gemini.version_settings` API version (`v1` or `v1beta`) for `modelName`. */
export function getGeminiVersionSetting(
  options: OptionCenter,
  modelName: string,
): string {
  const bare = modelName.trim().replace(/^models\//, '');
  const map = parseJsonObjectOrFallback<Record<string, string>>(
    options.get('gemini.version_settings'),
    {default: 'v1beta', 'gemini-1.0-pro': 'v1'},
  );
  if (typeof map[bare] === 'string' && map[bare].trim() !== '') {
    return map[bare].trim();
  }
  if (typeof map[modelName] === 'string' && map[modelName].trim() !== '') {
    return map[modelName].trim();
  }
  if (typeof map.default === 'string' && map.default.trim() !== '') {
    return map.default.trim();
  }
  return 'v1beta';
}

/** Checks whether `modelName` is listed in `gemini.supported_imagine_models`. */
export function supportsGeminiImagineModel(
  options: OptionCenter,
  modelName: string,
): boolean {
  const bare = modelName.trim().replace(/^models\//, '');
  const list = parseStringArrayOrFallback(
    options.get('gemini.supported_imagine_models'),
    DEFAULT_GEMINI_IMAGINE_MODELS,
  );
  return list.includes(bare) || list.includes(modelName.trim());
}

/** Checks whether `modelName` supports raw JSON Schema in Gemini (`true` on Vertex AI or non-`v1`). */
export function supportsGeminiJsonSchema(
  options: OptionCenter,
  modelName: string,
  isVertexAi = false,
): boolean {
  if (isVertexAi) {
    return true;
  }
  return getGeminiVersionSetting(options, modelName) !== 'v1';
}

/** Checks `gemini.thinking_adapter_enabled` (default `false`). */
export function isGeminiThinkingAdapterEnabledOption(
  options: OptionCenter,
): boolean {
  return options.get('gemini.thinking_adapter_enabled') === 'true';
}

/** Reads `gemini.thinking_adapter_budget_tokens_percentage` (default `0.6`). */
export function getGeminiThinkingAdapterBudgetPercentage(
  options: OptionCenter,
): number {
  return options.getFloat(
    'gemini.thinking_adapter_budget_tokens_percentage',
    0.6,
  );
}

/** Checks `gemini.function_call_thought_signature_enabled` (default `true`). */
export function isGeminiFunctionCallThoughtSignatureEnabled(
  options: OptionCenter,
): boolean {
  return (
    options.get('gemini.function_call_thought_signature_enabled') !== 'false'
  );
}

/** Checks `gemini.remove_function_response_id_enabled` (default `true`). */
export function isGeminiRemoveFunctionResponseIdEnabled(
  options: OptionCenter,
): boolean {
  return options.get('gemini.remove_function_response_id_enabled') !== 'false';
}

// --- 4. Grok Model Settings (`model_setting.grok`) ---

/** Checks `grok.violation_deduction_enabled` (default `true`). */
export function isGrokViolationDeductionEnabled(
  options: OptionCenter,
): boolean {
  return options.get('grok.violation_deduction_enabled') !== 'false';
}

/** Reads `grok.violation_deduction_amount` (default `0.05`). */
export function getGrokViolationDeductionAmount(options: OptionCenter): number {
  return options.getFloat('grok.violation_deduction_amount', 0.05);
}

// --- 5. Host `ConvOptions` Builder (`RelayInfo.ConvOptions`) ---

/** Builds a `@openrouter/relaykit` `ConvOptions` snapshot for the active attempt. */
export function buildRelayConvOptions(
  options: OptionCenter,
  channelType: number,
  channelOtherSettings?: ChannelOtherSettingsJson,
  webSearch?: WebSearchEncoder,
): ConvOptions {
  const isVertex = channelType === ChannelType.VertexAi;
  return {
    claude: {
      defaultMaxTokens: (m) => getClaudeDefaultMaxTokens(options, m),
      thinkingAdapterEnabled: isClaudeThinkingAdapterEnabledOption(options),
      thinkingAdapterBudgetTokensPercentage:
        getClaudeThinkingAdapterBudgetPercentage(options),
    },
    gemini: {
      thinkingAdapterEnabled: isGeminiThinkingAdapterEnabledOption(options),
      thinkingAdapterBudgetTokensPercentage:
        getGeminiThinkingAdapterBudgetPercentage(options),
      functionCallThoughtSignatureEnabled:
        isGeminiFunctionCallThoughtSignatureEnabled(options),
      supportsImagine: (m) => supportsGeminiImagineModel(options, m),
      supportsJsonSchema: (m) => supportsGeminiJsonSchema(options, m, isVertex),
      safetySetting: (cat) => getGeminiSafetySetting(options, cat),
    },
    toolLossPolicy: normalizeToolLossPolicy(
      channelOtherSettings?.tool_loss_policy,
    ),
    openRouterDialect: channelType === ChannelType.OpenRouter,
    ...(webSearch ? {webSearch} : {}),
    preserveThinkingSuffix: (m) => shouldPreserveThinkingSuffix(options, m),
    preserveEffortTail: (m) => shouldPreserveEffortTail(options, m),
  };
}
