import type {NextFunction, Request, RequestHandler, Response} from 'express';

import type {OptionCenter} from '../../services/system_service/service/option_service.js';
import {createMessage, sendApiBusinessError} from '../web/envelopes.js';
import {getRequestContext} from '../web/request_context.js';

const TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/**
 * Builds the Cloudflare Turnstile verification middleware (`?turnstile=` query parameter),
 * mounted on `GET /api/verification`, `GET /api/reset_password`, `POST /api/user/register`,
 * `POST /api/user/login`, and Phase 7 `POST /api/user/checkin`.
 */
export function createTurnstileCheckMiddleware(deps: {
  optionCenter: OptionCenter;
  fetchFn?: typeof fetch;
  onLogError?: (message: string) => void;
}): RequestHandler {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;

  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    if (!deps.optionCenter.getBool('TurnstileCheckEnabled')) {
      next();
      return;
    }

    const rawToken = req.query.turnstile;
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
      sendApiBusinessError(res, createMessage('Turnstile token is empty'));
      return;
    }

    const secret = deps.optionCenter.get('TurnstileSecretKey').trim();
    const clientIp = getRequestContext(req).clientIp;
    const form = new URLSearchParams();
    form.set('secret', secret);
    form.set('response', token);
    if (clientIp) {
      form.set('remoteip', clientIp);
    }

    let verified: boolean;
    try {
      const response = await fetchFn(TURNSTILE_SITEVERIFY_URL, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      const json = (await response.json()) as {success?: unknown};
      verified = json.success === true;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      deps.onLogError?.(`[TURNSTILE] verification request failed: ${errMsg}`);
      sendApiBusinessError(res, errMsg, {includeMessageKey: false});
      return;
    }

    if (!verified) {
      sendApiBusinessError(
        res,
        createMessage(
          'Turnstile verification failed, please refresh and try again!',
        ),
      );
      return;
    }

    next();
  };
}
