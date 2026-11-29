/** Inclusive HTTP status code range `[start, end]` (`100 <= start <= end <= 599`). */
export interface HttpStatusCodeRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Parses comma-separated HTTP status codes and ranges (such as `"401,500-503"`),
 * supporting both ASCII commas and fullwidth Chinese commas (`，`).
 */
export function parseHttpStatusCodeRanges(raw: string): HttpStatusCodeRange[] {
  const normalized = raw.replaceAll('，', ',').trim();
  if (normalized === '') {
    return [];
  }

  const ranges: HttpStatusCodeRange[] = [];
  for (const part of normalized.split(',')) {
    const token = part.trim();
    if (token === '') {
      continue;
    }
    const dashIndex = token.indexOf('-');
    if (dashIndex === -1) {
      if (!/^\d{3}$/.test(token)) {
        throw new Error(`Invalid HTTP status code "${token}"`);
      }
      const code = Number(token);
      if (code < 100 || code > 599) {
        throw new Error(
          `HTTP status code "${token}" must be between 100 and 599`,
        );
      }
      ranges.push({start: code, end: code});
      continue;
    }

    const startRaw = token.slice(0, dashIndex).trim();
    const endRaw = token.slice(dashIndex + 1).trim();
    if (!/^\d{3}$/.test(startRaw) || !/^\d{3}$/.test(endRaw)) {
      throw new Error(`Invalid HTTP status code range "${token}"`);
    }
    const start = Number(startRaw);
    const end = Number(endRaw);
    if (start < 100 || end > 599 || start > end) {
      throw new Error(
        `HTTP status code range "${token}" must satisfy 100 <= start <= end <= 599`,
      );
    }
    ranges.push({start, end});
  }

  return ranges;
}

/** Checks whether a string is a valid HTTP or HTTPS URL. */
export function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Validates an email sender address (`user@example.com` or `Display Name <user@example.com>`). */
export function isValidEmailAddressSpec(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return false;
  }
  const angleMatch = /^(?:[^<>]*<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>$)/.exec(
    trimmed,
  );
  if (angleMatch) {
    return true;
  }
  return /^[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+$/.test(trimmed);
}
