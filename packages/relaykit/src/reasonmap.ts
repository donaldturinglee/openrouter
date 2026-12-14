import {
  FINISH_REASON_CONTENT_FILTER,
  FINISH_REASON_LENGTH,
  FINISH_REASON_STOP,
  FINISH_REASON_TOOL_CALLS,
} from './types.js';

/**
 * Maps an Anthropic `stop_reason` to a canonical OpenAI `finish_reason`
 * (`new-api/relaykit/reasonmap/reasonmap.go:ClaudeStopReasonToOpenAIFinishReason`).
 */
export function claudeStopReasonToOpenAIFinishReason(
  stopReason: string | null | undefined,
): string {
  if (!stopReason) {
    return '';
  }
  switch (stopReason.trim().toLowerCase()) {
    case 'stop_sequence':
    case 'end_turn':
      return FINISH_REASON_STOP;
    case 'max_tokens':
    case 'pause_turn':
      return FINISH_REASON_LENGTH;
    case 'tool_use':
      return FINISH_REASON_TOOL_CALLS;
    case 'refusal':
      return FINISH_REASON_CONTENT_FILTER;
    default:
      return stopReason;
  }
}

/**
 * Maps an OpenAI `finish_reason` to an Anthropic `stop_reason`
 * (`new-api/relaykit/reasonmap/reasonmap.go:OpenAIFinishReasonToClaudeStopReason`).
 */
export function openAIFinishReasonToClaudeStopReason(
  finishReason: string | null | undefined,
): string {
  if (!finishReason) {
    return '';
  }
  switch (finishReason.trim().toLowerCase()) {
    case 'stop':
      return 'end_turn';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'length':
    case 'max_tokens':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    default:
      return finishReason;
  }
}

/** Maps a Gemini `finishReason` to an OpenAI `finish_reason`. */
export function geminiFinishReasonToOpenAIFinishReason(
  finishReason: string | null | undefined,
  hasToolCalls = false,
): string {
  if (hasToolCalls) {
    return FINISH_REASON_TOOL_CALLS;
  }
  if (!finishReason) {
    return FINISH_REASON_STOP;
  }
  switch (finishReason.trim().toUpperCase()) {
    case 'STOP':
      return FINISH_REASON_STOP;
    case 'MAX_TOKENS':
    case 'CONTINUATION':
      return FINISH_REASON_LENGTH;
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'OTHER':
    default:
      return FINISH_REASON_CONTENT_FILTER;
  }
}

/** Maps an OpenAI `finish_reason` to a Gemini `finishReason`. */
export function openAIFinishReasonToGeminiFinishReason(
  finishReason: string | null | undefined,
): string {
  if (!finishReason) {
    return 'STOP';
  }
  switch (finishReason.trim().toLowerCase()) {
    case 'length':
    case 'max_tokens':
      return 'MAX_TOKENS';
    case 'content_filter':
      return 'SAFETY';
    case 'stop':
    case 'tool_calls':
    case 'function_call':
    default:
      return 'STOP';
  }
}

/** Maps OpenAI Responses `status` + `incomplete_details` to an OpenAI `finish_reason`. */
export function responsesFinishReasonFromStatus(
  status: string | undefined,
  incompleteReason: string | undefined,
  hasToolCalls: boolean,
): string {
  if ((status ?? '').trim().toLowerCase() === 'incomplete') {
    if ((incompleteReason ?? '').trim().toLowerCase() === 'content_filter') {
      return FINISH_REASON_CONTENT_FILTER;
    }
    return FINISH_REASON_LENGTH;
  }
  if (hasToolCalls) {
    return FINISH_REASON_TOOL_CALLS;
  }
  return FINISH_REASON_STOP;
}

/** Alias for `responsesFinishReasonFromStatus`. */
export const responsesStatusToOpenAIFinishReason =
  responsesFinishReasonFromStatus;

/** Maps an OpenAI `finish_reason` to Responses `status` and optional `incompleteReason`. */
export function openAIFinishReasonToResponsesStatus(
  finishReason: string | null | undefined,
): {status: string; incompleteReason?: string} {
  const norm = (finishReason ?? '').trim().toLowerCase();
  if (norm === 'length' || norm === 'max_tokens') {
    return {status: 'incomplete', incompleteReason: 'max_output_tokens'};
  }
  if (norm === 'content_filter') {
    return {status: 'incomplete', incompleteReason: 'content_filter'};
  }
  return {status: 'completed'};
}
