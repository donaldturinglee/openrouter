import {toast} from '@gamecrafters/base-ui/react';
import axios from 'axios';

import {t} from '@/stores/locale';

/** Marker symbol preventing `getServerErrorMessage` from unwrapping internal server details on `cause`. */
export const SAFE_SERVER_ERROR_MESSAGE = Symbol('safeServerErrorMessage');

const SERVER_ERROR_CODE_KEYS: Readonly<Record<string, string>> = {
  AUTH_INTERNAL_ERROR: 'Please try again later.',
  SECURITY_VERIFICATION_FAILED: 'Verification failed. Please try again.',
};

/** Standard backend console JSON envelope. */
export interface ApiEnvelope<T = unknown> {
  success: boolean;
  message?: string;
  message_key?: string;
  message_params?: Record<string, unknown>;
  code?: string;
  data?: T;
}

function isRecord(value: unknown): value is Record<string | symbol, unknown> {
  return value !== null && typeof value === 'object';
}

function cleanMessageText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed === 'success' ||
    /^\s*(?:<!doctype|<html[\s>])/i.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/**
 * Walks the error origin graph (`value`, `response.data`, `cause`, `error`) breadth-first
 * with cycle detection so circular `cause` chains never loop infinitely.
 */
export function getServerErrorSources(
  value: unknown,
): Array<Record<string | symbol, unknown>> {
  const queue: unknown[] = [value];
  const seen = new Set<object>();
  const sources: Array<Record<string | symbol, unknown>> = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!isRecord(current) || seen.has(current)) {
      continue;
    }
    seen.add(current);
    sources.push(current);

    if (isRecord(current.response)) {
      queue.push(current.response.data);
    }
    if ('cause' in current) {
      queue.push(current.cause);
    }
    if ('error' in current) {
      queue.push(current.error);
    }
  }

  return sources;
}

/** Returns true if any object in the error's `cause` graph is an aborted/cancelled request. */
export function isServerErrorCancelled(value: unknown): boolean {
  for (const source of getServerErrorSources(value)) {
    if (axios.isCancel(source) || source.name === 'AbortError') {
      return true;
    }
  }
  return false;
}

/** Extracts and translates `message_key` + `message_params` (or falls back to `message`) on an API payload. */
export function getServerMessage(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    typeof value.message_key === 'string' &&
    value.message_key.trim() !== ''
  ) {
    const params = isRecord(value.message_params)
      ? (value.message_params as Record<string, unknown>)
      : undefined;
    return t(value.message_key, params);
  }
  return cleanMessageText(value.message);
}

/** Extracts the HTTP status code from an error or its `cause` chain, if present. */
export function getServerErrorStatus(value: unknown): number | undefined {
  for (const source of getServerErrorSources(value)) {
    if (
      isRecord(source.response) &&
      typeof source.response.status === 'number'
    ) {
      return source.response.status;
    }
    if (typeof source.status === 'number') {
      return source.status;
    }
  }
  return undefined;
}

function findCodeMessageKey(
  sources: ReadonlyArray<Record<string | symbol, unknown>>,
): string | undefined {
  for (const source of sources) {
    if (
      typeof source.code === 'string' &&
      SERVER_ERROR_CODE_KEYS[source.code]
    ) {
      return SERVER_ERROR_CODE_KEYS[source.code];
    }
    if (source[SAFE_SERVER_ERROR_MESSAGE]) {
      break;
    }
  }
  return undefined;
}

/** Resolves a human-readable localized error message from any Axios/API/JS error. */
export function getServerErrorMessage(
  value: unknown,
  fallback?: string,
): string {
  const sources = getServerErrorSources(value);

  const safeWrapper = sources.find((source) =>
    Boolean(source[SAFE_SERVER_ERROR_MESSAGE]),
  );
  if (safeWrapper) {
    const safeCodeKey =
      typeof safeWrapper.code === 'string'
        ? SERVER_ERROR_CODE_KEYS[safeWrapper.code]
        : undefined;
    return t(
      safeCodeKey ||
        cleanMessageText(safeWrapper.message) ||
        fallback ||
        'Something went wrong!',
    );
  }

  const codeKey = findCodeMessageKey(sources);
  if (codeKey) {
    return t(codeKey);
  }

  for (const source of sources) {
    if (
      source instanceof Error ||
      Boolean(source.isAxiosError) ||
      isRecord(source.response)
    ) {
      continue;
    }
    const detail = isRecord(source.error)
      ? cleanMessageText(source.error.message)
      : cleanMessageText(source.error);
    const extracted =
      getServerMessage(source) || detail || cleanMessageText(source.title);
    if (extracted) {
      return extracted;
    }
  }

  const status = getServerErrorStatus(value);
  if (status === 304) {
    return t('Content not modified!');
  }
  if (status === 204) {
    return t('Content not found.');
  }

  for (const source of sources) {
    const msg = cleanMessageText(source.message);
    if (msg) {
      return msg;
    }
  }

  return cleanMessageText(value) || (fallback ?? t('Something went wrong!'));
}

/** Wraps an API failure in an `Error` preserving the original payload on `.cause` for `WeakSet` deduplication. */
export function createServerError(value: unknown, fallback?: string): Error {
  return new Error(getServerErrorMessage(value, fallback), {cause: value});
}

/** Throws a `createServerError` when a `200 OK` console envelope reports `success === false`. */
export function requireServerSuccess<T>(response: T): T {
  if (isRecord(response) && response.success === false) {
    throw createServerError(response);
  }
  return response;
}

const reportedErrors = new WeakSet<object>();

/** Marks an error and every object in its `cause` chain as already handled so downstream listeners stay silent. */
export function markServerErrorHandled(error: unknown): void {
  for (const source of getServerErrorSources(error)) {
    reportedErrors.add(source);
  }
}

/** Checks whether an error (or any object in its `cause` chain) has already triggered a notification. */
export function hasServerErrorBeenReported(error: unknown): boolean {
  return getServerErrorSources(error).some((source) =>
    reportedErrors.has(source),
  );
}

/**
 * Displays a single error toast for `error`, walking `.cause` with a `WeakSet`
 * so the same underlying failure never shows more than one toast across interceptors, SWR, and callers.
 */
export function handleServerError(
  error: unknown,
  fallbackMessage?: string,
  presentation?: {title: string; description?: string},
  notifyFn: (title: string, options?: {description?: string}) => void = (
    title,
    opts,
  ) => {
    toast.error(title, opts);
  },
): boolean {
  if (isServerErrorCancelled(error)) {
    return false;
  }

  const sources = getServerErrorSources(error);
  const alreadyReported = sources.some((source) => reportedErrors.has(source));
  markServerErrorHandled(error);
  if (alreadyReported) {
    return false;
  }

  const message =
    presentation?.title || getServerErrorMessage(error, fallbackMessage);
  if (presentation?.description) {
    notifyFn(message, {description: presentation.description});
  } else {
    notifyFn(message);
  }
  return true;
}
