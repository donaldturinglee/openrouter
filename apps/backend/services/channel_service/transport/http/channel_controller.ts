import {Router, type RequestHandler} from 'express';

import {USER_ROLE} from '../../../../api/enums/user_role.js';
import {
  createRoleAuthMiddleware,
  type RequestActorResolver,
} from '../../../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendApiSuccess,
} from '../../../../framework/web/envelopes.js';
import {ResponseError} from '../../../../framework/web/error_handler.js';
import type {RateLimiterSuite} from '../../../../framework/web/rate_limit.js';
import {getRequestContext} from '../../../../framework/web/request_context.js';
import type {AuditLogService} from '../../../user_service/service/audit_log_service.js';
import {
  channelHasSensitiveChanges,
  type AuthzAndPatService,
} from '../../../user_service/service/authz_pat_service.js';
import {
  SECURITY_VERIFICATION_SCOPES,
  type MfaPasskeyVerifyService,
} from '../../../user_service/service/mfa_passkey_verify_service.js';
import type {ChannelCacheManager} from '../../service/channel_cache_service.js';
import type {
  AddChannelRequestDto,
  ChannelInputDto,
  ChannelPriorityMoveDto,
  ChannelService,
} from '../../service/channel_service.js';

function parsePositiveInt(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) {
    return fallback;
  }
  return Math.trunc(num);
}

function parseBoolQuery(raw: unknown): boolean {
  const str = String(raw ?? '')
    .trim()
    .toLowerCase();
  return str === 'true' || str === '1';
}

