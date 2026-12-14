import * as crypto from 'node:crypto';
import type {Request, Response} from 'express';

import {getRequestContext} from './request_context.js';

/** Structured translatable console message (`message` + `message_key` + optional `message_params`). */
export interface TranslatableMessage {
  readonly key: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly rendered: string;
}

/**
 * Renders an English console template in a single pass so parameter values containing `{{...}}`
 * are never interpolated a second time.
 */
export function renderMessageTemplate(
  key: string,
  params?: Readonly<Record<string, unknown>>,
): string {
  if (!params || Object.keys(params).length === 0) {
    return key;
  }
  return key.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (match, name: string) => {
      if (Object.prototype.hasOwnProperty.call(params, name)) {
        const value = params[name];
        return value === undefined || value === null ? '' : String(value);
      }
      return match;
    },
  );
}

/** Creates a structured console message carrying its English rendered text, key, and optional params. */
export function createMessage(
  key: string,
  params?: Readonly<Record<string, unknown>>,
): TranslatableMessage {
  const hasParams = params !== undefined && Object.keys(params).length > 0;
  return {
    key,
    params: hasParams ? params : undefined,
    rendered: renderMessageTemplate(key, params),
  };
}

/** Sends a `200 OK` console API success response (`{success: true, message: '', data}`). */
export function sendApiSuccess<T>(
  res: Response,
  data?: T,
  message?: TranslatableMessage,
): void {
  const body: Record<string, unknown> = {
    success: true,
    message: message ? message.rendered : '',
  };
  if (message) {
    body.message_key = message.key;
    if (message.params) {
      body.message_params = message.params;
    }
  }
  if (data !== undefined) {
    body.data = data;
  }
  res.status(200).json(body);
}

/** Sends a `200 OK` console business error (`{success: false, message, message_key, message_params}`). */
export function sendApiBusinessError(
  res: Response,
  message: TranslatableMessage | string,
  options?: {code?: string; includeMessageKey?: boolean},
): void {
  const msg = typeof message === 'string' ? createMessage(message) : message;
  const includeKey = options?.includeMessageKey ?? true;
  const body: Record<string, unknown> = {
    success: false,
    message: msg.rendered,
  };
  if (options?.code) {
    body.code = options.code;
  }
  if (includeKey) {
    body.message_key = msg.key;
    if (msg.params) {
      body.message_params = msg.params;
    }
  }
  res.status(200).json(body);
}

/** Sends a non-200 console HTTP error response (`400`/`401`/`403`/`404`/`409`/`500`/`503`). */
export function sendConsoleStatusError(
  res: Response,
  statusCode: number,
  message: TranslatableMessage | string,
  options?: {code?: string; data?: unknown},
): void {
  const msg = typeof message === 'string' ? createMessage(message) : message;
  const body: Record<string, unknown> = {
    success: false,
    message: msg.rendered,
    message_key: msg.key,
  };
  if (msg.params) {
    body.message_params = msg.params;
  }
  if (options?.code) {
    body.code = options.code;
  }
  if (options?.data !== undefined) {
    body.data = options.data;
  }
  res.status(statusCode).json(body);
}

/** Sends an OpenAI-format error envelope (`{error: {message, type, param, code}}`). */
export function sendOpenAiError(
  req: Request,
  res: Response,
  statusCode: number,
  options: {
    message: string;
    type?: string;
    param?: string;
    code?: string;
    appendRequestId?: boolean;
  },
): void {
  const requestId = getRequestContext(req).requestId;
  const shouldAppend = options.appendRequestId ?? true;
  const formattedMessage =
    shouldAppend && requestId
      ? `${options.message} (request id: ${requestId})`
      : options.message;

  res.status(statusCode).json({
    error: {
      message: formattedMessage,
      type: options.type ?? 'new_api_error',
      param: options.param ?? '',
      code: options.code ?? '',
    },
  });
}

/** Sends an Anthropic Messages error envelope (`{type: 'error', error: {type, message}}`). */
export function sendAnthropicError(
  req: Request,
  res: Response,
  statusCode: number,
  options: {
    message: string;
    type?: string;
    appendRequestId?: boolean;
  },
): void {
  const requestId = getRequestContext(req).requestId;
  const shouldAppend = options.appendRequestId ?? true;
  const formattedMessage =
    shouldAppend && requestId
      ? `${options.message} (request id: ${requestId})`
      : options.message;

  res.status(statusCode).json({
    type: 'error',
    error: {
      type: options.type || 'upstream_error',
      message: formattedMessage,
    },
  });
}

/** Sends a `404` relay `Invalid URL` response with no-store cache headers (Anthropic envelope on `/v1/messages*`). */
export function sendRelayNotFound(req: Request, res: Response): void {
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private, max-age=0',
  );
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const fullPath = (req.originalUrl || req.url || req.path).split('?')[0] ?? '';
  if (fullPath.startsWith('/v1/messages')) {
    sendAnthropicError(req, res, 404, {
      message: `Invalid URL (${req.method} ${fullPath || req.path})`,
      type: 'not_found_error',
      appendRequestId: false,
    });
    return;
  }
  sendOpenAiError(req, res, 404, {
    message: `Invalid URL (${req.method} ${req.path})`,
    type: 'invalid_request_error',
    param: '',
    code: '',
    appendRequestId: false,
  });
}

const ETAG_DIGEST_SEED = crypto
  .createHash('sha256')
  .update('github.com/QuantumNous/new-api')
  .digest();

/** Computes a weak ETag (`W/"<sha256>"`) over raw public content independent of JSON serialization. */
export function computePublicContentWeakEtag(
  content: string,
  namespace = 'public-content:v1',
): string {
  const hash = crypto
    .createHash('sha256')
    .update(ETAG_DIGEST_SEED)
    .update(Buffer.from([0]))
    .update(namespace, 'utf8')
    .update(Buffer.from([0]))
    .update(content, 'utf8')
    .digest('hex');
  return `W/"${hash}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}

/** Evaluates RFC 9110 §13.1.2 weak `If-None-Match` comparison. */
export function weakEtagMatches(
  ifNoneMatchHeader: string | undefined,
  currentEtag: string,
): boolean {
  const raw = (ifNoneMatchHeader ?? '').trim();
  if (raw === '') {
    return false;
  }
  if (raw === '*') {
    return true;
  }
  const target = stripWeakPrefix(currentEtag);
  return raw
    .split(',')
    .map((candidate) => stripWeakPrefix(candidate))
    .some((candidate) => candidate === target);
}

/**
 * Serves a public content string with weak ETag negotiation (`Cache-Control: no-cache`, `Vary: Accept-Encoding`).
 * Responds with `304 Not Modified` when `If-None-Match` matches.
 */
export function sendRevalidatedPublicContent(
  req: Request,
  res: Response,
  content: string,
): void {
  const etag = computePublicContentWeakEtag(content);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  res.append('Vary', 'Accept-Encoding');

  if (weakEtagMatches(req.header('if-none-match'), etag)) {
    res.status(304).end();
    return;
  }

  res.status(200).json({
    success: true,
    message: '',
    data: content,
  });
}
