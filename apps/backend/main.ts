import * as http from 'node:http';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import express, {Router, type Express, type RequestHandler} from 'express';

import {
  HybridCache,
  createJsonCodec,
} from './framework/database/hybrid_cache.js';
import {
  cleanupOldCacheFiles,
  createBodyStorageCleanupMiddleware,
} from './framework/web/body_storage.js';
import {
  createDecompressRequestMiddleware,
  createFrontendStaticAndSpaHandler,
  createSelectiveGzipMiddleware,
  isConsoleSseRoute,
} from './framework/web/compression.js';
import {sendRelayNotFound} from './framework/web/envelopes.js';
import {createCentralErrorHandler} from './framework/web/error_handler.js';
import {
  createAccessLoggerMiddleware,
  createAnonymousBodyLimitMiddleware,
  createI18nMiddleware,
  createRelayCorsMiddleware,
  createRequestIdMiddleware,
  createRouteTagMiddleware,
  createStatsTracker,
  createTrustedProxiesMiddleware,
  createVersionHeaderMiddleware,
  type ActiveConnectionsTracker,
} from './framework/web/middleware.js';
import {
  createDatabaseConnections,
  createDatabasePinger,
  ensureUserQuotaColumnsBigInt,
  runDatabaseMigrations,
  type DatabaseClient,
  type DatabasePinger,
} from './framework/database/postgresql.js';
import {
  closeValkeyClient,
  createValkeyClient,
  type ValkeyClientLike,
} from './framework/database/valkey.js';
import {logText, setLogLanguage} from './framework/i18n/log_text.js';
import {setUserLanguageLoader} from './framework/i18n/translator.js';
import {
  createDefaultActorResolver,
  type RequestActorResolver,
} from './framework/security/auth_middleware.js';
import {
  parseCliArgs,
  runPluginSubcommand,
  setupFileLogger,
} from './infrastructure/cli/main.js';
import {
  loadAppConfig,
  type AppConfig,
} from './infrastructure/configuration/application.js';
import {createStatusTestRouter} from './infrastructure/health/status_test_controller.js';
import {OptionCenter} from './services/system_service/service/option_service.js';
import {SetupManager} from './services/system_service/service/setup_service.js';
import {createOptionRouter} from './services/system_service/transport/http/option_controller.js';
import {createSetupRouter} from './services/system_service/transport/http/setup_controller.js';
import {createStatusRouter} from './services/system_service/transport/http/status_controller.js';
import {findUserLanguageById} from './services/user_service/repository/user_repository.js';

/** Dependencies wired into `createApp` for production bootstrap and isolated integration tests. */
export interface AppDependencies {
  config: AppConfig;
  db: DatabaseClient;
  optionCenter: OptionCenter;
  setupManager: SetupManager;
  pinger?: DatabasePinger;
  resolveActor?: RequestActorResolver;
  startTimeSeconds?: number;
  silentAccessLogs?: boolean;
  writeLogLine?: (line: string) => void;
  extraRelayRouter?: Router;
}

/** Constructed Express application alongside its active-connection tracker. */
export interface CreatedApp {
  readonly app: Express;
  readonly statsTracker: ActiveConnectionsTracker;
}

/**
 * Builds the Express 5 HTTP gateway with exact `new-api` middleware ordering and compression boundaries.
 */
