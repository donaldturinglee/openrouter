import * as http from 'node:http';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import express, {Router, type Express, type RequestHandler} from 'express';

import {
  HybridCache,
  createJsonCodec,
  stringCodec,
} from './framework/database/hybrid_cache.js';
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
import {
  EmailService,
  type SmtpSocketDialer,
} from './framework/email/email_service.js';
import {logText, setLogLanguage} from './framework/i18n/log_text.js';
import {setUserLanguageLoader} from './framework/i18n/translator.js';
import type {RequestActorResolver} from './framework/security/auth_middleware.js';
import {
  PasswordTransportCrypto,
  generateLoginRsaPrivateKeyPem,
} from './framework/security/password_transport_crypto.js';
import type {Argon2Params} from './framework/security/passwords.js';
import {createSessionCookieOriginGuard} from './framework/security/session_origin_guard.js';
import {
  createTokenAuthMiddleware,
  type TokenAuthMiddlewareDeps,
} from './framework/security/token_auth_middleware.js';
import {createTurnstileCheckMiddleware} from './framework/security/turnstile_middleware.js';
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
import {createDistributeMiddleware} from './framework/web/distribute_middleware.js';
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
  createRateLimiterSuite,
  type RateLimiterSuite,
} from './framework/web/rate_limit.js';
import {
  ModelRequestRateLimiter,
  createModelRequestRateLimitMiddleware,
} from './framework/web/model_rate_limit.js';
import type {DnsLookupAllFn} from './framework/security/ssrf_protection.js';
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
import {
  ValkeyWsChannelPubSubBus,
  WsManager,
  extractValkeyLogicalDb,
  type WsChannelPubSubBus,
} from './infrastructure/ws/ws_manager.js';
import {OptionCenter} from './services/system_service/service/option_service.js';
import {SetupManager} from './services/system_service/service/setup_service.js';
import {createOptionRouter} from './services/system_service/transport/http/option_controller.js';
import {createSetupRouter} from './services/system_service/transport/http/setup_controller.js';
import {createStatusRouter} from './services/system_service/transport/http/status_controller.js';
import {ensureActiveLoginEncryptionKey} from './services/user_service/repository/login_encryption_key_repository.js';
import {findUserLanguageById} from './services/user_service/repository/user_repository.js';
import {AuthCacheManager} from './services/user_service/service/auth_cache_service.js';
import {AuthSessionService} from './services/user_service/service/auth_session_service.js';
import {AuditLogService} from './services/user_service/service/audit_log_service.js';
import {AuthzAndPatService} from './services/user_service/service/authz_pat_service.js';
import {MfaPasskeyVerifyService} from './services/user_service/service/mfa_passkey_verify_service.js';
import {OauthFederationService} from './services/user_service/service/oauth_federation_service.js';
import {UserService} from './services/user_service/service/user_service.js';
import {createPhase8SecurityRouter} from './services/user_service/transport/http/security_controller.js';
import {
  createAnonymousUserPostRouter,
  createUserAndSessionRouter,
} from './services/user_service/transport/http/user_controller.js';
import {ChannelCacheManager} from './services/channel_service/service/channel_cache_service.js';
import type {ChannelAffinityResolver} from './services/channel_service/service/channel_select_service.js';
import {ChannelService} from './services/channel_service/service/channel_service.js';
import {MetadataService} from './services/channel_service/service/metadata_service.js';
import {createChannelRouter} from './services/channel_service/transport/http/channel_controller.js';
import {createMetadataRouter} from './services/channel_service/transport/http/metadata_controller.js';
import {createRelayModelsRouter} from './services/channel_service/transport/http/relay_models_controller.js';
import {LogService} from './services/relay_service/service/log_service.js';
import type {RequestPluginHooks} from './services/relay_service/service/http_transport.js';
import {RelayService} from './services/relay_service/service/relay_service.js';
import {createLogRouter} from './services/relay_service/transport/http/log_controller.js';
import {createRelayRouter} from './services/relay_service/transport/http/relay_controller.js';
import {
  WsRelayGateway,
  type UpstreamWebSocketDialer,
} from './services/relay_service/transport/ws/ws_relay_gateway.js';
import {TokenCacheManager} from './services/token_service/service/token_cache_service.js';
import {TokenService} from './services/token_service/service/token_service.js';
import {
  createBillingCompatHandlers,
  createTokenRouter,
} from './services/token_service/transport/http/token_controller.js';
import {setQuotaSysErrorLogger} from './services/billing_service/domain/quota_math.js';
import {QuotaAccountingStore} from './services/billing_service/repository/quota_reserve_repository.js';
import {BatchUpdateManager} from './services/billing_service/service/batch_update_service.js';
import type {SubscriptionProviderHooks} from './services/billing_service/service/billing_session.js';
import {UserNotificationService} from './services/billing_service/service/notification_service.js';
import {MonetizationService} from './services/billing_service/service/monetization_service.js';
import {PricingCatalogService} from './services/billing_service/service/pricing_catalog_service.js';
import {RatioSyncService} from './services/billing_service/service/ratio_sync_service.js';
import {createMonetizationRouter} from './services/billing_service/transport/http/monetization_controller.js';
import {createPricingRouter} from './services/billing_service/transport/http/pricing_controller.js';
import {SubscriptionService} from './services/subscription_service/service/subscription_service.js';
import {createSubscriptionRouter} from './services/subscription_service/transport/http/subscription_controller.js';
import {AsyncTaskAndPluginService} from './services/plugin_service/service/async_task_and_plugin_service.js';
import {JsPluginSandboxPool} from './services/plugin_service/service/js_plugin_sandbox.js';
import {MidjourneyService} from './services/plugin_service/service/midjourney_service.js';
import {buildPhase9RequestPluginHooks} from './services/plugin_service/service/relay_plugin_hooks_bridge.js';
import {RequestPluginPipelineService} from './services/plugin_service/service/request_plugin_pipeline.js';
import {
  createMidjourneyRouter,
  createPhase9ConsoleRouter,
  createPhase9RelayTaskRouter,
} from './services/plugin_service/transport/http/plugin_and_task_controller.js';
import {ChannelAffinityService} from './services/channel_service/service/channel_affinity_service.js';
import {
  PerfMetricsService,
  QuotaDataAnalyticsService,
  flushRegisteredQuotaDataCache,
  registerActiveQuotaDataFlusher,
} from './services/system_service/service/analytics_and_perf_service.js';
import {
  IoNetDeploymentService,
  WorkerProxyService,
} from './services/system_service/service/ionet_and_peripheral_ops_service.js';
import {
  ClusterSyncAndInstanceService,
  DistributedSystemTaskScheduler,
  MasterBackgroundWorkersManager,
  type SyncTopicName,
} from './services/system_service/service/node_sync_and_scheduler_service.js';
import {
  SystemPerformanceMonitor,
  runSeparateLogDatabaseMigrations,
  type SystemResourceSampler,
} from './services/system_service/service/overload_and_logdb_service.js';
import {createPhase10ConsoleRouter} from './services/system_service/transport/http/phase10_ops_controller.js';

