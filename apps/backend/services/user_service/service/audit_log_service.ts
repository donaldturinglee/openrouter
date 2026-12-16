import {
  and,
  desc,
  eq,
  gte,
  inArray,
  lte,
  ne,
  notInArray,
  sql,
  type SQL,
} from 'drizzle-orm';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {extractAuthorizationToken} from '../../../framework/security/auth_middleware.js';
import {getRequestContext} from '../../../framework/web/request_context.js';
import {
  AUDIT_LOG_CATEGORIES,
  auditLogs,
  type AuditLogCategory,
  type AuditLogRow,
} from '../domain/audit_log.js';
import {users} from '../domain/user.js';
import {userLevel} from '../repository/user_repository.js';

const SENSITIVE_METADATA_KEYS = new Set([
  'password',
  'original_password',
  'new_password',
  'confirm_password',
  'secret',
  'totp_secret',
  'client_secret',
  'key',
  'keys',
  'token',
  'access_token',
  'refresh_token',
  'backup_code',
  'backup_codes',
  'code',
  'old_code',
  'new_code',
  'private_key',
  'api_key',
  'webhook_secret',
]);

/** Recursively scrubs plaintext credentials/secrets before persisting `audit_logs.metadata` (Rule 3). */
export function sanitizeAuditMetadata(raw: unknown, depth = 0): unknown {
  if (depth > 6 || raw === null || raw === undefined) {
    return raw;
  }
  if (typeof raw === 'string') {
    if (raw.startsWith('nap_') || raw.startsWith('sk-')) {
      return `${raw.slice(0, 6)}***`;
    }
    return raw.length > 1024 ? `${raw.slice(0, 1024)}...` : raw;
  }
  if (typeof raw !== 'object') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .slice(0, 32)
      .map((item) => sanitizeAuditMetadata(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (
      SENSITIVE_METADATA_KEYS.has(lower) ||
      lower.endsWith('_secret') ||
      lower.endsWith('_password') ||
      lower.endsWith('_token')
    ) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeAuditMetadata(v, depth + 1);
    }
  }
  return out;
}

export interface RecordAuditEventInput {
  category: AuditLogCategory;
  action: string;
  actorUserId?: number;
  actorUsername?: string;
  actorRole?: number;
  targetUserId?: number;
  targetType?: string;
  targetId?: string | number;
  authMethod?: string;
  accessTokenId?: number;
  sessionId?: string;
  status?: 'success' | 'failure' | 'denied';
  statusCode?: number;
  ip?: string;
  userAgent?: string;
  requestId?: string;
  method?: string;
  path?: string;
  metadata?: Record<string, unknown>;
}

export interface ResolvedPatOwnerForAudit {
  readonly patId: number;
  readonly userId: number;
  readonly username: string;
  readonly role: number;
  readonly expired: boolean;
  readonly userDisabled: boolean;
}

export interface AuditQueryFilter {
  page: number;
  pageSize: number;
  category?: string;
  action?: string;
  actorUserId?: number;
  targetUserId?: number;
  status?: string;
  keyword?: string;
  startTimestamp?: number;
  endTimestamp?: number;
}

export interface PublicAuditLogDto {
  id: number;
  created_at: number;
  category: string;
  action: string;
  actor_user_id: number;
  actor_username: string;
  actor_role?: number;
  target_user_id?: number;
  target_type: string;
  target_id: string;
  auth_method: string;
  access_token_id: number;
  session_id?: string;
  status: string;
  status_code: number;
  ip: string;
  user_agent: string;
  request_id: string;
  method: string;
  path: string;
  metadata: Record<string, unknown>;
}

const ADMIN_ONLY_METADATA_KEYS = new Set([
  'admin_info',
  'admin_only',
  'operator_role',
  'internal_reason',
  'casbin_subject',
  'raw_scopes',
]);

