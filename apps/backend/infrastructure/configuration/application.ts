import {randomUUID} from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  resolveTrustedProxies,
  type TrustedProxiesPolicy,
} from './trusted_proxies.js';

/** Node identity metadata reported by health and cluster sync endpoints. */
export interface NodeIdentity {
  readonly name: string;
  readonly source: 'manual' | 'hostname';
  readonly manuallyConfigured: boolean;
  readonly shouldConfigureManually: boolean;
}

/** CLI overrides passed from the process entry point into configuration resolution. */
export interface CliConfigOverrides {
  port?: number;
  logDir?: string;
}

/** Validated runtime configuration for the backend service. */
export interface AppConfig {
  readonly version: string;
  readonly debug: boolean;
  readonly host: string;
  readonly port: number;
  readonly logDir: string;
  readonly databaseUrl: string;
  readonly logDatabaseUrl: string;
  readonly valkeyUrl: string;
  readonly valkeyPoolSize: number;
  readonly sessionSecret: string;
  readonly cryptoSecret: string;
  readonly sessionCookieSecure: boolean;
  readonly sessionCookieTrustedUrls: readonly string[];
  readonly nodeType: string;
  readonly isMasterNode: boolean;
  readonly nodeIdentity: NodeIdentity;
  readonly defaultLanguage: string;
  readonly trustedProxies: TrustedProxiesPolicy;
  readonly frontendBaseUrl: string;
  readonly frontendBuildDir: string;
  readonly syncFrequencySeconds: number;
  readonly shutdownTimeoutSeconds: number;
  readonly sqlMaxIdleConns: number;
  readonly sqlMaxOpenConns: number;
  readonly sqlMaxLifetimeSeconds: number;
  readonly sqlSlowThresholdMs: number;
  readonly skip64BitQuotaSchemaCheck: boolean;
  readonly memoryCacheEnabled: boolean;
  readonly batchUpdateEnabled: boolean;
  readonly batchUpdateIntervalSeconds: number;
  readonly maxRequestBodyMb: number;
  readonly anonymousRequestBodyLimitKb: number;
  readonly relayTimeoutSeconds: number;
  readonly streamingTimeoutSeconds: number;
  readonly relayIdleConnTimeoutSeconds: number;
  readonly relayResponseHeaderTimeoutSeconds: number;
  readonly relayHttp2PingIdleTimeoutSeconds: number;
  readonly relayHttp2PingTimeoutSeconds: number;
  readonly relayMaxIdleConns: number;
  readonly relayMaxIdleConnsPerHost: number;
  readonly umamiWebsiteId: string;
  readonly umamiScriptUrl: string;
  readonly googleAnalyticsId: string;
  readonly startupWarnings: readonly string[];
}

function parseIntOrDefault(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  warnings: string[],
): number {
  const raw = env[key]?.trim();
  if (!raw) {
    return fallback;
  }
  if (!/^-?\d+$/.test(raw)) {
    warnings.push(
      `failed to parse ${key}: invalid integer "${raw}", using default value: ${fallback}`,
    );
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    warnings.push(
      `failed to parse ${key}: out-of-range integer "${raw}", using default value: ${fallback}`,
    );
    return fallback;
  }
  return parsed;
}

function parseBoolOrDefault(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: boolean,
  warnings: string[],
): boolean {
  const raw = env[key]?.trim();
  if (!raw) {
    return fallback;
  }
  const lower = raw.toLowerCase();
  if (lower === 'true' || lower === '1') {
    return true;
  }
  if (lower === 'false' || lower === '0') {
    return false;
  }
  warnings.push(
    `failed to parse ${key}: invalid boolean "${raw}", using default value: ${fallback}`,
  );
  return fallback;
}

