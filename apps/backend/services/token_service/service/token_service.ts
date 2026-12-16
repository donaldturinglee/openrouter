import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {AuthenticatedActor} from '../../../framework/security/auth_middleware.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {listDistinctEnabledModels} from '../../channel_service/repository/ability_repository.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {findUserById} from '../../user_service/repository/user_repository.js';
import {
  TOKEN_STATUS_ENABLED,
  TOKEN_STATUS_EXPIRED,
  formatFullTokenKey,
  generateTokenKey,
  maskTokenKey,
  parseTokenModelLimitsMap,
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
  readonly model_limits_enabled: boolean;
  readonly model_limits: string;
  readonly allow_ips: string;
  readonly used_quota: number;
}

/** Converts a `TokenRow` into a masked console response VO (never exposing plaintext `key`). */
export function buildMaskedTokenVo(row: TokenRow): MaskedTokenVo {
  return {
    id: row.id,
    user_id: row.userId,
    key: maskTokenKey(row.key),
    status: row.status,
    name: row.name,
    created_time: row.createdTime,
    accessed_time: row.accessedTime,
    expired_time: row.expiredTime,
    model_limits_enabled: row.modelLimitsEnabled,
    model_limits: row.modelLimits,
    allow_ips: row.allowIps ?? '',
    used_quota: row.usedQuota,
  };
}

/** Payload accepted by `POST /api/token/` and `POST /api/token/:id`. */
export interface UpsertTokenRequestDto {
  id?: number;
  name?: string;
  status?: number;
  expired_time?: number;
  model_limits_enabled?: boolean;
  model_limits?: string;
  allow_ips?: string | null;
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

  private getMaxUserTokens(): number {
    const val = this.optionCenter.getInt('token_setting.max_user_tokens', 1000);
    return val > 0 ? val : 1000;
  }

  private validateTokenName(name: string): void {
    if (Buffer.byteLength(name, 'utf8') > 50) {
      throw new ResponseError({
        message: createMessage('Token name is too long'),
      });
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
    this.validateTokenName(name);

    const maxTokens = this.getMaxUserTokens();
    const existingCount = await countUserTokens(this.db, actor.userId);
    if (existingCount >= maxTokens) {
      throw new ResponseError({
        message: createMessage('Maximum number of tokens reached ({{max}})', {
          max: maxTokens,
        }),
      });
    }

    const now = this.nowSeconds();
    const expiredTime =
      dto.expired_time === undefined ? -1 : Math.trunc(dto.expired_time);
    await insertToken(this.db, {
      userId: actor.userId,
      name,
      key: generateTokenKey(),
      status: TOKEN_STATUS_ENABLED,
      createdTime: now,
      accessedTime: now,
      expiredTime,
      modelLimitsEnabled: Boolean(dto.model_limits_enabled),
      modelLimits: dto.model_limits ?? '',
      allowIps: dto.allow_ips ?? '',
      usedQuota: 0,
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
    this.validateTokenName(nextName);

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
    await this.tokenCache.invalidateTokenCacheForMutation(existing.key);
    const updated = await updateTokenByIdAndUser(this.db, id, actor.userId, {
      name: nextName,
      status: nextStatus,
      expiredTime: nextExpiredTime,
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

  /** All enabled models exposed by the configured channels. */
  async listUserAvailableModels(): Promise<string[]> {
    return listDistinctEnabledModels(this.db);
  }

  /** Read-only usage for the authenticated token. */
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
      total_used: freshToken.usedQuota,
      model_limits: parseTokenModelLimitsMap(freshToken.modelLimits),
      model_limits_enabled: freshToken.modelLimitsEnabled,
      expires_at: expiresAt,
    };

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
