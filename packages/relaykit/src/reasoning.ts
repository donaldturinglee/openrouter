import {
  isClaudeThinkingAdapterEnabled,
  resolveClaudeDefaultMaxTokens,
  type ConvOptions,
} from './convmeta.js';
import type {GeneralOpenAIRequest, ReasoningConversionState} from './dto.js';
import type {ClaudeRequest} from './dto_claude.js';
import type {GeminiChatRequest, GeminiThinkingConfig} from './dto_gemini.js';
import type {OpenAIResponsesRequest} from './dto_responses.js';
import {
  CONVERSION_DIAGNOSTIC_WARNING,
  type ConversionDiagnostic,
} from './types.js';
import {isPlainRecord} from './util.js';

/** Canonical reasoning effort values (`new-api/relaykit/relayconvert/reasoning`). */
export type ReasoningEffort =
  '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Canonical reasoning mode values. */
export type ReasoningMode = '' | 'enabled' | 'adaptive' | 'disabled';

/** Origin source of a `ReasoningIntent`. */
export type ReasoningSource = '' | 'explicit' | 'suffix' | 'state';

/** Protocol-neutral reasoning intent normalized across explicit fields, `@` modifiers, and legacy suffixes. */
export interface ReasoningIntent {
  mode: ReasoningMode;
  effort: ReasoningEffort;
  budgetTokens?: number;
  budgetSource?: ReasoningSource;
  includeThoughts?: boolean;
  source?: ReasoningSource;
}

/** Single `@key:value` segment parsed from the tail of a model name. */
export interface ModelModifier {
  readonly key: string;
  readonly value: string;
}

/** Result of parsing trailing `@key:value` model modifiers (`ParseModelModifiers`). */
export interface ModelModifierSpec {
  readonly base: string;
  readonly modifiers: ModelModifier[];
}

/** Valid effort suffixes ordered longest-first to avoid partial tail matches. */
export const EFFORT_SUFFIXES = [
  'minimal',
  'medium',
  'xhigh',
  'high',
  'none',
  'max',
  'low',
] as const;

/** OpenAI GPT / o-series legacy effort suffixes. */
export const OPENAI_EFFORT_SUFFIXES = EFFORT_SUFFIXES;

/** DeepSeek V4 / Flash thinking suffixes (`-none`, `-low`, `-max`). */
export const DEEPSEEK_V4_EFFORT_SUFFIXES = ['none', 'low', 'max'] as const;

const MODIFIER_KEY_REGEX = /^[A-Za-z][A-Za-z0-9_-]*$/;
const VALID_EFFORTS = new Set<string>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function warnDiag(
  code: string,
  path: string,
  message: string,
): ConversionDiagnostic {
  return {
    code,
    path,
    message,
    severity: CONVERSION_DIAGNOSTIC_WARNING,
  };
}

/** Creates an empty `ReasoningIntent`. */
export function emptyReasoningIntent(): ReasoningIntent {
  return {mode: '', effort: ''};
}

/** Returns true when `intent` specifies any reasoning mode, effort, or token budget. */
export function intentHasStrength(
  intent: ReasoningIntent | null | undefined,
): boolean {
  if (!intent) {
    return false;
  }
  return (
    intent.mode !== '' ||
    intent.effort !== '' ||
    intent.budgetTokens !== undefined
  );
}

/** Parses and validates a reasoning effort string (`reasoning.ParseEffort`). */
export function parseEffort(raw: string | undefined): {
  effort: ReasoningEffort;
  ok: boolean;
} {
  if (raw === undefined) {
    return {effort: '', ok: true};
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') {
    return {effort: '', ok: true};
  }
  if (!VALID_EFFORTS.has(trimmed)) {
    return {effort: '', ok: false};
  }
  return {effort: trimmed as ReasoningEffort, ok: true};
}

/** Maps a numeric thinking token budget to a discrete `ReasoningEffort` (`EffortFromBudget`). */
export function effortFromBudget(budget: number): ReasoningEffort {
  if (budget === 0) {
    return 'none';
  }
  if (budget < 0) {
    return 'high';
  }
  if (budget <= 1024) {
    return 'low';
  }
  if (budget <= 8192) {
    return 'medium';
  }
  return 'high';
}

/** Computes the effective discrete `ReasoningEffort` for an intent (`EffectiveEffort`). */
export function effectiveEffort(intent: ReasoningIntent): ReasoningEffort {
  if (intent.mode === 'disabled' || intent.effort === 'none') {
    return 'none';
  }
  if (intent.effort !== '') {
    return intent.effort;
  }
  if (intent.budgetTokens !== undefined) {
    return effortFromBudget(intent.budgetTokens);
  }
  if (intent.mode === 'enabled' || intent.mode === 'adaptive') {
    return 'high';
  }
  return '';
}

/** Converts a normalized `ReasoningIntent` into a `ReasoningConversionState`. */
export function stateFromIntent(
  intent: ReasoningIntent | undefined,
): ReasoningConversionState | undefined {
  if (
    !intent ||
    (!intentHasStrength(intent) && intent.includeThoughts === undefined)
  ) {
    return undefined;
  }
  const eff = effectiveEffort(intent);
  const enabled =
    intent.mode === 'disabled' || eff === 'none'
      ? false
      : intent.mode === 'enabled' ||
          intent.mode === 'adaptive' ||
          eff !== '' ||
          (intent.budgetTokens !== undefined && intent.budgetTokens !== 0)
        ? true
        : undefined;
  return {
    mode: intent.mode || undefined,
    effort: eff || undefined,
    budgetTokens: intent.budgetTokens,
    includeThoughts: intent.includeThoughts,
    enabled,
    exclude:
      intent.includeThoughts === undefined
        ? undefined
        : !intent.includeThoughts,
  };
}

/** Restores a `ReasoningIntent` from a `ReasoningConversionState`. */
export function intentFromState(
  state: ReasoningConversionState | undefined,
): ReasoningIntent {
  if (!state) {
    return emptyReasoningIntent();
  }
  let mode: ReasoningMode = '';
  if (
    state.mode === 'enabled' ||
    state.mode === 'adaptive' ||
    state.mode === 'disabled'
  ) {
    mode = state.mode;
  } else if (state.enabled === false) {
    mode = 'disabled';
  } else if (state.enabled === true) {
    mode = 'enabled';
  }
  const parsedEff = parseEffort(state.effort);
  const includeThoughts =
    state.includeThoughts !== undefined
      ? state.includeThoughts
      : state.exclude !== undefined
        ? !state.exclude
        : undefined;
  return normalizeReasoningIntent({
    mode,
    effort: parsedEff.ok ? parsedEff.effort : '',
    budgetTokens: state.budgetTokens,
    includeThoughts,
    source: 'state',
  }).intent;
}

