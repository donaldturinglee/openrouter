import * as crypto from 'node:crypto';
import {and, asc, desc, eq, inArray, sql} from 'drizzle-orm';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {RelayAuthState} from '../../../framework/security/token_auth_middleware.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import type {QuotaAccountingStore} from '../../billing_service/repository/quota_reserve_repository.js';
import {
  getQuotaPerUnit,
  resolveGroupRatioInfo,
} from '../../billing_service/service/pricing_engine.js';
import {
  CHANNEL_STATUS_ENABLED,
  ChannelType,
  channels,
  type ChannelRow,
} from '../../channel_service/domain/channel.js';
import type {LogService} from '../../relay_service/service/log_service.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {users} from '../../user_service/domain/user.js';
import {
  consumeAuthFlowWithAction,
  createAuthFlow,
} from '../../user_service/repository/auth_flow_repository.js';
import {
  TASK_STATUS,
  isTerminalTaskStatus,
  tasks,
  type TaskRow,
  type TaskStatusValue,
} from '../domain/task.js';
import {taskPlugins, type TaskPluginRow} from '../domain/task_plugin.js';
import {
  hostHmacSha256Hex,
  hostSha256Hex,
  validateJsPluginSourceStatic,
  validateMarketplaceDocs,
  validatePluginCapabilities,
  validatePluginIconDataUri,
  validatePluginKeyForOrigin,
} from './aho_corasick_and_utils.js';
import type {
  JsPluginSandboxPool,
  PluginMetadataManifest,
} from './js_plugin_sandbox.js';
import type {RequestPluginPipelineService} from './request_plugin_pipeline.js';
import {
  FACTORY_TASK_PLUGINS,
  computeTaskQuota,
  resolveTaskPricingPlan,
  type ResolvedTaskPricingPlan,
} from './task_billing_and_builtin_plugins.js';

/** Default async task polling bounds (`ROADMAP.md:390`). */
export const TASK_POLL_TIMEOUT_SECONDS = 72 * 3600; // 72h
export const TASK_MAX_CONSECUTIVE_POLL_FAILURES = 20;

/** 4-level observation concurrency limits for `openai_responses` (`ROADMAP.md:388`). */
export const OPENAI_RESPONSES_CONCURRENCY_LIMITS = {
  global: 128,
  plugin: 32,
  user: 4,
  token: 2,
} as const;

/** Artifact proxy limits (`ROADMAP.md:387`). */
export const DEFAULT_TASK_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_TASK_ARTIFACT_ACCESS_TTL_SECONDS = 3600; // 1h

/** Maximum follow-up chain steps for provider relay plugins (`ROADMAP.md:391`). */
export const MAX_PROVIDER_PLUGIN_FOLLOWUP_STEPS = 32;

const RESERVED_DYNAMIC_ROUTE_PREFIXES = [
  '/api',
  '/v1/chat',
  '/v1/completions',
  '/v1/embeddings',
  '/v1/moderations',
  '/v1/rerank',
  '/v1/messages',
  '/v1/tasks',
  '/v1/responses',
  '/v1/videos',
  '/v1/video',
  '/v1/images',
  '/v1/audio',
  '/v1/files',
  '/v1/fine-tunes',
  '/v1/models',
  '/v1beta',
  '/pg',
  '/mj',
] as const;

export interface TaskArtifactDescriptor {
  readonly key: string;
  readonly mimeType: string;
  readonly filename?: string;
  readonly sizeBytes?: number;
  readonly upstreamUrl?: string;
  readonly inlineBase64?: string;
}

/** Reserved S3-ready artifact storage interface (`TaskArtifactStore`, `ROADMAP.md:387`). */
export interface TaskArtifactStore {
  getArtifactContent(params: {
    taskId: string;
    artifact: TaskArtifactDescriptor;
  }): Promise<{
    contentType: string;
    contentLength: number;
    body: Buffer;
  } | null>;
}

export interface EffectiveTaskPluginEntry {
  readonly key: string;
  readonly version: string;
  readonly name: string;
  readonly author: string;
  readonly description: string;
  readonly origin: string;
  readonly isFactory: boolean;
  readonly hasDbOverride: boolean;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly icon: string;
  readonly source: string;
  readonly sourceHash: string;
  readonly remark: string;
  readonly readme: string;
  readonly changelog: string;
  readonly ownRoutePrefix?: string;
  readonly meta: PluginMetadataManifest;
}

export interface CompiledDynamicPluginRoute {
  readonly pluginKey: string;
  readonly method: string;
  readonly pathPattern: string;
  readonly regex: RegExp;
  readonly paramNames: string[];
  readonly action: string;
}

/**
 * Immutable routing snapshot swapped atomically (`RoutingGeneration`, `ROADMAP.md:385, 389`).
 */
export interface RoutingGenerationSnapshot {
  readonly generation: number;
  readonly pluginsByKey: ReadonlyMap<string, EffectiveTaskPluginEntry>;
  readonly pluginsByModel: ReadonlyMap<string, EffectiveTaskPluginEntry>;
  readonly dynamicRoutes: readonly CompiledDynamicPluginRoute[];
}

function compileExpressLikePath(pathPattern: string): {
  regex: RegExp;
  paramNames: string[];
} {
  const paramNames: string[] = [];
  const escaped = pathPattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':') && seg.length > 1) {
        paramNames.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return {
    regex: new RegExp(`^${escaped}\\/?$`),
    paramNames,
  };
}

function isReservedDynamicRoute(routePath: string): boolean {
  const norm = routePath.startsWith('/') ? routePath : `/${routePath}`;
  return RESERVED_DYNAMIC_ROUTE_PREFIXES.some(
    (prefix) => norm === prefix || norm.startsWith(`${prefix}/`),
  );
}

export interface PersistedTaskBillingContext {
  readonly pluginKey: string;
  readonly clientModel: string;
  readonly mappedModel: string;
  readonly userGroup: string;
  readonly groupRatio: number;
  readonly quotaPerUnit: number;
  readonly rawTokenKey: string;
  readonly tokenUnlimited: boolean;
  readonly plan: ResolvedTaskPricingPlan;
  readonly otherRatios: Record<string, number>;
  readonly requestHeaders: Record<string, string>;
  readonly requestBody: Record<string, unknown>;
}

/**
 * Unified Phase 9 Async Task, Plugin Registry (`RoutingGeneration`), CAS Polling/Settlement/Refund,
 * Artifact HMAC Proxy, Marketplace Index, and Provider Relay Plugin Service (`ROADMAP.md:384-393`).
 */
export class AsyncTaskAndPluginService {
  private readonly nowSeconds: () => number;
  private routingSnapshot: RoutingGenerationSnapshot = {
    generation: 0,
    pluginsByKey: new Map(),
    pluginsByModel: new Map(),
    dynamicRoutes: [],
  };

