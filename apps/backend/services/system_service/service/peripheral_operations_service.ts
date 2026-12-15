import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import {
  type AuthenticatedActor,
  type RequestActorResolver,
  extractAuthorizationToken,
} from '../../../framework/security/auth_middleware.js';
import {sendConsoleStatusError} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../../../framework/web/request_context.js';
import type {OptionCenter} from './option_service.js';

// ============================================================================
// 1. `HeaderNavModules` Access-Gating Middleware (`ROADMAP.md:424`)
// ============================================================================

export interface HeaderNavModulePolicy {
  readonly enabled: boolean;
  readonly requireAuth: boolean;
}

export function parseHeaderNavModulePolicy(
  optionCenter: OptionCenter,
  moduleKey: string,
): HeaderNavModulePolicy {
  const raw = optionCenter.get('HeaderNavModules').trim();
  if (!raw) {
    return {enabled: true, requireAuth: false};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const found = parsed.find(
        (item): item is Record<string, unknown> =>
          Boolean(item) &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).key === moduleKey,
      );
      if (!found) {
        return {enabled: true, requireAuth: false};
      }
      return {
        enabled: found.enabled !== false && found.visible !== false,
        requireAuth: Boolean(found.requireAuth ?? found.require_auth),
      };
    }
    if (parsed && typeof parsed === 'object') {
      const entry = (parsed as Record<string, unknown>)[moduleKey];
      if (typeof entry === 'boolean') {
        return {enabled: entry, requireAuth: false};
      }
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        return {
          enabled: obj.enabled !== false && obj.visible !== false,
          requireAuth: Boolean(obj.requireAuth ?? obj.require_auth),
        };
      }
    }
  } catch {
    // Ignore malformed JSON; default to public enabled
  }
  return {enabled: true, requireAuth: false};
}

async function resolveOptionalActor(
  req: Request,
  resolveActor: RequestActorResolver,
): Promise<AuthenticatedActor | null> {
  const existing = getRequestContext(req).actor;
  if (existing) {
    return existing;
  }
  try {
    const outcome = await resolveActor(req);
    if (!outcome) return null;
    if (typeof outcome === 'object' && 'kind' in outcome) {
      if (outcome.kind === 'authenticated') {
        updateRequestContext(req, {actor: outcome.actor});
        return outcome.actor;
      }
      return null;
    }
    updateRequestContext(req, {actor: outcome});
    return outcome;
  } catch {
    return null;
  }
}

/**
 * `HeaderNavModuleAuth(moduleKey)` (`ROADMAP.md:424`):
 * - Decides whether `/api/pricing` and `/api/rankings` are public, login-only (`401`), or disabled (`403`),
 *   EXCEPT a disabled `/api/pricing` still delegates requests carrying an `Authorization` header to `RootAuth`!
 */
