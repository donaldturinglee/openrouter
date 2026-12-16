import * as crypto from 'node:crypto';
import {and, asc, desc, eq, sql, isNull} from 'drizzle-orm';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import {USER_STATUS} from '../../../api/enums/user_status.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {
  CONSOLE_AUTH_VERSION_HEADER,
  type ActorResolutionOutcome,
  type AuthenticatedActor,
  type RequestActorResolver,
  extractAuthorizationToken,
} from '../../../framework/security/auth_middleware.js';
import {
  createMessage,
  sendConsoleStatusError,
} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {
  getRequestContext,
  updateRequestContext,
} from '../../../framework/web/request_context.js';
import {type ChannelRow} from '../../channel_service/domain/channel.js';
import {
  roles,
  userRoles,
  permissions,
  rolePermissions,
  userAccessTokens,
  type UserAccessTokenRow,
} from '../domain/access_token_rbac.js';
import {accounts, users} from '../domain/user.js';
import {userLevel} from '../repository/user_repository.js';
import type {ResolvedPatOwnerForAudit} from './audit_log_service.js';

/** Prefix for all scoped Personal Access Tokens (`ROADMAP.md:353`). */
export const PAT_PREFIX = 'nap_';

/** Base62 alphabet (`0-9A-Za-z`) for the 43-character PAT random body. */
const BASE62_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Length of base62 body after `nap_` (`ROADMAP.md:353`). */
export const PAT_BODY_LENGTH = 43;

/** Maximum Personal Access Tokens per user (`ROADMAP.md:353`). */
export const MAX_PATS_PER_USER = 20;

/** Minimum custom PAT expiry horizon (`1h` = 3600s, `ROADMAP.md:353`). */
export const MIN_PAT_EXPIRY_SECONDS = 3600;

/** Throttle window (`60s`) for `last_used_at` / `last_used_ip` DB updates (`ROADMAP.md:353`). */
export const PAT_LAST_USED_THROTTLE_SECONDS = 60;

/** Generates a CSPRNG unbiased base62 string of `length` characters. */
export function generateBase62(length: number): string {
  const limit = 248; // Largest multiple of 62 <= 256 (`62 * 4 = 248`)
  let out = '';
  while (out.length < length) {
    const buf = crypto.randomBytes(length * 2);
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      const byte = buf[i]!;
      if (byte < limit) {
        out += BASE62_ALPHABET[byte % 62]!;
      }
    }
  }
  return out;
}

/** Generates a full `nap_<43 base62>` token along with its SHA-256 hash and 4-char hint. */
export function generatePersonalAccessToken(): {
  plaintext: string;
  tokenHash: string;
  tokenHint: string;
} {
  const body = generateBase62(PAT_BODY_LENGTH);
  const plaintext = `${PAT_PREFIX}${body}`;
  const tokenHash = hashPersonalAccessToken(plaintext);
  const tokenHint = body.slice(-4);
  return {plaintext, tokenHash, tokenHint};
}

/** Computes the lowercase SHA-256 hex digest of a `nap_...` PAT. */
export function hashPersonalAccessToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/** Validates syntactic structure of a `nap_<43 base62>` token. */
export function isValidPatSyntax(rawToken: string): boolean {
  return /^nap_[0-9A-Za-z]{43}$/.test(rawToken);
}

export interface PatCatalogResourceDef {
  readonly resource: string;
  readonly group: 'self' | 'admin' | 'system';
  readonly label: string;
  readonly actions: readonly string[];
  readonly minRole: number;
  readonly source: 'static' | 'authz';
  readonly actionMinRoles?: Readonly<Record<string, number>>;
}

/**
 * Exact **10 static PAT resources in 3 groups** (`ROADMAP.md:354`):
 * - `self` (4): `profile`, `account_security`, `token`, `usage_log`
 * - `admin` (3): `user`, `model_meta`, `admin_log`
 * - `system` (3): `system_option`, `oauth_provider`, `plugin_admin`
 */
export const STATIC_PAT_RESOURCES: readonly PatCatalogResourceDef[] = [
  // Group 1: `self` (4 resources)
  {
    resource: 'profile',
    group: 'self',
    label: 'User Profile & Preferences',
    actions: ['read', 'write'],
    minRole: USER_ROLE.COMMON,
    source: 'static',
  },
  {
    resource: 'account_security',
    group: 'self',
    label: 'Account Security (Password, 2FA, Passkey, Bindings)',
    actions: ['read', 'write'],
    minRole: USER_ROLE.COMMON,
    source: 'static',
  },
  {
    resource: 'token',
    group: 'self',
    label: 'API Keys (Relay Tokens)',
    actions: ['read', 'write', 'secret_view'],
    minRole: USER_ROLE.COMMON,
    source: 'static',
  },
  {
    resource: 'usage_log',
    group: 'self',
    label: 'Personal Usage & Audit Logs',
    actions: ['read'],
    minRole: USER_ROLE.COMMON,
    source: 'static',
  },

  // Group 2: `admin` (3 resources)
  {
    resource: 'user',
    group: 'admin',
    label: 'User Administration',
    actions: ['read', 'write'],
    minRole: USER_ROLE.ADMIN,
    source: 'static',
  },
  {
    resource: 'model_meta',
    group: 'admin',
    label: 'Models, Vendors & Prefill Groups',
    actions: ['read', 'write'],
    minRole: USER_ROLE.ADMIN,
    source: 'static',
  },
  {
    resource: 'admin_log',
    group: 'admin',
    label: 'Global Usage Logs & Health Diagnostics',
    actions: ['read', 'write'],
    minRole: USER_ROLE.ADMIN,
    source: 'static',
  },

  // Group 3: `system` (3 resources)
  {
    resource: 'system_option',
    group: 'system',
    label: 'System Options',
    actions: ['read', 'write'],
    minRole: USER_ROLE.ROOT,
    source: 'static',
  },
  {
    resource: 'oauth_provider',
    group: 'system',
    label: 'Custom OAuth/OIDC Providers & RBAC Administration',
    actions: ['read', 'write'],
    minRole: USER_ROLE.ROOT,
    source: 'static',
  },
  {
    resource: 'plugin_admin',
    group: 'system',
    label: 'Rules',
    actions: ['read', 'write'],
    minRole: USER_ROLE.ROOT,
    source: 'static',
  },
] as const;

/**
 * Dynamic `authz.Catalog()` RBAC resources (`ROADMAP.md:354-355`):
 * Default `admin` baseline grants **ONLY** `channel:{read,operate,write}` (NOT `channel:sensitive_write`,
 * `channel:secret_view` or `audit:read`!).
 * `channel:secret_view` is root-only (`actionMinRoles: {secret_view: 100}`).
 */
