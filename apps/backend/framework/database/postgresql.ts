import * as fs from 'node:fs';
import * as path from 'node:path';
import {sql} from 'drizzle-orm';
import {drizzle, type NodePgDatabase} from 'drizzle-orm/node-postgres';
import {migrate as migrateNodePg} from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

import {logText} from '../i18n/log_text.js';

const {Pool} = pg;

/** Drizzle PostgreSQL database client type used across repositories and services. */
export type DatabaseClient = NodePgDatabase<Record<string, never>>;

/** Drizzle transaction client type passed inside `db.transaction(...)` callbacks. */
export type DatabaseTransaction = Parameters<
  Parameters<DatabaseClient['transaction']>[0]
>[0];

/** Either a root Drizzle database client or an active transaction handle. */
export type QueryExecutor = DatabaseClient | DatabaseTransaction;

/** Options for creating a PostgreSQL connection pool. */
export interface PostgresPoolOptions {
  connectionString: string;
  maxOpenConns?: number;
  maxIdleConns?: number;
  maxLifetimeSeconds?: number;
  slowThresholdMs?: number;
  debug?: boolean;
  onLog?: (level: 'warn' | 'error', message: string) => void;
}

/** Formats a PostgreSQL driver error without leaking parameter or column values when debug is off. */
export function sanitizePostgresError(error: unknown, debug = false): string {
  if (debug) {
    return error instanceof Error ? error.message : String(error);
  }
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as {code?: unknown}).code === 'string'
  ) {
    const code = (error as {code: string}).code;
    // PostgreSQL 2-character / 5-character SQLSTATE codes.
    if (/^[0-9A-Z]{5}$/.test(code)) {
      if (code === '08P01' || code === '42P05') {
        return `postgres error SQLSTATE ${code}: prepared statement conflict with a transaction-pooling proxy (PgBouncer/Neon/Supabase); other clients sharing this database must disable prepared statements, or upgrade PgBouncer to >=1.21 with max_prepared_statements enabled`;
      }
      return `postgres error SQLSTATE ${code}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/** Redacts literal constants when a raw query string has no positional parameters and debug is off. */
export function redactSqlForLog(queryText: string, debug = false): string {
  const normalized = queryText.replace(/\s+/g, ' ').trim();
  if (debug) {
    return normalized;
  }
  // Positional placeholders ($1, $2, ...) already keep bound values out of the SQL text;
  // also scrub any single-quoted string literals as defense in depth.
  return normalized.replace(/'(?:''|[^'])*'/g, "'***'");
}

/**
 * Creates a `pg.Pool` that forbids named prepared statements (`queryConfig.name`)
 * and emits redacted slow-query and SQLSTATE error logs.
 */
export function createPostgresPool(options: PostgresPoolOptions): pg.Pool {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.maxOpenConns ?? 1000,
    idleTimeoutMillis: (options.maxLifetimeSeconds ?? 60) * 1000,
  });

  const slowThresholdMs = options.slowThresholdMs ?? 200;
  const debug = options.debug ?? false;
  const emitLog =
    options.onLog ??
    ((level: 'warn' | 'error', message: string) => {
      const prefix = level === 'error' ? '[DB ERROR]' : '[DB WARN]';
      process.stderr.write(`${prefix} ${message}\n`);
    });

  const originalQuery = pool.query.bind(pool) as (
    ...args: unknown[]
  ) => Promise<unknown>;

  const wrappedQuery = async (...args: unknown[]): Promise<unknown> => {
    const first = args[0];
    if (first && typeof first === 'object' && 'name' in first) {
      const named = (first as {name?: unknown}).name;
      if (named !== undefined && named !== '') {
        throw new Error(
          'Named prepared statements are forbidden on PostgreSQL connections for PgBouncer compatibility',
        );
      }
    }

    const queryText =
      typeof first === 'string'
        ? first
        : first && typeof first === 'object' && 'text' in first
          ? String((first as {text?: unknown}).text ?? '')
          : '';

    const startedAt = performance.now();
    try {
      const result = await originalQuery(...args);
      const elapsedMs = Math.round(performance.now() - startedAt);
      if (slowThresholdMs > 0 && elapsedMs >= slowThresholdMs && queryText) {
        emitLog(
          'warn',
          logText(
            'slow SQL query (%dms): %s',
            elapsedMs,
            redactSqlForLog(queryText, debug),
          ),
        );
      }
      return result;
    } catch (error) {
      emitLog('error', sanitizePostgresError(error, debug));
      throw error;
    }
  };

  pool.query = wrappedQuery as typeof pool.query;
  return pool;
}

/** Wraps a `pg.Pool` in a Drizzle ORM client. */
export function createDrizzleDb(pool: pg.Pool): DatabaseClient {
  return drizzle({client: pool});
}

const REQUIRED_BIGINT_USER_COLUMNS = [
  'quota',
  'used_quota',
  'aff_quota',
  'aff_history',
] as const;

/**
 * Startup safety check ensuring `users` quota columns use 64-bit PostgreSQL `BIGINT` (`int8`).
 * No-ops when `users` does not exist yet on a fresh database.
 */
export async function ensureUserQuotaColumnsBigInt(
  db: DatabaseClient,
): Promise<void> {
  const tableCheck = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1
        FROM information_schema.tables
       WHERE table_schema = current_schema()
         AND table_name = 'users'
    ) AS table_exists
  `);

  const firstRow = tableCheck.rows[0] as {table_exists?: unknown} | undefined;
  const exists =
    firstRow?.table_exists === true || firstRow?.table_exists === 't';
  if (!exists) {
    return;
  }

  const columnsResult = await db.execute(sql`
    SELECT column_name, data_type, udt_name
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'users'
       AND column_name IN ('quota', 'used_quota', 'aff_quota', 'aff_history')
  `);

  const typesByColumn = new Map<string, string>();
  for (const rawRow of columnsResult.rows) {
    const row = rawRow as {
      column_name?: string;
      data_type?: string;
      udt_name?: string;
    };
    if (row.column_name) {
      const normalized = (row.data_type || row.udt_name || '')
        .trim()
        .toLowerCase();
      typesByColumn.set(row.column_name, normalized);
    }
  }

  for (const column of REQUIRED_BIGINT_USER_COLUMNS) {
    const detected = typesByColumn.get(column);
    if (!detected) {
      continue;
    }
    if (detected !== 'bigint' && detected !== 'int8') {
      throw new Error(
        `users.${column} uses ${detected}; 32-bit is not supported`,
      );
    }
  }
}

