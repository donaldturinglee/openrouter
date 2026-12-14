import * as crypto from 'node:crypto';
import {and, asc, eq, isNull, ne, sql} from 'drizzle-orm';
import {
  createLocalJWKSet,
  decodeJwt,
  jwtVerify,
  type JSONWebKeySet,
} from 'jose';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {AuthenticatedActor} from '../../../framework/security/auth_middleware.js';
import {
  protectedFetch,
  type DnsLookupAllFn,
} from '../../../framework/security/ssrf_protection.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {lookupGjsonPath} from '../../billing_service/service/tiered_expr_runtime.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  customOauthProviders,
  externalIdentityClaims,
  userOauthBindings,
  type CustomOauthProviderRow,
} from '../domain/oauth.js';
import {passkeyCredentials} from '../domain/security_mfa.js';
import {users, type UserRow} from '../domain/user.js';
import {
  consumeAuthFlowWithAction,
  createAuthFlow,
} from '../repository/auth_flow_repository.js';
import type {AuditLogService} from './audit_log_service.js';
import type {AuthCacheManager} from './auth_cache_service.js';
import type {
  AuthSessionService,
  IssuedAuthBundle,
} from './auth_session_service.js';
import type {MfaPasskeyVerifyService} from './mfa_passkey_verify_service.js';

/** 10-minute OAuth state ceremony TTL (`600s`, `ROADMAP.md:345`). */
export const OAUTH_STATE_TTL_SECONDS = 600;

/** Slugs reserved against custom OAuth providers (`ROADMAP.md:349`). */
export const RESERVED_OAUTH_PROVIDER_SLUGS = new Set<string>([
  'github',
  'oidc',
  'discord',
  'linuxdo',
  'telegram',
  'wechat',
  'email',
  'state',
  'plugin',
]);

export type OAuthFlowIntent = 'login' | 'bind' | 'verify';

// ============================================================================
// Recursive `AND` / `OR` `AccessPolicy` Evaluator (12+ Operators, `ROADMAP.md:351`)
// ============================================================================

export type AccessPolicyOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'regex'
  | 'exists';

export interface AccessPolicyLeafRule {
  field: string;
  op?: AccessPolicyOperator;
  operator?: AccessPolicyOperator;
  value?: unknown;
}

export interface AccessPolicyGroupRule {
  logic?: 'AND' | 'OR' | 'and' | 'or';
  and?: AccessPolicyNode[];
  or?: AccessPolicyNode[];
  rules?: AccessPolicyNode[];
}

export type AccessPolicyNode = AccessPolicyLeafRule | AccessPolicyGroupRule;