export const AUTHZ_RBAC_CATALOG: readonly PatCatalogResourceDef[] = [
  {
    resource: 'channel',
    group: 'admin',
    label: 'Upstream Channels',
    actions: ['read', 'operate', 'write', 'sensitive_write', 'secret_view'],
    minRole: USER_ROLE.ADMIN,
    source: 'authz',
    actionMinRoles: {
      secret_view: USER_ROLE.ROOT,
    },
  },
  {
    resource: 'audit',
    group: 'admin',
    label: 'Global Security & Operation Audit Logs',
    actions: ['read'],
    minRole: USER_ROLE.ADMIN,
    source: 'authz',
  },
] as const;

// ============================================================================
// 4-Bucket `channelHasSensitiveChanges` Classification (`ROADMAP.md:355`)
// ============================================================================

/** Bucket 1: Exact **7 read-only fields** stripped from incoming channel payloads (`ROADMAP.md:355`). */
export const CHANNEL_READONLY_FIELDS = [
  'id',
  'created_time',
  'test_time',
  'response_time',
  'balance',
  'balance_updated_time',
  'used_quota',
] as const;

const CHANNEL_READONLY_CAMEL_ALIASES: Readonly<Record<string, string>> = {
  createdTime: 'created_time',
  testTime: 'test_time',
  responseTime: 'response_time',
  balanceUpdatedTime: 'balance_updated_time',
  usedQuota: 'used_quota',
};

/** Bucket 2: Operational field (`status` -> `channel:operate`). */
export const CHANNEL_OPERATIONAL_FIELDS = ['status'] as const;

/** Bucket 3: Exact **10 sensitive fields** requiring `channel:sensitive_write` (`ROADMAP.md:355`). */
export const CHANNEL_SENSITIVE_FIELDS = [
  'type',
  'key',
  'keys',
  'base_url',
  'openai_organization',
  'other',
  'setting',
  'settings',
  'param_override',
  'header_override',
] as const;

/** Bucket 4: Exact **11 non-sensitive fields** permitted under `channel:write` (`ROADMAP.md:355`). */
export const CHANNEL_NON_SENSITIVE_FIELDS = [
  'name',
  'models',
  'model_mapping',
  'status_code_mapping',
  'priority',
  'weight',
  'auto_ban',
  'test_model',
  'tag',
  'remark',
  'other_info',
] as const;

const CAMEL_TO_SNAKE_CHANNEL_FIELDS: Readonly<Record<string, string>> = {
  baseUrl: 'base_url',
  openaiOrganization: 'openai_organization',
  paramOverride: 'param_override',
  headerOverride: 'header_override',
  modelMapping: 'model_mapping',
  statusCodeMapping: 'status_code_mapping',
  autoBan: 'auto_ban',
  testModel: 'test_model',
  otherInfo: 'other_info',
};

const READONLY_SET = new Set<string>(CHANNEL_READONLY_FIELDS);
const OPERATIONAL_SET = new Set<string>(CHANNEL_OPERATIONAL_FIELDS);
const SENSITIVE_SET = new Set<string>(CHANNEL_SENSITIVE_FIELDS);
const NON_SENSITIVE_SET = new Set<string>(CHANNEL_NON_SENSITIVE_FIELDS);

function canonicalizeChannelFieldName(key: string): string {
  return (
    CHANNEL_READONLY_CAMEL_ALIASES[key] ??
    CAMEL_TO_SNAKE_CHANNEL_FIELDS[key] ??
    key
  );
}

function normalizeComparableString(val: unknown): string {
  if (val === undefined || val === null) {
    return '';
  }
  if (typeof val === 'string') {
    return val;
  }
  return JSON.stringify(val);
}

/** Strips the 7 read-only fields from a raw channel mutation object in a shallow copy. */
export function stripReadOnlyChannelFields(
  rawInput: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawInput)) {
    const canonical = canonicalizeChannelFieldName(k);
    if (READONLY_SET.has(canonical)) {
      continue;
    }
    cleaned[k] = v;
  }
  return cleaned;
}

export interface ChannelChangeClassification {
  readonly strippedPayload: Record<string, unknown>;
  readonly hasSensitiveChanges: boolean;
  readonly hasNonSensitiveChanges: boolean;
  readonly hasOperationalChanges: boolean;
  readonly sensitiveReasons: string[];
}

function existingSensitiveValue(
  existing: ChannelRow,
  canonicalField: string,
): string {
  switch (canonicalField) {
    case 'type':
      return String(existing.type);
    case 'key':
      return existing.key;
    case 'base_url':
      return existing.baseUrl ?? '';
    case 'openai_organization':
      return existing.openaiOrganization ?? '';
    case 'other':
      return existing.other ?? '';
    case 'setting':
      return existing.setting ?? '';
    case 'settings':
      return existing.settings ?? '';
    case 'param_override':
      return existing.paramOverride ?? '';
    case 'header_override':
      return existing.headerOverride ?? '';
    default:
      return '';
  }
}

/**
 * Classifies a channel create or update payload into the 4 security buckets (`ROADMAP.md:355`, Rule 3):
 * - Strips the 7 read-only fields.
 * - `status` -> operational (`channel:operate`).
 * - 10 sensitive fields -> `hasSensitiveChanges = true` (`channel:sensitive_write`).
 *   (On updates, passing an empty `key: ""` or unchanged sensitive value does NOT count as a change.)
 * - 11 non-sensitive fields -> `hasNonSensitiveChanges = true` (`channel:write`).
 * - **Fail-closed**: ANY unknown field not in `(readOnly ∪ operational ∪ nonSensitive ∪ sensitive)`
 *   immediately sets `hasSensitiveChanges = true` (`channel:sensitive_write`)!
 */
export function channelHasSensitiveChanges(
  rawPayload: Record<string, unknown>,
  existing?: ChannelRow,
): ChannelChangeClassification {
  const strippedPayload = stripReadOnlyChannelFields(rawPayload);
  let hasSensitiveChanges = false;
  let hasNonSensitiveChanges = false;
  let hasOperationalChanges = false;
  const sensitiveReasons: string[] = [];

  for (const [rawKey, rawVal] of Object.entries(strippedPayload)) {
    if (rawVal === undefined) {
      continue;
    }
    const canonical = canonicalizeChannelFieldName(rawKey);

    if (OPERATIONAL_SET.has(canonical)) {
      if (!existing || Number(rawVal) !== existing.status) {
        hasOperationalChanges = true;
      }
      continue;
    }

    if (NON_SENSITIVE_SET.has(canonical)) {
      hasNonSensitiveChanges = true;
      continue;
    }

    if (SENSITIVE_SET.has(canonical)) {
      if (!existing) {
        // Creating a channel with non-empty sensitive field
        if (canonical === 'type' || normalizeComparableString(rawVal) !== '') {
          hasSensitiveChanges = true;
          sensitiveReasons.push(canonical);
        }
        continue;
      }

      // Updating an existing channel:
      if (canonical === 'key') {
        // Empty string in update payload means "keep existing key" in console edit forms
        if (typeof rawVal === 'string' && rawVal.trim() === '') {
          continue;
        }
        if (rawVal !== existing.key) {
          hasSensitiveChanges = true;
          sensitiveReasons.push('key');
        }
        continue;
      }
      if (canonical === 'keys') {
        if (
          (Array.isArray(rawVal) && rawVal.length > 0) ||
          (typeof rawVal === 'string' && rawVal.trim() !== '')
        ) {
          hasSensitiveChanges = true;
          sensitiveReasons.push('keys');
        }
        continue;
      }
      if (canonical === 'type') {
        if (Number(rawVal) !== existing.type) {
          hasSensitiveChanges = true;
          sensitiveReasons.push('type');
        }
        continue;
      }

      const incomingStr = normalizeComparableString(rawVal);
      const currentStr = existingSensitiveValue(existing, canonical);
      if (incomingStr !== currentStr) {
        hasSensitiveChanges = true;
        sensitiveReasons.push(canonical);
      }
      continue;
    }

    // Unknown / unclassified field -> FAIL CLOSED to `channel:sensitive_write` (`ROADMAP.md:355, 447`)!
    hasSensitiveChanges = true;
    sensitiveReasons.push(`unknown_field:${rawKey}`);
  }

  return {
    strippedPayload,
    hasSensitiveChanges,
    hasNonSensitiveChanges,
    hasOperationalChanges,
    sensitiveReasons,
  };
}

