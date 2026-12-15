import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type {PasswordHashAlgorithm} from '../../framework/security/passwords.js';
import {
  resolveTrustedProxies,
  type TrustedProxiesPolicy,
} from './trusted_proxies.js';

export const DEFAULT_API_PORT = 8000;
export const DEFAULT_SERVER_ADDRESS = `http://localhost:${DEFAULT_API_PORT}`;

function formatUrlHost(rawHost: string): string {
  return rawHost.includes(':') && !rawHost.startsWith('[')
    ? `[${rawHost}]`
    : rawHost;
}

/**
 * Resolves the PostgreSQL connection URL from `POSTGRES_*` split fields
 * (or an explicit `DATABASE_URL` / `SQL_DSN` override when provided).
 */
export function resolveDatabaseUrl(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const explicit = (env.DATABASE_URL ?? env.SQL_DSN ?? '').trim();
  if (explicit) {
    return explicit;
  }

  const host = (env.POSTGRES_HOST ?? '').trim();
  const db = (env.POSTGRES_DB ?? '').trim();
  if (!host || !db) {
    return '';
  }

  const port = (env.POSTGRES_PORT ?? '').trim() || '5432';
  const user = (env.POSTGRES_USER ?? '').trim();
  const password = env.POSTGRES_PASSWORD ?? '';
  const auth = user
    ? password !== ''
      ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}@`
      : `${encodeURIComponent(user)}@`
    : '';

  return `postgres://${auth}${formatUrlHost(host)}:${port}/${encodeURIComponent(db)}`;
}

/**
 * Resolves the Valkey connection URL from `VALKEY_*` split fields
 * (or an explicit `VALKEY_URL` / `REDIS_CONN_STRING` override when provided).
 */
export function resolveValkeyUrl(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const explicit = (env.VALKEY_URL ?? env.REDIS_CONN_STRING ?? '').trim();
  if (explicit) {
    return explicit;
  }

  const host = (env.VALKEY_HOST ?? '').trim();
  if (!host) {
    return '';
  }

  const port = (env.VALKEY_PORT ?? '').trim() || '6379';
  const password = env.VALKEY_PASSWORD ?? '';
  const db = (env.VALKEY_DB ?? '').trim() || '0';
  const auth = password !== '' ? `:${encodeURIComponent(password)}@` : '';

  return `redis://${auth}${formatUrlHost(host)}:${port}/${encodeURIComponent(db)}`;
}

/** CLI overrides passed from the process entry point into configuration resolution. */
export interface CliConfigOverrides {
  port?: number;
  logDir?: string;
}

/** Rate limit tier configuration resolved from environment variables. */
export interface RateLimitTierConfig {
  readonly enabled: boolean;
  readonly limit: number;
  readonly durationSeconds: number;
}