/** Normalizes budget/mode/effort conflicts on a `ReasoningIntent` (`normalizeIntent`). */
export function normalizeReasoningIntent(raw: ReasoningIntent): {
  intent: ReasoningIntent;
  diagnostics: ConversionDiagnostic[];
} {
  const diagnostics: ConversionDiagnostic[] = [];
  const intent: ReasoningIntent = {...raw};

  if (intent.budgetTokens !== undefined && intent.budgetTokens < -1) {
    intent.budgetTokens = -1;
    diagnostics.push(
      warnDiag(
        'reasoning_budget_adjusted',
        'thinking.budget_tokens',
        'negative reasoning budget clamped to -1 dynamic budget',
      ),
    );
  }

  if (intent.budgetTokens === 0) {
    if (
      intent.mode === 'enabled' ||
      intent.mode === 'adaptive' ||
      (intent.effort !== '' && intent.effort !== 'none')
    ) {
      diagnostics.push(
        warnDiag(
          'explicit_fields_conflict',
          'thinking.budget_tokens',
          'budget_tokens=0 disables reasoning and overrides enabling mode or effort',
        ),
      );
    }
    intent.mode = 'disabled';
    intent.effort = 'none';
  } else if (intent.budgetTokens !== undefined) {
    if (intent.mode === 'disabled' || intent.effort === 'none') {
      diagnostics.push(
        warnDiag(
          'explicit_fields_conflict',
          'thinking.budget_tokens',
          'non-zero budget_tokens enables reasoning',
        ),
      );
      intent.mode = 'enabled';
      intent.effort = '';
    } else if (intent.mode === '') {
      intent.mode = 'enabled';
    }
  } else if (intent.effort === 'none') {
    if (intent.mode === 'enabled' || intent.mode === 'adaptive') {
      diagnostics.push(
        warnDiag(
          'explicit_fields_conflict',
          'reasoning_effort',
          'effort=none disables reasoning',
        ),
      );
    }
    intent.mode = 'disabled';
  } else if (intent.effort !== '' && intent.mode === '') {
    intent.mode = 'enabled';
  }

  return {intent, diagnostics};
}

/**
 * Strips a contiguous trailing chain of `@key:value` modifiers from `modelName`
 * while keeping non-modifier `@` segments (such as Vertex `@20241022`) intact (`ParseModelModifiers`).
 */
export function parseModelModifiers(modelName: string): ModelModifierSpec {
  const parsedSegments: ModelModifier[] = [];
  let cursor = modelName;

  while (true) {
    const atIdx = cursor.lastIndexOf('@');
    if (atIdx <= 0) {
      break;
    }
    const tail = cursor.slice(atIdx + 1);
    const colonIdx = tail.indexOf(':');
    if (colonIdx <= 0) {
      break;
    }
    const rawKey = tail.slice(0, colonIdx);
    if (!MODIFIER_KEY_REGEX.test(rawKey)) {
      break;
    }
    const rawVal = tail.slice(colonIdx + 1);
    parsedSegments.unshift({
      key: rawKey.toLowerCase(),
      value: rawVal,
    });
    cursor = cursor.slice(0, atIdx);
  }

  if (cursor === '' || parsedSegments.length === 0) {
    return {base: modelName, modifiers: []};
  }
  return {base: cursor, modifiers: parsedSegments};
}

/** Parses `@thinking:<on|adaptive|off|int>` into a `ReasoningIntent` (`ParseThinkingModifier`). */
export function parseThinkingModifier(rawValue: string): {
  intent: ReasoningIntent;
  ok: boolean;
} {
  const trimmed = rawValue.trim().toLowerCase();
  if (trimmed === 'on') {
    return {
      intent: {mode: 'enabled', effort: '', source: 'suffix'},
      ok: true,
    };
  }
  if (trimmed === 'adaptive') {
    return {
      intent: {mode: 'adaptive', effort: '', source: 'suffix'},
      ok: true,
    };
  }
  if (trimmed === 'off') {
    return {
      intent: {mode: 'disabled', effort: 'none', source: 'suffix'},
      ok: true,
    };
  }
  if (/^-?\d+$/.test(trimmed)) {
    const budget = Number(trimmed);
    if (!Number.isSafeInteger(budget) || budget < -1) {
      return {intent: emptyReasoningIntent(), ok: false};
    }
    if (budget === 0) {
      return {
        intent: {
          mode: 'disabled',
          effort: 'none',
          budgetTokens: 0,
          budgetSource: 'suffix',
          source: 'suffix',
        },
        ok: true,
      };
    }
    return {
      intent: {
        mode: 'enabled',
        effort: '',
        budgetTokens: budget,
        budgetSource: 'suffix',
        source: 'suffix',
      },
      ok: true,
    };
  }
  return {intent: emptyReasoningIntent(), ok: false};
}

function splitNamespace(modelName: string): {prefix: string; bare: string} {
  const idx = modelName.lastIndexOf('/');
  if (idx >= 0) {
    return {
      prefix: modelName.slice(0, idx + 1),
      bare: modelName.slice(idx + 1),
    };
  }
  return {prefix: '', bare: modelName};
}