// ============================================================================
// Fail-Closed PAT Console Route Rule Table (`ROADMAP.md:354`)
// ============================================================================

export type PatRouteRule =
  | {readonly kind: 'any'}
  | {readonly kind: 'session'}
  | {
      readonly kind: 'scope';
      readonly scope: string;
      readonly passwordScope?: string;
    }
  | {readonly kind: 'authz_handled'};

// POST /user/self accepts both profile updates and password changes.
function requiredScopes(
  rule: Extract<PatRouteRule, {kind: 'scope'}>,
  body: unknown,
): string[] {
  if (
    !rule.passwordScope ||
    !body ||
    typeof body !== 'object' ||
    !('password' in body) ||
    typeof body.password !== 'string' ||
    !body.password
  )
    return [rule.scope];
  if ('username' in body || 'display_name' in body)
    return [rule.passwordScope, rule.scope];
  return [rule.passwordScope];
}

interface CompiledPatRouteEntry {
  readonly methods: ReadonlySet<string> | null; // null = any HTTP method
  readonly regex: RegExp;
  readonly rule: PatRouteRule;
}

function compilePattern(pattern: string): RegExp {
  // Supports `:param` segments and trailing `*` prefix wildcards
  const trimmed = pattern.replace(/\/+$/, '') || '/';
  if (trimmed.endsWith('*')) {
    const base = trimmed
      .slice(0, -1)
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/:[A-Za-z0-9_]+/g, '[^/]+');
    return new RegExp(`^${base}(?:/.*)?$`);
  }
  const escaped = trimmed
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:[A-Za-z0-9_]+/g, '[^/]+');
  return new RegExp(`^${escaped}/?$`);
}

function routeRule(
  methods: readonly string[] | '*',
  pattern: string,
  rule: PatRouteRule,
): CompiledPatRouteEntry {
  return {
    methods:
      methods === '*' ? null : new Set(methods.map((m) => m.toUpperCase())),
    regex: compilePattern(pattern),
    rule,
  };
}

/**
 * Explicit fail-closed PAT route declaration table for `/api/*` (`ROADMAP.md:354`).
 * Every route is matched against `(method, subPath)` (where `subPath` is relative to `/api`).
 * ANY route NOT matched here and NOT guarded by `RequirePermission` returns **`403 Forbidden`** to PATs!
 */
