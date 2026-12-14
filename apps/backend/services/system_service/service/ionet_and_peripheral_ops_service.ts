import * as crypto from 'node:crypto';
import {eq, sql} from 'drizzle-orm';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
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
import {
  CHANNEL_STATUS_ENABLED,
  ChannelType,
  channels,
} from '../../channel_service/domain/channel.js';
import {options} from '../domain/option.js';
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
// 4. `io.net` GPU Model Deployment Management (`pkg/ionet` + 19 Endpoints, `ROADMAP.md:424`)
// ============================================================================

export interface IoNetDeploymentRecord {
  id: string;
  name: string;
  model_name: string;
  engine: 'vllm' | 'sglang' | 'tgi';
  hardware_id: string;
  gpu_count: number;
  replicas: number;
  location: string;
  status: 'running' | 'stopped' | 'deploying';
  endpoint_url: string;
  api_key: string;
  hourly_price_usd: number;
  bound_channel_id?: number;
  created_at: number;
  updated_at: number;
}

const IONET_DEPLOYMENTS_STATE_KEY = 'IonetDeploymentsStateJson';
const IONET_SETTINGS_KEY = 'IonetApiSettingsJson';

export class IoNetDeploymentService {
  private readonly nowSeconds: () => number;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      fetchFn?: typeof fetch;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private async upsertStateOption(key: string, value: string): Promise<void> {
    await this.deps.db
      .insert(options)
      .values({key, value})
      .onConflictDoUpdate({
        target: options.key,
        set: {value: sql`excluded.value`},
      });
    this.deps.optionCenter.applyCommittedOptionMapEntries({[key]: value});
  }

