import * as crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import {and, eq, isNull, ne, sql} from 'drizzle-orm';
import {SignJWT, errors as joseErrors, jwtVerify} from 'jose';

import {USER_ROLE} from '../../../api/enums/user_role.js';
import type {
  DatabaseClient,
  DatabaseTransaction,
} from '../../../framework/database/postgresql.js';
import {
  isValidAccountEmail,
  type EmailService,
} from '../../../framework/messaging/email_service.js';
import {
  INTERNAL_JWT_AUDIENCE,
  INTERNAL_JWT_ISSUER,
  type AuthenticatedActor,
  deriveAuthSigningKey,
} from '../../../framework/security/auth_middleware.js';
import {verifyAccountPassword} from '../../../framework/security/passwords.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {options} from '../../system_service/domain/option.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {
  passkeyCredentials,
  twoFaBackupCodes,
  twoFas,
  type PasskeyCredentialRow,
  type TwoFaRow,
} from '../domain/security_mfa.js';
import {accounts, users, type UserRow} from '../domain/user.js';
import {selectUsers, userLevel} from '../repository/user_repository.js';
import {userSessions} from '../domain/user_session.js';
import {
  AuthFlowConsumeError,
  consumeAuthFlowWithAction,
  createAuthFlow,
  hashAuthFlowToken,
} from '../repository/auth_flow_repository.js';
import {authFlows} from '../domain/auth_flow.js';
import type {AuditLogService} from './audit_log_service.js';
import type {AuthCacheManager} from './auth_cache_service.js';
import type {
  AuthSessionService,
  IssuedAuthBundle,
} from './auth_session_service.js';
import type {AuthzAndPatService} from './authz_pat_service.js';

// ============================================================================
// Constants & Exact 22 Security Verification Scopes (`ROADMAP.md:338-342`)
// ============================================================================

/** 5-minute `auth_flows` ceremony TTL (`300s`). */
export const MFA_FLOW_TTL_SECONDS = 300;

/** 2-minute WebAuthn challenge timeout (`120_000ms`, `ROADMAP.md:339`). */
export const WEBAUTHN_TIMEOUT_MS = 120_000;

/** 1-minute single-use `X-Security-Proof` JWT & `auth_flows` TTL (`60s`, `ROADMAP.md:341`). */
export const SECURITY_PROOF_TTL_SECONDS = 60;

/** 300-second TOTP lockout after 5 consecutive failures (`ROADMAP.md:338`). */
export const TOTP_LOCKOUT_SECONDS = 300;
export const TOTP_MAX_FAILED_ATTEMPTS = 5;

/** 10-minute authenticated email bind/change flow TTL (`600s`, `ROADMAP.md:342`). */
export const EMAIL_BIND_FLOW_TTL_SECONDS = 600;
export const EMAIL_BIND_RESEND_INTERVAL_SECONDS = 60;
export const EMAIL_BIND_MAX_ATTEMPTS = 5;

/**
 * Exact **22 security verification scope constants** (`ROADMAP.md:341`):
 * 21 `X-Security-Proof` step-up scopes + `auth.login` (login challenge policy only).
 */
export const SECURITY_VERIFICATION_SCOPES = {
  AUTH_LOGIN: 'auth.login',

  // 4 MFA-only scopes (accept ONLY 2FA or passkey — NEVER password or OAuth!)
  CHANNEL_KEY_READ: 'channel.key.read',
  PASSKEY_DELETE: 'passkey.delete',
  TWO_FA_DISABLE: '2fa.disable',
  TWO_FA_BACKUP_CODES_REGENERATE: '2fa.backup_codes.regenerate',

  // 17 scopes accepting 2FA/passkey, or falling back to password (or OAuth verify for passwordless users without MFA)
  TWO_FA_SETUP: '2fa.setup',
  PASSKEY_REGISTER: 'passkey.register',
  PASSKEY_DOMAINS_UPDATE: 'passkey.domains.update',
  ACCOUNT_PASSWORD_SET: 'account.password.set',
  ACCOUNT_PASSWORD_CHANGE: 'account.password.change',
  ACCOUNT_BINDING_BIND: 'account.binding.bind',
  ACCOUNT_BINDING_UNBIND: 'account.binding.unbind',
  ACCOUNT_DELETE: 'account.delete',
  ACCESS_TOKEN_CREATE: 'access_token.create',
  ACCESS_TOKEN_UPDATE: 'access_token.update',
  ACCESS_TOKEN_DELETE: 'access_token.delete',
  TOKEN_KEY_READ: 'token.key.read',
  USER_MANAGE_ROLE: 'user.manage.role',
  USER_TWO_FA_RESET: 'user.2fa.reset',
  USER_PASSKEY_RESET: 'user.passkey.reset',
  USER_BINDING_UNBIND: 'user.binding.unbind',
  USER_DELETE: 'user.delete',
} as const;

export type SecurityVerificationScope =
  (typeof SECURITY_VERIFICATION_SCOPES)[keyof typeof SECURITY_VERIFICATION_SCOPES];

export const ALL_SECURITY_VERIFICATION_SCOPES = Object.values(
  SECURITY_VERIFICATION_SCOPES,
) as readonly SecurityVerificationScope[];

/** 4 scopes that strictly require 2FA or an enrolled passkey (`ROADMAP.md:341`). */
export const MFA_ONLY_SCOPES = new Set<string>([
  SECURITY_VERIFICATION_SCOPES.CHANNEL_KEY_READ,
  SECURITY_VERIFICATION_SCOPES.PASSKEY_DELETE,
  SECURITY_VERIFICATION_SCOPES.TWO_FA_DISABLE,
  SECURITY_VERIFICATION_SCOPES.TWO_FA_BACKUP_CODES_REGENERATE,
]);

/** Scopes that are NEVER issued to a PAT (`ROADMAP.md:341`). */
export const PAT_FORBIDDEN_PROOF_SCOPES = new Set<string>([
  SECURITY_VERIFICATION_SCOPES.AUTH_LOGIN,
  SECURITY_VERIFICATION_SCOPES.ACCESS_TOKEN_CREATE,
  SECURITY_VERIFICATION_SCOPES.ACCESS_TOKEN_UPDATE,
  SECURITY_VERIFICATION_SCOPES.ACCESS_TOKEN_DELETE,
]);

/** Maps step-up scopes to the PAT token scope that a PAT must hold to request a proof (`ROADMAP.md:341`). */
export function requiredPatScopeForStepUp(scope: string): string | null {
  if (PAT_FORBIDDEN_PROOF_SCOPES.has(scope)) {
    return null;
  }
  switch (scope) {
    case SECURITY_VERIFICATION_SCOPES.CHANNEL_KEY_READ:
      return 'channel:secret_view';
    case SECURITY_VERIFICATION_SCOPES.TOKEN_KEY_READ:
      return 'token:secret_view';
    case SECURITY_VERIFICATION_SCOPES.PASSKEY_DOMAINS_UPDATE:
      return 'system_option:write';
    case SECURITY_VERIFICATION_SCOPES.USER_MANAGE_ROLE:
    case SECURITY_VERIFICATION_SCOPES.USER_TWO_FA_RESET:
    case SECURITY_VERIFICATION_SCOPES.USER_PASSKEY_RESET:
    case SECURITY_VERIFICATION_SCOPES.USER_BINDING_UNBIND:
    case SECURITY_VERIFICATION_SCOPES.USER_DELETE:
      return 'user:write';
    default:
      return 'account_security:write';
  }
}

export type SecurityProofMethod =
  'totp' | 'backup_code' | 'passkey' | 'password' | 'oauth';

// ============================================================================
// Base32 + RFC 6238 SHA-1 TOTP + AES-256-GCM Secret Storage
// ============================================================================

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i += 1) {
    value = (value << 8) | buf[i]!;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/=+$/, '').replace(/[\s-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) {
      throw new Error('Invalid Base32 character');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Computes RFC 6238 6-digit SHA-1 TOTP code for a 30-second time step. */
export function generateTotpCodeForStep(
  base32Secret: string,
  step: number,
): string {
  const key = decodeBase32(base32Secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const otp = binary % 1_000_000;
  return String(otp).padStart(6, '0');
}

/** Generates the current 6-digit SHA-1 TOTP code (`period = 30s`). */
export function generateTotpCode(
  base32Secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  return generateTotpCodeForStep(base32Secret, Math.floor(nowSeconds / 30));
}

/** Verifies a 6-digit TOTP code across `[step - 1, step, step + 1]` and rejects replay of `<= lastUsedStep`. */
export function verifyTotpCode(params: {
  base32Secret: string;
  code: string;
  nowSeconds: number;
  lastUsedStep: number;
}): {valid: boolean; matchedStep: number} {
  const clean = params.code.trim();
  if (!/^\d{6}$/.test(clean)) {
    return {valid: false, matchedStep: -1};
  }
  const currentStep = Math.floor(params.nowSeconds / 30);
  for (const delta of [0, -1, 1]) {
    const candidateStep = currentStep + delta;
    if (candidateStep <= params.lastUsedStep) {
      continue;
    }
    const expected = generateTotpCodeForStep(
      params.base32Secret,
      candidateStep,
    );
    if (
      crypto.timingSafeEqual(
        Buffer.from(clean, 'utf8'),
        Buffer.from(expected, 'utf8'),
      )
    ) {
      return {valid: true, matchedStep: candidateStep};
    }
  }
  return {valid: false, matchedStep: -1};
}

function deriveTotpAesKey(cryptoSecret: string): Buffer {
  return crypto
    .createHmac('sha256', cryptoSecret)
    .update('openrouter/totp-secret-aes-gcm/v1')
    .digest();
}

export function encryptTotpSecret(
  cryptoSecret: string,
  plaintextBase32: string,
): string {
  const key = deriveTotpAesKey(cryptoSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([
    cipher.update(plaintextBase32, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

export function decryptTotpSecret(
  cryptoSecret: string,
  encrypted: string,
): string {
  const parts = encrypted.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Malformed encrypted TOTP secret');
  }
  const key = deriveTotpAesKey(cryptoSecret);
  const iv = Buffer.from(parts[1]!, 'base64url');
  const tag = Buffer.from(parts[2]!, 'base64url');
  const ct = Buffer.from(parts[3]!, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString(
    'utf8',
  );
}

function computeTotpSecretHmac(
  sessionSecret: string,
  plaintextBase32: string,
): string {
  return crypto
    .createHmac('sha256', `totp-setup-hash-v1:${sessionSecret}`)
    .update(plaintextBase32, 'utf8')
    .digest('hex');
}

const BACKUP_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateFourBackupCodes(): string[] {
  const codes: string[] = [];
  for (let c = 0; c < 4; c += 1) {
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let i = 0; i < 8; i += 1) {
      raw += BACKUP_CODE_CHARS[bytes[i]! % BACKUP_CODE_CHARS.length]!;
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

function normalizeBackupCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]/g, '');
}

/** Computes canonical SHA-256 context hash binding step-up proofs to exact target parameters (`ROADMAP.md:341`). */
export function computeSecurityContextHash(
  context: Record<string, unknown> | undefined | null,
): string {
  if (!context || typeof context !== 'object') {
    return crypto.createHash('sha256').update('{}', 'utf8').digest('hex');
  }
  const canonicalize = (val: unknown): unknown => {
    if (val === undefined) {
      return null;
    }
    if (Array.isArray(val)) {
      return val.map(canonicalize);
    }
    if (val && typeof val === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        const v = (val as Record<string, unknown>)[k];
        if (v !== undefined) {
          sorted[k] = canonicalize(v);
        }
      }
      return sorted;
    }
    return val;
  };
  const json = JSON.stringify(canonicalize(context));
  return crypto.createHash('sha256').update(json, 'utf8').digest('hex');
}

// ============================================================================
// Minimal Standards-Compliant WebAuthn CBOR / COSE / AuthenticatorData Parser
// ============================================================================

interface CborDecodeResult {
  value: unknown;
  offset: number;
}

function decodeCborItem(buf: Buffer, startOffset: number): CborDecodeResult {
  if (startOffset >= buf.length) {
    throw new Error('Unexpected end of CBOR buffer');
  }
  const initial = buf[startOffset]!;
  const major = initial >>> 5;
  const addl = initial & 0x1f;
  let offset = startOffset + 1;

  const readUint = (): number => {
    if (addl < 24) {
      return addl;
    }
    if (addl === 24) {
      const v = buf.readUInt8(offset);
      offset += 1;
      return v;
    }
    if (addl === 25) {
      const v = buf.readUInt16BE(offset);
      offset += 2;
      return v;
    }
    if (addl === 26) {
      const v = buf.readUInt32BE(offset);
      offset += 4;
      return v;
    }
    if (addl === 27) {
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      return Number(big);
    }
    throw new Error(`Unsupported CBOR length info: ${addl}`);
  };

  if (major === 0) {
    return {value: readUint(), offset};
  }
  if (major === 1) {
    return {value: -1 - readUint(), offset};
  }
  if (major === 2) {
    const len = readUint();
    const slice = buf.subarray(offset, offset + len);
    return {value: Buffer.from(slice), offset: offset + len};
  }
  if (major === 3) {
    const len = readUint();
    const str = buf.subarray(offset, offset + len).toString('utf8');
    return {value: str, offset: offset + len};
  }
  if (major === 4) {
    const len = readUint();
    const arr: unknown[] = [];
    let cur = offset;
    for (let i = 0; i < len; i += 1) {
      const item = decodeCborItem(buf, cur);
      arr.push(item.value);
      cur = item.offset;
    }
    return {value: arr, offset: cur};
  }
  if (major === 5) {
    const len = readUint();
    const map = new Map<unknown, unknown>();
    let cur = offset;
    for (let i = 0; i < len; i += 1) {
      const k = decodeCborItem(buf, cur);
      const v = decodeCborItem(buf, k.offset);
      map.set(k.value, v.value);
      cur = v.offset;
    }
    return {value: map, offset: cur};
  }
  if (major === 7) {
    if (addl === 20) return {value: false, offset};
    if (addl === 21) return {value: true, offset};
    if (addl === 22) return {value: null, offset};
  }
  throw new Error(`Unsupported CBOR major type ${major}`);
}

/** Converts a COSE_Key Map (ES256 `-7` or RS256 `-257`) into a Node `crypto` PEM SPKI public key. */
export function cosePublicKeyToSpkiPem(coseBytes: Buffer): {
  pem: string;
  algorithm: number;
} {
  const decoded = decodeCborItem(coseBytes, 0).value;
  if (!(decoded instanceof Map)) {
    throw new Error('COSE public key must be a CBOR map');
  }
  const kty = Number(decoded.get(1));
  const alg = Number(decoded.get(3));

  if (kty === 2 && alg === -7) {
    // EC2 P-256 (`crv = 1`)
    const x = decoded.get(-2);
    const y = decoded.get(-3);
    if (
      !Buffer.isBuffer(x) ||
      !Buffer.isBuffer(y) ||
      x.length !== 32 ||
      y.length !== 32
    ) {
      throw new Error('Invalid EC2 P-256 COSE coordinates');
    }
    const pubKey = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: x.toString('base64url'),
        y: y.toString('base64url'),
      },
      format: 'jwk',
    });
    return {
      pem: pubKey.export({type: 'spki', format: 'pem'}).toString(),
      algorithm: -7,
    };
  }

  if (kty === 3 && alg === -257) {
    // RSA RS256
    const n = decoded.get(-1);
    const e = decoded.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error('Invalid RSA COSE modulus/exponent');
    }
    const pubKey = crypto.createPublicKey({
      key: {
        kty: 'RSA',
        n: n.toString('base64url'),
        e: e.toString('base64url'),
      },
      format: 'jwk',
    });
    return {
      pem: pubKey.export({type: 'spki', format: 'pem'}).toString(),
      algorithm: -257,
    };
  }

  throw new Error(`Unsupported COSE key type/algorithm (${kty}/${alg})`);
}

interface ParsedAuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backupState: boolean;
  signCount: number;
  aaguid?: string;
  credentialId?: string;
  publicKeyPem?: string;
  algorithm?: number;
}

export function parseAuthenticatorData(
  authData: Buffer,
  expectAttestedCredential: boolean,
): ParsedAuthenticatorData {
  if (authData.length < 37) {
    throw new Error('authenticatorData is shorter than 37 bytes');
  }
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32]!;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const backupEligible = (flags & 0x08) !== 0;
  const backupState = (flags & 0x10) !== 0;
  const hasAttestedCred = (flags & 0x40) !== 0;
  const signCount = authData.readUInt32BE(33);

  if (!expectAttestedCredential) {
    return {
      rpIdHash,
      flags,
      userPresent,
      userVerified,
      backupEligible,
      backupState,
      signCount,
    };
  }

  if (!hasAttestedCred || authData.length < 55) {
    throw new Error('Attested credential data missing in authenticatorData');
  }
  const aaguidHex = authData.subarray(37, 53).toString('hex');
  const aaguid = `${aaguidHex.slice(0, 8)}-${aaguidHex.slice(8, 12)}-${aaguidHex.slice(12, 16)}-${aaguidHex.slice(16, 20)}-${aaguidHex.slice(20)}`;
  const credIdLen = authData.readUInt16BE(53);
  if (authData.length < 55 + credIdLen) {
    throw new Error('Truncated credentialId in authenticatorData');
  }
  const credIdBuf = authData.subarray(55, 55 + credIdLen);
  const coseKeySlice = authData.subarray(55 + credIdLen);

  let publicKeyPem: string;
  let algorithm = -7;
  // Support both standard CBOR COSE_Key AND direct SPKI PEM/DER fallback for test harnesses
  if (coseKeySlice.toString('utf8').startsWith('-----BEGIN PUBLIC KEY-----')) {
    publicKeyPem = coseKeySlice.toString('utf8');
  } else {
    const converted = cosePublicKeyToSpkiPem(coseKeySlice);
    publicKeyPem = converted.pem;
    algorithm = converted.algorithm;
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    backupEligible,
    backupState,
    signCount,
    aaguid,
    credentialId: credIdBuf.toString('base64url'),
    publicKeyPem,
    algorithm,
  };
}

class SimpleMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.tail;
    this.tail = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface EffectivePasskeyDomainConfig {
  readonly serverAddress: string;
  readonly rpId: string;
  readonly legacyRpIds: string[];
  readonly origins: string[];
  readonly originsImplicit: boolean;
}

function parseJsonStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) {
        return [
          ...new Set(
            arr
              .filter((x): x is string => typeof x === 'string')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ];
      }
    } catch {
      // Fall through
    }
  }
  return [
    ...new Set(
      trimmed
        .split(/[\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function deriveRpIdFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return 'localhost';
  }
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return 'localhost';
  }
}

function deriveOriginFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return 'http://localhost';
  }
  try {
    return new URL(trimmed).origin;
  } catch {
    return 'http://localhost';
  }
}

export interface VerifiedSecurityProofClaims {
  readonly userId: number;
  readonly sessionId: string;
  readonly uv: number;
  readonly sv: number;
  readonly method: SecurityProofMethod;
  readonly scope: SecurityVerificationScope;
  readonly contextHash: string;
  readonly jti: string;
}

/**
 * Phase 8 MFA (TOTP 2FA + single-use backup codes), WebAuthn/Passkeys, Multi-RPID domain lock,
 * Unified `X-Security-Proof` step-up, Authenticated Email Binding/Change, and `NotifyAccountSecurityChange`
 * (`ROADMAP.md:336-342`).
 */
export class MfaPasskeyVerifyService {
  private readonly nowSeconds: () => number;
  /** Process-wide mutex locked BEFORE DB `FOR UPDATE` on the 4 passkey domain options (`ROADMAP.md:340`). */
  private readonly passkeyOptionMutex = new SimpleMutex();

  constructor(
    private readonly deps: {
      db: DatabaseClient;
      optionCenter: OptionCenter;
      authCache: AuthCacheManager;
      authSession: AuthSessionService;
      authzPatService: AuthzAndPatService;
      auditLogService: AuditLogService;
      emailService?: EmailService;
      sessionSecret: string;
      cryptoSecret: string;
      bcryptRounds?: number;
      nowSeconds?: () => number;
      onSecurityEmailNotice?: (notice: {
        userId: number;
        toEmail: string;
        event: string;
        detail: string;
      }) => void;
    },
  ) {
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private get bcryptRounds(): number {
    return this.deps.bcryptRounds ?? 6;
  }

  /**
   * `NotifyAccountSecurityChange` (`ROADMAP.md:342, 351`):
   * Dispatches a security change notification email (and invokes `onSecurityEmailNotice` test hook).
   */
  async notifyAccountSecurityChange(params: {
    userId: number;
    toEmail: string;
    event: string;
    detail: string;
  }): Promise<void> {
    const email = params.toEmail.trim();
    if (!email) {
      return;
    }
    this.deps.onSecurityEmailNotice?.({
      userId: params.userId,
      toEmail: email,
      event: params.event,
      detail: params.detail,
    });
    if (!this.deps.emailService) {
      return;
    }
    try {
      const systemName = this.deps.optionCenter.getSystemName();
      await this.deps.emailService.sendEmail({
        to: email,
        subject: `[${systemName}] Security Alert: ${params.event}`,
        html: `<p>Your account security configuration changed: <strong>${params.event}</strong>.</p><p>${params.detail}</p>`,
      });
    } catch {
      // Non-fatal notification delivery error
    }
  }

  /**
   * Bumps `accounts.auth_version` and revokes browser sessions according to caller type (`ROADMAP.md:341`):
   * - If called from a PAT (`isPat = true`): revokes ALL browser sessions while keeping the current PAT!
   * - If called from a browser session with `keepCurrentSessionId`: revokes all OTHER browser sessions.
   */
  async applySecurityVersionBumpInTx(
    tx: DatabaseTransaction,
    params: {
      userId: number;
      actor?: AuthenticatedActor;
      reason: string;
    },
  ): Promise<number> {
    const nextUv =
      await this.deps.authCache.incrementUserAuthVersionWithFenceInTx(
        tx,
        params.userId,
      );
    return nextUv;
  }

  /** Finalizes browser session rotation or full session revocation after a security change commits (`ROADMAP.md:341`). */
  private async finalizePostSecurityChangeSessions(params: {
    userId: number;
    actor?: AuthenticatedActor;
    nextUv: number;
    reason: string;
  }): Promise<{accessToken: string; accessExpiresAt: number} | null> {
    await this.deps.authCache.invalidateUserCache(params.userId);
    if (!params.actor || params.actor.isPat || !params.actor.sessionId) {
      await this.deps.authSession.revokeAllSessions(
        params.userId,
        params.reason,
      );
      return null;
    }
    const rotated =
      await this.deps.authSession.advanceCurrentSessionToUserVersion({
        userId: params.userId,
        sid: params.actor.sessionId,
        newUserAuthVersion: params.nextUv,
        reason: params.reason,
      });
    return {
      accessToken: rotated.accessToken,
      accessExpiresAt: rotated.accessExpiresAt,
    };
  }

  // ==========================================================================
  // Helpers: User MFA Status Inspection
  // ==========================================================================

  async getUserSecurityMethodsState(userId: number): Promise<{
    user: UserRow;
    hasPassword: boolean;
    twoFaEnabled: boolean;
    twoFaRow: TwoFaRow | null;
    unusedBackupCodesCount: number;
    passkeyEnabled: boolean;
    passkeyRow: PasskeyCredentialRow | null;
    hasOauthFactor: boolean;
  }> {
    const [user] = await selectUsers(this.deps.db)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    if (!user) {
      throw new ResponseError({statusCode: 404, message: 'User not found'});
    }

    const [[twoFaRow], [passkeyRow], backupCountRows, customBindCountRows] =
      await Promise.all([
        this.deps.db
          .select()
          .from(twoFas)
          .where(eq(twoFas.userId, userId))
          .limit(1),
        this.deps.db
          .select()
          .from(passkeyCredentials)
          .where(eq(passkeyCredentials.userId, userId))
          .limit(1),
        this.deps.db
          .select({count: sql<number>`count(*)::int`})
          .from(twoFaBackupCodes)
          .where(
            and(
              eq(twoFaBackupCodes.userId, userId),
              isNull(twoFaBackupCodes.usedAt),
            ),
          ),
        this.deps.db.execute(
          sql`SELECT count(*)::int AS count FROM user_oauth_bindings WHERE user_id = ${userId}`,
        ),
      ]);

    const rawBindRows = Array.isArray(customBindCountRows)
      ? customBindCountRows
      : ((customBindCountRows as {rows?: Array<{count?: number}>}).rows ?? []);
    const customOauthCount = Number(
      (rawBindRows[0] as {count?: number} | undefined)?.count ?? 0,
    );

    const hasBuiltinOauth = Boolean(
      user.githubId ||
      user.discordId ||
      user.oidcId ||
      user.linuxDoId ||
      user.telegramId ||
      user.wechatId,
    );

    return {
      user,
      hasPassword: user.password.trim() !== '',
      twoFaEnabled: Boolean(twoFaRow?.isEnabled),
      twoFaRow: twoFaRow ?? null,
      unusedBackupCodesCount: Number(backupCountRows[0]?.count ?? 0),
      passkeyEnabled: Boolean(passkeyRow),
      passkeyRow: passkeyRow ?? null,
      hasOauthFactor: hasBuiltinOauth || customOauthCount > 0,
    };
  }

  /**
   * Computes allowed verification methods for `(actor, scope)` (`GET /api/verify/methods`, `ROADMAP.md:341`).
   */
  async getAllowedVerifyMethods(params: {
    actor: AuthenticatedActor;
    scope: string;
  }): Promise<{
    scope: SecurityVerificationScope;
    methods: SecurityProofMethod[];
    mfa_required: boolean;
  }> {
    const scope = params.scope.trim() as SecurityVerificationScope;
    if (
      !ALL_SECURITY_VERIFICATION_SCOPES.includes(scope) ||
      scope === SECURITY_VERIFICATION_SCOPES.AUTH_LOGIN
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: `Unsupported verification scope '${params.scope}'`,
      });
    }