const COMPILED_PAT_ROUTE_RULES: readonly CompiledPatRouteEntry[] = [
  // --- 1. `session` routes (browser sessions ONLY — PATs strictly blocked with 403!) ---
  routeRule('*', '/user/access_tokens*', {kind: 'session'}),
  routeRule('*', '/user/sessions*', {kind: 'session'}),
  routeRule('*', '/user/auth/*', {kind: 'session'}),
  routeRule(['DELETE'], '/user/self', {kind: 'session'}),
  routeRule('*', '/oauth/state', {kind: 'session'}),

  // --- 2. `any` routes (any valid authenticated scoped PAT) ---
  routeRule(['GET', 'POST'], '/verify*', {kind: 'any'}),
  routeRule(['GET'], '/status', {kind: 'any'}),
  routeRule(['GET'], '/notice', {kind: 'any'}),
  routeRule(['GET'], '/about', {kind: 'any'}),
  routeRule(['GET'], '/home_page_content', {kind: 'any'}),

  // --- 3. `authz_handled` routes (enforced directly by `RequirePermission` / `channel` / `audit`) ---
  routeRule('*', '/channel*', {kind: 'authz_handled'}),
  routeRule(['GET'], '/audit', {kind: 'authz_handled'}),
  routeRule(['GET'], '/authz/catalog', {kind: 'scope', scope: 'user:read'}),

  // --- 4. `scope` routes (`self` group) ---
  routeRule(['GET'], '/user/self', {kind: 'scope', scope: 'profile:read'}),
  routeRule(['GET'], '/user/models', {kind: 'scope', scope: 'profile:read'}),
  routeRule(['POST'], '/user/setting', {kind: 'scope', scope: 'profile:write'}),
  routeRule(['POST'], '/user/self', {
    kind: 'scope',
    scope: 'profile:write',
    passwordScope: 'account_security:write',
  }),

  // `account_security`
  routeRule(['GET'], '/user/2fa/status', {
    kind: 'scope',
    scope: 'account_security:read',
  }),
  routeRule(['POST'], '/user/2fa/*', {
    kind: 'scope',
    scope: 'account_security:write',
  }),
  routeRule(['GET'], '/user/passkey', {
    kind: 'scope',
    scope: 'account_security:read',
  }),
  routeRule(['POST', 'DELETE'], '/user/passkey*', {
    kind: 'scope',
    scope: 'account_security:write',
  }),
  routeRule(['GET'], '/user/oauth/bindings', {
    kind: 'scope',
    scope: 'account_security:read',
  }),
  routeRule(['DELETE'], '/user/oauth/bindings/:provider_id', {
    kind: 'scope',
    scope: 'account_security:write',
  }),
  routeRule(['POST'], '/oauth/email/bind*', {
    kind: 'scope',
    scope: 'account_security:write',
  }),
  routeRule(['POST'], '/oauth/wechat/bind', {
    kind: 'scope',
    scope: 'account_security:write',
  }),

  // `token` (API keys)
  routeRule(['POST'], '/token/:id/key', {
    kind: 'scope',
    scope: 'token:secret_view',
  }),
  routeRule(['POST'], '/token/batch/keys', {
    kind: 'scope',
    scope: 'token:secret_view',
  }),
  routeRule(['GET'], '/token*', {kind: 'scope', scope: 'token:read'}),
  routeRule(['POST', 'DELETE'], '/token*', {
    kind: 'scope',
    scope: 'token:write',
  }),

  // `usage_log`
  routeRule(['GET'], '/log/self*', {kind: 'scope', scope: 'usage_log:read'}),
  routeRule(['GET'], '/audit/self', {kind: 'scope', scope: 'usage_log:read'}),
  routeRule(['GET'], '/task/self*', {kind: 'scope', scope: 'usage_log:read'}),
  routeRule(['GET'], '/task/:key/artifacts', {
    kind: 'scope',
    scope: 'usage_log:read',
  }),
  routeRule(['GET'], '/mj/self*', {kind: 'scope', scope: 'usage_log:read'}),

  // --- 5. `scope` routes (`admin` group) ---
  routeRule(['GET'], '/user/2fa/stats', {kind: 'scope', scope: 'user:read'}),
  routeRule(['GET'], '/user/:id/oauth/bindings', {
    kind: 'scope',
    scope: 'user:read',
  }),
  routeRule(['GET'], '/user/:id/permissions', {
    kind: 'scope',
    scope: 'user:read',
  }),
  routeRule(['GET'], '/user/search', {kind: 'scope', scope: 'user:read'}),
  routeRule(['GET'], '/user/:id', {kind: 'scope', scope: 'user:read'}),
  routeRule(['GET'], '/user', {kind: 'scope', scope: 'user:read'}),
  routeRule(['DELETE'], '/user/:id/2fa', {kind: 'scope', scope: 'user:write'}),
  routeRule(['DELETE'], '/user/:id/reset_passkey', {
    kind: 'scope',
    scope: 'user:write',
  }),
  routeRule(['DELETE'], '/user/:id/bindings/:binding_type', {
    kind: 'scope',
    scope: 'user:write',
  }),
  routeRule(['DELETE'], '/user/:id/oauth/bindings/:provider_id', {
    kind: 'scope',
    scope: 'user:write',
  }),
  routeRule(['POST'], '/user/:id/permissions', {
    kind: 'scope',
    scope: 'oauth_provider:write',
  }),
  routeRule(['POST'], '/user/manage', {kind: 'scope', scope: 'user:write'}),
  routeRule(['POST', 'DELETE'], '/user/:id', {
    kind: 'scope',
    scope: 'user:write',
  }),
  routeRule(['POST'], '/user', {kind: 'scope', scope: 'user:write'}),

  // `model_meta`
  routeRule(['GET'], '/pricing', {kind: 'scope', scope: 'model_meta:read'}),
  routeRule(['GET'], '/models*', {kind: 'scope', scope: 'model_meta:read'}),
  routeRule(['POST', 'DELETE'], '/models*', {
    kind: 'scope',
    scope: 'model_meta:write',
  }),
  routeRule(['GET'], '/vendors*', {kind: 'scope', scope: 'model_meta:read'}),
  routeRule(['POST', 'DELETE'], '/vendors*', {
    kind: 'scope',
    scope: 'model_meta:write',
  }),
  routeRule(['GET'], '/prefill_group*', {
    kind: 'scope',
    scope: 'model_meta:read',
  }),
  routeRule(['POST', 'DELETE'], '/prefill_group*', {
    kind: 'scope',
    scope: 'model_meta:write',
  }),

  // `admin_log`
  routeRule(['GET'], '/status/test', {kind: 'scope', scope: 'admin_log:read'}),
  routeRule(['GET'], '/log/stat', {kind: 'scope', scope: 'admin_log:read'}),
  routeRule(['GET'], '/log', {kind: 'scope', scope: 'admin_log:read'}),
  routeRule(['DELETE'], '/log', {kind: 'scope', scope: 'admin_log:write'}),
  routeRule(['GET'], '/task', {kind: 'scope', scope: 'admin_log:read'}),
  routeRule(['GET'], '/mj', {kind: 'scope', scope: 'admin_log:read'}),

  // --- 6. `scope` routes (`system` root group) ---
  routeRule(['GET'], '/request_plugin*', {
    kind: 'scope',
    scope: 'plugin_admin:read',
  }),
  routeRule(['POST', 'DELETE'], '/request_plugin*', {
    kind: 'scope',
    scope: 'plugin_admin:write',
  }),
  routeRule(['GET'], '/option*', {kind: 'scope', scope: 'system_option:read'}),
  routeRule(['POST', 'DELETE'], '/option*', {
    kind: 'scope',
    scope: 'system_option:write',
  }),
  routeRule(['GET'], '/custom-oauth-provider*', {
    kind: 'scope',
    scope: 'oauth_provider:read',
  }),
  routeRule(['POST', 'DELETE'], '/custom-oauth-provider*', {
    kind: 'scope',
    scope: 'oauth_provider:write',
  }),

  // --- 7. Phase 10 Analytics, Perf Metrics, Cluster HA, and System Tasks ---
  routeRule(['GET'], '/uptime/status', {kind: 'any'}),
  routeRule(['GET'], '/perf-metrics', {
    kind: 'scope',
    scope: 'model_meta:read',
  }),
  routeRule(['GET'], '/perf-metrics/summary', {
    kind: 'scope',
    scope: 'usage_log:read',
  }),
  routeRule(['GET'], '/data/self*', {kind: 'scope', scope: 'usage_log:read'}),
  routeRule(['GET'], '/data*', {kind: 'scope', scope: 'admin_log:read'}),
  routeRule(['GET'], '/log/channel_affinity_usage_cache', {
    kind: 'scope',
    scope: 'admin_log:read',
  }),
  routeRule(['POST'], '/worker/image', {kind: 'any'}),
  routeRule(['POST'], '/worker/notify', {
    kind: 'scope',
    scope: 'system_option:write',
  }),
  routeRule(['GET'], '/update-checker', {
    kind: 'scope',
    scope: 'system_option:read',
  }),
  routeRule(['GET'], '/performance/*', {
    kind: 'scope',
    scope: 'system_option:read',
  }),
  routeRule(['POST'], '/performance/*', {
    kind: 'scope',
    scope: 'system_option:write',
  }),
  routeRule(['GET'], '/system-task*', {
    kind: 'scope',
    scope: 'system_option:read',
  }),
  routeRule(['POST'], '/system-task*', {
    kind: 'scope',
    scope: 'system_option:write',
  }),
];

/** Evaluates the PAT route table for `(method, apiSubPath)`; returns `null` when undeclared (fail-closed 403!). */
export function matchPatRouteRule(
  method: string,
  apiSubPath: string,
): PatRouteRule | null {
  const upperMethod = method.toUpperCase();
  const normalizedPath =
    (apiSubPath.startsWith('/') ? apiSubPath : `/${apiSubPath}`).split(
      '?',
    )[0] ?? '/';
  for (const entry of COMPILED_PAT_ROUTE_RULES) {
    if (entry.methods && !entry.methods.has(upperMethod)) {
      continue;
    }
    if (entry.regex.test(normalizedPath)) {
      return entry.rule;
    }
  }
  return null;
}