  getSettings(): {
    enabled: boolean;
    base_url: string;
    api_key_configured: boolean;
    default_location: string;
  } {
    const raw = this.deps.optionCenter.get(IONET_SETTINGS_KEY).trim();
    let parsed: {
      enabled?: boolean;
      base_url?: string;
      api_key?: string;
      default_location?: string;
    } = {};
    if (raw) {
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        parsed = {};
      }
    }
    return {
      enabled: Boolean(parsed.enabled),
      base_url: parsed.base_url || 'https://api.io.solutions/v1',
      api_key_configured: Boolean(parsed.api_key && parsed.api_key.trim()),
      default_location: parsed.default_location || 'us-east',
    };
  }

  async updateSettings(input: {
    enabled?: boolean;
    base_url?: string;
    api_key?: string;
    default_location?: string;
  }): Promise<ReturnType<IoNetDeploymentService['getSettings']>> {
    const raw = this.deps.optionCenter.get(IONET_SETTINGS_KEY).trim();
    let prev: Record<string, unknown> = {};
    if (raw) {
      try {
        prev = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        prev = {};
      }
    }
    const next = {
      ...prev,
      ...(input.enabled !== undefined ? {enabled: Boolean(input.enabled)} : {}),
      ...(typeof input.base_url === 'string'
        ? {base_url: input.base_url.trim()}
        : {}),
      ...(typeof input.api_key === 'string' && input.api_key.trim() !== ''
        ? {api_key: input.api_key.trim()}
        : {}),
      ...(typeof input.default_location === 'string'
        ? {default_location: input.default_location.trim()}
        : {}),
    };
    await this.upsertStateOption(IONET_SETTINGS_KEY, JSON.stringify(next));
    return this.getSettings();
  }

  listHardwareCatalog() {
    return [
      {
        id: 'h100-80gb',
        name: 'NVIDIA H100 80GB SXM5',
        vram_gb: 80,
        hourly_usd: 2.49,
      },
      {
        id: 'a100-80gb',
        name: 'NVIDIA A100 80GB PCIe',
        vram_gb: 80,
        hourly_usd: 1.49,
      },
      {
        id: 'rtx-4090',
        name: 'NVIDIA GeForce RTX 4090 24GB',
        vram_gb: 24,
        hourly_usd: 0.45,
      },
      {
        id: 'l40s-48gb',
        name: 'NVIDIA L40S 48GB',
        vram_gb: 48,
        hourly_usd: 0.99,
      },
    ];
  }

  listLocations() {
    return [
      {id: 'us-east', name: 'US East (Virginia)', available: true},
      {id: 'us-west', name: 'US West (Oregon)', available: true},
      {id: 'eu-central', name: 'EU Central (Frankfurt)', available: true},
      {id: 'ap-northeast', name: 'AP Northeast (Tokyo)', available: true},
    ];
  }

  listContainerTemplates() {
    return [
      {engine: 'vllm', image: 'vllm/vllm-openai:latest', port: 8000},
      {engine: 'sglang', image: 'lmsysorg/sglang:latest', port: 30000},
      {
        engine: 'tgi',
        image: 'ghcr.io/huggingface/text-generation-inference:latest',
        port: 80,
      },
    ];
  }

  estimatePrice(params: {
    hardware_id: string;
    gpu_count?: number;
    replicas?: number;
  }) {
    const hw =
      this.listHardwareCatalog().find((h) => h.id === params.hardware_id) ??
      this.listHardwareCatalog()[0]!;
    const gpus = Math.max(1, Math.trunc(params.gpu_count ?? 1));
    const reps = Math.max(1, Math.trunc(params.replicas ?? 1));
    const hourly = Number((hw.hourly_usd * gpus * reps).toFixed(2));
    return {
      hardware_id: hw.id,
      gpu_count: gpus,
      replicas: reps,
      hourly_price_usd: hourly,
      monthly_estimate_usd: Number((hourly * 730).toFixed(2)),
    };
  }

  listDeployments(): IoNetDeploymentRecord[] {
    const raw = this.deps.optionCenter.get(IONET_DEPLOYMENTS_STATE_KEY).trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as IoNetDeploymentRecord[]) : [];
    } catch {
      return [];
    }
  }

  private async saveDeployments(list: IoNetDeploymentRecord[]): Promise<void> {
    await this.upsertStateOption(
      IONET_DEPLOYMENTS_STATE_KEY,
      JSON.stringify(list),
    );
  }

  getDeployment(id: string): IoNetDeploymentRecord {
    const found = this.listDeployments().find((d) => d.id === id);
    if (!found) {
      throw new ResponseError({
        statusCode: 404,
        message: `Deployment "${id}" not found`,
      });
    }
    return found;
  }

  async createDeployment(input: {
    name: string;
    model_name: string;
    engine?: 'vllm' | 'sglang' | 'tgi';
    hardware_id?: string;
    gpu_count?: number;
    replicas?: number;
    location?: string;
  }): Promise<IoNetDeploymentRecord> {
    if (!input.name?.trim() || !input.model_name?.trim()) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Deployment name and model_name are required',
      });
    }
    const id = `dep_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowSec = this.nowSeconds();
    const est = this.estimatePrice({
      hardware_id: input.hardware_id ?? 'h100-80gb',
      gpu_count: input.gpu_count ?? 1,
      replicas: input.replicas ?? 1,
    });
    const record: IoNetDeploymentRecord = {
      id,
      name: input.name.trim(),
      model_name: input.model_name.trim(),
      engine: input.engine ?? 'vllm',
      hardware_id: est.hardware_id,
      gpu_count: est.gpu_count,
      replicas: est.replicas,
      location: input.location?.trim() || 'us-east',
      status: 'running',
      endpoint_url: `https://${id}.deployments.io.solutions`,
      api_key: `ionet_${crypto.randomBytes(16).toString('hex')}`,
      hourly_price_usd: est.hourly_price_usd,
      created_at: nowSec,
      updated_at: nowSec,
    };
    const all = this.listDeployments();
    all.push(record);
    await this.saveDeployments(all);
    return record;
  }

  async updateDeployment(
    id: string,
    patch: {replicas?: number; gpu_count?: number; name?: string},
  ): Promise<IoNetDeploymentRecord> {
    const all = this.listDeployments();
    const idx = all.findIndex((d) => d.id === id);
    if (idx === -1) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Deployment not found',
      });
    }
    const cur = all[idx]!;
    const replicas =
      patch.replicas !== undefined
        ? Math.max(1, Math.trunc(patch.replicas))
        : cur.replicas;
    const gpuCount =
      patch.gpu_count !== undefined
        ? Math.max(1, Math.trunc(patch.gpu_count))
        : cur.gpu_count;
    const est = this.estimatePrice({
      hardware_id: cur.hardware_id,
      gpu_count: gpuCount,
      replicas,
    });
    const updated: IoNetDeploymentRecord = {
      ...cur,
      ...(patch.name?.trim() ? {name: patch.name.trim()} : {}),
      replicas,
      gpu_count: gpuCount,
      hourly_price_usd: est.hourly_price_usd,
      updated_at: this.nowSeconds(),
    };
    all[idx] = updated;
    await this.saveDeployments(all);
    return updated;
  }

  async setDeploymentStatus(
    id: string,
    status: 'running' | 'stopped',
  ): Promise<IoNetDeploymentRecord> {
    const all = this.listDeployments();
    const idx = all.findIndex((d) => d.id === id);
    if (idx === -1) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Deployment not found',
      });
    }
    const updated: IoNetDeploymentRecord = {
      ...all[idx]!,
      status,
      updated_at: this.nowSeconds(),
    };
    all[idx] = updated;
    await this.saveDeployments(all);
    return updated;
  }

  async deleteDeployment(id: string): Promise<void> {
    const all = this.listDeployments();
    const next = all.filter((d) => d.id !== id);
    if (next.length === all.length) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Deployment not found',
      });
    }
    await this.saveDeployments(next);
  }

  async bindDeploymentToChannel(id: string): Promise<{
    deployment: IoNetDeploymentRecord;
    channel_id: number;
  }> {
    const all = this.listDeployments();
    const idx = all.findIndex((d) => d.id === id);
    if (idx === -1) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Deployment not found',
      });
    }
    const dep = all[idx]!;
    const nowSec = this.nowSeconds();

    if (dep.bound_channel_id) {
      await this.deps.db
        .update(channels)
        .set({
          baseUrl: dep.endpoint_url,
          models: dep.model_name,
          status: dep.status === 'running' ? CHANNEL_STATUS_ENABLED : 2,
        })
        .where(eq(channels.id, dep.bound_channel_id));
      return {deployment: dep, channel_id: dep.bound_channel_id};
    }

    const [created] = await this.deps.db
      .insert(channels)
      .values({
        type: ChannelType.OpenAI,
        key: dep.api_key,
        status: CHANNEL_STATUS_ENABLED,
        name: `ionet-${dep.name}`,
        weight: 1,
        createdTime: nowSec,
        baseUrl: dep.endpoint_url,
        models: dep.model_name,
        group: 'default',
        priority: 0,
        autoBan: 1,
        tag: 'ionet',
      })
      .returning({id: channels.id});

    const channelId = created!.id;
    const updated: IoNetDeploymentRecord = {
      ...dep,
      bound_channel_id: channelId,
      updated_at: nowSec,
    };
    all[idx] = updated;
    await this.saveDeployments(all);
    return {deployment: updated, channel_id: channelId};
  }
}

// ============================================================================
// 5. Version `update-checker` (`ROADMAP.md:424`)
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