function extractRawGjsonValue(source: unknown, pathStr: string): unknown {
  if (!source || typeof source !== 'object' || !pathStr.trim()) {
    return undefined;
  }
  const parts = pathStr.trim().split('.');
  let cur: unknown = source;
  for (const seg of parts) {
    if (cur === null || cur === undefined) {
      return undefined;
    }
    if (Array.isArray(cur)) {
      if (seg === '#') {
        return cur.length;
      }
      if (/^\d+$/.test(seg)) {
        cur = cur[Number(seg)];
        continue;
      }
      return cur
        .map((item) =>
          item && typeof item === 'object'
            ? (item as Record<string, unknown>)[seg]
            : undefined,
        )
        .filter((v) => v !== undefined);
    }
    if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function compareLooseScalar(actual: unknown, expected: unknown): boolean {
  if (actual === expected) {
    return true;
  }
  if (
    actual === undefined ||
    actual === null ||
    expected === undefined ||
    expected === null
  ) {
    return false;
  }
  return String(actual) === String(expected);
}

/**
 * Evaluates a recursive `AND`/`OR` `AccessPolicy` AST supporting all 12 operators
 * (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains`, `not_contains`,
 * `starts_with`, `ends_with`, `regex`, `exists`) against a claims JSON payload (`ROADMAP.md:351`).
 */
export function evaluateOauthAccessPolicy(
  policyInput: string | AccessPolicyNode | null | undefined,
  claims: Record<string, unknown>,
): boolean {
  if (!policyInput) {
    return true;
  }
  let root: AccessPolicyNode;
  if (typeof policyInput === 'string') {
    const trimmed = policyInput.trim();
    if (!trimmed) {
      return true;
    }
    root = JSON.parse(trimmed) as AccessPolicyNode;
  } else {
    root = policyInput;
  }

  const evalNode = (node: AccessPolicyNode): boolean => {
    if ('and' in node && Array.isArray(node.and)) {
      return node.and.every(evalNode);
    }
    if ('or' in node && Array.isArray(node.or)) {
      return node.or.some(evalNode);
    }
    if ('rules' in node && Array.isArray(node.rules)) {
      const isOr = String(node.logic ?? 'AND').toUpperCase() === 'OR';
      return isOr ? node.rules.some(evalNode) : node.rules.every(evalNode);
    }

    const leaf = node as AccessPolicyLeafRule;
    const op = (leaf.op ?? leaf.operator ?? 'eq') as AccessPolicyOperator;
    const actual = extractRawGjsonValue(claims, leaf.field ?? '');
    const expected = leaf.value;

    switch (op) {
      case 'exists': {
        const wantExists = expected === undefined ? true : Boolean(expected);
        const doesExist =
          actual !== undefined && actual !== null && actual !== '';
        return wantExists ? doesExist : !doesExist;
      }
      case 'eq':
        return compareLooseScalar(actual, expected);
      case 'neq':
        return !compareLooseScalar(actual, expected);
      case 'gt': {
        const a = Number(actual);
        const b = Number(expected);
        return Number.isFinite(a) && Number.isFinite(b) && a > b;
      }
      case 'gte': {
        const a = Number(actual);
        const b = Number(expected);
        return Number.isFinite(a) && Number.isFinite(b) && a >= b;
      }
      case 'lt': {
        const a = Number(actual);
        const b = Number(expected);
        return Number.isFinite(a) && Number.isFinite(b) && a < b;
      }
      case 'lte': {
        const a = Number(actual);
        const b = Number(expected);
        return Number.isFinite(a) && Number.isFinite(b) && a <= b;
      }
      case 'in': {
        const list = Array.isArray(expected) ? expected : [expected];
        if (Array.isArray(actual)) {
          return actual.some((a) => list.some((e) => compareLooseScalar(a, e)));
        }
        return list.some((e) => compareLooseScalar(actual, e));
      }
      case 'not_in': {
        const list = Array.isArray(expected) ? expected : [expected];
        if (Array.isArray(actual)) {
          return !actual.some((a) =>
            list.some((e) => compareLooseScalar(a, e)),
          );
        }
        return !list.some((e) => compareLooseScalar(actual, e));
      }
      case 'contains': {
        if (Array.isArray(actual)) {
          return actual.some((a) => compareLooseScalar(a, expected));
        }
        if (actual === undefined || actual === null) {
          return false;
        }
        return String(actual).includes(String(expected ?? ''));
      }
      case 'not_contains': {
        if (Array.isArray(actual)) {
          return !actual.some((a) => compareLooseScalar(a, expected));
        }
        if (actual === undefined || actual === null) {
          return true;
        }
        return !String(actual).includes(String(expected ?? ''));
      }
      case 'starts_with':
        return (
          actual !== undefined &&
          actual !== null &&
          String(actual).startsWith(String(expected ?? ''))
        );
      case 'ends_with':
        return (
          actual !== undefined &&
          actual !== null &&
          String(actual).endsWith(String(expected ?? ''))
        );
      case 'regex': {
        if (actual === undefined || actual === null) {
          return false;
        }
        const pattern = String(expected ?? '');
        if (pattern.length > 256) {
          return false;
        }
        try {
          return new RegExp(pattern).test(String(actual));
        } catch {
          return false;
        }
      }
      default:
        return false;
    }
  };

  return evalNode(root);
}

function computePkceS256Challenge(verifier: string): string {
  return crypto
    .createHash('sha256')
    .update(verifier, 'utf8')
    .digest('base64url');
}

export interface UpsertCustomOauthProviderInput {
  slug: string;
  name: string;
  icon?: string;
  enabled?: boolean;
  well_known?: string;
  issuer?: string;
  client_id: string;
  client_secret?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  scopes?: string;
  auth_style?: number;
  use_pkce?: boolean;
  id_path?: string;
  username_path?: string;
  display_name_path?: string;
  email_path?: string;
  email_verified_path?: string;
  access_policy?: string;
  access_denied_message?: string;
  auto_register?: boolean;
}

export type OauthCallbackOutcome =
  | {
      readonly kind: 'login_success';
      readonly bundle: IssuedAuthBundle;
      readonly redirectPath: string;
    }
  | {
      readonly kind: 'mfa_required';
      readonly challenge: {
        mfa_required: true;
        flow_token: string;
        methods: Array<'totp' | 'backup_code' | 'passkey'>;
        expires_in: number;
      };
    }
  | {
      readonly kind: 'bound';
      readonly provider: string;
      readonly externalId: string;
    }
  | {
      readonly kind: 'verified_ticket';
      readonly oauth_verify_token: string;
      readonly provider: string;
    };

/**
 * Federated OAuth/OIDC, GitHub 2-branch legacy migration, Telegram OIDC+PKCE+JWKS bound-only login,
 * WeChat external relay, Custom OAuth/OIDC providers, and anti-lockout binding service (`ROADMAP.md:343-352`).
 */
export class OauthFederationService {
  private readonly nowSeconds: () => number;
  private cachedProviders: CustomOauthProviderRow[] | null = null;
  private onSyncOauthProvidersInTx?: (
    tx: Parameters<Parameters<DatabaseClient['transaction']>[0]>[0],
  ) => Promise<void>;

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      authCache: AuthCacheManager;
      authSession: AuthSessionService;
      mfaPasskeyService: MfaPasskeyVerifyService;
      auditLogService: AuditLogService;
      sessionSecret: string;
      fetchFn?: typeof fetch;
      dnsLookupAll?: DnsLookupAllFn;
      nowSeconds?: () => number;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  setOnSyncOauthProvidersInTx(
    hook: (
      tx: Parameters<Parameters<DatabaseClient['transaction']>[0]>[0],
    ) => Promise<void>,
  ): void {
    this.onSyncOauthProvidersInTx = hook;
  }

  async reloadCustomProviders(): Promise<void> {
    this.cachedProviders = await this.deps.db
      .select()
      .from(customOauthProviders)
      .orderBy(asc(customOauthProviders.id));
  }

  getCachedCustomProviders(): CustomOauthProviderRow[] | null {
    return this.cachedProviders;
  }

  private async outboundFetch(
    url: string,
    init?: RequestInit,
  ): Promise<Response> {
    return protectedFetch(url, init, {
      optionCenter: this.deps.optionCenter,
      ...(this.deps.fetchFn ? {transportOverride: this.deps.fetchFn} : {}),
      ...(this.deps.dnsLookupAll ? {dnsLookupAll: this.deps.dnsLookupAll} : {}),
    });
  }

  private buildRedirectUri(providerSlug: string): string {
    const base = (
      this.deps.optionCenter.get('ServerAddress').trim() ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    return `${base}/oauth/${encodeURIComponent(providerSlug)}`;
  }

  // ==========================================================================
  // Custom OAuth/OIDC Provider CRUD & Discovery (`ROADMAP.md:351`)
  // ==========================================================================

  private maskProviderSecret(row: CustomOauthProviderRow): Omit<
    CustomOauthProviderRow,
    'clientSecret'
  > & {
    client_secret_configured: boolean;
  } {
    const {clientSecret, ...rest} = row;
    return {
      ...rest,
      client_secret_configured: clientSecret.trim() !== '',
    };
  }

  async listCustomProviders(includeDisabled = true) {
    if (!this.cachedProviders) {
      await this.reloadCustomProviders();
    }
    const rows = (this.cachedProviders ?? []).filter((r) =>
      includeDisabled ? true : r.enabled,
    );
    return rows.map((r) => this.maskProviderSecret(r));
  }

  async discoverOidcEndpoints(wellKnownUrlRaw: string): Promise<{
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    userinfo_endpoint: string;
    jwks_uri: string;
  }> {
    let url = wellKnownUrlRaw.trim();
    if (!url) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Discovery URL is required',
      });
    }
    if (!url.endsWith('/openid-configuration')) {
      url = `${url.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    }
    const resp = await this.outboundFetch(url, {
      headers: {Accept: 'application/json'},
    });
    if (!resp.ok) {
      throw new ResponseError({
        statusCode: 400,
        message: `OIDC discovery failed with HTTP ${resp.status}`,
      });
    }
    const doc = (await resp.json()) as Record<string, unknown>;
    return {
      issuer: String(doc.issuer ?? ''),
      authorization_endpoint: String(doc.authorization_endpoint ?? ''),
      token_endpoint: String(doc.token_endpoint ?? ''),
      userinfo_endpoint: String(doc.userinfo_endpoint ?? ''),
      jwks_uri: String(doc.jwks_uri ?? ''),
    };
  }

  private validateProviderInput(
    input: UpsertCustomOauthProviderInput,
    existingSecret?: string,
  ) {
    const slug = (input.slug ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(slug)) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Provider slug must be 2-63 lowercase alphanumeric, hyphen, or underscore characters',
      });
    }
    if (RESERVED_OAUTH_PROVIDER_SLUGS.has(slug)) {
      throw new ResponseError({
        statusCode: 400,
        code: 'OAUTH_SLUG_RESERVED',
        message: `Provider slug '${slug}' is reserved for built-in authentication`,
      });
    }

    const name = (input.name ?? '').trim();
    if (!name || name.length > 128) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Provider name is required (max 128 chars)',
      });
    }
    const clientId = (input.client_id ?? '').trim();
    const clientSecret =
      input.client_secret !== undefined && input.client_secret.trim() !== ''
        ? input.client_secret.trim()
        : (existingSecret ?? '');
    if (!clientId || !clientSecret) {
      throw new ResponseError({
        statusCode: 400,
        message: 'client_id and client_secret are required',
      });
    }
    const authEp = (input.authorization_endpoint ?? '').trim();
    const tokEp = (input.token_endpoint ?? '').trim();
    if (!authEp.startsWith('http') || !tokEp.startsWith('http')) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Valid HTTP(S) authorization_endpoint and token_endpoint are required',
      });
    }

    const authStyle = Number(input.auth_style ?? 0);
    if (![0, 1, 2].includes(authStyle)) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'auth_style must be 0 (default/params), 1 (params), or 2 (HTTP Basic)',
      });
    }

    const accessPolicy = (input.access_policy ?? '').trim();
    if (accessPolicy) {
      try {
        evaluateOauthAccessPolicy(accessPolicy, {});
      } catch {
        throw new ResponseError({
          statusCode: 400,
          message: 'Invalid JSON syntax in access_policy',
        });
      }
    }

    return {
      slug,
      name,
      icon: (input.icon ?? '').trim(),
      enabled: input.enabled !== false,
      wellKnown: (input.well_known ?? '').trim(),
      issuer: (input.issuer ?? '').trim(),
      clientId,
      clientSecret,
      authorizationEndpoint: authEp,
      tokenEndpoint: tokEp,
      userinfoEndpoint: (input.userinfo_endpoint ?? '').trim(),
      scopes: (input.scopes ?? 'openid profile email').trim(),
      authStyle,
      usePkce: input.use_pkce !== false,
      idPath: (input.id_path ?? 'sub').trim() || 'sub',
      usernamePath:
        (input.username_path ?? 'preferred_username').trim() ||
        'preferred_username',
      displayNamePath: (input.display_name_path ?? 'name').trim() || 'name',
      emailPath: (input.email_path ?? 'email').trim() || 'email',
      emailVerifiedPath:
        (input.email_verified_path ?? 'email_verified').trim() ||
        'email_verified',
      accessPolicy,
      accessDeniedMessage: (input.access_denied_message ?? '').trim(),
      autoRegister: input.auto_register !== false,
    };
  }

  async createCustomProvider(input: UpsertCustomOauthProviderInput) {
    const validated = this.validateProviderInput(input);
    const nowSec = this.nowSeconds();
    const [existing] = await this.deps.db
      .select({id: customOauthProviders.id})
      .from(customOauthProviders)
      .where(eq(customOauthProviders.slug, validated.slug))
      .limit(1);
    if (existing) {
      throw new ResponseError({
        statusCode: 409,
        message: `Custom OAuth provider '${validated.slug}' already exists`,
      });
    }

    const created = await this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(customOauthProviders)
        .values({
          ...validated,
          createdAt: nowSec,
          updatedAt: nowSec,
        })
        .returning();
      await this.onSyncOauthProvidersInTx?.(tx);
      return row!;
    });
    await this.reloadCustomProviders();
    return this.maskProviderSecret(created);
  }

  async updateCustomProvider(
    id: number,
    input: UpsertCustomOauthProviderInput,
  ) {
    const [existing] = await this.deps.db
      .select()
      .from(customOauthProviders)
      .where(eq(customOauthProviders.id, id))
      .limit(1);
    if (!existing) {
      throw new ResponseError({
        statusCode: 404,
        message: 'Custom OAuth provider not found',
      });
    }
    const validated = this.validateProviderInput(input, existing.clientSecret);
    const nowSec = this.nowSeconds();
    const updated = await this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .update(customOauthProviders)
        .set({
          ...validated,
          updatedAt: nowSec,
        })
        .where(eq(customOauthProviders.id, id))
        .returning();
      await this.onSyncOauthProvidersInTx?.(tx);
      return row!;
    });
    await this.reloadCustomProviders();
    return this.maskProviderSecret(updated);
  }

  /** Refuses deletion while ANY `user_oauth_bindings` rows reference this provider (`ROADMAP.md:351`)! */
  async deleteCustomProvider(id: number): Promise<void> {
    await this.deps.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({id: customOauthProviders.id, slug: customOauthProviders.slug})
        .from(customOauthProviders)
        .where(eq(customOauthProviders.id, id))
        .limit(1);
      if (!existing) {
        throw new ResponseError({
          statusCode: 404,
          message: 'Custom OAuth provider not found',
        });
      }

      const bindingCountRows = await tx
        .select({count: sql<number>`count(*)::int`})
        .from(userOauthBindings)
        .where(eq(userOauthBindings.providerId, id));
      const bindCount = Number(bindingCountRows[0]?.count ?? 0);
      if (bindCount > 0) {
        throw new ResponseError({
          statusCode: 409,
          code: 'OAUTH_PROVIDER_HAS_BINDINGS',
          message: `Cannot delete provider '${existing.slug}' while ${bindCount} user binding(s) exist`,
        });
      }

      await tx
        .delete(customOauthProviders)
        .where(eq(customOauthProviders.id, id));
      await this.onSyncOauthProvidersInTx?.(tx);
    });
    await this.reloadCustomProviders();
  }

  // ==========================================================================
  // Unified OAuth State Machine (`POST /api/oauth/state` & `GET /api/oauth/:provider`)
  // ==========================================================================

  private async buildAuthorizationUrl(params: {
    provider: string;
    stateToken: string;
    codeChallenge: string;
    nonce: string;
  }): Promise<string> {
    const oc = this.deps.optionCenter;
    const slug = params.provider.trim().toLowerCase();
    const redirectUri = this.buildRedirectUri(slug);

    if (slug === 'github') {
      if (!oc.getBool('GitHubOAuthEnabled', false)) {
        throw new ResponseError({
          statusCode: 400,
          message: 'GitHub OAuth is not enabled',
        });
      }
      const u = new URL('https://github.com/login/oauth/authorize');
      u.searchParams.set('client_id', oc.get('GitHubClientId'));
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('scope', 'read:user user:email');
      u.searchParams.set('state', params.stateToken);
      return u.toString();
    }

    if (slug === 'discord') {
      if (
        !oc.getBool('discord.enabled', false) &&
        !oc.getBool('DiscordOAuthEnabled', false)
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Discord OAuth is not enabled',
        });
      }
      const u = new URL('https://discord.com/api/oauth2/authorize');
      u.searchParams.set(
        'client_id',
        oc.get('discord.client_id').trim() || oc.get('DiscordClientId').trim(),
      );
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', 'identify email');
      u.searchParams.set('state', params.stateToken);
      return u.toString();
    }

    if (slug === 'linuxdo') {
      if (!oc.getBool('LinuxDOOAuthEnabled', false)) {
        throw new ResponseError({
          statusCode: 400,
          message: 'LinuxDO OAuth is not enabled',
        });
      }
      const u = new URL('https://connect.linux.do/oauth2/authorize');
      u.searchParams.set('client_id', oc.get('LinuxDOClientId'));
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', 'read');
      u.searchParams.set('state', params.stateToken);
      return u.toString();
    }

    if (slug === 'oidc') {
      if (
        !oc.getBool('oidc.enabled', false) &&
        !oc.getBool('OIDCEnabled', false)
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: 'OIDC authentication is not enabled',
        });
      }
      const authEp =
        oc.get('oidc.authorization_endpoint').trim() ||
        oc.get('OIDCAuthorizationEndpoint').trim() ||
        'https://oidc.example.test/authorize';
      const u = new URL(authEp);
      u.searchParams.set(
        'client_id',
        oc.get('oidc.client_id').trim() || oc.get('OIDCClientId').trim(),
      );
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', 'openid profile email');
      u.searchParams.set('state', params.stateToken);
      u.searchParams.set('nonce', params.nonce);
      u.searchParams.set('code_challenge', params.codeChallenge);
      u.searchParams.set('code_challenge_method', 'S256');
      return u.toString();
    }

    if (slug === 'telegram') {
      if (!oc.getBool('TelegramOAuthEnabled', false)) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Telegram OIDC OAuth is not enabled',
        });
      }
      const authEp =
        oc.get('TelegramAuthorizationEndpoint').trim() ||
        'https://oauth.telegram.org/auth';
      const clientId =
        oc.get('telegram.client_id').trim() ||
        oc.get('TelegramClientId').trim() ||
        oc.get('TelegramBotToken').split(':')[0] ||
        '';
      const u = new URL(authEp);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', 'openid profile');
      u.searchParams.set('state', params.stateToken);
      u.searchParams.set('nonce', params.nonce);
      u.searchParams.set('code_challenge', params.codeChallenge);
      u.searchParams.set('code_challenge_method', 'S256');
      return u.toString();
    }

    // Custom OAuth/OIDC provider lookup
    const [custom] = await this.deps.db
      .select()
      .from(customOauthProviders)
      .where(
        and(
          eq(customOauthProviders.slug, slug),
          eq(customOauthProviders.enabled, true),
        ),
      )
      .limit(1);
    if (!custom) {
      throw new ResponseError({
        statusCode: 404,
        message: `Unknown or disabled OAuth provider '${slug}'`,
      });
    }

    const u = new URL(custom.authorizationEndpoint);
    u.searchParams.set('client_id', custom.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', custom.scopes || 'openid profile email');
    u.searchParams.set('state', params.stateToken);
    u.searchParams.set('nonce', params.nonce);
    if (custom.usePkce) {
      u.searchParams.set('code_challenge', params.codeChallenge);
      u.searchParams.set('code_challenge_method', 'S256');
    }
    return u.toString();
  }

  /** `POST /api/oauth/state` (`login` / `bind` / `verify` intents, 10-minute TTL, `ROADMAP.md:345`). */
  async createOauthState(params: {
    provider: string;
    intent: OAuthFlowIntent;
    actor?: AuthenticatedActor;
    redirectPath?: string;
  }): Promise<{
    state: string;
    authorization_url: string;
    intent: OAuthFlowIntent;
    expires_in: number;
  }> {
    const slug = params.provider.trim().toLowerCase();
    const intent = params.intent;
    if (!['login', 'bind', 'verify'].includes(intent)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'OAuth intent must be login, bind, or verify',
      });
    }
    if ((intent === 'bind' || intent === 'verify') && !params.actor) {
      throw new ResponseError({
        statusCode: 401,
        message: 'Authentication required for bind or verify OAuth intent',
      });
    }
    if (params.actor?.isPat) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Browser session required to initiate OAuth ceremonies',
      });
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = computePkceS256Challenge(codeVerifier);
    const nonce = crypto.randomBytes(16).toString('base64url');
    const nowDate = new Date(this.nowSeconds() * 1000);

    // Pre-build authorization URL before inserting state so disabled/invalid providers fail fast
    const placeholderState = '__STATE_PLACEHOLDER__';
    const rawAuthUrl = await this.buildAuthorizationUrl({
      provider: slug,
      stateToken: placeholderState,
      codeChallenge,
      nonce,
    });

    const {token: stateToken} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'oauth_state',
        ttlSeconds: OAUTH_STATE_TTL_SECONDS,
        provider: slug,
        intent,
        userId: params.actor?.userId ?? 0,
        sessionId: params.actor?.sessionId ?? '',
        payload: JSON.stringify({
          code_verifier: codeVerifier,
          nonce,
          redirect_path: params.redirectPath ?? '/dashboard',
        }),
        now: nowDate,
      },
    );

    const authorizationUrl = rawAuthUrl.replace(
      encodeURIComponent(placeholderState),
      encodeURIComponent(stateToken),
    );

    return {
      state: stateToken,
      authorization_url: authorizationUrl,
      intent,
      expires_in: OAUTH_STATE_TTL_SECONDS,
    };
  }

  /** Exchanges authorization `code` using `AuthStyle` (`0` default->`1`, `1` params, `2` HTTP Basic). */
  private async exchangeOauthToken(params: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    authStyle: number;
    codeVerifier?: string;
  }): Promise<Record<string, unknown>> {
    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', params.code);
    form.set('redirect_uri', params.redirectUri);
    if (params.codeVerifier) {
      form.set('code_verifier', params.codeVerifier);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };

    if (params.authStyle === 2) {
      // `AuthStyle = 2`: RFC 6749 §2.3.1 HTTP Basic (`urlenc(client_id):urlenc(client_secret)`)
      const basicCreds = `${encodeURIComponent(params.clientId)}:${encodeURIComponent(params.clientSecret)}`;
      headers.Authorization = `Basic ${Buffer.from(basicCreds, 'utf8').toString('base64')}`;
    } else {
      // `AuthStyle = 0` (default) behaves identically to `1` (`client_id` & `client_secret` body params)
      form.set('client_id', params.clientId);
      form.set('client_secret', params.clientSecret);
    }

    const resp = await this.outboundFetch(params.tokenEndpoint, {
      method: 'POST',
      headers,
      body: form.toString(),
    });
    if (!resp.ok) {
      throw new ResponseError({
        statusCode: 400,
        message: `OAuth token exchange failed with HTTP ${resp.status}`,
      });
    }
    return (await resp.json()) as Record<string, unknown>;
  }

  /** Asserts & records single-owner external identity claim (`external_identity_claims`, `ROADMAP.md:344, 349`). */
  private async claimExternalIdentityInTx(
    tx: Parameters<Parameters<DatabaseClient['transaction']>[0]>[0],
    params: {
      providerType: 'builtin' | 'custom';
      providerKey: string;
      externalId: string;
      userId: number;
      nowSec: number;
    },
  ): Promise<void> {
    const [existing] = await tx
      .select()
      .from(externalIdentityClaims)
      .where(
        and(
          eq(externalIdentityClaims.providerType, params.providerType),
          eq(externalIdentityClaims.providerKey, params.providerKey),
          eq(externalIdentityClaims.externalId, params.externalId),
        ),
      )
      .limit(1);
    if (existing && existing.userId !== params.userId) {
      throw new ResponseError({
        statusCode: 409,
        code: 'EXTERNAL_IDENTITY_ALREADY_CLAIMED',
        message: 'This external account is already bound to another user',
      });
    }
    if (!existing) {
      await tx.insert(externalIdentityClaims).values({
        providerType: params.providerType,
        providerKey: params.providerKey,
        externalId: params.externalId,
        userId: params.userId,
        createdAt: params.nowSec,
        updatedAt: params.nowSec,
      });
    }
  }

  /**
   * `GET /api/oauth/:provider` unified callback (`ROADMAP.md:345-351`):
   * Handles `login`, `bind`, and `verify` intents across GitHub (with 2-branch legacy migration),
   * OIDC, Discord, LinuxDO (minimum trust level), Telegram (OIDC + PKCE S256 + remote JWKS + bound-only),
   * and Custom OAuth/OIDC providers (`AuthStyle`, `gjson`, 12-operator `AccessPolicy`).
   */
  async handleOauthCallback(params: {
    provider: string;
    code: string;
    state: string;
    actor?: AuthenticatedActor;
    ip: string;
    userAgent: string;
  }): Promise<OauthCallbackOutcome> {
    const slug = params.provider.trim().toLowerCase();
    const code = params.code.trim();
    const state = params.state.trim();
    if (!code || !state) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing OAuth code or state',
      });
    }

    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);

    // Atomically consume single-use 10-minute `oauth_state` flow first!
    const consumedState = await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: state,
        purpose: 'oauth_state',
        provider: slug,
      },
      async (_tx, flow) => {
        const meta = JSON.parse(flow.payload) as {
          code_verifier: string;
          nonce: string;
          redirect_path: string;
        };
        return {
          intent: flow.intent as OAuthFlowIntent,
          userId: flow.userId,
          sessionId: flow.sessionId,
          ...meta,
        };
      },
      nowDate,
    );

    if (
      (consumedState.intent === 'bind' || consumedState.intent === 'verify') &&
      (!params.actor || params.actor.userId !== consumedState.userId)
    ) {
      throw new ResponseError({
        statusCode: 403,
        message: 'OAuth callback user does not match initiating session',
      });
    }

    const redirectUri = this.buildRedirectUri(slug);
    const oc = this.deps.optionCenter;

    // Resolve external identity & profile according to provider driver
    let externalId: string;
    let extUsername: string;
    let extDisplayName: string;
    let extEmail = '';
    let githubAccessToken = '';
    let customProvider: CustomOauthProviderRow | null = null;

    if (slug === 'github') {
      const tokData = await this.exchangeOauthToken({
        tokenEndpoint: 'https://github.com/login/oauth/access_token',
        clientId: oc.get('GitHubClientId'),
        clientSecret: oc.get('GitHubClientSecret'),
        code,
        redirectUri,
        authStyle: 1,
      });
      githubAccessToken = String(tokData.access_token ?? '');
      const userResp = await this.outboundFetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${githubAccessToken}`,
          Accept: 'application/json',
        },
      });
      if (!userResp.ok) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Failed to fetch GitHub user profile',
        });
      }
      const ghProfile = (await userResp.json()) as {
        id?: number | string;
        login?: string;
        name?: string;
        email?: string;
      };
      if (ghProfile.id === undefined || ghProfile.id === null) {
        throw new ResponseError({
          statusCode: 400,
          message: 'GitHub profile missing numeric ID',
        });
      }
      externalId = String(ghProfile.id); // Permanent numeric ID (`ROADMAP.md:347`)!
      extUsername = String(ghProfile.login ?? '');
      extDisplayName = String(ghProfile.name ?? extUsername);
      extEmail = String(ghProfile.email ?? '')
        .trim()
        .toLowerCase();
    } else if (slug === 'discord') {
      const tokData = await this.exchangeOauthToken({
        tokenEndpoint: 'https://discord.com/api/oauth2/token',
        clientId:
          oc.get('discord.client_id').trim() ||
          oc.get('DiscordClientId').trim(),
        clientSecret:
          oc.get('discord.client_secret').trim() ||
          oc.get('DiscordClientSecret').trim(),
        code,
        redirectUri,
        authStyle: 1,
      });
      const userResp = await this.outboundFetch(
        'https://discord.com/api/users/@me',
        {
          headers: {
            Authorization: `Bearer ${String(tokData.access_token ?? '')}`,
            Accept: 'application/json',
          },
        },
      );
      if (!userResp.ok) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Failed to fetch Discord user profile',
        });
      }
      const profile = (await userResp.json()) as Record<string, unknown>;
      externalId = String(profile.id ?? '');
      extUsername = String(profile.username ?? '');
      extDisplayName = String(profile.global_name ?? extUsername);
      extEmail =
        profile.verified === true
          ? String(profile.email ?? '')
              .trim()
              .toLowerCase()
          : '';
    } else if (slug === 'linuxdo') {
      const tokData = await this.exchangeOauthToken({
        tokenEndpoint: 'https://connect.linux.do/oauth2/token',
        clientId: oc.get('LinuxDOClientId'),
        clientSecret: oc.get('LinuxDOClientSecret'),
        code,
        redirectUri,
        authStyle: 1,
      });
      const userResp = await this.outboundFetch(
        'https://connect.linux.do/api/user',
        {
          headers: {
            Authorization: `Bearer ${String(tokData.access_token ?? '')}`,
            Accept: 'application/json',
          },
        },
      );
      if (!userResp.ok) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Failed to fetch LinuxDO user profile',
        });
      }
      const profile = (await userResp.json()) as Record<string, unknown>;
      const trustLevel = Number(profile.trust_level ?? 0);
      const minTrust = oc.getInt('LinuxDOMinimumTrustLevel', 0);
      if (trustLevel < minTrust) {
        throw new ResponseError({
          statusCode: 403,
          code: 'LINUXDO_TRUST_LEVEL_TOO_LOW',
          message: `LinuxDO trust level (${trustLevel}) is below minimum required (${minTrust})`,
        });
      }
      externalId = String(profile.id ?? '');
      extUsername = String(profile.username ?? '');
      extDisplayName = String(profile.name ?? extUsername);
    } else if (slug === 'oidc') {
      const tokData = await this.exchangeOauthToken({
        tokenEndpoint:
          oc.get('oidc.token_endpoint').trim() ||
          oc.get('OIDCTokenEndpoint').trim() ||
          'https://oidc.example.test/token',
        clientId:
          oc.get('oidc.client_id').trim() || oc.get('OIDCClientId').trim(),
        clientSecret:
          oc.get('oidc.client_secret').trim() ||
          oc.get('OIDCClientSecret').trim(),
        code,
        redirectUri,
        authStyle: 1,
        codeVerifier: consumedState.code_verifier,
      });
      let claims: Record<string, unknown> = {};
      if (typeof tokData.id_token === 'string' && tokData.id_token) {
        claims = {...(decodeJwt(tokData.id_token) as Record<string, unknown>)};
      }
      const userinfoEp =
        oc.get('oidc.user_info_endpoint').trim() ||
        oc.get('OIDCUserInfoEndpoint').trim();
      if (userinfoEp && tokData.access_token) {
        const uiResp = await this.outboundFetch(userinfoEp, {
          headers: {
            Authorization: `Bearer ${String(tokData.access_token)}`,
            Accept: 'application/json',
          },
        });
        if (uiResp.ok) {
          claims = {
            ...claims,
            ...((await uiResp.json()) as Record<string, unknown>),
          };
        }
      }
      externalId = String(claims.sub ?? '');
      extUsername = String(claims.preferred_username ?? claims.sub ?? '');
      extDisplayName = String(claims.name ?? extUsername);
      extEmail =
        claims.email_verified !== false
          ? String(claims.email ?? '')
              .trim()
              .toLowerCase()
          : '';
    } else if (slug === 'telegram') {
      // Standard OAuth 2.0 + OIDC + PKCE S256 + Remote JWKS (`ROADMAP.md:349`)!
      const tokenEp =
        oc.get('TelegramTokenEndpoint').trim() ||
        'https://oauth.telegram.org/token';
      const jwksUri =
        oc.get('TelegramJwksUri').trim() ||
        'https://oauth.telegram.org/.well-known/jwks.json';
      const clientId =
        oc.get('telegram.client_id').trim() ||
        oc.get('TelegramClientId').trim() ||
        oc.get('TelegramBotToken').split(':')[0] ||
        '';
      const clientSecret =
        oc.get('telegram.client_secret').trim() ||
        oc.get('TelegramClientSecret').trim() ||
        oc.get('TelegramBotToken');

      const tokData = await this.exchangeOauthToken({
        tokenEndpoint: tokenEp,
        clientId,
        clientSecret,
        code,
        redirectUri,
        authStyle: 2,
        codeVerifier: consumedState.code_verifier,
      });
      const idToken = String(tokData.id_token ?? '');
      if (!idToken) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Telegram OIDC response missing id_token',
        });
      }

      const jwksResp = await this.outboundFetch(jwksUri, {
        headers: {Accept: 'application/json'},
      });
      if (!jwksResp.ok) {
        throw new ResponseError({
          statusCode: 502,
          message: 'Failed to fetch Telegram OIDC JWKS',
        });
      }
      const jwksJson = (await jwksResp.json()) as JSONWebKeySet;
      const localJwks = createLocalJWKSet(jwksJson);
      const verifiedIdToken = await jwtVerify(idToken, localJwks, {
        audience: clientId,
        currentDate: nowDate,
      });
      if (
        consumedState.nonce &&
        verifiedIdToken.payload.nonce &&
        verifiedIdToken.payload.nonce !== consumedState.nonce
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Telegram OIDC nonce mismatch',
        });
      }
      externalId = String(verifiedIdToken.payload.sub ?? '').trim();
      extUsername = String(
        verifiedIdToken.payload.preferred_username ??
          verifiedIdToken.payload.name ??
          externalId,
      );
      extDisplayName = String(verifiedIdToken.payload.name ?? extUsername);
    } else {
      // Custom OAuth/OIDC provider (`ROADMAP.md:351`)
      const [foundCustom] = await this.deps.db
        .select()
        .from(customOauthProviders)
        .where(
          and(
            eq(customOauthProviders.slug, slug),
            eq(customOauthProviders.enabled, true),
          ),
        )
        .limit(1);
      if (!foundCustom) {
        throw new ResponseError({
          statusCode: 404,
          message: `Unknown or disabled OAuth provider '${slug}'`,
        });
      }
      customProvider = foundCustom;

      const tokData = await this.exchangeOauthToken({
        tokenEndpoint: customProvider.tokenEndpoint,
        clientId: customProvider.clientId,
        clientSecret: customProvider.clientSecret,
        code,
        redirectUri,
        authStyle: customProvider.authStyle,
        ...(customProvider.usePkce
          ? {codeVerifier: consumedState.code_verifier}
          : {}),
      });

      let mergedClaims: Record<string, unknown> = {};
      if (typeof tokData.id_token === 'string' && tokData.id_token) {
        try {
          mergedClaims = {
            ...(decodeJwt(tokData.id_token) as Record<string, unknown>),
          };
        } catch {
          // Non-JWT id_token ignored if userinfo_endpoint provides claims
        }
      }
      if (customProvider.userinfoEndpoint && tokData.access_token) {
        const uiResp = await this.outboundFetch(
          customProvider.userinfoEndpoint,
          {
            headers: {
              Authorization: `Bearer ${String(tokData.access_token)}`,
              Accept: 'application/json',
            },
          },
        );
        if (!uiResp.ok) {
          throw new ResponseError({
            statusCode: 400,
            message: `Custom OAuth userinfo failed with HTTP ${uiResp.status}`,
          });
        }
        mergedClaims = {
          ...mergedClaims,
          ...((await uiResp.json()) as Record<string, unknown>),
        };
      }

      // Evaluate recursive 12-operator `AND`/`OR` `AccessPolicy` (`ROADMAP.md:351`)!
      if (customProvider.accessPolicy.trim() !== '') {
        const policyAllowed = evaluateOauthAccessPolicy(
          customProvider.accessPolicy,
          mergedClaims,
        );
        if (!policyAllowed) {
          throw new ResponseError({
            statusCode: 403,
            code: 'OAUTH_ACCESS_POLICY_DENIED',
            message:
              customProvider.accessDeniedMessage.trim() ||
              'Access denied by OAuth provider policy',
          });
        }
      }

      externalId = String(
        lookupGjsonPath(mergedClaims, customProvider.idPath) ?? '',
      ).trim();
      extUsername = String(
        lookupGjsonPath(mergedClaims, customProvider.usernamePath) ||
          externalId,
      ).trim();
      extDisplayName = String(
        lookupGjsonPath(mergedClaims, customProvider.displayNamePath) ||
          extUsername,
      ).trim();
      const rawEmail = String(
        lookupGjsonPath(mergedClaims, customProvider.emailPath) ?? '',
      )
        .trim()
        .toLowerCase();
      const emailVerifiedVal = lookupGjsonPath(
        mergedClaims,
        customProvider.emailVerifiedPath,
      );
      extEmail =
        emailVerifiedVal === false || emailVerifiedVal === 'false'
          ? ''
          : rawEmail;
    }

    if (!externalId) {
      throw new ResponseError({
        statusCode: 400,
        message: 'OAuth provider returned empty external subject ID',
      });
    }

    // --- Intent 1: `verify` (OAuth popup re-authentication for passwordless users without MFA, `ROADMAP.md:341`) ---
    if (consumedState.intent === 'verify') {
      const matchesBound = await this.verifyBoundIdentityMatchesUser({
        userId: consumedState.userId,
        slug,
        externalId,
        customProvider,
      });
      if (!matchesBound) {
        throw new ResponseError({
          statusCode: 403,
          message: 'OAuth account does not match your bound identity',
        });
      }

      const {token: ticketToken} = await createAuthFlow(
        this.deps.db,
        this.deps.sessionSecret,
        {
          purpose: 'oauth_verify_ticket',
          ttlSeconds: 180,
          provider: slug,
          userId: consumedState.userId,
          sessionId: consumedState.sessionId,
          payload: JSON.stringify({external_id: externalId}),
          now: nowDate,
        },
      );
      return {
        kind: 'verified_ticket',
        oauth_verify_token: ticketToken,
        provider: slug,
      };
    }

    // --- Intent 2: `bind` (Self-service binding to current authenticated account) ---
    if (consumedState.intent === 'bind') {
      await this.bindExternalIdentityToUser({
        userId: consumedState.userId,
        slug,
        externalId,
        extUsername,
        extEmail,
        customProvider,
      });
      return {
        kind: 'bound',
        provider: slug,
        externalId,
      };
    }

    // --- Intent 3: `login` ---
    return this.completeOauthLogin({
      slug,
      externalId,
      extUsername,
      extDisplayName,
      extEmail,
      githubAccessToken,
      customProvider,
      redirectPath: consumedState.redirect_path || '/dashboard',
      ip: params.ip,
      userAgent: params.userAgent,
    });
  }

  private async verifyBoundIdentityMatchesUser(params: {
    userId: number;
    slug: string;
    externalId: string;
    customProvider: CustomOauthProviderRow | null;
  }): Promise<boolean> {
    if (params.customProvider) {
      const [b] = await this.deps.db
        .select()
        .from(userOauthBindings)
        .where(
          and(
            eq(userOauthBindings.userId, params.userId),
            eq(userOauthBindings.providerId, params.customProvider.id),
            eq(userOauthBindings.externalId, params.externalId),
          ),
        )
        .limit(1);
      return Boolean(b);
    }

    const [u] = await this.deps.db
      .select()
      .from(users)
      .where(eq(users.id, params.userId))
      .limit(1);
    if (!u) {
      return false;
    }
    switch (params.slug) {
      case 'github':
        return u.githubId === params.externalId;
      case 'discord':
        return u.discordId === params.externalId;
      case 'linuxdo':
        return u.linuxDoId === params.externalId;
      case 'oidc':
        return u.oidcId === params.externalId;
      case 'telegram':
        return u.telegramId === params.externalId;
      default:
        return false;
    }
  }

  private async bindExternalIdentityToUser(params: {
    userId: number;
    slug: string;
    externalId: string;
    extUsername: string;
    extEmail: string;
    customProvider: CustomOauthProviderRow | null;
  }): Promise<void> {
    const nowSec = this.nowSeconds();
    let userEmail = '';

    await this.deps.db.transaction(async (tx) => {
      const [u] = await tx
        .select()
        .from(users)
        .where(and(eq(users.id, params.userId), isNull(users.deletedAt)))
        .limit(1);
      if (!u) {
        throw new ResponseError({statusCode: 404, message: 'User not found'});
      }
      userEmail = u.email;

      await this.claimExternalIdentityInTx(tx, {
        providerType: params.customProvider ? 'custom' : 'builtin',
        providerKey: params.slug,
        externalId: params.externalId,
        userId: params.userId,
        nowSec,
      });

      if (params.customProvider) {
        await tx
          .insert(userOauthBindings)
          .values({
            userId: params.userId,
            providerId: params.customProvider.id,
            externalId: params.externalId,
            externalUsername: params.extUsername.slice(0, 255),
            externalEmail: params.extEmail.slice(0, 255),
            createdAt: nowSec,
            updatedAt: nowSec,
          })
          .onConflictDoUpdate({
            target: [userOauthBindings.userId, userOauthBindings.providerId],
            set: {
              externalId: params.externalId,
              externalUsername: params.extUsername.slice(0, 255),
              externalEmail: params.extEmail.slice(0, 255),
              updatedAt: nowSec,
            },
          });
      } else {
        const colCheck =
          params.slug === 'github'
            ? eq(users.githubId, params.externalId)
            : params.slug === 'discord'
              ? eq(users.discordId, params.externalId)
              : params.slug === 'linuxdo'
                ? eq(users.linuxDoId, params.externalId)
                : params.slug === 'oidc'
                  ? eq(users.oidcId, params.externalId)
                  : eq(users.telegramId, params.externalId);
        const [conflict] = await tx
          .select({id: users.id})
          .from(users)
          .where(
            and(colCheck, ne(users.id, params.userId), isNull(users.deletedAt)),
          )
          .limit(1);
        if (conflict) {
          throw new ResponseError({
            statusCode: 409,
            code: 'EXTERNAL_IDENTITY_ALREADY_CLAIMED',
            message: 'External account is already bound to another user',
          });
        }

        const setPatch =
          params.slug === 'github'
            ? {githubId: params.externalId}
            : params.slug === 'discord'
              ? {discordId: params.externalId}
              : params.slug === 'linuxdo'
                ? {linuxDoId: params.externalId}
                : params.slug === 'oidc'
                  ? {oidcId: params.externalId}
                  : {telegramId: params.externalId};
        await tx.update(users).set(setPatch).where(eq(users.id, params.userId));
      }
    });

    await this.deps.authCache.invalidateUserCache(params.userId);
    await this.deps.mfaPasskeyService.notifyAccountSecurityChange({
      userId: params.userId,
      toEmail: userEmail,
      event: `OAuth Account Bound (${params.slug})`,
      detail: `External provider '${params.slug}' was linked to your account.`,
    });
  }

  private async completeOauthLogin(params: {
    slug: string;
    externalId: string;
    extUsername: string;
    extDisplayName: string;
    extEmail: string;
    githubAccessToken: string;
    customProvider: CustomOauthProviderRow | null;
    redirectPath: string;
    ip: string;
    userAgent: string;
  }): Promise<OauthCallbackOutcome> {
    const nowSec = this.nowSeconds();
    let user: UserRow | undefined;

    if (params.customProvider) {
      const rows = await this.deps.db
        .select({user: users})
        .from(userOauthBindings)
        .innerJoin(users, eq(userOauthBindings.userId, users.id))
        .where(
          and(
            eq(userOauthBindings.providerId, params.customProvider.id),
            eq(userOauthBindings.externalId, params.externalId),
            isNull(users.deletedAt),
          ),
        )
        .limit(1);
      user = rows[0]?.user;

      if (!user) {
        if (
          !params.customProvider.autoRegister ||
          !this.deps.optionCenter.getBool('RegisterEnabled', true)
        ) {
          throw new ResponseError({
            statusCode: 403,
            code: 'OAUTH_ACCOUNT_NOT_BOUND',
            message: 'Account is not bound and auto-registration is disabled',
          });
        }
        user = await this.autoRegisterOauthUser({
          slug: params.slug,
          externalId: params.externalId,
          extUsername: params.extUsername,
          extDisplayName: params.extDisplayName,
          extEmail: params.extEmail,
          customProvider: params.customProvider,
        });
      }
    } else if (params.slug === 'github') {
      // 1. Primary lookup by permanent numeric ID (`ROADMAP.md:347`)
      const [exactNumeric] = await this.deps.db
        .select()
        .from(users)
        .where(
          and(eq(users.githubId, params.externalId), isNull(users.deletedAt)),
        )
        .limit(1);
      user = exactNumeric;

      // 2. Two-branch Legacy Login-Name Migration (`ROADMAP.md:347`)!
      if (!user && params.extUsername && !/^\d+$/.test(params.extUsername)) {
        const [legacyUser] = await this.deps.db
          .select()
          .from(users)
          .where(
            and(
              eq(users.githubId, params.extUsername),
              isNull(users.deletedAt),
            ),
          )
          .limit(1);

        if (legacyUser) {
          const secState =
            await this.deps.mfaPasskeyService.getUserSecurityMethodsState(
              legacyUser.id,
            );

          if (secState.twoFaEnabled || secState.passkeyEnabled) {
            // Branch A: With 2FA/Passkey enabled, defer `LegacyGitHubMigration` until second factor completes!
            const challenge =
              await this.deps.mfaPasskeyService.issueSecondFactorLoginChallenge(
                {
                  user: legacyUser,
                  loginMethod: 'github',
                  legacyGitHubNumericId: params.externalId,
                },
              );
            return {kind: 'mfa_required', challenge};
          }

          // Branch B: Without MFA, call `/user/emails` and require a matching verified email!
          const legacyEmail = legacyUser.email.trim().toLowerCase();
          if (!legacyEmail || !params.githubAccessToken) {
            throw new ResponseError({
              statusCode: 403,
              code: 'GITHUB_LEGACY_EMAIL_VERIFICATION_FAILED',
              message:
                'Legacy GitHub binding requires a verified matching email address',
            });
          }
          const emailsResp = await this.outboundFetch(
            'https://api.github.com/user/emails',
            {
              headers: {
                Authorization: `Bearer ${params.githubAccessToken}`,
                Accept: 'application/json',
              },
            },
          );
          if (!emailsResp.ok) {
            throw new ResponseError({
              statusCode: 403,
              code: 'GITHUB_LEGACY_EMAIL_VERIFICATION_FAILED',
              message:
                'Unable to verify GitHub emails for legacy account migration',
            });
          }
          const emailList = (await emailsResp.json()) as Array<{
            email?: string;
            verified?: boolean;
          }>;
          const verifiedMatch =
            Array.isArray(emailList) &&
            emailList.some(
              (item) =>
                item.verified === true &&
                (item.email ?? '').trim().toLowerCase() === legacyEmail,
            );
          if (!verifiedMatch) {
            throw new ResponseError({
              statusCode: 403,
              code: 'GITHUB_LEGACY_EMAIL_VERIFICATION_FAILED',
              message:
                'GitHub verified emails do not match the legacy account email',
            });
          }

          // Verified match -> atomically rewrite `github_id` to permanent numeric ID!
          await this.deps.db.transaction(async (tx) => {
            await tx
              .update(users)
              .set({githubId: params.externalId})
              .where(eq(users.id, legacyUser.id));
            await this.claimExternalIdentityInTx(tx, {
              providerType: 'builtin',
              providerKey: 'github',
              externalId: params.externalId,
              userId: legacyUser.id,
              nowSec,
            });
          });
          user = {...legacyUser, githubId: params.externalId};
        }
      }

      if (!user) {
        if (!this.deps.optionCenter.getBool('RegisterEnabled', true)) {
          throw new ResponseError({
            statusCode: 403,
            message: 'New user registration is disabled',
          });
        }
        user = await this.autoRegisterOauthUser({
          slug: 'github',
          externalId: params.externalId,
          extUsername: params.extUsername,
          extDisplayName: params.extDisplayName,
          extEmail: params.extEmail,
          customProvider: null,
        });
      }
    } else if (params.slug === 'telegram') {
      // Telegram ONLY allows already-bound accounts (`TELEGRAM_ACCOUNT_NOT_BOUND`, NO auto-registration! `ROADMAP.md:349`)
      const [tgUser] = await this.deps.db
        .select()
        .from(users)
        .where(
          and(eq(users.telegramId, params.externalId), isNull(users.deletedAt)),
        )
        .limit(1);
      if (!tgUser) {
        throw new ResponseError({
          statusCode: 403,
          code: 'TELEGRAM_ACCOUNT_NOT_BOUND',
          message:
            'Telegram account is not bound to any existing user (auto-registration is disabled for Telegram)',
        });
      }
      user = tgUser;
    } else {
      const colPred =
        params.slug === 'discord'
          ? eq(users.discordId, params.externalId)
          : params.slug === 'linuxdo'
            ? eq(users.linuxDoId, params.externalId)
            : eq(users.oidcId, params.externalId);
      const [found] = await this.deps.db
        .select()
        .from(users)
        .where(and(colPred, isNull(users.deletedAt)))
        .limit(1);
      user = found;
      if (!user) {
        if (!this.deps.optionCenter.getBool('RegisterEnabled', true)) {
          throw new ResponseError({
            statusCode: 403,
            message: 'New user registration is disabled',
          });
        }
        user = await this.autoRegisterOauthUser({
          slug: params.slug,
          externalId: params.externalId,
          extUsername: params.extUsername,
          extDisplayName: params.extDisplayName,
          extEmail: params.extEmail,
          customProvider: null,
        });
      }
    }

    if (user.status !== 1) {
      throw new ResponseError({
        statusCode: 403,
        message: 'User account has been banned',
      });
    }

    // Check if account requires 2FA / Passkey second factor!
    const secState =
      await this.deps.mfaPasskeyService.getUserSecurityMethodsState(user.id);
    if (secState.twoFaEnabled || secState.passkeyEnabled) {
      const challenge =
        await this.deps.mfaPasskeyService.issueSecondFactorLoginChallenge({
          user,
          loginMethod: `oauth:${params.slug}`,
        });
      return {kind: 'mfa_required', challenge};
    }

    const bundle = await this.deps.authSession.createLoginSession({
      user,
      loginMethod: `oauth:${params.slug}`,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    await this.deps.auditLogService.record({
      category: 'login',
      action: `login.oauth.${params.slug}`,
      actorUserId: user.id,
      actorUsername: user.username,
      actorRole: user.role,
      targetUserId: user.id,
      authMethod: `oauth:${params.slug}`,
      sessionId: bundle.session.sid,
      status: 'success',
      statusCode: 200,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    return {
      kind: 'login_success',
      bundle,
      redirectPath: params.redirectPath,
    };
  }

  private async autoRegisterOauthUser(params: {
    slug: string;
    externalId: string;
    extUsername: string;
    extDisplayName: string;
    extEmail: string;
    customProvider: CustomOauthProviderRow | null;
  }): Promise<UserRow> {
    const nowSec = this.nowSeconds();
    const baseUsername =
      params.extUsername.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) || 'user';
    const candidateUsername = `${baseUsername}_${crypto.randomBytes(3).toString('hex')}`;
    const newUserQuota = this.deps.optionCenter.isPaymentComplianceConfirmed()
      ? Math.max(0, this.deps.optionCenter.getInt('QuotaForNewUser', 0))
      : 0;

    return this.deps.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(users)
        .values({
          username: candidateUsername,
          password: '', // Passwordless OAuth account!
          displayName: (params.extDisplayName || candidateUsername).slice(
            0,
            255,
          ),
          role: USER_ROLE.COMMON,
          status: 1,
          email: '',
          githubId: params.slug === 'github' ? params.externalId : '',
          discordId: params.slug === 'discord' ? params.externalId : '',
          linuxDoId: params.slug === 'linuxdo' ? params.externalId : '',
          oidcId: params.slug === 'oidc' ? params.externalId : '',
          quota: newUserQuota,
          createdAt: nowSec,
          authVersion: 1,
        })
        .returning();

      await this.claimExternalIdentityInTx(tx, {
        providerType: params.customProvider ? 'custom' : 'builtin',
        providerKey: params.slug,
        externalId: params.externalId,
        userId: created!.id,
        nowSec,
      });

      if (params.customProvider) {
        await tx.insert(userOauthBindings).values({
          userId: created!.id,
          providerId: params.customProvider.id,
          externalId: params.externalId,
          externalUsername: params.extUsername.slice(0, 255),
          externalEmail: params.extEmail.slice(0, 255),
          createdAt: nowSec,
          updatedAt: nowSec,
        });
      }

      return created!;
    });
  }

  // ==========================================================================
  // Separate WeChat Relay Protocol (`GET /api/oauth/wechat`, `POST /api/oauth/wechat/bind`)
  // ==========================================================================

  private async resolveWeChatExternalId(code: string): Promise<string> {
    const oc = this.deps.optionCenter;
    if (!oc.getBool('WeChatAuthEnabled', false)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'WeChat authentication is not enabled',
      });
    }
    const serverAddr = oc.get('WeChatServerAddress').trim().replace(/\/+$/, '');
    const serverToken = oc.get('WeChatServerToken').trim();
    if (!serverAddr) {
      throw new ResponseError({
        statusCode: 500,
        message: 'WeChat relay server address is not configured',
      });
    }

    const resp = await this.outboundFetch(
      `${serverAddr}/api/wechat/user?code=${encodeURIComponent(code.trim())}`,
      {
        headers: {
          Authorization: serverToken,
          Accept: 'application/json',
        },
      },
    );
    if (!resp.ok) {
      throw new ResponseError({
        statusCode: 400,
        message: 'WeChat verification code exchange failed',
      });
    }
    const body = (await resp.json()) as {
      success?: boolean;
      message?: string;
      data?: string;
    };
    const wechatId = typeof body.data === 'string' ? body.data.trim() : '';
    if (body.success === false || !wechatId) {
      throw new ResponseError({
        statusCode: 400,
        message: body.message || 'Invalid WeChat verification code',
      });
    }
    return wechatId;
  }

  async loginWithWeChat(params: {
    code: string;
    ip: string;
    userAgent: string;
  }): Promise<OauthCallbackOutcome> {
    const wechatId = await this.resolveWeChatExternalId(params.code);
    let [user] = await this.deps.db
      .select()
      .from(users)
      .where(and(eq(users.wechatId, wechatId), isNull(users.deletedAt)))
      .limit(1);

    if (!user) {
      if (!this.deps.optionCenter.getBool('RegisterEnabled', true)) {
        throw new ResponseError({
          statusCode: 403,
          message: 'New user registration is disabled',
        });
      }
      const nowSec = this.nowSeconds();
      const uname = `wx_${crypto.randomBytes(4).toString('hex')}`;
      user = await this.deps.db.transaction(async (tx) => {
        await this.claimExternalIdentityInTx(tx, {
          providerType: 'builtin',
          providerKey: 'wechat',
          externalId: wechatId,
          userId: 0, // updated immediately below
          nowSec,
        });
        const [created] = await tx
          .insert(users)
          .values({
            username: uname,
            password: '',
            displayName: uname,
            wechatId,
            role: USER_ROLE.COMMON,
            status: 1,
            createdAt: nowSec,
            authVersion: 1,
          })
          .returning();
        await tx
          .update(externalIdentityClaims)
          .set({userId: created!.id})
          .where(
            and(
              eq(externalIdentityClaims.providerType, 'builtin'),
              eq(externalIdentityClaims.providerKey, 'wechat'),
              eq(externalIdentityClaims.externalId, wechatId),
            ),
          );
        return created!;
      });
    }

    if (user.status !== 1) {
      throw new ResponseError({
        statusCode: 403,
        message: 'User account has been banned',
      });
    }

    const secState =
      await this.deps.mfaPasskeyService.getUserSecurityMethodsState(user.id);
    if (secState.twoFaEnabled || secState.passkeyEnabled) {
      const challenge =
        await this.deps.mfaPasskeyService.issueSecondFactorLoginChallenge({
          user,
          loginMethod: 'wechat',
        });
      return {kind: 'mfa_required', challenge};
    }

    const bundle = await this.deps.authSession.createLoginSession({
      user,
      loginMethod: 'wechat',
      ip: params.ip,
      userAgent: params.userAgent,
    });
    return {
      kind: 'login_success',
      bundle,
      redirectPath: '/dashboard',
    };
  }

  async bindWeChatToUser(params: {
    actor: AuthenticatedActor;
    code: string;
  }): Promise<{wechat_id: string}> {
    const wechatId = await this.resolveWeChatExternalId(params.code);
    const nowSec = this.nowSeconds();
    let userEmail = '';

    await this.deps.db.transaction(async (tx) => {
      const [conflict] = await tx
        .select({id: users.id})
        .from(users)
        .where(
          and(
            eq(users.wechatId, wechatId),
            ne(users.id, params.actor.userId),
            isNull(users.deletedAt),
          ),
        )
        .limit(1);
      if (conflict) {
        throw new ResponseError({
          statusCode: 409,
          message: 'This WeChat account is already bound to another user',
        });
      }
      await this.claimExternalIdentityInTx(tx, {
        providerType: 'builtin',
        providerKey: 'wechat',
        externalId: wechatId,
        userId: params.actor.userId,
        nowSec,
      });
      const [updated] = await tx
        .update(users)
        .set({wechatId})
        .where(eq(users.id, params.actor.userId))
        .returning({email: users.email});
      userEmail = updated?.email ?? '';
    });

    await this.deps.authCache.invalidateUserCache(params.actor.userId);
    await this.deps.mfaPasskeyService.notifyAccountSecurityChange({
      userId: params.actor.userId,
      toEmail: userEmail,
      event: 'WeChat Account Bound',
      detail: 'A WeChat account was bound to your profile.',
    });

    return {wechat_id: wechatId};
  }

  // ==========================================================================
  // Self & Admin Binding Inspection & Anti-Lockout Unbind (`ROADMAP.md:351`)
  // ==========================================================================

  async listUserBindings(targetUserId: number) {
    const [u] = await this.deps.db
      .select()
      .from(users)
      .where(and(eq(users.id, targetUserId), isNull(users.deletedAt)))
      .limit(1);
    if (!u) {
      throw new ResponseError({statusCode: 404, message: 'User not found'});
    }

    const customRows = await this.deps.db
      .select({
        binding: userOauthBindings,
        provider: customOauthProviders,
      })
      .from(userOauthBindings)
      .innerJoin(
        customOauthProviders,
        eq(userOauthBindings.providerId, customOauthProviders.id),
      )
      .where(eq(userOauthBindings.userId, targetUserId))
      .orderBy(asc(userOauthBindings.id));

    return {
      builtin: {
        email: u.email,
        github_id: u.githubId,
        discord_id: u.discordId,
        oidc_id: u.oidcId,
        linux_do_id: u.linuxDoId,
        telegram_id: u.telegramId,
        wechat_id: u.wechatId,
      },
      custom_providers: customRows.map((r) => ({
        provider_id: r.provider.id,
        slug: r.provider.slug,
        name: r.provider.name,
        enabled: r.provider.enabled,
        external_id: r.binding.externalId,
        external_username: r.binding.externalUsername,
        external_email: r.binding.externalEmail,
        created_at: r.binding.createdAt,
      })),
    };
  }

  /**
   * Counts remaining usable login methods inside a `FOR UPDATE` transaction (`ROADMAP.md:351`):
   * Self-service unbind MUST refuse removing the user's LAST usable login method!
   */
  private countRemainingUsableLoginMethods(params: {
    user: UserRow;
    hasPasskey: boolean;
    enabledCustomBindingsCount: number;
    removingCustomProvider?: boolean;
    removingBuiltinType?: string;
  }): number {
    const oc = this.deps.optionCenter;
    let count = 0;

    if (
      params.user.password.trim() !== '' &&
      oc.getBool('PasswordLoginEnabled', true)
    ) {
      count += 1;
    }
    if (params.hasPasskey) {
      count += 1;
    }
    if (
      params.user.githubId &&
      params.removingBuiltinType !== 'github' &&
      oc.getBool('GitHubOAuthEnabled', false)
    ) {
      count += 1;
    }
    if (
      params.user.discordId &&
      params.removingBuiltinType !== 'discord' &&
      oc.getBool('DiscordOAuthEnabled', false)
    ) {
      count += 1;
    }
    if (
      params.user.oidcId &&
      params.removingBuiltinType !== 'oidc' &&
      oc.getBool('OIDCEnabled', false)
    ) {
      count += 1;
    }
    if (
      params.user.linuxDoId &&
      params.removingBuiltinType !== 'linuxdo' &&
      oc.getBool('LinuxDOOAuthEnabled', false)
    ) {
      count += 1;
    }
    if (
      params.user.telegramId &&
      params.removingBuiltinType !== 'telegram' &&
      oc.getBool('TelegramOAuthEnabled', false)
    ) {
      count += 1;
    }
    if (
      params.user.wechatId &&
      params.removingBuiltinType !== 'wechat' &&
      oc.getBool('WeChatAuthEnabled', false)
    ) {
      count += 1;
    }

    const customLeft = Math.max(
      0,
      params.enabledCustomBindingsCount -
        (params.removingCustomProvider ? 1 : 0),
    );
    count += customLeft;
    return count;
  }

  /**
   * `DELETE /api/user/oauth/bindings/:provider_id` (self-service, transactional anti-lockout!)
   * & `DELETE /api/user/:id/oauth/bindings/:provider_id` (admin cleanup, skips anti-lockout!).
   */
  async unbindCustomOauthProvider(params: {
    targetUserId: number;
    providerId: number;
    enforceAntiLockout: boolean;
    actor?: AuthenticatedActor;
  }): Promise<void> {
    let userEmail = '';
    let providerSlug = '';

    await this.deps.db.transaction(async (tx) => {
      // Lock user row `FOR UPDATE` so concurrent unbind attempts cannot race into account lockout!
      await tx.execute(
        sql`SELECT id FROM users WHERE id = ${params.targetUserId} FOR UPDATE`,
      );
      const [u] = await tx
        .select()
        .from(users)
        .where(and(eq(users.id, params.targetUserId), isNull(users.deletedAt)))
        .limit(1);
      if (!u) {
        throw new ResponseError({statusCode: 404, message: 'User not found'});
      }
      userEmail = u.email;

      const [targetBind] = await tx
        .select({
          binding: userOauthBindings,
          provider: customOauthProviders,
        })
        .from(userOauthBindings)
        .innerJoin(
          customOauthProviders,
          eq(userOauthBindings.providerId, customOauthProviders.id),
        )
        .where(
          and(
            eq(userOauthBindings.userId, params.targetUserId),
            eq(userOauthBindings.providerId, params.providerId),
          ),
        )
        .limit(1);
      if (!targetBind) {
        throw new ResponseError({
          statusCode: 404,
          message: 'OAuth binding not found',
        });
      }
      providerSlug = targetBind.provider.slug;

      if (params.enforceAntiLockout) {
        const [[pkRow], enabledCustomRows] = await Promise.all([
          tx
            .select({id: passkeyCredentials.id})
            .from(passkeyCredentials)
            .where(eq(passkeyCredentials.userId, params.targetUserId))
            .limit(1),
          tx
            .select({count: sql<number>`count(*)::int`})
            .from(userOauthBindings)
            .innerJoin(
              customOauthProviders,
              eq(userOauthBindings.providerId, customOauthProviders.id),
            )
            .where(
              and(
                eq(userOauthBindings.userId, params.targetUserId),
                eq(customOauthProviders.enabled, true),
              ),
            ),
        ]);

        const remaining = this.countRemainingUsableLoginMethods({
          user: u,
          hasPasskey: Boolean(pkRow),
          enabledCustomBindingsCount: Number(enabledCustomRows[0]?.count ?? 0),
          removingCustomProvider: targetBind.provider.enabled,
        });
        if (remaining < 1) {
          throw new ResponseError({
            statusCode: 400,
            code: 'OAUTH_UNBIND_LAST_LOGIN_METHOD',
            message:
              'Cannot unbind your last usable login method; set a password or enroll a passkey first',
          });
        }
      }

      await tx
        .delete(userOauthBindings)
        .where(eq(userOauthBindings.id, targetBind.binding.id));
      await tx
        .delete(externalIdentityClaims)
        .where(
          and(
            eq(externalIdentityClaims.providerType, 'custom'),
            eq(externalIdentityClaims.providerKey, targetBind.provider.slug),
            eq(
              externalIdentityClaims.externalId,
              targetBind.binding.externalId,
            ),
          ),
        );
    });

    await this.deps.authCache.invalidateUserCache(params.targetUserId);
    await this.deps.mfaPasskeyService.notifyAccountSecurityChange({
      userId: params.targetUserId,
      toEmail: userEmail,
      event: `OAuth Provider Unbound (${providerSlug})`,
      detail: `External provider '${providerSlug}' was unlinked from your account.`,
    });
  }

  /**
   * `DELETE /api/user/:id/bindings/:binding_type` (admin cleanup, skips anti-lockout)
   * & self built-in unbind (`enforceAntiLockout = true`).
   */
  async unbindBuiltinIdentity(params: {
    targetUserId: number;
    bindingType: string;
    enforceAntiLockout: boolean;
    actorRole?: number;
  }): Promise<void> {
    const bt = params.bindingType.trim().toLowerCase();
    const validTypes = [
      'email',
      'github',
      'discord',
      'oidc',
      'linuxdo',
      'telegram',
      'wechat',
    ];
    if (!validTypes.includes(bt)) {
      throw new ResponseError({
        statusCode: 400,
        message: `Unsupported binding type '${params.bindingType}'`,
      });
    }

    let oldEmailForNotice = '';
    await this.deps.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM users WHERE id = ${params.targetUserId} FOR UPDATE`,
      );
      const [u] = await tx
        .select()
        .from(users)
        .where(and(eq(users.id, params.targetUserId), isNull(users.deletedAt)))
        .limit(1);
      if (!u) {
        throw new ResponseError({statusCode: 404, message: 'User not found'});
      }
      if (
        params.actorRole !== undefined &&
        params.actorRole <= u.role &&
        params.actorRole < USER_ROLE.ROOT
      ) {
        throw new ResponseError({
          statusCode: 403,
          message:
            'Insufficient role dominance to unbind identity on target user',
        });
      }
      oldEmailForNotice = u.email;

      if (params.enforceAntiLockout && bt !== 'email') {
        const [[pkRow], enabledCustomRows] = await Promise.all([
          tx
            .select({id: passkeyCredentials.id})
            .from(passkeyCredentials)
            .where(eq(passkeyCredentials.userId, params.targetUserId))
            .limit(1),
          tx
            .select({count: sql<number>`count(*)::int`})
            .from(userOauthBindings)
            .innerJoin(
              customOauthProviders,
              eq(userOauthBindings.providerId, customOauthProviders.id),
            )
            .where(
              and(
                eq(userOauthBindings.userId, params.targetUserId),
                eq(customOauthProviders.enabled, true),
              ),
            ),
        ]);

        const remaining = this.countRemainingUsableLoginMethods({
          user: u,
          hasPasskey: Boolean(pkRow),
          enabledCustomBindingsCount: Number(enabledCustomRows[0]?.count ?? 0),
          removingBuiltinType: bt,
        });
        if (remaining < 1) {
          throw new ResponseError({
            statusCode: 400,
            code: 'OAUTH_UNBIND_LAST_LOGIN_METHOD',
            message: 'Cannot unbind your last usable login method',
          });
        }
      }

      const prevExtId =
        bt === 'github'
          ? u.githubId
          : bt === 'discord'
            ? u.discordId
            : bt === 'oidc'
              ? u.oidcId
              : bt === 'linuxdo'
                ? u.linuxDoId
                : bt === 'telegram'
                  ? u.telegramId
                  : bt === 'wechat'
                    ? u.wechatId
                    : '';

      const patch =
        bt === 'email'
          ? {email: ''}
          : bt === 'github'
            ? {githubId: ''}
            : bt === 'discord'
              ? {discordId: ''}
              : bt === 'oidc'
                ? {oidcId: ''}
                : bt === 'linuxdo'
                  ? {linuxDoId: ''}
                  : bt === 'telegram'
                    ? {telegramId: ''}
                    : {wechatId: ''};

      await tx
        .update(users)
        .set(patch)
        .where(eq(users.id, params.targetUserId));

      if (prevExtId && bt !== 'email') {
        await tx
          .delete(externalIdentityClaims)
          .where(
            and(
              eq(externalIdentityClaims.providerType, 'builtin'),
              eq(externalIdentityClaims.providerKey, bt),
              eq(externalIdentityClaims.externalId, prevExtId),
            ),
          );
      }
    });

    await this.deps.authCache.invalidateUserCache(params.targetUserId);
    await this.deps.mfaPasskeyService.notifyAccountSecurityChange({
      userId: params.targetUserId,
      toEmail: oldEmailForNotice,
      event: `Account Binding Removed (${bt})`,
      detail: `Binding '${bt}' was removed from your account.`,
    });
  }
}
