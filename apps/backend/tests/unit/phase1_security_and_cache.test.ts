import {PassThrough} from 'node:stream';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import express from 'express';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {
  HybridCache,
  stringCodec,
} from '../../framework/database/hybrid_cache.js';
import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import type {
  ValkeyClientLike,
  ValkeyPipelineLike,
} from '../../framework/database/valkey.js';
import {
  EmailService,
  validateAccountEmailPolicy,
  type SmtpSocketDialer,
} from '../../framework/messaging/email_service.js';
import {
  buildNtlmAuthenticateMessage,
  buildNtlmNegotiateMessage,
  computeMd4,
} from '../../framework/messaging/ntlm.js';
import {
  deriveAuthSigningKey,
  issueAccessToken,
  parseConsoleAccessToken,
} from '../../framework/security/auth_middleware.js';
import {
  PasswordEncryptionError,
  PasswordTransportCrypto,
  encryptPasswordForTransport,
  generateLoginRsaPrivateKeyPem,
} from '../../framework/security/password_transport_crypto.js';
import {
  hashAccountPassword,
  validateNewAccountPassword,
  verifyAccountPassword,
} from '../../framework/security/passwords.js';
import {
  PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA,
  RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER,
} from './valkey_lua_test_helper.js';
import {createRateLimiterSuite} from '../../framework/web/rate_limit.js';
import {createRequestIdMiddleware} from '../../framework/web/middleware.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {
  AuthFlowConsumeError,
  consumeAuthFlowWithAction,
  createAuthFlow,
} from '../../services/user_service/repository/auth_flow_repository.js';
import {insertUser} from '../../services/user_service/repository/user_repository.js';
import {insertUserSession} from '../../services/user_service/repository/user_session_repository.js';
import {
  AuthCacheManager,
  UserAuthCachePendingError,
  UserSessionInactiveError,
  buildUserCacheKeys,
  deriveUserSessionCacheKey,
} from '../../services/user_service/service/auth_cache_service.js';

void PUBLISH_COMMITTED_USER_AUTH_VERSION_LUA;

