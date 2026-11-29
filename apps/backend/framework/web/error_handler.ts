import type {ErrorRequestHandler, Request, Response} from 'express';

import {
  createMessage,
  sendAnthropicError,
  sendApiBusinessError,
  sendConsoleStatusError,
  sendOpenAiError,
  type TranslatableMessage,
} from './envelopes.js';
import {getRequestContext} from './request_context.js';

/** Typed domain/application error mapped by the centralized HTTP error handler. */
export class ResponseError extends Error {
  readonly statusCode: number;
  readonly consoleMessage: TranslatableMessage;
  readonly code?: string;
  readonly includeMessageKey: boolean;

  constructor(options: {
    message: TranslatableMessage | string;
    statusCode?: number;
    code?: string;
    includeMessageKey?: boolean;
  }) {
    const resolved =
      typeof options.message === 'string'
        ? createMessage(options.message)
        : options.message;
    super(resolved.rendered);
    this.name = 'ResponseError';
    this.statusCode = options.statusCode ?? 200;
    this.consoleMessage = resolved;
    this.code = options.code;
    this.includeMessageKey = options.includeMessageKey ?? true;
  }
}

function isBodyParserSyntaxError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    'status' in error &&
    (error as {status?: number}).status === 400
  );
}

function isPayloadTooLargeError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (('status' in error && (error as {status?: number}).status === 413) ||
      ('type' in error &&
        (error as {type?: string}).type === 'entity.too.large'))
  );
}

/**
 * Centralized Express 5 error handler supporting console, OpenAI, and Anthropic error formats,
 * plus `PanicRecover` formatting for unexpected uncaught exceptions.
 */
export function createCentralErrorHandler(options?: {
  onUnexpectedError?: (error: unknown, req: Request) => void;
}): ErrorRequestHandler {
  return (error: unknown, req: Request, res: Response, _next): void => {
    if (res.headersSent) {
      res.end();
      return;
    }

    if (isPayloadTooLargeError(error)) {
      res.status(413).end();
      return;
    }

    const context = getRequestContext(req);
    const isAnthropicRoute = req.path.startsWith('/v1/messages');
    const isRelayRoute =
      context.routeTag === 'relay' ||
      req.path.startsWith('/v1/') ||
      req.path.startsWith('/v1beta/') ||
      req.path.startsWith('/pg/') ||
      req.path.startsWith('/mj/');

    if (isBodyParserSyntaxError(error)) {
      if (isAnthropicRoute) {
        sendAnthropicError(req, res, 400, {
          message: 'Invalid JSON request body',
          type: 'invalid_request_error',
        });
        return;
      }
      if (isRelayRoute) {
        sendOpenAiError(req, res, 400, {
          message: 'Invalid JSON request body',
          type: 'invalid_request_error',
          code: 'invalid_json',
        });
        return;
      }
      sendConsoleStatusError(res, 400, createMessage('Invalid parameters'));
      return;
    }

    if (error instanceof ResponseError) {
      if (isAnthropicRoute) {
        sendAnthropicError(
          req,
          res,
          error.statusCode === 200 ? 400 : error.statusCode,
          {
            message: error.consoleMessage.rendered,
            type: error.code || 'invalid_request_error',
          },
        );
        return;
      }
      if (isRelayRoute) {
        sendOpenAiError(
          req,
          res,
          error.statusCode === 200 ? 400 : error.statusCode,
          {
            message: error.consoleMessage.rendered,
            type: 'new_api_error',
            code: error.code || 'invalid_request',
          },
        );
        return;
      }
      if (error.statusCode === 200) {
        sendApiBusinessError(res, error.consoleMessage, {
          code: error.code,
          includeMessageKey: error.includeMessageKey,
        });
        return;
      }
      sendConsoleStatusError(res, error.statusCode, error.consoleMessage, {
        code: error.code,
      });
      return;
    }

    options?.onUnexpectedError?.(error, req);
    const detail = error instanceof Error ? error.message : String(error);
    res.status(500).json({
      error: {
        message: `Panic detected, error: ${detail}. Please submit a issue here: https://github.com/Calcium-Ion/new-api`,
        type: 'new_api_panic',
      },
    });
  };
}