function projectAuditRow(
  row: AuditLogRow,
  selfView: boolean,
): PublicAuditLogDto {
  let parsedMeta: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(row.metadata || '{}') as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsedMeta = {...(raw as Record<string, unknown>)};
    }
  } catch {
    parsedMeta = {};
  }

  if (selfView) {
    for (const key of Object.keys(parsedMeta)) {
      if (ADMIN_ONLY_METADATA_KEYS.has(key) || key.startsWith('admin_')) {
        delete parsedMeta[key];
      }
    }
    return {
      id: row.id,
      created_at: row.createdAt,
      category: row.category,
      action: row.action,
      actor_user_id: row.actorUserId,
      actor_username: row.actorUsername,
      target_type: row.targetType,
      target_id: row.targetId,
      auth_method: row.authMethod,
      access_token_id: row.accessTokenId,
      status: row.status,
      status_code: row.statusCode,
      ip: row.ip,
      user_agent: row.userAgent,
      request_id: row.requestId,
      method: row.method,
      path: row.path,
      metadata: parsedMeta,
    };
  }

  return {
    id: row.id,
    created_at: row.createdAt,
    category: row.category,
    action: row.action,
    actor_user_id: row.actorUserId,
    actor_username: row.actorUsername,
    actor_role: row.actorRole,
    target_user_id: row.targetUserId,
    target_type: row.targetType,
    target_id: row.targetId,
    auth_method: row.authMethod,
    access_token_id: row.accessTokenId,
    session_id: row.sessionId,
    status: row.status,
    status_code: row.statusCode,
    ip: row.ip,
    user_agent: row.userAgent,
    request_id: row.requestId,
    method: row.method,
    path: row.path,
    metadata: parsedMeta,
  };
}

/** Marks an Express `Request` as having already emitted an explicit `operation` audit entry. */
export function markExplicitOperationAudited(req: Request): void {
  (
    req as Request & {_explicitOperationAudited?: boolean}
  )._explicitOperationAudited = true;
}

function wasExplicitOperationAudited(req: Request): boolean {
  return Boolean(
    (req as Request & {_explicitOperationAudited?: boolean})
      ._explicitOperationAudited,
  );
}

/**
 * Separate permanent `audit_logs` service (`ROADMAP.md:359`).
 * Writes exclusively to `audit_logs` (on `logDb` when `LOG_DATABASE_URL` is configured),
 * completely isolated from `logs` cleanup and TTL expiration.
 */