/** Dependencies wired into `createApp` for production bootstrap and isolated integration tests. */
export interface AppDependencies {
  config: AppConfig;
  db: DatabaseClient;
  logDb?: DatabaseClient;
  optionCenter: OptionCenter;
  setupManager: SetupManager;
  valkeyClient?: ValkeyClientLike;
  authCache?: AuthCacheManager;
  authSession?: AuthSessionService;
  tokenCache?: TokenCacheManager;
  channelCache?: ChannelCacheManager;
  affinityResolver?: ChannelAffinityResolver;
  randomIntFn?: (maxExclusive: number) => number;
  emailService?: EmailService;
  passwordCrypto?: PasswordTransportCrypto;
  argon2Overrides?: Argon2Params;
  fetchFn?: typeof fetch;
  smtpDialer?: SmtpSocketDialer;
  nowMs?: () => number;
  pinger?: DatabasePinger;
  resolveActor?: RequestActorResolver;
  startTimeSeconds?: number;
  silentAccessLogs?: boolean;
  writeLogLine?: (line: string) => void;
  extraRelayRouter?: Router;
  subscriptionHooks?: SubscriptionProviderHooks;
  requestPluginHooks?: RequestPluginHooks;
  wsManager?: WsManager;
  wsPubSubBus?: WsChannelPubSubBus;
  wsDialer?: UpstreamWebSocketDialer;
  dnsLookupAll?: DnsLookupAllFn;
  bcryptRounds?: number;
  onSecurityEmailNotice?: (notice: {
    userId: number;
    toEmail: string;
    event: string;
    detail: string;
  }) => void;
  onEmailCodeDelivered?: (delivery: {
    target: 'new' | 'old';
    email: string;
    code: string;
  }) => void;
  extraConsoleRouter?: Router;
  resourceSampler?: SystemResourceSampler;
  startClusterSyncLoops?: boolean;
}

/** Constructed Express application alongside its active-connection tracker and disposable resources. */
export interface CreatedApp {
  readonly app: Express;
  readonly statsTracker: ActiveConnectionsTracker;
  readonly authCache: AuthCacheManager;
  readonly authSession: AuthSessionService;
  readonly tokenCache: TokenCacheManager;
  readonly channelCache: ChannelCacheManager;
  readonly batchUpdateManager: BatchUpdateManager;
  readonly quotaStore: QuotaAccountingStore;
  readonly notificationService: UserNotificationService;
  readonly pricingService: PricingCatalogService;
  readonly ratioSyncService: RatioSyncService;
  readonly subscriptionService: SubscriptionService;
  readonly monetizationService: MonetizationService;
  readonly auditLogService: AuditLogService;
  readonly authzPatService: AuthzAndPatService;
  readonly mfaPasskeyService: MfaPasskeyVerifyService;
  readonly oauthService: OauthFederationService;
  readonly modelRateLimiter: ModelRequestRateLimiter;
  readonly jsPluginSandboxPool: JsPluginSandboxPool;
  readonly requestPluginPipeline: RequestPluginPipelineService;
  readonly taskPluginService: AsyncTaskAndPluginService;
  readonly midjourneyService: MidjourneyService;
  readonly affinityService: ChannelAffinityService;
  readonly quotaAnalytics: QuotaDataAnalyticsService;
  readonly perfMetricsService: PerfMetricsService;
  readonly perfMonitor: SystemPerformanceMonitor;
  readonly clusterSync: ClusterSyncAndInstanceService;
  readonly taskScheduler: DistributedSystemTaskScheduler;
  readonly masterWorkers: MasterBackgroundWorkersManager;
  readonly workerProxy: WorkerProxyService;
  readonly ionetService: IoNetDeploymentService;
  readonly tokenAuthMiddleware: RequestHandler;
  readonly distributeMiddleware: RequestHandler;
  readonly rateLimiters: RateLimiterSuite;
  readonly wsManager: WsManager;
  readonly wsGateway: WsRelayGateway;
  attachWebSockets(server: http.Server): void;
  dispose(): void;
}

/**
 * Builds the Express 5 HTTP gateway with exact `new-api` middleware ordering, rate limiters,
 * anonymous body size limits, and response compression boundaries.
 */
