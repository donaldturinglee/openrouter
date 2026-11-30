import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {AuthenticatedActor} from '../../../framework/security/auth_middleware.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {listDistinctEnabledModels} from '../../channel_service/repository/ability_repository.js';
import {
  getUserAutoGroups,
  getUserUsableGroups,
  isUserSelectableAutoSubgroup,
} from '../../channel_service/service/channel_select_service.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {findUserById} from '../../user_service/repository/user_repository.js';
import {
  MAX_TOKEN_QUOTA,
  TOKEN_STATUS_ENABLED,
  TOKEN_STATUS_EXHAUSTED,
  TOKEN_STATUS_EXPIRED,
  formatFullTokenKey,
  generateTokenKey,
  maskTokenKey,
  parseTokenAutoGroups,
  parseTokenModelLimitsMap,
  serializeTokenAutoGroups,
  type TokenRow,
} from '../domain/token.js';
import {
  countUserTokens,
  findTokenById,
  findTokenByIdAndUser,
  findUserTokensByIds,
  insertToken,
  listUserTokensPage,
  searchUserTokensPage,
  softDeleteTokenBatchByUser,
  softDeleteTokenByIdAndUser,
  updateTokenByIdAndUser,
} from '../repository/token_repository.js';
import type {TokenCacheManager} from './token_cache_service.js';

/** Masked token response shape returned by console `/api/token/*` endpoints. */
export interface MaskedTokenVo {
  readonly id: number;
  readonly user_id: number;
  readonly key: string;
  readonly status: number;
  readonly name: string;
  readonly created_time: number;
  readonly accessed_time: number;
  readonly expired_time: number;
  readonly remain_quota: number;
  readonly unlimited_quota: boolean;
  readonly model_limits_enabled: boolean;
  readonly model_limits: string;
  readonly allow_ips: string;
  readonly used_quota: number;
  readonly group: string;
  readonly cross_group_retry: boolean;
  readonly auto_groups: string[] | null;
  readonly allow_user_quota_query: boolean;
}

/** Converts a `TokenRow` into a masked console response VO (never exposing plaintext `key`). */
export function buildMaskedTokenVo(row: TokenRow): MaskedTokenVo {
  const autoGroups = parseTokenAutoGroups(row.autoGroups);
  return {
    id: row.id,
    user_id: row.userId,
    key: maskTokenKey(row.key),
    status: row.status,
    name: row.name,
    created_time: row.createdTime,
    accessed_time: row.accessedTime,
    expired_time: row.expiredTime,
    remain_quota: row.remainQuota,
    unlimited_quota: row.unlimitedQuota,
    model_limits_enabled: row.modelLimitsEnabled,
    model_limits: row.modelLimits,
    allow_ips: row.allowIps ?? '',
    used_quota: row.usedQuota,
    group: row.group,
    cross_group_retry: row.crossGroupRetry,
    auto_groups: autoGroups.length > 0 ? autoGroups : null,
    allow_user_quota_query: row.allowUserQuotaQuery,
  };
}

/** Payload accepted by `POST /api/token/` and `POST /api/token/:id`. */
export interface UpsertTokenRequestDto {
  id?: number;
  name?: string;
  status?: number;
  expired_time?: number;
  remain_quota?: number;
  unlimited_quota?: boolean;
  model_limits_enabled?: boolean;
  model_limits?: string;
  allow_ips?: string | null;
  group?: string;
  cross_group_retry?: boolean;
  auto_groups?: string[] | null;
  allow_user_quota_query?: boolean;
}

/** Domain service for relay API key CRUD, key disclosure, token usage, and OpenAI-compatible billing queries. */
export class TokenService {
  private readonly db: DatabaseClient;
  private readonly optionCenter: OptionCenter;
  private readonly tokenCache: TokenCacheManager;
  private readonly nowSeconds: () => number;