function parseFamilyThinkingSuffix(
  modelName: string,
  familyPrefix: 'claude-' | 'gemini-',
  allowAlias: boolean,
): {
  base: string;
  intent: ReasoningIntent;
  found: boolean;
  error?: string;
} {
  if (!allowAlias) {
    return {base: modelName, intent: emptyReasoningIntent(), found: false};
  }
  const {prefix, bare} = splitNamespace(modelName);
  const validBaseRe =
    familyPrefix === 'claude-'
      ? /^claude-[a-z0-9][a-z0-9._-]*$/i
      : /^gemini-[a-z0-9][a-z0-9._-]*$/i;

  if (!bare.toLowerCase().startsWith(familyPrefix)) {
    return {base: modelName, intent: emptyReasoningIntent(), found: false};
  }

  const lowerBare = bare.toLowerCase();
  const thinkingBudgetMarker = '-thinking-';
  const markerIdx = lowerBare.lastIndexOf(thinkingBudgetMarker);
  if (markerIdx > 0) {
    const candidateBase = bare.slice(0, markerIdx);
    const budgetPart = bare.slice(markerIdx + thinkingBudgetMarker.length);
    if (validBaseRe.test(candidateBase)) {
      if (!/^-?\d+$/.test(budgetPart)) {
        return {
          base: modelName,
          intent: emptyReasoningIntent(),
          found: false,
          error: `invalid thinking budget suffix "${budgetPart}" in model "${modelName}"`,
        };
      }
      const budget = Number(budgetPart);
      if (!Number.isSafeInteger(budget) || budget < -1) {
        return {
          base: modelName,
          intent: emptyReasoningIntent(),
          found: false,
          error: `invalid thinking budget suffix "${budgetPart}" in model "${modelName}"`,
        };
      }
      const norm = normalizeReasoningIntent({
        mode: budget === 0 ? 'disabled' : 'enabled',
        effort: budget === 0 ? 'none' : '',
        budgetTokens: budget,
        budgetSource: 'suffix',
        includeThoughts: budget !== 0 ? true : undefined,
        source: 'suffix',
      });
      return {
        base: `${prefix}${candidateBase}`,
        intent: norm.intent,
        found: true,
      };
    }
  }

  if (lowerBare.endsWith('-nothinking')) {
    const candidateBase = bare.slice(0, -'-nothinking'.length);
    if (validBaseRe.test(candidateBase)) {
      return {
        base: `${prefix}${candidateBase}`,
        intent: {mode: 'disabled', effort: 'none', source: 'suffix'},
        found: true,
      };
    }
  }

  if (lowerBare.endsWith('-thinking')) {
    const candidateBase = bare.slice(0, -'-thinking'.length);
    if (validBaseRe.test(candidateBase)) {
      return {
        base: `${prefix}${candidateBase}`,
        intent: {
          mode: 'enabled',
          effort: '',
          includeThoughts: true,
          source: 'suffix',
        },
        found: true,
      };
    }
  }

  for (const eff of EFFORT_SUFFIXES) {
    const suffix = `-${eff}`;
    if (lowerBare.endsWith(suffix)) {
      const candidateBase = bare.slice(0, -suffix.length);
      if (validBaseRe.test(candidateBase)) {
        return {
          base: `${prefix}${candidateBase}`,
          intent: {
            mode: eff === 'none' ? 'disabled' : 'enabled',
            effort: eff,
            includeThoughts: eff === 'none' ? undefined : true,
            source: 'suffix',
          },
          found: true,
        };
      }
    }
  }

  return {base: modelName, intent: emptyReasoningIntent(), found: false};
}

/** Parses legacy Claude thinking/effort model suffixes (`ParseClaudeModelSuffix`). */
export function parseClaudeModelSuffix(
  modelName: string,
  allowSuffixAlias = true,
): {
  base: string;
  intent: ReasoningIntent;
  found: boolean;
  error?: string;
} {
  return parseFamilyThinkingSuffix(modelName, 'claude-', allowSuffixAlias);
}

/** Parses legacy Gemini thinking/effort model suffixes (`ParseGeminiModelSuffix`). */
export function parseGeminiModelSuffix(
  modelName: string,
  allowSuffixAlias = false,
): {
  base: string;
  intent: ReasoningIntent;
  found: boolean;
  error?: string;
} {
  return parseFamilyThinkingSuffix(modelName, 'gemini-', allowSuffixAlias);
}

/** Strips legacy Gemini thinking suffixes and returns the base model name. */
export function trimGeminiThinkingSuffix(modelName: string): string {
  return parseGeminiModelSuffix(modelName, true).base;
}

/**
 * Parses OpenAI GPT / o-series trailing effort suffixes (`ParseOpenAIReasoningEffortFromModelSuffix`),
 * honoring `preserveEffortTail` so real model IDs like `gpt-5.1-codex-max` remain untouched.
 */
export function parseOpenAIReasoningEffortFromModelSuffix(
  modelName: string,
  preserveEffortTail?: (model: string) => boolean,
): {effort: ReasoningEffort; baseModel: string} {
  const trimmed = modelName.trim();
  if (trimmed === '' || preserveEffortTail?.(trimmed)) {
    return {effort: '', baseModel: modelName};
  }
  const {prefix, bare} = splitNamespace(trimmed);
  if (preserveEffortTail?.(bare)) {
    return {effort: '', baseModel: modelName};
  }
  const lowerBare = bare.toLowerCase();
  const oaiBaseRe = /^(gpt-[a-z0-9][a-z0-9._-]*|o[1-9][a-z0-9._-]*)$/i;
  for (const eff of OPENAI_EFFORT_SUFFIXES) {
    const suffix = `-${eff}`;
    if (lowerBare.endsWith(suffix)) {
      const candidateBase = bare.slice(0, -suffix.length);
      if (oaiBaseRe.test(candidateBase)) {
        return {
          effort: eff,
          baseModel: `${prefix}${candidateBase}`,
        };
      }
    }
  }
  return {effort: '', baseModel: modelName};
}

/** Parses DeepSeek V4 / Flash `-none`, `-low`, `-max` thinking suffixes (`ParseDeepSeekV4ThinkingSuffix`). */
export function parseDeepSeekV4ThinkingSuffix(modelName: string): {
  found: boolean;
  baseModel: string;
  thinkingType: 'enabled' | 'disabled' | '';
  effort: 'none' | 'low' | 'max' | '';
} {
  const {prefix, bare} = splitNamespace(modelName.trim());
  const lowerBare = bare.toLowerCase();
  for (const eff of DEEPSEEK_V4_EFFORT_SUFFIXES) {
    const suffix = `-${eff}`;
    if (lowerBare.endsWith(suffix)) {
      const candidateBase = bare.slice(0, -suffix.length);
      const lowerCand = candidateBase.toLowerCase();
      if (
        lowerCand === 'deepseek-flash' ||
        lowerCand.startsWith('deepseek-v4')
      ) {
        return {
          found: true,
          baseModel: `${prefix}${candidateBase}`,
          thinkingType: eff === 'none' ? 'disabled' : 'enabled',
          effort: eff,
        };
      }
    }
  }
  return {found: false, baseModel: modelName, thinkingType: '', effort: ''};
}

/** Merges an explicit request intent with a suffix/modifier intent (`MergeExplicitAndSuffix`). */
export function mergeExplicitAndSuffix(
  explicit: ReasoningIntent,
  suffix: ReasoningIntent,
): {intent: ReasoningIntent; diagnostics: ConversionDiagnostic[]} {
  if (!intentHasStrength(suffix)) {
    return {intent: explicit, diagnostics: []};
  }
  const diagnostics: ConversionDiagnostic[] = [];
  if (
    intentHasStrength(explicit) &&
    (explicit.mode !== suffix.mode ||
      explicit.effort !== suffix.effort ||
      explicit.budgetTokens !== suffix.budgetTokens)
  ) {
    diagnostics.push(
      warnDiag(
        'suffix_overrode_request',
        'model',
        'model suffix overrides explicit request reasoning configuration',
      ),
    );
  }
  return {
    intent: {
      ...suffix,
      includeThoughts: suffix.includeThoughts ?? explicit.includeThoughts,
    },
    diagnostics,
  };
}

