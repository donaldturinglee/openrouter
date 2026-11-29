import {Router, type Request, type Response} from 'express';

import type {DatabaseClient} from '../../../../framework/database/postgresql.js';
import {
  sendApiSuccess,
  sendRevalidatedPublicContent,
} from '../../../../framework/web/envelopes.js';
import type {AppConfig} from '../../../../infrastructure/configuration/application.js';
import type {OptionCenter} from '../../service/option_service.js';
import type {SetupManager} from '../../service/setup_service.js';
import {buildPublicStatus} from '../../service/status_service.js';

/**
 * Registers public `GET /api/status` (no ETag; includes `footer_html`) and the 5 weak-ETag
 * public content endpoints (`Notice`, `About`, `HomePageContent`, `legal.user_agreement`, `legal.privacy_policy`).
 */
export function createStatusRouter(deps: {
  config: AppConfig;
  startTimeSeconds: number;
  db: DatabaseClient;
  optionCenter: OptionCenter;
  setupManager: SetupManager;
}): Router {
  const router = Router();

  router.get('/status', async (_req: Request, res: Response): Promise<void> => {
    const data = await buildPublicStatus({
      config: deps.config,
      startTimeSeconds: deps.startTimeSeconds,
      optionCenter: deps.optionCenter,
      setupManager: deps.setupManager,
      db: deps.db,
    });
    sendApiSuccess(res, data);
  });

  router.get('/notice', (req: Request, res: Response): void => {
    sendRevalidatedPublicContent(req, res, deps.optionCenter.get('Notice'));
  });

  router.get('/about', (req: Request, res: Response): void => {
    sendRevalidatedPublicContent(req, res, deps.optionCenter.get('About'));
  });

  router.get('/home_page_content', (req: Request, res: Response): void => {
    sendRevalidatedPublicContent(
      req,
      res,
      deps.optionCenter.get('HomePageContent'),
    );
  });

  router.get('/user-agreement', (req: Request, res: Response): void => {
    sendRevalidatedPublicContent(
      req,
      res,
      deps.optionCenter.get('legal.user_agreement'),
    );
  });

  router.get('/privacy-policy', (req: Request, res: Response): void => {
    sendRevalidatedPublicContent(
      req,
      res,
      deps.optionCenter.get('legal.privacy_policy'),
    );
  });

  return router;
}