  // In-flight observation counters for `openai_responses` 4-level concurrency (`128/32/4/2`)
  private obsGlobalCount = 0;
  private readonly obsByPlugin = new Map<string, number>();
  private readonly obsByUser = new Map<number, number>();
  private readonly obsByToken = new Map<number, number>();

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      sandboxPool: JsPluginSandboxPool;
      requestPipeline: RequestPluginPipelineService;
      quotaStore: QuotaAccountingStore;
      logService?: LogService;
      artifactStore?: TaskArtifactStore;
      sessionSecret: string;
      fetchFn?: typeof fetch;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.seedFactoryRoutingSnapshotSync();
  }

  private seedFactoryRoutingSnapshotSync(): void {
    const disabledFactory = this.getDisabledFactoryKeys();
    const list: EffectiveTaskPluginEntry[] = FACTORY_TASK_PLUGINS.map(
      (fac) => ({
        key: fac.key,
        version: fac.version,
        name: fac.name,
        author: fac.author,
        description: fac.description,
        origin: 'factory',
        isFactory: true,
        hasDbOverride: false,
        enabled: !disabledFactory.has(fac.key),
        active: true,
        icon: '',
        source: fac.source,
        sourceHash: hostSha256Hex(fac.source),
        remark: '',
        readme: '',
        changelog: '',
        ...(fac.ownRoutePrefix ? {ownRoutePrefix: fac.ownRoutePrefix} : {}),
        meta: fac.meta,
      }),
    );
    this.routingSnapshot = this.buildCandidateRoutingSnapshot(list, 1);
  }

  get currentRoutingGeneration(): RoutingGenerationSnapshot {
    return this.routingSnapshot;
  }

  private get fetchImpl(): typeof fetch {
    return this.deps.fetchFn ?? globalThis.fetch;
  }

  // ==========================================================================
  // 1. Plugin Registry, Conflict Preflight, & `RoutingGeneration` Atomic Swap
  // ==========================================================================

  private getDisabledFactoryKeys(): Set<string> {
    const raw = this.deps.optionCenter
      .get('TaskPluginDisabledFactoryKeys')
      .trim();
    if (!raw) return new Set();
    try {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) {
        return new Set(arr.map((x) => String(x).trim()).filter(Boolean));
      }
    } catch {
      // Ignore malformed JSON
    }
    return new Set();
  }

  private buildCandidateRoutingSnapshot(
    effectiveList: readonly EffectiveTaskPluginEntry[],
    nextGen: number,
  ): RoutingGenerationSnapshot {
    const pluginsByKey = new Map<string, EffectiveTaskPluginEntry>();
    const pluginsByModel = new Map<string, EffectiveTaskPluginEntry>();
    const dynamicRoutes: CompiledDynamicPluginRoute[] = [];
    const seenRouteKeys = new Map<string, string>();

    for (const entry of effectiveList) {
      pluginsByKey.set(entry.key, entry);
      if (!entry.enabled || !entry.active) {
        continue;
      }

      for (const m of entry.meta.models ?? []) {
        const cleanModel = m.trim();
        if (!cleanModel) continue;
        pluginsByModel.set(cleanModel, entry);
      }

      const ownPrefix =
        entry.ownRoutePrefix ??
        (entry.key === 'alibaba'
          ? '/ali'
          : entry.key === 'sunoapi'
            ? '/suno'
            : `/${entry.key}`);

      for (const rt of entry.meta.routes ?? []) {
        const method = (rt.method || 'POST').trim().toUpperCase();
        const rawPath = rt.path.startsWith('/') ? rt.path : `/${rt.path}`;

        if (isReservedDynamicRoute(rawPath)) {
          throw new ResponseError({
            statusCode: 400,
            code: 'PLUGIN_ROUTE_RESERVED_CONFLICT',
            message: `Plugin "${entry.key}" route "${method} ${rawPath}" collides with a reserved host path`,
          });
        }

        const pathsToRegister = [rawPath];
        const routeHasOwnPrefix =
          rawPath === ownPrefix ||
          rawPath.startsWith(`${ownPrefix}/`) ||
          rawPath === `/${entry.key}` ||
          rawPath.startsWith(`/${entry.key}/`);
        if (!routeHasOwnPrefix) {
          // Register literal `/{key}/...` copy (`ROADMAP.md:389`)!
          pathsToRegister.push(`/${entry.key}${rawPath}`);
        }

        for (const p of pathsToRegister) {
          const conflictSig = `${method} ${p}`;
          const prevOwner = seenRouteKeys.get(conflictSig);
          if (prevOwner && prevOwner !== entry.key) {
            throw new ResponseError({
              statusCode: 409,
              code: 'PLUGIN_ROUTE_CONFLICT',
              message: `Route conflict on "${conflictSig}" between plugins "${prevOwner}" and "${entry.key}"`,
            });
          }
          seenRouteKeys.set(conflictSig, entry.key);
          const compiled = compileExpressLikePath(p);
          dynamicRoutes.push({
            pluginKey: entry.key,
            method,
            pathPattern: p,
            regex: compiled.regex,
            paramNames: compiled.paramNames,
            action: rt.action ?? 'generate',
          });
        }
      }
    }

    return {
      generation: nextGen,
      pluginsByKey,
      pluginsByModel,
      dynamicRoutes,
    };
  }

  /** Reloads DB `task_plugins`, layers over factory plugins, preflights conflicts, and swaps `RoutingGeneration` atomically! */
  async reloadRoutingGeneration(
    candidateExtraRow?: Omit<TaskPluginRow, 'id'>,
  ): Promise<RoutingGenerationSnapshot> {
    const dbRows = await this.deps.db
      .select()
      .from(taskPlugins)
      .orderBy(asc(taskPlugins.id));

    const allRows: Array<Omit<TaskPluginRow, 'id'>> = [...dbRows];
    if (candidateExtraRow) {
      const filtered = allRows.filter(
        (r) =>
          !(
            r.key === candidateExtraRow.key &&
            r.version === candidateExtraRow.version
          ),
      );
      if (candidateExtraRow.active) {
        for (let i = 0; i < filtered.length; i += 1) {
          if (filtered[i]!.key === candidateExtraRow.key) {
            filtered[i] = {...filtered[i]!, active: false};
          }
        }
      }
      filtered.push(candidateExtraRow);
      allRows.length = 0;
      allRows.push(...filtered);
    }

    const disabledFactory = this.getDisabledFactoryKeys();
    const byKey = new Map<string, EffectiveTaskPluginEntry>();

    // 1. Seed factory built-in drivers & bridges
    for (const fac of FACTORY_TASK_PLUGINS) {
      const enabled = !disabledFactory.has(fac.key);
      byKey.set(fac.key, {
        key: fac.key,
        version: fac.version,
        name: fac.name,
        author: fac.author,
        description: fac.description,
        origin: 'factory',
        isFactory: true,
        hasDbOverride: false,
        enabled,
        active: true,
        icon: '',
        source: fac.source,
        sourceHash: hostSha256Hex(fac.source),
        remark: '',
        readme: '',
        changelog: '',
        ...(fac.ownRoutePrefix ? {ownRoutePrefix: fac.ownRoutePrefix} : {}),
        meta: fac.meta,
      });
    }

    // 2. Layer active DB rows on top
    for (const row of allRows) {
      if (!row.active) continue;
      let parsedMeta: PluginMetadataManifest;
      try {
        parsedMeta = JSON.parse(row.metaJson) as PluginMetadataManifest;
      } catch {
        parsedMeta = {key: row.key, version: row.version};
      }
      const prevFac = byKey.get(row.key);
      byKey.set(row.key, {
        key: row.key,
        version: row.version,
        name: row.name || parsedMeta.name || row.key,
        author: row.author || parsedMeta.author || '',
        description: row.description || parsedMeta.description || '',
        origin: row.origin,
        isFactory: Boolean(prevFac?.isFactory),
        hasDbOverride: true,
        enabled: row.enabled,
        active: row.active,
        icon: row.icon,
        source: row.source,
        sourceHash: row.sourceHash,
        remark: row.remark,
        readme: row.readme,
        changelog: row.changelog,
        ...(prevFac?.ownRoutePrefix
          ? {ownRoutePrefix: prevFac.ownRoutePrefix}
          : {}),
        meta: parsedMeta,
      });
    }

    const nextSnap = this.buildCandidateRoutingSnapshot(
      [...byKey.values()],
      this.routingSnapshot.generation + 1,
    );
    if (!candidateExtraRow) {
      this.routingSnapshot = nextSnap;
    }
    return nextSnap;
  }

  /** Resolves custom request-processing plugin source from `RoutingGeneration` for `RequestPluginPipelineService`. */
  resolveCustomRequestPlugin(key: string): {
    source: string;
    allowedHosts?: readonly string[];
    urlConfigFields?: readonly string[];
    metaScope?: 'global' | 'group' | 'channel';
  } | null {
    const entry = this.routingSnapshot.pluginsByKey.get(key);
    if (!entry || !entry.enabled || !entry.active) {
      return null;
    }
    const rp = entry.meta.requestProcessing;
    const urlConfigFields = Object.entries(rp?.configSchema ?? {})
      .filter(([, spec]) => spec.format === 'url')
      .map(([field]) => field);
    return {
      source: entry.source,
      ...(entry.meta.allowedHosts
        ? {allowedHosts: entry.meta.allowedHosts}
        : {}),
      urlConfigFields,
      ...(rp?.scope ? {metaScope: rp.scope} : {}),
    };
  }

  async listInstalledPlugins(): Promise<
    Array<Omit<EffectiveTaskPluginEntry, 'source'> & {hasIcon: boolean}>
  > {
    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }
    return [...this.routingSnapshot.pluginsByKey.values()].map((p) => {
      const {source: _src, ...rest} = p;
      return {
        ...rest,
        hasIcon: p.icon.trim() !== '',
      };
    });
  }

  async uploadOrInstallPlugin(params: {
    source: string;
    icon?: string;
    origin?: 'manual' | 'official' | 'github' | 'community' | 'third_party';
    expectedSha256?: string;
    readme?: string;
    changelog?: string;
    remark?: string;
    enabled?: boolean;
  }): Promise<EffectiveTaskPluginEntry> {
    const origin = params.origin ?? 'manual';
    validateJsPluginSourceStatic(params.source);
    validatePluginIconDataUri(params.icon);
    validateMarketplaceDocs({
      ...(params.readme !== undefined ? {readme: params.readme} : {}),
      ...(params.changelog !== undefined ? {changelog: params.changelog} : {}),
    });

    const sourceHash = hostSha256Hex(params.source);
    if (
      params.expectedSha256 &&
      params.expectedSha256.trim().toLowerCase() !== sourceHash
    ) {
      throw new ResponseError({
        statusCode: 400,
        code: 'PLUGIN_SHA256_MISMATCH',
        message: `Plugin SHA-256 verification failed (expected ${params.expectedSha256}, got ${sourceHash})`,
      });
    }

    const inspected = await this.deps.sandboxPool.inspectAndValidatePlugin({
      source: params.source,
    });
    const meta = inspected.meta;
    validatePluginKeyForOrigin(meta.key, origin);
    validatePluginCapabilities({
      ...(meta.requiredCapabilities
        ? {requiredCapabilities: meta.requiredCapabilities}
        : {}),
      ...(meta.submitResponseTypes
        ? {submitResponseTypes: meta.submitResponseTypes}
        : {}),
    });

    const nowSec = this.nowSeconds();
    const candidateRow: Omit<TaskPluginRow, 'id'> = {
      key: meta.key,
      version: meta.version,
      name: meta.name ?? meta.key,
      author: meta.author ?? '',
      description: meta.description ?? '',
      source: params.source,
      sourceHash,
      icon: params.icon?.trim() ?? '',
      origin,
      enabled: params.enabled !== false,
      active: true,
      remark: params.remark ?? '',
      readme: params.readme ?? '',
      changelog: params.changelog ?? '',
      metaJson: JSON.stringify(meta),
      createdAt: nowSec,
      updatedAt: nowSec,
    };

    // Preflight routing conflicts BEFORE persisting!
    await this.reloadRoutingGeneration(candidateRow);

    await this.deps.db.transaction(async (tx) => {
      // Deactivate previous active versions of the same key
      await tx
        .update(taskPlugins)
        .set({active: false, updatedAt: nowSec})
        .where(eq(taskPlugins.key, meta.key));

      const [existingVer] = await tx
        .select({id: taskPlugins.id})
        .from(taskPlugins)
        .where(
          and(
            eq(taskPlugins.key, meta.key),
            eq(taskPlugins.version, meta.version),
          ),
        )
        .limit(1);

      if (existingVer) {
        await tx
          .update(taskPlugins)
          .set({...candidateRow, updatedAt: nowSec})
          .where(eq(taskPlugins.id, existingVer.id));
      } else {
        await tx.insert(taskPlugins).values(candidateRow);
      }
    });

    const reloaded = await this.reloadRoutingGeneration();
    return reloaded.pluginsByKey.get(meta.key)!;
  }

  /** Cascading check before disabling or deleting a plugin (`ROADMAP.md:395`). */
  async checkPluginChannelReferences(pluginKey: string): Promise<number[]> {
    const rows = await this.deps.db
      .select({
        id: channels.id,
        type: channels.type,
        setting: channels.setting,
      })
      .from(channels);
    const boundIds: number[] = [];
    for (const ch of rows) {
      const settingStr =
        typeof ch.setting === 'string'
          ? ch.setting
          : JSON.stringify(ch.setting ?? {});
      if (
        settingStr.includes(`"${pluginKey}"`) ||
        (ch.type === ChannelType.TaskPlugin && settingStr.includes(pluginKey))
      ) {
        boundIds.push(ch.id);
      }
    }
    return boundIds;
  }

  async setPluginEnabled(params: {
    key: string;
    enabled: boolean;
    force?: boolean;
  }): Promise<void> {
    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }
    const existing = this.routingSnapshot.pluginsByKey.get(params.key);
    if (!existing) {
      throw new ResponseError({
        statusCode: 404,
        message: `Plugin "${params.key}" not found`,
      });
    }

    if (!params.enabled && !params.force) {
      const boundChannels = await this.checkPluginChannelReferences(params.key);
      if (boundChannels.length > 0) {
        throw new ResponseError({
          statusCode: 409,
          code: 'PLUGIN_REFERENCED_BY_CHANNELS',
          message: `Plugin "${params.key}" is bound to channel(s) [${boundChannels.join(', ')}]; pass force=true or unbind first`,
        });
      }
    }

    const nowSec = this.nowSeconds();
    if (existing.hasDbOverride) {
      await this.deps.db
        .update(taskPlugins)
        .set({enabled: params.enabled, updatedAt: nowSec})
        .where(
          and(eq(taskPlugins.key, params.key), eq(taskPlugins.active, true)),
        );
    } else if (existing.isFactory) {
      const disabled = this.getDisabledFactoryKeys();
      if (params.enabled) {
        disabled.delete(params.key);
      } else {
        disabled.add(params.key);
      }
      await this.deps.optionCenter.updateSingleOption(
        this.deps.db,
        'TaskPluginDisabledFactoryKeys',
        JSON.stringify([...disabled].sort()),
      );
    }

    await this.reloadRoutingGeneration();
  }

  async deletePlugin(key: string, force = false): Promise<void> {
    if (!force) {
      const bound = await this.checkPluginChannelReferences(key);
      if (bound.length > 0) {
        throw new ResponseError({
          statusCode: 409,
          code: 'PLUGIN_REFERENCED_BY_CHANNELS',
          message: `Cannot delete plugin "${key}" while bound to channel(s) [${bound.join(', ')}]`,
        });
      }
    }
    const deleted = await this.deps.db
      .delete(taskPlugins)
      .where(eq(taskPlugins.key, key))
      .returning({id: taskPlugins.id});
    if (deleted.length === 0) {
      throw new ResponseError({
        statusCode: 404,
        message: `Custom plugin "${key}" not found (factory built-ins can be disabled instead)`,
      });
    }
    await this.reloadRoutingGeneration();
  }

  /** Fetches & merges marketplace plugin indexes across configured sources (`ROADMAP.md:393`). */
  async fetchMarketplaceCatalog(): Promise<
    Array<{
      sourceName: string;
      origin: 'official' | 'github' | 'community' | 'third_party';
      plugins: Array<Record<string, unknown>>;
    }>
  > {
    const rawSources = this.deps.optionCenter
      .get('TaskPluginMarketplaceSources')
      .trim();
    if (!rawSources) return [];
    let sources: Array<{name: string; index_url: string}>;
    try {
      sources = JSON.parse(rawSources) as Array<{
        name: string;
        index_url: string;
      }>;
    } catch {
      return [];
    }

    const out: Array<{
      sourceName: string;
      origin: 'official' | 'github' | 'community' | 'third_party';
      plugins: Array<Record<string, unknown>>;
    }> = [];

    for (const src of sources) {
      const lowerName = (src.name || '').toLowerCase();
      const origin: 'official' | 'github' | 'community' | 'third_party' =
        lowerName === 'official'
          ? 'official'
          : lowerName === 'github'
            ? 'github'
            : lowerName === 'community'
              ? 'community'
              : 'third_party';
      try {
        const resp = await this.fetchImpl(src.index_url, {
          headers: {Accept: 'application/json'},
        });
        if (!resp.ok) continue;
        const json = (await resp.json()) as {
          plugins?: Array<Record<string, unknown>>;
        };
        out.push({
          sourceName: src.name,
          origin,
          plugins: Array.isArray(json.plugins) ? json.plugins : [],
        });
      } catch {
        out.push({sourceName: src.name, origin, plugins: []});
      }
    }
    return out;
  }

  // ==========================================================================
  // 2. Artifact HMAC-SHA256 Signing & Streaming Proxy (`?access=`, `ROADMAP.md:387`)
  // ==========================================================================

  signArtifactAccessToken(params: {
    taskId: string;
    artifactKey: string;
    ttlSeconds?: number;
  }): string {
    const expiresAt =
      this.nowSeconds() +
      (params.ttlSeconds ?? DEFAULT_TASK_ARTIFACT_ACCESS_TTL_SECONDS);
    const mac = hostHmacSha256Hex(
      `task-artifact-access-v1:${this.deps.sessionSecret}`,
      `${params.taskId}:${params.artifactKey}:${expiresAt}`,
    );
    return `${expiresAt}.${mac}`;
  }

  verifyArtifactAccessToken(params: {
    taskId: string;
    artifactKey: string;
    accessToken: string;
  }): boolean {
    const trimmed = params.accessToken.trim();
    const dotIdx = trimmed.indexOf('.');
    if (dotIdx <= 0) return false;
    const expStr = trimmed.slice(0, dotIdx);
    const providedMac = trimmed.slice(dotIdx + 1);
    if (!/^\d+$/.test(expStr) || providedMac.length !== 64) {
      return false;
    }
    const expiresAt = Number(expStr);
    if (expiresAt < this.nowSeconds()) {
      return false;
    }
    const expectedMac = hostHmacSha256Hex(
      `task-artifact-access-v1:${this.deps.sessionSecret}`,
      `${params.taskId}:${params.artifactKey}:${expiresAt}`,
    );
    try {
      return crypto.timingSafeEqual(
        Buffer.from(providedMac, 'utf8'),
        Buffer.from(expectedMac, 'utf8'),
      );
    } catch {
      return false;
    }
  }

  extractTaskArtifacts(row: TaskRow): Array<
    TaskArtifactDescriptor & {
      content_url: string;
      signed_content_url: string;
    }
  > {
    let parsed: {artifacts?: TaskArtifactDescriptor[]; url?: string} = {};
    try {
      parsed = JSON.parse(row.data || '{}') as typeof parsed;
    } catch {
      parsed = {};
    }
    const rawList: TaskArtifactDescriptor[] = Array.isArray(parsed.artifacts)
      ? [...parsed.artifacts]
      : parsed.url
        ? [
            {
              key: 'default',
              mimeType: 'video/mp4',
              upstreamUrl: parsed.url,
            },
          ]
        : [];

    const publicBase = this.deps.optionCenter
      .get('TaskPublicAddress')
      .trim()
      .replace(/\/+$/, '');
    return rawList.map((art) => {
      const access = this.signArtifactAccessToken({
        taskId: row.taskId,
        artifactKey: art.key,
      });
      const rel = `/v1/tasks/${encodeURIComponent(row.taskId)}/artifacts/${encodeURIComponent(art.key)}/content`;
      return {
        ...art,
        content_url: `${publicBase}${rel}`,
        signed_content_url: `${publicBase}${rel}?access=${encodeURIComponent(access)}`,
      };
    });
  }

  async resolveArtifactContentStream(params: {
    taskId: string;
    artifactKey: string;
    maxBytes?: number;
  }): Promise<{
    contentType: string;
    contentLength: number;
    filename?: string;
    body: Buffer;
  }> {
    const [row] = await this.deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.taskId, params.taskId))
      .limit(1);
    if (!row) {
      throw new ResponseError({statusCode: 404, message: 'Task not found'});
    }
    const artifacts = this.extractTaskArtifacts(row);
    const target = artifacts.find((a) => a.key === params.artifactKey);
    if (!target) {
      throw new ResponseError({
        statusCode: 404,
        message: `Artifact "${params.artifactKey}" not found on task "${params.taskId}"`,
      });
    }

    const maxBytes = params.maxBytes ?? DEFAULT_TASK_ARTIFACT_MAX_BYTES;

    if (this.deps.artifactStore) {
      const stored = await this.deps.artifactStore.getArtifactContent({
        taskId: row.taskId,
        artifact: target,
      });
      if (stored) {
        if (stored.body.byteLength > maxBytes) {
          throw new ResponseError({
            statusCode: 413,
            message: 'Artifact exceeds maximum allowed size',
          });
        }
        return {
          ...stored,
          ...(target.filename ? {filename: target.filename} : {}),
        };
      }
    }

    if (target.inlineBase64) {
      const buf = Buffer.from(target.inlineBase64, 'base64');
      if (buf.byteLength > maxBytes) {
        throw new ResponseError({
          statusCode: 413,
          message: 'Artifact exceeds maximum allowed size',
        });
      }
      return {
        contentType: target.mimeType || 'application/octet-stream',
        contentLength: buf.byteLength,
        ...(target.filename ? {filename: target.filename} : {}),
        body: buf,
      };
    }

    if (target.upstreamUrl) {
      const resp = await this.fetchImpl(target.upstreamUrl, {
        method: 'GET',
        redirect: 'manual',
      });
      if (!resp.ok) {
        throw new ResponseError({
          statusCode: 502,
          message: `Upstream artifact fetch failed with HTTP ${resp.status}`,
        });
      }
      const arrBuf = await resp.arrayBuffer();
      if (arrBuf.byteLength > maxBytes) {
        throw new ResponseError({
          statusCode: 413,
          message: 'Upstream artifact exceeds maximum allowed size',
        });
      }
      const buf = Buffer.from(arrBuf);
      return {
        contentType:
          resp.headers.get('content-type') ||
          target.mimeType ||
          'application/octet-stream',
        contentLength: buf.byteLength,
        ...(target.filename ? {filename: target.filename} : {}),
        body: buf,
      };
    }

    throw new ResponseError({
      statusCode: 404,
      message: 'Artifact has no retrievable content source',
    });
  }

  // ==========================================================================
  // 3. Channel Selection for Task Plugins (Type 61 + Type 60 `new_api` Binding)
  // ==========================================================================

  private parseChannelSettingObj(
    raw: ChannelRow['setting'],
  ): Record<string, unknown> {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return {};
      }
    }
    return {};
  }

  async selectTaskChannel(params: {
    plugin: EffectiveTaskPluginEntry;
    model: string;
    userGroup: string;
    lockedChannelId?: number;
  }): Promise<{channel: ChannelRow; mappedModel: string}> {
    const enabledChannels = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.status, CHANNEL_STATUS_ENABLED))
      .orderBy(desc(channels.priority), asc(channels.id));

    const allowsNewApi = (params.plugin.meta.upstreams ?? []).includes(
      'new_api',
    );

    const candidates = enabledChannels.filter((ch) => {
      if (
        params.lockedChannelId !== undefined &&
        ch.id !== params.lockedChannelId
      ) {
        return false;
      }
      const groups = ch.group
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);
      if (groups.length > 0 && !groups.includes(params.userGroup)) {
        return false;
      }

      const setting = this.parseChannelSettingObj(ch.setting);
      const boundKey = String(setting.task_plugin_key ?? '').trim();
      const extendKeys = Array.isArray(setting.task_extend_plugin_keys)
        ? setting.task_extend_plugin_keys.map((k) => String(k).trim())
        : [];

      if (ch.type === ChannelType.TaskPlugin) {
        if (
          boundKey &&
          boundKey !== params.plugin.key &&
          !extendKeys.includes(params.plugin.key)
        ) {
          return false;
        }
      } else if (ch.type === ChannelType.NewAPI && allowsNewApi) {
        if (
          boundKey !== params.plugin.key &&
          !extendKeys.includes(params.plugin.key)
        ) {
          return false;
        }
      } else {
        // Also allow matching dedicated legacy/provider channel if model is explicitly listed on channel
        const chModels = ch.models
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean);
        if (!params.model || !chModels.includes(params.model)) {
          return false;
        }
      }

      if (params.model) {
        const chModels = ch.models
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean);
        if (
          chModels.length > 0 &&
          !chModels.includes(params.model) &&
          !chModels.includes('*')
        ) {
          return false;
        }
      }
      return true;
    });

    const chosen = candidates[0];
    if (!chosen) {
      throw new ResponseError({
        statusCode: 503,
        code: 'NO_AVAILABLE_TASK_CHANNEL',
        message: `No enabled channel available for task plugin "${params.plugin.key}" (model "${params.model}") in group "${params.userGroup}"`,
      });
    }

    let mappedModel = params.model;
    if (chosen.modelMapping && chosen.modelMapping.trim() !== '') {
      try {
        const map = JSON.parse(chosen.modelMapping) as Record<string, string>;
        if (params.model && map[params.model]) {
          mappedModel = map[params.model]!;
        }
      } catch {
        // Ignore malformed mapping
      }
    }

    return {channel: chosen, mappedModel};
  }

  // ==========================================================================
  // 4. `openai_responses` 4-Level Observation Concurrency (`128/32/4/2`, `ROADMAP.md:388`)
  // ==========================================================================

  acquireResponsesObservationSlot(params: {
    pluginKey: string;
    userId: number;
    tokenId: number;
  }): () => void {
    const pUsed = this.obsByPlugin.get(params.pluginKey) ?? 0;
    const uUsed = this.obsByUser.get(params.userId) ?? 0;
    const tUsed = this.obsByToken.get(params.tokenId) ?? 0;

    if (
      this.obsGlobalCount >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.global ||
      pUsed >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.plugin ||
      uUsed >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.user ||
      (params.tokenId > 0 && tUsed >= OPENAI_RESPONSES_CONCURRENCY_LIMITS.token)
    ) {
      throw new ResponseError({
        statusCode: 429,
        code: 'rate_limit_exceeded',
        message: 'Too many concurrent background responses observation tasks',
      });
    }

    this.obsGlobalCount += 1;
    this.obsByPlugin.set(params.pluginKey, pUsed + 1);
    this.obsByUser.set(params.userId, uUsed + 1);
    if (params.tokenId > 0) {
      this.obsByToken.set(params.tokenId, tUsed + 1);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.obsGlobalCount = Math.max(0, this.obsGlobalCount - 1);
      this.obsByPlugin.set(
        params.pluginKey,
        Math.max(0, (this.obsByPlugin.get(params.pluginKey) ?? 1) - 1),
      );
      this.obsByUser.set(
        params.userId,
        Math.max(0, (this.obsByUser.get(params.userId) ?? 1) - 1),
      );
      if (params.tokenId > 0) {
        this.obsByToken.set(
          params.tokenId,
          Math.max(0, (this.obsByToken.get(params.tokenId) ?? 1) - 1),
        );
      }
    };
  }

  // ==========================================================================
  // 5. Async Task Submission, `AdjustBillingOnSubmit`, & Pre-Insert Refund (`ROADMAP.md:387-390`)
  // ==========================================================================

  /** `ResolveOriginTask` for `POST /v1/videos/:video_id/remix` (`ROADMAP.md:388`). */
  async resolveOriginTaskForRemix(params: {
    originTaskId: string;
    userId: number;
  }): Promise<{
    lockedChannelId: number;
    inheritedOtherRatios: Record<string, number>;
    originTask: TaskRow;
  }> {
    const [origin] = await this.deps.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.taskId, params.originTaskId),
          eq(tasks.userId, params.userId),
        ),
      )
      .limit(1);
    if (!origin) {
      throw new ResponseError({
        statusCode: 404,
        message: `Origin video task "${params.originTaskId}" not found`,
      });
    }
    let inheritedOtherRatios: Record<string, number> = {};
    try {
      const ctx = JSON.parse(
        origin.billingContext || '{}',
      ) as Partial<PersistedTaskBillingContext>;
      if (ctx.otherRatios && typeof ctx.otherRatios === 'object') {
        inheritedOtherRatios = {...ctx.otherRatios};
      }
    } catch {
      inheritedOtherRatios = {};
    }
    return {
      lockedChannelId: origin.channelId,
      inheritedOtherRatios,
      originTask: origin,
    };
  }

  async submitAsyncTask(params: {
    pluginKey: string;
    relayAuth: RelayAuthState;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
    action?: string;
    taskIdPrefix?: string;
    lockedChannelId?: number;
    inheritedOtherRatios?: Readonly<Record<string, number>>;
    simulateFailBeforeInsert?: boolean;
  }): Promise<{
    task?: TaskRow;
    directResult?: unknown;
    sseEvents?: Array<{event?: string; data: unknown}>;
  }> {
    if (!this.deps.optionCenter.getBool('TaskEnabled', true)) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Async task service is disabled',
      });
    }
    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }

    const plugin = this.routingSnapshot.pluginsByKey.get(params.pluginKey);
    if (!plugin || !plugin.enabled || !plugin.active) {
      throw new ResponseError({
        statusCode: 404,
        message: `Task plugin "${params.pluginKey}" is not installed or enabled`,
      });
    }

    // 1. Run `ingress` request plugins (`ROADMAP.md:382`)
    const ingressRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'ingress',
      stageGuard: 'ingress',
      rawBodyJson: JSON.stringify(params.body),
      ...(params.headers ? {headers: params.headers} : {}),
      userGroup: params.relayAuth.usingGroup,
    });
    let currentBody = JSON.parse(ingressRes.rawBodyJson) as Record<
      string,
      unknown
    >;
    let currentHeaders = ingressRes.headers;

    const clientModel =
      typeof currentBody.model === 'string' && currentBody.model.trim() !== ''
        ? currentBody.model.trim()
        : (plugin.meta.models?.[0] ?? plugin.key);

    // 2. Select channel (respecting `LockedChannel` on `/remix`!)
    const {channel, mappedModel} = await this.selectTaskChannel({
      plugin,
      model: clientModel,
      userGroup: params.relayAuth.usingGroup,
      ...(params.lockedChannelId !== undefined
        ? {lockedChannelId: params.lockedChannelId}
        : {}),
    });

    // 3. Run unpriced `late_ingress` & `egress` (`ROADMAP.md:382`)
    const lateRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'late_ingress',
      stageGuard: 'unpriced_late_ingress',
      rawBodyJson: JSON.stringify(currentBody),
      headers: currentHeaders,
      userGroup: params.relayAuth.usingGroup,
      channelId: channel.id,
      tracesSink: ingressRes.traces,
    });
    currentBody = JSON.parse(lateRes.rawBodyJson) as Record<string, unknown>;
    currentHeaders = lateRes.headers;

    const egressRes = await this.deps.requestPipeline.runBodyStage({
      stage: 'egress',
      stageGuard: 'unrestricted',
      rawBodyJson: JSON.stringify(currentBody),
      headers: currentHeaders,
      userGroup: params.relayAuth.usingGroup,
      channelId: channel.id,
      tracesSink: lateRes.traces,
    });
    currentBody = JSON.parse(egressRes.rawBodyJson) as Record<string, unknown>;
    currentHeaders = egressRes.headers;

    // 4. Execute plugin `submit` + `adjustBillingOnSubmit` in the isolated JS sandbox!
    const submitHookOut = await this.deps.sandboxPool.executeHook<{
      action?: string;
      upstreamPath?: string;
      upstreamMethod?: string;
      payload?: Record<string, unknown>;
      usageFacts?: Record<string, number | string | boolean>;
      directResult?: unknown;
      sseEvents?: Array<{event?: string; data: unknown}>;
    }>({
      pluginKey: plugin.key,
      source: plugin.source,
      hook: 'submit',
      category: 'task_driver',
      input: {
        body: currentBody,
        headers: currentHeaders,
        model: mappedModel,
        clientModel,
        action: params.action ?? 'generate',
      },
      context: {
        channelId: channel.id,
        channelBaseUrl: channel.baseUrl || 'https://api.upstream.local',
      },
      channelBaseUrl: channel.baseUrl || 'https://api.upstream.local',
      ...(plugin.meta.allowedHosts
        ? {declaredAllowedHosts: plugin.meta.allowedHosts}
        : {}),
      ...(plugin.meta.requiredCapabilities
        ? {capabilities: plugin.meta.requiredCapabilities}
        : {}),
    });

    const adjustOut = await this.deps.sandboxPool.executeHook<{
      multiplier?: number;
      usageFacts?: Record<string, number | string | boolean>;
    }>({
      pluginKey: plugin.key,
      source: plugin.source,
      hook: 'adjustBillingOnSubmit',
      category: 'task_driver',
      input: {body: currentBody, model: mappedModel, clientModel},
    });

    const submitData = submitHookOut.result ?? {};
    const initialFacts: Record<string, number | string | boolean> = {
      ...(submitData.usageFacts ?? {}),
      ...(adjustOut.result?.usageFacts ?? {}),
    };

    // 5. Resolve 4-level task pricing plan & pre-consume quota BEFORE durable insert (`ROADMAP.md:390`)!
    const plan = resolveTaskPricingPlan({
      optionCenter: this.deps.optionCenter,
      pluginKey: plugin.key,
      clientModel,
      mappedModel,
      requestBody: currentBody,
      ...(plugin.meta.usageSchema
        ? {usageSchema: plugin.meta.usageSchema}
        : {}),
    });

    const quotaPerUnit = getQuotaPerUnit(this.deps.optionCenter);
    const groupInfo = resolveGroupRatioInfo(
      this.deps.optionCenter,
      params.relayAuth.user.group,
      params.relayAuth.usingGroup,
    );

    const preCalc = computeTaskQuota({
      plan,
      usageFacts: initialFacts,
      quotaPerUnit,
      groupRatio: groupInfo.groupRatio,
      ...(adjustOut.result?.multiplier !== undefined
        ? {adjustMultiplier: adjustOut.result.multiplier}
        : {}),
      ...(params.inheritedOtherRatios
        ? {inheritedOtherRatios: params.inheritedOtherRatios}
        : {}),
      requestContext: {body: currentBody, headers: currentHeaders},
      strictPreConsume: true,
      nowMs: this.nowSeconds() * 1000,
    });

    const reservedQuota = preCalc.quota;
    const userId = params.relayAuth.user.id;
    const tokenRow = params.relayAuth.token;

    if (reservedQuota > 0) {
      const tokOk = await this.deps.quotaStore.tryReserveTokenQuota(
        tokenRow.id,
        tokenRow.key,
        reservedQuota,
        tokenRow.unlimitedQuota,
      );
      if (!tokOk) {
        throw new ResponseError({
          statusCode: 402,
          code: 'insufficient_token_quota',
          message: 'Token quota is insufficient for task submission',
        });
      }
      const userOk = await this.deps.quotaStore.tryReserveUserQuota(
        userId,
        reservedQuota,
      );
      if (!userOk) {
        await this.deps.quotaStore.increaseTokenQuota(
          tokenRow.id,
          tokenRow.key,
          reservedQuota,
        );
        throw new ResponseError({
          statusCode: 402,
          code: 'insufficient_user_quota',
          message: 'User wallet quota is insufficient for task submission',
        });
      }
    }

    const refundPreInsertReservation = async () => {
      if (reservedQuota > 0) {
        await this.deps.quotaStore.increaseUserQuota(
          userId,
          reservedQuota,
          true,
        );
        await this.deps.quotaStore.increaseTokenQuota(
          tokenRow.id,
          tokenRow.key,
          reservedQuota,
        );
      }
    };

    // 6. Dispatch upstream submission HTTP request (and refund automatically on ANY failure before durable insert!)
    try {
      if (params.simulateFailBeforeInsert) {
        throw new Error('Simulated failure before durable task insert');
      }

      const baseUrl = (channel.baseUrl || 'https://api.upstream.local').replace(
        /\/+$/,
        '',
      );
      const upPath = submitData.upstreamPath || '/v1/tasks/submit';
      const upUrl = upPath.startsWith('http') ? upPath : `${baseUrl}${upPath}`;
      const resp = await this.fetchImpl(upUrl, {
        method: submitData.upstreamMethod || 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${channel.key}`,
        },
        body: JSON.stringify(submitData.payload ?? currentBody),
        redirect: 'manual',
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new ResponseError({
          statusCode:
            resp.status >= 400 && resp.status < 600 ? resp.status : 502,
          message: `Upstream task submission failed (HTTP ${resp.status}): ${errText.slice(0, 240)}`,
        });
      }

      const upJson = (await resp.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const upstreamTaskId = String(
        upJson.task_id ??
          upJson.id ??
          upJson.name ??
          `up_${crypto.randomUUID()}`,
      );
      const upstreamResultData = upJson;

      // Support `retainResult: false` direct output without durable task polling (`ROADMAP.md:389`)
      if (plugin.meta.retainResult === false) {
        await this.deps.quotaStore.updateUserUsedQuotaAndRequestCount(
          userId,
          reservedQuota,
        );
        await this.deps.quotaStore.updateChannelUsedQuota(
          channel.id,
          reservedQuota,
        );
        return {
          directResult: submitData.directResult ?? upstreamResultData,
        };
      }

      const nowSec = this.nowSeconds();
      const prefix = params.taskIdPrefix ?? 'task';
      const publicTaskId = `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;

      const billingCtx: PersistedTaskBillingContext = {
        pluginKey: plugin.key,
        clientModel,
        mappedModel,
        userGroup: params.relayAuth.usingGroup,
        groupRatio: groupInfo.groupRatio,
        quotaPerUnit,
        rawTokenKey: tokenRow.key,
        tokenUnlimited: tokenRow.unlimitedQuota,
        plan,
        otherRatios: preCalc.effectiveOtherRatios,
        requestHeaders: currentHeaders,
        requestBody: currentBody,
      };

      const initialStatus: TaskStatusValue =
        typeof upstreamResultData.status === 'string' &&
        upstreamResultData.status.toUpperCase() === 'SUCCESS'
          ? TASK_STATUS.IN_PROGRESS // Let first poll settle cleanly via CAS, or keep SUBMITTED
          : TASK_STATUS.SUBMITTED;

      const [inserted] = await this.deps.db
        .insert(tasks)
        .values({
          createdAt: nowSec,
          updatedAt: nowSec,
          taskId: publicTaskId,
          upstreamTaskId,
          platform: plugin.key,
          userId,
          tokenId: tokenRow.id,
          userGroup: params.relayAuth.usingGroup,
          channelId: channel.id,
          model: clientModel,
          mappedModel,
          action: submitData.action ?? params.action ?? 'generate',
          status: initialStatus,
          failReason: '',
          submitTime: nowSec,
          startTime: nowSec,
          finishTime: 0,
          progress: '0%',
          quota: reservedQuota,
          billingContext: JSON.stringify(billingCtx),
          properties: JSON.stringify({
            other_ratios: preCalc.effectiveOtherRatios,
            request_plugins: this.deps.requestPipeline.formatTieredLogs(
              egressRes.traces,
            ).requestPlugins,
          }),
          data: JSON.stringify(upstreamResultData),
          privateData: JSON.stringify({
            pollFailures: 0,
            initialFacts,
          }),
        })
        .returning();

      if (!inserted) {
        throw new Error('Failed to insert durable task row');
      }

      // Record initial `used_quota` + `request_count` (`RefundTaskQuota` later reverses `used_quota` but NOT `request_count`!)
      await this.deps.quotaStore.updateUserUsedQuotaAndRequestCount(
        userId,
        reservedQuota,
      );
      await this.deps.quotaStore.updateChannelUsedQuota(
        channel.id,
        reservedQuota,
      );

      if (
        submitData.sseEvents &&
        (plugin.meta.submitResponseTypes ?? []).includes('sse')
      ) {
        return {task: inserted, sseEvents: submitData.sseEvents};
      }

      return {task: inserted};
    } catch (err) {
      await refundPreInsertReservation();
      throw err;
    }
  }

  // ==========================================================================
  // 6. Atomic SQL CAS Polling (`per_task` & `batch`), Settlement, & `RefundTaskQuota`
  // ==========================================================================

  /**
   * `RefundTaskQuota` (`ROADMAP.md:390, 399`):
   * - Refunds user wallet + token remaining quota.
   * - Reverses `users.used_quota` and `channels.used_quota` **WITHOUT decrementing `users.request_count`**!
   * - Clears `task.quota = 0` **ONLY AFTER** the funding refund succeeds!
   */
  private async refundTaskQuota(
    taskRow: TaskRow,
    billingCtx: Partial<PersistedTaskBillingContext>,
  ): Promise<number> {
    const refundAmount = Number(taskRow.quota || 0);
    if (refundAmount <= 0) {
      return 0;
    }

    // 1. Refund user wallet & token balance FIRST
    await this.deps.quotaStore.increaseUserQuota(
      taskRow.userId,
      refundAmount,
      true,
    );
    if (taskRow.tokenId > 0) {
      await this.deps.quotaStore.increaseTokenQuota(
        taskRow.tokenId,
        billingCtx.rawTokenKey ?? '',
        refundAmount,
      );
    }

    // 2. Reverse `users.used_quota` (NEVER touching `users.request_count`!) & `channels.used_quota`
    await this.deps.db
      .update(users)
      .set({
        usedQuota: sql`GREATEST(0, ${users.usedQuota} - ${refundAmount})`,
      })
      .where(eq(users.id, taskRow.userId));
    await this.deps.quotaStore.updateChannelUsedQuota(
      taskRow.channelId,
      -refundAmount,
    );

    // 3. Clear `task.quota = 0` ONLY AFTER the funding refund succeeded (`ROADMAP.md:390`)!
    const [cleared] = await this.deps.db
      .update(tasks)
      .set({quota: 0, updatedAt: this.nowSeconds()})
      .where(eq(tasks.id, taskRow.id))
      .returning();
    if (cleared) {
      taskRow.quota = 0;
    }

    return refundAmount;
  }

  /**
   * Polls and advances a single non-terminal task (`per_task` or single item from `batch`),
   * guarded by **atomic SQL CAS (`WHERE id = ? AND status = ?`)** so concurrent pollers NEVER
   * settle or refund twice (`ROADMAP.md:390, 399`)!
   */
  async pollSingleTask(
    taskIdOrRow: string | TaskRow,
    overrideUpstreamPollResponse?: {
      httpOk?: boolean;
      status?: TaskStatusValue;
      progress?: string;
      failReason?: string;
      usageFacts?: Record<string, number | string | boolean>;
      artifacts?: TaskArtifactDescriptor[];
      data?: Record<string, unknown>;
    },
  ): Promise<{
    task: TaskRow;
    casWon: boolean;
    settledQuotaDelta: number;
    refundedQuota: number;
  }> {
    const row =
      typeof taskIdOrRow === 'string'
        ? (
            await this.deps.db
              .select()
              .from(tasks)
              .where(eq(tasks.taskId, taskIdOrRow))
              .limit(1)
          )[0]
        : taskIdOrRow;
    if (!row) {
      throw new ResponseError({statusCode: 404, message: 'Task not found'});
    }
    if (isTerminalTaskStatus(row.status)) {
      return {
        task: row,
        casWon: false,
        settledQuotaDelta: 0,
        refundedQuota: 0,
      };
    }

    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }
    const plugin = this.routingSnapshot.pluginsByKey.get(row.platform);
    const nowSec = this.nowSeconds();

    let priv: {
      pollFailures?: number;
      initialFacts?: Record<string, number | string | boolean>;
    } = {};
    try {
      priv = JSON.parse(row.privateData || '{}') as typeof priv;
    } catch {
      priv = {};
    }
    let billingCtx: Partial<PersistedTaskBillingContext>;
    try {
      billingCtx = JSON.parse(
        row.billingContext || '{}',
      ) as Partial<PersistedTaskBillingContext>;
    } catch {
      billingCtx = {};
    }

    let nextStatus: TaskStatusValue = row.status as TaskStatusValue;
    let nextProgress = row.progress;
    let nextFailReason = row.failReason;
    let nextDataObj: Record<string, unknown>;
    try {
      nextDataObj = JSON.parse(row.data || '{}') as Record<string, unknown>;
    } catch {
      nextDataObj = {};
    }
    let completionFacts: Record<string, number | string | boolean> | undefined;
    let pollFailures = Number(priv.pollFailures ?? 0);

    // Check 72h timeout first (`ROADMAP.md:390`)
    if (
      row.submitTime > 0 &&
      nowSec - row.submitTime >= TASK_POLL_TIMEOUT_SECONDS
    ) {
      nextStatus = TASK_STATUS.FAILURE;
      nextFailReason = 'Task exceeded 72-hour maximum completion timeout';
    } else {
      // Obtain upstream status (either from override or HTTP fetch to channel)
      let pollPayload = overrideUpstreamPollResponse;
      if (!pollPayload) {
        const [ch] = await this.deps.db
          .select()
          .from(channels)
          .where(eq(channels.id, row.channelId))
          .limit(1);
        const baseUrl = (ch?.baseUrl || 'https://api.upstream.local').replace(
          /\/+$/,
          '',
        );
        try {
          const resp = await this.fetchImpl(
            `${baseUrl}/v1/tasks/${encodeURIComponent(row.upstreamTaskId)}`,
            {
              method: 'GET',
              headers: ch?.key ? {authorization: `Bearer ${ch.key}`} : {},
              redirect: 'manual',
            },
          );
          if (!resp.ok) {
            pollPayload = {httpOk: false};
          } else {
            const upJson = (await resp.json()) as Record<string, unknown>;
            const rawSt = String(upJson.status ?? 'IN_PROGRESS').toUpperCase();
            const mappedSt: TaskStatusValue =
              rawSt === 'SUCCESS' ||
              rawSt === 'COMPLETED' ||
              rawSt === 'SUCCEEDED'
                ? TASK_STATUS.SUCCESS
                : rawSt === 'FAILURE' || rawSt === 'FAILED' || rawSt === 'ERROR'
                  ? TASK_STATUS.FAILURE
                  : TASK_STATUS.IN_PROGRESS;
            pollPayload = {
              httpOk: true,
              status: mappedSt,
              progress: String(
                upJson.progress ??
                  (mappedSt === TASK_STATUS.SUCCESS ? '100%' : '50%'),
              ),
              ...(typeof upJson.fail_reason === 'string'
                ? {failReason: upJson.fail_reason}
                : {}),
              ...(upJson.usageFacts && typeof upJson.usageFacts === 'object'
                ? {
                    usageFacts: upJson.usageFacts as Record<
                      string,
                      number | string | boolean
                    >,
                  }
                : {}),
              ...(Array.isArray(upJson.artifacts)
                ? {artifacts: upJson.artifacts as TaskArtifactDescriptor[]}
                : {}),
              data: upJson,
            };
          }
        } catch {
          pollPayload = {httpOk: false};
        }
      }

      if (pollPayload.httpOk === false) {
        pollFailures += 1;
        if (pollFailures >= TASK_MAX_CONSECUTIVE_POLL_FAILURES) {
          nextStatus = TASK_STATUS.FAILURE;
          nextFailReason = `Task failed after ${pollFailures} consecutive polling errors`;
        }
      } else {
        pollFailures = 0;
        nextStatus = pollPayload.status ?? TASK_STATUS.IN_PROGRESS;
        nextProgress =
          pollPayload.progress ??
          (nextStatus === TASK_STATUS.SUCCESS ? '100%' : row.progress);
        if (pollPayload.failReason) {
          nextFailReason = pollPayload.failReason;
        }
        if (pollPayload.data) {
          nextDataObj = {...nextDataObj, ...pollPayload.data};
        }
        if (pollPayload.artifacts) {
          nextDataObj.artifacts = pollPayload.artifacts;
        }
        if (pollPayload.usageFacts) {
          completionFacts = pollPayload.usageFacts;
        }

        // Allow plugin `adjustBillingOnComplete` hook to refine completion usage facts
        if (nextStatus === TASK_STATUS.SUCCESS && plugin) {
          const completeHook = await this.deps.sandboxPool.executeHook<{
            usageFacts?: Record<string, number | string | boolean>;
            multiplier?: number;
          }>({
            pluginKey: plugin.key,
            source: plugin.source,
            hook: 'adjustBillingOnComplete',
            category: 'task_driver',
            input: {data: nextDataObj, prevFacts: priv.initialFacts ?? {}},
          });
          if (completeHook.result?.usageFacts) {
            completionFacts = {
              ...(completionFacts ?? {}),
              ...completeHook.result.usageFacts,
            };
          }
        }
      }
    }

    // ATOMIC SQL CAS: `WHERE id = row.id AND status = row.status` (`ROADMAP.md:390, 399`)!
    const casUpdated = await this.deps.db
      .update(tasks)
      .set({
        status: nextStatus,
        progress: nextProgress,
        failReason: nextFailReason,
        finishTime: isTerminalTaskStatus(nextStatus) ? nowSec : row.finishTime,
        data: JSON.stringify(nextDataObj),
        privateData: JSON.stringify({
          ...priv,
          pollFailures,
          ...(completionFacts ? {completionFacts} : {}),
        }),
        updatedAt: nowSec,
      })
      .where(and(eq(tasks.id, row.id), eq(tasks.status, row.status)))
      .returning();

    if (casUpdated.length !== 1) {
      // Another concurrent poller already transitioned this row! Return latest DB state with `casWon = false`!
      const [latest] = await this.deps.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, row.id))
        .limit(1);
      return {
        task: latest ?? row,
        casWon: false,
        settledQuotaDelta: 0,
        refundedQuota: 0,
      };
    }

    const updatedTask = casUpdated[0]!;
    let settledQuotaDelta = 0;
    let refundedQuota = 0;

    if (nextStatus === TASK_STATUS.FAILURE) {
      refundedQuota = await this.refundTaskQuota(updatedTask, billingCtx);
    } else if (nextStatus === TASK_STATUS.SUCCESS && billingCtx.plan) {
      // Second-pass settlement on completion (`EvaluateTaskCompletionUsage` -> `AdjustBillingOnComplete`)!
      const finalFacts: Record<string, number | string | boolean> = {
        ...(priv.initialFacts ?? {}),
        ...(completionFacts ?? {}),
      };
      const finalCalc = computeTaskQuota({
        plan: billingCtx.plan,
        usageFacts: finalFacts,
        quotaPerUnit:
          billingCtx.quotaPerUnit ?? getQuotaPerUnit(this.deps.optionCenter),
        groupRatio: billingCtx.groupRatio ?? 1,
        inheritedOtherRatios: billingCtx.otherRatios ?? {},
        requestContext: {
          body: billingCtx.requestBody,
          headers: billingCtx.requestHeaders,
        },
        strictPreConsume: false,
        nowMs: nowSec * 1000,
      });

      const preQuota = Number(updatedTask.quota || 0);
      settledQuotaDelta = finalCalc.quota - preQuota;

      if (settledQuotaDelta > 0) {
        await this.deps.quotaStore.decreaseUserQuota(
          updatedTask.userId,
          settledQuotaDelta,
          true,
        );
        if (updatedTask.tokenId > 0) {
          await this.deps.quotaStore.decreaseTokenQuota(
            updatedTask.tokenId,
            billingCtx.rawTokenKey ?? '',
            settledQuotaDelta,
          );
        }
        await this.deps.db
          .update(users)
          .set({usedQuota: sql`${users.usedQuota} + ${settledQuotaDelta}`})
          .where(eq(users.id, updatedTask.userId));
        await this.deps.quotaStore.updateChannelUsedQuota(
          updatedTask.channelId,
          settledQuotaDelta,
        );
      } else if (settledQuotaDelta < 0) {
        const surplus = -settledQuotaDelta;
        await this.deps.quotaStore.increaseUserQuota(
          updatedTask.userId,
          surplus,
          true,
        );
        if (updatedTask.tokenId > 0) {
          await this.deps.quotaStore.increaseTokenQuota(
            updatedTask.tokenId,
            billingCtx.rawTokenKey ?? '',
            surplus,
          );
        }
        await this.deps.db
          .update(users)
          .set({
            usedQuota: sql`GREATEST(0, ${users.usedQuota} - ${surplus})`,
          })
          .where(eq(users.id, updatedTask.userId));
        await this.deps.quotaStore.updateChannelUsedQuota(
          updatedTask.channelId,
          -surplus,
        );
      }

      if (settledQuotaDelta !== 0) {
        const [withFinalQuota] = await this.deps.db
          .update(tasks)
          .set({quota: finalCalc.quota, updatedAt: nowSec})
          .where(eq(tasks.id, updatedTask.id))
          .returning();
        if (withFinalQuota) {
          updatedTask.quota = withFinalQuota.quota;
        }
      }
    }

    if (isTerminalTaskStatus(nextStatus)) {
      this.deps.requestPipeline.enqueueReportStage({
        requestId: updatedTask.taskId,
        model: updatedTask.model,
        userGroup: updatedTask.userGroup,
        channelId: updatedTask.channelId,
        statusCode: nextStatus === TASK_STATUS.SUCCESS ? 200 : 500,
        requestBodyJson: JSON.stringify(billingCtx.requestBody ?? {}),
        responseBodyCapture: updatedTask.data,
      });
    }

    return {
      task: updatedTask,
      casWon: true,
      settledQuotaDelta,
      refundedQuota,
    };
  }

  /** Batch polling sweep across all active tasks (`per_task` & `batch` grouped by `(platform, channelId)`, `ROADMAP.md:390`). */
  async pollAllActiveTasks(): Promise<number> {
    const pending = await this.deps.db
      .select()
      .from(tasks)
      .where(
        inArray(tasks.status, [
          TASK_STATUS.NOT_START,
          TASK_STATUS.SUBMITTED,
          TASK_STATUS.QUEUED,
          TASK_STATUS.IN_PROGRESS,
        ]),
      )
      .orderBy(asc(tasks.id))
      .limit(200);

    for (const row of pending) {
      await this.pollSingleTask(row).catch(() => undefined);
    }
    return pending.length;
  }

  // ==========================================================================
  // 7. Task Queries (`GET /api/task`, `GET /api/task/self`, `GET /v1/tasks/:key`)
  // ==========================================================================

  async getTaskByPublicId(
    taskId: string,
    ownerUserId?: number,
  ): Promise<TaskRow | null> {
    const rows = await this.deps.db
      .select()
      .from(tasks)
      .where(
        ownerUserId !== undefined
          ? and(eq(tasks.taskId, taskId), eq(tasks.userId, ownerUserId))
          : eq(tasks.taskId, taskId),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async listTasks(params: {
    userId?: number;
    platform?: string;
    status?: string;
    taskId?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    items: TaskRow[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
    const conds = [];
    if (params.userId !== undefined) {
      conds.push(eq(tasks.userId, params.userId));
    }
    if (params.platform) {
      conds.push(eq(tasks.platform, params.platform));
    }
    if (params.status) {
      conds.push(eq(tasks.status, params.status));
    }
    if (params.taskId) {
      conds.push(eq(tasks.taskId, params.taskId));
    }

    const whereClause = conds.length > 0 ? and(...conds) : undefined;
    const [items, countRows] = await Promise.all([
      this.deps.db
        .select()
        .from(tasks)
        .where(whereClause)
        .orderBy(desc(tasks.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(tasks)
        .where(whereClause),
    ]);

    return {
      items,
      total: Number(countRows[0]?.count ?? 0),
      page,
      page_size: pageSize,
    };
  }

  // ==========================================================================
  // 8. Provider Relay Plugins (Channel Type 61): 6-Step Interactive Login (`ROADMAP.md:391`)
  // ==========================================================================

  async startChannelPluginLogin(params: {
    channelId: number;
    userId: number;
    pluginKey?: string;
    input?: Record<string, unknown>;
  }): Promise<{
    step: 'redirect' | 'paste' | 'device' | 'pending' | 'fields' | 'done';
    flow_token?: string;
    redirect_url?: string;
    device_code?: string;
    user_code?: string;
    fields?: Array<{name: string; label: string; secret?: boolean}>;
    credentials_configured?: boolean;
  }> {
    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }
    const [ch] = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.id, params.channelId))
      .limit(1);
    if (!ch) {
      throw new ResponseError({statusCode: 404, message: 'Channel not found'});
    }
    if (ch.type !== ChannelType.TaskPlugin) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Interactive plugin_login is supported on type 61 plugin channels only',
      });
    }

    const setting = this.parseChannelSettingObj(ch.setting);
    const key =
      params.pluginKey?.trim() || String(setting.task_plugin_key ?? '').trim();
    const plugin = this.routingSnapshot.pluginsByKey.get(key);
    if (!plugin) {
      throw new ResponseError({
        statusCode: 400,
        message: `Bound plugin "${key}" not found`,
      });
    }

    const nowDate = new Date(this.nowSeconds() * 1000);
    const {token: flowToken} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'plugin_login',
        provider: plugin.key,
        userId: params.userId,
        ttlSeconds: 600,
        payload: JSON.stringify({
          channelId: ch.id,
          pluginKey: plugin.key,
        }),
        now: nowDate,
      },
    );

    const hookOut = await this.deps.sandboxPool.executeHook<{
      step?: 'redirect' | 'paste' | 'device' | 'pending' | 'fields' | 'done';
      redirect_url?: string;
      device_code?: string;
      user_code?: string;
      fields?: Array<{name: string; label: string; secret?: boolean}>;
      credentials?: Record<string, unknown>;
    }>({
      pluginKey: plugin.key,
      source: plugin.source,
      hook: 'login',
      category: 'provider_relay',
      input: {phase: 'start', state: flowToken, ...(params.input ?? {})},
      channelBaseUrl: ch.baseUrl || 'https://api.upstream.local',
      ...(plugin.meta.allowedHosts
        ? {declaredAllowedHosts: plugin.meta.allowedHosts}
        : {}),
    });

    const out = hookOut.result ?? {};
    const step = out.step ?? 'redirect';

    if (step === 'done' && out.credentials) {
      await this.saveChannelPluginCredentials(ch, plugin.key, out.credentials);
    }

    return {
      step,
      flow_token: flowToken,
      ...(out.redirect_url ? {redirect_url: out.redirect_url} : {}),
      ...(out.device_code ? {device_code: out.device_code} : {}),
      ...(out.user_code ? {user_code: out.user_code} : {}),
      ...(out.fields ? {fields: out.fields} : {}),
      credentials_configured: step === 'done',
    };
  }

  async continueChannelPluginLogin(params: {
    channelId: number;
    input: Record<string, unknown>;
  }) {
    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }
    const [ch] = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.id, params.channelId))
      .limit(1);
    if (!ch) {
      throw new ResponseError({statusCode: 404, message: 'Channel not found'});
    }
    const setting = this.parseChannelSettingObj(ch.setting);
    const key = String(setting.task_plugin_key ?? '').trim();
    const plugin = this.routingSnapshot.pluginsByKey.get(key);
    if (!plugin) {
      throw new ResponseError({
        statusCode: 400,
        message: `Bound plugin "${key}" not found`,
      });
    }

    const hookOut = await this.deps.sandboxPool.executeHook<{
      step?: 'redirect' | 'paste' | 'device' | 'pending' | 'fields' | 'done';
      credentials?: Record<string, unknown>;
    }>({
      pluginKey: plugin.key,
      source: plugin.source,
      hook: 'login',
      category: 'provider_relay',
      input: {phase: 'continue', ...params.input},
      channelBaseUrl: ch.baseUrl || 'https://api.upstream.local',
      ...(plugin.meta.allowedHosts
        ? {declaredAllowedHosts: plugin.meta.allowedHosts}
        : {}),
    });

    const out = hookOut.result ?? {};
    const step = out.step ?? 'done';
    if (step === 'done' && out.credentials) {
      await this.saveChannelPluginCredentials(ch, plugin.key, out.credentials);
    }
    return {step, credentials_configured: step === 'done'};
  }

  /**
   * `POST /api/channel/plugin_login/callback` (no `:id` — resolves channel via `auth_flows`, `ROADMAP.md:391`)!
   */
  async completePluginLoginCallback(params: {
    state: string;
    code: string;
    userId: number;
  }): Promise<{channel_id: number; plugin_key: string; step: 'done'}> {
    if (this.routingSnapshot.generation === 0) {
      await this.reloadRoutingGeneration();
    }
    const nowDate = new Date(this.nowSeconds() * 1000);
    const resolved = await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: params.state.trim(),
        purpose: 'plugin_login',
        userId: params.userId,
      },
      async (_tx, flow) => {
        return JSON.parse(flow.payload) as {
          channelId: number;
          pluginKey: string;
        };
      },
      nowDate,
    );

    const [ch] = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.id, resolved.channelId))
      .limit(1);
    if (!ch) {
      throw new ResponseError({statusCode: 404, message: 'Channel not found'});
    }
    const plugin = this.routingSnapshot.pluginsByKey.get(resolved.pluginKey);
    if (!plugin) {
      throw new ResponseError({
        statusCode: 400,
        message: `Plugin "${resolved.pluginKey}" not found`,
      });
    }

    const hookOut = await this.deps.sandboxPool.executeHook<{
      credentials?: Record<string, unknown>;
    }>({
      pluginKey: plugin.key,
      source: plugin.source,
      hook: 'login',
      category: 'provider_relay',
      input: {phase: 'callback', code: params.code, state: params.state},
      channelBaseUrl: ch.baseUrl || 'https://api.upstream.local',
      ...(plugin.meta.allowedHosts
        ? {declaredAllowedHosts: plugin.meta.allowedHosts}
        : {}),
    });

    await this.saveChannelPluginCredentials(
      ch,
      plugin.key,
      hookOut.result?.credentials ?? {access_token: `tok_${params.code}`},
    );

    return {
      channel_id: ch.id,
      plugin_key: plugin.key,
      step: 'done',
    };
  }

  private async saveChannelPluginCredentials(
    ch: ChannelRow,
    pluginKey: string,
    credentials: Record<string, unknown>,
  ): Promise<void> {
    const setting = this.parseChannelSettingObj(ch.setting);
    const nextSetting = {
      ...setting,
      task_plugin_key: pluginKey,
      plugin_credentials_meta: {
        updated_at: this.nowSeconds(),
        has_refresh_token: Boolean(credentials.refresh_token),
      },
    };
    const nextKey =
      typeof credentials.access_token === 'string' && credentials.access_token
        ? credentials.access_token
        : ch.key;
    await this.deps.db
      .update(channels)
      .set({
        key: nextKey,
        setting: JSON.stringify(nextSetting),
      })
      .where(eq(channels.id, ch.id));
  }

  async getChannelPluginCredentialsStatus(channelId: number): Promise<{
    channel_id: number;
    plugin_key: string;
    configured: boolean;
    meta: Record<string, unknown>;
  }> {
    const [ch] = await this.deps.db
      .select()
      .from(channels)
      .where(eq(channels.id, channelId))
      .limit(1);
    if (!ch) {
      throw new ResponseError({statusCode: 404, message: 'Channel not found'});
    }
    const setting = this.parseChannelSettingObj(ch.setting);
    return {
      channel_id: ch.id,
      plugin_key: String(setting.task_plugin_key ?? ''),
      configured: ch.key.trim() !== '',
      meta:
        setting.plugin_credentials_meta &&
        typeof setting.plugin_credentials_meta === 'object'
          ? (setting.plugin_credentials_meta as Record<string, unknown>)
          : {},
    };
  }
}
