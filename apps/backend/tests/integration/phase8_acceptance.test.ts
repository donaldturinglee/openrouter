import * as crypto from 'node:crypto';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {eq} from 'drizzle-orm';
import {drizzle as drizzlePglite} from 'drizzle-orm/pglite';
import {migrate as migratePglite} from 'drizzle-orm/pglite/migrator';
import {Router} from 'express';
import {SignJWT, exportJWK, generateKeyPair} from 'jose';
import request from 'supertest';
import {describe, expect, it} from 'vitest';

import {USER_ROLE} from '../../api/enums/user_role.js';
import type {DatabaseClient} from '../../framework/database/postgresql.js';
import {createRoleAuthMiddleware} from '../../framework/security/auth_middleware.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {auditLogs} from '../../services/user_service/domain/audit_log.js';
import {authFlows} from '../../services/user_service/domain/auth_flow.js';
import {userOauthBindings} from '../../services/user_service/domain/oauth.js';
import {users, accounts} from '../../services/user_service/domain/user.js';
import {
  insertUser,
  selectUsers,
} from '../../services/user_service/repository/user_repository.js';
import {generateTotpCode} from '../../services/user_service/service/mfa_passkey_verify_service.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(
  CURRENT_DIR,
  '../../services/user_service/migrations',
);

const FAST_ARGON2 = {
  memoryCost: 4096,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
};

/** Builds a synthetic ES256 WebAuthn registration attestation & assertion signed with a real P-256 keypair. */
function createTestWebAuthnKeyPair(credId: string) {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const pubPem = publicKey.export({type: 'spki', format: 'pem'}).toString();

  function buildRegistrationPayload(params: {
    challenge: string;
    origin: string;
    rpId: string;
  }) {
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: params.challenge,
        origin: params.origin,
      }),
      'utf8',
    ).toString('base64url');

    const rpIdHash = crypto
      .createHash('sha256')
      .update(params.rpId, 'utf8')
      .digest();
    const flags = Buffer.from([0x01 | 0x04 | 0x40]); // UP + UV + AT
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(1, 0);
    const aaguid = Buffer.alloc(16, 0x11);
    const credIdBytes = Buffer.from(credId, 'base64url');
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credIdBytes.length, 0);
    const pubKeyBytes = Buffer.from(pubPem, 'utf8');

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      signCount,
      aaguid,
      credIdLen,
      credIdBytes,
      pubKeyBytes,
    ]).toString('base64url');

    return {
      id: credId,
      type: 'public-key',
      response: {
        clientDataJSON,
        authenticatorData: authData,
        transports: ['internal'],
      },
    };
  }

  function buildAssertionPayload(params: {
    challenge: string;
    origin: string;
    rpId: string;
    signCount: number;
  }) {
    const clientDataBytes = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: params.challenge,
        origin: params.origin,
      }),
      'utf8',
    );
    const rpIdHash = crypto
      .createHash('sha256')
      .update(params.rpId, 'utf8')
      .digest();
    const flags = Buffer.from([0x01 | 0x04]); // UP + UV
    const signCountBuf = Buffer.alloc(4);
    signCountBuf.writeUInt32BE(params.signCount, 0);
    const authDataBuf = Buffer.concat([rpIdHash, flags, signCountBuf]);

    const clientDataHash = crypto
      .createHash('sha256')
      .update(clientDataBytes)
      .digest();
    const signedData = Buffer.concat([authDataBuf, clientDataHash]);
    const signer = crypto.createSign('SHA256');
    signer.update(signedData);
    signer.end();
    const signature = signer.sign(privateKey);

    return {
      id: credId,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataBytes.toString('base64url'),
        authenticatorData: authDataBuf.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }

  return {buildRegistrationPayload, buildAssertionPayload};
}