export interface PatListItemVo {
  readonly id: number;
  readonly name: string;
  readonly token_hint: string;
  readonly scopes: string[];
  readonly expires_at: number;
  readonly last_used_at: number;
  readonly last_used_ip: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface UserRbacOverrideEntry {
  readonly resource: string;
  readonly action: string;
  readonly effect: 'allow' | 'deny';
}

function parseScopesJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return [
        ...new Set(
          parsed
            .filter((x): x is string => typeof x === 'string')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
    }
  } catch {
    // Ignore malformed JSON
  }
  return [];
}

function toPatVo(row: UserAccessTokenRow): PatListItemVo {
  return {
    id: row.id,
    name: row.name,
    token_hint: row.tokenHint,
    scopes: parseScopesJson(row.scopes),
    expires_at: row.expiresAt,
    last_used_at: row.lastUsedAt,
    last_used_ip: row.lastUsedIp,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

/**
 * Role-based permission checks + Scoped `nap_` Personal Access Token Service (`ROADMAP.md:353-355`).
 */
export class AuthzAndPatService {
  private readonly nowSeconds: () => number;
  constructor(
    private readonly deps: {
      db: DatabaseClient;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  /** One query for the whole matrix. A deny on any assigned role wins. */
  private async loadAccess(userId: number) {
    const rows = await this.deps.db
      .select({
        level: roles.level,
        owner: roles.ownerUserId,
        resource: permissions.resource,
        action: permissions.action,
        effect: rolePermissions.effect,
      })
      .from(users)
      .leftJoin(userRoles, eq(userRoles.userId, users.id))
      .leftJoin(roles, eq(roles.id, userRoles.roleId))
      .leftJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
      .leftJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .orderBy(asc(permissions.id));
    if (!rows.length) return undefined;
    const overrides: UserRbacOverrideEntry[] = [];
    const grants = new Set<string>();
    const allowed = new Set<string>();
    const denied = new Set<string>();
    let role: number = USER_ROLE.GUEST;
    for (const row of rows) {
      if (row.owner !== null && row.owner !== userId) continue;
      if (row.owner === null)
        role = Math.max(role, row.level ?? USER_ROLE.GUEST);
      const {resource, action, effect} = row;
      if (!resource || !action || !effect) continue;
      if (row.owner === userId) overrides.push({resource, action, effect});
      (effect === 'deny' ? denied : grants).add(`${resource}:${action}`);
    }
    for (const def of this.getAllCatalogDefinitions()) {
      for (const action of def.actions) {
        const key = `${def.resource}:${action}`;
        if (
          role >= (def.actionMinRoles?.[action] ?? def.minRole) &&
          grants.has(key) &&
          !denied.has(key)
        )
          allowed.add(key);
      }
    }
    return {role, overrides, allowed};
  }

  /** Returns `authz.Catalog()` for `GET /api/authz/catalog` (`ROADMAP.md:355`). */
  async getAuthzCatalog(): Promise<
    Array<{
      resource: string;
      label: string;
      actions: Array<{
        action: string;
        scope: string;
        default_admin_granted: boolean;
        root_only: boolean;
      }>;
    }>
  > {
    const rows = await this.deps.db
      .select({resource: permissions.resource, action: permissions.action})
      .from(roles)
      .innerJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
      .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
      .where(and(eq(roles.code, 'admin'), eq(rolePermissions.effect, 'allow')));
    const grants = new Set(rows.map((r) => `${r.resource}:${r.action}`));
    return AUTHZ_RBAC_CATALOG.map((def) => ({
      resource: def.resource,
      label: def.label,
      actions: def.actions
        .filter(
          (act) => (def.actionMinRoles?.[act] ?? def.minRole) < USER_ROLE.ROOT,
        )
        .map((act) => {
          const scope = `${def.resource}:${act}`;
          return {
            action: act,
            scope,
            default_admin_granted: grants.has(scope),
            root_only: false,
          };
        }),
    }));
  }

  /** Returns ALL merged resources (10 static + dynamic `authz.Catalog()`). */
  getAllCatalogDefinitions(): PatCatalogResourceDef[] {
    return [...STATIC_PAT_RESOURCES, ...AUTHZ_RBAC_CATALOG];
  }

  /**
   * `GET /api/user/access_tokens/scopes` (`ROADMAP.md:354`):
   * Flat, unfiltered dictionary of EVERY resource -> action array.
   */
  getFlatUnfilteredScopesDictionary(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const def of this.getAllCatalogDefinitions()) {
      out[def.resource] = [...def.actions];
    }
    return out;
  }

  async userHasPermission(
    user: {userId: number; role: number},
    resource: string,
    action: string,
  ): Promise<boolean> {
    const access = await this.loadAccess(user.userId);
    return access?.allowed.has(`${resource}:${action}`) ?? false;
  }

  /**
   * Checks live permission for a request actor (`AuthenticatedActor`):
   * - If browser session: checks `userHasPermission({userId, role}, resource, action)`.
   * - If `nap_` PAT (`sessionId` starts with `pat:`): takes the **LIVE INTERSECTION** of the PAT's
   *   stored `scopes` AND `userHasPermission({userId, role}, resource, action)` (`ROADMAP.md:354-355`)!
   */
  async actorHasPermission(
    actor: AuthenticatedActor,
    resource: string,
    action: string,
  ): Promise<boolean> {
    const scope = `${resource}:${action}`;
    if (actor.patScopes) {
      if (!actor.patScopes.includes(scope)) {
        return false;
      }
    }
    return this.userHasPermission(
      {userId: actor.userId, role: actor.role},
      resource,
      action,
    );
  }

  /**
   * Express middleware `requirePermission(resource, action)` (`ROADMAP.md:355`):
   * Authenticates the caller via `resolveActor`, then enforces `actorHasPermission(actor, resource, action)`
   * (live intersection of PAT scopes and RBAC!).
   */
  createRequirePermissionMiddleware(
    resolveActor: RequestActorResolver,
    resource: string,
    action: string,
  ): RequestHandler {
    return async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      try {
        let actor = getRequestContext(req).actor;
        if (!actor) {
          const outcome = await resolveActor(req);
          if (!outcome) {
            sendConsoleStatusError(
              res,
              401,
              createMessage('Not logged in or invalid access token'),
            );
            return;
          }
          if ('kind' in outcome) {
            if (outcome.kind === 'anonymous') {
              sendConsoleStatusError(
                res,
                401,
                createMessage('Not logged in or invalid access token'),
              );
              return;
            }
            if (outcome.kind === 'rejected') {
              res.status(outcome.statusCode).json({
                success: false,
                code: outcome.code,
                message: outcome.message,
              });
              return;
            }
            actor = outcome.actor;
          } else {
            actor = outcome;
          }
        }

        updateRequestContext(req, {
          actor,
          userId: actor.userId,
          userRole: actor.role,
        });

        const allowed = await this.actorHasPermission(actor, resource, action);
        if (!allowed) {
          res.status(403).json({
            success: false,
            code: 'PERMISSION_DENIED',
            message: `Insufficient permission: ${resource}:${action}`,
          });
          return;
        }
        res.setHeader('Auth-Version', CONSOLE_AUTH_VERSION_HEADER);
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /** Gets per-user RBAC overrides + effective permissions for an admin user (`/users` `PermissionMatrix`). */
  async getUserRbacPermissions(targetUserId: number): Promise<{
    user_id: number;
    role: number;
    overrides: UserRbacOverrideEntry[];
    effective_permissions: Record<string, boolean>;
  }> {
    const target = await this.loadAccess(targetUserId);
    if (!target)
      throw new ResponseError({statusCode: 404, message: 'User not found'});
    const effective: Record<string, boolean> = {};
    for (const def of AUTHZ_RBAC_CATALOG) {
      for (const action of def.actions) {
        const scope = `${def.resource}:${action}`;
        effective[scope] = target.allowed.has(scope);
      }
    }
    return {
      user_id: targetUserId,
      role: target.role,
      overrides: target.overrides,
      effective_permissions: effective,
    };
  }

  /** Replaces per-user overrides (`allow`/`deny`) for `targetUserId` (root-only). */
  async setUserRbacPermissions(params: {
    targetUserId: number;
    overrides: readonly UserRbacOverrideEntry[];
  }): Promise<{
    user_id: number;
    overrides: UserRbacOverrideEntry[];
    effective_permissions: Record<string, boolean>;
  }> {
    const validPairs = new Set<string>();
    for (const def of this.getAllCatalogDefinitions()) {
      for (const act of def.actions) {
        const minRole = def.actionMinRoles?.[act] ?? def.minRole;
        if (minRole < USER_ROLE.ROOT) {
          validPairs.add(`${def.resource}:${act}`);
        }
      }
    }

    const dedup = new Map<string, UserRbacOverrideEntry>();
    for (const item of params.overrides) {
      const key = `${item.resource}:${item.action}`;
      if (!validPairs.has(key)) {
        throw new ResponseError({
          statusCode: 400,
          message: `Invalid or root-only RBAC permission: ${key}`,
        });
      }
      if (item.effect !== 'allow' && item.effect !== 'deny') {
        throw new ResponseError({
          statusCode: 400,
          message: `Invalid permission effect: ${String(item.effect)}`,
        });
      }
      // If both allow & deny were passed in the same payload, `deny` wins!
      const prev = dedup.get(key);
      if (!prev || item.effect === 'deny') {
        dedup.set(key, {
          resource: item.resource,
          action: item.action,
          effect: item.effect,
        });
      }
    }

    const userId = params.targetUserId;
    await this.deps.db.transaction(async (tx) => {
      const [target] = await tx
        .select({role: userLevel})
        .from(users)
        .where(and(eq(users.id, userId), isNull(users.deletedAt)))
        .for('update');
      if (!target)
        throw new ResponseError({statusCode: 404, message: 'User not found'});
      if (target.role >= USER_ROLE.ROOT)
        throw new ResponseError({
          statusCode: 400,
          message: 'Cannot modify RBAC overrides on root superuser',
        });
      if (!dedup.size) {
        await tx.delete(roles).where(eq(roles.ownerUserId, userId));
        return;
      }
      const now = this.nowSeconds();
      const [personal] = await tx
        .insert(roles)
        .values({
          code: `user:${userId}`,
          name: 'User permissions',
          ownerUserId: userId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({target: roles.ownerUserId, set: {updatedAt: now}})
        .returning({id: roles.id});
      await tx
        .insert(userRoles)
        .values({userId, roleId: personal.id})
        .onConflictDoNothing();
      const ids = await tx.select().from(permissions);
      const grants = ids.flatMap(({id, resource, action}) => {
        const entry = dedup.get(`${resource}:${action}`);
        return entry
          ? [{roleId: personal.id, permissionId: id, effect: entry.effect}]
          : [];
      });
      if (grants.length !== dedup.size)
        throw new ResponseError({
          statusCode: 400,
          message: 'Unknown permission',
        });
      await tx
        .delete(rolePermissions)
        .where(eq(rolePermissions.roleId, personal.id));
      await tx.insert(rolePermissions).values(grants);
    });

    const updated = await this.getUserRbacPermissions(params.targetUserId);
    return {
      user_id: updated.user_id,
      overrides: updated.overrides,
      effective_permissions: updated.effective_permissions,
    };
  }

  /**
   * `GET /api/user/access_tokens/catalog` (`ROADMAP.md:354`):
   * Merges the 10 static resources in 3 groups with dynamic `authz.Catalog()`, filtered to ONLY
   * the actions the caller currently holds!
   */
  async getGrantablePatCatalogForUser(user: {
    userId: number;
    role: number;
  }): Promise<{
    groups: Array<{
      group: 'self' | 'admin' | 'system';
      resources: Array<{
        resource: string;
        label: string;
        source: 'static' | 'authz';
        actions: string[];
      }>;
    }>;
  }> {
    const access = await this.loadAccess(user.userId);
    const groupMap: Record<
      'self' | 'admin' | 'system',
      Array<{
        resource: string;
        label: string;
        source: 'static' | 'authz';
        actions: string[];
      }>
    > = {
      self: [],
      admin: [],
      system: [],
    };

    for (const def of this.getAllCatalogDefinitions()) {
      const allowedActions: string[] = [];
      for (const act of def.actions) {
        if (access?.allowed.has(`${def.resource}:${act}`)) {
          allowedActions.push(act);
        }
      }
      if (allowedActions.length > 0) {
        groupMap[def.group].push({
          resource: def.resource,
          label: def.label,
          source: def.source,
          actions: allowedActions,
        });
      }
    }

    const groups: Array<{
      group: 'self' | 'admin' | 'system';
      resources: Array<{
        resource: string;
        label: string;
        source: 'static' | 'authz';
        actions: string[];
      }>;
    }> = [];
    for (const g of ['self', 'admin', 'system'] as const) {
      if (groupMap[g].length > 0) {
        groups.push({group: g, resources: groupMap[g]});
      }
    }
    return {groups};
  }

  // ==========================================================================
  // Personal Access Token (`nap_`) CRUD & Request Resolution (`ROADMAP.md:353-354`)
  // ==========================================================================

  async listUserPats(userId: number): Promise<PatListItemVo[]> {
    const rows = await this.deps.db
      .select()
      .from(userAccessTokens)
      .where(eq(userAccessTokens.userId, userId))
      .orderBy(desc(userAccessTokens.id));
    return rows.map(toPatVo);
  }

  private async validateGrantableScopes(
    user: {userId: number; role: number},
    rawScopes: unknown,
  ): Promise<string[]> {
    if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'At least one scope must be selected',
      });
    }
    const normalized = [
      ...new Set(
        rawScopes
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (normalized.length === 0) {
      throw new ResponseError({
        statusCode: 400,
        message: 'At least one valid scope must be selected',
      });
    }

    const access = await this.loadAccess(user.userId);
    for (const sc of normalized) {
      const parts = sc.split(':');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new ResponseError({
          statusCode: 400,
          message: `Malformed scope '${sc}'`,
        });
      }
      const permitted = access?.allowed.has(sc);
      if (!permitted) {
        throw new ResponseError({
          statusCode: 403,
          message: `Cannot grant scope '${sc}' that caller does not hold`,
        });
      }
    }
    return normalized;
  }

  /** Creates a new `nap_<43 base62>` PAT (`<= 20` per user; `0`/omitted never expires, else `>= now + 3600`). */
  async createUserPat(params: {
    user: {userId: number; role: number};
    name: string;
    scopes: unknown;
    expiresAt?: unknown;
  }): Promise<{token: string; item: PatListItemVo}> {
    const trimmedName = params.name.trim();
    if (!trimmedName || Array.from(trimmedName).length > 128) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Token name must be between 1 and 128 characters',
      });
    }

    const nowSec = this.nowSeconds();
    let expiresAt = 0;
    if (
      params.expiresAt !== undefined &&
      params.expiresAt !== null &&
      params.expiresAt !== ''
    ) {
      const parsedExp = Number(params.expiresAt);
      if (!Number.isSafeInteger(parsedExp) || parsedExp < 0) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Invalid expires_at timestamp',
        });
      }
      if (parsedExp > 0 && parsedExp < nowSec + MIN_PAT_EXPIRY_SECONDS) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Personal access token expiry must be at least 1 hour ahead',
        });
      }
      expiresAt = parsedExp;
    }

    const validatedScopes = await this.validateGrantableScopes(
      params.user,
      params.scopes,
    );
    const generated = generatePersonalAccessToken();

    const createdRow = await this.deps.db.transaction(async (tx) => {
      // Lock user row to enforce the 20-token cap race-freely
      await tx.execute(
        sql`SELECT id FROM users WHERE id = ${params.user.userId} FOR UPDATE`,
      );
      const countRows = await tx
        .select({count: sql<number>`count(*)::int`})
        .from(userAccessTokens)
        .where(eq(userAccessTokens.userId, params.user.userId));
      const currentCount = Number(countRows[0]?.count ?? 0);
      if (currentCount >= MAX_PATS_PER_USER) {
        throw new ResponseError({
          statusCode: 400,
          message: `Maximum of ${MAX_PATS_PER_USER} personal access tokens reached`,
        });
      }

      const [inserted] = await tx
        .insert(userAccessTokens)
        .values({
          userId: params.user.userId,
          name: trimmedName,
          tokenHash: generated.tokenHash,
          tokenHint: generated.tokenHint,
          scopes: JSON.stringify(validatedScopes),
          expiresAt,
          lastUsedAt: 0,
          lastUsedIp: '',
          createdAt: nowSec,
          updatedAt: nowSec,
        })
        .returning();
      return inserted!;
    });

    return {
      token: generated.plaintext,
      item: toPatVo(createdRow),
    };
  }

  /** Fetches a single PAT owned by `userId` so the controller can check whether `scopes` are changing. */
  async getOwnedPat(
    userId: number,
    patId: number,
  ): Promise<UserAccessTokenRow> {
    const [row] = await this.deps.db
      .select()
      .from(userAccessTokens)
      .where(
        and(
          eq(userAccessTokens.id, patId),
          eq(userAccessTokens.userId, userId),
        ),
      )
      .limit(1);
    if (!row) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Personal access token not found',
      });
    }
    return row;
  }

  /** Determines whether a PAT update request changes its scopes (which requires `access_token.update` step-up). */
  patUpdateChangesScopes(
    existing: UserAccessTokenRow,
    nextScopesRaw: unknown,
  ): boolean {
    if (nextScopesRaw === undefined) {
      return false;
    }
    if (!Array.isArray(nextScopesRaw)) {
      return true;
    }
    const existingSet = new Set(parseScopesJson(existing.scopes));
    const nextList = [
      ...new Set(
        nextScopesRaw
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (nextList.length !== existingSet.size) {
      return true;
    }
    return nextList.some((s) => !existingSet.has(s));
  }

  /** Updates PAT name and/or scopes (`ROADMAP.md:354`). */
  async updateUserPat(params: {
    user: {userId: number; role: number};
    patId: number;
    name?: string;
    scopes?: unknown;
  }): Promise<PatListItemVo> {
    const existing = await this.getOwnedPat(params.user.userId, params.patId);
    const nextName =
      params.name !== undefined ? params.name.trim() : existing.name;
    if (!nextName || Array.from(nextName).length > 128) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Token name must be between 1 and 128 characters',
      });
    }

    let nextScopesJson = existing.scopes;
    if (params.scopes !== undefined) {
      const validated = await this.validateGrantableScopes(
        params.user,
        params.scopes,
      );
      nextScopesJson = JSON.stringify(validated);
    }

    const nowSec = this.nowSeconds();
    const [updated] = await this.deps.db
      .update(userAccessTokens)
      .set({
        name: nextName,
        scopes: nextScopesJson,
        updatedAt: nowSec,
      })
      .where(
        and(
          eq(userAccessTokens.id, params.patId),
          eq(userAccessTokens.userId, params.user.userId),
        ),
      )
      .returning();

    return toPatVo(updated!);
  }

  async deleteUserPat(userId: number, patId: number): Promise<void> {
    const deleted = await this.deps.db
      .delete(userAccessTokens)
      .where(
        and(
          eq(userAccessTokens.id, patId),
          eq(userAccessTokens.userId, userId),
        ),
      )
      .returning({id: userAccessTokens.id});
    if (deleted.length === 0) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Personal access token not found',
      });
    }
  }

  /**
   * Resolves a raw `nap_...` token to its owner for `AccessTokenAudit` BEFORE rate limiting
   * (even when the PAT is expired or the owner account is disabled!).
   */
  async resolvePatOwnerForAudit(
    rawToken: string,
  ): Promise<ResolvedPatOwnerForAudit | null> {
    if (!isValidPatSyntax(rawToken)) {
      return null;
    }
    const hash = hashPersonalAccessToken(rawToken);
    const rows = await this.deps.db
      .select({
        patId: userAccessTokens.id,
        expiresAt: userAccessTokens.expiresAt,
        userId: users.id,
        username: users.username,
        role: userLevel,
        status: accounts.status,
        deletedAt: users.deletedAt,
      })
      .from(userAccessTokens)
      .innerJoin(users, eq(userAccessTokens.userId, users.id))
      .innerJoin(accounts, eq(accounts.userId, users.id))
      .where(eq(userAccessTokens.tokenHash, hash))
      .limit(1);
    const row = rows[0];
    if (!row) {
      return null;
    }
    const nowSec = this.nowSeconds();
    return {
      patId: row.patId,
      userId: row.userId,
      username: row.username,
      role: row.role,
      expired: row.expiresAt > 0 && row.expiresAt <= nowSec,
      userDisabled:
        row.deletedAt !== null || row.status !== USER_STATUS.ENABLED,
    };
  }

  /**
   * Wraps the browser-session `RequestActorResolver` so `Authorization: Bearer nap_...` or bare `nap_...`
   * resolves cleanly into an `AuthenticatedActor` (`sessionId = "pat:<id>"`, `sessionVersion = 1`),
   * throttles `last_used_at`/`last_used_ip` updates to 60s, and enforces the **fail-closed PAT route rules**
   * (`scope` / `session` / `any`, undeclared -> `403`, live intersection with RBAC!).
   */
  wrapActorResolverWithPat(
    baseResolver: RequestActorResolver,
  ): RequestActorResolver {
    return async (
      req: Request,
    ): Promise<AuthenticatedActor | ActorResolutionOutcome | undefined> => {
      const rawToken = extractAuthorizationToken(req.header('authorization'));
      if (!rawToken || !rawToken.startsWith(PAT_PREFIX)) {
        const result = await baseResolver(req);
        const actor =
          result && 'kind' in result
            ? result.kind === 'authenticated'
              ? result.actor
              : undefined
            : result;
        if (!actor) return result;
        // Browser requests and personal access tokens share the same live account grants.
        // Session-only endpoints and channel-specific actions keep their dedicated checks.
        const path = (req.originalUrl || req.url || '').split('?')[0];
        if (!path.startsWith('/api/')) return result;
        const rule = matchPatRouteRule(req.method, path.slice(4));
        if (rule?.kind !== 'scope') return result;
        const access = await this.loadAccess(actor.userId);
        if (
          !access ||
          !requiredScopes(rule, req.body).every((scope) =>
            access.allowed.has(scope),
          )
        ) {
          return {
            kind: 'rejected',
            statusCode: 403,
            code: 'PERMISSION_DENIED',
            message: 'Insufficient permissions',
          };
        }
        // Keep the route's minimum role check in sync with membership changes.
        const live = {...actor, role: access.role};
        return result && 'kind' in result
          ? {kind: 'authenticated', actor: live}
          : live;
      }

      if (!isValidPatSyntax(rawToken)) {
        return {
          kind: 'rejected',
          statusCode: 401,
          code: 'PAT_INVALID',
          message: 'Invalid personal access token',
        };
      }

      const tokenHash = hashPersonalAccessToken(rawToken);
      const rows = await this.deps.db
        .select({
          pat: userAccessTokens,
          user: {
            id: users.id,
            username: users.username,
            role: userLevel,
            email: accounts.email,
            authVersion: accounts.authVersion,
            status: accounts.status,
            deletedAt: users.deletedAt,
          },
        })
        .from(userAccessTokens)
        .innerJoin(users, eq(userAccessTokens.userId, users.id))
        .innerJoin(accounts, eq(accounts.userId, users.id))
        .where(eq(userAccessTokens.tokenHash, tokenHash))
        .limit(1);

      const found = rows[0];
      if (!found || found.user.deletedAt !== null) {
        return {
          kind: 'rejected',
          statusCode: 401,
          code: 'PAT_INVALID',
          message: 'Invalid personal access token',
        };
      }

      const nowSec = this.nowSeconds();
      if (found.pat.expiresAt > 0 && found.pat.expiresAt <= nowSec) {
        return {
          kind: 'rejected',
          statusCode: 401,
          code: 'PAT_EXPIRED',
          message: 'Personal access token has expired',
        };
      }

      if (found.user.status !== USER_STATUS.ENABLED) {
        return {
          kind: 'rejected',
          statusCode: 403,
          code: 'AUTH_USER_DISABLED',
          message: 'User has been banned',
        };
      }

      // Update `last_used_at` / `last_used_ip` at most once every 60 seconds (`ROADMAP.md:353`)
      const clientIp = getRequestContext(req).clientIp || req.ip || '';
      if (
        nowSec - found.pat.lastUsedAt >= PAT_LAST_USED_THROTTLE_SECONDS ||
        (clientIp && found.pat.lastUsedIp !== clientIp)
      ) {
        void this.deps.db
          .update(userAccessTokens)
          .set({
            lastUsedAt: nowSec,
            lastUsedIp: clientIp.slice(0, 128),
          })
          .where(eq(userAccessTokens.id, found.pat.id))
          .catch(() => undefined);
      }

      const patScopes = parseScopesJson(found.pat.scopes);

      // Evaluate fail-closed PAT route rules when called on `/api/*`
      const fullPath = (req.originalUrl || req.url || '').split('?')[0] ?? '/';
      if (fullPath.startsWith('/pg/') || fullPath === '/pg') {
        return {
          kind: 'rejected',
          statusCode: 403,
          code: 'PAT_FORBIDDEN_ON_PLAYGROUND',
          message:
            'Personal access tokens cannot be used on playground relay routes',
        };
      }

      const apiSubPath = fullPath.startsWith('/api/')
        ? fullPath.slice(4)
        : fullPath === '/api'
          ? '/'
          : fullPath;

      const matchedRule = matchPatRouteRule(req.method, apiSubPath);
      if (!matchedRule) {
        // FAIL CLOSED (`ROADMAP.md:354`): undeclared console routes return 403 by default!
        return {
          kind: 'rejected',
          statusCode: 403,
          code: 'PAT_ROUTE_UNDECLARED',
          message: 'Personal access token is not permitted on this endpoint',
        };
      }

      if (matchedRule.kind === 'session') {
        return {
          kind: 'rejected',
          statusCode: 403,
          code: 'AUTH_SESSION_REQUIRED',
          message: 'A browser login session is required for this endpoint',
        };
      }

      if (matchedRule.kind === 'scope') {
        const scopes = requiredScopes(matchedRule, req.body);
        const missing = scopes.find((scope) => !patScopes.includes(scope));
        if (missing) {
          return {
            kind: 'rejected',
            statusCode: 403,
            code: 'PAT_SCOPE_DENIED',
            message: `Personal access token lacks required scope '${missing}'`,
          };
        }
        const access = await this.loadAccess(found.user.id);
        const denied = scopes.find((scope) => !access?.allowed.has(scope));
        if (denied) {
          return {
            kind: 'rejected',
            statusCode: 403,
            code: 'PAT_RBAC_INTERSECTION_DENIED',
            message: `Account no longer holds permission '${denied}'`,
          };
        }
      }

      const actor: AuthenticatedActor = {
        userId: found.user.id,
        username: found.user.username,
        role: found.user.role,
        status: found.user.status,
        email: found.user.email,
        sessionId: `pat:${found.pat.id}`,
        authVersion: found.user.authVersion,
        sessionVersion: 1,
        isPat: true,
        patId: found.pat.id,
        patScopes,
      };

      return {kind: 'authenticated', actor};
    };
  }
}
