import * as crypto from 'node:crypto';

import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {
  describeModelTokenPricing,
  type ModelTokenPricing,
} from '../../billing_service/service/model_token_pricing.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {
  NAME_RULE_CONTAINS,
  NAME_RULE_EXACT,
  NAME_RULE_PREFIX,
  NAME_RULE_SUFFIX,
  modelMetaMatchesName,
  resolveModelMetadataByPrecedence,
  type ModelMetaRow,
  type ModelSquareState,
} from '../domain/model_meta.js';
import type {PrefillGroupRow} from '../domain/prefill_group.js';
import {computeVendorRecordVersion, type VendorRow} from '../domain/vendor.js';
import {listEnabledAbilitiesWithChannels} from '../repository/ability_repository.js';
import {
  findAllChannels,
  listChannelModelAssignments,
} from '../repository/channel_repository.js';
import {
  findModelMetaById,
  findModelMetaByName,
  findModelsByIdsOrVendors,
  insertModelMeta,
  isActiveModelNameDuplicated,
  listAllActiveModelsMeta,
  reassignModelsVendor,
  searchPersistedModelsMeta,
  softDeleteModelsMetaByIds,
  updateModelMetaById,
} from '../repository/model_meta_repository.js';
import {
  findPrefillGroupById,
  insertPrefillGroup,
  isPrefillGroupNameDuplicated,
  listPrefillGroups,
  softDeletePrefillGroupById,
  updatePrefillGroupById,
} from '../repository/prefill_group_repository.js';
import {
  countModelsForVendor,
  findVendorById,
  findVendorsByIds,
  insertVendor,
  isActiveVendorNameDuplicated,
  listAllActiveVendors,
  searchVendorsPage,
  softDeleteVendorsByIds,
  updateVendorById,
} from '../repository/vendor_repository.js';
import {BUILTIN_MODELS_BY_CHANNEL_TYPE} from './channel_service.js';

/** Curated built-in official catalog fallback used by `/api/models/sync_upstream` when no remote URL is provided. */
export interface OfficialCatalogEntry {
  readonly vendorName: string;
  readonly vendorIcon: string;
  readonly vendorDescription: string;
  readonly modelName: string;
  readonly description: string;
  readonly icon: string;
  readonly tags: string;
  readonly endpoints: string[];
  readonly nameRule?: number;
}

export const BUILTIN_OFFICIAL_CATALOG: readonly OfficialCatalogEntry[] = [
  {
    vendorName: 'OpenAI',
    vendorIcon: 'OpenAI',
    vendorDescription: 'OpenAI official models',
    modelName: 'gpt-4o',
    description: 'Flagship multimodal GPT-4o model',
    icon: 'OpenAI',
    tags: 'Chat,Vision,Tools',
    endpoints: ['openai', 'openai-response'],
  },
  {
    vendorName: 'OpenAI',
    vendorIcon: 'OpenAI',
    vendorDescription: 'OpenAI official models',
    modelName: 'gpt-4o-mini',
    description: 'Fast, cost-efficient multimodal model',
    icon: 'OpenAI',
    tags: 'Chat,Vision,Tools',
    endpoints: ['openai', 'openai-response'],
  },
  {
    vendorName: 'OpenAI',
    vendorIcon: 'OpenAI',
    vendorDescription: 'OpenAI official models',
    modelName: 'gpt-5',
    description: 'Next-generation reasoning and coding flagship model',
    icon: 'OpenAI',
    tags: 'Chat,Reasoning,Tools',
    endpoints: ['openai', 'openai-response'],
  },
  {
    vendorName: 'Anthropic',
    vendorIcon: 'Claude',
    vendorDescription: 'Anthropic Claude models',
    modelName: 'claude-sonnet-4-5-20250929',
    description: 'Claude Sonnet 4.5 balanced intelligence and speed',
    icon: 'Claude',
    tags: 'Chat,Reasoning,Vision,Tools',
    endpoints: ['anthropic', 'openai'],
  },
  {
    vendorName: 'Google',
    vendorIcon: 'Gemini',
    vendorDescription: 'Google Gemini models',
    modelName: 'gemini-2.5-pro',
    description: 'Gemini 2.5 Pro long-context multimodal reasoning model',
    icon: 'Gemini',
    tags: 'Chat,Reasoning,Vision,Tools',
    endpoints: ['gemini', 'openai'],
  },
  {
    vendorName: 'DeepSeek',
    vendorIcon: 'DeepSeek',
    vendorDescription: 'DeepSeek official models',
    modelName: 'deepseek-chat',
    description: 'DeepSeek general chat model',
    icon: 'DeepSeek',
    tags: 'Chat,Tools',
    endpoints: ['openai'],
  },
  {
    vendorName: 'DeepSeek',
    vendorIcon: 'DeepSeek',
    vendorDescription: 'DeepSeek official models',
    modelName: 'deepseek-reasoner',
    description: 'DeepSeek chain-of-thought reasoning model',
    icon: 'DeepSeek',
    tags: 'Chat,Reasoning',
    endpoints: ['openai'],
  },
];

/** Enriched vendor response VO (`Vendor`). */
export interface VendorVo {
  readonly id: number;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly status: number;
  readonly created_time: number;
  readonly updated_time: number;
  readonly model_count: number;
  readonly version: string;
}

/** Enriched model metadata response VO (`Model`). */
export interface ModelMetaVo {
  readonly id: number;
  readonly model_name: string;
  readonly description: string;
  readonly icon: string;
  readonly tags: string;
  readonly vendor_id: number;
  readonly endpoints: string;
  readonly supported_endpoints: string[];
  readonly status: number;
  readonly sync_official: number;
  readonly name_rule: number;
  readonly created_time: number;
  readonly updated_time: number;
  readonly bound_channels: Array<{name: string; type: number}>;
  readonly matched_models: string[];
  readonly matched_count: number;
  readonly has_metadata: boolean;
  readonly configured_channel_count: number;
  readonly square_state: ModelSquareState;
  readonly token_pricing?: ModelTokenPricing;
}