  constructor(deps: {
    db: DatabaseClient;
    optionCenter: OptionCenter;
    tokenCache: TokenCacheManager;
    nowSeconds?: () => number;
  }) {
    this.db = deps.db;
    this.optionCenter = deps.optionCenter;
    this.tokenCache = deps.tokenCache;
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private getMaxTokenQuota(): number {
    const quotaPerUnit = this.optionCenter.getFloat('QuotaPerUnit', 500_000);
    const computed = Math.trunc(1_000_000_000 * quotaPerUnit);
    if (!Number.isSafeInteger(computed) || computed <= 0) {
      return MAX_TOKEN_QUOTA;
    }
    return Math.min(computed, MAX_TOKEN_QUOTA);
  }

  private getMaxUserTokens(): number {
    const val = this.optionCenter.getInt('token_setting.max_user_tokens', 1000);
    return val > 0 ? val : 1000;
  }

  private getMaxTokenAutoGroups(): number {
    const val = this.optionCenter.getInt('MaxTokenAutoGroups', 5);
    return val > 0 ? val : 5;
  }

  private async resolveActorUserGroup(
    actor: AuthenticatedActor,
  ): Promise<string> {
    if (actor.group && actor.group.trim() !== '') {
      return actor.group.trim();
    }
    const user = await findUserById(this.db, actor.userId);
    return user?.group || 'default';
  }

  private validateAndSerializeAutoGroups(
    userGroup: string,
    groups: readonly string[] | null | undefined,
  ): string {
    if (!groups || groups.length === 0) {
      return '';
    }
    const maxCount = this.getMaxTokenAutoGroups();
    if (groups.length > maxCount) {
      throw new ResponseError({
        message: createMessage(
          'A token can select at most {{max}} Auto groups',
          {max: maxCount},
        ),
      });
    }
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const rawGroup of groups) {
      const group = typeof rawGroup === 'string' ? rawGroup.trim() : '';
      if (!group) {
        continue;
      }
      if (seen.has(group)) {
        throw new ResponseError({
          message: createMessage('Auto group {{group}} is duplicated', {group}),
        });
      }
      seen.add(group);
      if (!isUserSelectableAutoSubgroup(this.optionCenter, userGroup, group)) {
        throw new ResponseError({
          message: createMessage(
            'Auto group {{group}} is unavailable or unauthorized',
            {group},
          ),
        });
      }
      clean.push(group);
    }
    return serializeTokenAutoGroups(clean);
  }

  private validateTokenNameAndQuota(
    name: string,
    unlimitedQuota: boolean,
    remainQuota: number,
  ): void {
    if (Buffer.byteLength(name, 'utf8') > 50) {
      throw new ResponseError({
        message: createMessage('Token name is too long'),
      });
    }
    if (!unlimitedQuota) {
      if (!Number.isSafeInteger(remainQuota) || remainQuota < 0) {
        throw new ResponseError({
          message: createMessage('Quota value cannot be negative'),
        });
      }
      const maxQuota = this.getMaxTokenQuota();
      if (remainQuota > maxQuota) {
        throw new ResponseError({
          message: createMessage(
            'Quota value exceeds valid range, maximum is {{max}}',
            {max: String(maxQuota)},
          ),
        });
      }
    }
  }

  /** `GET /api/token/` — paginated masked token list for the authenticated user. */
  async listTokens(
    actor: AuthenticatedActor,
    page: number,
    pageSize: number,
  ): Promise<{
    page: number;
    page_size: number;
    total: number;
    items: MaskedTokenVo[];
  }> {
    const safePage = Math.max(1, page);
    const safePageSize = Math.min(100, Math.max(1, pageSize));
    const {items, total} = await listUserTokensPage(
      this.db,
      actor.userId,
      safePage,
      safePageSize,
    );
    return {
      page: safePage,
      page_size: safePageSize,
      total,
      items: items.map(buildMaskedTokenVo),
    };
  }

  /** `GET /api/token/search` — paginated masked search by `keyword` and/or `token`. */
  async searchTokens(
    actor: AuthenticatedActor,
    params: {
      keyword?: string;
      token?: string;
      page: number;
      pageSize: number;
    },
  ): Promise<{
    page: number;
    page_size: number;
    total: number;
    items: MaskedTokenVo[];
  }> {
    const safePage = Math.max(1, params.page);
    const safePageSize = Math.min(100, Math.max(1, params.pageSize));
    const {items, total} = await searchUserTokensPage(this.db, {
      userId: actor.userId,
      keyword: params.keyword,
      token: params.token,
      page: safePage,
      pageSize: safePageSize,
    });
    return {
      page: safePage,
      page_size: safePageSize,
      total,
      items: items.map(buildMaskedTokenVo),
    };
  }