/** Default path to the centralized Drizzle SQL migrations directory (works under both `tsx` and compiled `build/`). */
const SOURCE_MIGRATIONS_FOLDER = path.resolve(
  import.meta.dirname,
  '../../services/user_service/migrations',
);
export const DEFAULT_MIGRATIONS_FOLDER = fs.existsSync(SOURCE_MIGRATIONS_FOLDER)
  ? SOURCE_MIGRATIONS_FOLDER
  : path.resolve(
      import.meta.dirname,
      '../../../services/user_service/migrations',
    );

/**
 * Runs DDL migrations on the primary PostgreSQL database when `isMasterNode` is true.
 * Slave nodes (`NODE_TYPE === 'slave'`) never execute DDL.
 */
export async function runDatabaseMigrations(
  db: DatabaseClient,
  isMasterNode: boolean,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): Promise<boolean> {
  if (!isMasterNode) {
    return false;
  }
  await migrateNodePg(db, {migrationsFolder});
  return true;
}

/** Throttled database health pinger (pings at most once every `minIntervalMs`, default 10s). */
export interface DatabasePinger {
  ping(): Promise<void>;
}

/**
 * Creates a throttled primary database pinger for `GET /api/status/test`.
 */
export function createDatabasePinger(
  db: DatabaseClient,
  minIntervalMs = 10_000,
  nowFn: () => number = () => Date.now(),
): DatabasePinger {
  let lastSuccessAt: number | undefined;
  let inFlight: Promise<void> | undefined;

  return {
    async ping(): Promise<void> {
      const now = nowFn();
      if (lastSuccessAt !== undefined && now - lastSuccessAt < minIntervalMs) {
        return;
      }
      if (inFlight) {
        return inFlight;
      }
      inFlight = (async () => {
        try {
          await db.execute(sql`SELECT 1`);
          lastSuccessAt = nowFn();
        } finally {
          inFlight = undefined;
        }
      })();
      return inFlight;
    },
  };
}

/** Bundle holding primary and log database connections and their shutdown hook. */
export interface DatabaseConnections {
  readonly primaryDb: DatabaseClient;
  readonly logDb: DatabaseClient;
  readonly hasSeparateLogDb: boolean;
  close(): Promise<void>;
}

/**
 * Initializes primary and optional separate log PostgreSQL pools.
 * Closes the separate log pool first and then the primary pool during shutdown.
 */
export function createDatabaseConnections(options: {
  databaseUrl: string;
  logDatabaseUrl?: string;
  maxOpenConns?: number;
  maxIdleConns?: number;
  maxLifetimeSeconds?: number;
  slowThresholdMs?: number;
  debug?: boolean;
}): DatabaseConnections {
  const primaryPool = createPostgresPool({
    connectionString: options.databaseUrl,
    maxOpenConns: options.maxOpenConns,
    maxIdleConns: options.maxIdleConns,
    maxLifetimeSeconds: options.maxLifetimeSeconds,
    slowThresholdMs: options.slowThresholdMs,
    debug: options.debug,
  });
  const primaryDb = createDrizzleDb(primaryPool);

  const separateLogUrl = (options.logDatabaseUrl ?? '').trim();
  const hasSeparateLogDb =
    separateLogUrl !== '' && separateLogUrl !== options.databaseUrl;

  const logPool = hasSeparateLogDb
    ? createPostgresPool({
        connectionString: separateLogUrl,
        maxOpenConns: options.maxOpenConns,
        maxIdleConns: options.maxIdleConns,
        maxLifetimeSeconds: options.maxLifetimeSeconds,
        slowThresholdMs: options.slowThresholdMs,
        debug: options.debug,
      })
    : undefined;
  const logDb = logPool ? createDrizzleDb(logPool) : primaryDb;

  return {
    primaryDb,
    logDb,
    hasSeparateLogDb,
    async close(): Promise<void> {
      if (logPool) {
        await logPool.end();
      }
      await primaryPool.end();
    },
  };
}