export function createHeaderNavModuleAuthMiddleware(params: {
  moduleKey: 'pricing' | 'rankings';
  optionCenter: OptionCenter;
  resolveActor: RequestActorResolver;
}): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const policy = parseHeaderNavModulePolicy(
        params.optionCenter,
        params.moduleKey,
      );

      if (!policy.enabled) {
        if (
          params.moduleKey === 'pricing' &&
          extractAuthorizationToken(req.header('Authorization')) !== undefined
        ) {
          const actor = await resolveOptionalActor(req, params.resolveActor);
          if (!actor) {
            sendConsoleStatusError(res, 401, 'Unauthorized');
            return;
          }
          if (actor.role < USER_ROLE.ROOT) {
            sendConsoleStatusError(res, 403, 'Root permission required');
            return;
          }
          next();
          return;
        }
        sendConsoleStatusError(
          res,
          403,
          `Module "${params.moduleKey}" is disabled`,
        );
        return;
      }

      if (policy.requireAuth) {
        const actor = await resolveOptionalActor(req, params.resolveActor);
        if (!actor) {
          sendConsoleStatusError(res, 401, 'Authentication required');
          return;
        }
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * `HeaderNavModulePublicOrUserAuth(moduleKey)` (`ROADMAP.md:424`):
 * - Gates `/api/perf-metrics` and `/api/perf-metrics/summary`.
 * - Degrades to `UserAuth` login-only (`401`) when `pricing` is disabled OR `requireAuth` is set,
 *   and **NEVER returns `403`**!
 */
export function createHeaderNavModulePublicOrUserAuthMiddleware(params: {
  moduleKey: 'pricing';
  optionCenter: OptionCenter;
  resolveActor: RequestActorResolver;
}): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const policy = parseHeaderNavModulePolicy(
        params.optionCenter,
        params.moduleKey,
      );
      if (!policy.enabled || policy.requireAuth) {
        const actor = await resolveOptionalActor(req, params.resolveActor);
        if (!actor) {
          sendConsoleStatusError(res, 401, 'Authentication required');
          return;
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

// ============================================================================
// 2. Uptime Kuma Status Proxy (`GET /api/uptime/status`, `ROADMAP.md:424`)
// ============================================================================

export async function fetchUptimeKumaStatus(params: {
  optionCenter: OptionCenter;
  fetchFn?: typeof fetch;
}): Promise<{
  enabled: boolean;
  groups: Array<{
    categoryName: string;
    slug: string;
    description?: string;
    ok: boolean;
    monitors: Array<{
      id: number | string;
      name: string;
      status: 'up' | 'down' | 'pending';
      uptime_24h: number;
    }>;
  }>;
}> {
  const enabled = params.optionCenter.getBool(
    'console_setting.uptime_kuma_enabled',
    true,
  );
  const rawGroups = params.optionCenter
    .get('console_setting.uptime_kuma_groups')
    .trim();
  if (!enabled || !rawGroups) {
    return {enabled, groups: []};
  }

  let parsed: Array<{
    categoryName: string;
    url: string;
    slug: string;
    description?: string;
  }>;
  try {
    parsed = JSON.parse(rawGroups) as typeof parsed;
  } catch {
    return {enabled, groups: []};
  }
  if (!Array.isArray(parsed)) {
    return {enabled, groups: []};
  }

  const fetchImpl = params.fetchFn ?? globalThis.fetch;
  const groupsOut: Array<{
    categoryName: string;
    slug: string;
    description?: string;
    ok: boolean;
    monitors: Array<{
      id: number | string;
      name: string;
      status: 'up' | 'down' | 'pending';
      uptime_24h: number;
    }>;
  }> = [];

  for (const g of parsed) {
    const base = (g.url || '').trim().replace(/\/+$/, '');
    try {
      const [pageRes, hbRes] = await Promise.all([
        fetchImpl(`${base}/api/status-page/${encodeURIComponent(g.slug)}`, {
          redirect: 'manual',
        }),
        fetchImpl(
          `${base}/api/status-page/heartbeat/${encodeURIComponent(g.slug)}`,
          {redirect: 'manual'},
        ),
      ]);
      if (!pageRes.ok) {
        groupsOut.push({
          categoryName: g.categoryName,
          slug: g.slug,
          ...(g.description ? {description: g.description} : {}),
          ok: false,
          monitors: [],
        });
        continue;
      }
      const pageJson = (await pageRes.json().catch(() => ({}))) as {
        publicGroupList?: Array<{
          monitorList?: Array<{id: number | string; name: string}>;
        }>;
      };
      const hbJson = hbRes.ok
        ? ((await hbRes.json().catch(() => ({}))) as {
            heartbeatList?: Record<string, Array<{status?: number}>>;
            uptimeList?: Record<string, number>;
          })
        : {};

      const monitors: Array<{
        id: number | string;
        name: string;
        status: 'up' | 'down' | 'pending';
        uptime_24h: number;
      }> = [];

      for (const pg of pageJson.publicGroupList ?? []) {
        for (const m of pg.monitorList ?? []) {
          const hbs = hbJson.heartbeatList?.[String(m.id)] ?? [];
          const last = hbs.length > 0 ? hbs[hbs.length - 1]?.status : 1;
          const uptimeRatio =
            hbJson.uptimeList?.[`${m.id}_24`] ??
            hbJson.uptimeList?.[String(m.id)] ??
            1;
          monitors.push({
            id: m.id,
            name: m.name,
            status: last === 1 ? 'up' : last === 0 ? 'down' : 'pending',
            uptime_24h: Number((Number(uptimeRatio) * 100).toFixed(2)),
          });
        }
      }

      groupsOut.push({
        categoryName: g.categoryName,
        slug: g.slug,
        ...(g.description ? {description: g.description} : {}),
        ok: true,
        monitors,
      });
    } catch {
      groupsOut.push({
        categoryName: g.categoryName,
        slug: g.slug,
        ...(g.description ? {description: g.description} : {}),
        ok: false,
        monitors: [],
      });
    }
  }

  return {enabled, groups: groupsOut};
}

// ============================================================================
// 3. Worker Proxy (`WorkerUrl`, `WorkerValidKey`, `WorkerAllowHttpImageRequestEnabled`, `ROADMAP.md:424`)
// ============================================================================

export class WorkerProxyService {
  constructor(
    private readonly deps: {
      optionCenter: OptionCenter;
      fetchFn?: typeof fetch;
    },
  ) {}

  private getWorkerConfig(): {
    workerUrl: string;
    validKey: string;
    allowHttpImage: boolean;
  } {
    const workerUrl = this.deps.optionCenter
      .get('WorkerUrl')
      .trim()
      .replace(/\/+$/, '');
    const validKey = this.deps.optionCenter.get('WorkerValidKey').trim();
    const allowHttpImage = this.deps.optionCenter.getBool(
      'WorkerAllowHttpImageRequestEnabled',
      false,
    );
    if (!workerUrl) {
      throw new ResponseError({
        statusCode: 400,
        message: 'WorkerUrl is not configured',
      });
    }
    return {workerUrl, validKey, allowHttpImage};
  }

  async proxyImageFetch(targetUrl: string): Promise<{
    contentType: string;
    body: Buffer;
  }> {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid image URL',
      });
    }
    const cfg = this.getWorkerConfig();
    if (parsed.protocol === 'http:' && !cfg.allowHttpImage) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Plain HTTP image requests are disabled (WorkerAllowHttpImageRequestEnabled is false)',
      });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ResponseError({
        statusCode: 400,
        message: 'Unsupported image URL protocol',
      });
    }

    const fetchImpl = this.deps.fetchFn ?? globalThis.fetch;
    const resp = await fetchImpl(cfg.workerUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.validKey ? {authorization: `Bearer ${cfg.validKey}`} : {}),
      },
      body: JSON.stringify({action: 'fetch_image', url: targetUrl}),
      redirect: 'manual',
    });
    if (!resp.ok) {
      throw new ResponseError({
        statusCode: 502,
        message: `Worker image proxy failed with HTTP ${resp.status}`,
      });
    }
    return {
      contentType:
        resp.headers.get('content-type') || 'application/octet-stream',
      body: Buffer.from(await resp.arrayBuffer()),
    };
  }

  async proxyNotification(payload: {
    channel: 'webhook' | 'bark' | 'gotify';
    targetUrl: string;
    body: Record<string, unknown>;
  }): Promise<{delivered: boolean; status: number}> {
    const cfg = this.getWorkerConfig();
    const fetchImpl = this.deps.fetchFn ?? globalThis.fetch;
    const resp = await fetchImpl(cfg.workerUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.validKey ? {authorization: `Bearer ${cfg.validKey}`} : {}),
      },
      body: JSON.stringify({
        action: 'notify',
        channel: payload.channel,
        url: payload.targetUrl,
        payload: payload.body,
      }),
      redirect: 'manual',
    });
    return {delivered: resp.ok, status: resp.status};
  }
}