/** Extracts `ReasoningIntent` from `GeneralOpenAIRequest` (`reasoning.FromOpenAIChat`). */
export function fromOpenAIChat(
  req: GeneralOpenAIRequest,
  fallbackState?: ReasoningConversionState,
): {intent: ReasoningIntent; diagnostics: ConversionDiagnostic[]} {
  const diagnostics: ConversionDiagnostic[] = [];
  let intent = emptyReasoningIntent();

  if (
    typeof req.reasoning_effort === 'string' &&
    req.reasoning_effort.trim() !== ''
  ) {
    const parsed = parseEffort(req.reasoning_effort);
    if (!parsed.ok) {
      throw new Error(`unsupported reasoning_effort "${req.reasoning_effort}"`);
    }
    intent.effort = parsed.effort;
    intent.mode = parsed.effort === 'none' ? 'disabled' : 'enabled';
    intent.source = 'explicit';
  }

  if (isPlainRecord(req.reasoning)) {
    const rObj = req.reasoning;
    if (typeof rObj.exclude === 'boolean') {
      intent.includeThoughts = !rObj.exclude;
    }
    if (typeof rObj.enabled === 'boolean') {
      intent.mode = rObj.enabled ? 'enabled' : 'disabled';
      if (!rObj.enabled && intent.effort === '') {
        intent.effort = 'none';
      }
      intent.source = 'explicit';
    }
    if (typeof rObj.effort === 'string' && rObj.effort.trim() !== '') {
      const parsed = parseEffort(rObj.effort);
      if (!parsed.ok) {
        throw new Error(`unsupported reasoning.effort "${rObj.effort}"`);
      }
      if (intent.effort === '') {
        intent.effort = parsed.effort;
      }
      intent.source = 'explicit';
    }
    if (
      typeof rObj.max_tokens === 'number' &&
      Number.isFinite(rObj.max_tokens)
    ) {
      intent.budgetTokens = Math.trunc(rObj.max_tokens);
      intent.budgetSource = 'explicit';
      intent.source = 'explicit';
    }
  }

  const normalized = normalizeReasoningIntent(intent);
  diagnostics.push(...normalized.diagnostics);
  intent = normalized.intent;

  const state =
    (req.reasoningConversion as ReasoningConversionState | undefined) ??
    fallbackState;
  if (!intentHasStrength(intent) && state) {
    intent = intentFromState(state);
  }
  return {intent, diagnostics};
}

/** Extracts `ReasoningIntent` from `OpenAIResponsesRequest` (`reasoning.FromOpenAIResponses`). */
export function fromOpenAIResponses(
  req: OpenAIResponsesRequest,
  fallbackState?: ReasoningConversionState,
): {intent: ReasoningIntent; diagnostics: ConversionDiagnostic[]} {
  const diagnostics: ConversionDiagnostic[] = [];
  let intent = emptyReasoningIntent();

  if (isPlainRecord(req.reasoning)) {
    const rObj = req.reasoning;
    if (typeof rObj.effort === 'string' && rObj.effort.trim() !== '') {
      const parsed = parseEffort(rObj.effort);
      if (!parsed.ok) {
        throw new Error(`unsupported reasoning.effort "${rObj.effort}"`);
      }
      intent.effort = parsed.effort;
      intent.mode = parsed.effort === 'none' ? 'disabled' : 'enabled';
      intent.source = 'explicit';
    }
    if (typeof rObj.summary === 'string') {
      const sum = rObj.summary.trim().toLowerCase();
      if (sum === 'none') {
        intent.includeThoughts = false;
      } else if (sum !== '') {
        intent.includeThoughts = true;
      }
    }
  }

  const normalized = normalizeReasoningIntent(intent);
  diagnostics.push(...normalized.diagnostics);
  intent = normalized.intent;

  const state = req.reasoningConversion ?? fallbackState;
  if (!intentHasStrength(intent) && state) {
    intent = intentFromState(state);
  }
  return {intent, diagnostics};
}

/** Extracts `ReasoningIntent` from `ClaudeRequest` (`reasoning.FromClaude`). */
export function fromClaude(
  req: ClaudeRequest,
  fallbackState?: ReasoningConversionState,
): {intent: ReasoningIntent; diagnostics: ConversionDiagnostic[]} {
  const diagnostics: ConversionDiagnostic[] = [];
  let intent = emptyReasoningIntent();

  if (isPlainRecord(req.thinking)) {
    const tType =
      typeof req.thinking.type === 'string'
        ? req.thinking.type.trim().toLowerCase()
        : '';
    if (tType === 'disabled') {
      intent.mode = 'disabled';
      intent.effort = 'none';
      intent.source = 'explicit';
    } else if (tType === 'adaptive') {
      intent.mode = 'adaptive';
      intent.source = 'explicit';
    } else if (tType === 'enabled') {
      intent.mode = 'enabled';
      intent.source = 'explicit';
    } else if (tType !== '') {
      intent.mode = 'enabled';
      intent.source = 'explicit';
      diagnostics.push(
        warnDiag(
          'claude_thinking_type_coerced',
          'thinking.type',
          `coerced Claude thinking.type "${tType}" to enabled`,
        ),
      );
    }
    if (
      typeof req.thinking.budget_tokens === 'number' &&
      Number.isFinite(req.thinking.budget_tokens)
    ) {
      intent.budgetTokens = Math.trunc(req.thinking.budget_tokens);
      intent.budgetSource = 'explicit';
      intent.source = 'explicit';
    }
    if (typeof req.thinking.display === 'string') {
      const disp = req.thinking.display.trim().toLowerCase();
      if (disp === 'omitted') {
        intent.includeThoughts = false;
      } else if (disp === 'summarized') {
        intent.includeThoughts = true;
      }
    }
  }

  if (
    isPlainRecord(req.output_config) &&
    typeof req.output_config.effort === 'string'
  ) {
    const parsed = parseEffort(req.output_config.effort);
    if (!parsed.ok) {
      throw new Error(
        `unsupported output_config.effort "${req.output_config.effort}"`,
      );
    }
    if (parsed.effort !== '') {
      intent.effort = parsed.effort;
      if (intent.mode === '') {
        intent.mode = parsed.effort === 'none' ? 'disabled' : 'adaptive';
      }
      intent.source = 'explicit';
    }
  }

  const normalized = normalizeReasoningIntent(intent);
  diagnostics.push(...normalized.diagnostics);
  intent = normalized.intent;

  const state = req.reasoningConversion ?? fallbackState;
  if (!intentHasStrength(intent) && state) {
    intent = intentFromState(state);
  }
  return {intent, diagnostics};
}

