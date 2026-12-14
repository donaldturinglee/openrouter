import {
  CONVERSION_DIAGNOSTIC_WARNING,
  ERROR_CODE_INVALID_REQUEST,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  effectiveEffort,
  emptyReasoningIntent,
  intentHasStrength,
  isPlainRecord,
  parseClaudeModelSuffix,
  parseEffort,
  parseGeminiModelSuffix,
  parseModelModifiers,
  parseOpenAIReasoningEffortFromModelSuffix,
  parseThinkingModifier,
  stateFromIntent,
  type ClaudeRequest,
  type ConversionDiagnostic,
  type GeminiChatRequest,
  type GeneralOpenAIRequest,
  type OpenAIResponsesRequest,
  type ReasoningIntent,
} from '@openrouter/relaykit';

import {
  isClaudeThinkingAdapterEnabledOption,
  isGeminiThinkingAdapterEnabledOption,
  shouldPreserveEffortTail,
  shouldPreserveThinkingSuffix,
} from '../../system_service/service/model_settings.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import type {RelayInfo} from './relay_info.js';

/** Evaluated `@` modifiers + legacy thinking suffix extracted from a model string. */
export interface EvaluatedModelControls {
  base: string;
  hasThinking: boolean;
  intent: ReasoningIntent;
  temperature?: number;
  topP?: number;
  diagnostics: ConversionDiagnostic[];
}

/** Optional `StageRequest` plugin hook (`reasoning.set`). */
export type RequestStagePluginHook = (
  info: RelayInfo,
  currentEffort: string,
) => {effort: string; override?: boolean} | null | undefined;

function clientInvalidModifierError(message: string): NewApiError {
  return new NewApiError(message, {
    statusCode: 400,
    errorCode: ERROR_CODE_INVALID_REQUEST,
    errorType: 'invalid_request_error',
    skipRetry: true,
  });
}

function parseLegacyModelSuffix(
  modelName: string,
  options: OptionCenter,
): {base: string; found: boolean; intent: ReasoningIntent} {
  if (shouldPreserveThinkingSuffix(options, modelName)) {
    return {base: modelName, found: false, intent: emptyReasoningIntent()};
  }

  if (isClaudeThinkingAdapterEnabledOption(options)) {
    const claudeRes = parseClaudeModelSuffix(modelName, true);
    if (claudeRes.error) {
      throw clientInvalidModifierError(claudeRes.error);
    }
    if (claudeRes.found) {
      return {
        base: claudeRes.base,
        found: true,
        intent: claudeRes.intent,
      };
    }
  }

  if (isGeminiThinkingAdapterEnabledOption(options)) {
    const geminiRes = parseGeminiModelSuffix(modelName, true);
    if (geminiRes.error) {
      throw clientInvalidModifierError(geminiRes.error);
    }
    if (geminiRes.found) {
      return {
        base: geminiRes.base,
        found: true,
        intent: geminiRes.intent,
      };
    }
  }

  const oaiRes = parseOpenAIReasoningEffortFromModelSuffix(modelName, (m) =>
    shouldPreserveEffortTail(options, m),
  );
  if (oaiRes.effort !== '') {
    return {
      base: oaiRes.baseModel,
      found: true,
      intent: {
        mode: oaiRes.effort === 'none' ? 'disabled' : 'enabled',
        effort: oaiRes.effort,
        includeThoughts: oaiRes.effort === 'none' ? undefined : true,
        source: 'suffix',
      },
    };
  }

  return {base: modelName, found: false, intent: emptyReasoningIntent()};
}

/**
 * Parses and validates trailing `@` modifiers (`@thinking`, `@effort`, `@temperature`, `@topp`)
 * and legacy thinking suffixes on `modelName` (`relay/helper/reasoning_suffix.go`).
 */