  /** `GET /api/token/auto_groups` — returns selectable auto-groups and `max_count` for the caller. */
  async getAutoGroupOptions(actor: AuthenticatedActor): Promise<{
    groups: string[];
    max_count: number;
  }> {
    const userGroup = await this.resolveActorUserGroup(actor);
    return {
      groups: getUserAutoGroups(this.optionCenter, userGroup),
      max_count: this.getMaxTokenAutoGroups(),
    };
  }

  /** `GET /api/token/:id` — returns a single masked token owned by the caller. */
  async getToken(
    actor: AuthenticatedActor,
    id: number,
  ): Promise<MaskedTokenVo> {
    const row = await findTokenByIdAndUser(this.db, id, actor.userId);
    if (!row) {
      throw new ResponseError({
        message: createMessage('Token does not exist'),
      });
    }
    return buildMaskedTokenVo(row);
  }

  /** `POST /api/token/:id/key` — audited plaintext `sk-` disclosure for a single token. */
  async revealTokenKey(
    actor: AuthenticatedActor,
    id: number,
  ): Promise<{id: number; name: string; key: string}> {
    const row = await findTokenByIdAndUser(this.db, id, actor.userId);
    if (!row) {
      throw new ResponseError({
        message: createMessage('Token does not exist'),
      });
    }
    return {
      id: row.id,
      name: row.name,
      key: formatFullTokenKey(row.key),
    };
  }

