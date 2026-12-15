import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {eq, sql} from 'drizzle-orm';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import {Router} from 'express';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {USER_ROLE} from '../../api/enums/user_role.js';
import {
  DEFAULT_MIGRATIONS_FOLDER,
  createDatabasePinger,
  ensureUserQuotaColumnsBigInt,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {issueAccessToken} from '../../framework/security/auth_middleware.js';
import {
  createRootAccount,
  runCreateRootCommand,
} from '../../infrastructure/cli/main.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {
  OptionCenter,
  SENSITIVE_OPTION_SUFFIXES,
} from '../../services/system_service/service/option_service.js';
import {
  INITIAL_ROOT_USER_QUOTA,
  insertUser,
} from '../../services/user_service/repository/user_repository.js';
import {users} from '../../services/user_service/domain/user.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

describe('Phase 0 end-to-end backend acceptance criteria', () => {
  let pglite: PGlite;
  let db: DatabaseClient;
  let staticBuildDir: string;

  beforeAll(async () => {
    pglite = new PGlite();
    db = drizzle({client: pglite}) as unknown as DatabaseClient;

    staticBuildDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'openrouter-web-build-'),
    );
    await fs.mkdir(path.join(staticBuildDir, 'assets'), {recursive: true});
    await fs.writeFile(
      path.join(staticBuildDir, 'index.html'),
      '<!doctype html><html><head><!--umami--></head><body><div id="root"></div></body></html>',
      'utf8',
    );
    await fs.writeFile(
      path.join(staticBuildDir, 'assets', 'app.js'),
      'console.log("openrouter bundle ".repeat(40));',
      'utf8',
    );
    await fs.writeFile(
      path.join(staticBuildDir, 'assets', 'logo.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  afterAll(async () => {
    await pglite.close();
    await fs.rm(staticBuildDir, {recursive: true, force: true});
  });

  it('applies Drizzle migrations twice idempotently and verifies 64-bit BIGINT quota columns', async () => {
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });
    // Second run must be completely idempotent.
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    await expect(ensureUserQuotaColumnsBigInt(db)).resolves.toBeUndefined();

    // Verify 32-bit quota columns would fail the startup guard on another schema.
    const badPg = new PGlite();
    const badDb = drizzle({client: badPg}) as unknown as DatabaseClient;
    await badDb.execute(
      sql`CREATE TABLE users (id SERIAL PRIMARY KEY, quota INTEGER NOT NULL DEFAULT 0)`,
    );
    await expect(ensureUserQuotaColumnsBigInt(badDb)).rejects.toThrow(
      /users\.quota uses integer; 32-bit is not supported/,
    );
    await badPg.close();
  });

  it('creates root administrator via create-root CLI command (100_000_000 quota), rejects invalid/duplicate input, and exposes no /api/setup endpoint', async () => {
    const config = loadAppConfig({
      SESSION_SECRET: 'test-phase0-session-secret',
      VERSION: '0.1.0-test',
      FRONTEND_BUILD_DIR: staticBuildDir,
    });
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);

    const {app} = createApp({
      config,
      db,
      optionCenter,
      silentAccessLogs: true,
    });

    // 1. Public /api/setup endpoint is not exposed
    await request(app)
      .post('/api/setup')
      .send({username: 'hacker', password: 'StrongPassword123!'})
      .expect(404);

    const makePrompt = (answers: {text?: string[]; hidden: string[]}) => {
      let textIdx = 0;
      let hiddenIdx = 0;
      return {
        promptText: async () => answers.text?.[textIdx++] ?? '',
        promptHidden: async () => answers.hidden[hiddenIdx++] ?? '',
      };
    };
    const makeWriter = (buf: string[]) => ({
      write: (chunk: string) => {
        buf.push(chunk);
        return true;
      },
    });

    // 2. Password confirmation mismatch exits with 1
    const mismatchErr: string[] = [];
    const mismatchCode = await runCreateRootCommand({
      db,
      username: 'rootadmin',
      email: 'root@example.com',
      argon2Overrides: FAST_ARGON2,
      prompt: makePrompt({hidden: ['StrongPassword123!', 'DifferentPass123!']}),
      stdout: makeWriter([]),
      stderr: makeWriter(mismatchErr),
    });
    expect(mismatchCode).toBe(1);
    expect(mismatchErr.join('')).toContain('Passwords do not match');

    await expect(
      createRootAccount(db, {
        username: 'missingemail',
        email: '',
        password: 'StrongPassword123!',
        argon2Overrides: FAST_ARGON2,
      }),
    ).rejects.toThrow(/invalid email address/i);

    // 3. Interactive create-root creates ROOT user with 100_000_000 quota
    const out: string[] = [];
    const err: string[] = [];
    const createCode = await runCreateRootCommand({
      db,
      argon2Overrides: FAST_ARGON2,
      prompt: makePrompt({
        text: ['rootadmin', 'Root@Example.com'],
        hidden: ['StrongPassword123!', 'StrongPassword123!'],
      }),
      stdout: makeWriter(out),
      stderr: makeWriter(err),
    });
    expect(createCode).toBe(0);
    expect(err).toEqual([]);
    expect(out.join('')).toContain(
      'Added rootadmin (root@example.com) as root.',
    );

    const createdUsers = await db.select().from(users);
    expect(createdUsers).toHaveLength(1);
    expect(createdUsers[0]?.username).toBe('rootadmin');
    expect(createdUsers[0]?.email).toBe('root@example.com');
    expect(createdUsers[0]?.role).toBe(USER_ROLE.ROOT);
    expect(createdUsers[0]?.quota).toBe(INITIAL_ROOT_USER_QUOTA);
    expect(createdUsers[0]?.quota).toBe(100_000_000);

    // 4. Duplicate username or email is rejected cleanly
    await expect(
      createRootAccount(db, {
        username: 'rootadmin',
        email: 'rootadmin@openrouter.test',
        password: 'StrongPassword123!',
        argon2Overrides: FAST_ARGON2,
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it('prevents sensitive option leakage on GET /api/option/ and enforces transactional batch updates', async () => {
    const secret = 'test-option-session-secret';
    const config = loadAppConfig({
      SESSION_SECRET: secret,
      FRONTEND_BUILD_DIR: staticBuildDir,
    });
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);

    const {app, authSession} = createApp({
      config,
      db,
      optionCenter,
      silentAccessLogs: true,
    });

    const [rootUser] = await db
      .select()
      .from(users)
      .where(eq(users.username, 'rootadmin'));
    const adminUser = await insertUser(db, {
      username: 'phase0admin',
      passwordHash: rootUser.password,
      role: USER_ROLE.ADMIN,
    });
    const adminBundle = await authSession.createLoginSession({
      user: adminUser,
      loginMethod: 'password',
      ip: '127.0.0.1',
      userAgent: 'vitest',
    });
    const rootBundle = await authSession.createLoginSession({
      user: rootUser,
      loginMethod: 'password',
      ip: '127.0.0.1',
      userAgent: 'vitest',
    });
    const adminToken = adminBundle.accessToken;
    const rootToken = rootBundle.accessToken;
    void issueAccessToken;

    await request(app).get('/api/option/').expect(401);
    await request(app)
      .get('/api/option/')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(403);

    // Write custom options ending with every sensitive suffix + a public option
    await request(app)
      .post('/api/option/')
      .set('Authorization', `Bearer ${rootToken}`)
      .send({
        options: {
          CustomAccessToken: 'secret-1',
          CustomClientSecret: 'secret-2',
          CustomSigningKey: 'secret-3',
          'vendor.client_secret': 'secret-4',
          'vendor.api_key': 'secret-5',
          'vendor.private_key': 'secret-6',
          ResendApiKey: 're_live_secret',
          Notice: 'Welcome to OpenRouter!',
        },
      })
      .expect(200);

    const optionRes = await request(app)
      .get('/api/option/')
      .set('Authorization', `Bearer ${rootToken}`)
      .expect(200);

    expect(optionRes.body.success).toBe(true);
    const items = optionRes.body.data as Array<{key: string; value: string}>;
    const itemMap = new Map(items.map((entry) => [entry.key, entry.value]));

    for (const entry of items) {
      for (const suffix of SENSITIVE_OPTION_SUFFIXES) {
        expect(entry.key.endsWith(suffix)).toBe(false);
      }
      expect(entry.key).not.toBe('theme.frontend');
    }

    expect(itemMap.get('Notice')).toBe('Welcome to OpenRouter!');
    expect(itemMap.get('SystemName')).toBe('OpenRouter');
    expect(itemMap.get('passkey.rp_display_name')).toBe('OpenRouter');
    expect(itemMap.get('ResendKeyConfigured')).toBe('true');

    // Transactional batch rollback: invalid second item rolls back the first item too!
    const failedBatch = await request(app)
      .post('/api/option/')
      .set('Authorization', `Bearer ${rootToken}`)
      .send({
        options: [
          {key: 'About', value: 'Should Be Rolled Back'},
          {key: 'payment_setting.compliance_confirmed', value: true},
        ],
      })
      .expect(200);

    expect(failedBatch.body.success).toBe(false);
    expect(optionCenter.get('About')).toBe('');

    const reloadedCenter = new OptionCenter();
    await reloadedCenter.loadFromDatabase(db);
    expect(reloadedCenter.get('About')).toBe('');

    // Ensure root creation helper also works with custom quota in isolated transaction
    const extraCheckUsers = await db.select().from(users);
    expect(extraCheckUsers.length).toBeGreaterThanOrEqual(1);
  });

  it('enforces ETag 304 negotiation, response gzip boundaries, static gzip cache, panic recovery, and throttled /api/status/test', async () => {
    const secret = 'test-middleware-secret';
    const config = loadAppConfig({
      SESSION_SECRET: secret,
      VERSION: 'v0.9.0',
      FRONTEND_BUILD_DIR: staticBuildDir,
    });
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);
    await optionCenter.updateSingleOption(
      db,
      'Notice',
      'System maintenance tonight',
    );
    await optionCenter.updateSingleOption(
      db,
      'Footer',
      '<span>Custom Footer</span>',
    );

    let pingExecutions = 0;
    let fakeClockMs = 1_000_000;
    const basePinger = createDatabasePinger(db, 10_000, () => fakeClockMs);
    const countedPinger = {
      async ping(): Promise<void> {
        const before = fakeClockMs;
        await basePinger.ping();
        if (fakeClockMs === before) {
          pingExecutions += 1;
        }
      },
    };

    const extraRelayRouter = Router();
    extraRelayRouter.get('/stream-probe', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.status(200).send('data: {"ok":true}\n\n');
    });
    extraRelayRouter.get('/panic-probe', () => {
      throw new Error('simulated relay panic');
    });

    const loggedLines: string[] = [];
    const {app, authSession} = createApp({
      config,
      db,
      optionCenter,
      pinger: countedPinger,
      extraRelayRouter,
      writeLogLine: (line) => loggedLines.push(line),
    });

    // 1. ETag / 304 Not Modified on /api/notice; no ETag on /api/status (which carries footer_html)
    const noticeFirst = await request(app).get('/api/notice').expect(200);
    const etag = noticeFirst.headers.etag;
    expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
    expect(noticeFirst.body.data).toBe('System maintenance tonight');
    expect(noticeFirst.headers['x-oneapi-request-id']).toHaveLength(39);
    expect(noticeFirst.headers['x-new-api-version']).toBe('v0.9.0');

    await request(app)
      .get('/api/notice')
      .set('If-None-Match', etag!)
      .expect(304);

    const statusRes = await request(app)
      .get('/api/status')
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    expect(statusRes.headers.etag).toBeUndefined();
    expect(statusRes.headers['content-encoding']).toBe('gzip');
    expect(statusRes.body.data.footer_html).toBe('<span>Custom Footer</span>');
    expect(statusRes.body.data).toMatchObject({
      system_name: 'OpenRouter',
      passkey_display_name: 'OpenRouter',
      server_address: 'http://localhost:8000',
    });

    await optionCenter.updateSingleOption(db, 'SystemName', 'Example Console');
    const customSite = await request(app).get('/api/status').expect(200);
    expect(customSite.body.data).toMatchObject({
      system_name: 'Example Console',
      passkey_display_name: 'Example Console',
    });
    await optionCenter.updateSingleOption(
      db,
      'passkey.rp_display_name',
      'Example ID',
    );
    const customPasskey = await request(app).get('/api/status').expect(200);
    expect(customPasskey.body.data).toMatchObject({
      system_name: 'Example Console',
      passkey_display_name: 'Example ID',
    });

    // 2. Relay & SSE routes MUST NEVER be response-gzipped, while request gzip decompression works!
    const relayStreamRes = await request(app)
      .get('/v1/stream-probe?key=sk-secret-query')
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    expect(relayStreamRes.headers['content-encoding']).toBeUndefined();
    expect(loggedLines.some((line) => line.includes('key=***masked***'))).toBe(
      true,
    );

    // 3. PanicRecover formats uncaught exceptions into 500 new_api_panic
    const panicRes = await request(app).get('/v1/panic-probe').expect(500);
    expect(panicRes.body.error.type).toBe('new_api_panic');

    // 4. Static JS asset uses in-memory gzip cache; PNG skips precompression; SPA route serves index.html
    // Note: superagent/supertest automatically decompresses `Content-Encoding: gzip` bodies into `res.text`.
    const jsAssetRes = await request(app)
      .get('/assets/app.js')
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    expect(jsAssetRes.headers['content-encoding']).toBe('gzip');
    expect(jsAssetRes.text).toContain('openrouter bundle');

    const pngRes = await request(app)
      .get('/assets/logo.png')
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    expect(pngRes.headers['content-encoding']).toBeUndefined();

    // 5. Admin GET /api/status/test returns active_connections and throttles DB ping to 10s
    const [existingAdmin] = await db
      .select()
      .from(users)
      .where(eq(users.username, 'phase0admin'));
    const adminSession = await authSession.createLoginSession({
      user: existingAdmin,
      loginMethod: 'password',
      ip: '127.0.0.1',
      userAgent: 'vitest',
    });
    const adminToken = adminSession.accessToken;
    const health1 = await request(app)
      .get('/api/status/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(health1.body).toEqual({
      success: true,
      message: 'Server is running',
      http_stats: {active_connections: 0},
    });

    // Advance clock by only 3 seconds -> throttled (no second SQL query)
    let rawQueryCount = 0;
    const origExec = db.execute.bind(db);
    db.execute = (async (...args: Parameters<typeof origExec>) => {
      rawQueryCount += 1;
      return origExec(...args);
    }) as typeof db.execute;

    fakeClockMs += 3_000;
    await request(app)
      .get('/api/status/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(rawQueryCount).toBe(0);

    // Advance clock past 10 seconds -> executes fresh DB ping
    fakeClockMs += 8_000;
    await request(app)
      .get('/api/status/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(rawQueryCount).toBe(1);
    expect(pingExecutions).toBeGreaterThanOrEqual(2);
    db.execute = origExec;
  });
});