export function evaluateModelModifiers(
  modelName: string,
  options: OptionCenter,
): EvaluatedModelControls {
  const diagnostics: ConversionDiagnostic[] = [];
  if (shouldPreserveThinkingSuffix(options, modelName)) {
    return {
      base: modelName,
      hasThinking: false,
      intent: emptyReasoningIntent(),
      diagnostics,
    };
  }

  const spec = parseModelModifiers(modelName);
  const rightmostByKey = new Map<string, {value: string; pos: number}>();
  const seenKeys = new Set<string>();

  for (let i = 0; i < spec.modifiers.length; i += 1) {
    const mod = spec.modifiers[i]!;
    if (
      mod.key !== 'thinking' &&
      mod.key !== 'effort' &&
      mod.key !== 'temperature' &&
      mod.key !== 'topp'
    ) {
      throw clientInvalidModifierError(
        `unsupported model modifier "@${mod.key}:${mod.value}" on model "${modelName}" (add to global.thinking_model_blacklist to preserve literal "@key:value" suffixes)`,
      );
    }
    if (seenKeys.has(mod.key)) {
      diagnostics.push({
        code: 'duplicate_model_modifier',
        path: 'model',
        message: `duplicate @${mod.key} modifier on model "${modelName}"; rightmost value wins`,
        severity: CONVERSION_DIAGNOSTIC_WARNING,
      });
    }
    seenKeys.add(mod.key);
    rightmostByKey.set(mod.key, {value: mod.value, pos: i});
  }

  let hasExplicitThinking = false;
  let intent = emptyReasoningIntent();
  let temperature: number | undefined;
  let topP: number | undefined;

  const orderedRightmost = [...rightmostByKey.entries()].sort(
    (a, b) => a[1].pos - b[1].pos,
  );

  for (const [key, {value}] of orderedRightmost) {
    if (key === 'thinking') {
      const parsed = parseThinkingModifier(value);
      if (!parsed.ok) {
        throw clientInvalidModifierError(
          `invalid @thinking modifier "${value}" on model "${modelName}" (expected on/adaptive/off or integer budget >= -1)`,
        );
      }
      hasExplicitThinking = true;
      if (parsed.intent.mode === 'disabled') {
        intent = {
          mode: 'disabled',
          effort: 'none',
          budgetTokens: parsed.intent.budgetTokens,
          budgetSource: parsed.intent.budgetSource,
          source: 'suffix',
        };
      } else {
        intent = {
          ...intent,
          mode: parsed.intent.mode,
          ...(intent.effort === 'none' ? {effort: ''} : {}),
          ...(parsed.intent.budgetTokens !== undefined
            ? {
                budgetTokens: parsed.intent.budgetTokens,
                budgetSource: 'suffix',
              }
            : {}),
          source: 'suffix',
        };
      }
    } else if (key === 'effort') {
      const parsed = parseEffort(value);
      if (!parsed.ok || parsed.effort === '') {
        throw clientInvalidModifierError(
          `invalid @effort modifier "${value}" on model "${modelName}" (expected none/minimal/low/medium/high/xhigh/max)`,
        );
      }
      hasExplicitThinking = true;
      if (parsed.effort === 'none') {
        intent = {
          mode: 'disabled',
          effort: 'none',
          source: 'suffix',
        };
      } else {
        intent = {
          ...intent,
          mode:
            intent.mode === '' || intent.mode === 'disabled'
              ? 'enabled'
              : intent.mode,
          effort: parsed.effort,
          budgetTokens: undefined,
          budgetSource: undefined,
          source: 'suffix',
        };
      }
    } else if (key === 'temperature') {
      const trimmed = value.trim();
      const num = Number(trimmed);
      if (trimmed === '' || !Number.isFinite(num)) {
        throw clientInvalidModifierError(
          `invalid @temperature modifier "${value}" on model "${modelName}"`,
        );
      }
      temperature = num;
    } else if (key === 'topp') {
      const trimmed = value.trim();
      const num = Number(trimmed);
      if (trimmed === '' || !Number.isFinite(num)) {
        throw clientInvalidModifierError(
          `invalid @topp modifier "${value}" on model "${modelName}"`,
        );
      }
      topP = num;
    }
  }

  const legacy = parseLegacyModelSuffix(spec.base, options);
  const finalBase = legacy.base;
  const finalIntent = hasExplicitThinking
    ? intent
    : legacy.found
      ? legacy.intent
      : emptyReasoningIntent();
  const hasThinking = hasExplicitThinking || legacy.found;

  return {
    base: finalBase,
    hasThinking,
    intent: finalIntent,
    temperature,
    topP,
    diagnostics,
  };
}