export function createApp(deps: AppDependencies): CreatedApp {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');

  const {config, db, optionCenter, setupManager} = deps;
  const startTimeSeconds =
    deps.startTimeSeconds ?? Math.floor(Date.now() / 1000);
  const pinger = deps.pinger ?? createDatabasePinger(db, 10_000);
  const resolveActor =
    deps.resolveActor ?? createDefaultActorResolver(config.sessionSecret);
  const statsTracker = createStatsTracker();

  // 1. Trusted proxies client IP resolution
  app.use(createTrustedProxiesMiddleware(config.trustedProxies));

  // 2. PanicRecover wrapper around downstream synchronous throws
  const panicGuard: RequestHandler = (_req, _res, next) => {
    try {
      next();
    } catch (error) {
      next(error);
    }
  };
  app.use(panicGuard);

  // 3. Request trace IDs (`X-Oneapi-Request-Id`)
  app.use(createRequestIdMiddleware());

  // 4. Version header (`X-New-Api-Version`)
  app.use(createVersionHeaderMiddleware(config.version));

  // 5. i18n language negotiation
  app.use(createI18nMiddleware());

  // 6. Access logger with OAuth query stripping, artifact `?access=` pop, and sensitive query redaction
  app.use(
    createAccessLoggerMiddleware({
      writeLine: deps.writeLogLine,
      silent: deps.silentAccessLogs,
    }),
  );

  const bodyCleanup = createBodyStorageCleanupMiddleware();
  const anonymousBodyLimit = createAnonymousBodyLimitMiddleware(
    config.anonymousRequestBodyLimitKb,
  );
  const maxBodyLimit = `${config.maxRequestBodyMb}mb`;
  const standardJsonParser = express.json({limit: maxBodyLimit});
  const setupJsonParser = express.json({
    limit:
      config.anonymousRequestBodyLimitKb > 0
        ? `${config.anonymousRequestBodyLimitKb}kb`
        : maxBodyLimit,
  });

  // Console `/api/*` group: mounts BodyStorageCleanup + selective gzip (skipping SSE routes), skips StatsMiddleware.
  const apiRouter = Router();
  apiRouter.use(createRouteTagMiddleware('api'));
  apiRouter.use(bodyCleanup);
  apiRouter.use(createSelectiveGzipMiddleware({shouldSkip: isConsoleSseRoute}));

  // Setup routes mount AnonymousRequestBodyLimit BEFORE JSON parsing.
  apiRouter.use(
    createSetupRouter({
      db,
      setupManager,
      anonymousBodyLimitMiddleware: anonymousBodyLimit,
      jsonBodyParser: setupJsonParser,
    }),
  );

  // Remaining `/api/*` routes use standard JSON parsing.
  apiRouter.use(standardJsonParser);
  apiRouter.use(
    createStatusRouter({
      config,
      startTimeSeconds,
      db,
      optionCenter,
      setupManager,
    }),
  );
  apiRouter.use(
    createStatusTestRouter({
      pinger,
      getActiveConnections: () => statsTracker.getActiveConnections(),
      resolveActor,
      onLog: deps.writeLogLine,
    }),
  );
  apiRouter.use(
    createOptionRouter({
      db,
      optionCenter,
      resolveActor,
    }),
  );
  apiRouter.use((req, res) => {
    sendRelayNotFound(req, res);
  });
  app.use('/api', apiRouter);

  // Compatible billing query routes (`/dashboard/billing/*` & `/v1/dashboard/billing/*`):
  // enable CORS + gzip, and explicitly skip DecompressRequest, BodyStorageCleanup, and StatsMiddleware.
  const billingCompatRouter = Router();
  billingCompatRouter.use(createRouteTagMiddleware('old_api'));
  billingCompatRouter.use(createRelayCorsMiddleware());
  billingCompatRouter.use(createSelectiveGzipMiddleware());
  billingCompatRouter.use((req, res) => {
    sendRelayNotFound(req, res);
  });
  app.use('/dashboard/billing', billingCompatRouter);
  app.use('/v1/dashboard/billing', billingCompatRouter);

  // Relay, playground, Gemini, and Midjourney routes:
  // mount CORS + DecompressRequest + BodyStorageCleanup + StatsMiddleware, and NEVER enable response gzip.
  const relayCors = createRelayCorsMiddleware();
  const decompressRequest = createDecompressRequestMiddleware(
    config.maxRequestBodyMb,
  );
  const relayGroupRouter = Router();
  relayGroupRouter.use(createRouteTagMiddleware('relay'));
  relayGroupRouter.use(relayCors);
  relayGroupRouter.use(decompressRequest);
  relayGroupRouter.use(bodyCleanup);
  relayGroupRouter.use(statsTracker.middleware);
  if (deps.extraRelayRouter) {
    relayGroupRouter.use(deps.extraRelayRouter);
  }
  relayGroupRouter.use((req, res) => {
    sendRelayNotFound(req, res);
  });
  app.use(['/v1', '/v1beta', '/pg', '/mj'], relayGroupRouter);

  // Dynamic SPA & precompressed static asset fallback:
  // mounts CORS + DecompressRequest + BodyStorageCleanup + StatsMiddleware.
  app.use(
    createRouteTagMiddleware('web'),
    relayCors,
    decompressRequest,
    bodyCleanup,
    statsTracker.middleware,
    createFrontendStaticAndSpaHandler({
      buildDir: config.frontendBuildDir,
      isMasterNode: config.isMasterNode,
      frontendBaseUrl: config.frontendBaseUrl,
      umamiWebsiteId: config.umamiWebsiteId,
      umamiScriptUrl: config.umamiScriptUrl,
      googleAnalyticsId: config.googleAnalyticsId,
    }),
  );

  // Centralized error & panic recovery handler.
  app.use(
    createCentralErrorHandler({
      onUnexpectedError: (err) => {
        const detail =
          err instanceof Error ? err.stack || err.message : String(err);
        deps.writeLogLine?.(`[PANIC] ${detail}`);
      },
    }),
  );

  return {app, statsTracker};
}