/** Bulk vendor operation DTO (`assign`, `merge`, `delete`). */
export interface VendorBulkOperationDto {
  action: 'assign' | 'merge' | 'delete';
  target_vendor_id?: number;
  source_vendor_ids?: number[];
  vendor_ids?: number[];
  model_ids?: number[];
  snapshot?: string;
}

function parseEndpointsArray(raw: string): string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.trim())
          .filter((x) => x !== '');
      }
    } catch {
      // Fall back to comma split.
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function serializeEndpointsField(
  endpoints?: string | readonly string[] | null,
): string {
  if (!endpoints) {
    return '';
  }
  if (Array.isArray(endpoints)) {
    return JSON.stringify(
      endpoints.map((s) => String(s).trim()).filter((s) => s !== ''),
    );
  }
  return String(endpoints).trim();
}

function formatVendorVo(row: VendorRow, modelCount: number): VendorVo {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    status: row.status,
    created_time: row.createdTime,
    updated_time: row.updatedTime,
    model_count: modelCount,
    version: computeVendorRecordVersion(row),
  };
}

/** Domain service for vendors, model catalog metadata, official upstream sync, missing models, and prefill groups. */
export class MetadataService {
  private readonly db: DatabaseClient;
  private readonly optionCenter: OptionCenter;
  private readonly fetchFn: typeof fetch;
  private readonly nowSeconds: () => number;

