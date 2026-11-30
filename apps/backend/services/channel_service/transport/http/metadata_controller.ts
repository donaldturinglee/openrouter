import {Router} from 'express';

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
import type {
  MetadataService,
  VendorBulkOperationDto,
} from '../../service/metadata_service.js';

function parsePositiveInt(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) {
    return fallback;
  }
  return Math.trunc(num);
}

/**
 * Creates the `/api/vendors/*`, `/api/models` (`UserAuth`) + `/api/models/*` (`AdminAuth`),
 * and `/api/prefill_group/*` console router (`GET`, `POST`, `DELETE` only per Cross-Phase Rule 6).
 */
export function createMetadataRouter(deps: {
  metadataService: MetadataService;
  resolveActor: RequestActorResolver;
}): Router {
  const router = Router();
  const userAuth = createRoleAuthMiddleware(
    USER_ROLE.COMMON,
    deps.resolveActor,
  );
  const adminAuth = createRoleAuthMiddleware(
    USER_ROLE.ADMIN,
    deps.resolveActor,
  );

  // ==================== Vendors ====================

  router.get(['/vendors', '/vendors/'], adminAuth, async (req, res, next) => {
    try {
      const data = await deps.metadataService.searchVendors({
        association:
          typeof req.query.association === 'string'
            ? req.query.association
            : undefined,
        page: parsePositiveInt(req.query.p, 1),
        pageSize: parsePositiveInt(req.query.page_size, 20),
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/vendors/search', adminAuth, async (req, res, next) => {
    try {
      const data = await deps.metadataService.searchVendors({
        keyword:
          typeof req.query.keyword === 'string' ? req.query.keyword : undefined,
        association:
          typeof req.query.association === 'string'
            ? req.query.association
            : undefined,
        page: parsePositiveInt(req.query.p, 1),
        pageSize: parsePositiveInt(req.query.page_size, 20),
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/vendors/operations/preview',
    adminAuth,
    async (req, res, next) => {
      try {
        const dto = (req.body ?? {}) as VendorBulkOperationDto;
        const data = await deps.metadataService.previewVendorBulkOperation(dto);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/vendors/operations', adminAuth, async (req, res, next) => {
    try {
      const dto = (req.body ?? {}) as VendorBulkOperationDto;
      const data = await deps.metadataService.executeVendorBulkOperation(dto);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/vendors/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid vendor ID')});
      }
      const data = await deps.metadataService.getVendor(id);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(['/vendors', '/vendors/'], adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Parameters<
        MetadataService['createVendor']
      >[0];
      const created = await deps.metadataService.createVendor(body);
      sendApiSuccess(res, created);
    } catch (error) {
      next(error);
    }
  });

  // `POST /api/vendors/:id` replaces `PUT /api/vendors/` per Cross-Phase Rule 6.
  router.post('/vendors/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid vendor ID')});
      }
      const body = (req.body ?? {}) as Parameters<
        MetadataService['updateVendor']
      >[1];
      const updated = await deps.metadataService.updateVendor(id, body);
      sendApiSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/vendors/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid vendor ID')});
      }
      await deps.metadataService.deleteVendor(id);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  // ==================== Models ====================
  // Express 5 matches `/models` and `/models/` together unless inspected via `req.originalUrl`:
  // - `GET /api/models` (no trailing slash) -> `UserAuth` `DashboardListModels` (`Record<channelType, string[]>`)
  // - `GET /api/models/` (with trailing slash) -> `AdminAuth` `GetAllModelsMeta` (`{ items, total, ... }`)
  router.get(['/models', '/models/'], (req, res, next) => {
    const rawPathname = req.originalUrl.split('?')[0] ?? '';
    if (!rawPathname.endsWith('/')) {
      void Promise.resolve(
        userAuth(req, res, (authErr?: unknown) => {
          if (authErr) {
            next(authErr);
            return;
          }
          void deps.metadataService
            .getDashboardModelsByChannelType()
            .then((data) => sendApiSuccess(res, data))
            .catch(next);
        }),
      ).catch(next);
      return;
    }

    void Promise.resolve(
      adminAuth(req, res, (authErr?: unknown) => {
        if (authErr) {
          next(authErr);
          return;
        }
        void deps.metadataService
          .listModelsMeta({
            vendor:
              typeof req.query.vendor === 'string'
                ? req.query.vendor
                : undefined,
            status:
              typeof req.query.status === 'string'
                ? req.query.status
                : undefined,
            syncOfficial:
              typeof req.query.sync_official === 'string'
                ? req.query.sync_official
                : undefined,
            page: parsePositiveInt(req.query.p, 1),
            pageSize: parsePositiveInt(req.query.page_size, 20),
          })
          .then((data) => sendApiSuccess(res, data))
          .catch(next);
      }),
    ).catch(next);
  });

  router.get('/models/search', adminAuth, async (req, res, next) => {
    try {
      const data = await deps.metadataService.listModelsMeta({
        keyword:
          typeof req.query.keyword === 'string' ? req.query.keyword : undefined,
        vendor:
          typeof req.query.vendor === 'string' ? req.query.vendor : undefined,
        status:
          typeof req.query.status === 'string' ? req.query.status : undefined,
        syncOfficial:
          typeof req.query.sync_official === 'string'
            ? req.query.sync_official
            : undefined,
        page: parsePositiveInt(req.query.p, 1),
        pageSize: parsePositiveInt(req.query.page_size, 20),
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/models/missing', adminAuth, async (_req, res, next) => {
    try {
      const missing = await deps.metadataService.getMissingModels();
      sendApiSuccess(res, missing);
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/models/sync_upstream/preview',
    adminAuth,
    async (req, res, next) => {
      try {
        const onlyConfigured =
          String(req.query.only_configured ?? '').toLowerCase() === 'true';
        const upstreamUrl =
          typeof req.query.upstream_url === 'string'
            ? req.query.upstream_url
            : undefined;
        const data = await deps.metadataService.previewOfficialSync({
          upstreamUrl,
          onlyConfigured,
        });
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/models/sync_upstream/preview',
    adminAuth,
    async (req, res, next) => {
      try {
        const body = (req.body ?? {}) as {
          upstream_url?: string;
          only_configured?: boolean;
        };
        const data = await deps.metadataService.previewOfficialSync({
          upstreamUrl: body.upstream_url,
          onlyConfigured: body.only_configured,
        });
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/models/sync_upstream', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        upstream_url?: string;
        only_configured?: boolean;
        models?: string[];
        overwrite?: boolean;
      };
      const data = await deps.metadataService.applyOfficialSync({
        upstreamUrl: body.upstream_url,
        onlyConfigured: body.only_configured,
        selectedModels: body.models,
        overwrite: body.overwrite,
      });
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post('/models/delete', adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {ids?: unknown};
      const ids = Array.isArray(body.ids) ? body.ids.map((n) => Number(n)) : [];
      const count = await deps.metadataService.deleteModelsMeta(ids);
      sendApiSuccess(res, {deleted: count});
    } catch (error) {
      next(error);
    }
  });

  router.get('/models/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid model ID')});
      }
      const data = await deps.metadataService.getModelMeta(id);
      sendApiSuccess(res, data);
    } catch (error) {
      next(error);
    }
  });

  router.post(['/models', '/models/'], adminAuth, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Parameters<
        MetadataService['createModelMeta']
      >[0];
      const created = await deps.metadataService.createModelMeta(body);
      sendApiSuccess(res, created);
    } catch (error) {
      next(error);
    }
  });

  // `POST /api/models/:id` replaces `PUT /api/models/` per Cross-Phase Rule 6.
  router.post('/models/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid model ID')});
      }
      const statusOnly =
        String(req.query.status_only ?? '').toLowerCase() === 'true';
      const body = (req.body ?? {}) as Parameters<
        MetadataService['updateModelMeta']
      >[1];
      const updated = await deps.metadataService.updateModelMeta(
        id,
        body,
        statusOnly,
      );
      sendApiSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/models/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({message: createMessage('Invalid model ID')});
      }
      await deps.metadataService.deleteModelsMeta([id]);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  // ==================== Prefill Groups ====================

  router.get(
    ['/prefill_group', '/prefill_group/'],
    adminAuth,
    async (req, res, next) => {
      try {
        const typeFilter =
          typeof req.query.type === 'string' ? req.query.type : undefined;
        const data = await deps.metadataService.getPrefillGroups(typeFilter);
        sendApiSuccess(res, data);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    ['/prefill_group', '/prefill_group/'],
    adminAuth,
    async (req, res, next) => {
      try {
        const body = (req.body ?? {}) as Parameters<
          MetadataService['createPrefillGroup']
        >[0];
        const created = await deps.metadataService.createPrefillGroup(body);
        sendApiSuccess(res, created);
      } catch (error) {
        next(error);
      }
    },
  );

  // `POST /api/prefill_group/:id` replaces `PUT /api/prefill_group/` per Cross-Phase Rule 6.
  router.post('/prefill_group/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({
          message: createMessage('Invalid prefill group ID'),
        });
      }
      const body = (req.body ?? {}) as Parameters<
        MetadataService['updatePrefillGroup']
      >[1];
      const updated = await deps.metadataService.updatePrefillGroup(id, body);
      sendApiSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  });

  router.delete('/prefill_group/:id', adminAuth, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResponseError({
          message: createMessage('Invalid prefill group ID'),
        });
      }
      await deps.metadataService.deletePrefillGroup(id);
      sendApiSuccess(res);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