/** Extracts `ReasoningIntent` from `GeminiChatRequest` (`reasoning.FromGemini`). */
export function fromGemini(
  req: GeminiChatRequest,
  fallbackState?: ReasoningConversionState,
): {intent: ReasoningIntent; diagnostics: ConversionDiagnostic[]} {
  const diagnostics: ConversionDiagnostic[] = [];
  let intent = emptyReasoningIntent();

  const tc: GeminiThinkingConfig | undefined =
    req.generationConfig?.thinkingConfig;
  if (tc) {
    const rawBudget = tc.thinkingBudget ?? tc.thinking_budget;
    const rawLevel = tc.thinkingLevel ?? tc.thinking_level;
    const rawInclude = tc.includeThoughts ?? tc.include_thoughts;

    if (typeof rawInclude === 'boolean') {
      intent.includeThoughts = rawInclude;
    }
    if (typeof rawLevel === 'string' && rawLevel.trim() !== '') {
      const parsed = parseEffort(rawLevel);
      if (!parsed.ok) {
        throw new Error(`unsupported thinkingLevel "${rawLevel}"`);
      }
      intent.effort = parsed.effort;
      intent.mode = parsed.effort === 'none' ? 'disabled' : 'enabled';
      intent.source = 'explicit';
    }
    if (typeof rawBudget === 'number' && Number.isFinite(rawBudget)) {
      if (intent.effort !== '') {
        diagnostics.push(
          warnDiag(
            'gemini_budget_level_conflict',
            'generationConfig.thinkingConfig',
            'both thinkingBudget and thinkingLevel were set; thinkingLevel takes precedence',
          ),
        );
      } else {
        intent.budgetTokens = Math.trunc(rawBudget);
        intent.budgetSource = 'explicit';
        intent.mode = intent.budgetTokens === 0 ? 'disabled' : 'enabled';
        intent.source = 'explicit';
      }
    }
  }

  const normalized = normalizeReasoningIntent(intent);
  diagnostics.push(...normalized.diagnostics);
  intent = normalized.intent;

  const state = req.reasoningConversion ?? fallbackState;
  if (!intentHasStrength(intent) && state) {
    intent = intentFromState(state);
  }
  return {intent, diagnostics};
}

/** Applies a `ReasoningIntent` to `GeneralOpenAIRequest` (`ApplyToOpenAIChat`). */
export function applyReasoningToOpenAIChat(
  target: GeneralOpenAIRequest,
  intent: ReasoningIntent,
  openRouterDialect = false,
): void {
  if (!intentHasStrength(intent) && intent.includeThoughts === undefined) {
    return;
  }
  const eff = effectiveEffort(intent);
  target.reasoningConversion = stateFromIntent(intent);

  if (openRouterDialect) {
    const rObj: Record<string, unknown> = {
      enabled: intent.mode !== 'disabled' && eff !== 'none',
    };
    if (intent.budgetTokens !== undefined && intent.budgetTokens > 0) {
      rObj.max_tokens = intent.budgetTokens;
    } else if (eff !== '' && eff !== 'none') {
      rObj.effort = eff;
    }
    if (intent.includeThoughts === false) {
      rObj.exclude = true;
    }
    target.reasoning = rObj;
    delete target.reasoning_effort;
    return;
  }

  if (eff !== '') {
    target.reasoning_effort = eff;
  }
}

/** Applies a `ReasoningIntent` to `OpenAIResponsesRequest` (`ApplyToOpenAIResponses`). */
export function applyReasoningToOpenAIResponses(
  target: OpenAIResponsesRequest,
  intent: ReasoningIntent,
): void {
  if (!intentHasStrength(intent) && intent.includeThoughts === undefined) {
    return;
  }
  const eff = effectiveEffort(intent);
  target.reasoningConversion = stateFromIntent(intent);
  if (eff !== '') {
    const summary =
      eff === 'none' || intent.includeThoughts === false
        ? undefined
        : 'detailed';
    target.reasoning = {
      ...(isPlainRecord(target.reasoning) ? target.reasoning : {}),
      effort: eff,
      ...(summary ? {summary} : {}),
    };
  }
}

interface ClaudeModelCaps {
  adaptive: boolean;
  supportsManual: boolean;
  defaultThinking: boolean;
  supportsDisable: boolean;
  disableAsBetweenTools: boolean;
  supportsEffort: boolean;
  supportsXHigh: boolean;
  supportsMax: boolean;
  strictSampling: boolean;
  defaultEffort: ReasoningEffort;
}

function getClaudeModelCaps(modelName: string): ClaudeModelCaps {
  const {bare} = splitNamespace(modelName.trim().toLowerCase());
  const base: ClaudeModelCaps = {
    adaptive: false,
    supportsManual: true,
    defaultThinking: false,
    supportsDisable: true,
    disableAsBetweenTools: false,
    supportsEffort: false,
    supportsXHigh: false,
    supportsMax: false,
    strictSampling: false,
    defaultEffort: 'high',
  };

  if (bare.startsWith('claude-fable-5') || bare.startsWith('claude-mythos-5')) {
    return {
      ...base,
      adaptive: true,
      supportsManual: false,
      defaultThinking: true,
      supportsDisable: false,
      supportsEffort: true,
      supportsXHigh: true,
      supportsMax: true,
      strictSampling: true,
    };
  }
  if (bare.startsWith('claude-mythos-preview')) {
    return {
      ...base,
      adaptive: true,
      supportsManual: true,
      defaultThinking: true,
      supportsDisable: false,
      supportsEffort: true,
      supportsMax: true,
      strictSampling: true,
    };
  }
  if (
    bare.startsWith('claude-opus-5-5') ||
    bare.startsWith('claude-sonnet-5-5')
  ) {
    const isSonnet55 = bare.startsWith('claude-sonnet-5-5');
    return {
      ...base,
      adaptive: true,
      supportsManual: false,
      defaultThinking: true,
      supportsDisable: false,
      disableAsBetweenTools: isSonnet55,
      supportsEffort: true,
      supportsXHigh: true,
      supportsMax: true,
      strictSampling: true,
      defaultEffort: isSonnet55 ? 'high' : 'medium',
    };
  }
  if (
    bare.startsWith('claude-opus-5') ||
    bare.startsWith('claude-sonnet-5') ||
    bare.startsWith('claude-haiku-5') ||
    bare.startsWith('claude-opus-4-8') ||
    bare.startsWith('claude-opus-4-7')
  ) {
    const is5 =
      bare.startsWith('claude-opus-5') ||
      bare.startsWith('claude-sonnet-5') ||
      bare.startsWith('claude-haiku-5');
    return {
      ...base,
      adaptive: true,
      supportsManual: false,
      defaultThinking: is5,
      supportsEffort: true,
      supportsXHigh: true,
      supportsMax: true,
      strictSampling: true,
      defaultEffort: bare.startsWith('claude-haiku-5') ? 'medium' : 'high',
    };
  }
  if (
    bare.startsWith('claude-opus-4-6') ||
    bare.startsWith('claude-sonnet-4-6')
  ) {
    return {
      ...base,
      adaptive: true,
      supportsManual: true,
      supportsEffort: true,
      supportsMax: true,
    };
  }
  if (bare.startsWith('claude-opus-4-5')) {
    return {
      ...base,
      supportsManual: true,
      supportsEffort: true,
    };
  }
  return base;
}