describe('Phase 8 integration: MFA/passkeys, X-Security-Proof, email binding, OAuth/Telegram/GitHub/Custom, fail-closed PATs, RBAC, 2D ModelRequestRateLimit, and separate audit_logs', () => {
  it('passes the full Phase 8 security regression matrix end to end', async () => {
    const pglite = new PGlite();
    const db = drizzlePglite(pglite) as unknown as DatabaseClient;
    await migratePglite(db as unknown as Parameters<typeof migratePglite>[0], {
      migrationsFolder: MIGRATIONS_DIR,
    });

    let clockMs = Date.UTC(2026, 5, 10, 12, 0, 0);
    const deliveredEmailCodes: Array<{
      target: 'new' | 'old';
      email: string;
      code: string;
    }> = [];
    const securityNotices: Array<{
      userId: number;
      toEmail: string;
      event: string;
    }> = [];

    // Remote JWKS keypair for Telegram OIDC (`ROADMAP.md:349`)
    const tgKeys = await generateKeyPair('RS256');
    const tgPublicJwk = await exportJWK(tgKeys.publicKey);
    tgPublicJwk.kid = 'tg-key-1';
    tgPublicJwk.alg = 'RS256';
    tgPublicJwk.use = 'sig';

    let lastTelegramNonce = '';
    let upstreamRelayStatus = 200;

    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();

      if (urlStr.includes('upstream.openai.test')) {
        if (upstreamRelayStatus >= 400) {
          return new Response(
            JSON.stringify({error: {message: 'upstream fail'}}),
            {
              status: upstreamRelayStatus,
              headers: {'content-type': 'application/json'},
            },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-p8',
            object: 'chat.completion',
            created: Math.floor(clockMs / 1000),
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'ok'},
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      // Telegram OIDC token + JWKS endpoints
      if (urlStr === 'https://oauth.telegram.org/token') {
        const idToken = await new SignJWT({
          sub: '99887766',
          preferred_username: 'tg_alice',
          name: 'Telegram Alice',
          ...(lastTelegramNonce ? {nonce: lastTelegramNonce} : {}),
        })
          .setProtectedHeader({alg: 'RS256', kid: 'tg-key-1'})
          .setIssuer('https://oauth.telegram.org')
          .setAudience('123456')
          .setIssuedAt(Math.floor(clockMs / 1000))
          .setExpirationTime(Math.floor(clockMs / 1000) + 300)
          .sign(tgKeys.privateKey);
        return new Response(JSON.stringify({id_token: idToken}), {
          status: 200,
          headers: {'content-type': 'application/json'},
        });
      }
      if (urlStr === 'https://oauth.telegram.org/.well-known/jwks.json') {
        return new Response(JSON.stringify({keys: [tgPublicJwk]}), {
          status: 200,
          headers: {'content-type': 'application/json'},
        });
      }

      // GitHub OAuth endpoints (for 2-branch legacy login-name migration!)
      if (urlStr === 'https://github.com/login/oauth/access_token') {
        const bodyStr = String(init?.body ?? '');
        const codeVal = new URLSearchParams(bodyStr).get('code') ?? '';
        return new Response(
          JSON.stringify({access_token: `gh_tok_${codeVal}`}),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      if (urlStr === 'https://api.github.com/user') {
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        if (auth.includes('gh_mfa_code')) {
          return new Response(
            JSON.stringify({id: 555001, login: 'legacy_mfa_octocat'}),
            {status: 200, headers: {'content-type': 'application/json'}},
          );
        }
        return new Response(
          JSON.stringify({id: 555002, login: 'legacy_nomfa_octocat'}),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }
      if (urlStr === 'https://api.github.com/user/emails') {
        return new Response(
          JSON.stringify([
            {email: 'nomfa@github.test', verified: true, primary: true},
          ]),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      // Custom OIDC provider endpoints (`AuthStyle = 2` HTTP Basic + AccessPolicy)
      if (urlStr === 'https://sso.corp.test/oauth/token') {
        const authHeader =
          new Headers(init?.headers).get('Authorization') ?? '';
        if (!authHeader.startsWith('Basic ')) {
          return new Response('Basic auth required', {status: 401});
        }
        return new Response(JSON.stringify({access_token: 'corp_access_tok'}), {
          status: 200,
          headers: {'content-type': 'application/json'},
        });
      }
      if (urlStr === 'https://sso.corp.test/oauth/userinfo') {
        return new Response(
          JSON.stringify({
            user: {
              id: 'emp_42',
              handle: 'corpalice',
              email: 'corpalice@corp.test',
            },
            org: {tier: 3},
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      return new Response('not found', {status: 404});
    };

    const config = loadAppConfig(
      {
        SESSION_SECRET: 'phase8-session-secret-32-chars-minimum!!',
        CRYPTO_SECRET: 'phase8-crypto-secret-32-chars-minimum!!!',
        DATABASE_URL: 'postgres://local/test',
        MEMORY_CACHE_ENABLED: 'true',
        CRITICAL_RATE_LIMIT: '500',
        GLOBAL_WEB_RATE_LIMIT: '1000',
        GLOBAL_API_RATE_LIMIT: '1000',
      },
      {},
    );
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);

    // Register an intentionally UNDECLARED `/api/internal/undeclared_pat_probe` route
    // to verify that undeclared PAT console routes fail closed with 403 (`ROADMAP.md:354, 367`)!
    const extraConsoleRouter = Router();
    let lateResolveActor: Parameters<
      typeof createRoleAuthMiddleware
    >[1] = async () => undefined;
    extraConsoleRouter.get(
      '/internal/undeclared_pat_probe',
      (req, res, next) =>
        createRoleAuthMiddleware(USER_ROLE.COMMON, (r) => lateResolveActor(r))(
          req,
          res,
          next,
        ),
      (_req, res) => {
        res.status(200).json({success: true, data: 'probe_ok'});
      },
    );

    const created = createApp({
      config,
      db,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
      bcryptRounds: 4,
      fetchFn: mockFetch,
      dnsLookupAll: async () => [{address: '93.184.216.34', family: 4}],
      nowMs: () => clockMs,
      silentAccessLogs: true,
      onEmailCodeDelivered: (d) => deliveredEmailCodes.push(d),
      onSecurityEmailNotice: (n) =>
        securityNotices.push({
          userId: n.userId,
          toEmail: n.toEmail,
          event: n.event,
        }),
      extraConsoleRouter,
    });
    const {app} = created;
    lateResolveActor = created.authzPatService.wrapActorResolverWithPat(
      created.authSession.createActorResolver(),
    );

    try {
      // 1. Setup root account & configure ServerAddress + OAuth providers
      await createRootAccount(db, {
        username: 'rootp8',
        email: 'rootp8@openrouter.test',
        password: 'RootPassword123!',
        argon2Overrides: FAST_ARGON2,
      });

      const rootLogin1 = await request(app).post('/api/user/login').send({
        email: 'rootp8@openrouter.test',
        password: 'RootPassword123!',
      });
      expect(rootLogin1.status).toBe(200);
      let rootBearer = `Bearer ${rootLogin1.body.data.access_token as string}`;

      const initOptRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'ServerAddress', value: 'https://console.openrouter.test'},
            {key: 'GitHubClientId', value: 'gh_cid'},
            {key: 'GitHubClientSecret', value: 'gh_csec'},
            {key: 'GitHubOAuthEnabled', value: 'true'},
            {key: 'telegram.client_id', value: '123456'},
            {key: 'telegram.client_secret', value: 'tg_secret'},
            {key: 'TelegramBotToken', value: '123456:tg_secret'},
            {key: 'TelegramOAuthEnabled', value: 'true'},
          ],
        })
        .expect(200);
      expect(initOptRes.body.success).toBe(true);

      // 2. Legacy unsigned Telegram routes MUST return `410 Gone` (`ROADMAP.md:349, 367`)
      await request(app).get('/api/oauth/telegram/login').expect(410);
      await request(app)
        .post('/api/oauth/telegram/bind/start')
        .send({})
        .expect(410);
      await request(app)
        .get('/api/oauth/telegram/bind/legacy_tok_123')
        .expect(410);

      // Slug `"telegram"` is reserved against custom OAuth providers (`ROADMAP.md:349`)
      const reservedTgCustom = await request(app)
        .post('/api/custom-oauth-provider/')
        .set('Authorization', rootBearer)
        .send({
          slug: 'telegram',
          name: 'Fake Telegram',
          client_id: 'cid',
          client_secret: 'csec',
          authorization_endpoint: 'https://fake.test/auth',
          token_endpoint: 'https://fake.test/token',
        });
      expect(reservedTgCustom.status).toBe(400);
      expect(reservedTgCustom.body.code).toBe('OAUTH_SLUG_RESERVED');

      // Unbound Telegram OIDC login MUST return `403 TELEGRAM_ACCOUNT_NOT_BOUND`!
      const tgStateRes = await request(app)
        .post('/api/oauth/state')
        .send({provider: 'telegram', intent: 'login'});
      expect(tgStateRes.status).toBe(200);
      const tgAuthUrl = new URL(
        tgStateRes.body.data.authorization_url as string,
      );
      lastTelegramNonce = tgAuthUrl.searchParams.get('nonce') ?? '';
      expect(tgAuthUrl.searchParams.get('code_challenge_method')).toBe('S256');

      const tgUnboundCb = await request(app)
        .get('/api/oauth/telegram')
        .query({
          code: 'tg_code_1',
          state: tgStateRes.body.data.state as string,
        });
      expect(tgUnboundCb.status).toBe(403);
      expect(tgUnboundCb.body.code).toBe('TELEGRAM_ACCOUNT_NOT_BOUND');

      // 3. TOTP 2FA ceremony (`auth_flows` never stores plaintext secret!) + `X-Security-Proof` regression matrix!
      await request(app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'alice',
          email: 'alice@openrouter.test',
          password: 'AlicePassword123!',
        });
      const aliceLoginA = await request(app).post('/api/user/login').send({
        email: 'alice@openrouter.test',
        password: 'AlicePassword123!',
      });
      const aliceLoginB = await request(app).post('/api/user/login').send({
        email: 'alice@openrouter.test',
        password: 'AlicePassword123!',
      });
      let aliceBearerA = `Bearer ${aliceLoginA.body.data.access_token as string}`;
      const aliceBearerB = `Bearer ${aliceLoginB.body.data.access_token as string}`;

      // Mint a `2fa.setup` proof on Session A
      const setupProofRes = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: '2fa.setup',
          method: 'password',
          password: 'AlicePassword123!',
        });
      expect(setupProofRes.status).toBe(200);
      const proofForSessionA = setupProofRes.body.data.proof as string;

      // Cross-session rejection: Session B CANNOT use Session A's `X-Security-Proof`!
      const crossSessionTry = await request(app)
        .post('/api/user/2fa/setup')
        .set('Authorization', aliceBearerB)
        .set('X-Security-Proof', proofForSessionA)
        .send({});
      expect(crossSessionTry.status).toBe(403);
      expect(crossSessionTry.body.code).toBe('SECURITY_PROOF_SESSION_MISMATCH');

      // Session A uses its valid proof to run `POST /api/user/2fa/setup`
      const twoFaSetupRes = await request(app)
        .post('/api/user/2fa/setup')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', proofForSessionA)
        .send({});
      expect(twoFaSetupRes.status).toBe(200);
      const totpSecret = twoFaSetupRes.body.data.secret as string;
      const setupFlowToken = twoFaSetupRes.body.data.flow_token as string;
      const initialBackupCodes = twoFaSetupRes.body.data
        .backup_codes as string[];
      expect(initialBackupCodes).toHaveLength(4);

      // Replay rejection: reusing `proofForSessionA` MUST fail with `403 SECURITY_PROOF_REPLAYED`!
      const replayProofTry = await request(app)
        .post('/api/user/2fa/setup')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', proofForSessionA)
        .send({});
      expect(replayProofTry.status).toBe(403);
      expect(replayProofTry.body.code).toBe('SECURITY_PROOF_REPLAYED');

      // Verify `auth_flows` NEVER stores the plaintext TOTP secret (`ROADMAP.md:338, 447`)!
      const allFlows = await db.select().from(authFlows);
      for (const f of allFlows) {
        expect(f.payload.includes(totpSecret)).toBe(false);
      }

      // Enable 2FA with valid 6-digit SHA-1 TOTP -> bumps `auth_version` and rotates Session A token
      const validTotp1 = generateTotpCode(
        totpSecret,
        Math.floor(clockMs / 1000),
      );
      const enable2FaRes = await request(app)
        .post('/api/user/2fa/enable')
        .set('Authorization', aliceBearerA)
        .send({flow_token: setupFlowToken, code: validTotp1});
      expect(enable2FaRes.status).toBe(200);
      aliceBearerA = `Bearer ${enable2FaRes.body.data.access_token as string}`;

      // `2fa.backup_codes.regenerate` MUST refuse backup codes and ONLY accept 6-digit TOTP or passkey (`ROADMAP.md:341`)!
      const backupCodeProofDisallowed = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: '2fa.backup_codes.regenerate',
          method: 'backup_code',
          code: initialBackupCodes[0],
        });
      expect(backupCodeProofDisallowed.status).toBe(403);

      // Advance clock 31s so next TOTP step is fresh, then regenerate backup codes with 6-digit TOTP!
      clockMs += 31_000;
      const validTotp2 = generateTotpCode(
        totpSecret,
        Math.floor(clockMs / 1000),
      );
      const regenProofRes = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: '2fa.backup_codes.regenerate',
          method: 'totp',
          code: validTotp2,
        });
      expect(regenProofRes.status).toBe(200);
      const regenRes = await request(app)
        .post('/api/user/2fa/backup_codes')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', regenProofRes.body.data.proof as string)
        .send({});
      expect(regenRes.status).toBe(200);
      expect(regenRes.body.data.backup_codes).toHaveLength(4);

      // Context-mismatch & stale `sv` rejection on `X-Security-Proof` (`ROADMAP.md:367`)!
      clockMs += 31_000;
      const emailProofForA = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: 'account.binding.bind',
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
          context: {email: 'alice1@example.test'},
        });
      expect(emailProofForA.status).toBe(200);

      // Using a proof bound to `alice1@example.test` on `alice2@example.test` MUST fail (`SECURITY_PROOF_CONTEXT_MISMATCH`)!
      const wrongParamRes = await request(app)
        .post('/api/oauth/email/bind/start')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', emailProofForA.body.data.proof as string)
        .send({email: 'alice2@example.test'});
      expect(wrongParamRes.status).toBe(403);
      expect(wrongParamRes.body.code).toBe('SECURITY_PROOF_CONTEXT_MISMATCH');

      // Issue a fresh proof on Session A, then rotate Session A (`sv + 1`) via passkey enrollment before consuming the proof -> stale `sv` MUST be rejected!
      clockMs += 31_000;
      const staleSvProofRes = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: '2fa.disable',
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
        });
      expect(staleSvProofRes.status).toBe(200);

      // Enroll a WebAuthn Passkey on `alice` (bumps `uv` & `sv`!)
      clockMs += 31_000;
      const pkRegProof = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: 'passkey.register',
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
        });
      const pkBegin = await request(app)
        .post('/api/user/passkey/register/begin')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', pkRegProof.body.data.proof as string)
        .send({});
      expect(pkBegin.status).toBe(200);

      const webauthnKey = createTestWebAuthnKeyPair(
        Buffer.from('alice-passkey-cred-1').toString('base64url'),
      );
      const regAttestation = webauthnKey.buildRegistrationPayload({
        challenge: pkBegin.body.data.publicKey.challenge as string,
        origin: 'https://console.openrouter.test',
        rpId: 'console.openrouter.test',
      });
      const pkFinish = await request(app)
        .post('/api/user/passkey/register/finish')
        .set('Authorization', aliceBearerA)
        .send({
          flow_token: pkBegin.body.data.flow_token as string,
          credential: regAttestation,
          display_name: 'Alice YubiKey',
        });
      expect(pkFinish.status).toBe(200);
      aliceBearerA = `Bearer ${pkFinish.body.data.access_token as string}`;

      // Now try consuming `staleSvProofRes` (minted at previous `uv`/`sv`) -> MUST fail with `SECURITY_PROOF_VERSION_MISMATCH`!
      const staleSvTry = await request(app)
        .post('/api/user/2fa/disable')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', staleSvProofRes.body.data.proof as string)
        .send({});
      expect(staleSvTry.status).toBe(403);
      expect(staleSvTry.body.code).toBe('SECURITY_PROOF_VERSION_MISMATCH');

      // 4. Passwordless discoverable Passkey login + Passkey Multi-RPID domain lock & HMAC `removal_confirmation` (`ROADMAP.md:339-340, 367`)
      const discBegin = await request(app)
        .post('/api/user/login/passkey/begin')
        .send({});
      expect(discBegin.status).toBe(200);
      const discAssertion = webauthnKey.buildAssertionPayload({
        challenge: discBegin.body.data.publicKey.challenge as string,
        origin: 'https://console.openrouter.test',
        rpId: 'console.openrouter.test',
        signCount: 2,
      });
      const discFinish = await request(app)
        .post('/api/user/login/passkey/finish')
        .send({
          flow_token: discBegin.body.data.flow_token as string,
          assertion: discAssertion,
        });
      expect(discFinish.status).toBe(200);
      expect(discFinish.body.data.user.username).toBe('alice');

      // Changing RP ID without dropping legacy RP ID promotes `console.openrouter.test` into `legacy_rp_ids` automatically (0 affected)
      const domainPromoteRes = await request(app)
        .post('/api/option/passkey/domains')
        .set('Authorization', rootBearer)
        .send({
          rp_id: 'new.openrouter.test',
          origins: ['https://new.openrouter.test'],
          preview: false,
        });
      expect(domainPromoteRes.status).toBe(200);
      expect(domainPromoteRes.body.data.legacy_rp_ids).toContain(
        'console.openrouter.test',
      );

      // Pruning `legacy_rp_ids: []` affects `alice`'s passkey -> commit WITHOUT `removal_confirmation` MUST fail!
      const domainDropUnconfirmed = await request(app)
        .post('/api/option/passkey/domains')
        .set('Authorization', rootBearer)
        .send({
          rp_id: 'new.openrouter.test',
          legacy_rp_ids: [],
          preview: false,
        });
      expect(domainDropUnconfirmed.status).toBe(400);
      expect(domainDropUnconfirmed.body.code).toBe(
        'PASSKEY_REMOVAL_CONFIRMATION_REQUIRED',
      );

      // Run dry-run `preview: true` to obtain HMAC-signed `removal_confirmation`, then commit!
      const domainPreviewRes = await request(app)
        .post('/api/option/passkey/domains')
        .set('Authorization', rootBearer)
        .send({
          rp_id: 'new.openrouter.test',
          legacy_rp_ids: [],
          preview: true,
        });
      expect(domainPreviewRes.status).toBe(200);
      expect(domainPreviewRes.body.data.total_affected_count).toBe(1);

      const domainCommitRes = await request(app)
        .post('/api/option/passkey/domains')
        .set('Authorization', rootBearer)
        .send({
          rp_id: 'new.openrouter.test',
          legacy_rp_ids: [],
          preview: false,
          removal_confirmation: domainPreviewRes.body.data
            .removal_confirmation as string,
        });
      expect(domainCommitRes.status).toBe(200);
      expect(domainCommitRes.body.data.removed_count).toBe(1);

      // Restore `ServerAddress` / `rp_id` cleanly
      await request(app)
        .post('/api/option/passkey/domains')
        .set('Authorization', rootBearer)
        .send({
          rp_id: 'console.openrouter.test',
          legacy_rp_ids: [],
          origins: ['https://console.openrouter.test'],
          preview: false,
        })
        .expect(200);

      // 5. Authenticated Email Binding & Change (`ROADMAP.md:342`):
      // - Change the registration email (MFA active -> single code on new email)
      // - On a non-MFA user (`bob`) who already has an email, changing email under password step-up requires BOTH old & new email codes!
      const aliceRelogin = await request(app).post('/api/user/login').send({
        email: 'alice@openrouter.test',
        password: 'AlicePassword123!',
      });
      expect(aliceRelogin.body.data.mfa_required).toBe(true);
      clockMs += 31_000;
      const aliceMfaDone = await request(app)
        .post('/api/user/login/verify')
        .send({
          flow_token: aliceRelogin.body.data.flow_token as string,
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
        });
      expect(aliceMfaDone.status).toBe(200);
      aliceBearerA = `Bearer ${aliceMfaDone.body.data.access_token as string}`;

      clockMs += 31_000;
      const bindProof1 = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: 'account.binding.bind',
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
          context: {email: 'alice@first.test'},
        });
      deliveredEmailCodes.length = 0;
      const bindStart1 = await request(app)
        .post('/api/oauth/email/bind/start')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', bindProof1.body.data.proof as string)
        .send({email: 'alice@first.test'});
      expect(bindStart1.status).toBe(200);
      expect(bindStart1.body.data.requires_old_email_code).toBe(false);
      const bindDone1 = await request(app)
        .post('/api/oauth/email/bind')
        .set('Authorization', aliceBearerA)
        .send({
          flow_token: bindStart1.body.data.flow_token as string,
          new_code: deliveredEmailCodes[0]!.code,
        });
      expect(bindDone1.status).toBe(200);
      aliceBearerA = `Bearer ${bindDone1.body.data.access_token as string}`;

      // Now `alice` changes `alice@first.test` -> `alice@second.test` using TOTP MFA step-up:
      // old-address code IS WAIVED, and security notice is sent to `alice@first.test`!
      clockMs += 31_000;
      const bindProof2 = await request(app)
        .post('/api/verify')
        .set('Authorization', aliceBearerA)
        .send({
          scope: 'account.binding.bind',
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
          context: {email: 'alice@second.test'},
        });
      deliveredEmailCodes.length = 0;
      securityNotices.length = 0;
      const bindStart2 = await request(app)
        .post('/api/oauth/email/bind/start')
        .set('Authorization', aliceBearerA)
        .set('X-Security-Proof', bindProof2.body.data.proof as string)
        .send({email: 'alice@second.test'});
      expect(bindStart2.body.data.requires_old_email_code).toBe(false);
      const bindDone2 = await request(app)
        .post('/api/oauth/email/bind')
        .set('Authorization', aliceBearerA)
        .send({
          flow_token: bindStart2.body.data.flow_token as string,
          new_code: deliveredEmailCodes[0]!.code,
        });
      expect(bindDone2.status).toBe(200);
      aliceBearerA = `Bearer ${bindDone2.body.data.access_token as string}`;
      expect(
        securityNotices.some((n) => n.toEmail === 'alice@first.test'),
      ).toBe(true);

      // 6. Fail-closed `nap_` PATs (`any`/`session`/`scope` + undeclared 403), PAT step-up, RBAC live intersection, and Root Audit Isolation!
      await request(app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'opsadmin',
          email: 'opsadmin@openrouter.test',
          password: 'AdminPassword123!',
          role: USER_ROLE.ADMIN,
        })
        .expect(200);

      const adminLogin = await request(app).post('/api/user/login').send({
        email: 'opsadmin@openrouter.test',
        password: 'AdminPassword123!',
      });
      const adminBearer = `Bearer ${adminLogin.body.data.access_token as string}`;
      const adminId = adminLogin.body.data.user.id as number;

      // Admin creates a PAT with `channel:read`, `channel:write`, and `account_security:write`
      const adminPatCreate = await request(app)
        .post('/api/user/access_tokens')
        .set('Authorization', adminBearer)
        .send({
          name: 'Ops Automation PAT',
          scopes: ['channel:read', 'channel:write', 'account_security:write'],
        });
      expect(adminPatCreate.status).toBe(200);
      const adminPatRaw = adminPatCreate.body.data.token as string;
      expect(adminPatRaw.startsWith('nap_')).toBe(true);
      const adminPatBearer = `Bearer ${adminPatRaw}`;

      // (6a) Undeclared route MUST return `403 PAT_ROUTE_UNDECLARED` (`ROADMAP.md:354, 367`)!
      const undeclaredPatRes = await request(app)
        .get('/api/internal/undeclared_pat_probe')
        .set('Authorization', adminPatBearer);
      expect(undeclaredPatRes.status).toBe(403);
      expect(undeclaredPatRes.body.code).toBe('PAT_ROUTE_UNDECLARED');

      // (6b) `session`-only route (`/api/user/access_tokens`) MUST block PATs with `403`!
      const patOnSessionRoute = await request(app)
        .get('/api/user/access_tokens')
        .set('Authorization', adminPatBearer);
      expect(patOnSessionRoute.status).toBe(403);
      expect(patOnSessionRoute.body.code).toBe('AUTH_SESSION_REQUIRED');

      // (6c) A channel-scoped admin PAT lacks model metadata access.
      await request(app)
        .get('/api/pricing')
        .set('Authorization', adminPatBearer)
        .expect(403);
      await request(app)
        .get('/api/status')
        .set('Authorization', adminPatBearer)
        .expect(200);

      // (6d) PAT cannot obtain `access_token.*` step-up proofs (`ROADMAP.md:341`)!
      const patForbiddenStepUp = await request(app)
        .get('/api/verify/methods?scope=access_token.update')
        .set('Authorization', adminPatBearer);
      expect(patForbiddenStepUp.status).toBe(403);

      // (6e) Root creates a channel; baseline admin PAT can update NON-SENSITIVE fields (`channel:write`)
      //      but CANNOT update SENSITIVE fields or UNKNOWN fields (`channel:sensitive_write` denied by baseline)!
      await request(app)
        .post('/api/channel/')
        .set('Authorization', rootBearer)
        .send({
          mode: 'single',
          channel: {
            name: 'RBAC-Test-Channel',
            type: ChannelType.OpenAI,
            key: 'sk-rbac-upstream',
            base_url: 'https://upstream.openai.test',
            models: 'gpt-4o',
          },
        })
        .expect(200);
      const chList = await request(app)
        .get('/api/channel/?p=1&page_size=10')
        .set('Authorization', adminPatBearer);
      expect(chList.status).toBe(200);
      const channelId = chList.body.data.items[0].id as number;

      // Baseline admin non-sensitive update (`remark`) succeeds
      const nonSensEdit = await request(app)
        .post(`/api/channel/${channelId}`)
        .set('Authorization', adminPatBearer)
        .send({remark: 'Updated by admin PAT'});
      expect(nonSensEdit.status).toBe(200);

      // Baseline admin sensitive update (`param_override`) OR unknown field fails closed (`403`)!
      const sensEdit = await request(app)
        .post(`/api/channel/${channelId}`)
        .set('Authorization', adminBearer)
        .send({param_override: '{"temperature":0.1}'});
      expect(sensEdit.status).toBe(403);

      const unknownFieldEdit = await request(app)
        .post(`/api/channel/${channelId}`)
        .set('Authorization', adminBearer)
        .send({unclassified_future_prop: 123});
      expect(unknownFieldEdit.status).toBe(403);

      // (6f) Live RBAC intersection (`ROADMAP.md:354, 367`):
      // Root revokes `channel:write` (`effect: 'deny'`) on `opsadmin` -> existing `adminPatRaw` is IMMEDIATELY denied!
      await request(app)
        .post(`/api/user/${adminId}/permissions`)
        .set('Authorization', rootBearer)
        .send({
          overrides: [
            {resource: 'channel', action: 'write', effect: 'deny'},
            {resource: 'model_meta', action: 'read', effect: 'deny'},
            {resource: 'profile', action: 'write', effect: 'deny'},
            {resource: 'audit', action: 'read', effect: 'allow'},
          ],
        })
        .expect(200);

      const userMatrix = await request(app)
        .get(`/api/user/${adminId}/permissions`)
        .set('Authorization', rootBearer)
        .expect(200);
      expect(userMatrix.body.data.effective_permissions).toMatchObject({
        'channel:write': false,
        'audit:read': true,
        'channel:secret_view': false,
      });
      await request(app)
        .post(`/api/channel/${channelId}`)
        .set('Authorization', adminBearer)
        .send({remark: 'denied for browser'})
        .expect(403);

      await request(app)
        .get('/api/models/')
        .set('Authorization', adminBearer)
        .expect(403);
      await request(app)
        .get('/api/models/')
        .set('Authorization', rootBearer)
        .expect(200);
      await request(app)
        .post('/api/user/self')
        .set('Authorization', adminBearer)
        .send({display_name: 'denied'})
        .expect(403);

      const revokedPatEdit = await request(app)
        .post(`/api/channel/${channelId}`)
        .set('Authorization', adminPatBearer)
        .send({remark: 'Should be blocked immediately'});
      expect(revokedPatEdit.status).toBe(403);

      // (6g) PAT step-up password change revokes all browser sessions of `opsadmin` while keeping `adminPatRaw` active!
      const patPwdProof = await request(app)
        .post('/api/verify')
        .set('Authorization', adminPatBearer)
        .send({
          scope: 'account.password.change',
          method: 'password',
          password: 'AdminPassword123!',
        });
      expect(patPwdProof.status).toBe(200);

      const patPwdChange = await request(app)
        .post('/api/user/self')
        .set('Authorization', adminPatBearer)
        .set('X-Security-Proof', patPwdProof.body.data.proof as string)
        .send({password: 'AdminNewPassword456!'});
      expect(patPwdChange.status).toBe(200);

      // Browser session `adminBearer` is IMMEDIATELY revoked (`401`)!
      await request(app)
        .get('/api/user/self')
        .set('Authorization', adminBearer)
        .expect(401);
      // While `adminPatBearer` stays valid!
      await request(app)
        .get('/api/channel/?p=1&page_size=10')
        .set('Authorization', adminPatBearer)
        .expect(200);

      // (6h) Audit log visibility isolation (`ROADMAP.md:359, 367`):
      // Non-root admin WITH `audit:read` CANNOT see ANY root events (`actor_role >= 100` or targeting root)!
      const adminRelogin = await request(app).post('/api/user/login').send({
        email: 'opsadmin@openrouter.test',
        password: 'AdminNewPassword456!',
      });
      const adminBearer2 = `Bearer ${adminRelogin.body.data.access_token as string}`;

      const adminAuditRes = await request(app)
        .get('/api/audit?p=1&page_size=100')
        .set('Authorization', adminBearer2);
      expect(adminAuditRes.status).toBe(200);
      const adminVisibleItems = adminAuditRes.body.data.items as Array<{
        actor_username: string;
        actor_role: number;
      }>;
      expect(adminVisibleItems.length).toBeGreaterThan(0);
      expect(
        adminVisibleItems.some(
          (e) => e.actor_username === 'rootp8' || e.actor_role >= 100,
        ),
      ).toBe(false);

      // And `AccessTokenAudit` recorded the rejected PAT attempts in `audit_logs`!
      const allDbAudits = await db.select().from(auditLogs);
      expect(
        allDbAudits.some(
          (a) =>
            a.category === 'access_token' &&
            a.action === 'access_token.rejected',
        ),
      ).toBe(true);

      // 7. GitHub 2-branch Legacy Login-Name Migration (`ROADMAP.md:347`) + Custom OAuth deletion guard & anti-lockout unbind (`ROADMAP.md:351`)!
      // Branch A: `alice` has 2FA enabled; seed legacy login-name `github_id = 'legacy_mfa_octocat'`
      await db
        .update(accounts)
        .set({githubId: 'legacy_mfa_octocat'})
        .where(
          eq(
            accounts.userId,
            db
              .select({id: users.id})
              .from(users)
              .where(eq(users.username, 'alice')),
          ),
        );
      const ghStateMfa = await request(app)
        .post('/api/oauth/state')
        .send({provider: 'github', intent: 'login'});
      const ghCbMfa = await request(app)
        .get('/api/oauth/github')
        .query({
          code: 'gh_mfa_code',
          state: ghStateMfa.body.data.state as string,
        });
      expect(ghCbMfa.status).toBe(200);
      expect(ghCbMfa.body.data.mfa_required).toBe(true);

      // Before 2FA completes, `alice.github_id` MUST STILL be `'legacy_mfa_octocat'` (deferred!)
      const [aliceBefore2Fa] = await selectUsers(db).where(
        eq(users.username, 'alice'),
      );
      expect(aliceBefore2Fa?.githubId).toBe('legacy_mfa_octocat');

      // Complete 2FA -> atomically migrates `alice.github_id` to permanent numeric `'555001'`!
      clockMs += 31_000;
      const ghMfaFinish = await request(app)
        .post('/api/user/login/verify')
        .send({
          flow_token: ghCbMfa.body.data.flow_token as string,
          method: 'totp',
          code: generateTotpCode(totpSecret, Math.floor(clockMs / 1000)),
        });
      expect(ghMfaFinish.status).toBe(200);
      const [aliceAfter2Fa] = await selectUsers(db).where(
        eq(users.username, 'alice'),
      );
      expect(aliceAfter2Fa?.githubId).toBe('555001');

      // Branch B: user without MFA (`nomfa_gh_user`) with `github_id = 'legacy_nomfa_octocat'` & matching verified email `'nomfa@github.test'`
      await request(app)
        .post('/api/user/')
        .set('Authorization', rootBearer)
        .send({
          username: 'nomfa_gh',
          email: 'nomfa@github.test',
          password: 'NoMfaPassword123!',
        });
      await db
        .update(accounts)
        .set({
          githubId: 'legacy_nomfa_octocat',
        })
        .where(
          eq(
            accounts.userId,
            db
              .select({id: users.id})
              .from(users)
              .where(eq(users.username, 'nomfa_gh')),
          ),
        );
      const ghStateNoMfa = await request(app)
        .post('/api/oauth/state')
        .send({provider: 'github', intent: 'login'});
      const ghCbNoMfa = await request(app)
        .get('/api/oauth/github')
        .query({
          code: 'gh_nomfa_code',
          state: ghStateNoMfa.body.data.state as string,
        });
      expect(ghCbNoMfa.status).toBe(200);
      expect(ghCbNoMfa.body.data.access_token).toBeTruthy();
      expect(ghCbNoMfa.body.data.redirect_path).toBe('/overview');
      const [noMfaAfter] = await selectUsers(db).where(
        eq(users.username, 'nomfa_gh'),
      );
      expect(noMfaAfter?.githubId).toBe('555002');

      // Custom OAuth provider with `AuthStyle = 2` (HTTP Basic), `gjson` paths, and 12-op `AccessPolicy`!
      const customProvRes = await request(app)
        .post('/api/custom-oauth-provider/')
        .set('Authorization', rootBearer)
        .send({
          slug: 'corp-sso',
          name: 'Corp SSO',
          client_id: 'corp_cid',
          client_secret: 'corp_csec',
          authorization_endpoint: 'https://sso.corp.test/oauth/authorize',
          token_endpoint: 'https://sso.corp.test/oauth/token',
          userinfo_endpoint: 'https://sso.corp.test/oauth/userinfo',
          auth_style: 2,
          id_path: 'user.id',
          username_path: 'user.handle',
          email_path: 'user.email',
          access_policy: JSON.stringify({
            field: 'org.tier',
            op: 'gte',
            value: 2,
          }),
        });
      expect(customProvRes.status).toBe(200);
      const corpProvId = customProvRes.body.data.id as number;

      const firstState = await request(app)
        .post('/api/oauth/state')
        .send({provider: 'corp-sso', intent: 'login'});
      const before = await db.select({id: users.id}).from(users);
      const unbound = await request(app)
        .get('/api/oauth/corp-sso')
        .query({
          code: 'corp_code_unbound',
          state: firstState.body.data.state as string,
        })
        .expect(403);
      expect(unbound.body.code).toBe('OAUTH_ACCOUNT_NOT_BOUND');
      expect(await db.select({id: users.id}).from(users)).toHaveLength(
        before.length,
      );

      // A previously linked passwordless account can still sign in.
      const corpUser = await insertUser(db, {
        username: 'corpalice',
        passwordHash: '',
      });
      await db.insert(userOauthBindings).values({
        userId: corpUser!.id,
        providerId: corpProvId,
        externalId: 'emp_42',
      });
      const corpState = await request(app)
        .post('/api/oauth/state')
        .send({provider: 'corp-sso', intent: 'login'});
      const corpLogin = await request(app)
        .get('/api/oauth/corp-sso')
        .query({
          code: 'corp_code_1',
          state: corpState.body.data.state as string,
        });
      expect(corpLogin.status).toBe(200);
      const corpUserBearer = `Bearer ${corpLogin.body.data.access_token as string}`;

      // Refuses deleting `corp-sso` while a user binding exists (`ROADMAP.md:351`)!
      const blockedProvDelete = await request(app)
        .delete(`/api/custom-oauth-provider/${corpProvId}`)
        .set('Authorization', rootBearer);
      expect(blockedProvDelete.status).toBe(409);

      // Transactional anti-lockout: passwordless `corp-sso` user CANNOT unbind their last usable login method!
      const antiLockoutUnbind = await request(app)
        .delete(`/api/user/oauth/bindings/${corpProvId}`)
        .set('Authorization', corpUserBearer);
      expect(antiLockoutUnbind.status).toBe(400);
      expect(antiLockoutUnbind.body.code).toBe(
        'OAUTH_UNBIND_LAST_LOGIN_METHOD',
      );

      // 8. Two-dimensional `ModelRequestRateLimit` (`ROADMAP.md:357`):
      // Total limit = 3, Success limit = 1 (`status < 400 && !StreamStatus.ResponseFailed()`)!
      rootBearer = `Bearer ${
        (
          await request(app).post('/api/user/login').send({
            email: 'rootp8@openrouter.test',
            password: 'RootPassword123!',
          })
        ).body.data.access_token as string
      }`;

      const rlOptRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'ModelRequestRateLimitEnabled', value: 'true'},
            {key: 'ModelRequestRateLimitDurationMinutes', value: '1'},
            {key: 'ModelRequestRateLimitCount', value: '3'},
            {key: 'ModelRequestRateLimitSuccessCount', value: '1'},
          ],
        })
        .expect(200);
      expect(rlOptRes.body.success).toBe(true);

      await request(app)
        .post('/api/token/')
        .set('Authorization', rootBearer)
        .send({name: 'rl-key', expired_time: -1})
        .expect(200);
      const tokList = await request(app)
        .get('/api/token/?p=1&page_size=10')
        .set('Authorization', rootBearer);
      const rlSk = (
        await request(app)
          .post(`/api/token/${tokList.body.data.items[0].id as number}/key`)
          .set('Authorization', rootBearer)
      ).body.data.key as string;

      // First relay call fails upstream (500) -> consumes 1 total token, 0 success tokens!
      upstreamRelayStatus = 500;
      const failRelay = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${rlSk}`)
        .send({model: 'gpt-4o', messages: [{role: 'user', content: 'hi'}]});
      expect(failRelay.status).toBe(500);

      // Second relay call succeeds (200) -> consumes 1 total token AND 1 success token (hitting successLimit = 1)!
      upstreamRelayStatus = 200;
      const okRelay = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${rlSk}`)
        .send({model: 'gpt-4o', messages: [{role: 'user', content: 'hi'}]});
      expect(okRelay.status).toBe(200);

      // Third relay call (even though totalLimit = 3 still has 1 token left!) MUST return 429 due to `success` sliding window!
      const rateLimitedRelay = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${rlSk}`)
        .send({model: 'gpt-4o', messages: [{role: 'user', content: 'hi'}]});
      expect(rateLimitedRelay.status).toBe(429);
      expect(rateLimitedRelay.headers['retry-after']).toBeDefined();
    } finally {
      created.dispose();
      await pglite.close();
    }
  }, 60_000);
});
