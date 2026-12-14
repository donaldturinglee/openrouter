import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {sql} from 'drizzle-orm';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import type {OptionCenter} from './option_service.js';

// ============================================================================
// 1. `SystemPerformanceCheck` Overload Protection Middleware (`ROADMAP.md:414`)
// ============================================================================

export interface SystemResourceSample {
  readonly cpuPercent: number;
  readonly memoryPercent: number;
  readonly diskPercent: number;
  readonly sampledAtMs: number;
}

export type SystemResourceSampler = () =>
  | Promise<Omit<SystemResourceSample, 'sampledAtMs'>>
  | Omit<SystemResourceSample, 'sampledAtMs'>;

function readCgroupMemoryPercent(): number | null {
  try {
    // cgroup v2 (`/sys/fs/cgroup/memory.current` & `memory.max`)
    if (
      fs.existsSync('/sys/fs/cgroup/memory.current') &&
      fs.existsSync('/sys/fs/cgroup/memory.max')
    ) {
      const curStr = fs
        .readFileSync('/sys/fs/cgroup/memory.current', 'utf8')
        .trim();
      const maxStr = fs
        .readFileSync('/sys/fs/cgroup/memory.max', 'utf8')
        .trim();
      if (maxStr !== 'max') {
        const cur = Number(curStr);
        const max = Number(maxStr);
        if (Number.isFinite(cur) && Number.isFinite(max) && max > 0) {
          return Math.min(100, Math.max(0, (cur / max) * 100));
        }
      }
    }
    // cgroup v1 fallback
    if (
      fs.existsSync('/sys/fs/cgroup/memory/memory.usage_in_bytes') &&
      fs.existsSync('/sys/fs/cgroup/memory/memory.limit_in_bytes')
    ) {
      const cur = Number(
        fs
          .readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8')
          .trim(),
      );
      const max = Number(
        fs
          .readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8')
          .trim(),
      );
      if (
        Number.isFinite(cur) &&
        Number.isFinite(max) &&
        max > 0 &&
        max < 1e18
      ) {
        return Math.min(100, Math.max(0, (cur / max) * 100));
      }
    }
  } catch {
    // Fall back to host OS memory
  }
  return null;
}

function readDiskUsagePercent(targetDir: string): number {
  try {
    const resolved =
      targetDir && fs.existsSync(targetDir) ? targetDir : os.tmpdir();
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(resolved);
      const total = Number(stat.blocks) * Number(stat.bsize);
      const avail = Number(stat.bavail) * Number(stat.bsize);
      if (Number.isFinite(total) && total > 0 && Number.isFinite(avail)) {
        return Math.min(100, Math.max(0, ((total - avail) / total) * 100));
      }
    }
  } catch {
    // Fallback when statfs is unavailable
  }
  return 0;
}

/**
 * `SystemPerformanceMonitor` (`ROADMAP.md:414`):
 * - Samples CPU, memory, and disk every 5 seconds (cgroup-aware with host fallback).
 * - Protection trips after **3 consecutive samples (15s)** over threshold (`90%/90%/95%` default).
 * - Resets immediately on **1 normal sample**.
 * - Ignores samples older than **30 seconds**.
 */
export class SystemPerformanceMonitor {
  private lastCpuTimes: {idle: number; total: number} | null = null;
  private latestSample: SystemResourceSample | null = null;
  private consecutiveOverThreshold = 0;
  private tripped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private totalRequestsChecked = 0;
  private totalRejectedOverload = 0;
  private readonly nowMs: () => number;