/**
 * Safely resolves the unsuffixed base model name for channel routing, `model_mapping` fallback,
 * and pricing lookup (`BaseModelName`).
 */
export function resolveBaseModelName(
  modelName: string,
  options: OptionCenter,
): string {
  try {
    return evaluateModelModifiers(modelName, options).base;
  } catch {
    return parseModelModifiers(modelName).base;
  }
}

/**
 * Generates specificity-ordered canonical billing model candidates from `originModelName`
 * (`CanonicalBillingModelNames`), ignoring `@temperature` and `@topp`.
 */
export function canonicalBillingModelNames(
  originModelName: string,
  options: OptionCenter,
): string[] {
  const candidates: string[] = [originModelName];
  try {
    const evalRes = evaluateModelModifiers(originModelName, options);
    if (evalRes.hasThinking) {
      const eff = effectiveEffort(evalRes.intent);
      if (evalRes.intent.mode === 'disabled' || eff === 'none') {
        candidates.push(`${evalRes.base}@thinking:off`);
      } else {
        if (eff !== '') {
          candidates.push(`${evalRes.base}@effort:${eff}@thinking:on`);
        }
        candidates.push(`${evalRes.base}@thinking:on`);
      }
    }
    if (evalRes.base !== originModelName) {
      candidates.push(evalRes.base);
    }
  } catch {
    // Keep original name on invalid modifier; request pipeline will surface 400
  }
  return [...new Set(candidates)];
}

/**
 * Applies origin & mapped model `@` modifiers and legacy suffixes to `info` and `request`
 * (`helper.ApplyReasoningModelSuffix`), overlaying mapped-model dimensions onto origin-model dimensions.
 */