function computeClaudeManualBudget(
  intent: ReasoningIntent,
  maxTokens: number,
  adapterPct: number,
  diagnostics: ConversionDiagnostic[],
): number {
  if (intent.budgetTokens !== undefined && intent.budgetTokens > 0) {
    const clamped = Math.min(
      Math.max(1024, intent.budgetTokens),
      maxTokens - 1,
    );
    if (clamped !== intent.budgetTokens) {
      diagnostics.push(
        warnDiag(
          'claude_budget_adjusted',
          'thinking.budget_tokens',
          `adjusted Claude budget_tokens from ${intent.budgetTokens} to ${clamped}`,
        ),
      );
    }
    return clamped;
  }

  if (intent.budgetTokens === -1) {
    diagnostics.push(
      warnDiag(
        'claude_dynamic_budget_converted',
        'thinking.budget_tokens',
        'converted dynamic budget (-1) to percentage of max_tokens',
      ),
    );
  }

  let pct = 80;
  switch (intent.effort) {
    case 'minimal':
      pct = 5;
      break;
    case 'low':
      pct = 20;
      break;
    case 'medium':
      pct = 50;
      break;
    case 'high':
      pct = 80;
      break;
    case 'xhigh':
    case 'max':
      pct = 95;
      break;
    default: {
      if (adapterPct > 0 && adapterPct < 1) {
        pct = Math.min(99, Math.max(1, Math.round(adapterPct * 100)));
      } else if (adapterPct >= 1) {
        pct = 99;
      }
      break;
    }
  }
  const raw = Math.floor((maxTokens * pct) / 100);
  return Math.min(Math.max(1024, raw), maxTokens - 1);
}

/**
 * Applies reasoning configuration, `max_tokens` floor, and sampling constraints to `ClaudeRequest`
 * (`sharedclaude.ApplyReasoning` / `ApplyClaudeThinkingModel`).
 */
export function applyReasoningToClaude(
  target: ClaudeRequest,
  intent: ReasoningIntent,
  options?: ConvOptions,
): ConversionDiagnostic[] {
  const diagnostics: ConversionDiagnostic[] = [];
  let effective = {...intent};

  if (
    !intentHasStrength(effective) &&
    isClaudeThinkingAdapterEnabled(options)
  ) {
    const legacy = parseClaudeModelSuffix(target.model, true);
    if (legacy.error) {
      throw new Error(legacy.error);
    }
    if (legacy.found) {
      target.model = legacy.base;
      effective = legacy.intent;
    }
  }

  if (!intentHasStrength(effective)) {
    return diagnostics;
  }

  const caps = getClaudeModelCaps(target.model);

  if (effective.mode === 'disabled' || effective.effort === 'none') {
    if (caps.disableAsBetweenTools) {
      target.thinking = {type: 'between_tools'};
      diagnostics.push(
        warnDiag(
          'claude_thinking_disable_as_between_tools',
          'thinking.type',
          'mapped disabled thinking to between_tools for this Claude model',
        ),
      );
      return diagnostics;
    }
    if (!caps.supportsDisable) {
      target.thinking = {type: 'adaptive'};
      target.output_config = {
        ...(isPlainRecord(target.output_config) ? target.output_config : {}),
        effort: 'low',
      };
      diagnostics.push(
        warnDiag(
          'claude_thinking_disable_unsupported',
          'thinking.type',
          'model does not support disabling thinking; lowered adaptive effort to low',
        ),
      );
    } else {
      target.thinking = {type: 'disabled'};
      return diagnostics;
    }
  } else {
    const useManual =
      (caps.supportsManual &&
        effective.budgetTokens !== undefined &&
        effective.mode !== 'adaptive') ||
      !caps.adaptive;

    if (useManual) {
      if (effective.mode === 'adaptive') {
        diagnostics.push(
          warnDiag(
            'claude_adaptive_to_manual',
            'thinking.type',
            'converted adaptive thinking to manual budget_tokens for this Claude model',
          ),
        );
      }
      const fallbackDefault =
        resolveClaudeDefaultMaxTokens(options, target.model) ?? 8192;
      const desiredBudgetFloor =
        effective.budgetTokens !== undefined && effective.budgetTokens > 0
          ? effective.budgetTokens + 1
          : 1280;
      if (target.max_tokens === undefined || target.max_tokens <= 0) {
        target.max_tokens = Math.max(fallbackDefault, desiredBudgetFloor, 1280);
      } else if (target.max_tokens <= 1024) {
        target.max_tokens = Math.max(1280, desiredBudgetFloor);
        diagnostics.push(
          warnDiag(
            'claude_max_tokens_raised',
            'max_tokens',
            `raised max_tokens to ${target.max_tokens} to accommodate thinking budget_tokens >= 1024`,
          ),
        );
      }
      const pct = options?.claude?.thinkingAdapterBudgetTokensPercentage ?? 0.8;
      const budget = computeClaudeManualBudget(
        effective,
        target.max_tokens,
        pct,
        diagnostics,
      );
      const existingExtra = isPlainRecord(target.thinking)
        ? {...target.thinking}
        : {};
      delete existingExtra.type;
      delete existingExtra.budget_tokens;
      target.thinking = {
        ...existingExtra,
        type: 'enabled',
        budget_tokens: budget,
        ...(effective.includeThoughts === false ? {display: 'omitted'} : {}),
      };
    } else {
      if (effective.budgetTokens !== undefined) {
        diagnostics.push(
          warnDiag(
            'claude_budget_to_adaptive',
            'thinking',
            'converted manual thinking budget to adaptive effort for this Claude model',
          ),
        );
      }
      const existingExtra = isPlainRecord(target.thinking)
        ? {...target.thinking}
        : {};
      delete existingExtra.budget_tokens;
      target.thinking = {
        ...existingExtra,
        type: 'adaptive',
        ...(effective.includeThoughts === false
          ? {display: 'omitted'}
          : effective.includeThoughts === true
            ? {display: 'summarized'}
            : {}),
      };

      let mappedEff = effectiveEffort(effective) || caps.defaultEffort;
      if (mappedEff === 'minimal') {
        mappedEff = 'low';
        diagnostics.push(
          warnDiag(
            'claude_effort_adjusted',
            'output_config.effort',
            'adjusted minimal effort to low for Claude adaptive thinking',
          ),
        );
      } else if (mappedEff === 'xhigh' && !caps.supportsXHigh) {
        mappedEff = caps.supportsMax ? 'max' : 'high';
        diagnostics.push(
          warnDiag(
            'claude_effort_adjusted',
            'output_config.effort',
            `adjusted xhigh effort to ${mappedEff}`,
          ),
        );
      } else if (mappedEff === 'max' && !caps.supportsMax) {
        mappedEff = 'high';
        diagnostics.push(
          warnDiag(
            'claude_effort_adjusted',
            'output_config.effort',
            'adjusted max effort to high',
          ),
        );
      }
      if (caps.supportsEffort && mappedEff !== '' && mappedEff !== 'none') {
        target.output_config = {
          ...(isPlainRecord(target.output_config) ? target.output_config : {}),
          effort: mappedEff,
        };
      }
    }
  }

  // Sampling constraints when thinking is active
  if (caps.strictSampling) {
    if (
      target.temperature !== undefined ||
      target.top_p !== undefined ||
      target.top_k !== undefined
    ) {
      delete target.temperature;
      delete target.top_p;
      delete target.top_k;
      diagnostics.push(
        warnDiag(
          'claude_sampling_removed',
          'temperature',
          'removed sampling parameters for strict adaptive thinking Claude model',
        ),
      );
    }
  } else {
    let constrained = false;
    if (target.temperature !== undefined) {
      delete target.temperature;
      constrained = true;
    }
    if (target.top_k !== undefined) {
      delete target.top_k;
      constrained = true;
    }
    if (
      target.top_p !== undefined &&
      (target.top_p < 0.95 || target.top_p > 1.0)
    ) {
      delete target.top_p;
      constrained = true;
    }
    if (constrained) {
      diagnostics.push(
        warnDiag(
          'claude_sampling_constrained',
          'temperature',
          'constrained temperature/top_k/top_p for Claude thinking mode',
        ),
      );
    }
  }

  return diagnostics;
}