function normalizeTrustedOrigin(entry: string): string {
  if (entry.includes('*')) {
    throw new Error(
      `invalid SESSION_COOKIE_TRUSTED_URL entry "${entry}": wildcards are not allowed`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(entry);
  } catch {
    throw new Error(
      `invalid SESSION_COOKIE_TRUSTED_URL entry "${entry}": must be a valid HTTPS origin`,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `invalid SESSION_COOKIE_TRUSTED_URL entry "${entry}": protocol must be https`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `invalid SESSION_COOKIE_TRUSTED_URL entry "${entry}": credentials are not allowed`,
    );
  }
  if (
    (parsed.pathname && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      `invalid SESSION_COOKIE_TRUSTED_URL entry "${entry}": paths, queries, and fragments are not allowed`,
    );
  }
  const portSuffix =
    parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  return `https://${parsed.hostname.toLowerCase()}${portSuffix}`;
}

function resolveSessionCookiePolicy(env: NodeJS.ProcessEnv): {
  secure: boolean;
  trustedUrls: string[];
} {
  const rawSecure = (env.SESSION_COOKIE_SECURE ?? '').trim();
  let secure = false;
  if (rawSecure !== '') {
    const lower = rawSecure.toLowerCase();
    if (lower === 'true') {
      secure = true;
    } else if (lower === 'false') {
      secure = false;
    } else {
      throw new Error(
        `SESSION_COOKIE_SECURE must be "true" or "false", got "${rawSecure}"`,
      );
    }
  }

  const rawTrustedUrls = (env.SESSION_COOKIE_TRUSTED_URL ?? '').trim();
  if (!secure && rawTrustedUrls !== '') {
    throw new Error(
      'SESSION_COOKIE_TRUSTED_URL requires SESSION_COOKIE_SECURE=true',
    );
  }
  if (secure && rawTrustedUrls === '') {
    throw new Error(
      'SESSION_COOKIE_SECURE=true requires SESSION_COOKIE_TRUSTED_URL',
    );
  }

  const trustedUrls =
    rawTrustedUrls === ''
      ? []
      : rawTrustedUrls
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
          .map(normalizeTrustedOrigin);

  if (secure && trustedUrls.length === 0) {
    throw new Error(
      'SESSION_COOKIE_SECURE=true requires at least one origin in SESSION_COOKIE_TRUSTED_URL',
    );
  }

  return {secure, trustedUrls};
}

function resolveNodeIdentity(env: NodeJS.ProcessEnv): NodeIdentity {
  const configured = (env.NODE_NAME ?? '').trim();
  if (configured !== '') {
    return {
      name: configured,
      source: 'manual',
      manuallyConfigured: true,
      shouldConfigureManually: false,
    };
  }
  return {
    name: os.hostname(),
    source: 'hostname',
    manuallyConfigured: false,
    shouldConfigureManually: true,
  };
}

/**
 * Validates and resolves all backend environment variables and CLI overrides in one place.
 */
export function loadAppConfig(
  env: NodeJS.ProcessEnv = process.env,
  cliOverrides: CliConfigOverrides = {},
): AppConfig {
  const warnings: string[] = [];

  const version = (env.VERSION ?? '').trim() || 'v0.0.0';
  const debug = (env.DEBUG ?? '').trim().toLowerCase() === 'true';
  const host = (env.HOST ?? '').trim();

  const cliPort = cliOverrides.port ?? 3000;
  const port = parseIntOrDefault(env, 'PORT', cliPort, warnings);
  if (port < 0 || port > 65535) {
    throw new Error(`Invalid listening port: ${port}`);
  }

  const logDir = path.resolve(cliOverrides.logDir ?? './logs');

  const rawSessionSecret = (env.SESSION_SECRET ?? '').trim();
  if (rawSessionSecret === 'random_string') {
    throw new Error(
      "SESSION_SECRET is set to the insecure default value 'random_string'; configure a strong secret before starting",
    );
  }
  const sessionSecret = rawSessionSecret || randomUUID();
  const cryptoSecret = (env.CRYPTO_SECRET ?? '').trim() || sessionSecret;

  const sessionCookie = resolveSessionCookiePolicy(env);
  if (!sessionCookie.secure) {
    warnings.push(
      'SESSION_COOKIE_SECURE is false; enable SESSION_COOKIE_SECURE=true in HTTPS production deployments.',
    );
  }

  const trustedProxies = resolveTrustedProxies(env.TRUSTED_PROXIES);
  if (trustedProxies.warning) {
    warnings.push(trustedProxies.warning);
  }

  const databaseUrl = (env.DATABASE_URL ?? env.SQL_DSN ?? '').trim();
  if (databaseUrl.toLowerCase().startsWith('clickhouse://')) {
    throw new Error('Primary DATABASE_URL cannot use ClickHouse');
  }
  const logDatabaseUrl = (env.LOG_DATABASE_URL ?? env.LOG_SQL_DSN ?? '').trim();

  const valkeyUrl = (env.VALKEY_URL ?? env.REDIS_CONN_STRING ?? '').trim();
  const valkeyPoolSize = Math.max(
    1,
    parseIntOrDefault(env, 'REDIS_POOL_SIZE', 10, warnings),
  );

  const nodeType = (env.NODE_TYPE ?? '').trim();
  const isMasterNode = nodeType !== 'slave';
  const nodeIdentity = resolveNodeIdentity(env);
  const defaultLanguage = (env.DEFAULT_LANGUAGE ?? '').trim();

  const frontendBaseUrl = (env.FRONTEND_BASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (isMasterNode && frontendBaseUrl !== '') {
    warnings.push('FRONTEND_BASE_URL is ignored on master node');
  }

  const frontendBuildDir = path.resolve(
    (env.FRONTEND_BUILD_DIR ?? '').trim() ||
      path.resolve(import.meta.dirname, '../../../web/build'),
  );

  const syncFrequencySeconds = Math.max(
    1,
    parseIntOrDefault(env, 'SYNC_FREQUENCY', 60, warnings),
  );
  const shutdownTimeoutSeconds = Math.max(
    1,
    parseIntOrDefault(env, 'SHUTDOWN_TIMEOUT_SECONDS', 120, warnings),
  );

  const sqlMaxIdleConns = Math.max(
    0,
    parseIntOrDefault(env, 'SQL_MAX_IDLE_CONNS', 100, warnings),
  );
  const sqlMaxOpenConns = Math.max(
    1,
    parseIntOrDefault(env, 'SQL_MAX_OPEN_CONNS', 1000, warnings),
  );
  const sqlMaxLifetimeSeconds = Math.max(
    1,
    parseIntOrDefault(env, 'SQL_MAX_LIFETIME', 60, warnings),
  );

  let sqlSlowThresholdMs = parseIntOrDefault(
    env,
    'SQL_SLOW_THRESHOLD_MS',
    200,
    warnings,
  );
  if (sqlSlowThresholdMs < 0 || sqlSlowThresholdMs > 3_600_000) {
    warnings.push(
      `SQL_SLOW_THRESHOLD_MS=${sqlSlowThresholdMs} is outside [0, 3600000]; resetting to 200`,
    );
    sqlSlowThresholdMs = 200;
  }

  const skip64BitQuotaSchemaCheck = parseBoolOrDefault(
    env,
    'SKIP_64BIT_QUOTA_SCHEMA_CHECK',
    false,
    warnings,
  );

  const rawMemoryCache = parseBoolOrDefault(
    env,
    'MEMORY_CACHE_ENABLED',
    false,
    warnings,
  );
  const memoryCacheEnabled = valkeyUrl !== '' ? true : rawMemoryCache;

  const batchUpdateEnabled = parseBoolOrDefault(
    env,
    'BATCH_UPDATE_ENABLED',
    false,
    warnings,
  );
  const batchUpdateIntervalSeconds = Math.max(
    1,
    parseIntOrDefault(env, 'BATCH_UPDATE_INTERVAL', 5, warnings),
  );

  const rawMaxBodyMb = parseIntOrDefault(
    env,
    'MAX_REQUEST_BODY_MB',
    128,
    warnings,
  );
  const maxRequestBodyMb = rawMaxBodyMb <= 0 ? 128 : rawMaxBodyMb;

  const rawAnonLimitKb = parseIntOrDefault(
    env,
    'ANONYMOUS_REQUEST_BODY_LIMIT_KB',
    512,
    warnings,
  );
  const anonymousRequestBodyLimitKb = rawAnonLimitKb < 0 ? 512 : rawAnonLimitKb;

  const relayTimeoutSeconds = Math.max(
    0,
    parseIntOrDefault(env, 'RELAY_TIMEOUT', 0, warnings),
  );
  const streamingTimeoutSeconds = Math.max(
    0,
    parseIntOrDefault(env, 'STREAMING_TIMEOUT', 300, warnings),
  );
  const relayIdleConnTimeoutSeconds = Math.max(
    0,
    parseIntOrDefault(env, 'RELAY_IDLE_CONN_TIMEOUT', 90, warnings),
  );
  const relayResponseHeaderTimeoutSeconds = Math.max(
    0,
    parseIntOrDefault(env, 'RELAY_RESPONSE_HEADER_TIMEOUT', 1800, warnings),
  );
  const relayHttp2PingIdleTimeoutSeconds = Math.max(
    0,
    parseIntOrDefault(env, 'RELAY_HTTP2_PING_IDLE_TIMEOUT', 0, warnings),
  );
  const relayHttp2PingTimeoutSeconds = Math.max(
    0,
    parseIntOrDefault(env, 'RELAY_HTTP2_PING_TIMEOUT', 15, warnings),
  );
  const relayMaxIdleConns = Math.max(
    1,
    parseIntOrDefault(env, 'RELAY_MAX_IDLE_CONNS', 500, warnings),
  );
  const relayMaxIdleConnsPerHost = Math.max(
    1,
    parseIntOrDefault(env, 'RELAY_MAX_IDLE_CONNS_PER_HOST', 100, warnings),
  );

  const umamiWebsiteId = (env.UMAMI_WEBSITE_ID ?? '').trim();
  const umamiScriptUrl =
    (env.UMAMI_SCRIPT_URL ?? '').trim() ||
    'https://analytics.umami.is/script.js';
  const googleAnalyticsId = (env.GOOGLE_ANALYTICS_ID ?? '').trim();

  return {
    version,
    debug,
    host,
    port,
    logDir,
    databaseUrl,
    logDatabaseUrl,
    valkeyUrl,
    valkeyPoolSize,
    sessionSecret,
    cryptoSecret,
    sessionCookieSecure: sessionCookie.secure,
    sessionCookieTrustedUrls: sessionCookie.trustedUrls,
    nodeType,
    isMasterNode,
    nodeIdentity,
    defaultLanguage,
    trustedProxies,
    frontendBaseUrl,
    frontendBuildDir,
    syncFrequencySeconds,
    shutdownTimeoutSeconds,
    sqlMaxIdleConns,
    sqlMaxOpenConns,
    sqlMaxLifetimeSeconds,
    sqlSlowThresholdMs,
    skip64BitQuotaSchemaCheck,
    memoryCacheEnabled,
    batchUpdateEnabled,
    batchUpdateIntervalSeconds,
    maxRequestBodyMb,
    anonymousRequestBodyLimitKb,
    relayTimeoutSeconds,
    streamingTimeoutSeconds,
    relayIdleConnTimeoutSeconds,
    relayResponseHeaderTimeoutSeconds,
    relayHttp2PingIdleTimeoutSeconds,
    relayHttp2PingTimeoutSeconds,
    relayMaxIdleConns,
    relayMaxIdleConnsPerHost,
    umamiWebsiteId,
    umamiScriptUrl,
    googleAnalyticsId,
    startupWarnings: warnings,
  };
}