/** Flush hook for buffered hourly `quota_data` rows (wired to Phase 10's analytics buffer). */
export async function saveQuotaDataCache(): Promise<void> {
  // Phase 0 no-op hook; Phase 10 populates buffered quota_data flushing here.
}

/** Options controlling graceful shutdown orchestration. */
export interface GracefulShutdownOptions {
  server: http.Server;
  shutdownTimeoutSeconds: number;
  optionCenter: OptionCenter;
  valkeyClient?: ValkeyClientLike;
  closeDatabases: () => Promise<void>;
  saveQuotaData?: () => Promise<void>;
  writeLogLine?: (line: string) => void;
}

/**
 * Drains active HTTP and SSE connections up to `shutdownTimeoutSeconds`, flushes `quota_data`
 * when `DataExportEnabled` is true, closes Valkey, and closes log DB then primary DB pools.
 */
export async function gracefulShutdown(
  signal: string,
  options: GracefulShutdownOptions,
): Promise<void> {
  options.writeLogLine?.(
    logText('received signal: %s, shutting down...', signal),
  );

  await new Promise<void>((resolve) => {
    const forceTimer = setTimeout(() => {
      options.writeLogLine?.(
        logText('server forced to shutdown: %s', 'timeout exceeded'),
      );
      options.server.closeAllConnections?.();
      resolve();
    }, options.shutdownTimeoutSeconds * 1000);
    forceTimer.unref?.();

    options.server.close((err) => {
      clearTimeout(forceTimer);
      if (err) {
        options.writeLogLine?.(
          logText('server forced to shutdown: %s', err.message),
        );
      }
      resolve();
    });
  });

  if (options.optionCenter.getBool('DataExportEnabled')) {
    const flushFn = options.saveQuotaData ?? saveQuotaDataCache;
    await flushFn();
  }

  await closeValkeyClient(options.valkeyClient);
  await options.closeDatabases();
  options.writeLogLine?.(logText('server exited'));
}

