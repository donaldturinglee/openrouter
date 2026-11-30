/** Supported tokenizer and billing model families (`new-api/tokenkit/tokenkit.go`). */
export const FAMILY_OPENAI = 'openai';
export const FAMILY_CLAUDE = 'claude';
export const FAMILY_CLAUDE47 = 'claude4.7';
export const FAMILY_GEMINI = 'gemini';
export const FAMILY_UNKNOWN = 'unknown';

export type Family =
  | typeof FAMILY_OPENAI
  | typeof FAMILY_CLAUDE
  | typeof FAMILY_CLAUDE47
  | typeof FAMILY_GEMINI
  | typeof FAMILY_UNKNOWN;

const OPENAI_TEXT_MARKERS = ['gpt-', 'o1', 'o3', 'o4', 'chatgpt'] as const;

function countLeadingAsciiDigits(part: string): number {
  let i = 0;
  while (i < part.length) {
    const code = part.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      break;
    }
    i += 1;
  }
  return i;
}

/**
 * Extracts up to `(major, minor)` integer version segments after `prefix`
 * (`new-api/tokenkit/tokenkit.go:modelVersion`).
 */
export function modelVersion(
  model: string,
  prefix: string,
): {major: number; minor: number; ok: boolean} {
  const cutIdx = model.indexOf(prefix);
  if (cutIdx === -1) {
    return {major: 0, minor: 0, ok: false};
  }
  const rest = model.slice(cutIdx + prefix.length);
  const rawParts = rest.split(/[-.]/);
  const version: number[] = [];

  for (const part of rawParts) {
    if (part === '') {
      continue;
    }
    const digits = countLeadingAsciiDigits(part);
    if (digits === 0 || digits > 2) {
      if (version.length > 0) {
        break;
      }
      continue;
    }
    const parsed = Number.parseInt(part.slice(0, digits), 10);
    version.push(parsed);
    if (version.length === 2 || digits < part.length) {
      break;
    }
  }

  if (version.length === 0) {
    return {major: 0, minor: 0, ok: false};
  }
  if (version.length === 1) {
    return {major: version[0]!, minor: 0, ok: true};
  }
  return {major: version[0]!, minor: version[1]!, ok: true};
}

function isOpenAITextModel(lowerModel: string): boolean {
  for (const marker of OPENAI_TEXT_MARKERS) {
    if (lowerModel.includes(marker)) {
      return true;
    }
  }
  return false;
}

function claudeUsesOpus47Tokenizer(lowerModel: string): boolean {
  const {major, minor, ok} = modelVersion(lowerModel, 'claude-');
  if (!ok) {
    return true;
  }
  return major > 4 || (major === 4 && minor >= 7);
}

/** Classifies a model identifier into its tokenizer/image family (`new-api/tokenkit.ModelFamily`). */
export function modelFamily(model: string): Family {
  const lower = model.toLowerCase();
  if (lower.includes('gemini')) {
    return FAMILY_GEMINI;
  }
  if (lower.includes('claude')) {
    return claudeUsesOpus47Tokenizer(lower) ? FAMILY_CLAUDE47 : FAMILY_CLAUDE;
  }
  if (isOpenAITextModel(lower)) {
    return FAMILY_OPENAI;
  }
  return FAMILY_UNKNOWN;
}