  constructor(
    private readonly deps: {
      optionCenter: OptionCenter;
      sampler?: SystemResourceSampler;
      nowMs?: () => number;
    },
  ) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  private sampleHostCpuPercent(): number {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      idle += cpu.times.idle;
      total +=
        cpu.times.user +
        cpu.times.nice +
        cpu.times.sys +
        cpu.times.irq +
        cpu.times.idle;
    }
    if (!this.lastCpuTimes) {
      this.lastCpuTimes = {idle, total};
      return 0;
    }
    const idleDelta = idle - this.lastCpuTimes.idle;
    const totalDelta = total - this.lastCpuTimes.total;
    this.lastCpuTimes = {idle, total};
    if (totalDelta <= 0) {
      return 0;
    }
    return Math.min(
      100,
      Math.max(0, ((totalDelta - idleDelta) / totalDelta) * 100),
    );
  }

  private defaultSample(): Omit<SystemResourceSample, 'sampledAtMs'> {
    const cpuPercent = this.sampleHostCpuPercent();
    const cgroupMem = readCgroupMemoryPercent();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const memoryPercent =
      cgroupMem ??
      (totalMem > 0
        ? Math.min(100, Math.max(0, ((totalMem - freeMem) / totalMem) * 100))
        : 0);
    const diskPath =
      this.deps.optionCenter
        .get('performance_setting.disk_cache_path')
        .trim() || os.tmpdir();
    const diskPercent = readDiskUsagePercent(diskPath);
    return {
      cpuPercent: Number(cpuPercent.toFixed(2)),
      memoryPercent: Number(memoryPercent.toFixed(2)),
      diskPercent: Number(diskPercent.toFixed(2)),
    };
  }

  startSampling(intervalMs = 5000): void {
    this.stopSampling();
    void this.takeSample();
    this.timer = setInterval(() => {
      void this.takeSample();
    }, intervalMs);
    this.timer.unref?.();
  }

  stopSampling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async takeSample(
    manualSample?: Omit<SystemResourceSample, 'sampledAtMs'>,
  ): Promise<SystemResourceSample> {
    const raw =
      manualSample ??
      (this.deps.sampler ? await this.deps.sampler() : this.defaultSample());
    const sample: SystemResourceSample = {
      cpuPercent: raw.cpuPercent,
      memoryPercent: raw.memoryPercent,
      diskPercent: raw.diskPercent,
      sampledAtMs: this.nowMs(),
    };
    this.latestSample = sample;

    if (
      !this.deps.optionCenter.getBool(
        'performance_setting.monitor_enabled',
        true,
      )
    ) {
      this.consecutiveOverThreshold = 0;
      this.tripped = false;
      return sample;
    }

    const cpuThresh = this.deps.optionCenter.getInt(
      'performance_setting.monitor_cpu_threshold',
      90,
    );
    const memThresh = this.deps.optionCenter.getInt(
      'performance_setting.monitor_memory_threshold',
      90,
    );
    const diskThresh = this.deps.optionCenter.getInt(
      'performance_setting.monitor_disk_threshold',
      95,
    );

    const exceeded =
      sample.cpuPercent > cpuThresh ||
      sample.memoryPercent > memThresh ||
      sample.diskPercent > diskThresh;

    if (exceeded) {
      this.consecutiveOverThreshold += 1;
      if (this.consecutiveOverThreshold >= 3) {
        this.tripped = true;
      }
    } else {
      // Resets on ONE normal sample (`ROADMAP.md:414`)!
      this.consecutiveOverThreshold = 0;
      this.tripped = false;
    }

    return sample;
  }

  isOverloaded(): boolean {
    if (
      !this.deps.optionCenter.getBool(
        'performance_setting.monitor_enabled',
        true,
      )
    ) {
      return false;
    }
    if (!this.tripped || !this.latestSample) {
      return false;
    }
    // Ignore samples older than 30 seconds (`ROADMAP.md:414`)!
    if (this.nowMs() - this.latestSample.sampledAtMs > 30_000) {
      return false;
    }
    return true;
  }

  getSnapshot(): {
    sample: SystemResourceSample;
    tripped: boolean;
    consecutive_over_threshold: number;
    total_checked: number;
    total_rejected_overload: number;
  } {
    const sample = this.latestSample ?? {
      ...this.defaultSample(),
      sampledAtMs: this.nowMs(),
    };
    return {
      sample,
      tripped: this.isOverloaded(),
      consecutive_over_threshold: this.consecutiveOverThreshold,
      total_checked: this.totalRequestsChecked,
      total_rejected_overload: this.totalRejectedOverload,
    };
  }

  resetStats(): void {
    this.totalRequestsChecked = 0;
    this.totalRejectedOverload = 0;
  }

  /**
   * `SystemPerformanceCheck` Express middleware (`ROADMAP.md:414`):
   * Returns HTTP `503` in Anthropic Claude error envelope on `/v1/messages*`,
   * and OpenAI error envelope elsewhere.
   */
  createMiddleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      this.totalRequestsChecked += 1;
      if (!this.isOverloaded()) {
        next();
        return;
      }
      this.totalRejectedOverload += 1;
      const pathname = (req.originalUrl || req.url).split('?')[0] || req.path;
      const msg =
        'Server is temporarily overloaded due to high system resource utilization; please retry shortly';

      if (pathname === '/v1/messages' || pathname.startsWith('/v1/messages/')) {
        res.status(503).json({
          type: 'error',
          error: {
            type: 'overloaded_error',
            message: msg,
          },
        });
        return;
      }

      res.status(503).json({
        error: {
          message: msg,
          type: 'server_error',
          param: '',
          code: 'system_overloaded',
        },
      });
    };
  }
}