/** Runs the CLI or starts the production HTTP server. */
export async function runMain(argv: readonly string[]): Promise<number> {
  const envVersion = (process.env.VERSION ?? '').trim() || 'v0.0.0';
  const action = parseCliArgs(argv, envVersion);

  if (action.kind === 'help') {
    process.stdout.write(`${action.helpText}\n`);
    return 0;
  }
  if (action.kind === 'version') {
    process.stdout.write(`${action.version}\n`);
    return 0;
  }
  if (action.kind === 'subcommand') {
    return runPluginSubcommand(action.args);
  }

  const config = loadAppConfig(process.env, {
    port: action.port,
    logDir: action.logDir,
  });
  setLogLanguage(config.defaultLanguage);

  const fileLogger = setupFileLogger(config.logDir);
  for (const warning of config.startupWarnings) {
    fileLogger.writeLine(`[SYS WARN] ${warning}`);
  }

  if (!config.databaseUrl) {
    fileLogger.writeLine('[FATAL] DATABASE_URL is required to start server');
    fileLogger.close();
    return 1;
  }

  fileLogger.writeLine(`[SYS] ${logText('using PostgreSQL as database')}`);
  const dbConnections = createDatabaseConnections({
    databaseUrl: config.databaseUrl,
    logDatabaseUrl: config.logDatabaseUrl,
    maxOpenConns: config.sqlMaxOpenConns,
    maxIdleConns: config.sqlMaxIdleConns,
    maxLifetimeSeconds: config.sqlMaxLifetimeSeconds,
    slowThresholdMs: config.sqlSlowThresholdMs,
    debug: config.debug,
  });

  let valkeyClient: ValkeyClientLike | undefined;
  let setupCache: HybridCache<boolean> | undefined;

  try {
    if (!config.skip64BitQuotaSchemaCheck) {
      await ensureUserQuotaColumnsBigInt(dbConnections.primaryDb);
    }
    await runDatabaseMigrations(dbConnections.primaryDb, config.isMasterNode);

    if (config.valkeyUrl !== '') {
      valkeyClient = await createValkeyClient(
        config.valkeyUrl,
        config.valkeyPoolSize,
      );
      fileLogger.writeLine(`[SYS] ${logText('Valkey connected successfully')}`);
    }

    setupCache = new HybridCache<boolean>({
      namespace: 'openrouter:setup',
      codec: createJsonCodec<boolean>(),
      valkey: valkeyClient,
      defaultTtlMs: 60_000,
    });

    const optionCenter = new OptionCenter();
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
      setupCache,
      onLog: (msg) => fileLogger.writeLine(`[SYS] ${msg}`),
    });

    await setupManager.checkSetupAtStartup(dbConnections.primaryDb);
    await optionCenter.loadFromDatabase(dbConnections.primaryDb);

    const removedCacheFiles = await cleanupOldCacheFiles(
      optionCenter.get('performance_setting.disk_cache_path'),
    );
    if (removedCacheFiles > 0) {
      fileLogger.writeLine(
        `[SYS] ${logText('cleaned up %d expired body cache files', removedCacheFiles)}`,
      );
    }

    setUserLanguageLoader((userId) =>
      findUserLanguageById(dbConnections.primaryDb, userId),
    );

    const {app} = createApp({
      config,
      db: dbConnections.primaryDb,
      optionCenter,
      setupManager,
      writeLogLine: (line) => fileLogger.writeLine(line),
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      if (config.host) {
        server.listen(config.port, config.host, () => resolve());
      } else {
        server.listen(config.port, () => resolve());
      }
    });

    const listenHost = config.host || '0.0.0.0';
    fileLogger.writeLine(
      `[SYS] OpenRouter backend (${config.version}) listening on http://${listenHost}:${config.port}`,
    );

    let shuttingDown = false;
    const onSignal = (signal: NodeJS.Signals): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      void (async () => {
        try {
          setupCache?.dispose();
          await gracefulShutdown(signal, {
            server,
            shutdownTimeoutSeconds: config.shutdownTimeoutSeconds,
            optionCenter,
            valkeyClient,
            closeDatabases: () => dbConnections.close(),
            writeLogLine: (line) => fileLogger.writeLine(line),
          });
        } finally {
          fileLogger.close();
          process.exit(0);
        }
      })();
    };

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    return 0;
  } catch (error) {
    setupCache?.dispose();
    await closeValkeyClient(valkeyClient);
    await dbConnections.close();
    const detail = error instanceof Error ? error.message : String(error);
    fileLogger.writeLine(`[FATAL] ${detail}`);
    fileLogger.close();
    return 1;
  }
}

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';

if (currentFile === invokedFile) {
  void runMain(process.argv.slice(2)).then((code) => {
    if (code !== 0) {
      process.exit(code);
    }
  });
}