/** All configurable basic rate-limit tiers. */
export interface RateLimitSettings {
  readonly globalApi: RateLimitTierConfig;
  readonly globalWeb: RateLimitTierConfig;
  readonly globalStatic: RateLimitTierConfig;
  readonly critical: RateLimitTierConfig;
  readonly search: RateLimitTierConfig;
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
  readonly accountPasswordHashAlgorithm: PasswordHashAlgorithm;
  readonly passwordLoginEncryptionEnabled: boolean;
  readonly userSessionActiveLimit: number;
  readonly userSessionIssuanceLimit: number;
  readonly userSessionIssuanceWindowSeconds: number;
  readonly userSessionRevokedRetentionDays: number;
  readonly userSessionHourlyAlertThreshold: number;
  readonly rateLimits: RateLimitSettings;
  readonly trustedProxies: TrustedProxiesPolicy;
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
  readonly countToken: boolean;
  readonly getMediaToken: boolean;
  readonly getMediaTokenNotStream: boolean;
  readonly forceStreamOption: boolean;
  readonly streamScannerMaxBufferMb: number;
  readonly azureDefaultApiVersion: string;
  readonly errorLogEnabled: boolean;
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

function parsePositiveIntOrDefault(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  warnings: string[],
): number {
  const parsed = parseIntOrDefault(env, key, fallback, warnings);
  if (parsed <= 0) {
    warnings.push(
      `${key}=${parsed} must be > 0; resetting to default value: ${fallback}`,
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
  if (
    !entry ||
    entry.toLowerCase() === 'null' ||
    entry.includes('\r') ||
    entry.includes('\n')
  ) {
    throw new Error(
      `invalid SESSION_COOKIE_TRUSTED_URL entry "${entry}": must be a valid HTTPS origin`,
    );
  }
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
      : rawTrustedUrls.split(',').map((item) => {
          const trimmed = item.trim();
          if (!trimmed) {
            throw new Error(
              'SESSION_COOKIE_TRUSTED_URL contains an empty entry',
            );
          }
          return normalizeTrustedOrigin(trimmed);
        });

  if (secure && trustedUrls.length === 0) {
    throw new Error(
      'SESSION_COOKIE_SECURE=true requires at least one origin in SESSION_COOKIE_TRUSTED_URL',
    );
  }

  return {secure, trustedUrls};
}

function resolvePasswordHashAlgorithm(
  env: NodeJS.ProcessEnv,
): PasswordHashAlgorithm {
  const raw = (env.ACCOUNT_PASSWORD_HASH_ALGORITHM ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'argon2id') {
    return 'argon2id';
  }
  if (raw === 'bcrypt') {
    return 'bcrypt';
  }
  throw new Error('Unsupported account password hashing configuration.');
}

/**
 * Validates and resolves all backend environment variables and CLI overrides in one place.
 */
export function loadAppConfig(
  env: NodeJS.ProcessEnv = process.env,
  cliOverrides: CliConfigOverrides = {},
): AppConfig {
  const warnings: string[] = [];

  const version = (env.VERSION ?? '').trim() || '0.0.0';
  const debug = (env.DEBUG ?? '').trim().toLowerCase() === 'true';
  const host = (env.HOST ?? '').trim();

  const cliPort = cliOverrides.port ?? DEFAULT_API_PORT;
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

  const accountPasswordHashAlgorithm = resolvePasswordHashAlgorithm(env);
  const passwordLoginEncryptionEnabled = parseBoolOrDefault(
    env,
    'PASSWORD_LOGIN_ENCRYPTION_ENABLED',
    false,
    warnings,
  );

  const userSessionActiveLimit = parsePositiveIntOrDefault(
    env,
    'USER_SESSION_ACTIVE_LIMIT',
    50,
    warnings,
  );
  const userSessionIssuanceLimit = parsePositiveIntOrDefault(
    env,
    'USER_SESSION_ISSUANCE_LIMIT',
    100,
    warnings,
  );
  const userSessionRevokedRetentionDays = parsePositiveIntOrDefault(
    env,
    'USER_SESSION_REVOKED_RETENTION_DAYS',
    7,
    warnings,
  );
  const maxIssuanceWindowSeconds = userSessionRevokedRetentionDays * 86_400;
  let userSessionIssuanceWindowSeconds = parsePositiveIntOrDefault(
    env,
    'USER_SESSION_ISSUANCE_WINDOW_SECONDS',
    86_400,
    warnings,
  );
  if (userSessionIssuanceWindowSeconds > maxIssuanceWindowSeconds) {
    warnings.push(
      `USER_SESSION_ISSUANCE_WINDOW_SECONDS (${userSessionIssuanceWindowSeconds}) exceeds USER_SESSION_REVOKED_RETENTION_DAYS (${userSessionRevokedRetentionDays}d); clamping to ${maxIssuanceWindowSeconds}`,
    );
    userSessionIssuanceWindowSeconds = maxIssuanceWindowSeconds;
  }
  const userSessionHourlyAlertThreshold = parsePositiveIntOrDefault(
    env,
    'USER_SESSION_HOURLY_ALERT_THRESHOLD',
    5000,
    warnings,
  );

  const rateLimits: RateLimitSettings = {
    globalApi: {
      enabled: parseBoolOrDefault(
        env,
        'GLOBAL_API_RATE_LIMIT_ENABLE',
        true,
        warnings,
      ),
      limit: parsePositiveIntOrDefault(
        env,
        'GLOBAL_API_RATE_LIMIT',
        360,
        warnings,
      ),
      durationSeconds: parsePositiveIntOrDefault(
        env,
        'GLOBAL_API_RATE_LIMIT_DURATION',
        180,
        warnings,
      ),
    },
    globalWeb: {
      enabled: parseBoolOrDefault(
        env,
        'GLOBAL_WEB_RATE_LIMIT_ENABLE',
        true,
        warnings,
      ),
      limit: parsePositiveIntOrDefault(
        env,
        'GLOBAL_WEB_RATE_LIMIT',
        120,
        warnings,
      ),
      durationSeconds: parsePositiveIntOrDefault(
        env,
        'GLOBAL_WEB_RATE_LIMIT_DURATION',
        180,
        warnings,
      ),
    },
    globalStatic: {
      enabled: parseBoolOrDefault(
        env,
        'GLOBAL_STATIC_RATE_LIMIT_ENABLE',
        false,
        warnings,
      ),
      limit: parsePositiveIntOrDefault(
        env,
        'GLOBAL_STATIC_RATE_LIMIT',
        1000,
        warnings,
      ),
      durationSeconds: parsePositiveIntOrDefault(
        env,
        'GLOBAL_STATIC_RATE_LIMIT_DURATION',
        180,
        warnings,
      ),
    },
    critical: {
      enabled: parseBoolOrDefault(
        env,
        'CRITICAL_RATE_LIMIT_ENABLE',
        true,
        warnings,
      ),
      limit: parsePositiveIntOrDefault(
        env,
        'CRITICAL_RATE_LIMIT',
        20,
        warnings,
      ),
      durationSeconds: parsePositiveIntOrDefault(
        env,
        'CRITICAL_RATE_LIMIT_DURATION',
        1200,
        warnings,
      ),
    },
    search: {
      enabled: parseBoolOrDefault(
        env,
        'SEARCH_RATE_LIMIT_ENABLE',
        true,
        warnings,
      ),
      limit: parsePositiveIntOrDefault(env, 'SEARCH_RATE_LIMIT', 10, warnings),
      durationSeconds: parsePositiveIntOrDefault(
        env,
        'SEARCH_RATE_LIMIT_DURATION',
        60,
        warnings,
      ),
    },
  };

  const trustedProxies = resolveTrustedProxies(env.TRUSTED_PROXIES);
  if (trustedProxies.warning) {
    warnings.push(trustedProxies.warning);
  }

  const databaseUrl = resolveDatabaseUrl(env);
  if (databaseUrl.toLowerCase().startsWith('clickhouse://')) {
    throw new Error('Primary PostgreSQL database URL cannot use ClickHouse');
  }
  const logDatabaseUrl = (env.LOG_DATABASE_URL ?? env.LOG_SQL_DSN ?? '').trim();

  const valkeyUrl = resolveValkeyUrl(env);
  const valkeyPoolSize = Math.max(
    1,
    parseIntOrDefault(env, 'REDIS_POOL_SIZE', 10, warnings),
  );

  const sourceWebBuildDir = path.resolve(
    import.meta.dirname,
    '../../../dashboard-web/build',
  );
  const defaultWebBuildDir = fs.existsSync(sourceWebBuildDir)
    ? sourceWebBuildDir
    : path.resolve(import.meta.dirname, '../../../../dashboard-web/build');
  const frontendBuildDir = path.resolve(
    (env.FRONTEND_BUILD_DIR ?? '').trim() || defaultWebBuildDir,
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

  const countToken = parseBoolOrDefault(env, 'CountToken', true, warnings);
  const getMediaToken = parseBoolOrDefault(
    env,
    'GET_MEDIA_TOKEN',
    true,
    warnings,
  );
  const getMediaTokenNotStream = parseBoolOrDefault(
    env,
    'GET_MEDIA_TOKEN_NOT_STREAM',
    false,
    warnings,
  );
  const forceStreamOption = parseBoolOrDefault(
    env,
    'FORCE_STREAM_OPTION',
    true,
    warnings,
  );
  const streamScannerMaxBufferMb = parsePositiveIntOrDefault(
    env,
    'STREAM_SCANNER_MAX_BUFFER_MB',
    128,
    warnings,
  );
  const azureDefaultApiVersion =
    (env.AZURE_DEFAULT_API_VERSION ?? '').trim() || '2025-04-01-preview';
  const errorLogEnabled = parseBoolOrDefault(
    env,
    'ERROR_LOG_ENABLED',
    false,
    warnings,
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
    accountPasswordHashAlgorithm,
    passwordLoginEncryptionEnabled,
    userSessionActiveLimit,
    userSessionIssuanceLimit,
    userSessionIssuanceWindowSeconds,
    userSessionRevokedRetentionDays,
    userSessionHourlyAlertThreshold,
    rateLimits,
    trustedProxies,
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
    countToken,
    getMediaToken,
    getMediaTokenNotStream,
    forceStreamOption,
    streamScannerMaxBufferMb,
    azureDefaultApiVersion,
    errorLogEnabled,
    umamiWebsiteId,
    umamiScriptUrl,
    googleAnalyticsId,
    startupWarnings: warnings,
  };
}