// ============================================================================
// 2. Separate Log Database (`LOG_DATABASE_URL`) & ClickHouse `MergeTree` DDL (`ROADMAP.md:413, 439`)
// ============================================================================

/**
 * Migrates ONLY `logs` and `audit_logs` on a separate `LOG_DATABASE_URL` PostgreSQL instance (`ROADMAP.md:413`).
 * Never creates user, billing, channel, or credential tables on the log database,
 * and NEVER attaches any automatic retention/TTL deletion to `audit_logs`.
 */
export async function runSeparateLogDatabaseMigrations(
  logDb: DatabaseClient,
  isMasterNode: boolean,
): Promise<boolean> {
  if (!isMasterNode) {
    return false;
  }

  await logDb.execute(sql`
    CREATE TABLE IF NOT EXISTS "logs" (
      "id" serial PRIMARY KEY NOT NULL,
      "user_id" integer DEFAULT 0 NOT NULL,
      "created_at" bigint DEFAULT 0 NOT NULL,
      "type" integer DEFAULT 0 NOT NULL,
      "content" text DEFAULT '' NOT NULL,
      "username" varchar(191) DEFAULT '' NOT NULL,
      "token_name" varchar(191) DEFAULT '' NOT NULL,
      "model_name" varchar(191) DEFAULT '' NOT NULL,
      "quota" bigint DEFAULT 0 NOT NULL,
      "prompt_tokens" integer DEFAULT 0 NOT NULL,
      "completion_tokens" integer DEFAULT 0 NOT NULL,
      "use_time" integer DEFAULT 0 NOT NULL,
      "is_stream" boolean DEFAULT false NOT NULL,
      "channel_id" integer DEFAULT 0 NOT NULL,
      "token_id" integer DEFAULT 0 NOT NULL,
      "group" varchar(64) DEFAULT '' NOT NULL,
      "ip" varchar(64) DEFAULT '' NOT NULL,
      "other" text DEFAULT '' NOT NULL,
      "request_id" varchar(64) DEFAULT '' NOT NULL,
      "upstream_request_id" varchar(128) DEFAULT '' NOT NULL
    )
  `);
  await logDb.execute(
    sql`CREATE INDEX IF NOT EXISTS "idx_logs_created_at" ON "logs" ("created_at")`,
  );
  await logDb.execute(
    sql`CREATE INDEX IF NOT EXISTS "idx_logs_user_created_at" ON "logs" ("user_id", "created_at")`,
  );

  // `audit_logs` is permanent and MUST NEVER expire or have a TTL (`ROADMAP.md:413, 439`)!
  await logDb.execute(sql`
    CREATE TABLE IF NOT EXISTS "audit_logs" (
      "id" bigserial PRIMARY KEY NOT NULL,
      "created_at" bigint DEFAULT 0 NOT NULL,
      "category" varchar(32) NOT NULL,
      "action" varchar(128) NOT NULL,
      "actor_user_id" integer DEFAULT 0 NOT NULL,
      "actor_username" varchar(255) DEFAULT '' NOT NULL,
      "actor_role" integer DEFAULT 0 NOT NULL,
      "target_user_id" integer DEFAULT 0 NOT NULL,
      "target_type" varchar(64) DEFAULT '' NOT NULL,
      "target_id" varchar(128) DEFAULT '' NOT NULL,
      "auth_method" varchar(32) DEFAULT '' NOT NULL,
      "access_token_id" integer DEFAULT 0 NOT NULL,
      "session_id" varchar(64) DEFAULT '' NOT NULL,
      "status" varchar(32) DEFAULT 'success' NOT NULL,
      "status_code" integer DEFAULT 200 NOT NULL,
      "ip" varchar(128) DEFAULT '' NOT NULL,
      "user_agent" text DEFAULT '' NOT NULL,
      "request_id" varchar(128) DEFAULT '' NOT NULL,
      "method" varchar(16) DEFAULT '' NOT NULL,
      "path" text DEFAULT '' NOT NULL,
      "metadata" text DEFAULT '{}' NOT NULL
    )
  `);
  await logDb.execute(
    sql`CREATE INDEX IF NOT EXISTS "idx_audit_logs_created_at" ON "audit_logs" ("created_at")`,
  );

  return true;
}