export function applyReasoningModelSuffix(
  info: RelayInfo,
  request: Record<string, unknown>,
  options: OptionCenter,
  requestPluginHook?: RequestStagePluginHook,
): ConversionDiagnostic[] {
  const originEval = evaluateModelModifiers(info.originModelName, options);
  const currentUpstream = info.getUpstreamModelName();
  const upstreamEval =
    info.channelMeta?.isModelMapped && currentUpstream !== info.originModelName
      ? evaluateModelModifiers(currentUpstream, options)
      : originEval;

  const diagnostics: ConversionDiagnostic[] = [
    ...originEval.diagnostics,
    ...(upstreamEval !== originEval ? upstreamEval.diagnostics : []),
  ];

  // Set unsuffixed upstream model name on ChannelMeta & request DTO
  if (info.channelMeta) {
    info.channelMeta.upstreamModelName = upstreamEval.base;
  }
  if ('model' in request || info.relayFormat !== RELAY_FORMAT_GEMINI) {
    request.model = upstreamEval.base;
  }

  let selectedHasThinking = originEval.hasThinking;
  let selectedIntent = originEval.intent;
  if (upstreamEval !== originEval && upstreamEval.hasThinking) {
    if (
      originEval.hasThinking &&
      (originEval.intent.mode !== upstreamEval.intent.mode ||
        originEval.intent.effort !== upstreamEval.intent.effort ||
        originEval.intent.budgetTokens !== upstreamEval.intent.budgetTokens)
    ) {
      diagnostics.push({
        code: 'mapped_model_modifier_override',
        path: 'model',
        message:
          'mapped model modifier overrode origin model thinking configuration',
        severity: CONVERSION_DIAGNOSTIC_WARNING,
      });
    }
    selectedHasThinking = true;
    selectedIntent = upstreamEval.intent;
  }

  const selectedTemp =
    upstreamEval !== originEval && upstreamEval.temperature !== undefined
      ? upstreamEval.temperature
      : originEval.temperature;
  const selectedTopP =
    upstreamEval !== originEval && upstreamEval.topP !== undefined
      ? upstreamEval.topP
      : originEval.topP;

  // StageRequest plugin hook (`reasoning.set`)
  const currentEff = selectedHasThinking ? effectiveEffort(selectedIntent) : '';
  if (requestPluginHook) {
    const pluginRes = requestPluginHook(info, currentEff);
    if (
      pluginRes &&
      pluginRes.effort &&
      (currentEff === '' || pluginRes.override === true)
    ) {
      const parsed = parseEffort(pluginRes.effort);
      if (parsed.ok && parsed.effort !== '') {
        selectedHasThinking = true;
        selectedIntent = {
          mode: parsed.effort === 'none' ? 'disabled' : 'enabled',
          effort: parsed.effort,
          source: 'suffix',
        };
      }
    }
  }

  // Apply temperature & top_p controls
  if (info.relayFormat === RELAY_FORMAT_GEMINI) {
    const gemReq = request as unknown as GeminiChatRequest;
    if (selectedTemp !== undefined || selectedTopP !== undefined) {
      gemReq.generationConfig = gemReq.generationConfig ?? {};
      if (selectedTemp !== undefined) {
        gemReq.generationConfig.temperature = selectedTemp;
      }
      if (selectedTopP !== undefined) {
        gemReq.generationConfig.topP = selectedTopP;
      }
    }
  } else {
    if (selectedTemp !== undefined) {
      request.temperature = selectedTemp;
    }
    if (selectedTopP !== undefined) {
      request.top_p = selectedTopP;
    }
  }

  // Apply thinking / effort controls
  if (selectedHasThinking && intentHasStrength(selectedIntent)) {
    const eff = effectiveEffort(selectedIntent);
    const state = stateFromIntent(selectedIntent);
    info.setReasoningEffort(eff);
    info.reasoningConversion = state;

    if (info.relayFormat === RELAY_FORMAT_OPENAI) {
      const chatReq = request as unknown as GeneralOpenAIRequest;
      chatReq.reasoningConversion = state;
      if (
        selectedIntent.budgetTokens !== undefined &&
        selectedIntent.budgetTokens > 0
      ) {
        chatReq.reasoning = {
          ...(isPlainRecord(chatReq.reasoning) ? chatReq.reasoning : {}),
          enabled: true,
          max_tokens: selectedIntent.budgetTokens,
        };
        delete chatReq.reasoning_effort;
      } else if (eff !== '') {
        chatReq.reasoning_effort = eff;
        if (isPlainRecord(chatReq.reasoning)) {
          delete chatReq.reasoning.enabled;
          delete chatReq.reasoning.effort;
          delete chatReq.reasoning.max_tokens;
          if (Object.keys(chatReq.reasoning).length === 0) {
            delete chatReq.reasoning;
          }
        }
      }
    } else if (info.relayFormat === RELAY_FORMAT_OPENAI_RESPONSES) {
      const respReq = request as unknown as OpenAIResponsesRequest;
      respReq.reasoningConversion = state;
      if (eff !== '') {
        respReq.reasoning = {
          ...(isPlainRecord(respReq.reasoning) ? respReq.reasoning : {}),
          effort: eff,
        };
      }
    } else if (info.relayFormat === RELAY_FORMAT_CLAUDE) {
      const claudeReq = request as unknown as ClaudeRequest;
      claudeReq.reasoningConversion = state;
      delete claudeReq.thinking;
      if (isPlainRecord(claudeReq.output_config)) {
        const copyCfg = {...claudeReq.output_config};
        delete copyCfg.effort;
        claudeReq.output_config =
          Object.keys(copyCfg).length > 0 ? copyCfg : undefined;
      }
    } else if (info.relayFormat === RELAY_FORMAT_GEMINI) {
      const gemReq = request as unknown as GeminiChatRequest;
      gemReq.reasoningConversion = state;
      if (gemReq.generationConfig) {
        delete gemReq.generationConfig.thinkingConfig;
      }
    }
  }

  return diagnostics;
}