    if (
      scope === SECURITY_VERIFICATION_SCOPES.CHANNEL_KEY_READ &&
      params.actor.role < USER_ROLE.ROOT
    ) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Scope channel.key.read is restricted to root',
      });
    }

    // PAT step-up rules (`ROADMAP.md:341`)
    if (params.actor.isPat) {
      const reqPatScope = requiredPatScopeForStepUp(scope);
      if (!reqPatScope) {
        throw new ResponseError({
          statusCode: 403,
          message: `Personal access tokens cannot obtain step-up proofs for '${scope}'`,
        });
      }
      const [resName, actName] = reqPatScope.split(':');
      const holdsScope = await this.deps.authzPatService.actorHasPermission(
        params.actor,
        resName!,
        actName!,
      );
      if (!holdsScope) {
        throw new ResponseError({
          statusCode: 403,
          message: `Personal access token must hold '${reqPatScope}' for '${scope}' step-up`,
        });
      }
    }

    const state = await this.getUserSecurityMethodsState(params.actor.userId);
    const methods: SecurityProofMethod[] = [];
    const mfaOnly = MFA_ONLY_SCOPES.has(scope);

    if (state.twoFaEnabled) {
      methods.push('totp');
      // `2fa.backup_codes.regenerate` accepts ONLY 6-digit TOTP (NEVER a backup code) or passkey (`ROADMAP.md:341`)!
      if (
        scope !== SECURITY_VERIFICATION_SCOPES.TWO_FA_BACKUP_CODES_REGENERATE &&
        state.unusedBackupCodesCount > 0
      ) {
        methods.push('backup_code');
      }
    }
    if (state.passkeyEnabled) {
      methods.push('passkey');
    }

    if (!mfaOnly) {
      if (state.hasPassword) {
        methods.push('password');
      } else if (
        !state.twoFaEnabled &&
        !state.passkeyEnabled &&
        state.hasOauthFactor &&
        !params.actor.isPat // PAT step-up NEVER allows OAuth (`ROADMAP.md:341`)!
      ) {
        methods.push('oauth');
      }
    }

    return {
      scope,
      methods,
      mfa_required:
        mfaOnly ||
        (!state.hasPassword && (state.twoFaEnabled || state.passkeyEnabled)),
    };
  }

  // ==========================================================================
  // TOTP & Backup Code Verification Primitive (with 300s Lockout after 5 Fails)
  // ==========================================================================

  async verifyUserSecondFactorCode(params: {
    userId: number;
    code: string;
    allowBackupCode: boolean;
  }): Promise<{method: 'totp' | 'backup_code'}> {
    const nowSec = this.nowSeconds();
    const [row] = await this.deps.db
      .select()
      .from(twoFas)
      .where(and(eq(twoFas.userId, params.userId), eq(twoFas.isEnabled, true)))
      .limit(1);
    if (!row) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Two-factor authentication is not enabled',
      });
    }

    if (row.lockedUntil > nowSec) {
      throw new ResponseError({
        statusCode: 429,
        message: `Too many failed 2FA attempts, please try again in ${row.lockedUntil - nowSec}s`,
      });
    }

    const trimmed = params.code.trim();
    const secretBase32 = decryptTotpSecret(this.deps.cryptoSecret, row.secret);

    // 1. Try 6-digit TOTP
    if (/^\d{6}$/.test(trimmed)) {
      const totpRes = verifyTotpCode({
        base32Secret: secretBase32,
        code: trimmed,
        nowSeconds: nowSec,
        lastUsedStep: row.lastUsedStep,
      });
      if (totpRes.valid) {
        await this.deps.db
          .update(twoFas)
          .set({
            failedAttempts: 0,
            lockedUntil: 0,
            lastUsedStep: totpRes.matchedStep,
            updatedAt: nowSec,
          })
          .where(eq(twoFas.id, row.id));
        return {method: 'totp'};
      }
    } else if (params.allowBackupCode) {
      // 2. Try single-use bcrypt backup code (`XXXX-XXXX` or `XXXXXXXX`)
      const normalizedCandidate = normalizeBackupCode(trimmed);
      if (normalizedCandidate.length >= 8) {
        const unusedCodes = await this.deps.db
          .select()
          .from(twoFaBackupCodes)
          .where(
            and(
              eq(twoFaBackupCodes.userId, params.userId),
              isNull(twoFaBackupCodes.usedAt),
            ),
          );
        for (const bc of unusedCodes) {
          const matches = await bcrypt.compare(
            normalizedCandidate,
            bc.codeHash,
          );
          if (matches) {
            // Atomic single-use CAS (`WHERE id = ? AND used_at IS NULL`)!
            const consumed = await this.deps.db
              .update(twoFaBackupCodes)
              .set({usedAt: nowSec})
              .where(
                and(
                  eq(twoFaBackupCodes.id, bc.id),
                  isNull(twoFaBackupCodes.usedAt),
                ),
              )
              .returning({id: twoFaBackupCodes.id});
            if (consumed.length === 1) {
              await this.deps.db
                .update(twoFas)
                .set({
                  failedAttempts: 0,
                  lockedUntil: 0,
                  updatedAt: nowSec,
                })
                .where(eq(twoFas.id, row.id));
              return {method: 'backup_code'};
            }
          }
        }
      }
    }

    // Record failed attempt & trigger 300s lockout on 5th consecutive failure (`ROADMAP.md:338`)
    const nextFails = row.failedAttempts + 1;
    const lockUntil =
      nextFails >= TOTP_MAX_FAILED_ATTEMPTS ? nowSec + TOTP_LOCKOUT_SECONDS : 0;
    await this.deps.db
      .update(twoFas)
      .set({
        failedAttempts: nextFails >= TOTP_MAX_FAILED_ATTEMPTS ? 0 : nextFails,
        lockedUntil: lockUntil,
        updatedAt: nowSec,
      })
      .where(eq(twoFas.id, row.id));

    if (lockUntil > 0) {
      throw new ResponseError({
        statusCode: 429,
        message: `2FA locked for ${TOTP_LOCKOUT_SECONDS}s after ${TOTP_MAX_FAILED_ATTEMPTS} failed attempts`,
      });
    }
    throw new ResponseError({
      statusCode: 400,
      message:
        !params.allowBackupCode && !/^\d{6}$/.test(trimmed)
          ? 'This action requires a 6-digit TOTP code (backup codes are not accepted)'
          : 'Invalid 2FA verification code',
    });
  }

  // ==========================================================================
  // Unified `X-Security-Proof` Issuance & Atomic Pre-Action Consumption
  // ==========================================================================

  private async mintSecurityProofJwt(params: {
    actor: AuthenticatedActor;
    scope: SecurityVerificationScope;
    method: SecurityProofMethod;
    context?: Record<string, unknown>;
  }): Promise<{
    proof: string;
    expires_at: number;
    scope: SecurityVerificationScope;
    method: SecurityProofMethod;
    context_hash: string;
  }> {
    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    const contextHash = computeSecurityContextHash(params.context);

    // Fetch live `uv` and `sv` to embed exact current versions
    const [liveUser] = await this.deps.db
      .select({authVersion: accounts.authVersion})
      .from(accounts)
      .where(eq(accounts.userId, params.actor.userId))
      .limit(1);
    if (!liveUser) {
      throw new ResponseError({statusCode: 401, message: 'User not found'});
    }

    const sessionId = params.actor.isPat
      ? `pat:${params.actor.patId}`
      : (params.actor.sessionId ?? '');
    if (!sessionId) {
      throw new ResponseError({
        statusCode: 401,
        message: 'Active session or personal access token required',
      });
    }

    let sv = 1;
    if (!params.actor.isPat) {
      const [sess] = await this.deps.db
        .select({
          version: userSessions.version,
          status: userSessions.status,
          revokedAt: userSessions.revokedAt,
        })
        .from(userSessions)
        .where(
          and(
            eq(userSessions.sid, sessionId),
            eq(userSessions.userId, params.actor.userId),
          ),
        )
        .limit(1);
      if (!sess || sess.status !== 'active' || sess.revokedAt !== 0) {
        throw new ResponseError({
          statusCode: 401,
          message: 'Login session is inactive',
        });
      }
      sv = sess.version;
    }

    // Create single-use 1-minute `auth_flows` record whose random `token` IS the `jti`!
    const {token: jtiToken} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'security_proof',
        ttlSeconds: SECURITY_PROOF_TTL_SECONDS,
        userId: params.actor.userId,
        sessionId,
        payload: JSON.stringify({
          scope: params.scope,
          method: params.method,
          uv: liveUser.authVersion,
          sv,
          ctx: contextHash,
        }),
        now: nowDate,
      },
    );

    const key = deriveAuthSigningKey(this.deps.sessionSecret, 'security_proof');
    const expiresAt = nowSec + SECURITY_PROOF_TTL_SECONDS;
    const proof = await new SignJWT({
      token_use: 'security_proof',
      sid: sessionId,
      uv: liveUser.authVersion,
      sv,
      method: params.method,
      scope: params.scope,
      ctx: contextHash,
    })
      .setProtectedHeader({alg: 'HS256'})
      .setSubject(String(params.actor.userId))
      .setJti(jtiToken)
      .setIssuer(INTERNAL_JWT_ISSUER)
      .setAudience(INTERNAL_JWT_AUDIENCE)
      .setIssuedAt(nowSec)
      .setNotBefore(nowSec - 5)
      .setExpirationTime(expiresAt)
      .sign(key);

    return {
      proof,
      expires_at: expiresAt,
      scope: params.scope,
      method: params.method,
      context_hash: contextHash,
    };
  }

  /**
   * `POST /api/verify` (`ROADMAP.md:341`):
   * Verifies caller credential (`totp`, `backup_code`, `password`, `passkey` assertion flow, or `oauth` verify token)
   * and issues a 1-minute single-use `X-Security-Proof` JWT.
   */
  async issueSecurityProof(params: {
    actor: AuthenticatedActor;
    scope: string;
    method: string;
    credential?: {
      code?: string;
      password?: string;
      passkeyFlowToken?: string;
      passkeyAssertion?: Record<string, unknown>;
      oauthVerifyToken?: string;
    };
    context?: Record<string, unknown>;
  }): Promise<{
    proof: string;
    expires_at: number;
    scope: SecurityVerificationScope;
    method: SecurityProofMethod;
    context_hash: string;
  }> {
    const policy = await this.getAllowedVerifyMethods({
      actor: params.actor,
      scope: params.scope,
    });
    const requestedMethod = params.method.trim() as SecurityProofMethod;
    if (!policy.methods.includes(requestedMethod)) {
      throw new ResponseError({
        statusCode: 403,
        message: `Verification method '${params.method}' is not permitted for scope '${policy.scope}'`,
      });
    }

    const cred = params.credential ?? {};
    let verifiedMethod: SecurityProofMethod;

    if (requestedMethod === 'totp' || requestedMethod === 'backup_code') {
      const allowBackup =
        requestedMethod === 'backup_code' &&
        policy.scope !==
          SECURITY_VERIFICATION_SCOPES.TWO_FA_BACKUP_CODES_REGENERATE;
      const twoFaRes = await this.verifyUserSecondFactorCode({
        userId: params.actor.userId,
        code: cred.code ?? '',
        allowBackupCode: allowBackup,
      });
      verifiedMethod = twoFaRes.method;
    } else if (requestedMethod === 'password') {
      const state = await this.getUserSecurityMethodsState(params.actor.userId);
      const ok = await verifyAccountPassword(
        cred.password ?? '',
        state.user.password,
      );
      if (!ok) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Incorrect password',
        });
      }
      verifiedMethod = 'password';
    } else if (requestedMethod === 'passkey') {
      await this.finishPasskeyStepUpAssertion({
        userId: params.actor.userId,
        sessionId: params.actor.isPat
          ? `pat:${params.actor.patId}`
          : (params.actor.sessionId ?? ''),
        flowToken: cred.passkeyFlowToken ?? '',
        assertion: cred.passkeyAssertion ?? {},
      });
      verifiedMethod = 'passkey';
    } else if (requestedMethod === 'oauth') {
      if (params.actor.isPat) {
        throw new ResponseError({
          statusCode: 403,
          message: 'OAuth re-authentication is not allowed for PATs',
        });
      }
      const nowDate = new Date(this.nowSeconds() * 1000);
      try {
        await consumeAuthFlowWithAction(
          this.deps.db,
          this.deps.sessionSecret,
          {
            token: cred.oauthVerifyToken ?? '',
            purpose: 'oauth_verify_ticket',
            userId: params.actor.userId,
            sessionId: params.actor.sessionId ?? '',
          },
          async () => true,
          nowDate,
        );
      } catch {
        throw new ResponseError({
          statusCode: 400,
          message: 'Invalid or expired OAuth verification ticket',
        });
      }
      verifiedMethod = 'oauth';
    } else {
      throw new ResponseError({
        statusCode: 400,
        message: 'Unsupported verification method',
      });
    }

    const issued = await this.mintSecurityProofJwt({
      actor: params.actor,
      scope: policy.scope,
      method: verifiedMethod,
      context: params.context,
    });

    await this.deps.auditLogService.record({
      category: 'security',
      action: 'security_proof.issued',
      actorUserId: params.actor.userId,
      actorUsername: params.actor.username ?? '',
      actorRole: params.actor.role,
      targetUserId: params.actor.userId,
      authMethod: params.actor.isPat ? 'pat' : 'session',
      accessTokenId: params.actor.patId ?? 0,
      sessionId: params.actor.sessionId ?? '',
      status: 'success',
      statusCode: 200,
      metadata: {
        scope: policy.scope,
        method: verifiedMethod,
      },
    });

    return issued;
  }

  /**
   * Verifies AND **atomically consumes** `X-Security-Proof` in its own committed DB transaction
   * **BEFORE** the protected action runs (`ROADMAP.md:341, 367` — a failed action does NOT restore it!).
   */
  async consumeSecurityProof(params: {
    rawProofHeader: string | undefined;
    actor: AuthenticatedActor;
    expectedScope: SecurityVerificationScope;
    expectedContext?: Record<string, unknown>;
  }): Promise<VerifiedSecurityProofClaims> {
    const rawProof = (params.rawProofHeader ?? '').trim();
    if (!rawProof) {
      throw new ResponseError({
        statusCode: 403,
        code: 'SECURITY_VERIFICATION_REQUIRED',
        message: `X-Security-Proof header is required for scope '${params.expectedScope}'`,
      });
    }

    const nowSec = this.nowSeconds();
    const key = deriveAuthSigningKey(this.deps.sessionSecret, 'security_proof');

    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(rawProof, key, {
        algorithms: ['HS256'],
        issuer: INTERNAL_JWT_ISSUER,
        audience: INTERNAL_JWT_AUDIENCE,
        clockTolerance: 5,
        currentDate: new Date(nowSec * 1000),
      });
      if (verified.protectedHeader.alg !== 'HS256') {
        throw new Error('Invalid alg');
      }
      payload = verified.payload as Record<string, unknown>;
    } catch (err) {
      const code =
        err instanceof joseErrors.JWTExpired
          ? 'SECURITY_PROOF_EXPIRED'
          : 'SECURITY_PROOF_INVALID';
      throw new ResponseError({
        statusCode: 403,
        code,
        message: 'Invalid or expired X-Security-Proof',
      });
    }

    const subUserId = Number(payload.sub);
    const sid = typeof payload.sid === 'string' ? payload.sid : '';
    const uv = Number(payload.uv);
    const sv = Number(payload.sv);
    const method = payload.method as SecurityProofMethod;
    const scope = payload.scope as SecurityVerificationScope;
    const ctxHash = typeof payload.ctx === 'string' ? payload.ctx : '';
    const jti = typeof payload.jti === 'string' ? payload.jti : '';

    const expectedSid = params.actor.isPat
      ? `pat:${params.actor.patId}`
      : (params.actor.sessionId ?? '');

    if (
      payload.token_use !== 'security_proof' ||
      subUserId !== params.actor.userId ||
      !sid ||
      sid !== expectedSid ||
      !jti
    ) {
      throw new ResponseError({
        statusCode: 403,
        code: 'SECURITY_PROOF_SESSION_MISMATCH',
        message: 'X-Security-Proof does not match the current user or session',
      });
    }

    if (scope !== params.expectedScope) {
      throw new ResponseError({
        statusCode: 403,
        code: 'SECURITY_PROOF_SCOPE_MISMATCH',
        message: `X-Security-Proof scope '${scope}' does not match expected '${params.expectedScope}'`,
      });
    }

    const expectedContextHash = computeSecurityContextHash(
      params.expectedContext,
    );
    if (ctxHash !== expectedContextHash) {
      throw new ResponseError({
        statusCode: 403,
        code: 'SECURITY_PROOF_CONTEXT_MISMATCH',
        message: 'X-Security-Proof parameters do not match target request',
      });
    }

    // Consume `auth_flows` row atomically FIRST so even if version checks or downstream actions fail, it cannot replay!
    const nowDate = new Date(nowSec * 1000);
    try {
      await consumeAuthFlowWithAction(
        this.deps.db,
        this.deps.sessionSecret,
        {
          token: jti,
          purpose: 'security_proof',
          userId: params.actor.userId,
          sessionId: expectedSid,
        },
        async () => true,
        nowDate,
      );
    } catch (err) {
      const replay =
        err instanceof AuthFlowConsumeError && err.kind === 'consumed';
      throw new ResponseError({
        statusCode: 403,
        code: replay ? 'SECURITY_PROOF_REPLAYED' : 'SECURITY_PROOF_INVALID',
        message: replay
          ? 'X-Security-Proof has already been used'
          : 'X-Security-Proof flow is invalid or expired',
      });
    }

    // Verify live `uv` (UserAuthVersion) and `sv` (SessionVersion)
    const [liveUser] = await this.deps.db
      .select({authVersion: accounts.authVersion, role: userLevel})
      .from(users)
      .innerJoin(accounts, eq(accounts.userId, users.id))
      .where(eq(users.id, params.actor.userId))
      .limit(1);
    if (!liveUser || liveUser.authVersion !== uv) {
      throw new ResponseError({
        statusCode: 403,
        code: 'SECURITY_PROOF_VERSION_MISMATCH',
        message: 'X-Security-Proof user auth_version is stale',
      });
    }

    if (params.actor.isPat) {
      if (sv !== 1 || PAT_FORBIDDEN_PROOF_SCOPES.has(scope)) {
        throw new ResponseError({
          statusCode: 403,
          code: 'SECURITY_PROOF_VERSION_MISMATCH',
          message: 'Invalid PAT security proof version or scope',
        });
      }
      const reqPatScope = requiredPatScopeForStepUp(scope);
      if (!reqPatScope) {
        throw new ResponseError({
          statusCode: 403,
          code: 'SECURITY_PROOF_SCOPE_DENIED',
          message: 'Scope forbidden for PAT',
        });
      }
      const [resName, actName] = reqPatScope.split(':');
      const liveAllowed = await this.deps.authzPatService.actorHasPermission(
        params.actor,
        resName!,
        actName!,
      );
      if (!liveAllowed) {
        throw new ResponseError({
          statusCode: 403,
          code: 'SECURITY_PROOF_SCOPE_DENIED',
          message: `PAT no longer holds '${reqPatScope}'`,
        });
      }
    } else {
      const [sess] = await this.deps.db
        .select({
          version: userSessions.version,
          status: userSessions.status,
          revokedAt: userSessions.revokedAt,
        })
        .from(userSessions)
        .where(
          and(
            eq(userSessions.sid, expectedSid),
            eq(userSessions.userId, params.actor.userId),
          ),
        )
        .limit(1);
      if (
        !sess ||
        sess.status !== 'active' ||
        sess.revokedAt !== 0 ||
        sess.version !== sv
      ) {
        throw new ResponseError({
          statusCode: 403,
          code: 'SECURITY_PROOF_VERSION_MISMATCH',
          message: 'X-Security-Proof session_version is stale',
        });
      }
    }

    return {
      userId: subUserId,
      sessionId: sid,
      uv,
      sv,
      method,
      scope,
      contextHash: ctxHash,
      jti,
    };
  }

  // ==========================================================================
  // TOTP 2FA Lifecycle (`ROADMAP.md:338`)
  // ==========================================================================

  async getTwoFaStatus(userId: number): Promise<{
    enabled: boolean;
    enabled_at: number;
    unused_backup_codes: number;
  }> {
    const state = await this.getUserSecurityMethodsState(userId);
    return {
      enabled: state.twoFaEnabled,
      enabled_at: state.twoFaRow?.enabledAt ?? 0,
      unused_backup_codes: state.unusedBackupCodesCount,
    };
  }

  /**
   * `POST /api/user/2fa/setup` (`ROADMAP.md:338`):
   * - Requires `2fa.setup` step-up proof (already consumed before entering!).
   * - Immediately writes pending `two_fas` row (`is_enabled = false`) and replaces `two_fa_backup_codes`
   *   in ONE transaction.
   * - `auth_flows.payload` holds ONLY `twofa_id`, HMAC `secret_hash`, and consumed step-up metadata
   *   (NEVER the plaintext secret!).
   */
  async setupTwoFa(params: {
    actor: AuthenticatedActor;
    consumedProof: VerifiedSecurityProofClaims;
  }): Promise<{
    flow_token: string;
    secret: string;
    otpauth_url: string;
    backup_codes: string[];
    expires_in: number;
  }> {
    const state = await this.getUserSecurityMethodsState(params.actor.userId);
    if (state.twoFaEnabled) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Two-factor authentication is already enabled',
      });
    }

    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    const plaintextSecret = encodeBase32(crypto.randomBytes(20));
    const encryptedSecret = encryptTotpSecret(
      this.deps.cryptoSecret,
      plaintextSecret,
    );
    const secretHash = computeTotpSecretHmac(
      this.deps.sessionSecret,
      plaintextSecret,
    );

    const backupCodesPlain = generateFourBackupCodes();
    const backupCodeHashes = await Promise.all(
      backupCodesPlain.map((c) =>
        bcrypt.hash(normalizeBackupCode(c), this.bcryptRounds),
      ),
    );

    const {flowToken} = await this.deps.db.transaction(async (tx) => {
      await tx.delete(twoFas).where(eq(twoFas.userId, params.actor.userId));
      const [insertedTwoFa] = await tx
        .insert(twoFas)
        .values({
          userId: params.actor.userId,
          secret: encryptedSecret,
          isEnabled: false,
          failedAttempts: 0,
          lockedUntil: 0,
          lastUsedStep: -1,
          enabledAt: 0,
          createdAt: nowSec,
          updatedAt: nowSec,
        })
        .returning();

      await tx
        .delete(twoFaBackupCodes)
        .where(eq(twoFaBackupCodes.userId, params.actor.userId));
      for (const hash of backupCodeHashes) {
        await tx.insert(twoFaBackupCodes).values({
          userId: params.actor.userId,
          codeHash: hash,
          usedAt: null,
          createdAt: nowSec,
        });
      }

      // `auth_flows.payload` holds ONLY `twofa_id`, HMAC `secret_hash`, and consumed step-up metadata!
      const flowPayload = JSON.stringify({
        twofa_id: insertedTwoFa!.id,
        secret_hash: secretHash,
        step_up_jti: params.consumedProof.jti,
        step_up_method: params.consumedProof.method,
      });

      const createdFlow = await createAuthFlow(tx, this.deps.sessionSecret, {
        purpose: '2fa_setup',
        ttlSeconds: MFA_FLOW_TTL_SECONDS,
        userId: params.actor.userId,
        sessionId: params.actor.sessionId ?? '',
        payload: flowPayload,
        now: nowDate,
      });

      return {flowToken: createdFlow.token};
    });

    const issuer = encodeURIComponent(this.deps.optionCenter.getSystemName());
    const label = encodeURIComponent(state.user.username);
    const otpauthUrl = `otpauth://totp/${issuer}:${label}?secret=${plaintextSecret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;

    return {
      flow_token: flowToken,
      secret: plaintextSecret,
      otpauth_url: otpauthUrl,
      backup_codes: backupCodesPlain,
      expires_in: MFA_FLOW_TTL_SECONDS,
    };
  }

  /**
   * `POST /api/user/2fa/enable` (`ROADMAP.md:338`):
   * Verifies `secret_hash` and the 6-digit TOTP code, increments `auth_version`, and sets `is_enabled = true`.
   */
  async enableTwoFa(params: {
    actor: AuthenticatedActor;
    flowToken: string;
    code: string;
  }): Promise<{
    enabled: boolean;
    access_token?: string;
    access_expires_at?: number;
  }> {
    const cleanCode = params.code.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'A 6-digit TOTP verification code is required',
      });
    }

    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);

    let userEmail = '';
    let nextUv = 1;
    try {
      await consumeAuthFlowWithAction(
        this.deps.db,
        this.deps.sessionSecret,
        {
          token: params.flowToken.trim(),
          purpose: '2fa_setup',
          userId: params.actor.userId,
        },
        async (tx, flow) => {
          const parsed = JSON.parse(flow.payload) as {
            twofa_id: number;
            secret_hash: string;
          };
          const [pending] = await tx
            .select()
            .from(twoFas)
            .where(
              and(
                eq(twoFas.id, parsed.twofa_id),
                eq(twoFas.userId, params.actor.userId),
              ),
            )
            .limit(1);
          if (!pending || pending.isEnabled) {
            throw new ResponseError({
              statusCode: 400,
              message: 'Pending 2FA setup record not found',
            });
          }

          const plaintext = decryptTotpSecret(
            this.deps.cryptoSecret,
            pending.secret,
          );
          const expectedHash = computeTotpSecretHmac(
            this.deps.sessionSecret,
            plaintext,
          );
          if (expectedHash !== parsed.secret_hash) {
            throw new ResponseError({
              statusCode: 400,
              message: '2FA setup secret hash mismatch',
            });
          }

          const verified = verifyTotpCode({
            base32Secret: plaintext,
            code: cleanCode,
            nowSeconds: nowSec,
            lastUsedStep: -1,
          });
          if (!verified.valid) {
            throw new ResponseError({
              statusCode: 400,
              message: 'Invalid 6-digit TOTP code',
            });
          }

          await tx
            .update(twoFas)
            .set({
              isEnabled: true,
              enabledAt: nowSec,
              lastUsedStep: verified.matchedStep,
              failedAttempts: 0,
              lockedUntil: 0,
              updatedAt: nowSec,
            })
            .where(eq(twoFas.id, pending.id));

          nextUv = await this.applySecurityVersionBumpInTx(tx, {
            userId: params.actor.userId,
            actor: params.actor,
            reason: '2fa_enabled',
          });

          const [u] = await tx
            .select({email: accounts.email})
            .from(accounts)
            .where(eq(accounts.userId, params.actor.userId))
            .limit(1);
          userEmail = u?.email ?? '';
        },
        nowDate,
      );
    } catch (err) {
      if (err instanceof ResponseError) {
        throw err;
      }
      throw new ResponseError({
        statusCode: 400,
        message: '2FA setup flow has expired or was already used',
      });
    }

    const rotated = await this.finalizePostSecurityChangeSessions({
      userId: params.actor.userId,
      actor: params.actor,
      nextUv,
      reason: '2fa_enabled',
    });
    await this.notifyAccountSecurityChange({
      userId: params.actor.userId,
      toEmail: userEmail,
      event: 'Two-Factor Authentication Enabled',
      detail: 'TOTP two-factor authentication was enabled on your account.',
    });

    return {
      enabled: true,
      ...(rotated
        ? {
            access_token: rotated.accessToken,
            access_expires_at: rotated.accessExpiresAt,
          }
        : {}),
    };
  }

  /** `POST /api/user/2fa/disable` (requires `2fa.disable` step-up). */
  async disableTwoFa(actor: AuthenticatedActor): Promise<{
    enabled: boolean;
    access_token?: string;
    access_expires_at?: number;
  }> {
    let userEmail = '';
    let nextUv = 1;
    await this.deps.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(twoFas)
        .where(eq(twoFas.userId, actor.userId))
        .returning({id: twoFas.id});
      if (deleted.length === 0) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Two-factor authentication is not enabled',
        });
      }
      await tx
        .delete(twoFaBackupCodes)
        .where(eq(twoFaBackupCodes.userId, actor.userId));
      nextUv = await this.applySecurityVersionBumpInTx(tx, {
        userId: actor.userId,
        actor,
        reason: '2fa_disabled',
      });
      const [u] = await tx
        .select({email: accounts.email})
        .from(accounts)
        .where(eq(accounts.userId, actor.userId))
        .limit(1);
      userEmail = u?.email ?? '';
    });

    const rotated = await this.finalizePostSecurityChangeSessions({
      userId: actor.userId,
      actor,
      nextUv,
      reason: '2fa_disabled',
    });
    await this.notifyAccountSecurityChange({
      userId: actor.userId,
      toEmail: userEmail,
      event: 'Two-Factor Authentication Disabled',
      detail: 'TOTP two-factor authentication was disabled on your account.',
    });

    return {
      enabled: false,
      ...(rotated
        ? {
            access_token: rotated.accessToken,
            access_expires_at: rotated.accessExpiresAt,
          }
        : {}),
    };
  }

  /** `POST /api/user/2fa/backup_codes` (requires `2fa.backup_codes.regenerate` step-up — TOTP or passkey only!). */
  async regenerateBackupCodes(actor: AuthenticatedActor): Promise<{
    backup_codes: string[];
  }> {
    const state = await this.getUserSecurityMethodsState(actor.userId);
    if (!state.twoFaEnabled) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Two-factor authentication is not enabled',
      });
    }

    const nowSec = this.nowSeconds();
    const codesPlain = generateFourBackupCodes();
    const hashes = await Promise.all(
      codesPlain.map((c) =>
        bcrypt.hash(normalizeBackupCode(c), this.bcryptRounds),
      ),
    );

    await this.deps.db.transaction(async (tx) => {
      await tx
        .delete(twoFaBackupCodes)
        .where(eq(twoFaBackupCodes.userId, actor.userId));
      for (const h of hashes) {
        await tx.insert(twoFaBackupCodes).values({
          userId: actor.userId,
          codeHash: h,
          usedAt: null,
          createdAt: nowSec,
        });
      }
    });

    await this.notifyAccountSecurityChange({
      userId: actor.userId,
      toEmail: state.user.email,
      event: '2FA Backup Codes Regenerated',
      detail: 'Your 2FA recovery backup codes were regenerated.',
    });

    return {backup_codes: codesPlain};
  }

  /** `GET /api/user/2fa/stats` (admin). */
  async getTwoFaStats(): Promise<{
    total_users: number;
    two_fa_enabled_users: number;
    passkey_enabled_users: number;
  }> {
    const [uCount, tCount, pCount] = await Promise.all([
      this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(users)
        .where(isNull(users.deletedAt)),
      this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(twoFas)
        .where(eq(twoFas.isEnabled, true)),
      this.deps.db
        .select({count: sql<number>`count(*)::int`})
        .from(passkeyCredentials),
    ]);
    return {
      total_users: Number(uCount[0]?.count ?? 0),
      two_fa_enabled_users: Number(tCount[0]?.count ?? 0),
      passkey_enabled_users: Number(pCount[0]?.count ?? 0),
    };
  }

  /** `DELETE /api/user/:id/2fa` (admin reset). */
  async adminResetUserTwoFa(params: {
    actorRole: number;
    targetUserId: number;
  }): Promise<void> {
    const [target] = await selectUsers(this.deps.db)
      .where(and(eq(users.id, params.targetUserId), isNull(users.deletedAt)))
      .limit(1);
    if (!target) {
      throw new ResponseError({statusCode: 404, message: 'User not found'});
    }
    if (params.actorRole <= target.role && params.actorRole < USER_ROLE.ROOT) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Insufficient role dominance to reset 2FA on target user',
      });
    }

    await this.deps.db.transaction(async (tx) => {
      await tx.delete(twoFas).where(eq(twoFas.userId, target.id));
      await tx
        .delete(twoFaBackupCodes)
        .where(eq(twoFaBackupCodes.userId, target.id));
      await this.applySecurityVersionBumpInTx(tx, {
        userId: target.id,
        reason: 'admin_reset_2fa',
      });
    });

    await this.deps.authSession.revokeAllSessions(target.id, 'admin_reset_2fa');
    await this.deps.authCache.invalidateUserCache(target.id);
    await this.notifyAccountSecurityChange({
      userId: target.id,
      toEmail: target.email,
      event: 'Two-Factor Authentication Reset by Administrator',
      detail: 'An administrator reset 2FA on your account.',
    });
  }

  // ==========================================================================
  // Passkey Multi-RPID Domain Configuration & Lock Workflow (`ROADMAP.md:340`)
  // ==========================================================================

  getEffectivePasskeyDomainConfig(): EffectivePasskeyDomainConfig {
    const oc = this.deps.optionCenter;
    const serverAddress = oc.get('ServerAddress').trim();
    const explicitRpId = oc.get('passkey.rp_id').trim().toLowerCase();
    const rpId = explicitRpId || deriveRpIdFromUrl(serverAddress);
    const legacyRpIds = parseJsonStringArray(
      oc.get('passkey.legacy_rp_ids'),
    ).map((s) => s.toLowerCase());
    const explicitOrigins = parseJsonStringArray(oc.get('passkey.origins'));
    const originsImplicit = explicitOrigins.length === 0;
    const origins = originsImplicit
      ? [deriveOriginFromUrl(serverAddress)]
      : explicitOrigins;

    return {
      serverAddress,
      rpId,
      legacyRpIds: legacyRpIds.filter((id) => id !== rpId),
      origins,
      originsImplicit,
    };
  }

  private signDomainRemovalConfirmation(payload: {
    effectiveRpId: string;
    legacyRpIds: readonly string[];
    origins: readonly string[];
    affectedKnown: number;
    affectedUnknown: number;
  }): string {
    return crypto
      .createHmac(
        'sha256',
        `passkey-domain-confirm-v1:${this.deps.sessionSecret}`,
      )
      .update(
        JSON.stringify({
          rp: payload.effectiveRpId,
          legacy: [...payload.legacyRpIds].sort(),
          origins: [...payload.origins].sort(),
          known: payload.affectedKnown,
          unknown: payload.affectedUnknown,
        }),
        'utf8',
      )
      .digest('hex');
  }

  /**
   * `POST /api/option/passkey/domains` (`ROADMAP.md:340`):
   * - Acquires `passkeyOptionMutex` + database `FOR UPDATE` on the 4 option rows
   *   (`ServerAddress`, `passkey.rp_id`, `passkey.legacy_rp_ids`, `passkey.origins`)
   *   ALWAYS BEFORE any user or credential lock!
   * - Changing effective RP ID automatically appends the previous effective RP ID to `passkey.legacy_rp_ids`.
   * - Previous implicit origin is preserved ONLY when `ServerAddress` changes while `passkey.origins` are implicit.
   * - `preview = true` returns affected credential counts + HMAC-signed `removal_confirmation`.
   * - `preview = false` requires `removal_confirmation` whenever known or unknown credentials would be affected.
   */
  async updatePasskeyDomains(input: {
    server_address?: string;
    rp_id?: string;
    legacy_rp_ids?: string[];
    origins?: string[];
    preview?: boolean;
    removal_confirmation?: string;
  }): Promise<{
    preview: boolean;
    effective_rp_id: string;
    legacy_rp_ids: string[];
    effective_origins: string[];
    affected_known_count: number;
    affected_unknown_count: number;
    total_affected_count: number;
    removed_count: number;
    removal_confirmation: string;
  }> {
    return this.passkeyOptionMutex.runExclusive(async () => {
      const optionKeys = [
        'ServerAddress',
        'passkey.legacy_rp_ids',
        'passkey.origins',
        'passkey.rp_id',
      ] as const;

      const result = await this.deps.db.transaction(async (tx) => {
        // Ensure all 4 option rows exist so `SELECT ... FOR UPDATE` locks deterministic rows in order
        for (const k of optionKeys) {
          await tx
            .insert(options)
            .values({
              key: k,
              value: this.deps.optionCenter.get(k),
            })
            .onConflictDoNothing();
        }

        // Lock the 4 option rows FIRST with `FOR UPDATE` (`ROADMAP.md:340`)!
        const lockedOptRes = await tx.execute(
          sql`SELECT key, value FROM options
              WHERE key IN ('ServerAddress', 'passkey.legacy_rp_ids', 'passkey.origins', 'passkey.rp_id')
              ORDER BY key ASC
              FOR UPDATE`,
        );
        const optRows = (
          Array.isArray(lockedOptRes)
            ? lockedOptRes
            : ((lockedOptRes as {rows?: unknown[]}).rows ?? [])
        ) as Array<{key: string; value: string}>;
        const lockedMap = new Map<string, string>();
        for (const r of optRows) {
          lockedMap.set(r.key, r.value ?? '');
        }

        const prevServerAddr = (lockedMap.get('ServerAddress') ?? '').trim();
        const prevExplicitRp = (lockedMap.get('passkey.rp_id') ?? '')
          .trim()
          .toLowerCase();
        const prevEffectiveRp =
          prevExplicitRp || deriveRpIdFromUrl(prevServerAddr);
        const prevLegacy = parseJsonStringArray(
          lockedMap.get('passkey.legacy_rp_ids') ?? '',
        ).map((s) => s.toLowerCase());
        const prevExplicitOrigins = parseJsonStringArray(
          lockedMap.get('passkey.origins') ?? '',
        );
        const prevOriginsImplicit = prevExplicitOrigins.length === 0;

        const nextServerAddr =
          input.server_address !== undefined
            ? input.server_address.trim()
            : prevServerAddr;
        const nextExplicitRp =
          input.rp_id !== undefined
            ? input.rp_id.trim().toLowerCase()
            : prevExplicitRp;
        const nextEffectiveRp =
          nextExplicitRp || deriveRpIdFromUrl(nextServerAddr);

        // Automatic promotion of previous effective RP ID into `legacy_rp_ids` when domain changes
        // (unless caller explicitly supplied `legacy_rp_ids` to prune old legacy domains!)
        const baseLegacy =
          input.legacy_rp_ids !== undefined
            ? input.legacy_rp_ids
                .map((s) => s.trim().toLowerCase())
                .filter(Boolean)
            : [...prevLegacy];
        if (
          prevEffectiveRp &&
          prevEffectiveRp !== nextEffectiveRp &&
          input.legacy_rp_ids === undefined
        ) {
          baseLegacy.push(prevEffectiveRp);
        }
        const nextLegacy = [...new Set(baseLegacy)].filter(
          (id) => id !== nextEffectiveRp,
        );

        let nextExplicitOrigins: string[];
        if (input.origins !== undefined) {
          nextExplicitOrigins = [
            ...new Set(input.origins.map((s) => s.trim()).filter(Boolean)),
          ];
        } else if (
          prevOriginsImplicit &&
          prevServerAddr &&
          nextServerAddr &&
          prevServerAddr !== nextServerAddr
        ) {
          // Keep previous origin ONLY when `ServerAddress` changes while origins were implicit (`ROADMAP.md:340`)!
          nextExplicitOrigins = [
            ...new Set([
              deriveOriginFromUrl(nextServerAddr),
              deriveOriginFromUrl(prevServerAddr),
            ]),
          ];
        } else {
          nextExplicitOrigins = prevExplicitOrigins;
        }

        const effectiveOrigins =
          nextExplicitOrigins.length > 0
            ? nextExplicitOrigins
            : [deriveOriginFromUrl(nextServerAddr)];

        // Now (AFTER locking the 4 option rows!) inspect/lock passkey_credentials
        const credRes = await tx.execute(
          sql`SELECT id, user_id, rp_id FROM passkey_credentials ORDER BY id ASC FOR UPDATE`,
        );
        const creds = (
          Array.isArray(credRes)
            ? credRes
            : ((credRes as {rows?: unknown[]}).rows ?? [])
        ) as Array<{id: number; user_id: number; rp_id: string}>;

        const acceptedRpSet = new Set<string>([nextEffectiveRp, ...nextLegacy]);
        const affectedKnownIds: number[] = [];
        const affectedUnknownIds: number[] = [];
        const affectedUserIds = new Set<number>();

        for (const c of creds) {
          const credRp = (c.rp_id ?? '').trim().toLowerCase();
          if (!credRp) {
            if (
              prevEffectiveRp !== nextEffectiveRp ||
              input.legacy_rp_ids !== undefined
            ) {
              affectedUnknownIds.push(Number(c.id));
              affectedUserIds.add(Number(c.user_id));
            }
          } else if (!acceptedRpSet.has(credRp)) {
            affectedKnownIds.push(Number(c.id));
            affectedUserIds.add(Number(c.user_id));
          }
        }

        const totalAffected =
          affectedKnownIds.length + affectedUnknownIds.length;
        const expectedConfirmation = this.signDomainRemovalConfirmation({
          effectiveRpId: nextEffectiveRp,
          legacyRpIds: nextLegacy,
          origins: effectiveOrigins,
          affectedKnown: affectedKnownIds.length,
          affectedUnknown: affectedUnknownIds.length,
        });

        if (input.preview) {
          return {
            preview: true,
            effective_rp_id: nextEffectiveRp,
            legacy_rp_ids: nextLegacy,
            effective_origins: effectiveOrigins,
            affected_known_count: affectedKnownIds.length,
            affected_unknown_count: affectedUnknownIds.length,
            total_affected_count: totalAffected,
            removed_count: 0,
            removal_confirmation: expectedConfirmation,
            committedOptions: null as Array<{
              key: string;
              value: string;
            }> | null,
            affectedUsers: [] as number[],
          };
        }

        if (totalAffected > 0) {
          const provided = (input.removal_confirmation ?? '').trim();
          if (
            provided.length !== expectedConfirmation.length ||
            !crypto.timingSafeEqual(
              Buffer.from(provided, 'utf8'),
              Buffer.from(expectedConfirmation, 'utf8'),
            )
          ) {
            throw new ResponseError({
              statusCode: 400,
              code: 'PASSKEY_REMOVAL_CONFIRMATION_REQUIRED',
              message:
                'Domain change affects existing passkeys; run preview and supply valid removal_confirmation',
            });
          }

          const allRemoveIds = [...affectedKnownIds, ...affectedUnknownIds];
          for (const credId of allRemoveIds) {
            await tx
              .delete(passkeyCredentials)
              .where(eq(passkeyCredentials.id, credId));
          }
          for (const uid of [...affectedUserIds].sort((a, b) => a - b)) {
            await this.applySecurityVersionBumpInTx(tx, {
              userId: uid,
              reason: 'passkey_domain_change_removed_credential',
            });
          }
        }

        const nextOptions: Array<{key: string; value: string}> = [
          {key: 'ServerAddress', value: nextServerAddr},
          {key: 'passkey.rp_id', value: nextExplicitRp},
          {key: 'passkey.legacy_rp_ids', value: JSON.stringify(nextLegacy)},
          {
            key: 'passkey.origins',
            value:
              nextExplicitOrigins.length > 0
                ? JSON.stringify(nextExplicitOrigins)
                : '',
          },
        ];

        for (const item of nextOptions) {
          await tx
            .update(options)
            .set({value: item.value})
            .where(eq(options.key, item.key));
        }

        return {
          preview: false,
          effective_rp_id: nextEffectiveRp,
          legacy_rp_ids: nextLegacy,
          effective_origins: effectiveOrigins,
          affected_known_count: affectedKnownIds.length,
          affected_unknown_count: affectedUnknownIds.length,
          total_affected_count: totalAffected,
          removed_count: totalAffected,
          removal_confirmation: expectedConfirmation,
          committedOptions: nextOptions,
          affectedUsers: [...affectedUserIds],
        };
      });

      if (result.committedOptions) {
        this.deps.optionCenter.applyCommittedOptionMapEntries(
          Object.fromEntries(
            result.committedOptions.map((item) => [item.key, item.value]),
          ),
        );
        for (const uid of result.affectedUsers) {
          await this.deps.authSession.revokeAllSessions(
            uid,
            'passkey_domain_change_removed_credential',
          );
          await this.deps.authCache.invalidateUserCache(uid);
        }
      }

      return {
        preview: result.preview,
        effective_rp_id: result.effective_rp_id,
        legacy_rp_ids: result.legacy_rp_ids,
        effective_origins: result.effective_origins,
        affected_known_count: result.affected_known_count,
        affected_unknown_count: result.affected_unknown_count,
        total_affected_count: result.total_affected_count,
        removed_count: result.removed_count,
        removal_confirmation: result.removal_confirmation,
      };
    });
  }

  // ==========================================================================
  // WebAuthn / Passkey Ceremonies (`ROADMAP.md:339`)
  // ==========================================================================

  async getUserPasskeyStatus(userId: number): Promise<{
    enrolled: boolean;
    credential: {
      id: number;
      credential_id: string;
      rp_id: string;
      display_name: string;
      created_at: number;
      last_used_at: number;
    } | null;
  }> {
    const [row] = await this.deps.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, userId))
      .limit(1);
    return {
      enrolled: Boolean(row),
      credential: row
        ? {
            id: row.id,
            credential_id: row.credentialId,
            rp_id: row.rpId,
            display_name: row.displayName,
            created_at: row.createdAt,
            last_used_at: row.lastUsedAt,
          }
        : null,
    };
  }

  /** `POST /api/user/passkey/register/begin` (requires `passkey.register` step-up). */
  async beginPasskeyRegistration(actor: AuthenticatedActor): Promise<{
    flow_token: string;
    publicKey: Record<string, unknown>;
  }> {
    const domainCfg = this.getEffectivePasskeyDomainConfig();
    const challenge = crypto.randomBytes(32).toString('base64url');
    const nowDate = new Date(this.nowSeconds() * 1000);

    const {token} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'passkey_register',
        ttlSeconds: MFA_FLOW_TTL_SECONDS,
        userId: actor.userId,
        sessionId: actor.sessionId ?? '',
        payload: JSON.stringify({
          challenge,
          rp_id: domainCfg.rpId,
          origins: domainCfg.origins,
        }),
        now: nowDate,
      },
    );

    const userHandle = Buffer.from(`user:${actor.userId}`, 'utf8').toString(
      'base64url',
    );
    return {
      flow_token: token,
      publicKey: {
        challenge,
        timeout: WEBAUTHN_TIMEOUT_MS,
        rp: {
          name: this.deps.optionCenter.getPasskeyDisplayName(),
          id: domainCfg.rpId,
        },
        user: {
          id: userHandle,
          name: actor.username ?? `user_${actor.userId}`,
          displayName: actor.username ?? `user_${actor.userId}`,
        },
        pubKeyCredParams: [
          {type: 'public-key', alg: -7},
          {type: 'public-key', alg: -257},
        ],
        authenticatorSelection: {
          residentKey: 'required',
          requireResidentKey: true,
          userVerification: 'required',
        },
        attestation: 'none',
      },
    };
  }

  /**
   * `POST /api/user/passkey/register/finish` (`ROADMAP.md:337, 339`):
   * Verifies `clientDataJSON`, `authenticatorData` (`UP` + `UV` mandatory!), `rpIdHash`, and
   * replaces any existing passkey on `user_id` (`unique_passkey_credentials_user_id`) atomically.
   */
  async finishPasskeyRegistration(params: {
    actor: AuthenticatedActor;
    flowToken: string;
    credential: Record<string, unknown>;
    displayName?: string;
  }): Promise<{
    enrolled: boolean;
    credential_id: string;
    access_token?: string;
    access_expires_at?: number;
  }> {
    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    const respObj =
      params.credential.response &&
      typeof params.credential.response === 'object'
        ? (params.credential.response as Record<string, unknown>)
        : {};

    const clientDataB64 = String(respObj.clientDataJSON ?? '');
    const authDataB64 = String(respObj.authenticatorData ?? '');
    const attestationObjB64 = String(respObj.attestationObject ?? '');
    if (!clientDataB64 || (!authDataB64 && !attestationObjB64)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Incomplete WebAuthn registration response',
      });
    }

    const clientDataJson = JSON.parse(
      Buffer.from(clientDataB64, 'base64url').toString('utf8'),
    ) as {type?: string; challenge?: string; origin?: string};
    if (clientDataJson.type !== 'webauthn.create') {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid WebAuthn clientData.type',
      });
    }

    let authDataBuf: Buffer;
    if (authDataB64) {
      authDataBuf = Buffer.from(authDataB64, 'base64url');
    } else {
      const attMap = decodeCborItem(
        Buffer.from(attestationObjB64, 'base64url'),
        0,
      ).value;
      if (
        !(attMap instanceof Map) ||
        !Buffer.isBuffer(attMap.get('authData'))
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Invalid CBOR attestationObject',
        });
      }
      authDataBuf = attMap.get('authData') as Buffer;
    }

    const parsedAuth = parseAuthenticatorData(authDataBuf, true);
    if (!parsedAuth.userPresent || !parsedAuth.userVerified) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Passkey registration requires both User Presence (UP) and User Verification (UV)',
      });
    }

    const credId =
      typeof params.credential.id === 'string' && params.credential.id.trim()
        ? params.credential.id.trim()
        : (parsedAuth.credentialId ?? '');
    if (!credId || !parsedAuth.publicKeyPem) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing credentialId or publicKey in attestation',
      });
    }

    let userEmail = '';
    let nextUv = 1;
    await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: params.flowToken.trim(),
        purpose: 'passkey_register',
        userId: params.actor.userId,
      },
      async (tx, flow) => {
        const flowData = JSON.parse(flow.payload) as {
          challenge: string;
          rp_id: string;
          origins: string[];
        };
        if (clientDataJson.challenge !== flowData.challenge) {
          throw new ResponseError({
            statusCode: 400,
            message: 'WebAuthn challenge mismatch',
          });
        }
        if (
          !clientDataJson.origin ||
          !flowData.origins.includes(clientDataJson.origin)
        ) {
          throw new ResponseError({
            statusCode: 400,
            message: `WebAuthn origin '${clientDataJson.origin ?? ''}' is not allowed`,
          });
        }

        const expectedRpHash = crypto
          .createHash('sha256')
          .update(flowData.rp_id, 'utf8')
          .digest();
        if (!crypto.timingSafeEqual(parsedAuth.rpIdHash, expectedRpHash)) {
          throw new ResponseError({
            statusCode: 400,
            message: 'WebAuthn rpIdHash mismatch',
          });
        }

        // Reject if another user already owns this credentialId
        const [conflict] = await tx
          .select({userId: passkeyCredentials.userId})
          .from(passkeyCredentials)
          .where(
            and(
              eq(passkeyCredentials.credentialId, credId),
              ne(passkeyCredentials.userId, params.actor.userId),
            ),
          )
          .limit(1);
        if (conflict) {
          throw new ResponseError({
            statusCode: 409,
            message: 'Passkey credential is already registered',
          });
        }

        // Replace existing passkey for `user_id` (`ROADMAP.md:337`: 1 passkey/user, re-registration replaces old!)
        await tx
          .delete(passkeyCredentials)
          .where(eq(passkeyCredentials.userId, params.actor.userId));

        const transports = Array.isArray(respObj.transports)
          ? JSON.stringify(respObj.transports)
          : '[]';

        await tx.insert(passkeyCredentials).values({
          userId: params.actor.userId,
          credentialId: credId,
          publicKey: parsedAuth.publicKeyPem!,
          algorithm: parsedAuth.algorithm ?? -7,
          signCount: parsedAuth.signCount,
          rpId: flowData.rp_id,
          transports,
          aaguid: parsedAuth.aaguid ?? '',
          backupEligible: parsedAuth.backupEligible,
          backupState: parsedAuth.backupState,
          displayName: (params.displayName ?? 'Passkey').trim().slice(0, 128),
          lastUsedAt: nowSec,
          createdAt: nowSec,
          updatedAt: nowSec,
        });

        nextUv = await this.applySecurityVersionBumpInTx(tx, {
          userId: params.actor.userId,
          actor: params.actor,
          reason: 'passkey_registered',
        });
        const [u] = await tx
          .select({email: accounts.email})
          .from(accounts)
          .where(eq(accounts.userId, params.actor.userId))
          .limit(1);
        userEmail = u?.email ?? '';
      },
      nowDate,
    );

    const rotated = await this.finalizePostSecurityChangeSessions({
      userId: params.actor.userId,
      actor: params.actor,
      nextUv,
      reason: 'passkey_registered',
    });
    await this.notifyAccountSecurityChange({
      userId: params.actor.userId,
      toEmail: userEmail,
      event: 'Passkey Enrolled',
      detail: 'A WebAuthn passkey was registered on your account.',
    });

    return {
      enrolled: true,
      credential_id: credId,
      ...(rotated
        ? {
            access_token: rotated.accessToken,
            access_expires_at: rotated.accessExpiresAt,
          }
        : {}),
    };
  }

  private verifyPasskeyAssertionCrypto(params: {
    storedCred: PasskeyCredentialRow;
    assertion: Record<string, unknown>;
    expectedChallenge: string;
    allowedRpIds: readonly string[];
    allowedOrigins: readonly string[];
  }): {nextSignCount: number} {
    const respObj =
      params.assertion.response && typeof params.assertion.response === 'object'
        ? (params.assertion.response as Record<string, unknown>)
        : {};
    const clientDataB64 = String(respObj.clientDataJSON ?? '');
    const authDataB64 = String(respObj.authenticatorData ?? '');
    const sigB64 = String(respObj.signature ?? '');
    if (!clientDataB64 || !authDataB64 || !sigB64) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Incomplete WebAuthn assertion payload',
      });
    }

    const clientDataBytes = Buffer.from(clientDataB64, 'base64url');
    const clientData = JSON.parse(clientDataBytes.toString('utf8')) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };
    if (
      clientData.type !== 'webauthn.get' ||
      clientData.challenge !== params.expectedChallenge
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid WebAuthn assertion type or challenge',
      });
    }
    if (
      !clientData.origin ||
      !params.allowedOrigins.includes(clientData.origin)
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Disallowed WebAuthn assertion origin',
      });
    }

    const authDataBuf = Buffer.from(authDataB64, 'base64url');
    const parsedAuth = parseAuthenticatorData(authDataBuf, false);
    if (!parsedAuth.userPresent || !parsedAuth.userVerified) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'Passkey assertion requires User Presence and User Verification',
      });
    }

    const rpMatched = params.allowedRpIds.some((rp) => {
      const h = crypto.createHash('sha256').update(rp, 'utf8').digest();
      return crypto.timingSafeEqual(parsedAuth.rpIdHash, h);
    });
    if (!rpMatched) {
      throw new ResponseError({
        statusCode: 400,
        message:
          'WebAuthn assertion rpIdHash does not match active or legacy RP IDs',
      });
    }

    if (
      params.storedCred.signCount > 0 &&
      parsedAuth.signCount > 0 &&
      parsedAuth.signCount <= params.storedCred.signCount
    ) {
      throw new ResponseError({
        statusCode: 400,
        message: 'WebAuthn cloned authenticator signCount regression detected',
      });
    }

    const clientDataHash = crypto
      .createHash('sha256')
      .update(clientDataBytes)
      .digest();
    const signedPayload = Buffer.concat([authDataBuf, clientDataHash]);
    const sigBuf = Buffer.from(sigB64, 'base64url');

    const verifier = crypto.createVerify('SHA256');
    verifier.update(signedPayload);
    verifier.end();
    const valid = verifier.verify(params.storedCred.publicKey, sigBuf);
    if (!valid) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid WebAuthn cryptographic signature',
      });
    }

    return {
      nextSignCount:
        parsedAuth.signCount > params.storedCred.signCount
          ? parsedAuth.signCount
          : params.storedCred.signCount,
    };
  }

  /** `POST /api/user/passkey/verify/begin`: begins passkey assertion for step-up (`POST /api/verify`) or 2nd-factor login. */
  async beginPasskeyVerifyAssertion(params: {
    actor?: AuthenticatedActor;
    loginFlowToken?: string;
  }): Promise<{
    flow_token: string;
    publicKey: Record<string, unknown>;
  }> {
    let targetUserId = params.actor?.userId ?? 0;
    const sessionId = params.actor
      ? params.actor.isPat
        ? `pat:${params.actor.patId}`
        : (params.actor.sessionId ?? '')
      : '';

    if (!targetUserId && params.loginFlowToken) {
      const tokenHash = hashAuthFlowToken(
        this.deps.sessionSecret,
        params.loginFlowToken.trim(),
      );
      const [loginFlow] = await this.deps.db
        .select()
        .from(authFlows)
        .where(
          and(
            eq(authFlows.tokenHash, tokenHash),
            eq(authFlows.purpose, 'login_mfa'),
            isNull(authFlows.consumedAt),
          ),
        )
        .limit(1);
      if (
        !loginFlow ||
        loginFlow.expiresAt.getTime() <= this.nowSeconds() * 1000
      ) {
        throw new ResponseError({
          statusCode: 400,
          message: 'Invalid or expired login MFA challenge',
        });
      }
      targetUserId = loginFlow.userId;
    }

    const [cred] = await this.deps.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, targetUserId))
      .limit(1);
    if (!cred) {
      throw new ResponseError({
        statusCode: 400,
        message: 'No passkey enrolled on account',
      });
    }

    const domainCfg = this.getEffectivePasskeyDomainConfig();
    const challenge = crypto.randomBytes(32).toString('base64url');
    const allowedRpIds = [domainCfg.rpId, ...domainCfg.legacyRpIds];
    const effectiveRpForRequest =
      cred.rpId && allowedRpIds.includes(cred.rpId)
        ? cred.rpId
        : domainCfg.rpId;

    const {token} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: params.loginFlowToken ? 'passkey_login_2fa' : 'passkey_stepup',
        ttlSeconds: MFA_FLOW_TTL_SECONDS,
        userId: targetUserId,
        sessionId,
        payload: JSON.stringify({
          challenge,
          allowed_rp_ids: allowedRpIds,
          origins: domainCfg.origins,
          login_flow_token: params.loginFlowToken ?? '',
        }),
        now: new Date(this.nowSeconds() * 1000),
      },
    );

    return {
      flow_token: token,
      publicKey: {
        challenge,
        timeout: WEBAUTHN_TIMEOUT_MS,
        rpId: effectiveRpForRequest,
        userVerification: 'required',
        allowCredentials: [
          {
            type: 'public-key',
            id: cred.credentialId,
          },
        ],
      },
    };
  }

  private async finishPasskeyStepUpAssertion(params: {
    userId: number;
    sessionId: string;
    flowToken: string;
    assertion: Record<string, unknown>;
  }): Promise<void> {
    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: params.flowToken.trim(),
        purpose: 'passkey_stepup',
        userId: params.userId,
        sessionId: params.sessionId,
      },
      async (tx, flow) => {
        const flowData = JSON.parse(flow.payload) as {
          challenge: string;
          allowed_rp_ids: string[];
          origins: string[];
        };
        const [cred] = await tx
          .select()
          .from(passkeyCredentials)
          .where(eq(passkeyCredentials.userId, params.userId))
          .limit(1);
        if (!cred) {
          throw new ResponseError({
            statusCode: 400,
            message: 'Passkey not found',
          });
        }
        const {nextSignCount} = this.verifyPasskeyAssertionCrypto({
          storedCred: cred,
          assertion: params.assertion,
          expectedChallenge: flowData.challenge,
          allowedRpIds: flowData.allowed_rp_ids,
          allowedOrigins: flowData.origins,
        });
        await tx
          .update(passkeyCredentials)
          .set({
            signCount: nextSignCount,
            lastUsedAt: nowSec,
            updatedAt: nowSec,
          })
          .where(eq(passkeyCredentials.id, cred.id));
      },
      nowDate,
    );
  }

  /** `POST /api/user/login/passkey/begin` (and `/api/user/passkey/login/begin`): passwordless discoverable login! */
  async beginDiscoverablePasskeyLogin(): Promise<{
    flow_token: string;
    publicKey: Record<string, unknown>;
  }> {
    const domainCfg = this.getEffectivePasskeyDomainConfig();
    const challenge = crypto.randomBytes(32).toString('base64url');
    const allowedRpIds = [domainCfg.rpId, ...domainCfg.legacyRpIds];

    const {token} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'passkey_discoverable_login',
        ttlSeconds: MFA_FLOW_TTL_SECONDS,
        payload: JSON.stringify({
          challenge,
          allowed_rp_ids: allowedRpIds,
          origins: domainCfg.origins,
        }),
        now: new Date(this.nowSeconds() * 1000),
      },
    );

    return {
      flow_token: token,
      publicKey: {
        challenge,
        timeout: WEBAUTHN_TIMEOUT_MS,
        rpId: domainCfg.rpId,
        userVerification: 'required',
      },
    };
  }

  /** `POST /api/user/login/passkey/finish` (and `/api/user/passkey/login/finish`). */
  async finishDiscoverablePasskeyLogin(params: {
    flowToken: string;
    assertion: Record<string, unknown>;
    ip: string;
    userAgent: string;
  }): Promise<IssuedAuthBundle> {
    const credId = String(params.assertion.id ?? '').trim();
    if (!credId) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Missing passkey credential id',
      });
    }

    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    const targetUser = await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: params.flowToken.trim(),
        purpose: 'passkey_discoverable_login',
      },
      async (tx, flow) => {
        const flowData = JSON.parse(flow.payload) as {
          challenge: string;
          allowed_rp_ids: string[];
          origins: string[];
        };
        const [cred] = await tx
          .select()
          .from(passkeyCredentials)
          .where(eq(passkeyCredentials.credentialId, credId))
          .limit(1);
        if (!cred) {
          throw new ResponseError({
            statusCode: 401,
            message: 'Passkey is not registered',
          });
        }

        const {nextSignCount} = this.verifyPasskeyAssertionCrypto({
          storedCred: cred,
          assertion: params.assertion,
          expectedChallenge: flowData.challenge,
          allowedRpIds: flowData.allowed_rp_ids,
          allowedOrigins: flowData.origins,
        });

        await tx
          .update(passkeyCredentials)
          .set({
            signCount: nextSignCount,
            lastUsedAt: nowSec,
            updatedAt: nowSec,
          })
          .where(eq(passkeyCredentials.id, cred.id));

        const [user] = await selectUsers(tx)
          .where(and(eq(users.id, cred.userId), isNull(users.deletedAt)))
          .limit(1);
        if (!user || user.status !== 1) {
          throw new ResponseError({
            statusCode: 403,
            message: 'Account is disabled or does not exist',
          });
        }
        return user;
      },
      nowDate,
    );

    const bundle = await this.deps.authSession.createLoginSession({
      user: targetUser,
      loginMethod: 'passkey',
      ip: params.ip,
      userAgent: params.userAgent,
    });

    await this.deps.auditLogService.record({
      category: 'login',
      action: 'login.passkey',
      actorUserId: targetUser.id,
      actorUsername: targetUser.username,
      actorRole: targetUser.role,
      targetUserId: targetUser.id,
      authMethod: 'passkey',
      sessionId: bundle.session.sid,
      status: 'success',
      statusCode: 200,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    return bundle;
  }

  /** `DELETE /api/user/passkey` (requires `passkey.delete` step-up). */
  async deleteSelfPasskey(actor: AuthenticatedActor): Promise<{
    enrolled: boolean;
    access_token?: string;
    access_expires_at?: number;
  }> {
    let userEmail = '';
    let nextUv = 1;
    await this.deps.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(passkeyCredentials)
        .where(eq(passkeyCredentials.userId, actor.userId))
        .returning({id: passkeyCredentials.id});
      if (deleted.length === 0) {
        throw new ResponseError({
          statusCode: 404,
          message: 'No passkey enrolled on account',
        });
      }
      nextUv = await this.applySecurityVersionBumpInTx(tx, {
        userId: actor.userId,
        actor,
        reason: 'passkey_deleted',
      });
      const [u] = await tx
        .select({email: accounts.email})
        .from(accounts)
        .where(eq(accounts.userId, actor.userId))
        .limit(1);
      userEmail = u?.email ?? '';
    });

    const rotated = await this.finalizePostSecurityChangeSessions({
      userId: actor.userId,
      actor,
      nextUv,
      reason: 'passkey_deleted',
    });
    await this.notifyAccountSecurityChange({
      userId: actor.userId,
      toEmail: userEmail,
      event: 'Passkey Removed',
      detail: 'Your WebAuthn passkey was removed from your account.',
    });

    return {
      enrolled: false,
      ...(rotated
        ? {
            access_token: rotated.accessToken,
            access_expires_at: rotated.accessExpiresAt,
          }
        : {}),
    };
  }

  /** `DELETE /api/user/:id/reset_passkey` (admin reset). */
  async adminResetUserPasskey(params: {
    actorRole: number;
    targetUserId: number;
  }): Promise<void> {
    const [target] = await selectUsers(this.deps.db)
      .where(and(eq(users.id, params.targetUserId), isNull(users.deletedAt)))
      .limit(1);
    if (!target) {
      throw new ResponseError({statusCode: 404, message: 'User not found'});
    }
    if (params.actorRole <= target.role && params.actorRole < USER_ROLE.ROOT) {
      throw new ResponseError({
        statusCode: 403,
        message: 'Insufficient role dominance to reset passkey on target user',
      });
    }

    await this.deps.db.transaction(async (tx) => {
      await tx
        .delete(passkeyCredentials)
        .where(eq(passkeyCredentials.userId, target.id));
      await this.applySecurityVersionBumpInTx(tx, {
        userId: target.id,
        reason: 'admin_reset_passkey',
      });
    });

    await this.deps.authSession.revokeAllSessions(
      target.id,
      'admin_reset_passkey',
    );
    await this.deps.authCache.invalidateUserCache(target.id);
    await this.notifyAccountSecurityChange({
      userId: target.id,
      toEmail: target.email,
      event: 'Passkey Reset by Administrator',
      detail: 'An administrator reset the passkey on your account.',
    });
  }

  // ==========================================================================
  // Second-Factor Login Challenge (`auth.login` + Deferred Legacy GitHub Migration)
  // ==========================================================================

  /**
   * Creates a 5-minute `login_mfa` `auth_flows` challenge whenever a primary login (`password` or OAuth)
   * hits an account with 2FA or Passkey enabled (including deferred `LegacyGitHubMigration`, `ROADMAP.md:347`!).
   */
  async issueSecondFactorLoginChallenge(params: {
    user: UserRow;
    loginMethod: string;
    legacyGitHubNumericId?: string;
  }): Promise<{
    mfa_required: true;
    flow_token: string;
    methods: Array<'totp' | 'backup_code' | 'passkey'>;
    expires_in: number;
  }> {
    const state = await this.getUserSecurityMethodsState(params.user.id);
    const methods: Array<'totp' | 'backup_code' | 'passkey'> = [];
    if (state.twoFaEnabled) {
      methods.push('totp');
      if (state.unusedBackupCodesCount > 0) {
        methods.push('backup_code');
      }
    }
    if (state.passkeyEnabled) {
      methods.push('passkey');
    }

    const {token} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'login_mfa',
        ttlSeconds: MFA_FLOW_TTL_SECONDS,
        userId: params.user.id,
        payload: JSON.stringify({
          login_method: params.loginMethod,
          legacy_github_numeric_id: params.legacyGitHubNumericId ?? '',
        }),
        now: new Date(this.nowSeconds() * 1000),
      },
    );

    return {
      mfa_required: true,
      flow_token: token,
      methods,
      expires_in: MFA_FLOW_TTL_SECONDS,
    };
  }

  /**
   * Completes second-factor login (`POST /api/user/login/verify`, `POST /api/user/login/2fa`,
   * `POST /api/user/passkey/verify/finish`) AND atomically executes deferred `LegacyGitHubMigration`
   * if `legacy_github_numeric_id` was staged in the challenge (`ROADMAP.md:339, 347`)!
   */
  async completeSecondFactorLogin(params: {
    loginFlowToken: string;
    method: 'totp' | 'backup_code' | 'passkey';
    code?: string;
    passkeyFlowToken?: string;
    passkeyAssertion?: Record<string, unknown>;
    ip: string;
    userAgent: string;
  }): Promise<IssuedAuthBundle> {
    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    const tokenHash = hashAuthFlowToken(
      this.deps.sessionSecret,
      params.loginFlowToken.trim(),
    );

    const [peekFlow] = await this.deps.db
      .select()
      .from(authFlows)
      .where(
        and(
          eq(authFlows.tokenHash, tokenHash),
          eq(authFlows.purpose, 'login_mfa'),
          isNull(authFlows.consumedAt),
        ),
      )
      .limit(1);
    if (!peekFlow || peekFlow.expiresAt.getTime() <= nowDate.getTime()) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid or expired login verification challenge',
      });
    }

    // Verify 2nd factor BEFORE consuming `login_mfa` so wrong TOTP increments lockout without burning the challenge prematurely
    if (params.method === 'passkey') {
      await consumeAuthFlowWithAction(
        this.deps.db,
        this.deps.sessionSecret,
        {
          token: (params.passkeyFlowToken ?? '').trim(),
          purpose: 'passkey_login_2fa',
          userId: peekFlow.userId,
        },
        async (tx, pkFlow) => {
          const pkData = JSON.parse(pkFlow.payload) as {
            challenge: string;
            allowed_rp_ids: string[];
            origins: string[];
            login_flow_token: string;
          };
          if (pkData.login_flow_token !== params.loginFlowToken.trim()) {
            throw new ResponseError({
              statusCode: 400,
              message: 'Passkey challenge does not match login flow',
            });
          }
          const [cred] = await tx
            .select()
            .from(passkeyCredentials)
            .where(eq(passkeyCredentials.userId, peekFlow.userId))
            .limit(1);
          if (!cred) {
            throw new ResponseError({
              statusCode: 400,
              message: 'Passkey not found',
            });
          }
          const {nextSignCount} = this.verifyPasskeyAssertionCrypto({
            storedCred: cred,
            assertion: params.passkeyAssertion ?? {},
            expectedChallenge: pkData.challenge,
            allowedRpIds: pkData.allowed_rp_ids,
            allowedOrigins: pkData.origins,
          });
          await tx
            .update(passkeyCredentials)
            .set({
              signCount: nextSignCount,
              lastUsedAt: nowSec,
              updatedAt: nowSec,
            })
            .where(eq(passkeyCredentials.id, cred.id));
        },
        nowDate,
      );
    } else {
      await this.verifyUserSecondFactorCode({
        userId: peekFlow.userId,
        code: params.code ?? '',
        allowBackupCode: true,
      });
    }

    const {user, loginMethod} = await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: params.loginFlowToken.trim(),
        purpose: 'login_mfa',
        userId: peekFlow.userId,
      },
      async (tx, flow) => {
        const flowMeta = JSON.parse(flow.payload) as {
          login_method?: string;
          legacy_github_numeric_id?: string;
        };

        // Deferred `LegacyGitHubMigration` (`ROADMAP.md:347`): rewrite legacy login-name `github_id` to permanent numeric ID atomically!
        if (flowMeta.legacy_github_numeric_id) {
          await tx
            .update(accounts)
            .set({githubId: flowMeta.legacy_github_numeric_id})
            .where(eq(accounts.userId, flow.userId));
          await tx.execute(
            sql`INSERT INTO external_identity_claims (provider_type, provider_key, external_id, user_id, created_at, updated_at)
                VALUES ('builtin', 'github', ${flowMeta.legacy_github_numeric_id}, ${flow.userId}, ${nowSec}, ${nowSec})
                ON CONFLICT (provider_type, provider_key, external_id) DO UPDATE SET user_id = ${flow.userId}, updated_at = ${nowSec}`,
          );
        }

        const [u] = await selectUsers(tx)
          .where(and(eq(users.id, flow.userId), isNull(users.deletedAt)))
          .limit(1);
        if (!u || u.status !== 1) {
          throw new ResponseError({
            statusCode: 403,
            message: 'User account is disabled',
          });
        }
        return {
          user: u,
          loginMethod: flowMeta.login_method || 'password+mfa',
        };
      },
      nowDate,
    );

    await this.deps.authCache.invalidateUserCache(user.id);
    const bundle = await this.deps.authSession.createLoginSession({
      user,
      loginMethod,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    await this.deps.auditLogService.record({
      category: 'login',
      action: 'login.mfa_completed',
      actorUserId: user.id,
      actorUsername: user.username,
      actorRole: user.role,
      targetUserId: user.id,
      authMethod: params.method,
      sessionId: bundle.session.sid,
      status: 'success',
      statusCode: 200,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    return bundle;
  }

  // ==========================================================================
  // Authenticated Email Binding & Change (`ROADMAP.md:342`)
  // ==========================================================================

  private generateSixDigitCode(): string {
    return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  }

  /**
   * `POST /api/oauth/email/bind/start` (`ROADMAP.md:342`):
   * - Requires `account.binding.bind` step-up proof (already consumed before entering!).
   * - 10-minute `auth_flows`, 6-digit bcrypt-hashed code(s), 60s resend interval, 5-attempt lockout.
   * - Changing an existing email requires codes from **BOTH the old and the new address** by default;
   *   ONLY when step-up used `totp`, `backup_code`, or `passkey` (2FA/passkey) is the old-address code waived!
   */
  async startEmailBinding(params: {
    actor: AuthenticatedActor;
    newEmail: string;
    consumedProof: VerifiedSecurityProofClaims;
    onDeliverCode?: (delivery: {
      target: 'new' | 'old';
      email: string;
      code: string;
    }) => void;
  }): Promise<{
    flow_token: string;
    requires_old_email_code: boolean;
    expires_in: number;
    resend_after: number;
  }> {
    const normalizedNew = params.newEmail.trim().toLowerCase();
    if (!isValidAccountEmail(normalizedNew)) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Invalid email address',
      });
    }

    const [user] = await selectUsers(this.deps.db)
      .where(and(eq(users.id, params.actor.userId), isNull(users.deletedAt)))
      .limit(1);
    if (!user) {
      throw new ResponseError({statusCode: 404, message: 'User not found'});
    }

    const currentEmail = user.email.trim().toLowerCase();
    if (currentEmail === normalizedNew) {
      throw new ResponseError({
        statusCode: 400,
        message: 'New email address is identical to your current email',
      });
    }

    // Check email uniqueness upfront
    const [dup] = await this.deps.db
      .select({id: users.id})
      .from(users)
      .innerJoin(accounts, eq(accounts.userId, users.id))
      .where(
        and(
          sql`lower(${accounts.email}) = ${normalizedNew}`,
          ne(users.id, user.id),
          isNull(users.deletedAt),
        ),
      )
      .limit(1);
    if (dup) {
      throw new ResponseError({
        statusCode: 409,
        message: 'Email address is already bound to another account',
      });
    }

    const stepUpUsedMfa =
      params.consumedProof.method === 'totp' ||
      params.consumedProof.method === 'backup_code' ||
      params.consumedProof.method === 'passkey';
    const requiresOldEmailCode = currentEmail !== '' && !stepUpUsedMfa;

    const newCode = this.generateSixDigitCode();
    const newCodeHash = await bcrypt.hash(newCode, this.bcryptRounds);
    let oldCode = '';
    let oldCodeHash = '';
    if (requiresOldEmailCode) {
      oldCode = this.generateSixDigitCode();
      oldCodeHash = await bcrypt.hash(oldCode, this.bcryptRounds);
    }

    const nowSec = this.nowSeconds();
    const {token} = await createAuthFlow(
      this.deps.db,
      this.deps.sessionSecret,
      {
        purpose: 'email_bind',
        ttlSeconds: EMAIL_BIND_FLOW_TTL_SECONDS,
        userId: user.id,
        sessionId: params.actor.sessionId ?? '',
        payload: JSON.stringify({
          old_email: currentEmail,
          new_email: normalizedNew,
          requires_old_code: requiresOldEmailCode,
          step_up_mfa: stepUpUsedMfa,
          new_code_hash: newCodeHash,
          old_code_hash: oldCodeHash,
          last_sent_at: nowSec,
          failed_attempts: 0,
        }),
        now: new Date(nowSec * 1000),
      },
    );

    params.onDeliverCode?.({
      target: 'new',
      email: normalizedNew,
      code: newCode,
    });
    if (this.deps.emailService) {
      void this.deps.emailService
        .sendEmail({
          to: normalizedNew,
          subject: 'Email Binding Verification Code',
          html: `<p>Your verification code is: <strong>${newCode}</strong></p>`,
        })
        .catch(() => undefined);
    }

    if (requiresOldEmailCode) {
      params.onDeliverCode?.({
        target: 'old',
        email: currentEmail,
        code: oldCode,
      });
      if (this.deps.emailService) {
        void this.deps.emailService
          .sendEmail({
            to: currentEmail,
            subject: 'Confirm Email Change Verification Code',
            html: `<p>Your current email confirmation code is: <strong>${oldCode}</strong></p>`,
          })
          .catch(() => undefined);
      }
    }

    return {
      flow_token: token,
      requires_old_email_code: requiresOldEmailCode,
      expires_in: EMAIL_BIND_FLOW_TTL_SECONDS,
      resend_after: EMAIL_BIND_RESEND_INTERVAL_SECONDS,
    };
  }

  /** `POST /api/oauth/email/bind/resend` (enforces 60s resend interval!). */
  async resendEmailBindingCode(params: {
    actor: AuthenticatedActor;
    flowToken: string;
    onDeliverCode?: (delivery: {
      target: 'new' | 'old';
      email: string;
      code: string;
    }) => void;
  }): Promise<{resend_after: number}> {
    const nowSec = this.nowSeconds();
    const tokenHash = hashAuthFlowToken(
      this.deps.sessionSecret,
      params.flowToken.trim(),
    );
    const [flow] = await this.deps.db
      .select()
      .from(authFlows)
      .where(
        and(
          eq(authFlows.tokenHash, tokenHash),
          eq(authFlows.purpose, 'email_bind'),
          eq(authFlows.userId, params.actor.userId),
          isNull(authFlows.consumedAt),
        ),
      )
      .limit(1);
    if (!flow || flow.expiresAt.getTime() <= nowSec * 1000) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Email binding session expired or invalid',
      });
    }

    const meta = JSON.parse(flow.payload) as {
      old_email: string;
      new_email: string;
      requires_old_code: boolean;
      step_up_mfa: boolean;
      new_code_hash: string;
      old_code_hash: string;
      last_sent_at: number;
      failed_attempts: number;
    };

    const elapsed = nowSec - meta.last_sent_at;
    if (elapsed < EMAIL_BIND_RESEND_INTERVAL_SECONDS) {
      throw new ResponseError({
        statusCode: 429,
        message: `Please wait ${EMAIL_BIND_RESEND_INTERVAL_SECONDS - elapsed}s before resending`,
      });
    }

    const newCode = this.generateSixDigitCode();
    meta.new_code_hash = await bcrypt.hash(newCode, this.bcryptRounds);
    let oldCode = '';
    if (meta.requires_old_code) {
      oldCode = this.generateSixDigitCode();
      meta.old_code_hash = await bcrypt.hash(oldCode, this.bcryptRounds);
    }
    meta.last_sent_at = nowSec;

    await this.deps.db
      .update(authFlows)
      .set({payload: JSON.stringify(meta)})
      .where(eq(authFlows.id, flow.id));

    params.onDeliverCode?.({
      target: 'new',
      email: meta.new_email,
      code: newCode,
    });
    if (meta.requires_old_code) {
      params.onDeliverCode?.({
        target: 'old',
        email: meta.old_email,
        code: oldCode,
      });
    }

    return {resend_after: EMAIL_BIND_RESEND_INTERVAL_SECONDS};
  }

  /**
   * `POST /api/oauth/email/bind` (`ROADMAP.md:342`):
   * - Lockout after 5 failed attempts.
   * - Acquires cross-database advisory lock on normalized email (`pg_advisory_xact_lock`) inside transaction!
   * - Sends security notice to old email when old-address code was waived via 2FA/passkey step-up!
   */
  async confirmEmailBinding(params: {
    actor: AuthenticatedActor;
    flowToken: string;
    newCode: string;
    oldCode?: string;
  }): Promise<{
    email: string;
    access_token?: string;
    access_expires_at?: number;
  }> {
    const nowSec = this.nowSeconds();
    const nowDate = new Date(nowSec * 1000);
    const tokenHash = hashAuthFlowToken(
      this.deps.sessionSecret,
      params.flowToken.trim(),
    );

    const [flow] = await this.deps.db
      .select()
      .from(authFlows)
      .where(
        and(
          eq(authFlows.tokenHash, tokenHash),
          eq(authFlows.purpose, 'email_bind'),
          eq(authFlows.userId, params.actor.userId),
          isNull(authFlows.consumedAt),
        ),
      )
      .limit(1);
    if (!flow || flow.expiresAt.getTime() <= nowDate.getTime()) {
      throw new ResponseError({
        statusCode: 400,
        message: 'Email binding session expired or invalid',
      });
    }

    const meta = JSON.parse(flow.payload) as {
      old_email: string;
      new_email: string;
      requires_old_code: boolean;
      step_up_mfa: boolean;
      new_code_hash: string;
      old_code_hash: string;
      last_sent_at: number;
      failed_attempts: number;
    };

    if (meta.failed_attempts >= EMAIL_BIND_MAX_ATTEMPTS) {
      throw new ResponseError({
        statusCode: 429,
        message: 'Email verification locked due to too many failed attempts',
      });
    }

    const newMatches =
      /^\d{6}$/.test(params.newCode.trim()) &&
      (await bcrypt.compare(params.newCode.trim(), meta.new_code_hash));
    let oldMatches = true;
    if (meta.requires_old_code) {
      const providedOld = (params.oldCode ?? '').trim();
      oldMatches =
        /^\d{6}$/.test(providedOld) &&
        (await bcrypt.compare(providedOld, meta.old_code_hash));
    }

    if (!newMatches || !oldMatches) {
      meta.failed_attempts += 1;
      await this.deps.db
        .update(authFlows)
        .set({
          payload: JSON.stringify(meta),
          ...(meta.failed_attempts >= EMAIL_BIND_MAX_ATTEMPTS
            ? {consumedAt: nowDate}
            : {}),
        })
        .where(eq(authFlows.id, flow.id));

      if (meta.failed_attempts >= EMAIL_BIND_MAX_ATTEMPTS) {
        throw new ResponseError({
          statusCode: 429,
          message: 'Email verification locked after 5 failed attempts',
        });
      }
      throw new ResponseError({
        statusCode: 400,
        message: !oldMatches
          ? 'Verification codes from both old and new email addresses are required and must match'
          : 'Invalid email verification code',
      });
    }

    // Consume flow and update `accounts.email` under normalized-email cross-database transactional lock!
    const lockInt = crypto
      .createHash('sha256')
      .update(`email-bind:${meta.new_email}`, 'utf8')
      .digest()
      .readInt32BE(0);

    let nextUv = 1;
    await consumeAuthFlowWithAction(
      this.deps.db,
      this.deps.sessionSecret,
      {
        token: params.flowToken.trim(),
        purpose: 'email_bind',
        userId: params.actor.userId,
      },
      async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(8042, ${lockInt})`);
        const [conflict] = await tx
          .select({id: users.id})
          .from(users)
          .innerJoin(accounts, eq(accounts.userId, users.id))
          .where(
            and(
              sql`lower(${accounts.email}) = ${meta.new_email}`,
              ne(users.id, params.actor.userId),
              isNull(users.deletedAt),
            ),
          )
          .limit(1);
        if (conflict) {
          throw new ResponseError({
            statusCode: 409,
            message: 'Email address is already bound to another account',
          });
        }

        await tx
          .update(accounts)
          .set({email: meta.new_email})
          .where(eq(accounts.userId, params.actor.userId));

        nextUv = await this.applySecurityVersionBumpInTx(tx, {
          userId: params.actor.userId,
          actor: params.actor,
          reason: 'email_changed',
        });
      },
      nowDate,
    );

    const rotated = await this.finalizePostSecurityChangeSessions({
      userId: params.actor.userId,
      actor: params.actor,
      nextUv,
      reason: 'email_changed',
    });

    // Send security notice to old address (`ROADMAP.md:342`: especially when old-address code was waived via MFA!)
    if (meta.old_email) {
      await this.notifyAccountSecurityChange({
        userId: params.actor.userId,
        toEmail: meta.old_email,
        event: 'Account Email Address Changed',
        detail: `Your account email was changed from ${meta.old_email} to ${meta.new_email}.`,
      });
    }
    await this.notifyAccountSecurityChange({
      userId: params.actor.userId,
      toEmail: meta.new_email,
      event: 'Email Address Bound',
      detail: `This email address (${meta.new_email}) is now bound to your account.`,
    });

    return {
      email: meta.new_email,
      ...(rotated
        ? {
            access_token: rotated.accessToken,
            access_expires_at: rotated.accessExpiresAt,
          }
        : {}),
    };
  }
}