/**
 * Generates ClickHouse `MergeTree` DDL for separate ClickHouse log storage (`ROADMAP.md:413, 439`):
 * - `logs` applies `TTL toDateTime(created_at) + INTERVAL <ttlDays> DAY` when `ttlDays > 0`.
 * - **`audit_logs` MUST NEVER HAVE A TTL** regardless of `LOG_SQL_CLICKHOUSE_TTL_DAYS`!
 */
export function buildClickHouseLogTablesDdl(params: {ttlDays?: number}): {
  logsDdl: string;
  auditLogsDdl: string;
} {
  const ttlDays = Math.max(0, Math.trunc(params.ttlDays ?? 0));
  const ttlClause =
    ttlDays > 0 ? `\nTTL toDateTime(created_at) + INTERVAL ${ttlDays} DAY` : '';

  const logsDdl = `CREATE TABLE IF NOT EXISTS logs (
  id UInt64,
  user_id Int32,
  created_at Int64,
  type Int32,
  content String,
  username String,
  token_name String,
  model_name String,
  quota Int64,
  prompt_tokens Int32,
  completion_tokens Int32,
  use_time Int32,
  is_stream UInt8,
  channel_id Int32,
  token_id Int32,
  group String,
  ip String,
  other String,
  request_id String,
  upstream_request_id String
) ENGINE = MergeTree()
ORDER BY (created_at, user_id, id)${ttlClause};`;

  // INVARIANT: `audit_logs` NEVER contains a `TTL` clause!
  const auditLogsDdl = `CREATE TABLE IF NOT EXISTS audit_logs (
  id UInt64,
  created_at Int64,
  category String,
  action String,
  actor_user_id Int32,
  actor_username String,
  actor_role Int32,
  target_user_id Int32,
  target_type String,
  target_id String,
  auth_method String,
  access_token_id Int32,
  session_id String,
  status String,
  status_code Int32,
  ip String,
  user_agent String,
  request_id String,
  method String,
  path String,
  metadata String
) ENGINE = MergeTree()
ORDER BY (created_at, actor_user_id, id);`;

  return {logsDdl, auditLogsDdl};
}

// ============================================================================
// 3. Per-User NDJSON Log Export Concurrency Lock & Time-Span Guard (`ROADMAP.md:413`)
// ============================================================================

export class LogExportConcurrencyGuard {
  private readonly activeExportsByUser = new Set<number>();