/** Creates the `/api/channel/*` admin router (`GET`, `POST`, `DELETE` only per Cross-Phase Rule 6). */
export function createChannelRouter(deps: {
  channelService: ChannelService;
  channelCache: ChannelCacheManager;
  resolveActor: RequestActorResolver;
  rateLimiters: RateLimiterSuite;
  authzPatService?: AuthzAndPatService;
  mfaPasskeyService?: MfaPasskeyVerifyService;
  auditLogService?: AuditLogService;
}): Router {
  const router = Router();
  const adminAuth = createRoleAuthMiddleware(
    USER_ROLE.ADMIN,
    deps.resolveActor,
  );
  const rootAuth = createRoleAuthMiddleware(USER_ROLE.ROOT, deps.resolveActor);
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, private, max-age=0',
    );
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  };

  const assertChannelPerm = async (
    req: Parameters<RequestHandler>[0],
    action: 'read' | 'operate' | 'write' | 'sensitive_write' | 'secret_view',
  ): Promise<void> => {
    if (!deps.authzPatService) {
      return;
    }
    const actor = getRequestContext(req).actor;
    if (!actor) {
      throw new ResponseError({statusCode: 401, message: 'Unauthorized'});
    }
    const ok = await deps.authzPatService.actorHasPermission(
      actor,
      'channel',
      action,
    );
    if (!ok) {
      throw new ResponseError({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Insufficient permission: channel:${action}`,
      });
    }
  };

  const assertTaskPluginBindPerm = async (
    req: Parameters<RequestHandler>[0],
  ): Promise<void> => {
    if (!deps.authzPatService) {
      return;
    }
    const actor = getRequestContext(req).actor;
    if (!actor) {
      throw new ResponseError({statusCode: 401, message: 'Unauthorized'});
    }
    const ok = await deps.authzPatService.actorHasPermission(
      actor,
      'task_plugin',
      'bind',
    );
    if (!ok) {
      throw new ResponseError({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: 'Insufficient permission: task_plugin:bind',
      });
    }
  };

  // Router-level Casbin RBAC & PAT intersection guard for all `/api/channel*` endpoints (`ROADMAP.md:355`)
  router.use('/channel', adminAuth, async (req, _res, next) => {
    try {
      if (!deps.authzPatService) {
        next();
        return;
      }
      const subPath = (req.path || '/').replace(/\/+$/, '') || '/';
      const method = req.method.toUpperCase();

      // Root key reveal (`POST /api/channel/:id/key`)
      if (method === 'POST' && /^\/\d+\/key$/.test(subPath)) {
        await assertChannelPerm(req, 'secret_view');
        next();
        return;
      }

      // Create (`POST /channel`) & Update (`POST /channel/:id`) & Tag edit (`POST /channel/tag`)
      // perform 4-bucket `channelHasSensitiveChanges` inspection inside their handlers.
      if (
        method === 'POST' &&
        (subPath === '/' || /^\/\d+$/.test(subPath) || subPath === '/tag')
      ) {
        next();
        return;
      }

      if (method === 'GET') {
        if (subPath === '/test' || /^\/test\/\d+$/.test(subPath)) {
          await assertChannelPerm(req, 'operate');
        } else {
          await assertChannelPerm(req, 'read');
        }
        next();
        return;
      }

      if (
        method === 'POST' &&
        (subPath === '/status/batch' ||
          /^\/\d+\/status$/.test(subPath) ||
          subPath === '/tag/enabled' ||
          subPath === '/tag/disabled' ||
          subPath === '/fix')
      ) {
        await assertChannelPerm(req, 'operate');
        next();
        return;
      }

      if (
        method === 'POST' &&
        (/^\/copy\/\d+$/.test(subPath) ||
          subPath === '/multi_key/manage' ||
          subPath === '/fetch_models')
      ) {
        await assertChannelPerm(req, 'sensitive_write');
        next();
        return;
      }

      await assertChannelPerm(req, 'write');
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get('/channel/priority/order', adminAuth, async (_req, res, next) => {
    try {
      const data = await deps.channelService.getPriorityOrder();
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/channel/priority/reorder',
    adminAuth,
    async (req, res, next) => {
      try {
        const move = (req.body ?? {}) as ChannelPriorityMoveDto;
        const data = await deps.channelService.reorderPriority(move);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/channel/default_base_urls', adminAuth, (_req, res) => {
    sendApiSuccess(res, deps.channelService.getDefaultBaseUrls());
  });

  router.get('/channel/ops', adminAuth, (req, res, next) => {
    try {
      const autoBan =
        typeof req.query.auto_ban === 'string' ? req.query.auto_ban : undefined;
      sendApiSuccess(res, deps.channelService.getChannelOps(autoBan));
    } catch (error) {
      next(error);
    }
  });

  router.get('/channel/models', adminAuth, async (_req, res, next) => {
    try {
      const data = await deps.channelService.listAllCatalogModels();
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/channel/models_enabled', adminAuth, async (_req, res, next) => {
    try {
      const data = await deps.channelService.listEnabledModels();
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/channel/search', adminAuth, async (req, res, next) => {
    try {
      const typeStr =
        typeof req.query.type === 'string' ? req.query.type.trim() : '';
      const typeNum =
        typeStr !== '' && /^-?\d+$/.test(typeStr) ? Number(typeStr) : undefined;
      const data = await deps.channelService.searchChannels({
        keyword:
          typeof req.query.keyword === 'string' ? req.query.keyword : undefined,
        group:
          typeof req.query.group === 'string' ? req.query.group : undefined,
        model:
          typeof req.query.model === 'string' ? req.query.model : undefined,
        status:
          typeof req.query.status === 'string' ? req.query.status : undefined,
        type: typeNum,
        tagMode: parseBoolQuery(req.query.tag_mode),
        idSort: parseBoolQuery(req.query.id_sort),
        sortBy:
          typeof req.query.sort_by === 'string' ? req.query.sort_by : undefined,
        sortOrder:
          typeof req.query.sort_order === 'string'
            ? req.query.sort_order
            : undefined,
        page: parsePositiveInt(req.query.p, 1),
        pageSize: parsePositiveInt(req.query.page_size, 20),
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get(['/channel', '/channel/'], adminAuth, async (req, res, next) => {
    try {
      const typeStr =
        typeof req.query.type === 'string' ? req.query.type.trim() : '';
      const typeNum =
        typeStr !== '' && /^-?\d+$/.test(typeStr) ? Number(typeStr) : undefined;
      const data = await deps.channelService.listChannels({
        page: parsePositiveInt(req.query.p, 1),
        pageSize: parsePositiveInt(req.query.page_size, 20),
        group:
          typeof req.query.group === 'string' ? req.query.group : undefined,
        status:
          typeof req.query.status === 'string' ? req.query.status : undefined,
        type: typeNum,
        tagMode: parseBoolQuery(req.query.tag_mode),
        idSort: parseBoolQuery(req.query.id_sort),
        sortBy:
          typeof req.query.sort_by === 'string' ? req.query.sort_by : undefined,
        sortOrder:
          typeof req.query.sort_order === 'string'
            ? req.query.sort_order
            : undefined,
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/channel/test/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const modelOverride =
        typeof req.query.model === 'string' ? req.query.model : undefined;
      const result = await deps.channelService.testSingleChannel(
        id,
        modelOverride,
      );
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/channel/test', adminAuth, (_req, res) => {
    sendApiSuccess(res);
  });

  router.get('/channel/fetch_models/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({
          message: createMessage('Invalid channel ID'),
        });
      }
      const ids = await deps.channelService.fetchUpstreamModelsForChannel(id);
      sendApiSuccess(res, ids);
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/fetch_models', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        base_url?: string;
        type?: number;
        key?: string;
        header_override?: string;
      };
      const ids = await deps.channelService.fetchAdhocModels(body);
      sendApiSuccess(res, ids);
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/fix', adminAuth, async (_req, res, next) => {
    try {
      const result = await deps.channelCache.fixAbility();
      sendApiSuccess(res, result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/status/batch', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {ids?: unknown; status?: unknown};
      const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)) : [];
      const affected = await deps.channelService.batchUpdateChannelStatus(
        ids,
        Number(body.status),
      );
      sendApiSuccess(res, {updated: affected});
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/batch/tag', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {ids?: unknown; tag?: unknown};
      const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)) : [];
      const tag = typeof body.tag === 'string' ? body.tag : '';
      await deps.channelService.batchSetTag(ids, tag);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/batch', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {ids?: unknown; value?: unknown};
      const rawIds = Array.isArray(body.ids)
        ? body.ids
        : Array.isArray(body.value)
          ? body.value
          : [];
      const ids = rawIds.map((n) => Number(n));
      const count = await deps.channelService.deleteChannelsBatch(ids);
      sendApiSuccess(res, count);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/channel/disabled', adminAuth, async (_req, res, next) => {
    try {
      const count = await deps.channelService.removeDisabledChannels();
      sendApiSuccess(res, count);
    } catch (error) {
      next(error);
    }
  });

  router.get('/channel/tag/models', adminAuth, async (req, res, next) => {
    try {
      const tag = typeof req.query.tag === 'string' ? req.query.tag : '';
      const modelsStr = await deps.channelService.getModelsByTag(tag);
      sendApiSuccess(res, modelsStr);
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/tag/enabled', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {tag?: string};
      await deps.channelService.setChannelsStatusByTag(body.tag ?? '', true);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  router.post('/channel/tag/disabled', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {tag?: string};
      await deps.channelService.setChannelsStatusByTag(body.tag ?? '', false);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  // `POST /api/channel/tag` replaces `PUT /api/channel/tag` per Cross-Phase Rule 6.
  router.post('/channel/tag', adminAuth, async (req, res, next) => {
    try {
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? ({...(req.body as Record<string, unknown>)} as Record<
              string,
              unknown
            >)
          : {};
      const {tag: _tagVal, new_tag, ...tagDiffCandidate} = rawBody;
      if (new_tag !== undefined) {
        tagDiffCandidate.tag = new_tag;
      }
      const classified = channelHasSensitiveChanges(tagDiffCandidate);
      if (classified.hasSensitiveChanges) {
        await assertChannelPerm(req, 'sensitive_write');
      } else {
        await assertChannelPerm(req, 'write');
      }
      if (classified.requiresTaskPluginBind) {
        await assertTaskPluginBindPerm(req);
      }

      const body = rawBody as Parameters<
        ChannelService['editChannelsByTag']
      >[0];
      await deps.channelService.editChannelsByTag(body);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/channel/multi_key/manage',
    adminAuth,
    async (req, res, next) => {
      try {
        const body = (req.body ?? {}) as Parameters<
          ChannelService['manageMultiKeys']
        >[0];
        const data = await deps.channelService.manageMultiKeys(body);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/channel/upstream_updates/detect',
    adminAuth,
    async (req, res, next) => {
      try {
        const body = (req.body ?? {}) as {id?: number};
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const data = await deps.channelService.detectUpstreamModelUpdates(id);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/channel/upstream_updates/detect_all',
    adminAuth,
    async (_req, res, next) => {
      try {
        const data = await deps.channelService.detectAllUpstreamModelUpdates();
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/channel/upstream_updates/apply',
    adminAuth,
    async (req, res, next) => {
      try {
        const body = (req.body ?? {}) as {
          id?: number;
          add_models?: string[];
          remove_models?: string[];
          ignore_models?: string[];
        };
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const data = await deps.channelService.applyUpstreamModelUpdates({
          id,
          add_models: body.add_models,
          remove_models: body.remove_models,
          ignore_models: body.ignore_models,
        });
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/channel/upstream_updates/apply_all',
    adminAuth,
    async (_req, res, next) => {
      try {
        const data = await deps.channelService.applyAllUpstreamModelUpdates();
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/channel/copy/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const suffix =
        typeof req.query.suffix === 'string' ? req.query.suffix : '_copy';
      const resetBalance =
        req.query.reset_balance === undefined
          ? true
          : parseBoolQuery(req.query.reset_balance);
      const data = await deps.channelService.copyChannel(
        id,
        suffix,
        resetBalance,
      );
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/channel/:id/key',
    rootAuth,
    deps.rateLimiters.critical,
    noStore,
    async (req, res, next) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        await assertChannelPerm(req, 'secret_view');
        const actor = getRequestContext(req).actor!;
        if (deps.mfaPasskeyService) {
          await deps.mfaPasskeyService.consumeSecurityProof({
            rawProofHeader: req.header('x-security-proof'),
            actor,
            expectedScope: SECURITY_VERIFICATION_SCOPES.CHANNEL_KEY_READ,
            expectedContext: {channel_id: id},
          });
        }
        const data = await deps.channelService.revealChannelKey(id);
        await deps.auditLogService?.recordFromRequest(req, {
          category: 'security',
          action: 'channel.reveal_key',
          targetType: 'channel',
          targetId: id,
          status: 'success',
          statusCode: 200,
          metadata: {admin_only: true},
        });
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/channel/:id/status', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const body = (req.body ?? {}) as {status?: number};
      await deps.channelService.updateChannelStatusSingle(
        id,
        Number(body.status),
      );
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  // --- Phase 5 Ollama, Codex OAuth, vLLM, and SGLang Operational Endpoints (`GET`, `POST`, `DELETE` only) ---

  router.post('/channel/ollama/pull', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        id?: number;
        channel_id?: number;
        model?: string;
        name?: string;
      };
      const id = Number(body.id ?? body.channel_id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const model = String(body.model ?? body.name ?? '');
      const data = await deps.channelService.ollamaPullModel(id, model);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/channel/ollama/pull/stream',
    adminAuth,
    async (req, res, next) => {
      try {
        const body = (req.body ?? {}) as {
          id?: number;
          channel_id?: number;
          model?: string;
          name?: string;
        };
        const id = Number(body.id ?? body.channel_id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const model = String(body.model ?? body.name ?? '');
        await deps.channelService.ollamaPullModelStream(id, model, res);
      } catch (error) {
        next(error);
      }
    },
  );

  const handleOllamaDelete: RequestHandler = async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        id?: number;
        channel_id?: number;
        model?: string;
        name?: string;
      };
      const id = Number(body.id ?? body.channel_id ?? req.query.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const model = String(
        body.model ??
          body.name ??
          (typeof req.query.model === 'string' ? req.query.model : ''),
      );
      const data = await deps.channelService.ollamaDeleteModel(id, model);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  };

  router.post('/channel/ollama/delete', adminAuth, handleOllamaDelete);
  router.delete('/channel/ollama/delete', adminAuth, handleOllamaDelete);

  router.get(
    '/channel/ollama/version/:id',
    adminAuth,
    async (req, res, next) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const data = await deps.channelService.getOllamaVersion(id);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/channel/:id/codex/refresh',
    adminAuth,
    async (req, res, next) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const data = await deps.channelService.refreshCodexChannelOAuth(id);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/channel/:id/codex/usage', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const data = await deps.channelService.getCodexChannelUsage(id);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    [
      '/channel/:id/codex/usage/reset',
      '/channel/:id/codex/usage/reset/consume',
    ],
    adminAuth,
    async (req, res, next) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const payload =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : undefined;
        const data = await deps.channelService.resetCodexChannelUsage(
          id,
          payload,
        );
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/channel/:id/vllm/status', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const data = await deps.channelService.getVllmChannelStatus(id);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/channel/:id/sglang/status',
    adminAuth,
    async (req, res, next) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new ResponseError({
            message: createMessage('Invalid channel ID'),
          });
        }
        const data = await deps.channelService.getSglangChannelStatus(id);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/channel/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const data = await deps.channelService.getChannel(id);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(['/channel', '/channel/'], adminAuth, async (req, res, next) => {
    try {
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const innerChannel =
        rawBody.channel &&
        typeof rawBody.channel === 'object' &&
        !Array.isArray(rawBody.channel)
          ? (rawBody.channel as Record<string, unknown>)
          : rawBody;
      const classified = channelHasSensitiveChanges(innerChannel);
      // Channel creation always sets credentials/type (`channel:sensitive_write`)
      await assertChannelPerm(req, 'sensitive_write');
      if (classified.requiresTaskPluginBind) {
        await assertTaskPluginBindPerm(req);
      }

      const dto: AddChannelRequestDto =
        rawBody.channel &&
        typeof rawBody.channel === 'object' &&
        !Array.isArray(rawBody.channel)
          ? {
              ...(rawBody as unknown as AddChannelRequestDto),
              channel: classified.strippedPayload as unknown as ChannelInputDto,
            }
          : (classified.strippedPayload as unknown as AddChannelRequestDto);
      await deps.channelService.addChannel(dto);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  // `POST /api/channel/:id` replaces `PUT /api/channel/` per Cross-Phase Rule 6.
  router.post('/channel/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      const existing = await deps.channelService.getRawChannelById(id);
      if (!existing) {
        throw new ResponseError({
          message: createMessage('Channel does not exist'),
        });
      }
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const classified = channelHasSensitiveChanges(rawBody, existing);

      if (classified.hasSensitiveChanges) {
        await assertChannelPerm(req, 'sensitive_write');
      } else if (classified.hasNonSensitiveChanges) {
        await assertChannelPerm(req, 'write');
      } else if (classified.hasOperationalChanges) {
        await assertChannelPerm(req, 'operate');
      } else {
        await assertChannelPerm(req, 'write');
      }
      if (classified.requiresTaskPluginBind) {
        await assertTaskPluginBindPerm(req);
      }

      const dto = classified.strippedPayload as unknown as ChannelInputDto;
      const updated = await deps.channelService.updateChannel(id, dto);
      sendApiSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/channel/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid channel ID')});
      }
      await deps.channelService.deleteChannel(id);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