// ============================================================================
// 4. Version `update-checker` (`ROADMAP.md:424`)
// ============================================================================

export async function checkLatestVersionUpdate(params: {
  currentVersion: string;
  optionCenter: OptionCenter;
  fetchFn?: typeof fetch;
}): Promise<{
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_url: string;
}> {
  const enabled = params.optionCenter.getBool('UpdateCheckerEnabled', true);
  if (!enabled) {
    return {
      current_version: params.currentVersion,
      latest_version: params.currentVersion,
      has_update: false,
      release_url: '',
    };
  }
  const feedUrl =
    params.optionCenter.get('UpdateCheckerFeedUrl').trim() ||
    'https://api.github.com/repos/QuantumNous/new-api/releases/latest';
  try {
    const fetchImpl = params.fetchFn ?? globalThis.fetch;
    const resp = await fetchImpl(feedUrl, {
      headers: {Accept: 'application/json'},
      redirect: 'manual',
    });
    if (resp.ok) {
      const json = (await resp.json()) as {
        tag_name?: string;
        html_url?: string;
      };
      const latest = (json.tag_name ?? '').trim() || params.currentVersion;
      return {
        current_version: params.currentVersion,
        latest_version: latest,
        has_update: latest !== params.currentVersion,
        release_url: json.html_url ?? '',
      };
    }
  } catch {
    // Offline / air-gapped safe fallback
  }
  return {
    current_version: params.currentVersion,
    latest_version: params.currentVersion,
    has_update: false,
    release_url: '',
  };
}