  constructor(deps: {
    db: DatabaseClient;
    optionCenter: OptionCenter;
    fetchFn?: typeof fetch;
    nowSeconds?: () => number;
  }) {
    this.db = deps.db;
    this.optionCenter = deps.optionCenter;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  // ==================== Vendors ====================

  /** `GET /api/vendors/` & `GET /api/vendors/search`. */
  async searchVendors(params: {
    keyword?: string;
    association?: string;
    page: number;
    pageSize: number;
  }): Promise<{
    items: VendorVo[];
    total: number;
    page: number;
    page_size: number;
  }> {
    const safePage = Math.max(1, params.page);
    const safePageSize = Math.min(200, Math.max(1, params.pageSize));
    const {items, total, modelCounts} = await searchVendorsPage(this.db, {
      keyword: params.keyword,
      association: params.association,
      page: safePage,
      pageSize: safePageSize,
    });
    return {
      items: items.map((v) => formatVendorVo(v, modelCounts.get(v.id) ?? 0)),
      total,
      page: safePage,
      page_size: safePageSize,
    };
  }

  /** `GET /api/vendors/:id`. */
  async getVendor(id: number): Promise<VendorVo> {
    const row = await findVendorById(this.db, id);
    if (!row) {
      throw new ResponseError({
        message: createMessage('Vendor does not exist'),
        statusCode: 404,
      });
    }
    const modelCount = await countModelsForVendor(this.db, id);
    return formatVendorVo(row, modelCount);
  }

  /** `POST /api/vendors/`. */
  async createVendor(dto: {
    name?: string;
    description?: string;
    icon?: string;
    status?: number;
  }): Promise<VendorVo> {
    const name = (dto.name ?? '').trim();
    if (!name || name.length > 128) {
      throw new ResponseError({
        message: createMessage('Vendor name must be 1 to 128 characters'),
      });
    }
    const duplicated = await isActiveVendorNameDuplicated(this.db, name);
    if (duplicated) {
      throw new ResponseError({
        message: createMessage('Vendor name already exists'),
        statusCode: 409,
        code: 'VENDOR_DUPLICATE',
      });
    }
    const now = this.nowSeconds();
    const created = await insertVendor(this.db, {
      name,
      description: (dto.description ?? '').trim(),
      icon: (dto.icon ?? '').trim(),
      status: dto.status ?? 1,
      createdTime: now,
      updatedTime: now,
    });
    return formatVendorVo(created, 0);
  }

  /** `POST /api/vendors/:id` (replaces `PUT /api/vendors/` per Cross-Phase Rule 6). */
  async updateVendor(
    id: number,
    dto: {
      name?: string;
      description?: string;
      icon?: string;
      status?: number;
      version?: string;
    },
  ): Promise<VendorVo> {
    const existing = await findVendorById(this.db, id);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Vendor does not exist'),
        statusCode: 404,
      });
    }
    if (
      dto.version &&
      dto.version.trim() !== '' &&
      dto.version !== computeVendorRecordVersion(existing)
    ) {
      throw new ResponseError({
        message: createMessage(
          'Vendor was modified by another administrator. Refresh and try again.',
        ),
        statusCode: 409,
        code: 'VENDOR_CONFLICT',
      });
    }

    const nextName = dto.name !== undefined ? dto.name.trim() : existing.name;
    if (!nextName || nextName.length > 128) {
      throw new ResponseError({
        message: createMessage('Vendor name must be 1 to 128 characters'),
      });
    }
    const duplicated = await isActiveVendorNameDuplicated(
      this.db,
      nextName,
      id,
    );
    if (duplicated) {
      throw new ResponseError({
        message: createMessage('Vendor name already exists'),
        statusCode: 409,
        code: 'VENDOR_DUPLICATE',
      });
    }

    const now = this.nowSeconds();
    const updated = await updateVendorById(this.db, id, {
      name: nextName,
      description:
        dto.description !== undefined
          ? dto.description.trim()
          : existing.description,
      icon: dto.icon !== undefined ? dto.icon.trim() : existing.icon,
      status: dto.status !== undefined ? dto.status : existing.status,
      updatedTime: now,
    });
    if (!updated) {
      throw new ResponseError({
        message: createMessage('Vendor does not exist'),
        statusCode: 404,
      });
    }
    const modelCount = await countModelsForVendor(this.db, id);
    return formatVendorVo(updated, modelCount);
  }

  /** `DELETE /api/vendors/:id` — refuses deletion with `409 VENDOR_REFERENCED` when models reference this vendor. */
  async deleteVendor(id: number): Promise<void> {
    const existing = await findVendorById(this.db, id);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Vendor does not exist'),
        statusCode: 404,
      });
    }
    const refCount = await countModelsForVendor(this.db, id);
    if (refCount > 0) {
      throw new ResponseError({
        message: createMessage(
          'Cannot delete vendor referenced by {{count}} models',
          {count: refCount},
        ),
        statusCode: 409,
        code: 'VENDOR_REFERENCED',
      });
    }
    await softDeleteVendorsByIds(this.db, [id]);
  }

  /** `POST /api/vendors/operations/preview` — builds a deterministic preview + `snapshot` hash for bulk ops. */
  async previewVendorBulkOperation(
    dto: VendorBulkOperationDto,
  ): Promise<Record<string, unknown>> {
    if (dto.action === 'assign') {
      const targetId = Number(dto.target_vendor_id ?? 0);
      if (targetId > 0) {
        const target = await findVendorById(this.db, targetId);
        if (!target) {
          throw new ResponseError({
            message: createMessage('Target vendor does not exist'),
            statusCode: 404,
          });
        }
      }
      const affectedModels = await findModelsByIdsOrVendors(this.db, {
        modelIds: dto.model_ids,
        vendorIds: dto.source_vendor_ids,
      });
      const snapshotPayload = JSON.stringify({
        action: 'assign',
        targetId,
        models: affectedModels.map((m) => [m.id, m.vendorId, m.updatedTime]),
      });
      const snapshot = crypto
        .createHash('sha256')
        .update(snapshotPayload, 'utf8')
        .digest('hex');
      return {
        action: 'assign',
        target_vendor_id: targetId,
        affected_model_count: affectedModels.length,
        affected_models: affectedModels.map((m) => ({
          id: m.id,
          model_name: m.modelName,
          vendor_id: m.vendorId,
        })),
        snapshot,
      };
    }

    if (dto.action === 'merge') {
      const targetId = Number(dto.target_vendor_id ?? 0);
      const sourceIds = Array.from(
        new Set(
          (dto.source_vendor_ids ?? []).filter(
            (id) => Number.isInteger(id) && id > 0 && id !== targetId,
          ),
        ),
      );
      if (targetId <= 0 || sourceIds.length === 0) {
        throw new ResponseError({
          message: createMessage(
            'Merge requires a valid target vendor and at least one distinct source vendor',
          ),
        });
      }
      const target = await findVendorById(this.db, targetId);
      if (!target) {
        throw new ResponseError({
          message: createMessage('Target vendor does not exist'),
          statusCode: 404,
        });
      }
      const sources = await findVendorsByIds(this.db, sourceIds);
      const affectedModels = await findModelsByIdsOrVendors(this.db, {
        vendorIds: sourceIds,
      });
      const snapshotPayload = JSON.stringify({
        action: 'merge',
        targetVersion: computeVendorRecordVersion(target),
        sourceVersions: sources
          .sort((a, b) => a.id - b.id)
          .map((s) => computeVendorRecordVersion(s)),
        models: affectedModels.map((m) => [m.id, m.vendorId, m.updatedTime]),
      });
      const snapshot = crypto
        .createHash('sha256')
        .update(snapshotPayload, 'utf8')
        .digest('hex');
      return {
        action: 'merge',
        target_vendor_id: targetId,
        source_vendor_ids: sourceIds,
        affected_vendor_count: sources.length,
        affected_model_count: affectedModels.length,
        snapshot,
      };
    }

    if (dto.action === 'delete') {
      const vendorIds = Array.from(
        new Set(
          (dto.vendor_ids ?? dto.source_vendor_ids ?? []).filter(
            (id) => Number.isInteger(id) && id > 0,
          ),
        ),
      );
      if (vendorIds.length === 0) {
        throw new ResponseError({
          message: createMessage('No vendor IDs provided'),
        });
      }
      const targetVendors = await findVendorsByIds(this.db, vendorIds);
      const referencedModels = await findModelsByIdsOrVendors(this.db, {
        vendorIds,
      });
      if (referencedModels.length > 0) {
        throw new ResponseError({
          message: createMessage(
            'Cannot delete vendors referenced by existing models',
          ),
          statusCode: 409,
          code: 'VENDOR_REFERENCED',
        });
      }
      const snapshotPayload = JSON.stringify({
        action: 'delete',
        vendorVersions: targetVendors
          .sort((a, b) => a.id - b.id)
          .map((v) => computeVendorRecordVersion(v)),
      });
      const snapshot = crypto
        .createHash('sha256')
        .update(snapshotPayload, 'utf8')
        .digest('hex');
      return {
        action: 'delete',
        vendor_ids: vendorIds,
        affected_vendor_count: targetVendors.length,
        affected_model_count: 0,
        snapshot,
      };
    }

    throw new ResponseError({
      message: createMessage('Unsupported vendor bulk operation'),
    });
  }

  /** `POST /api/vendors/operations` — executes `assign`, `merge`, or `delete` after verifying `snapshot`. */
  async executeVendorBulkOperation(
    dto: VendorBulkOperationDto,
  ): Promise<Record<string, unknown>> {
    const preview = await this.previewVendorBulkOperation(dto);
    if (
      dto.snapshot &&
      dto.snapshot.trim() !== '' &&
      dto.snapshot !== preview.snapshot
    ) {
      throw new ResponseError({
        message: createMessage(
          'Vendor data changed since preview. Please preview again.',
        ),
        statusCode: 409,
        code: 'VENDOR_SNAPSHOT_CONFLICT',
      });
    }

    const now = this.nowSeconds();
    if (dto.action === 'assign') {
      const targetId = Number(dto.target_vendor_id ?? 0);
      const updatedIds = await reassignModelsVendor(this.db, {
        targetVendorId: targetId,
        modelIds: dto.model_ids,
        sourceVendorIds: dto.source_vendor_ids,
        updatedTime: now,
      });
      return {
        action: 'assign',
        updated_models: updatedIds.length,
      };
    }

    if (dto.action === 'merge') {
      const targetId = Number(dto.target_vendor_id ?? 0);
      const sourceIds = (preview.source_vendor_ids as number[]) ?? [];
      let movedCount = 0;
      let deletedVendors = 0;
      await this.db.transaction(async (tx) => {
        const moved = await reassignModelsVendor(tx, {
          targetVendorId: targetId,
          sourceVendorIds: sourceIds,
          updatedTime: now,
        });
        movedCount = moved.length;
        const deleted = await softDeleteVendorsByIds(tx, sourceIds);
        deletedVendors = deleted.length;
      });
      return {
        action: 'merge',
        moved_models: movedCount,
        deleted_vendors: deletedVendors,
      };
    }

    const vendorIds = (preview.vendor_ids as number[]) ?? [];
    const deleted = await softDeleteVendorsByIds(this.db, vendorIds);
    return {
      action: 'delete',
      deleted_vendors: deleted.length,
    };
  }

  // ==================== Models (`DashboardListModels` + Metadata CRUD + Sync) ====================

  /** `GET /api/models` (no trailing slash, `AdminAuth`) -> `Record<channelType, string[]>`. */
  async getDashboardModelsByChannelType(): Promise<Record<number, string[]>> {
    const result: Record<number, string[]> = {};
    for (const [typeKey, modelsList] of Object.entries(
      BUILTIN_MODELS_BY_CHANNEL_TYPE,
    )) {
      result[Number(typeKey)] = [...modelsList];
    }
    const allChannels = await findAllChannels(this.db);
    for (const ch of allChannels) {
      const existing = result[ch.type] ?? [];
      const seen = new Set(existing);
      for (const m of ch.models.split(',')) {
        const trimmed = m.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          existing.push(trimmed);
        }
      }
      if (existing.length > 0) {
        result[ch.type] = existing;
      }
    }
    return result;
  }

  private async enrichModelMetaRows(
    persistedRows: readonly ModelMetaRow[],
    includeSyntheticConfigured: boolean,
    keywordFilter?: string,
  ): Promise<{
    allItems: ModelMetaVo[];
    vendorCounts: Record<number, number>;
  }> {
    const [allMetadata, channelAssignments, enabledConnections] =
      await Promise.all([
        listAllActiveModelsMeta(this.db),
        listChannelModelAssignments(this.db),
        listEnabledAbilitiesWithChannels(this.db),
      ]);

    const configuredByModel = new Map<string, number[]>();
    for (const ch of channelAssignments) {
      for (const modelName of ch.models) {
        let list = configuredByModel.get(modelName);
        if (!list) {
          list = [];
          configuredByModel.set(modelName, list);
        }
        list.push(ch.id);
      }
    }

    const enabledModelSet = new Set<string>();
    const boundChannelsByModel = new Map<
      string,
      Map<number, {name: string; type: number}>
    >();

    for (const conn of enabledConnections) {
      enabledModelSet.add(conn.model);
      let bMap = boundChannelsByModel.get(conn.model);
      if (!bMap) {
        bMap = new Map<number, {name: string; type: number}>();
        boundChannelsByModel.set(conn.model, bMap);
      }
      bMap.set(conn.channelId, {
        name: conn.channelName,
        type: conn.channelType,
      });
    }

    const allConcreteNames = new Set<string>(configuredByModel.keys());
    for (const row of persistedRows) {
      if (row.nameRule === NAME_RULE_EXACT) {
        allConcreteNames.add(row.modelName);
      }
    }
    const concreteNameList = Array.from(allConcreteNames);

    // Evaluate catalog precedence: `0` exact -> `1` prefix -> `3` suffix -> `2` contains!
    const policyByConcreteName = resolveModelMetadataByPrecedence(
      allMetadata,
      concreteNameList,
    );

    const concreteSquareStates = new Map<string, ModelSquareState>();
    for (const name of concreteNameList) {
      const policy = policyByConcreteName.get(name);
      if (policy && policy.status !== 1) {
        concreteSquareStates.set(name, 'hidden');
      } else if (enabledModelSet.has(name)) {
        concreteSquareStates.set(name, 'visible');
      } else {
        concreteSquareStates.set(name, 'unavailable');
      }
    }

    const buildVo = (row: ModelMetaRow, hasMetadata: boolean): ModelMetaVo => {
      const endpointsArr = parseEndpointsArray(row.endpoints);
      if (row.nameRule === NAME_RULE_EXACT) {
        const bound = Array.from(
          boundChannelsByModel.get(row.modelName)?.values() ?? [],
        );
        const channelIds = configuredByModel.get(row.modelName) ?? [];
        return {
          id: row.id,
          model_name: row.modelName,
          description: row.description,
          icon: row.icon,
          tags: row.tags,
          vendor_id: row.vendorId,
          endpoints: row.endpoints,
          supported_endpoints: endpointsArr,
          status: row.status,
          sync_official: row.syncOfficial,
          name_rule: row.nameRule,
          created_time: row.createdTime,
          updated_time: row.updatedTime,
          bound_channels: bound,
          matched_models: channelIds.length > 0 ? [row.modelName] : [],
          matched_count: channelIds.length > 0 ? 1 : 0,
          has_metadata: hasMetadata,
          configured_channel_count: channelIds.length,
          square_state:
            concreteSquareStates.get(row.modelName) ?? 'unavailable',
        };
      }

      // Pattern rule (`prefix`, `suffix`, `contains`): aggregate matched concrete channel models.
      const matchedModels: string[] = [];
      const channelIdUnion = new Set<number>();
      const boundUnion = new Map<number, {name: string; type: number}>();
      let visibleCount = 0;
      let hiddenCount = 0;

      for (const [concreteName, chIds] of configuredByModel.entries()) {
        if (!modelMetaMatchesName(row, concreteName)) {
          continue;
        }
        matchedModels.push(concreteName);
        for (const id of chIds) {
          channelIdUnion.add(id);
        }
        for (const [cid, info] of boundChannelsByModel
          .get(concreteName)
          ?.entries() ?? []) {
          boundUnion.set(cid, info);
        }
        const st = concreteSquareStates.get(concreteName);
        if (st === 'visible') {
          visibleCount += 1;
        } else if (st === 'hidden') {
          hiddenCount += 1;
        }
      }

      let squareState: ModelSquareState = 'unavailable';
      const totalMatched = matchedModels.length;
      if (totalMatched === 0) {
        if (row.status !== 1) {
          squareState = 'hidden';
        }
      } else if (hiddenCount === totalMatched) {
        squareState = 'hidden';
      } else if (visibleCount === totalMatched) {
        squareState = 'visible';
      } else if (visibleCount > 0) {
        squareState = 'partial';
      }

      return {
        id: row.id,
        model_name: row.modelName,
        description: row.description,
        icon: row.icon,
        tags: row.tags,
        vendor_id: row.vendorId,
        endpoints: row.endpoints,
        supported_endpoints: endpointsArr,
        status: row.status,
        sync_official: row.syncOfficial,
        name_rule: row.nameRule,
        created_time: row.createdTime,
        updated_time: row.updatedTime,
        bound_channels: Array.from(boundUnion.values()),
        matched_models: matchedModels.sort(),
        matched_count: totalMatched,
        has_metadata: hasMetadata,
        configured_channel_count: channelIdUnion.size,
        square_state: squareState,
      };
    };

    const allItems: ModelMetaVo[] = persistedRows.map((r) => buildVo(r, true));

    if (includeSyntheticConfigured) {
      const kwLower = (keywordFilter ?? '').trim().toLowerCase();
      for (const concreteName of Array.from(configuredByModel.keys()).sort()) {
        const coveredByAnyRule = allMetadata.some((rule) =>
          modelMetaMatchesName(rule, concreteName),
        );
        if (coveredByAnyRule) {
          continue;
        }
        if (kwLower && !concreteName.toLowerCase().includes(kwLower)) {
          continue;
        }
        allItems.push(
          buildVo(
            {
              id: 0,
              modelName: concreteName,
              description: '',
              icon: '',
              tags: '',
              vendorId: 0,
              endpoints: '',
              status: 1,
              syncOfficial: 0,
              nameRule: NAME_RULE_EXACT,
              createdTime: 0,
              updatedTime: 0,
              deletedAt: null,
            },
            false,
          ),
        );
      }
    }

    const vendorCounts: Record<number, number> = {};
    for (const meta of allMetadata) {
      if (meta.vendorId > 0) {
        vendorCounts[meta.vendorId] = (vendorCounts[meta.vendorId] ?? 0) + 1;
      }
    }

    return {allItems, vendorCounts};
  }

  private withTokenPricing(item: ModelMetaVo): ModelMetaVo {
    if (item.name_rule !== NAME_RULE_EXACT) return item;
    return {
      ...item,
      token_pricing: describeModelTokenPricing(
        item.model_name,
        this.optionCenter,
      ),
    };
  }

  /** `GET /api/models/` & `GET /api/models/search` (`AdminAuth`). */
  async listModelsMeta(params: {
    keyword?: string;
    vendor?: string;
    status?: string;
    syncOfficial?: string;
    page: number;
    pageSize: number;
  }): Promise<{
    items: ModelMetaVo[];
    total: number;
    page: number;
    page_size: number;
    vendor_counts: Record<number, number>;
  }> {
    const vendorNum =
      params.vendor && /^\d+$/.test(params.vendor.trim())
        ? Number(params.vendor.trim())
        : undefined;
    const statusNum =
      params.status !== undefined &&
      params.status.trim() !== '' &&
      /^-?\d+$/.test(params.status.trim())
        ? Number(params.status.trim())
        : undefined;
    const syncNum =
      params.syncOfficial !== undefined &&
      params.syncOfficial.trim() !== '' &&
      /^-?\d+$/.test(params.syncOfficial.trim())
        ? Number(params.syncOfficial.trim())
        : undefined;

    const persisted = await searchPersistedModelsMeta(this.db, {
      keyword: params.keyword,
      vendorId: vendorNum && vendorNum > 0 ? vendorNum : undefined,
      status: statusNum,
      syncOfficial: syncNum,
    });

    const includeSynthetic =
      statusNum === undefined &&
      syncNum === undefined &&
      (!vendorNum || vendorNum === 0);

    const {allItems, vendorCounts} = await this.enrichModelMetaRows(
      persisted,
      includeSynthetic,
      params.keyword,
    );

    const safePage = Math.max(1, params.page);
    const safePageSize = Math.min(200, Math.max(1, params.pageSize));
    const total = allItems.length;
    const start = Math.min((safePage - 1) * safePageSize, total);
    const end = Math.min(start + safePageSize, total);

    return {
      items: allItems
        .slice(start, end)
        .map((item) => this.withTokenPricing(item)),
      total,
      page: safePage,
      page_size: safePageSize,
      vendor_counts: vendorCounts,
    };
  }

  /** `GET /api/models/missing` — concrete channel models not matched by any active metadata rule. */
  async getMissingModels(): Promise<string[]> {
    const [allMetadata, channelAssignments] = await Promise.all([
      listAllActiveModelsMeta(this.db),
      listChannelModelAssignments(this.db),
    ]);
    const configuredNames = new Set<string>();
    for (const ch of channelAssignments) {
      for (const m of ch.models) {
        configuredNames.add(m);
      }
    }
    const missing: string[] = [];
    for (const name of Array.from(configuredNames).sort()) {
      const covered = allMetadata.some((rule) =>
        modelMetaMatchesName(rule, name),
      );
      if (!covered) {
        missing.push(name);
      }
    }
    return missing;
  }

  /** `GET /api/models/:id` (`AdminAuth`). */
  async getModelMeta(id: number): Promise<ModelMetaVo> {
    const row = await findModelMetaById(this.db, id);
    if (!row) {
      throw new ResponseError({
        message: createMessage('Model metadata does not exist'),
        statusCode: 404,
      });
    }
    const {allItems} = await this.enrichModelMetaRows([row], false);
    return this.withTokenPricing(allItems[0]);
  }

  private validateNameRule(rule: number): number {
    if (
      rule !== NAME_RULE_EXACT &&
      rule !== NAME_RULE_PREFIX &&
      rule !== NAME_RULE_CONTAINS &&
      rule !== NAME_RULE_SUFFIX
    ) {
      throw new ResponseError({
        message: createMessage('Invalid model name matching rule'),
      });
    }
    return rule;
  }

  /** `POST /api/models/` (`AdminAuth`). */
  async createModelMeta(dto: {
    model_name?: string;
    description?: string;
    icon?: string;
    tags?: string;
    vendor_id?: number;
    endpoints?: string | string[];
    supported_endpoints?: string[];
    status?: number;
    sync_official?: number;
    name_rule?: number;
  }): Promise<ModelMetaVo> {
    const modelName = (dto.model_name ?? '').trim();
    if (!modelName || modelName.length > 128) {
      throw new ResponseError({
        message: createMessage('Model name must be 1 to 128 characters'),
      });
    }
    const nameRule = this.validateNameRule(
      Math.trunc(dto.name_rule ?? NAME_RULE_EXACT),
    );
    const duplicated = await isActiveModelNameDuplicated(this.db, modelName);
    if (duplicated) {
      throw new ResponseError({
        message: createMessage('Model metadata already exists'),
        statusCode: 409,
      });
    }
    const vendorId = Math.max(0, Math.trunc(dto.vendor_id ?? 0));
    if (vendorId > 0) {
      const vendor = await findVendorById(this.db, vendorId);
      if (!vendor) {
        throw new ResponseError({
          message: createMessage('Vendor does not exist'),
        });
      }
    }
    const now = this.nowSeconds();
    const endpointsStr = serializeEndpointsField(
      dto.supported_endpoints ?? dto.endpoints,
    );
    const created = await insertModelMeta(this.db, {
      modelName,
      description: (dto.description ?? '').trim(),
      icon: (dto.icon ?? '').trim(),
      tags: (dto.tags ?? '').trim(),
      vendorId,
      endpoints: endpointsStr,
      status: dto.status ?? 1,
      syncOfficial: dto.sync_official ?? 1,
      nameRule,
      createdTime: now,
      updatedTime: now,
    });
    return this.getModelMeta(created.id);
  }

  /** `POST /api/models/:id` (replaces `PUT /api/models/` per Cross-Phase Rule 6; supports `?status_only=true`). */
  async updateModelMeta(
    id: number,
    dto: {
      model_name?: string;
      description?: string;
      icon?: string;
      tags?: string;
      vendor_id?: number;
      endpoints?: string | string[];
      supported_endpoints?: string[];
      status?: number;
      sync_official?: number;
      name_rule?: number;
    },
    statusOnly: boolean,
  ): Promise<ModelMetaVo> {
    const existing = await findModelMetaById(this.db, id);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Model metadata does not exist'),
        statusCode: 404,
      });
    }
    const now = this.nowSeconds();
    if (statusOnly) {
      const nextStatus = dto.status ?? existing.status;
      await updateModelMetaById(this.db, id, {
        status: nextStatus,
        updatedTime: now,
      });
      return this.getModelMeta(id);
    }

    const nextModelName =
      dto.model_name !== undefined ? dto.model_name.trim() : existing.modelName;
    if (!nextModelName || nextModelName.length > 128) {
      throw new ResponseError({
        message: createMessage('Model name must be 1 to 128 characters'),
      });
    }
    const duplicated = await isActiveModelNameDuplicated(
      this.db,
      nextModelName,
      id,
    );
    if (duplicated) {
      throw new ResponseError({
        message: createMessage('Model metadata already exists'),
        statusCode: 409,
      });
    }

    const nextNameRule =
      dto.name_rule !== undefined
        ? this.validateNameRule(Math.trunc(dto.name_rule))
        : existing.nameRule;
    const nextVendorId =
      dto.vendor_id !== undefined
        ? Math.max(0, Math.trunc(dto.vendor_id))
        : existing.vendorId;
    if (nextVendorId > 0) {
      const vendor = await findVendorById(this.db, nextVendorId);
      if (!vendor) {
        throw new ResponseError({
          message: createMessage('Vendor does not exist'),
        });
      }
    }

    const nextEndpoints =
      dto.supported_endpoints !== undefined || dto.endpoints !== undefined
        ? serializeEndpointsField(dto.supported_endpoints ?? dto.endpoints)
        : existing.endpoints;

    await updateModelMetaById(this.db, id, {
      modelName: nextModelName,
      description:
        dto.description !== undefined
          ? dto.description.trim()
          : existing.description,
      icon: dto.icon !== undefined ? dto.icon.trim() : existing.icon,
      tags: dto.tags !== undefined ? dto.tags.trim() : existing.tags,
      vendorId: nextVendorId,
      endpoints: nextEndpoints,
      status: dto.status !== undefined ? dto.status : existing.status,
      syncOfficial:
        dto.sync_official !== undefined
          ? dto.sync_official
          : existing.syncOfficial,
      nameRule: nextNameRule,
      updatedTime: now,
    });
    return this.getModelMeta(id);
  }

  /** `DELETE /api/models/:id` & `POST /api/models/delete`. */
  async deleteModelsMeta(ids: readonly number[]): Promise<number> {
    const cleanIds = Array.from(
      new Set(ids.filter((id) => Number.isInteger(id) && id > 0)),
    );
    if (cleanIds.length === 0) {
      return 0;
    }
    const deleted = await softDeleteModelsMetaByIds(this.db, cleanIds);
    return deleted.length;
  }

  private async loadOfficialCatalogEntries(
    upstreamUrl?: string,
  ): Promise<readonly OfficialCatalogEntry[]> {
    const trimmedUrl = (upstreamUrl ?? '').trim();
    if (!trimmedUrl) {
      return BUILTIN_OFFICIAL_CATALOG;
    }
    try {
      const resp = await this.fetchFn(trimmedUrl, {
        method: 'GET',
        headers: {Accept: 'application/json'},
      });
      if (!resp.ok) {
        return BUILTIN_OFFICIAL_CATALOG;
      }
      const json = (await resp.json()) as unknown;
      if (!Array.isArray(json)) {
        return BUILTIN_OFFICIAL_CATALOG;
      }
      const parsed: OfficialCatalogEntry[] = [];
      for (const raw of json) {
        if (!raw || typeof raw !== 'object') {
          continue;
        }
        const rec = raw as Record<string, unknown>;
        const modelName = String(rec.model_name ?? rec.modelName ?? '').trim();
        const vendorName = String(
          rec.vendor_name ?? rec.vendorName ?? 'OpenAI',
        ).trim();
        if (!modelName) {
          continue;
        }
        parsed.push({
          vendorName: vendorName || 'OpenAI',
          vendorIcon: String(rec.vendor_icon ?? rec.icon ?? ''),
          vendorDescription: String(rec.vendor_description ?? ''),
          modelName,
          description: String(rec.description ?? ''),
          icon: String(rec.icon ?? ''),
          tags: String(rec.tags ?? ''),
          endpoints: Array.isArray(rec.endpoints)
            ? rec.endpoints.map((e) => String(e))
            : [],
        });
      }
      return parsed.length > 0 ? parsed : BUILTIN_OFFICIAL_CATALOG;
    } catch {
      return BUILTIN_OFFICIAL_CATALOG;
    }
  }

  /** `GET /api/models/sync_upstream/preview` — previews official catalog sync without writing to DB. */
  async previewOfficialSync(
    params: {
      upstreamUrl?: string;
      onlyConfigured?: boolean;
    } = {},
  ): Promise<{
    vendors_to_create: string[];
    models_to_create: Array<{model_name: string; vendor_name: string}>;
    models_to_update: Array<{model_name: string; vendor_name: string}>;
    skipped_models: string[];
  }> {
    const [catalog, existingVendors, existingModels, channelAssignments] =
      await Promise.all([
        this.loadOfficialCatalogEntries(params.upstreamUrl),
        listAllActiveVendors(this.db),
        listAllActiveModelsMeta(this.db),
        listChannelModelAssignments(this.db),
      ]);

    const configuredSet = new Set<string>();
    for (const ch of channelAssignments) {
      for (const m of ch.models) {
        configuredSet.add(m);
      }
    }

    const vendorMap = new Map<string, VendorRow>();
    for (const v of existingVendors) {
      vendorMap.set(v.name.toLowerCase(), v);
    }
    const modelMap = new Map<string, ModelMetaRow>();
    for (const m of existingModels) {
      modelMap.set(m.modelName, m);
    }

    const vendorsToCreate = new Set<string>();
    const modelsToCreate: Array<{model_name: string; vendor_name: string}> = [];
    const modelsToUpdate: Array<{model_name: string; vendor_name: string}> = [];
    const skippedModels: string[] = [];

    for (const item of catalog) {
      if (params.onlyConfigured && !configuredSet.has(item.modelName)) {
        continue;
      }
      if (!vendorMap.has(item.vendorName.toLowerCase())) {
        vendorsToCreate.add(item.vendorName);
      }
      const current = modelMap.get(item.modelName);
      if (!current) {
        modelsToCreate.push({
          model_name: item.modelName,
          vendor_name: item.vendorName,
        });
      } else if (current.syncOfficial === 0) {
        skippedModels.push(item.modelName);
      } else {
        modelsToUpdate.push({
          model_name: item.modelName,
          vendor_name: item.vendorName,
        });
      }
    }

    return {
      vendors_to_create: Array.from(vendorsToCreate),
      models_to_create: modelsToCreate,
      models_to_update: modelsToUpdate,
      skipped_models: skippedModels,
    };
  }

  /** `POST /api/models/sync_upstream` — syncs official vendor and model metadata, honoring `sync_official === 0`. */
  async applyOfficialSync(
    params: {
      upstreamUrl?: string;
      onlyConfigured?: boolean;
      selectedModels?: readonly string[];
      overwrite?: boolean;
    } = {},
  ): Promise<{
    created_vendors: number;
    created_models: number;
    updated_models: number;
    skipped_models: number;
  }> {
    const [catalog, existingVendors, channelAssignments] = await Promise.all([
      this.loadOfficialCatalogEntries(params.upstreamUrl),
      listAllActiveVendors(this.db),
      listChannelModelAssignments(this.db),
    ]);

    const configuredSet = new Set<string>();
    for (const ch of channelAssignments) {
      for (const m of ch.models) {
        configuredSet.add(m);
      }
    }
    const selectedSet =
      params.selectedModels && params.selectedModels.length > 0
        ? new Set(params.selectedModels)
        : undefined;

    const vendorByLowerName = new Map<string, VendorRow>();
    for (const v of existingVendors) {
      vendorByLowerName.set(v.name.toLowerCase(), v);
    }

    const now = this.nowSeconds();
    let createdVendors = 0;
    let createdModels = 0;
    let updatedModels = 0;
    let skippedModels = 0;

    for (const item of catalog) {
      if (params.onlyConfigured && !configuredSet.has(item.modelName)) {
        continue;
      }
      if (selectedSet && !selectedSet.has(item.modelName)) {
        continue;
      }

      let vendor = vendorByLowerName.get(item.vendorName.toLowerCase());
      if (!vendor) {
        vendor = await insertVendor(this.db, {
          name: item.vendorName,
          description: item.vendorDescription,
          icon: item.vendorIcon,
          status: 1,
          createdTime: now,
          updatedTime: now,
        });
        vendorByLowerName.set(vendor.name.toLowerCase(), vendor);
        createdVendors += 1;
      }

      const existingModel = await findModelMetaByName(this.db, item.modelName);
      if (!existingModel) {
        await insertModelMeta(this.db, {
          modelName: item.modelName,
          description: item.description,
          icon: item.icon,
          tags: item.tags,
          vendorId: vendor.id,
          endpoints: serializeEndpointsField(item.endpoints),
          status: 1,
          syncOfficial: 1,
          nameRule: item.nameRule ?? NAME_RULE_EXACT,
          createdTime: now,
          updatedTime: now,
        });
        createdModels += 1;
      } else if (existingModel.syncOfficial === 0 && !params.overwrite) {
        skippedModels += 1;
      } else {
        await updateModelMetaById(this.db, existingModel.id, {
          description: item.description,
          icon: item.icon,
          tags: item.tags,
          vendorId: vendor.id,
          endpoints: serializeEndpointsField(item.endpoints),
          updatedTime: now,
        });
        updatedModels += 1;
      }
    }

    return {
      created_vendors: createdVendors,
      created_models: createdModels,
      updated_models: updatedModels,
      skipped_models: skippedModels,
    };
  }

  // ==================== Prefill Groups ====================

  private formatPrefillGroupVo(row: PrefillGroupRow): Record<string, unknown> {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      items: row.items,
      description: row.description,
      created_time: row.createdTime,
      updated_time: row.updatedTime,
    };
  }

  /** `GET /api/prefill_group` — lists active prefill groups optionally filtered by `type`. */
  async getPrefillGroups(
    typeFilter?: string,
  ): Promise<Record<string, unknown>[]> {
    const rows = await listPrefillGroups(this.db, typeFilter);
    return rows.map((r) => this.formatPrefillGroupVo(r));
  }

  /** `POST /api/prefill_group` — creates a prefill group enforcing partial unique `uk_prefill_name WHERE deleted_at IS NULL`. */
  async createPrefillGroup(dto: {
    name?: string;
    type?: string;
    items?: unknown;
    description?: string;
  }): Promise<Record<string, unknown>> {
    const name = (dto.name ?? '').trim();
    const type = (dto.type ?? '').trim();
    if (!name || name.length > 64) {
      throw new ResponseError({
        message: createMessage('Group name must be 1 to 64 characters'),
      });
    }
    if (!type || type.length > 32) {
      throw new ResponseError({
        message: createMessage('Group type is required'),
      });
    }
    const duplicated = await isPrefillGroupNameDuplicated(this.db, name);
    if (duplicated) {
      throw new ResponseError({
        message: createMessage('Prefill group name already exists'),
        statusCode: 409,
      });
    }
    const now = this.nowSeconds();
    const created = await insertPrefillGroup(this.db, {
      name,
      type,
      items: dto.items ?? [],
      description: (dto.description ?? '').trim(),
      createdTime: now,
      updatedTime: now,
    });
    return this.formatPrefillGroupVo(created);
  }

  /** `POST /api/prefill_group/:id` (replaces `PUT /api/prefill_group/` per Cross-Phase Rule 6). */
  async updatePrefillGroup(
    id: number,
    dto: {
      name?: string;
      type?: string;
      items?: unknown;
      description?: string;
    },
  ): Promise<Record<string, unknown>> {
    const existing = await findPrefillGroupById(this.db, id);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Prefill group does not exist'),
        statusCode: 404,
      });
    }
    const nextName = dto.name !== undefined ? dto.name.trim() : existing.name;
    if (!nextName || nextName.length > 64) {
      throw new ResponseError({
        message: createMessage('Group name must be 1 to 64 characters'),
      });
    }
    const duplicated = await isPrefillGroupNameDuplicated(
      this.db,
      nextName,
      id,
    );
    if (duplicated) {
      throw new ResponseError({
        message: createMessage('Prefill group name already exists'),
        statusCode: 409,
      });
    }
    const nextType = dto.type !== undefined ? dto.type.trim() : existing.type;
    if (!nextType) {
      throw new ResponseError({
        message: createMessage('Group type is required'),
      });
    }

    const updated = await updatePrefillGroupById(this.db, id, {
      name: nextName,
      type: nextType,
      items: dto.items !== undefined ? dto.items : existing.items,
      description:
        dto.description !== undefined
          ? dto.description.trim()
          : existing.description,
      updatedTime: this.nowSeconds(),
    });
    if (!updated) {
      throw new ResponseError({
        message: createMessage('Prefill group does not exist'),
        statusCode: 404,
      });
    }
    return this.formatPrefillGroupVo(updated);
  }

  /** `DELETE /api/prefill_group/:id` — soft-deletes a prefill group so its name can be reused later. */
  async deletePrefillGroup(id: number): Promise<void> {
    const deleted = await softDeletePrefillGroupById(this.db, id);
    if (!deleted) {
      throw new ResponseError({
        message: createMessage('Prefill group does not exist'),
        statusCode: 404,
      });
    }
  }
}