type GeminiThinkingKind = 'budget' | 'level' | 'not_configurable' | 'unknown';

interface GeminiModelCaps {
  kind: GeminiThinkingKind;
  supportsDisable: boolean;
  minBudget: number;
  maxBudget: number;
  supportsIncludeThoughts: boolean;
}

function getGeminiModelCaps(modelName: string): GeminiModelCaps {
  const {bare} = splitNamespace(
    modelName
      .trim()
      .toLowerCase()
      .replace(/^models\//, ''),
  );

  if (
    bare.startsWith('gemini-2.5-flash-native-audio') ||
    bare.startsWith('gemini-live-2.5-flash-preview-native-audio')
  ) {
    return {
      kind: 'budget',
      supportsDisable: true,
      minBudget: 0,
      maxBudget: 24576,
      supportsIncludeThoughts: true,
    };
  }
  if (
    bare.startsWith('gemini-3-pro-image') ||
    bare.startsWith('nano-banana-pro')
  ) {
    return {
      kind: 'not_configurable',
      supportsDisable: false,
      minBudget: 0,
      maxBudget: 0,
      supportsIncludeThoughts: true,
    };
  }
  if (
    bare.startsWith('gemini-2.5-flash-image') ||
    bare.includes('-tts') ||
    bare.includes('-native-audio') ||
    bare.includes('-live')
  ) {
    return {
      kind: 'not_configurable',
      supportsDisable: false,
      minBudget: 0,
      maxBudget: 0,
      supportsIncludeThoughts: false,
    };
  }
  if (bare.startsWith('gemini-2.5-pro')) {
    return {
      kind: 'budget',
      supportsDisable: false,
      minBudget: 128,
      maxBudget: 32768,
      supportsIncludeThoughts: true,
    };
  }
  if (bare.startsWith('gemini-2.5-flash-lite')) {
    return {
      kind: 'budget',
      supportsDisable: true,
      minBudget: 512,
      maxBudget: 24576,
      supportsIncludeThoughts: true,
    };
  }
  if (bare.startsWith('gemini-2.5-')) {
    return {
      kind: 'budget',
      supportsDisable: true,
      minBudget: 0,
      maxBudget: 24576,
      supportsIncludeThoughts: true,
    };
  }
  if (
    bare.startsWith('gemini-3') ||
    bare.startsWith('gemini-4-') ||
    bare === 'gemini-flash-latest' ||
    bare === 'gemini-flash-lite-latest' ||
    bare === 'gemini-pro-latest'
  ) {
    return {
      kind: 'level',
      supportsDisable: false,
      minBudget: 0,
      maxBudget: 0,
      supportsIncludeThoughts: true,
    };
  }
  return {
    kind: 'unknown',
    supportsDisable: true,
    minBudget: 0,
    maxBudget: 24576,
    supportsIncludeThoughts: true,
  };
}

function mapEffortToGeminiLevel(
  bareModel: string,
  effort: ReasoningEffort,
  diagnostics: ConversionDiagnostic[],
): string {
  if (
    bareModel.startsWith('gemini-3.1-flash-image') ||
    bareModel.startsWith('gemini-3.1-flash-lite-image')
  ) {
    if (effort === 'none') {
      diagnostics.push(
        warnDiag(
          'gemini_thinking_disable_unsupported',
          'generationConfig.thinkingConfig',
          'thinking cannot be disabled on this Gemini model; using minimal',
        ),
      );
      return 'minimal';
    }
    return effort === 'minimal' || effort === 'low' ? 'minimal' : 'high';
  }
  if (
    bareModel.startsWith('gemini-3-pro') &&
    !bareModel.startsWith('gemini-3.1-pro')
  ) {
    if (effort === 'none') {
      diagnostics.push(
        warnDiag(
          'gemini_thinking_disable_unsupported',
          'generationConfig.thinkingConfig',
          'thinking cannot be disabled on Gemini 3 Pro; using low',
        ),
      );
      return 'low';
    }
    return effort === 'minimal' || effort === 'low' ? 'low' : 'high';
  }
  if (
    bareModel.startsWith('gemini-3.1-pro') ||
    bareModel === 'gemini-pro-latest'
  ) {
    if (effort === 'none') {
      diagnostics.push(
        warnDiag(
          'gemini_thinking_disable_unsupported',
          'generationConfig.thinkingConfig',
          'thinking cannot be disabled on Gemini 3.1 Pro; using low',
        ),
      );
      return 'low';
    }
    if (effort === 'minimal') {
      return 'low';
    }
    if (effort === 'xhigh' || effort === 'max') {
      return 'high';
    }
    return effort || 'high';
  }
  if (bareModel.startsWith('gemini-4-')) {
    if (effort === 'none') {
      diagnostics.push(
        warnDiag(
          'gemini_thinking_disable_unsupported',
          'generationConfig.thinkingConfig',
          'thinking cannot be disabled on Gemini 4; using low',
        ),
      );
      return 'low';
    }
    if (effort === 'minimal') {
      return 'low';
    }
    if (effort === 'xhigh' || effort === 'max') {
      return bareModel.startsWith('gemini-4-neon') ||
        bareModel.startsWith('gemini-4-hydrogen')
        ? 'xhigh'
        : 'high';
    }
    return effort || 'high';
  }

  // Other gemini-3* (e.g. gemini-3-flash*)
  if (effort === 'none') {
    diagnostics.push(
      warnDiag(
        'gemini_thinking_disable_unsupported',
        'generationConfig.thinkingConfig',
        'thinking cannot be disabled on Gemini 3; using minimal',
      ),
    );
    return 'minimal';
  }
  if (effort === 'xhigh' || effort === 'max') {
    return 'high';
  }
  return effort || 'high';
}

/**
 * Applies `ReasoningIntent` to `GeminiChatRequest.generationConfig.thinkingConfig`
 * (`sharedgemini.ApplyThinkingConfig`).
 */
export function applyReasoningToGemini(
  target: GeminiChatRequest,
  modelName: string,
  intent: ReasoningIntent,
  options?: ConvOptions,
): ConversionDiagnostic[] {
  const diagnostics: ConversionDiagnostic[] = [];
  if (!intentHasStrength(intent) && intent.includeThoughts === undefined) {
    return diagnostics;
  }

  const caps = getGeminiModelCaps(modelName);
  const {bare} = splitNamespace(
    modelName
      .trim()
      .toLowerCase()
      .replace(/^models\//, ''),
  );

  if (caps.kind === 'not_configurable') {
    if (caps.supportsIncludeThoughts && intent.includeThoughts !== undefined) {
      target.generationConfig = target.generationConfig ?? {};
      target.generationConfig.thinkingConfig = {
        includeThoughts: intent.includeThoughts,
      };
    } else {
      if (target.generationConfig) {
        delete target.generationConfig.thinkingConfig;
      }
      diagnostics.push(
        warnDiag(
          'gemini_thinking_unsupported',
          'generationConfig.thinkingConfig',
          `thinking configuration is not supported on model ${modelName}`,
        ),
      );
    }
    return diagnostics;
  }

  if (caps.kind === 'unknown') {
    if (intentHasStrength(intent)) {
      diagnostics.push(
        warnDiag(
          'gemini_unknown_capability',
          'generationConfig.thinkingConfig',
          `unknown Gemini thinking capability for model ${modelName}`,
        ),
      );
    }
    if (intent.includeThoughts !== undefined) {
      target.generationConfig = target.generationConfig ?? {};
      target.generationConfig.thinkingConfig = {
        includeThoughts: intent.includeThoughts,
      };
    }
    return diagnostics;
  }

  target.generationConfig = target.generationConfig ?? {};

  if (caps.kind === 'level') {
    if (intent.budgetTokens !== undefined) {
      diagnostics.push(
        warnDiag(
          'gemini_budget_to_level',
          'generationConfig.thinkingConfig',
          'converted thinkingBudget to thinkingLevel for Gemini 3/4 model',
        ),
      );
    }
    const eff = effectiveEffort(intent);
    const level = mapEffortToGeminiLevel(bare, eff, diagnostics);
    const tc: GeminiThinkingConfig = {thinkingLevel: level};
    const inc =
      intent.includeThoughts !== undefined ? intent.includeThoughts : true;
    tc.includeThoughts = inc;
    target.generationConfig.thinkingConfig = tc;
    return diagnostics;
  }

  // Budget-based Gemini 2.5 models
  let budget: number;
  if (
    intent.mode === 'disabled' ||
    intent.effort === 'none' ||
    intent.budgetTokens === 0
  ) {
    if (!caps.supportsDisable) {
      budget = caps.minBudget;
      diagnostics.push(
        warnDiag(
          'gemini_thinking_disable_unsupported',
          'generationConfig.thinkingConfig.thinkingBudget',
          `model ${modelName} cannot disable thinking; clamped to minimum budget ${caps.minBudget}`,
        ),
      );
    } else {
      budget = 0;
    }
  } else if (intent.budgetTokens !== undefined) {
    if (intent.budgetTokens === -1) {
      budget = -1;
    } else {
      budget = Math.min(
        Math.max(Math.max(1, caps.minBudget), intent.budgetTokens),
        caps.maxBudget,
      );
      if (budget !== intent.budgetTokens) {
        diagnostics.push(
          warnDiag(
            'gemini_budget_clamped',
            'generationConfig.thinkingConfig.thinkingBudget',
            `clamped Gemini thinkingBudget from ${intent.budgetTokens} to ${budget}`,
          ),
        );
      }
    }
  } else if (intent.effort !== '') {
    switch (intent.effort) {
      case 'minimal':
      case 'low':
        budget = 1024;
        break;
      case 'medium':
        budget = 8192;
        break;
      case 'high':
        budget = 24576;
        break;
      case 'xhigh':
      case 'max':
        budget = caps.maxBudget;
        break;
      default:
        budget = -1;
        break;
    }
    budget = Math.min(Math.max(caps.minBudget, budget), caps.maxBudget);
  } else {
    const maxOut = target.generationConfig.maxOutputTokens ?? 0;
    const pct = options?.gemini?.thinkingAdapterBudgetTokensPercentage ?? 0.6;
    if (maxOut > 0 && intent.source === 'suffix') {
      const safePct = pct > 0 ? Math.min(pct, 1) : 0.6;
      const raw = Math.round(maxOut * safePct);
      budget = Math.min(
        Math.max(Math.max(1, caps.minBudget), raw),
        caps.maxBudget,
      );
    } else {
      budget = -1;
    }
  }

  const tc: GeminiThinkingConfig = {
    thinkingBudget: budget,
  };
  if (budget === 0) {
    tc.includeThoughts = false;
  } else {
    tc.includeThoughts =
      intent.includeThoughts !== undefined ? intent.includeThoughts : true;
  }
  target.generationConfig.thinkingConfig = tc;
  return diagnostics;
}
