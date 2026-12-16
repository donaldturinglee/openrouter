import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {USER_ROLE} from '../../api/enums/user_role.js';
import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {
  PasswordTransportCrypto,
  encryptPasswordForTransport,
  generateLoginRsaPrivateKeyPem,
} from '../../framework/security/password_transport_crypto.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createRootAccount} from '../../infrastructure/cli/main.js';
import {createApp} from '../../main.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {
  REFRESH_COOKIE_NAME,
  SESSION_HINT_COOKIE_NAME,
} from '../../services/user_service/service/auth_session_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from '../unit/valkey_lua_test_helper.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

function extractCookieValue(
  setCookieHeaders: string | string[] | undefined,
  name: string,
): string | undefined {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  for (const raw of list) {
    const firstPair = raw.split(';')[0] ?? '';
    const eqIdx = firstPair.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const cookieName = firstPair.slice(0, eqIdx).trim();
    if (cookieName === name) {
      return decodeURIComponent(firstPair.slice(eqIdx + 1).trim());
    }
  }
  return undefined;
}

describe('Phase 1 end-to-end backend acceptance criteria', () => {
  let pglite: PGlite;
  let db: DatabaseClient;
  let staticBuildDir: string;

  beforeAll(async () => {
    pglite = new PGlite();
    db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    staticBuildDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'openrouter-phase1-web-'),
    );
    await fs.writeFile(
      path.join(staticBuildDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
      'utf8',
    );
  });

  afterAll(async () => {
    await pglite?.close();
    if (staticBuildDir) {
      await fs.rm(staticBuildDir, {recursive: true, force: true});
    }
  });

  it('covers concurrent tab refreshes, post-30s reuse detection, X-Auth-Session 409 mismatch, password change session fencing, secure cross-origin 403, and >512KB anonymous 413', async () => {
    let clockMs = 1_730_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);

    const config = loadAppConfig({
      SESSION_SECRET: 'phase1-e2e-session-secret',
      CRYPTO_SECRET: 'phase1-e2e-crypto-secret',
      FRONTEND_BUILD_DIR: staticBuildDir,
      CRITICAL_RATE_LIMIT: '500',
      GLOBAL_API_RATE_LIMIT: '2000',
    });

    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);

    const sentEmails: Array<{to: string; html: string}> = [];
    const created = createApp({
      config,
      db,
      optionCenter,
      valkeyClient: valkeySim.client,
      argon2Overrides: FAST_ARGON2,
      nowMs: () => clockMs,
      silentAccessLogs: true,
      fetchFn: async (url, init) => {
        const urlStr = String(url);
        if (urlStr.includes('resend.com')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            to: string[];
            html: string;
          };
          sentEmails.push({to: parsed.to[0] ?? '', html: parsed.html});
          return new Response(JSON.stringify({id: 're_msg_1'}), {status: 200});
        }
        return new Response(JSON.stringify({success: true}), {status: 200});
      },
    });
    const {app} = created;

    // Initialize system root account
    await createRootAccount(db, {
      username: 'rootp1',
      email: 'rootp1@openrouter.test',
      password: 'RootPassword123!',
      argon2Overrides: FAST_ARGON2,
    });

    await optionCenter.updateOptionsBatch(db, [
      {key: 'ResendApiKey', value: 're_live_test'},
      {key: 'ResendFrom', value: 'noreply@openrouter.test'},
      {key: 'EmailProvider', value: 'resend'},
    ]);

    // 1. Criterion 6: Anonymous POST body > 512 KB returns 413 on login and reset
    const hugeBody = JSON.stringify({
      username: 'alice',
      password: 'Password123!',
      pad: 'x'.repeat(530 * 1024),
    });
    for (const anonPath of ['/api/user/login', '/api/user/reset']) {
      await request(app)
        .post(anonPath)
        .set('Content-Type', 'application/json')
        .send(hugeBody)
        .expect(413);
    }

    // Public registration cannot create an account or send email.
    const alice = {
      username: 'alice',
      password: 'AlicePassword123!',
      email: 'alice@openrouter.test',
    };
    await request(app).post('/api/user/register').send(alice).expect(404);
    await request(app)
      .get('/api/verification')
      .query({email: alice.email})
      .expect(404);
    expect(sentEmails).toHaveLength(0);
    const status = await request(app).get('/api/status').expect(200);
    for (const key of [
      'register_enabled',
      'password_register_enabled',
      'email_verification',
    ]) {
      expect(status.body.data).not.toHaveProperty(key);
    }
    const owner = await request(app)
      .post('/api/user/login')
      .send({email: 'rootp1@openrouter.test', password: 'RootPassword123!'})
      .expect(200);
    const auth = `Bearer ${owner.body.data.access_token as string}`;
    for (const key of [
      'RegisterEnabled',
      'PasswordRegisterEnabled',
      'EmailVerificationEnabled',
    ]) {
      const attempt = await request(app)
        .post('/api/option/')
        .set('Authorization', auth)
        .send({key, value: 'true'});
      expect(attempt.body.success).toBe(false);
    }
    await request(app)
      .post('/api/user/register')
      .set('Authorization', auth)
      .send(alice)
      .expect(404);
    await request(app)
      .get('/api/user/aff')
      .set('Authorization', auth)
      .expect(404);
    const added = await request(app)
      .post('/api/user/')
      .set('Authorization', auth)
      .send(alice)
      .expect(200);
    expect(added.body.success).toBe(true);
    await request(app)
      .get('/api/reset_password')
      .query({email: alice.email})
      .expect(200);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.html).toContain('/user/reset?');

    // A password login must supply the account email, even when the username is known.
    for (const fields of [{username: 'alice'}, {email: 'alice'}]) {
      const rejected = await request(app)
        .post('/api/user/login')
        .send({...fields, password: 'AlicePassword123!'})
        .expect(200);
      expect(rejected.body.success).toBe(false);
      expect(rejected.body.data).toBeUndefined();
      expect(rejected.headers['set-cookie']).toBeUndefined();
    }

    // 3. Sign in from Tab A (Session 1) and Tab B (Session 2, separate device)
    const loginSession1 = await request(app)
      .post('/api/user/login')
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0')
      .send({email: 'alice@openrouter.test', password: 'AlicePassword123!'})
      .expect(200);
    expect(loginSession1.body.success).toBe(true);
    const sid1 = loginSession1.body.data.session.sid as string;
    const initialRefresh1 = extractCookieValue(
      loginSession1.headers['set-cookie'],
      REFRESH_COOKIE_NAME,
    )!;
    const hintCookie1 = extractCookieValue(
      loginSession1.headers['set-cookie'],
      SESSION_HINT_COOKIE_NAME,
    );
    expect(initialRefresh1.startsWith(`${sid1}.`)).toBe(true);
    expect(hintCookie1).toBe('1');

    const loginSession2 = await request(app)
      .post('/api/user/login')
      .set('User-Agent', 'Mozilla/5.0 (Macintosh) Safari/605.1')
      .send({email: ' ALICE@OpenRouter.Test ', password: 'AlicePassword123!'})
      .expect(200);
    expect(loginSession2.body.data.user.id).toBe(
      loginSession1.body.data.user.id,
    );
    const sid2 = loginSession2.body.data.session.sid as string;
    const access2 = loginSession2.body.data.access_token as string;
    const initialRefresh2 = extractCookieValue(
      loginSession2.headers['set-cookie'],
      REFRESH_COOKIE_NAME,
    )!;
    expect(sid2).not.toBe(sid1);

    // 4. Criterion 3: X-Auth-Session mismatch returns 409 without revoking or clearing cookies!
    const mismatchRes = await request(app)
      .post('/api/user/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefresh1}`)
      .set('X-Auth-Session', sid2)
      .expect(409);
    expect(mismatchRes.body).toMatchObject({
      success: false,
      code: 'AUTH_SESSION_MISMATCH',
    });
    expect(mismatchRes.headers['set-cookie']).toBeUndefined();

    const logoutMismatch = await request(app)
      .post('/api/user/auth/logout')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefresh1}`)
      .set('X-Auth-Session', sid2)
      .expect(409);
    expect(logoutMismatch.body.code).toBe('AUTH_SESSION_MISMATCH');

    // 5. Criterion 1: Concurrent refreshes from two tabs sharing Session 1 never kill the session!
    clockMs += 5_000;
    const [tabARefresh, tabBRefresh] = await Promise.all([
      request(app)
        .post('/api/user/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefresh1}`)
        .set('X-Auth-Session', sid1),
      request(app)
        .post('/api/user/auth/refresh')
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefresh1}`)
        .set('X-Auth-Session', sid1),
    ]);

    expect(tabARefresh.status).toBe(200);
    expect(tabBRefresh.status).toBe(200);
    const rotatedRefreshTabA = extractCookieValue(
      tabARefresh.headers['set-cookie'],
      REFRESH_COOKIE_NAME,
    )!;
    const rotatedRefreshTabB = extractCookieValue(
      tabBRefresh.headers['set-cookie'],
      REFRESH_COOKIE_NAME,
    )!;
    // Deterministic successor secret guarantees both racing tabs converge on the exact same cookie!
    expect(rotatedRefreshTabA).toBe(rotatedRefreshTabB);
    expect(rotatedRefreshTabA).not.toBe(initialRefresh1);

    // Verify absolute 30-day session expiry was NOT extended by rotation
    expect(tabARefresh.body.data.session.expires_at).toBe(
      loginSession1.body.data.session.expires_at,
    );

    // 6. Criterion 4: Password change via POST /api/user/self invalidates other sessions immediately
    // while keeping the current session signed in via the returned access_token!
    const currentAccess1 = tabARefresh.body.data.access_token as string;
    const pwdChangeRes = await request(app)
      .post('/api/user/self')
      .set('Authorization', `Bearer ${currentAccess1}`)
      .send({
        original_password: 'AlicePassword123!',
        password: 'AliceNewPassword456!',
      })
      .expect(200);

    expect(pwdChangeRes.body.success).toBe(true);
    const postChangeAccess1 = pwdChangeRes.body.data.access_token as string;
    expect(postChangeAccess1).toBeTruthy();
    expect(postChangeAccess1).not.toBe(currentAccess1);

    // Current session stays signed in with the new access token AND can still refresh its cookie!
    await request(app)
      .get('/api/user/self')
      .set('Authorization', `Bearer ${postChangeAccess1}`)
      .expect(200);

    // Other session (Session 2) is invalidated IMMEDIATELY (both JWT and refresh cookie fail with 401)!
    const revokedSelf2 = await request(app)
      .get('/api/user/self')
      .set('Authorization', `Bearer ${access2}`)
      .expect(401);
    expect(revokedSelf2.body.code).toBe('AUTH_SESSION_REVOKED');

    const revokedRefresh2 = await request(app)
      .post('/api/user/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefresh2}`)
      .expect(401);
    expect(revokedRefresh2.body.code).toBe('AUTH_SESSION_REVOKED');

    // 7. Criterion 2: Replaying the previous refresh token AFTER the 30-second window revokes the session!
    // Advance clock by 35 seconds (> 30s RefreshReplayWindow) and replay `initialRefresh1`!
    clockMs += 35_000;
    const reuseRes = await request(app)
      .post('/api/user/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${initialRefresh1}`)
      .expect(401);
    expect(reuseRes.body).toMatchObject({
      success: false,
      code: 'AUTH_SESSION_REVOKED',
    });

    // Even the legitimate successor token `rotatedRefreshTabA` AND `postChangeAccess1` are now dead!
    await request(app)
      .post('/api/user/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${rotatedRefreshTabA}`)
      .expect(401);
    await request(app)
      .get('/api/user/self')
      .set('Authorization', `Bearer ${postChangeAccess1}`)
      .expect(401);

    // 8. Criterion 5: Secure mode cross-origin refresh returns 403 AUTH_ORIGIN_FORBIDDEN,
    // plus encrypted login (`PASSWORD_LOGIN_ENCRYPTION_ENABLED=true`) and admin role dominance!
    const pem = generateLoginRsaPrivateKeyPem();
    const passwordCrypto = new PasswordTransportCrypto(true, pem);
    const secureConfig = loadAppConfig({
      SESSION_SECRET: 'phase1-e2e-session-secret',
      CRYPTO_SECRET: 'phase1-e2e-crypto-secret',
      SESSION_COOKIE_SECURE: 'true',
      SESSION_COOKIE_TRUSTED_URL: 'https://console.openrouter.test',
      PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'true',
      USER_SESSION_ACTIVE_LIMIT: '2',
      FRONTEND_BUILD_DIR: staticBuildDir,
    });

    const secureCreated = createApp({
      config: secureConfig,
      db,
      optionCenter,
      valkeyClient: valkeySim.client,
      passwordCrypto,
      argon2Overrides: FAST_ARGON2,
      nowMs: () => clockMs,
      silentAccessLogs: true,
    });

    const keyRes = await request(secureCreated.app)
      .get('/api/user/login/encryption-key')
      .expect(200);
    expect(keyRes.body.data.enabled).toBe(true);
    const {kid, public_key: pubKey} = keyRes.body.data as {
      kid: string;
      public_key: string;
    };

    const encryptedPass = encryptPasswordForTransport(
      'AliceNewPassword456!',
      pubKey,
      kid,
      'v2',
    );
    const encLogin1 = await request(secureCreated.app)
      .post('/api/user/login')
      .send({
        email: 'alice@openrouter.test',
        password_encrypted: encryptedPass,
        encryption_key_id: kid,
      })
      .expect(200);
    const secureRefreshCookie = extractCookieValue(
      encLogin1.headers['set-cookie'],
      REFRESH_COOKIE_NAME,
    )!;

    // Cross-origin refresh is blocked with 403 even if X-Forwarded-Proto: https is spoofed!
    const crossOriginRefresh = await request(secureCreated.app)
      .post('/api/user/auth/refresh')
      .set('Origin', 'https://attacker.evil.example')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${secureRefreshCookie}`)
      .expect(403);
    expect(crossOriginRefresh.body).toEqual({
      success: false,
      code: 'AUTH_ORIGIN_FORBIDDEN',
      message: 'request origin is not allowed',
    });

    // Trusted HTTPS origin succeeds!
    await request(secureCreated.app)
      .post('/api/user/auth/refresh')
      .set('Origin', 'https://console.openrouter.test')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${secureRefreshCookie}`)
      .expect(200);

    // Active session limit (USER_SESSION_ACTIVE_LIMIT=2): 2nd session ok, 3rd returns 409 AUTH_SESSION_LIMIT!
    await request(secureCreated.app)
      .post('/api/user/login')
      .send({
        email: 'alice@openrouter.test',
        password_encrypted: encryptPasswordForTransport(
          'AliceNewPassword456!',
          pubKey,
          kid,
          'legacy',
        ),
        encryption_key_id: kid,
      })
      .expect(200);

    const thirdLogin = await request(secureCreated.app)
      .post('/api/user/login')
      .send({
        email: 'alice@openrouter.test',
        password_encrypted: encryptPasswordForTransport(
          'AliceNewPassword456!',
          pubKey,
          kid,
          'legacy',
        ),
        encryption_key_id: kid,
      })
      .expect(409);
    expect(thirdLogin.body.code).toBe('AUTH_SESSION_LIMIT');

    // Admin CRUD & role dominance checks
    const rootLogin = await request(created.app)
      .post('/api/user/login')
      .send({email: 'rootp1@openrouter.test', password: 'RootPassword123!'})
      .expect(200);
    const rootToken = rootLogin.body.data.access_token as string;

    // Root cannot self-delete
    const rootDeleteSelf = await request(created.app)
      .delete('/api/user/self')
      .set('Authorization', `Bearer ${rootToken}`)
      .expect(200);
    expect(rootDeleteSelf.body.success).toBe(false);

    // Root cannot create another root (newRole < myRole)
    const createPeerRoot = await request(created.app)
      .post('/api/user/')
      .set('Authorization', `Bearer ${rootToken}`)
      .send({
        username: 'root2',
        email: 'root2@openrouter.test',
        password: 'Root2Password123!',
        role: USER_ROLE.ROOT,
      })
      .expect(200);
    expect(createPeerRoot.body.success).toBe(false);

    // Root creates an admin (`role = 10`) and a common user (`role = 1`)
    await request(created.app)
      .post('/api/user/')
      .set('Authorization', `Bearer ${rootToken}`)
      .send({
        username: 'opsadmin',
        email: 'opsadmin@openrouter.test',
        password: 'AdminPassword123!',
        role: USER_ROLE.ADMIN,
      })
      .expect(200);

    const adminLogin = await request(created.app)
      .post('/api/user/login')
      .send({email: 'opsadmin@openrouter.test', password: 'AdminPassword123!'})
      .expect(200);
    const adminToken = adminLogin.body.data.access_token as string;

    // Regular admin cannot promote a user to admin
    const aliceId = encLogin1.body.data.user.id as number;
    const illegalPromote = await request(created.app)
      .post('/api/user/manage')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({id: aliceId, action: 'promote'})
      .expect(200);
    expect(illegalPromote.body.success).toBe(false);

    // Admin updates alice via POST /api/user/:id (Rule 6) and rejects retired quota changes
    const updateAlice = await request(created.app)
      .post(`/api/user/${aliceId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'alice',
        display_name: 'Alice Wonder',
      })
      .expect(200);
    expect(updateAlice.body.success).toBe(true);

    const addQuotaRes = await request(created.app)
      .post('/api/user/manage')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        id: aliceId,
        action: 'add_quota',
        mode: 'add',
        value: 500_000,
      })
      .expect(200);
    expect(addQuotaRes.body.success).toBe(false);

    const account = {
      username: 'alias@example.test',
      password: 'RegisterPass123!',
    };
    for (const extra of [
      {},
      {email: 'not-an-email'},
      {email: 'ALICE@openrouter.test'},
    ]) {
      const rejected = await request(app)
        .post('/api/user/')
        .set('Authorization', `Bearer ${rootToken}`)
        .send({...account, ...extra})
        .expect(200);
      expect(rejected.body.success).toBe(false);
    }
    const email = 'actual@example.test';
    const createdAccount = await request(app)
      .post('/api/user/')
      .set('Authorization', `Bearer ${rootToken}`)
      .send({...account, email})
      .expect(200);
    expect(createdAccount.body.success).toBe(true);

    // A username that looks like an email is never a login alias.
    const aliasLogin = await request(app)
      .post('/api/user/login')
      .send({email: account.username, password: account.password})
      .expect(200);
    expect(aliasLogin.body.success).toBe(false);
    expect(aliasLogin.headers['set-cookie']).toBeUndefined();
    const emailLogin = await request(app)
      .post('/api/user/login')
      .send({email, password: account.password})
      .expect(200);
    expect(emailLogin.body.data.user).toMatchObject({
      username: account.username,
      email,
    });

    created.dispose();
    secureCreated.dispose();
  });
});