describe('Phase 1 unit security, crypto, cache fencing, email, and rate-limiting invariants', () => {
  let pglite: PGlite;
  let db: DatabaseClient;

  beforeAll(async () => {
    pglite = new PGlite();
    db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });
  });

  afterAll(async () => {
    await pglite.close();
  });

  it('isolates the 5 HMAC signing key domains and prevents invalid internal JWT fallthrough', async () => {
    const secret = 'phase1-hmac-secret';
    const purposes = [
      'access',
      'refresh',
      'refresh-rotate',
      'security_proof',
      'verification-context',
    ] as const;
    const digests = new Set(
      purposes.map((p) =>
        Buffer.from(deriveAuthSigningKey(secret, p)).toString('hex'),
      ),
    );
    expect(digests.size).toBe(5);

    const validJwt = await issueAccessToken(secret, {
      userId: 7,
      sessionId: 'sid-123',
      userAuthVersion: 2,
      sessionVersion: 3,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    const parsedValid = await parseConsoleAccessToken(
      secret,
      `Bearer ${validJwt}`,
    );
    expect(parsedValid).toMatchObject({
      kind: 'valid',
      claims: {userId: 7, sid: 'sid-123', uv: 2, sv: 3},
    });

    // Wrong signing secret on an internal JWT MUST return 'invalid_internal', NEVER 'external'!
    const parsedBadSig = await parseConsoleAccessToken(
      'wrong-secret',
      `Bearer ${validJwt}`,
    );
    expect(parsedBadSig.kind).toBe('invalid_internal');

    // Expired internal JWT MUST return 'expired', NEVER 'external'!
    const expiredJwt = await issueAccessToken(secret, {
      userId: 7,
      sessionId: 'sid-123',
      ttlSeconds: 10,
      nowSeconds: Math.floor(Date.now() / 1000) - 60,
    });
    const parsedExpired = await parseConsoleAccessToken(
      secret,
      `Bearer ${expiredJwt}`,
    );
    expect(parsedExpired.kind).toBe('expired');

    // External PAT / API key strings classify as 'external' for future PAT/relay handlers.
    const parsedExternal = await parseConsoleAccessToken(
      secret,
      'Bearer sk-test-relay-key',
    );
    expect(parsedExternal).toEqual({
      kind: 'external',
      rawToken: 'sk-test-relay-key',
    });
  });

  it('validates 8..128 UTF-8 passwords without trimming and enforces Argon2id/bcrypt bounds', async () => {
    // Leading and trailing spaces are preserved and counted!
    expect(validateNewAccountPassword('  6chars')).toBeUndefined();
    expect(validateNewAccountPassword('short7!')).toBeDefined();
    expect(validateNewAccountPassword('a'.repeat(129))).toBeDefined();

    const argonHash = await hashAccountPassword('  spacedPass!  ', 'argon2id', {
      memory: 64,
      passes: 1,
      parallelism: 1,
    });
    expect(await verifyAccountPassword('  spacedPass!  ', argonHash)).toBe(
      true,
    );
    expect(await verifyAccountPassword('spacedPass!', argonHash)).toBe(false);

    // Reject > 72 UTF-8 bytes under bcrypt
    await expect(hashAccountPassword('x'.repeat(73), 'bcrypt')).rejects.toThrow(
      /72|Long passwords/,
    );

    const bcryptHash = await hashAccountPassword('ValidBcrypt123!', 'bcrypt');
    expect(await verifyAccountPassword('ValidBcrypt123!', bcryptHash)).toBe(
      true,
    );

    // Reject oversized untrusted Argon2 memory parameter before KDF
    const maliciousPhc = argonHash.replace('m=64,t=1,p=1', 'm=1048576,t=5,p=4');
    expect(await verifyAccountPassword('  spacedPass!  ', maliciousPhc)).toBe(
      false,
    );
  });

  it('round-trips legacy RSA-OAEP-SHA256 and v2 hybrid AES-256-GCM password envelopes', () => {
    const pem = generateLoginRsaPrivateKeyPem();
    const cryptoSvc = new PasswordTransportCrypto(true, pem);
    const info = cryptoSvc.getPublicKeyInfo();
    expect(info.enabled).toBe(true);
    if (!info.enabled) {
      return;
    }
    expect(info.kid).toMatch(/^[0-9a-f]{32}$/);

    // 1. Legacy direct RSA-OAEP-SHA256
    const legacyCipher = encryptPasswordForTransport(
      'DirectOaepPass!123',
      info.public_key,
      info.kid,
      'legacy',
    );
    expect(legacyCipher.startsWith('v2.')).toBe(false);
    expect(cryptoSvc.decryptPassword(legacyCipher, info.kid)).toBe(
      'DirectOaepPass!123',
    );

    // 2. v2 hybrid envelope (supports full 128 multibyte UTF-8 characters > 190 bytes!)
    const unicodeLongPassword = '密码🔐'.repeat(25);
    const v2Cipher = encryptPasswordForTransport(
      unicodeLongPassword,
      info.public_key,
      info.kid,
      'v2',
    );
    expect(v2Cipher.startsWith('v2.')).toBe(true);
    expect(cryptoSvc.decryptPassword(v2Cipher, info.kid)).toBe(
      unicodeLongPassword,
    );

    // Wrong kid fails AAD / key check
    expect(() => cryptoSvc.decryptPassword(v2Cipher, '0'.repeat(32))).toThrow(
      PasswordEncryptionError,
    );

    // Tampered GCM tag fails authentication
    const tampered = `${v2Cipher.slice(0, -4)}AAAA`;
    expect(() => cryptoSvc.decryptPassword(tampered, info.kid)).toThrow(
      PasswordEncryptionError,
    );
  });

  it('preserves CacheMAC across Valkey Quota HINCRBY, enforces 3-key version fencing, and honors session tombstones', async () => {
    const clockMs = 1_700_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);

    const user = await insertUser(db, {
      username: 'cache_fenced_user',
      passwordHash: 'hash',
      quota: 500_000,
    });

    const authCache = new AuthCacheManager({
      db,
      valkey: valkeySim.client,
      sessionSecret: 'sess-secret',
      cryptoSecret: 'crypto-secret',
      syncFrequencySeconds: 60,
      nowMs: () => clockMs,
    });

    // Populate user:<id> into Valkey
    const loaded1 = await authCache.getUserCache(user.id);
    expect(loaded1?.quota).toBe(500_000);
    expect(loaded1?.authVersion).toBe(1);

    const keys = buildUserCacheKeys(user.id);
    const macBefore = await valkeySim.client.hget(keys.userKey, 'CacheMAC');
    expect(macBefore).toBeTruthy();

    // Mutate Quota in-place via HINCRBY Lua script -> CacheMAC MUST still verify without DB reload!
    await authCache.applyUserQuotaDelta(user.id, -125_000);
    const macAfter = await valkeySim.client.hget(keys.userKey, 'CacheMAC');
    expect(macAfter).toBe(macBefore);

    const loadedAfterDeduction = await authCache.getUserCache(user.id);
    expect(loadedAfterDeduction?.quota).toBe(375_000);

    // Tampering with Role inside Valkey hash invalidates CacheMAC -> fails closed and reloads Role=1 from DB!
    valkeySim.hashes.get(keys.userKey)!.Role = '100';
    const reloadedSafe = await authCache.getUserCache(user.id);
    expect(reloadedSafe?.role).toBe(1);

    // Pending version fence blocks stale writes and fails closed when DB snapshot lags fence
    await authCache.setUserAuthVersionFence(user.id, 5);
    await expect(authCache.getUserCache(user.id)).rejects.toThrow(
      UserAuthCachePendingError,
    );

    // Session deny tombstone ('revoking') blocks Valkey reads WITHOUT falling back to PostgreSQL!
    const nowSec = Math.floor(clockMs / 1000);
    const sessionRow = await insertUserSession(db, {
      sid: '11111111-1111-4111-8111-111111111111',
      userId: user.id,
      version: 1,
      userAuthVersion: 1,
      status: 'active',
      refreshHash: 'a'.repeat(64),
      loginMethod: 'password',
      createdAt: nowSec,
      lastActiveAt: nowSec,
      expiresAt: nowSec + 3600,
    });

    await authCache.writeActiveSessionCache(sessionRow);
    expect((await authCache.getUserSessionCached(sessionRow.sid))?.status).toBe(
      'active',
    );

    // Write 'revoking' tombstone while DB row is still 'active' -> must throw UserSessionInactiveError!
    await authCache.writeSessionDenyTombstone(
      sessionRow,
      'revoking',
      nowSec,
      'refresh_reuse',
    );
    const sessionCacheKey = deriveUserSessionCacheKey(
      'sess-secret',
      sessionRow.sid,
    );
    expect(await valkeySim.client.hget(sessionCacheKey, 'Status')).toBe(
      'revoking',
    );
    await expect(
      authCache.getUserSessionCached(sessionRow.sid),
    ).rejects.toThrow(UserSessionInactiveError);
  });

  it('consumes auth_flows atomically in one transaction and rolls back consumed_at on action error', async () => {
    const secret = 'flow-secret';
    const {token} = await createAuthFlow(db, secret, {
      purpose: 'step_up',
      ttlSeconds: 300,
      userId: 1,
    });

    // Action throws -> transaction rolls back consumed_at!
    await expect(
      consumeAuthFlowWithAction(
        db,
        secret,
        {token, purpose: 'step_up', userId: 1},
        async () => {
          throw new Error('simulated downstream failure');
        },
      ),
    ).rejects.toThrow('simulated downstream failure');

    // Subsequent consumption succeeds because previous tx rolled back!
    const result = await consumeAuthFlowWithAction(
      db,
      secret,
      {token, purpose: 'step_up', userId: 1},
      async (_tx, flow) => flow.purpose,
    );
    expect(result).toBe('step_up');

    // Second consumption of the same token fails with 'consumed'!
    await expect(
      consumeAuthFlowWithAction(
        db,
        secret,
        {token, purpose: 'step_up', userId: 1},
        async () => 'never',
      ),
    ).rejects.toMatchObject({
      name: 'AuthFlowConsumeError',
      kind: 'consumed',
    } satisfies Partial<AuthFlowConsumeError>);
  });

  it('delivers email via SMTP (STARTTLS + NTLM v2) and Resend (never falling back), and enforces email policy', async () => {
    // Verify RFC 1320 MD4 vector ("abc" -> a448017aaf21d8525fc10ae87aa6729d)
    expect(computeMd4(Buffer.from('abc', 'ascii')).toString('hex')).toBe(
      'a448017aaf21d8525fc10ae87aa6729d',
    );

    const negotiate = buildNtlmNegotiateMessage();
    expect(negotiate.subarray(0, 8).toString('ascii')).toBe('NTLMSSP\0');

    // Construct a synthetic NTLMSSP Type 2 challenge
    const challenge = Buffer.alloc(48);
    Buffer.from('NTLMSSP\0', 'ascii').copy(challenge, 0);
    challenge.writeUInt32LE(2, 8);
    challenge.writeUInt32LE(0x00080201, 20);
    Buffer.from('12345678', 'ascii').copy(challenge, 24);
    const authMsg = buildNtlmAuthenticateMessage(
      challenge,
      'CORP\\svc_mail',
      'SecretMailPass!',
    );
    expect(authMsg.readUInt32LE(8)).toBe(3);

    // Test full SMTP STARTTLS + AUTH NTLM dialogue over an in-memory duplex pair
    const optionCenter = new OptionCenter();
    await optionCenter.updateOptionsBatch(db, [
      {key: 'EmailProvider', value: 'smtp'},
      {key: 'SMTPServer', value: 'smtp.corp.internal'},
      {key: 'SMTPPort', value: '587'},
      {key: 'SMTPStartTLSEnabled', value: 'true'},
      {key: 'SMTPAccount', value: 'CORP\\mailer@corp.internal'},
      {key: 'SMTPFrom', value: 'mailer@corp.internal'},
      {key: 'SMTPToken', value: 'NtlmSecret!'},
      {key: 'EmailDomainRestrictionEnabled', value: 'true'},
      {key: 'EmailDomainWhitelist', value: 'allowed.org'},
      {key: 'EmailAliasRestrictionEnabled', value: 'true'},
    ]);

    // Email policy checks: domain allowlist + alias '+' and '.' rejection
    expect(() =>
      validateAccountEmailPolicy('user@blocked.org', optionCenter),
    ).toThrow();
    expect(() =>
      validateAccountEmailPolicy('user+tag@allowed.org', optionCenter),
    ).toThrow();
    expect(() =>
      validateAccountEmailPolicy('first.last@allowed.org', optionCenter),
    ).toThrow();
    expect(
      validateAccountEmailPolicy('cleanuser@allowed.org', optionCenter),
    ).toBe('cleanuser@allowed.org');

    const receivedCommands: string[] = [];
    const createMockSmtpSocket = (postTls: boolean): PassThrough => {
      const clientSide = new PassThrough();
      let inData = false;
      const origWrite = clientSide.write.bind(clientSide);
      clientSide.write = ((chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        receivedCommands.push(text.trim());
        queueMicrotask(() => {
          if (inData) {
            inData = false;
            origWrite('250 2.0.0 Queued\r\n');
            return;
          }
          if (text.startsWith('EHLO')) {
            if (!postTls) {
              origWrite('250-smtp.corp.internal\r\n250 STARTTLS\r\n');
            } else {
              origWrite('250-smtp.corp.internal\r\n250 AUTH NTLM\r\n');
            }
          } else if (text.startsWith('STARTTLS')) {
            origWrite('220 Ready to start TLS\r\n');
          } else if (text.startsWith('AUTH NTLM ')) {
            origWrite(`334 ${challenge.toString('base64')}\r\n`);
          } else if (
            text.startsWith('MAIL FROM:') ||
            text.startsWith('RCPT TO:')
          ) {
            origWrite('250 OK\r\n');
          } else if (text.startsWith('DATA')) {
            inData = true;
            origWrite('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (text.startsWith('QUIT')) {
            origWrite('221 Bye\r\n');
          } else {
            origWrite('235 Authentication successful\r\n');
          }
        });
        return true;
      }) as typeof clientSide.write;

      if (!postTls) {
        queueMicrotask(() => {
          origWrite('220 smtp.corp.internal ESMTP\r\n');
        });
      }
      return clientSide;
    };

    const dialer: SmtpSocketDialer = {
      async connectPlain() {
        return createMockSmtpSocket(false);
      },
      async connectTls() {
        return createMockSmtpSocket(true);
      },
      async upgradeStartTls() {
        return createMockSmtpSocket(true);
      },
    };

    const codeCache = new HybridCache<string>({
      namespace: 'test:email-codes',
      codec: stringCodec,
      janitorIntervalMs: 0,
    });
    const emailSvc = new EmailService({
      optionCenter,
      codeCache,
      smtpDialer: dialer,
      fetchFn: async () =>
        new Response(JSON.stringify({message: 'Resend quota exceeded'}), {
          status: 429,
        }),
    });

    await emailSvc.sendRegistrationVerificationEmail(
      'cleanuser@allowed.org',
      'a1b2c3',
      'zh-CN',
    );
    expect(receivedCommands.some((c) => c === 'STARTTLS')).toBe(true);
    expect(receivedCommands.some((c) => c.startsWith('AUTH NTLM '))).toBe(true);

    // Switch to Resend with failing 429 -> MUST fail without falling back to SMTP!
    const smtpCountBefore = receivedCommands.length;
    await optionCenter.updateOptionsBatch(db, [
      {key: 'ResendApiKey', value: 're_test_123'},
      {key: 'ResendFrom', value: 'noreply@allowed.org'},
      {key: 'EmailProvider', value: 'resend'},
    ]);
    await expect(
      emailSvc.sendRegistrationVerificationEmail(
        'cleanuser@allowed.org',
        '123456',
        'en-US',
      ),
    ).rejects.toThrow(/Resend email delivery failed/);
    expect(receivedCommands.length).toBe(smtpCountBefore);
    codeCache.dispose();
  });

  it('fails closed (500) on Valkey rate-limit outage for API tiers while falling back to memory for EmailVerification', async () => {
    const brokenValkey: ValkeyClientLike = {
      async get() {
        throw new Error('Valkey down');
      },
      async mget() {
        throw new Error('Valkey down');
      },
      async set() {
        throw new Error('Valkey down');
      },
      async del() {
        throw new Error('Valkey down');
      },
      async hget() {
        throw new Error('Valkey down');
      },
      async hgetall() {
        throw new Error('Valkey down');
      },
      async eval() {
        throw new Error('Valkey down');
      },
      async scan() {
        throw new Error('Valkey down');
      },
      pipeline(): ValkeyPipelineLike {
        return {
          unlink() {
            return this;
          },
          async exec() {
            throw new Error('Valkey down');
          },
        };
      },
      async ping() {
        throw new Error('Valkey down');
      },
      async quit() {
        return 'OK';
      },
      disconnect() {},
    };

    const config = loadAppConfig({SESSION_SECRET: 'rl-secret'});
    const suite = createRateLimiterSuite({
      settings: config.rateLimits,
      valkey: brokenValkey,
    });

    const miniApp = express();
    miniApp.use(createRequestIdMiddleware());
    miniApp.get('/critical', suite.critical, (_req, res) => {
      res.status(200).json({ok: true});
    });
    miniApp.get('/ev', suite.emailVerification, (_req, res) => {
      res.status(200).json({ok: true});
    });

    // Critical fails closed with 500 when Valkey is down
    await request(miniApp).get('/critical').expect(500);

    // EmailVerification falls back to in-memory limiter (allows 2 / 30s, rejects 3rd with 429)
    await request(miniApp).get('/ev').expect(200);
    await request(miniApp).get('/ev').expect(200);
    const thirdEv = await request(miniApp).get('/ev').expect(429);
    expect(thirdEv.headers['retry-after']).toBe('30');
    expect(thirdEv.body.success).toBe(false);

    suite.dispose();
  });
});