export class AuditLogService {
  private readonly logDb: DatabaseClient;
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      primaryDb: DatabaseClient;
      logDb?: DatabaseClient;
      nowSeconds?: () => number;
      onLogError?: (line: string) => void;
    },
  ) {
    this.logDb = deps.logDb ?? deps.primaryDb;
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Appends an immutable, credential-scrubbed row to `audit_logs`. */
  async record(input: RecordAuditEventInput): Promise<void> {
    try {
      const safeMeta = sanitizeAuditMetadata(input.metadata ?? {});
      await this.logDb.insert(auditLogs).values({
        createdAt: this.nowSeconds(),
        category: input.category,
        action: input.action.slice(0, 128),
        actorUserId: input.actorUserId ?? 0,
        actorUsername: (input.actorUsername ?? '').slice(0, 255),
        actorRole: input.actorRole ?? 0,
        targetUserId: input.targetUserId ?? 0,
        targetType: (input.targetType ?? '').slice(0, 64),
        targetId:
          input.targetId !== undefined
            ? String(input.targetId).slice(0, 128)
            : '',
        authMethod: (input.authMethod ?? '').slice(0, 32),
        accessTokenId: input.accessTokenId ?? 0,
        sessionId: (input.sessionId ?? '').slice(0, 64),
        status: (input.status ?? 'success').slice(0, 32),
        statusCode: input.statusCode ?? 200,
        ip: (input.ip ?? '').slice(0, 128),
        userAgent: (input.userAgent ?? '').slice(0, 512),
        requestId: (input.requestId ?? '').slice(0, 128),
        method: (input.method ?? '').slice(0, 16),
        path: (input.path ?? '').slice(0, 1024),
        metadata: JSON.stringify(safeMeta ?? {}),
      });
    } catch (error) {
      this.deps.onLogError?.(
        `[AUDIT_ERR] failed to record audit event (${input.category}/${input.action}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Helper to record an audit event directly from an Express `Request`. */
  async recordFromRequest(
    req: Request,
    input: Omit<
      RecordAuditEventInput,
      | 'ip'
      | 'userAgent'
      | 'requestId'
      | 'method'
      | 'path'
      | 'actorUserId'
      | 'actorUsername'
      | 'actorRole'
      | 'sessionId'
    > & {
      actorUserId?: number;
      actorUsername?: string;
      actorRole?: number;
      sessionId?: string;
    },
  ): Promise<void> {
    const ctx = getRequestContext(req);
    const actor = ctx.actor;
    if (input.category === 'operation') {
      markExplicitOperationAudited(req);
    }
    const sid = input.sessionId ?? actor?.sessionId ?? '';
    const derivedPatId =
      input.accessTokenId ??
      (sid.startsWith('pat:') ? Number(sid.slice(4)) || 0 : 0);
    const derivedAuthMethod =
      input.authMethod ??
      (sid.startsWith('pat:') ? 'pat' : sid ? 'session' : '');

    await this.record({
      ...input,
      actorUserId: input.actorUserId ?? actor?.userId ?? 0,
      actorUsername: input.actorUsername ?? actor?.username ?? '',
      actorRole: input.actorRole ?? actor?.role ?? 0,
      sessionId: sid,
      accessTokenId: derivedPatId,
      authMethod: derivedAuthMethod,
      ip: ctx.clientIp || req.ip || '',
      userAgent: req.header('user-agent') ?? '',
      requestId: ctx.requestId ?? '',
      method: req.method,
      path: req.originalUrl || req.url || '',
    });
  }

  /**
   * `GET /api/audit` (`ROADMAP.md:359`):
   * - Requires `admin` + `audit:read`.
   * - Root events (`actor_role >= 100` OR events targeting a root user) are strictly hidden from non-root callers!
   */
  async listAdminAuditLogs(params: {
    callerRole: number;
    filter: AuditQueryFilter;
  }): Promise<{
    items: PublicAuditLogDto[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const {callerRole, filter} = params;
    const predicates: SQL<unknown>[] = [];

    if (callerRole < USER_ROLE.ROOT) {
      // Hide all events performed by root (`actor_role >= 100`) AND events whose actor/target is a current root user!
      const rootRows = await this.deps.primaryDb
        .select({id: users.id})
        .from(users)
        .where(gte(userLevel, USER_ROLE.ROOT));
      const rootIds = rootRows.map((r) => r.id);

      predicates.push(sql`${auditLogs.actorRole} < ${USER_ROLE.ROOT}`);
      if (rootIds.length > 0) {
        predicates.push(notInArray(auditLogs.actorUserId, rootIds));
        predicates.push(notInArray(auditLogs.targetUserId, rootIds));
      }
    }

    if (
      filter.category &&
      (AUDIT_LOG_CATEGORIES as readonly string[]).includes(filter.category)
    ) {
      predicates.push(eq(auditLogs.category, filter.category));
    }
    if (filter.action && filter.action.trim() !== '') {
      predicates.push(eq(auditLogs.action, filter.action.trim()));
    }
    if (filter.actorUserId && filter.actorUserId > 0) {
      predicates.push(eq(auditLogs.actorUserId, filter.actorUserId));
    }
    if (filter.targetUserId && filter.targetUserId > 0) {
      predicates.push(eq(auditLogs.targetUserId, filter.targetUserId));
    }
    if (filter.status && filter.status.trim() !== '') {
      predicates.push(eq(auditLogs.status, filter.status.trim()));
    }
    if (filter.startTimestamp && filter.startTimestamp > 0) {
      predicates.push(gte(auditLogs.createdAt, filter.startTimestamp));
    }
    if (filter.endTimestamp && filter.endTimestamp > 0) {
      predicates.push(lte(auditLogs.createdAt, filter.endTimestamp));
    }
    if (filter.keyword && filter.keyword.trim() !== '') {
      const kw = `%${filter.keyword.trim()}%`;
      predicates.push(
        sql`(${auditLogs.action} ILIKE ${kw} OR ${auditLogs.actorUsername} ILIKE ${kw} OR ${auditLogs.path} ILIKE ${kw} OR ${auditLogs.ip} ILIKE ${kw})`,
      );
    }

    const whereClause = predicates.length > 0 ? and(...predicates) : undefined;
    const offset = (filter.page - 1) * filter.pageSize;

    const [rows, countRows] = await Promise.all([
      this.logDb
        .select()
        .from(auditLogs)
        .where(whereClause)
        .orderBy(desc(auditLogs.id))
        .limit(filter.pageSize)
        .offset(offset),
      this.logDb
        .select({count: sql<number>`count(*)::int`})
        .from(auditLogs)
        .where(whereClause),
    ]);

    return {
      items: rows.map((r) => projectAuditRow(r, false)),
      total: Number(countRows[0]?.count ?? 0),
      page: filter.page,
      page_size: filter.pageSize,
    };
  }

  /**
   * `GET /api/audit/self` (`ROADMAP.md:359`):
   * - `SelfView = true` returns only events where the caller is the actor (or self-targeted security events
   *   excluding hidden root/admin internals) and strips all admin metadata!
   */
  async listSelfAuditLogs(params: {
    userId: number;
    callerRole: number;
    filter: AuditQueryFilter;
  }): Promise<{
    items: PublicAuditLogDto[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const {userId, callerRole, filter} = params;
    const predicates: SQL<unknown>[] = [
      sql`(${auditLogs.actorUserId} = ${userId} OR (${auditLogs.targetUserId} = ${userId} AND ${auditLogs.category} = 'security'))`,
    ];
    if (callerRole < USER_ROLE.ROOT) {
      predicates.push(
        sql`(${auditLogs.actorUserId} = ${userId} OR ${auditLogs.actorRole} < ${USER_ROLE.ROOT})`,
      );
    }
    if (
      filter.category &&
      (AUDIT_LOG_CATEGORIES as readonly string[]).includes(filter.category)
    ) {
      predicates.push(eq(auditLogs.category, filter.category));
    }
    if (filter.action && filter.action.trim() !== '') {
      predicates.push(eq(auditLogs.action, filter.action.trim()));
    }
    if (filter.startTimestamp && filter.startTimestamp > 0) {
      predicates.push(gte(auditLogs.createdAt, filter.startTimestamp));
    }
    if (filter.endTimestamp && filter.endTimestamp > 0) {
      predicates.push(lte(auditLogs.createdAt, filter.endTimestamp));
    }

    const whereClause = and(...predicates);
    const offset = (filter.page - 1) * filter.pageSize;

    const [rows, countRows] = await Promise.all([
      this.logDb
        .select()
        .from(auditLogs)
        .where(whereClause)
        .orderBy(desc(auditLogs.id))
        .limit(filter.pageSize)
        .offset(offset),
      this.logDb
        .select({count: sql<number>`count(*)::int`})
        .from(auditLogs)
        .where(whereClause),
    ]);

    return {
      items: rows.map((r) => projectAuditRow(r, true)),
      total: Number(countRows[0]?.count ?? 0),
      page: filter.page,
      page_size: filter.pageSize,
    };
  }

  /**
   * `AccessTokenAudit` middleware (`ROADMAP.md:359`):
   * Mounted on `/api` AND the `web` fallback **BEFORE** rate limiting so EVERY request carrying
   * a `nap_` PAT that resolves to an owner (expired, disabled, rate-limited, or `403` rejected ones included!)
   * is recorded under `category = 'access_token'`.
   */
  createAccessTokenAuditMiddleware(
    resolvePatOwnerByRawToken: (
      rawToken: string,
    ) => Promise<ResolvedPatOwnerForAudit | null>,
  ): RequestHandler {
    return async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      const rawToken = extractAuthorizationToken(req.header('authorization'));
      if (!rawToken || !rawToken.startsWith('nap_')) {
        next();
        return;
      }

      // Guard against double-recording if `/api` falls through or re-enters
      const reqWithFlag = req as Request & {_patAuditAttached?: boolean};
      if (reqWithFlag._patAuditAttached) {
        next();
        return;
      }

      let owner: ResolvedPatOwnerForAudit | null = null;
      try {
        owner = await resolvePatOwnerByRawToken(rawToken);
      } catch {
        owner = null;
      }

      if (!owner) {
        next();
        return;
      }

      reqWithFlag._patAuditAttached = true;
      res.once('finish', () => {
        const status: 'success' | 'failure' | 'denied' =
          res.statusCode < 400
            ? 'success'
            : res.statusCode === 401 ||
                res.statusCode === 403 ||
                res.statusCode === 429
              ? 'denied'
              : 'failure';
        void this.record({
          category: 'access_token',
          action: owner.expired
            ? 'access_token.use_expired'
            : owner.userDisabled
              ? 'access_token.use_disabled_user'
              : status === 'success'
                ? 'access_token.use'
                : 'access_token.rejected',
          actorUserId: owner.userId,
          actorUsername: owner.username,
          actorRole: owner.role,
          targetUserId: owner.userId,
          targetType: 'user_access_token',
          targetId: owner.patId,
          authMethod: 'pat',
          accessTokenId: owner.patId,
          sessionId: `pat:${owner.patId}`,
          status,
          statusCode: res.statusCode,
          ip: getRequestContext(req).clientIp || req.ip || '',
          userAgent: req.header('user-agent') ?? '',
          requestId: getRequestContext(req).requestId ?? '',
          method: req.method,
          path: req.originalUrl || req.url || '',
          metadata: {
            expired: owner.expired,
            user_disabled: owner.userDisabled,
          },
        });
      });

      next();
    };
  }

  /**
   * `TokenOperationAudit` middleware (`ROADMAP.md:359`):
   * Records API key (`sk-...`) writes (`POST`/`DELETE /api/token*`) and plaintext key reveals
   * (`POST /api/token/:id/key`, `POST /api/token/batch/keys`).
   */
  createTokenOperationAuditMiddleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (req.method !== 'POST' && req.method !== 'DELETE') {
        next();
        return;
      }
      res.once('finish', () => {
        const actor = getRequestContext(req).actor;
        if (!actor) {
          return;
        }
        const subPath = req.path || '';
        let action: string;
        if (subPath.endsWith('/key') || subPath.includes('/batch/keys')) {
          action = 'token.reveal_key';
        } else if (req.method === 'DELETE' || subPath.includes('/batch')) {
          action = 'token.delete';
        } else if (subPath === '/token' || subPath === '/token/') {
          action = 'token.create';
        } else {
          action = 'token.update';
        }

        const status: 'success' | 'failure' | 'denied' =
          res.statusCode < 400
            ? 'success'
            : res.statusCode === 401 || res.statusCode === 403
              ? 'denied'
              : 'failure';

        void this.recordFromRequest(req, {
          category: 'operation',
          action,
          targetUserId: actor.userId,
          targetType: 'api_token',
          targetId: typeof req.params?.id === 'string' ? req.params.id : '',
          status,
          statusCode: res.statusCode,
          metadata: {
            body:
              req.body && typeof req.body === 'object' ? req.body : undefined,
          },
        });
      });
      next();
    };
  }

  /**
   * Automatic fallback auditing middleware for admin write endpoints (`POST`/`DELETE` on `/api/*`
   * performed by an authenticated admin or root actor when no explicit `operation` audit was recorded).
   */
  createAdminWriteFallbackAuditMiddleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (req.method !== 'POST' && req.method !== 'DELETE') {
        next();
        return;
      }
      res.once('finish', () => {
        if (wasExplicitOperationAudited(req)) {
          return;
        }
        const actor = getRequestContext(req).actor;
        if (!actor || actor.role < USER_ROLE.ADMIN) {
          return;
        }
        const cleanPath =
          (req.originalUrl || req.url || '').split('?')[0] ?? '';
        // Skip auth refresh/logout/verify ceremonies (audited under `login`/`security`)
        if (
          cleanPath.startsWith('/api/user/auth/') ||
          cleanPath.startsWith('/api/verify')
        ) {
          return;
        }

        const status: 'success' | 'failure' | 'denied' =
          res.statusCode < 400
            ? 'success'
            : res.statusCode === 401 || res.statusCode === 403
              ? 'denied'
              : 'failure';

        void this.recordFromRequest(req, {
          category: 'operation',
          action: `admin.${req.method.toLowerCase()}:${cleanPath}`,
          targetType: 'admin_endpoint',
          targetId: cleanPath,
          status,
          statusCode: res.statusCode,
          metadata: {
            admin_only: true,
            operator_role: actor.role,
            body:
              req.body && typeof req.body === 'object' ? req.body : undefined,
          },
        });
      });
      next();
    };
  }
}

export {ne, inArray};