  acquire(params: {
    userId: number;
    isSelfExport: boolean;
    startTimestamp?: number;
    endTimestamp?: number;
    optionCenter: OptionCenter;
    nowSeconds: number;
  }): () => void {
    if (
      params.isSelfExport &&
      !params.optionCenter.getBool('log_setting.user_export_enabled', true)
    ) {
      throw new ResponseError({
        statusCode: 403,
        message: 'User log export is disabled by administrator',
      });
    }

    const maxRangeDays = Math.max(
      1,
      params.optionCenter.getInt('log_setting.max_range_days', 365),
    );
    const start =
      params.startTimestamp ??
      params.nowSeconds - Math.min(30, maxRangeDays) * 86400;
    const end = params.endTimestamp ?? params.nowSeconds;
    if (end < start) {
      throw new ResponseError({
        statusCode: 400,
        message: 'end_timestamp must be >= start_timestamp',
      });
    }
    if (end - start > maxRangeDays * 86400) {
      throw new ResponseError({
        statusCode: 400,
        message: `Export time span exceeds maximum allowed range of ${maxRangeDays} days`,
      });
    }

    if (this.activeExportsByUser.has(params.userId)) {
      throw new ResponseError({
        statusCode: 429,
        code: 'EXPORT_ALREADY_IN_PROGRESS',
        message: 'Another log export is already in progress for this user',
      });
    }

    this.activeExportsByUser.add(params.userId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeExportsByUser.delete(params.userId);
    };
  }
}

// ============================================================================
// 4. Rolling Server Log Reader & Disk Cache Inspector (`/api/performance/*`, `ROADMAP.md:413`)
// ============================================================================

export function inspectDiskCacheDirectory(optionCenter: OptionCenter): {
  enabled: boolean;
  threshold_mb: number;
  max_size_mb: number;
  path: string;
  file_count: number;
  total_bytes: number;
  disk_usage_percent: number;
} {
  const enabled = optionCenter.getBool(
    'performance_setting.disk_cache_enabled',
    false,
  );
  const thresholdMb = optionCenter.getInt(
    'performance_setting.disk_cache_threshold_mb',
    10,
  );
  const maxSizeMb = optionCenter.getInt(
    'performance_setting.disk_cache_max_size_mb',
    1024,
  );
  const configuredPath = optionCenter
    .get('performance_setting.disk_cache_path')
    .trim();
  const effectivePath =
    configuredPath || path.join(os.tmpdir(), 'openrouter-body-cache');

  let fileCount = 0;
  let totalBytes = 0;
  try {
    if (fs.existsSync(effectivePath)) {
      for (const entry of fs.readdirSync(effectivePath, {
        withFileTypes: true,
      })) {
        if (entry.isFile()) {
          fileCount += 1;
          totalBytes += fs.statSync(path.join(effectivePath, entry.name)).size;
        }
      }
    }
  } catch {
    // Ignore transient FS errors
  }

  return {
    enabled,
    threshold_mb: thresholdMb,
    max_size_mb: maxSizeMb,
    path: effectivePath,
    file_count: fileCount,
    total_bytes: totalBytes,
    disk_usage_percent: Number(readDiskUsagePercent(effectivePath).toFixed(2)),
  };
}

export function readRollingServerLogFiles(params: {
  logDir: string;
  filename?: string;
  tailLines?: number;
}): {
  files: Array<{name: string; size_bytes: number; modified_at: number}>;
  selected_file: string;
  lines: string[];
} {
  const files: Array<{name: string; size_bytes: number; modified_at: number}> =
    [];
  try {
    if (params.logDir && fs.existsSync(params.logDir)) {
      for (const entry of fs.readdirSync(params.logDir, {
        withFileTypes: true,
      })) {
        if (entry.isFile() && entry.name.endsWith('.log')) {
          const st = fs.statSync(path.join(params.logDir, entry.name));
          files.push({
            name: entry.name,
            size_bytes: st.size,
            modified_at: Math.floor(st.mtimeMs / 1000),
          });
        }
      }
    }
  } catch {
    // Ignore missing log directory
  }
  files.sort((a, b) => b.modified_at - a.modified_at);

  const requested = params.filename ? path.basename(params.filename) : '';
  const selected =
    files.find((f) => f.name === requested)?.name ?? files[0]?.name ?? '';
  const maxLines = Math.min(
    1000,
    Math.max(10, Math.trunc(params.tailLines ?? 200)),
  );

  let lines: string[] = [];
  if (selected && params.logDir) {
    try {
      const fullPath = path.join(params.logDir, selected);
      const content = fs.readFileSync(fullPath, 'utf8');
      lines = content.split(/\r?\n/).filter(Boolean).slice(-maxLines);
    } catch {
      lines = [];
    }
  }

  return {
    files,
    selected_file: selected,
    lines,
  };
}