  /** `POST /api/token/batch/keys` — audited plaintext `sk-` disclosure for up to 100 tokens owned by caller. */
  async revealTokenKeysBatch(
    actor: AuthenticatedActor,
    ids: readonly number[],
  ): Promise<{keys: Record<number, string>}> {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new ResponseError({
        message: createMessage('No token IDs provided'),
      });
    }
    const uniqueIds = Array.from(
      new Set(ids.filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (uniqueIds.length === 0 || uniqueIds.length > 100) {
      throw new ResponseError({
        message: createMessage(
          'Batch key query accepts between 1 and 100 token IDs',
        ),
      });
    }
    const rows = await findUserTokensByIds(this.db, actor.userId, uniqueIds);
    const keys: Record<number, string> = {};
    for (const row of rows) {
      keys[row.id] = formatFullTokenKey(row.key);
    }
    return {keys};
  }

  /** `POST /api/token/` — creates a new 48-char relay API key enforcing `max_user_tokens`. */
  async addToken(
    actor: AuthenticatedActor,
    dto: UpsertTokenRequestDto,
  ): Promise<void> {
    const name = (dto.name ?? '').trim();
    const unlimitedQuota = Boolean(dto.unlimited_quota);
    const remainQuota = Math.trunc(dto.remain_quota ?? 0);
    this.validateTokenNameAndQuota(name, unlimitedQuota, remainQuota);

    const maxTokens = this.getMaxUserTokens();
    const existingCount = await countUserTokens(this.db, actor.userId);
    if (existingCount >= maxTokens) {
      throw new ResponseError({
        message: createMessage('Maximum number of tokens reached ({{max}})', {
          max: maxTokens,
        }),
      });
    }

    const userGroup = await this.resolveActorUserGroup(actor);
    const requestedGroup = (dto.group ?? '').trim();
    if (requestedGroup !== '') {
      const usable = getUserUsableGroups(this.optionCenter, userGroup);
      if (!Object.prototype.hasOwnProperty.call(usable, requestedGroup)) {
        throw new ResponseError({
          message: createMessage('No permission to use group {{group}}', {
            group: requestedGroup,
          }),
        });
      }
    }

    let crossGroupRetry = Boolean(dto.cross_group_retry);
    let autoGroupsSerialized = '';
    if (requestedGroup === 'auto') {
      autoGroupsSerialized = this.validateAndSerializeAutoGroups(
        userGroup,
        dto.auto_groups,
      );
    } else {
      crossGroupRetry = false;
    }

    const now = this.nowSeconds();
    const expiredTime =
      dto.expired_time === undefined ? -1 : Math.trunc(dto.expired_time);
    const allowUserQuotaQuery =
      dto.allow_user_quota_query === undefined
        ? true
        : Boolean(dto.allow_user_quota_query);

    await insertToken(this.db, {
      userId: actor.userId,
      name,
      key: generateTokenKey(),
      status: TOKEN_STATUS_ENABLED,
      createdTime: now,
      accessedTime: now,
      expiredTime,
      remainQuota: unlimitedQuota ? 0 : remainQuota,
      unlimitedQuota,
      modelLimitsEnabled: Boolean(dto.model_limits_enabled),
      modelLimits: dto.model_limits ?? '',
      allowIps: dto.allow_ips ?? '',
      usedQuota: 0,
      group: requestedGroup,
      crossGroupRetry,
      autoGroups: autoGroupsSerialized,
      allowUserQuotaQuery,
    });
  }

  /**
   * `POST /api/token/:id` — updates an existing token (`?status_only=true` or full edit),
   * raising the 10-second Valkey fence BEFORE mutating PostgreSQL.
   */
  async updateToken(
    actor: AuthenticatedActor,
    id: number,
    dto: UpsertTokenRequestDto,
    statusOnly: boolean,
  ): Promise<MaskedTokenVo> {
    const existing = await findTokenByIdAndUser(this.db, id, actor.userId);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Token does not exist'),
      });
    }

    const now = this.nowSeconds();

    if (statusOnly) {
      const nextStatus = dto.status ?? existing.status;
      if (nextStatus === TOKEN_STATUS_ENABLED) {
        if (existing.expiredTime !== -1 && existing.expiredTime < now) {
          throw new ResponseError({
            message: createMessage(
              'Token has expired and cannot be enabled; please modify the expiration time of this token first',
            ),
          });
        }
        if (!existing.unlimitedQuota && existing.remainQuota <= 0) {
          throw new ResponseError({
            message: createMessage(
              'Token available quota is exhausted and cannot be enabled; please modify the remaining quota of this token first',
            ),
          });
        }
      }

      await this.tokenCache.invalidateTokenCacheForMutation(existing.key);
      const updated = await updateTokenByIdAndUser(this.db, id, actor.userId, {
        status: nextStatus,
      });
      if (!updated) {
        throw new ResponseError({
          message: createMessage('Token does not exist'),
        });
      }
      return buildMaskedTokenVo(updated);
    }

    const nextName = dto.name !== undefined ? dto.name.trim() : existing.name;
    const nextUnlimitedQuota =
      dto.unlimited_quota !== undefined
        ? Boolean(dto.unlimited_quota)
        : existing.unlimitedQuota;
    const nextRemainQuota =
      dto.remain_quota !== undefined
        ? Math.trunc(dto.remain_quota)
        : existing.remainQuota;

    this.validateTokenNameAndQuota(
      nextName,
      nextUnlimitedQuota,
      nextRemainQuota,
    );

    const nextExpiredTime =
      dto.expired_time !== undefined
        ? Math.trunc(dto.expired_time)
        : existing.expiredTime;

    let nextStatus = existing.status;
    if (
      existing.status === TOKEN_STATUS_EXPIRED &&
      (nextExpiredTime === -1 || nextExpiredTime > now)
    ) {
      nextStatus = TOKEN_STATUS_ENABLED;
    }
    if (
      existing.status === TOKEN_STATUS_EXHAUSTED &&
      (nextUnlimitedQuota || nextRemainQuota > 0)
    ) {
      nextStatus = TOKEN_STATUS_ENABLED;
    }

    const userGroup = await this.resolveActorUserGroup(actor);
    const nextGroup =
      dto.group !== undefined ? dto.group.trim() : existing.group;
    if (nextGroup !== '') {
      const usable = getUserUsableGroups(this.optionCenter, userGroup);
      if (!Object.prototype.hasOwnProperty.call(usable, nextGroup)) {
        throw new ResponseError({
          message: createMessage('No permission to use group {{group}}', {
            group: nextGroup,
          }),
        });
      }
    }

    let nextCrossGroupRetry =
      dto.cross_group_retry !== undefined
        ? Boolean(dto.cross_group_retry)
        : existing.crossGroupRetry;
    let nextAutoGroups = existing.autoGroups;
    if (nextGroup === 'auto') {
      if (dto.auto_groups !== undefined) {
        nextAutoGroups = this.validateAndSerializeAutoGroups(
          userGroup,
          dto.auto_groups,
        );
      }
    } else {
      nextCrossGroupRetry = false;
      nextAutoGroups = '';
    }

    const nextAllowUserQuotaQuery =
      dto.allow_user_quota_query !== undefined
        ? Boolean(dto.allow_user_quota_query)
        : existing.allowUserQuotaQuery;

    await this.tokenCache.invalidateTokenCacheForMutation(existing.key);
    const updated = await updateTokenByIdAndUser(this.db, id, actor.userId, {
      name: nextName,
      status: nextStatus,
      expiredTime: nextExpiredTime,
      remainQuota: nextRemainQuota,
      unlimitedQuota: nextUnlimitedQuota,
      modelLimitsEnabled:
        dto.model_limits_enabled !== undefined
          ? Boolean(dto.model_limits_enabled)
          : existing.modelLimitsEnabled,
      modelLimits:
        dto.model_limits !== undefined
          ? dto.model_limits
          : existing.modelLimits,
      allowIps:
        dto.allow_ips !== undefined ? (dto.allow_ips ?? '') : existing.allowIps,
      group: nextGroup,
      crossGroupRetry: nextCrossGroupRetry,
      autoGroups: nextAutoGroups,
      allowUserQuotaQuery: nextAllowUserQuotaQuery,
    });
    if (!updated) {
      throw new ResponseError({
        message: createMessage('Token does not exist'),
      });
    }
    return buildMaskedTokenVo(updated);
  }

  /** `DELETE /api/token/:id` — fences cache and soft-deletes a single token owned by caller. */
  async deleteToken(actor: AuthenticatedActor, id: number): Promise<void> {
    const existing = await findTokenByIdAndUser(this.db, id, actor.userId);
    if (!existing) {
      throw new ResponseError({
        message: createMessage('Token does not exist'),
      });
    }
    await this.tokenCache.invalidateTokenCacheForMutation(existing.key);
    await softDeleteTokenByIdAndUser(this.db, id, actor.userId);
  }

  /** `POST /api/token/batch` — fences cache and soft-deletes multiple tokens owned by caller. */
  async deleteTokensBatch(
    actor: AuthenticatedActor,
    ids: readonly number[],
  ): Promise<number> {
    const cleanIds = Array.from(
      new Set(ids.filter((id) => Number.isInteger(id) && id > 0)),
    );
    if (cleanIds.length === 0) {
      throw new ResponseError({
        message: createMessage('No token IDs provided'),
      });
    }
    const existingRows = await findUserTokensByIds(
      this.db,
      actor.userId,
      cleanIds,
    );
    await Promise.all(
      existingRows.map((row) =>
        this.tokenCache.invalidateTokenCacheForMutation(row.key),
      ),
    );
    const deleted = await softDeleteTokenBatchByUser(
      this.db,
      actor.userId,
      cleanIds,
    );
    return deleted.length;
  }

  /** `GET /api/user/models` — lists distinct enabled models across the caller's usable groups (`?group=` optional). */
  async listUserAvailableModels(
    actor: AuthenticatedActor,
    groupFilter?: string,
  ): Promise<string[]> {
    const userGroup = await this.resolveActorUserGroup(actor);
    const usable = getUserUsableGroups(this.optionCenter, userGroup);
    const trimmedGroup = (groupFilter ?? '').trim();

    if (trimmedGroup === '') {
      const concreteGroups = Object.keys(usable).filter((g) => g !== 'auto');
      return listDistinctEnabledModels(this.db, concreteGroups);
    }

    if (trimmedGroup === 'auto') {
      if (!Object.prototype.hasOwnProperty.call(usable, 'auto')) {
        return [];
      }
      const autoGroups = getUserAutoGroups(this.optionCenter, userGroup);
      return listDistinctEnabledModels(this.db, autoGroups);
    }

    if (
      !Object.prototype.hasOwnProperty.call(usable, trimmedGroup) &&
      trimmedGroup !== userGroup
    ) {
      return [];
    }
    return listDistinctEnabledModels(this.db, [trimmedGroup]);
  }

  /**
   * `GET /api/usage/token/` — read-only token usage payload (`TokenAuthReadOnly`),
   * omitting `user_quota` unless `token.allowUserQuotaQuery` is true.
   */
  async buildTokenUsageResponse(token: TokenRow): Promise<{
    code: true;
    message: 'ok';
    data: Record<string, unknown>;
  }> {
    const freshToken = (await findTokenById(this.db, token.id)) ?? token;
    const expiresAt =
      freshToken.expiredTime === -1 ? 0 : freshToken.expiredTime;

    const data: Record<string, unknown> = {
      object: 'token_usage',
      name: freshToken.name,
      total_granted: freshToken.remainQuota + freshToken.usedQuota,
      total_used: freshToken.usedQuota,
      total_available: freshToken.remainQuota,
      unlimited_quota: freshToken.unlimitedQuota,
      model_limits: parseTokenModelLimitsMap(freshToken.modelLimits),
      model_limits_enabled: freshToken.modelLimitsEnabled,
      expires_at: expiresAt,
    };

    if (freshToken.allowUserQuotaQuery) {
      const owner = await findUserById(this.db, freshToken.userId);
      if (!owner) {
        throw new ResponseError({
          message: createMessage('Failed to get token info'),
        });
      }
      data.user_quota = {
        total_available: owner.quota,
        total_used: owner.usedQuota,
      };
    }

    return {
      code: true,
      message: 'ok',
      data,
    };
  }

  private convertQuotaToDisplayUnits(quotaUnits: number): number {
    const quotaPerUnit = this.optionCenter.getFloat('QuotaPerUnit', 500_000);
    const displayType = this.optionCenter
      .get('general_setting.quota_display_type')
      .trim()
      .toUpperCase();
    if (displayType === 'TOKENS') {
      return quotaUnits;
    }
    if (displayType === 'CNY') {
      const exchangeRate = this.optionCenter.getFloat('USDExchangeRate', 7.3);
      return (quotaUnits / quotaPerUnit) * exchangeRate;
    }
    return quotaUnits / quotaPerUnit;
  }

  /** `GET /dashboard/billing/subscription` & `/v1/dashboard/billing/subscription` (`controller/billing.go`). */
  async getBillingSubscription(
    tokenId: number,
    userId: number,
  ): Promise<Record<string, unknown>> {
    const displayTokenStat = this.optionCenter.getBool(
      'DisplayTokenStatEnabled',
      true,
    );
    let remainQuota: number;
    let usedQuota: number;
    let expiredTime = 0;
    let unlimited = false;

    if (displayTokenStat) {
      const token = await findTokenById(this.db, tokenId);
      if (!token) {
        return {
          error: {
            message: 'Token not found',
            type: 'upstream_error',
          },
        };
      }
      expiredTime = token.expiredTime <= 0 ? 0 : token.expiredTime;
      remainQuota = token.remainQuota;
      usedQuota = token.usedQuota;
      unlimited = token.unlimitedQuota;
    } else {
      const user = await findUserById(this.db, userId);
      if (!user) {
        return {
          error: {
            message: 'User not found',
            type: 'upstream_error',
          },
        };
      }
      remainQuota = user.quota;
      usedQuota = user.usedQuota;
    }

    let amount = this.convertQuotaToDisplayUnits(remainQuota + usedQuota);
    if (unlimited) {
      amount = 100_000_000;
    }

    return {
      object: 'billing_subscription',
      has_payment_method: true,
      soft_limit_usd: amount,
      hard_limit_usd: amount,
      system_hard_limit_usd: amount,
      access_until: expiredTime,
    };
  }

  /** `GET /dashboard/billing/usage` & `/v1/dashboard/billing/usage` (`controller/billing.go`). */
  async getBillingUsage(
    tokenId: number,
    userId: number,
  ): Promise<Record<string, unknown>> {
    const displayTokenStat = this.optionCenter.getBool(
      'DisplayTokenStatEnabled',
      true,
    );
    let usedQuota: number;

    if (displayTokenStat) {
      const token = await findTokenById(this.db, tokenId);
      if (!token) {
        return {
          error: {
            message: 'Token not found',
            type: 'new_api_error',
          },
        };
      }
      usedQuota = token.usedQuota;
    } else {
      const user = await findUserById(this.db, userId);
      if (!user) {
        return {
          error: {
            message: 'User not found',
            type: 'new_api_error',
          },
        };
      }
      usedQuota = user.usedQuota;
    }

    const amount = this.convertQuotaToDisplayUnits(usedQuota);
    return {
      object: 'list',
      total_usage: amount * 100,
    };
  }
}
