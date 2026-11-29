/** Checks whether `value` is a valid `http:` or `https:` URL for iframe embedding. */
export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Detects whether non-URL `HomePageContent` contains HTML tags rather than Markdown. */
export function isLikelyHtml(value: string): boolean {
  return /<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]|<style[\s>]|<script[\s>]|<\/?[a-z][\s\S]*>/i.test(
    value,
  );
}

/** Classifies `HomePageContent` into one of the 4 home page rendering modes. */
export function classifyHomeContentMode(
  content: string,
): 'marketing' | 'iframe' | 'html' | 'markdown' {
  const trimmed = content.trim();
  if (trimmed === '') {
    return 'marketing';
  }
  if (isHttpUrl(trimmed)) {
    return 'iframe';
  }
  if (isLikelyHtml(trimmed)) {
    return 'html';
  }
  return 'markdown';
}