export function createApp(deps: AppDependencies): CreatedApp {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');

  const {config, db, optionCenter, setupManager} = deps;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const nowSeconds = () => Math.floor(nowMs() / 1000);
  const startTimeSeconds = deps.startTimeSeconds ?? nowSeconds();
  const pinger = deps.pinger ?? createDatabasePinger(db, 10_000);

  const authCache =
    deps.authCache ??
    new AuthCacheManager({
      db,
      valkey: deps.valkeyClient,
      sessionSecret: config.sessionSecret,
      cryptoSecret: config.cryptoSecret,
      syncFrequencySeconds: config.syncFrequencySeconds,
      memoryCacheEnabled: config.memoryCacheEnabled,
      nowMs,
    });

  const authSession =
    deps.authSession ??
    new AuthSessionService({
      db,
      authCache,
      config,
      nowSeconds,
    });

  const logDb = deps.logDb ?? db;

  const auditLogService = new AuditLogService({
    primaryDb: db,
    logDb,
    nowSeconds,
    ...(deps.writeLogLine ? {onLogError: deps.writeLogLine} : {}),
  });

  const authzPatService = new AuthzAndPatService({
    db,
    nowSeconds,
  });

  const baseResolveActor =
    deps.resolveActor ?? authSession.createActorResolver();
  const resolveActor = deps.resolveActor
    ? baseResolveActor
    : authzPatService.wrapActorResolverWithPat(baseResolveActor);

  let ownedCodeCache: HybridCache<string> | undefined;
  const emailService =
    deps.emailService ??
    (() => {
      ownedCodeCache = new HybridCache<string>({
        namespace: 'openrouter:verification',
        codec: stringCodec,
        valkey: deps.valkeyClient,
        defaultTtlMs: 10 * 60 * 1000,
        janitorIntervalMs: 0,
      });
      return new EmailService({
        optionCenter,
        codeCache: ownedCodeCache,
        fetchFn: deps.fetchFn,
        smtpDialer: deps.smtpDialer,
        onLogError: deps.writeLogLine,
      });
    })();

  const passwordCrypto =
    deps.passwordCrypto ??
    new PasswordTransportCrypto(config.passwordLoginEncryptionEnabled);

  const tokenCache =
    deps.tokenCache ??
    new TokenCacheManager({
      db,
      valkey: deps.valkeyClient,
      cryptoSecret: config.cryptoSecret,
      syncFrequencySeconds: config.syncFrequencySeconds,
      nowMs,
    });

  const channelCache =
    deps.channelCache ??
    new ChannelCacheManager({
      db,
      valkey: deps.valkeyClient,
      memoryCacheEnabled: config.memoryCacheEnabled,
      syncFrequencySeconds: config.syncFrequencySeconds,
      randomIntFn: deps.randomIntFn,
      nowSeconds,
      onLog: deps.writeLogLine,
    });

  const mfaPasskeyService = new MfaPasskeyVerifyService({
    db,
    optionCenter,
    authCache,
    authSession,
    authzPatService,
    auditLogService,
    emailService,
    sessionSecret: config.sessionSecret,
    cryptoSecret: config.cryptoSecret,
    ...(deps.bcryptRounds !== undefined
      ? {bcryptRounds: deps.bcryptRounds}
      : {}),
    nowSeconds,
    ...(deps.onSecurityEmailNotice
      ? {onSecurityEmailNotice: deps.onSecurityEmailNotice}
      : {}),
  });

  const oauthService = new OauthFederationService({
    db,
    optionCenter,
    authCache,
    authSession,
    mfaPasskeyService,
    auditLogService,
    sessionSecret: config.sessionSecret,
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    ...(deps.dnsLookupAll ? {dnsLookupAll: deps.dnsLookupAll} : {}),
    nowSeconds,
  });

  const userService = new UserService({
    db,
    logDb,
    optionCenter,
    authCache,
    authSession,
    emailService,
    passwordCrypto,
    passwordHashAlgorithm: config.accountPasswordHashAlgorithm,
    argon2Overrides: deps.argon2Overrides,
    defaultLanguage: config.defaultLanguage,
    nowSeconds,
    onLogError: deps.writeLogLine,
    onInvalidateUserTokens: (userId) =>
      tokenCache.invalidateUserTokensCache(userId),
  });
  userService.setPhase8SecurityHooks({
    mfaPasskeyService,
    auditLogService,
    authzPatService,
  });

  const tokenService = new TokenService({
    db,
    optionCenter,
    tokenCache,
    nowSeconds,
  });

  const channelService = new ChannelService({
    db,
    optionCenter,
    channelCache,
    fetchFn: deps.fetchFn,
    nowSeconds,
  });

  const metadataService = new MetadataService({
    db,
    fetchFn: deps.fetchFn,
    nowSeconds,
  });

  if (deps.writeLogLine) {
    setQuotaSysErrorLogger((line) => deps.writeLogLine?.(`[SYS_ERR] ${line}`));
  }

  const batchUpdateManager = new BatchUpdateManager({
    db,
    enabled: config.batchUpdateEnabled,
    intervalSeconds: config.batchUpdateIntervalSeconds,
    nowSeconds,
    onLog: deps.writeLogLine,
  });
  if (config.batchUpdateEnabled) {
    batchUpdateManager.start();
  }

  const quotaStore = new QuotaAccountingStore({
    db,
    valkey: deps.valkeyClient,
    cryptoSecret: config.cryptoSecret,
    authCache,
    tokenCache,
    batchUpdateManager,
    nowSeconds,
    onLog: deps.writeLogLine,
  });

  const notificationService = new UserNotificationService({
    db,
    optionCenter,
    emailService,
    valkey: deps.valkeyClient,
    fetchFn: deps.fetchFn,
    nowMs,
    onLog: deps.writeLogLine,
  });

  const pricingService = new PricingCatalogService({
    db,
    optionCenter,
    nowMs,
    onLog: deps.writeLogLine,
  });

  const ratioSyncService = new RatioSyncService({
    db,
    optionCenter,
    pricingService,
    fetchFn: deps.fetchFn,
  });

  const subscriptionService = new SubscriptionService({
    db,
    logDb,
    optionCenter,
    authCache,
    valkey: deps.valkeyClient,
    isMasterNode: config.isMasterNode,
    nowSeconds,
    onLog: deps.writeLogLine,
  });
  subscriptionService.startBackgroundWorkers();

  const monetizationService = new MonetizationService({
    db,
    logDb,
    optionCenter,
    authCache,
    subscriptionService,
    fetchFn: deps.fetchFn,
    nowSeconds,
    jitterSleepFn: deps.nowMs ? async () => undefined : undefined,
    onLog: deps.writeLogLine,
  });

  const effectiveSubscriptionHooks =
    deps.subscriptionHooks ?? subscriptionService;

  const logService = new LogService({
    primaryDb: db,
    logDb,
    optionCenter,
    channelCache,
    errorLogEnabled: config.errorLogEnabled,
    nowSeconds,
    onLog: deps.writeLogLine,
  });

  const tokenAuthDeps: TokenAuthMiddlewareDeps = {
    tokenCache,
    authCache,
    optionCenter,
    resolveActor,
    onLogError: deps.writeLogLine,
  };
  const tokenAuthMiddleware = createTokenAuthMiddleware(tokenAuthDeps);

  const jsPluginSandboxPool = new JsPluginSandboxPool({
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
  });

  // Late-bound custom request plugin resolver so pipeline & taskPluginService share one instance cleanly
  let lateTaskPluginService: AsyncTaskAndPluginService | null = null;
  const requestPluginPipeline = new RequestPluginPipelineService({
    optionCenter,
    sandboxPool: jsPluginSandboxPool,
    resolveCustomPluginSource: (key) =>
      lateTaskPluginService?.resolveCustomRequestPlugin(key) ?? null,
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
  });

  const taskPluginService = new AsyncTaskAndPluginService({
    db,
    optionCenter,
    sandboxPool: jsPluginSandboxPool,
    requestPipeline: requestPluginPipeline,
    quotaStore,
    logService,
    sessionSecret: config.sessionSecret,
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    nowSeconds,
  });
  lateTaskPluginService = taskPluginService;

  const midjourneyService = new MidjourneyService({
    db,
    optionCenter,
    requestPipeline: requestPluginPipeline,
    quotaStore,
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    nowSeconds,
  });

  const effectiveRequestPluginHooks = buildPhase9RequestPluginHooks({
    requestPipeline: requestPluginPipeline,
    taskPluginService,
    optionCenter,
    tokenAuthMiddleware,
    ...(deps.requestPluginHooks ? {userHooks: deps.requestPluginHooks} : {}),
  });

  const statsTracker = createStatsTracker();

  const perfMonitor = new SystemPerformanceMonitor({
    optionCenter,
    ...(deps.resourceSampler ? {sampler: deps.resourceSampler} : {}),
    nowMs,
  });
  const systemPerformanceCheckMiddleware = perfMonitor.createMiddleware();

  let lateClusterSync: ClusterSyncAndInstanceService | null = null;

  const affinityService = new ChannelAffinityService({
    optionCenter,
    channelCache,
    ...(deps.valkeyClient ? {valkey: deps.valkeyClient} : {}),
    nowSeconds,
    onSyncOptionsChanged: async () => {
      await lateClusterSync?.emitSyncTopic('options');
    },
  });

  const quotaAnalytics = new QuotaDataAnalyticsService({
    db,
    optionCenter,
    nodeName: config.nodeIdentity.name,
    nowSeconds,
    ...(deps.writeLogLine ? {onLogError: deps.writeLogLine} : {}),
  });
  registerActiveQuotaDataFlusher(() =>
    quotaAnalytics.flush().then(() => undefined),
  );

  const perfMetricsService = new PerfMetricsService({
    db,
    optionCenter,
    ...(deps.valkeyClient ? {valkey: deps.valkeyClient} : {}),
    nowSeconds,
    ...(deps.writeLogLine ? {onLogError: deps.writeLogLine} : {}),
  });

  const masterWorkers = new MasterBackgroundWorkersManager({
    db,
    isMasterNode: config.isMasterNode,
    syncFrequencySeconds: config.syncFrequencySeconds,
    sessionHourlyAlertThreshold: config.userSessionHourlyAlertThreshold,
    refreshCodexSingleKeyChannel: async (chId) => {
      await channelService.refreshCodexChannelOAuth(chId);
    },
    nowSeconds,
  });

  const clusterSync = new ClusterSyncAndInstanceService({
    db,
    nodeName: config.nodeIdentity.name,
    nodeType: config.nodeType,
    isMasterNode: config.isMasterNode,
    memoryCacheEnabled: config.memoryCacheEnabled,
    hasValkey: Boolean(deps.valkeyClient || config.valkeyUrl !== ''),
    host: `${config.host || '0.0.0.0'}:${config.port}`,
    version: config.version,
    syncFrequencySeconds: config.syncFrequencySeconds,
    getResourceMetrics: () => {
      const snap = perfMonitor.getSnapshot();
      return {
        cpuPercent: snap.sample.cpuPercent,
        memoryPercent: snap.sample.memoryPercent,
        diskPercent: snap.sample.diskPercent,
        activeConnections: statsTracker.getActiveConnections(),
        overloadTripped: snap.tripped,
      };
    },
    onMasterChannelsReloaded: () => {
      void masterWorkers.pluginScheduler.scan().catch(() => undefined);
    },
    nowSeconds,
    ...(deps.writeLogLine ? {onLog: deps.writeLogLine} : {}),
  });
  lateClusterSync = clusterSync;

  clusterSync.registerTopics({
    options: async () => {
      await optionCenter.loadFromDatabase(db);
      pricingService.invalidateCaches();
    },
    channels: async () => {
      await channelCache.initChannelCache();
    },
    authz: async () => {
      authzPatService.invalidateRbacCache();
    },
    plugins: async () => {
      await taskPluginService.reloadRoutingGeneration();
    },
    oauth_providers: async () => {
      await oauthService.reloadCustomProviders();
    },
    models: async () => {
      await optionCenter.loadFromDatabase(db);
      pricingService.invalidateCaches();
    },
    subscription_plans: async () => {
      await subscriptionService.invalidatePlanCaches();
    },
  });

  oauthService.setOnSyncOauthProvidersInTx(async (tx) => {
    await clusterSync.emitSyncTopic('oauth_providers', tx);
  });

  const taskScheduler = new DistributedSystemTaskScheduler({
    db,
    logDb,
    optionCenter,
    nodeName: config.nodeIdentity.name,
    isMasterNode: config.isMasterNode,
    nowMs,
    ...(deps.writeLogLine ? {onLog: deps.writeLogLine} : {}),
  });
  taskScheduler.registerBuiltinHandlers({
    pollAsyncTasks: () => taskPluginService.pollAllActiveTasks(),
    pollMidjourneyTasks: () => midjourneyService.pollActiveMjTasks(),
    detectUpstreamModelUpdates: async () => {
      const res = await channelService.detectAllUpstreamModelUpdates();
      return {channels_checked: Array.isArray(res) ? res.length : 1};
    },
  });

  const workerProxy = new WorkerProxyService({
    optionCenter,
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
  });

  const ionetService = new IoNetDeploymentService({
    db,
    optionCenter,
    ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    nowSeconds,
  });

  if (deps.startClusterSyncLoops) {
    clusterSync.startBackgroundLoops();
    taskScheduler.startLoops();
    masterWorkers.startWorkers();
    perfMonitor.startSampling();
    quotaAnalytics.startTimer();
    perfMetricsService.startTimer();
  }

  const relayService = new RelayService({
    db,
    config,
    optionCenter,
    channelCache,
    tokenCache,
    authCache,
    logService,
    quotaStore,
    notificationService,
    subscriptionHooks: effectiveSubscriptionHooks,
    requestPluginHooks: effectiveRequestPluginHooks,
    affinityResolver: deps.affinityResolver ?? affinityService,
    affinityService,
    quotaAnalytics,
    perfMetricsService,
    onChannelAutoDisabled: (chId) => {
      masterWorkers.pluginScheduler.notifyChannelAutoDisabled(chId);
    },
    fetchFn: deps.fetchFn,
    onLog: deps.writeLogLine,
  });

  const distributeMiddleware = createDistributeMiddleware({
    channelCache,
    optionCenter,
    affinityResolver: deps.affinityResolver ?? affinityService,
    ...(deps.affinityResolver ? {} : {affinityService}),
    onWarnLog: deps.writeLogLine,
  });
  const modelRateLimiter = new ModelRequestRateLimiter({
    optionCenter,
    ...(deps.valkeyClient ? {valkey: deps.valkeyClient} : {}),
    nowMs,
  });
  const modelRateLimitMiddleware =
    createModelRequestRateLimitMiddleware(modelRateLimiter);
  const accessTokenAuditMiddleware =
    auditLogService.createAccessTokenAuditMiddleware((raw) =>
      authzPatService.resolvePatOwnerForAudit(raw),
    );
  const tokenOperationAuditMiddleware =
    auditLogService.createTokenOperationAuditMiddleware();
  const adminWriteFallbackAuditMiddleware =
    auditLogService.createAdminWriteFallbackAuditMiddleware();

  const rateLimiters = createRateLimiterSuite({
    settings: config.rateLimits,
    valkey: deps.valkeyClient,
    nowSeconds,
    onLogError: deps.writeLogLine,
  });

  const turnstileMiddleware = createTurnstileCheckMiddleware({
    optionCenter,
    fetchFn: deps.fetchFn,
    onLogError: deps.writeLogLine,
  });

  const originGuardMiddleware = createSessionCookieOriginGuard(config);

  const wsManager =
    deps.wsManager ??
    new WsManager({
      logicalDb: extractValkeyLogicalDb(config.valkeyUrl),
      pubSubBus: deps.wsPubSubBus,
      statsTracker,
      onLog: deps.writeLogLine,
    });
  void wsManager.start().catch((err) => {
    deps.writeLogLine?.(
      `[WSMANAGER_ERR] failed to subscribe pub/sub: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  channelCache.setOnChannelClosed((channelId, reason) => {
    void wsManager.notifyChannelClosed(channelId, reason);
  });

  const wsGateway = new WsRelayGateway({
    config,
    optionCenter,
    authCache,
    tokenCache,
    channelCache,
    quotaStore,
    logService,
    wsManager,
    rateLimiters,
    notificationService,
    subscriptionHooks: effectiveSubscriptionHooks,
    requestPluginHooks: effectiveRequestPluginHooks,
    affinityResolver: deps.affinityResolver,
    fetchFn: deps.fetchFn,
    wsDialer: deps.wsDialer,
    nowSeconds,
    onLog: deps.writeLogLine,
  });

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
  const standardJsonParser = express.json({
    limit: maxBodyLimit,
    verify: (req, _res, buf) => {
      (req as express.Request & {rawBody?: string}).rawBody =
        buf.toString('utf8');
    },
  });
  const setupJsonParser = express.json({
    limit:
      config.anonymousRequestBodyLimitKb > 0
        ? `${config.anonymousRequestBodyLimitKb}kb`
        : maxBodyLimit,
  });

  // Console `/api/*` group: mounts BodyStorageCleanup + selective gzip + AccessTokenAudit BEFORE GlobalAPIRateLimit, skips StatsMiddleware.
  const apiRouter = Router();
  apiRouter.use(createRouteTagMiddleware('api'));
  apiRouter.use(bodyCleanup);
  apiRouter.use(createSelectiveGzipMiddleware({shouldSkip: isConsoleSseRoute}));
  apiRouter.use(accessTokenAuditMiddleware);
  apiRouter.use(rateLimiters.globalApi);

  // Unauthenticated POST endpoints mount AnonymousRequestBodyLimit BEFORE JSON parsing.
  apiRouter.use(
    createSetupRouter({
      db,
      setupManager,
      anonymousBodyLimitMiddleware: anonymousBodyLimit,
      jsonBodyParser: setupJsonParser,
    }),
  );
  apiRouter.use(
    createAnonymousUserPostRouter({
      userService,
      rateLimiters,
      turnstileMiddleware,
      anonymousBodyLimitMiddleware: anonymousBodyLimit,
      jsonBodyParser: setupJsonParser,
      sessionCookieSecure: config.sessionCookieSecure,
      onLogError: deps.writeLogLine,
    }),
  );

  // Remaining `/api/*` routes use standard JSON parsing.
  apiRouter.use(standardJsonParser);
  // Automatic 7-topic sync bus emitter for mutating console writes (`ROADMAP.md:418, 439`):
  // Commits `sync_<topic>` rows and advances local node watermark BEFORE sending the HTTP response!
  apiRouter.use((req, res, next) => {
    const upper = req.method.toUpperCase();
    if (upper !== 'POST' && upper !== 'DELETE') {
      next();
      return;
    }
    const subPath = (req.path || '/').split('?')[0] || '/';
    const topicsToEmit: SyncTopicName[] = [];
    if (
      subPath.startsWith('/option/model_pricing') ||
      subPath === '/option/rest_model_ratio'
    ) {
      topicsToEmit.push('options', 'models');
    } else if (
      subPath === '/option' ||
      subPath.startsWith('/option/') ||
      subPath.startsWith('/ratio_sync/') ||
      subPath.startsWith('/request_plugin')
    ) {
      if (subPath !== '/option/channel_affinity_cache') {
        topicsToEmit.push('options');
      }
    } else if (
      subPath === '/channel' ||
      subPath.startsWith('/channel/') ||
      subPath.endsWith('/bind-channel')
    ) {
      if (!/\/key$/.test(subPath) && subPath !== '/channel/fetch_models') {
        topicsToEmit.push('channels');
      }
    } else if (
      subPath.startsWith('/authz') ||
      /^\/user\/\d+\/permissions/.test(subPath) ||
      subPath === '/user/manage' ||
      /^\/user\/\d+$/.test(subPath)
    ) {
      topicsToEmit.push('authz');
    } else if (
      subPath.startsWith('/plugin/task') &&
      !subPath.endsWith('/dry_run')
    ) {
      topicsToEmit.push('plugins');
    } else if (
      subPath.startsWith('/models') ||
      subPath.startsWith('/vendors') ||
      subPath.startsWith('/prefill_group')
    ) {
      topicsToEmit.push('models');
    } else if (subPath.startsWith('/subscription/admin/plans')) {
      topicsToEmit.push('subscription_plans');
    }

    const isCustomOauthMutation = subPath.startsWith('/custom-oauth-provider');
    if (topicsToEmit.length === 0 && !isCustomOauthMutation) {
      next();
      return;
    }

    const origJson = res.json.bind(res);
    let emitted = false;
    res.json = ((body: unknown) => {
      if (!emitted && res.statusCode >= 200 && res.statusCode < 400) {
        emitted = true;
        void (async () => {
          try {
            for (const topic of topicsToEmit) {
              await clusterSync.emitSyncTopic(topic);
            }
            await clusterSync.pollSyncBusTick();
          } catch {
            // Best-effort sync bus emission
          }
          origJson(body);
        })();
        return res;
      }
      return origJson(body);
    }) as typeof res.json;

    next();
  });

  apiRouter.use(adminWriteFallbackAuditMiddleware);
  apiRouter.use(
    createPhase10ConsoleRouter({
      db,
      optionCenter,
      resolveActor,
      affinityService,
      quotaAnalytics,
      perfMetricsService,
      perfMonitor,
      clusterSync,
      taskScheduler,
      workerProxy,
      ionetService,
      currentVersion: config.version,
      logDir: config.logDir,
      ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    }),
  );
  apiRouter.use(
    createPhase8SecurityRouter({
      mfaPasskeyService,
      oauthService,
      authzPatService,
      auditLogService,
      resolveActor,
      rateLimiters,
      sessionCookieSecure: config.sessionCookieSecure,
      ...(deps.onEmailCodeDelivered
        ? {onEmailCodeDelivered: deps.onEmailCodeDelivered}
        : {}),
    }),
  );
  apiRouter.use(
    createPhase9ConsoleRouter({
      taskPluginService,
      requestPipeline: requestPluginPipeline,
      midjourneyService,
      sandboxPool: jsPluginSandboxPool,
      optionCenter,
      db,
      authzPatService,
      resolveActor,
    }),
  );
  if (deps.extraConsoleRouter) {
    apiRouter.use(deps.extraConsoleRouter);
  }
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
      nowSeconds,
    }),
  );
  apiRouter.use(
    createPricingRouter({
      pricingService,
      ratioSyncService,
      authCache,
      resolveActor,
      optionCenter,
      perfMetricsService,
    }),
  );
  apiRouter.use(
    createSubscriptionRouter({
      subscriptionService,
      resolveActor,
      verifyEpayCallback: (p) => monetizationService.verifyEpayCallback(p),
    }),
  );
  apiRouter.use(
    createMonetizationRouter({
      monetizationService,
      resolveActor,
      rateLimiters,
      turnstileMiddleware,
    }),
  );
  apiRouter.use((req, res, next) => {
    if (
      (req.method === 'POST' || req.method === 'DELETE') &&
      (req.path.startsWith('/channel') ||
        req.path.startsWith('/models') ||
        req.path.startsWith('/vendors'))
    ) {
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          pricingService.invalidateCaches();
        }
      });
    }
    next();
  });
  apiRouter.use(
    createUserAndSessionRouter({
      userService,
      authSession,
      passwordCrypto,
      resolveActor,
      rateLimiters,
      turnstileMiddleware,
      originGuardMiddleware,
      sessionCookieSecure: config.sessionCookieSecure,
      onLogError: deps.writeLogLine,
    }),
  );
  apiRouter.use(
    createTokenRouter({
      tokenService,
      logService,
      resolveActor,
      rateLimiters,
      tokenAuthDeps,
      tokenOperationAuditMiddleware,
    }),
  );
  apiRouter.use(
    createLogRouter({
      logService,
      resolveActor,
    }),
  );
  apiRouter.use(
    createChannelRouter({
      channelService,
      channelCache,
      resolveActor,
      rateLimiters,
      authzPatService,
      mfaPasskeyService,
      auditLogService,
    }),
  );
  apiRouter.use(
    createMetadataRouter({
      metadataService,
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
  billingCompatRouter.use(
    createBillingCompatHandlers({
      tokenService,
      rateLimiters,
      tokenAuthDeps,
    }),
  );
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
  relayGroupRouter.use(systemPerformanceCheckMiddleware);
  relayGroupRouter.use(decompressRequest);
  relayGroupRouter.use(bodyCleanup);
  relayGroupRouter.use(statsTracker.middleware);
  relayGroupRouter.use(
    createRelayModelsRouter({
      db,
      optionCenter,
      tokenAuthDeps,
      predictLongRunningHook: effectiveRequestPluginHooks.predictLongRunning,
    }),
  );
  if (deps.extraRelayRouter) {
    relayGroupRouter.use(deps.extraRelayRouter);
  }
  relayGroupRouter.use(
    createRelayRouter({
      authCache,
      relayService,
      tokenAuthMiddleware,
      distributeMiddleware,
      modelRateLimitMiddleware,
      resolveActor,
      requestPluginHooks: effectiveRequestPluginHooks,
    }),
  );
  relayGroupRouter.use((req, res) => {
    sendRelayNotFound(req, res);
  });

  // Phase 9 Midjourney (`/mj/*`, `/:mode/mj/*`), `/v1/tasks/*`, `/v1/videos*`, `GET /v1/responses/:id`, and dynamic native plugin routes.
  // Pre-match before running `decompressRequest` / `statsTracker` so unmatched `/v1/*` and SPA `web` routes are never double-read or double-counted!
  const phase9RootRelayRouter = Router();
  phase9RootRelayRouter.use(
    createMidjourneyRouter({
      midjourneyService,
      optionCenter,
      tokenAuthMiddleware,
      ...(deps.fetchFn ? {fetchFn: deps.fetchFn} : {}),
    }),
  );
  phase9RootRelayRouter.use(
    createPhase9RelayTaskRouter({
      taskPluginService,
      tokenAuthMiddleware,
    }),
  );
  const phase9RelayChain: RequestHandler[] = [
    createRouteTagMiddleware('relay'),
    relayCors,
    systemPerformanceCheckMiddleware,
    decompressRequest,
    bodyCleanup,
    statsTracker.middleware,
    phase9RootRelayRouter,
  ];
  app.use((req, res, next) => {
    const pathname = (req.originalUrl || req.url).split('?')[0] || req.path;
    const upperMethod = req.method.toUpperCase();
    const matchesPhase9 =
      pathname.startsWith('/mj/') ||
      /^\/(?:fast|relax|turbo)\/mj\//.test(pathname) ||
      pathname.startsWith('/v1/tasks/') ||
      pathname === '/v1/videos' ||
      pathname.startsWith('/v1/videos/') ||
      pathname.startsWith('/v1/video/generations') ||
      (upperMethod === 'GET' && /^\/v1\/responses\/[^/]+\/?$/.test(pathname)) ||
      taskPluginService.currentRoutingGeneration.dynamicRoutes.some(
        (rt) => rt.method === upperMethod && rt.regex.test(pathname),
      );
    if (!matchesPhase9) {
      next();
      return;
    }
    let idx = 0;
    const step = (err?: unknown): void => {
      if (err) {
        next(err);
        return;
      }
      if (idx >= phase9RelayChain.length) {
        next();
        return;
      }
      const mw = phase9RelayChain[idx++]!;
      try {
        mw(req, res, step);
      } catch (syncErr) {
        next(syncErr);
      }
    };
    step();
  });

  app.use(['/v1', '/v1beta', '/pg', '/mj'], relayGroupRouter);

  // Dynamic SPA & precompressed static asset fallback:
  // mounts CORS + DecompressRequest + BodyStorageCleanup + StatsMiddleware + AccessTokenAudit BEFORE GlobalStatic/GlobalWeb rate limiters.
  app.use(
    createRouteTagMiddleware('web'),
    relayCors,
    decompressRequest,
    bodyCleanup,
    statsTracker.middleware,
    accessTokenAuditMiddleware,
    createFrontendStaticAndSpaHandler({
      buildDir: config.frontendBuildDir,
      isMasterNode: config.isMasterNode,
      frontendBaseUrl: config.frontendBaseUrl,
      umamiWebsiteId: config.umamiWebsiteId,
      umamiScriptUrl: config.umamiScriptUrl,
      googleAnalyticsId: config.googleAnalyticsId,
      staticRateLimit: rateLimiters.globalStatic,
      webRateLimit: rateLimiters.globalWeb,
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

  return {
    app,
    statsTracker,
    authCache,
    authSession,
    tokenCache,
    channelCache,
    batchUpdateManager,
    quotaStore,
    notificationService,
    pricingService,
    ratioSyncService,
    subscriptionService,
    monetizationService,
    auditLogService,
    authzPatService,
    mfaPasskeyService,
    oauthService,
    modelRateLimiter,
    jsPluginSandboxPool,
    requestPluginPipeline,
    taskPluginService,
    midjourneyService,
    affinityService,
    quotaAnalytics,
    perfMetricsService,
    perfMonitor,
    clusterSync,
    taskScheduler,
    masterWorkers,
    workerProxy,
    ionetService,
    tokenAuthMiddleware,
    distributeMiddleware,
    rateLimiters,
    wsManager,
    wsGateway,
    attachWebSockets(server: http.Server) {
      wsGateway.attach(server);
    },
    dispose() {
      clusterSync.stopBackgroundLoops();
      taskScheduler.stopLoops();
      masterWorkers.stopWorkers();
      perfMonitor.stopSampling();
      quotaAnalytics.stopTimer();
      perfMetricsService.stopTimer();
      batchUpdateManager.stopTimer();
      subscriptionService.dispose();
      rateLimiters.dispose();
      channelCache.dispose();
      ownedCodeCache?.dispose();
      void jsPluginSandboxPool.dispose();
      void wsManager.drainAndClose();
    },
  };
}

/** Flush hook for buffered hourly `quota_data` rows (wired to Phase 10's analytics buffer). */
export async function saveQuotaDataCache(): Promise<void> {
  await flushRegisteredQuotaDataCache();
}

/** Options controlling graceful shutdown orchestration. */
export interface GracefulShutdownOptions {
  server: http.Server;
  shutdownTimeoutSeconds: number;
  optionCenter: OptionCenter;
  valkeyClient?: ValkeyClientLike;
  batchUpdateManager?: BatchUpdateManager;
  wsManager?: WsManager;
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

  if (options.wsManager) {
    await options.wsManager.drainAndClose();
  }

  if (options.batchUpdateManager) {
    await options.batchUpdateManager.dispose();
  }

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
  let verificationCache: HybridCache<string> | undefined;

  try {
    if (!config.skip64BitQuotaSchemaCheck) {
      await ensureUserQuotaColumnsBigInt(dbConnections.primaryDb);
    }
    await runDatabaseMigrations(dbConnections.primaryDb, config.isMasterNode);
    if (dbConnections.hasSeparateLogDb) {
      await runSeparateLogDatabaseMigrations(
        dbConnections.logDb,
        config.isMasterNode,
      );
    }

    let wsPubSubBus: ValkeyWsChannelPubSubBus | undefined;
    if (config.valkeyUrl !== '') {
      valkeyClient = await createValkeyClient(
        config.valkeyUrl,
        config.valkeyPoolSize,
      );
      wsPubSubBus = new ValkeyWsChannelPubSubBus(config.valkeyUrl);
      await wsPubSubBus.connect();
      fileLogger.writeLine(`[SYS] ${logText('Valkey connected successfully')}`);
    }

    setupCache = new HybridCache<boolean>({
      namespace: 'openrouter:setup',
      codec: createJsonCodec<boolean>(),
      valkey: valkeyClient,
      defaultTtlMs: 60_000,
    });
    verificationCache = new HybridCache<string>({
      namespace: 'openrouter:verification',
      codec: stringCodec,
      valkey: valkeyClient,
      defaultTtlMs: 10 * 60 * 1000,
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

    const passwordCrypto = new PasswordTransportCrypto(
      config.passwordLoginEncryptionEnabled,
    );
    if (config.passwordLoginEncryptionEnabled) {
      const keyRow = await ensureActiveLoginEncryptionKey(
        dbConnections.primaryDb,
        generateLoginRsaPrivateKeyPem,
      );
      passwordCrypto.loadPrivateKeyPem(keyRow.privateKeyPem);
    }

    const emailService = new EmailService({
      optionCenter,
      codeCache: verificationCache,
      onLogError: (msg) => fileLogger.writeLine(msg),
    });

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

    const channelCache = new ChannelCacheManager({
      db: dbConnections.primaryDb,
      valkey: valkeyClient,
      memoryCacheEnabled: config.memoryCacheEnabled,
      syncFrequencySeconds: config.syncFrequencySeconds,
      onLog: (line) => fileLogger.writeLine(line),
    });
    await channelCache.initChannelCacheWithSelfHealing();
    channelCache.startPeriodicSync();

    const createdApp = createApp({
      config,
      db: dbConnections.primaryDb,
      logDb: dbConnections.logDb,
      optionCenter,
      setupManager,
      valkeyClient,
      wsPubSubBus,
      channelCache,
      emailService,
      passwordCrypto,
      startClusterSyncLoops: true,
      writeLogLine: (line) => fileLogger.writeLine(line),
    });
    await createdApp.clusterSync.readStartupSyncRevisions();
    await createdApp.wsManager.start();

    const server = http.createServer(createdApp.app);
    createdApp.attachWebSockets(server);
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
          createdApp.dispose();
          setupCache?.dispose();
          verificationCache?.dispose();
          await gracefulShutdown(signal, {
            server,
            shutdownTimeoutSeconds: config.shutdownTimeoutSeconds,
            optionCenter,
            valkeyClient,
            batchUpdateManager: createdApp.batchUpdateManager,
            wsManager: createdApp.wsManager,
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
    verificationCache?.dispose();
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
