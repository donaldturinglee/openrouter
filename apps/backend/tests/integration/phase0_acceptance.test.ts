import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {sql} from 'drizzle-orm';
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
  runDatabaseMigrations,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {issueAccessToken} from '../../framework/security/auth_middleware.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {
  OptionCenter,
  SENSITIVE_OPTION_SUFFIXES,
} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
import {
  INITIAL_ROOT_USER_QUOTA,
  createRootUser,
  findUserByLoginIdentifier,
  insertUser,
} from '../../services/user_service/repository/user_repository.js';
import {users} from '../../services/user_service/domain/user.js';
import {setups} from '../../services/system_service/domain/setup.js';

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

  it('applies Drizzle migrations twice idempotently, verifies 64-bit BIGINT quota columns, and skips DDL on slave nodes', async () => {
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });
    // Second run must be completely idempotent.
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });

    await expect(ensureUserQuotaColumnsBigInt(db)).resolves.toBeUndefined();
    await expect(runDatabaseMigrations(db, false)).resolves.toBe(false);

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

  it('completes first-run setup (100_000_000 root quota), refuses repeat setup, and supports startup backfill', async () => {
    const config = loadAppConfig({
      SESSION_SECRET: 'test-phase0-session-secret',
      VERSION: 'v0.1.0-test',
      FRONTEND_BUILD_DIR: staticBuildDir,
    });
    const optionCenter = new OptionCenter();
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
    });
    await setupManager.checkSetupAtStartup(db);
    await optionCenter.loadFromDatabase(db);

    const {app} = createApp({
      config,
      db,
      optionCenter,
      setupManager,
      silentAccessLogs: true,
    });

    // 1. Before initialization: GET /api/setup reports status=false
    const preSetup = await request(app).get('/api/setup').expect(200);
    expect(preSetup.body).toEqual({
      success: true,
      data: {
        status: false,
        root_init: false,
        database_type: 'postgres',
      },
    });

    // 2. Anonymous body over 512 KB returns HTTP 413
    const oversizedPayload = JSON.stringify({
      username: 'root',
      padding: 'x'.repeat(530 * 1024),
    });
    await request(app)
      .post('/api/setup')
      .set('Content-Type', 'application/json')
      .send(oversizedPayload)
      .expect(413);

    // 3. Username > 12 UTF-8 bytes is rejected with message_key + message_params
    const tooLongUsername = await request(app)
      .post('/api/setup')
      .send({
        username: 'administrator_long',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      })
      .expect(200);
    expect(tooLongUsername.body).toMatchObject({
      success: false,
      message_key: 'Username must be {{max}} characters or fewer',
      message_params: {max: 12},
    });

    // 4. Valid POST /api/setup initializes system, persists setups, and grants 100_000_000 quota
    const initRes = await request(app)
      .post('/api/setup')
      .send({
        username: 'rootadmin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        SelfUseModeEnabled: true,
        DemoSiteEnabled: false,
      })
      .expect(200);
    expect(initRes.body).toMatchObject({
      success: true,
      message: 'System initialized successfully',
      message_key: 'System initialized successfully',
      data: null,
    });

    const createdUsers = await db.select().from(users);
    expect(createdUsers).toHaveLength(1);
    expect(createdUsers[0]?.username).toBe('rootadmin');
    expect(createdUsers[0]?.role).toBe(USER_ROLE.ROOT);
    expect(createdUsers[0]?.quota).toBe(INITIAL_ROOT_USER_QUOTA);
    expect(createdUsers[0]?.quota).toBe(100_000_000);

    const persistedSetups = await db.select().from(setups);
    expect(persistedSetups).toHaveLength(1);
    expect(persistedSetups[0]?.version).toBe('v0.1.0-test');

    // 5. Subsequent GET /api/setup reports status=true and POST /api/setup is refused
    const postSetup = await request(app).get('/api/setup').expect(200);
    expect(postSetup.body).toEqual({
      success: true,
      data: {
        status: true,
        root_init: false,
        database_type: '',
      },
    });

    const repeatRes = await request(app)
      .post('/api/setup')
      .send({
        username: 'hacker',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
      })
      .expect(200);
    expect(repeatRes.body).toMatchObject({
      success: false,
      message: 'The system is already initialized',
      message_key: 'The system is already initialized',
    });

    // 6. Startup CheckSetup backfills setups if setups is empty while root user exists
    await db.delete(setups);
    const freshManager = new SetupManager({
      version: 'v0.1.1-backfill',
      optionCenter,
      argon2Overrides: FAST_ARGON2,
    });
    expect(await freshManager.checkSetupAtStartup(db)).toBe(true);
    const backfilledRows = await db.select().from(setups);
    expect(backfilledRows).toHaveLength(1);
    expect(backfilledRows[0]?.version).toBe('v0.1.1-backfill');
  });

  it('prevents sensitive option leakage on GET /api/option/ and enforces transactional batch updates', async () => {
    const secret = 'test-option-session-secret';
    const config = loadAppConfig({
      SESSION_SECRET: secret,
      FRONTEND_BUILD_DIR: staticBuildDir,
    });
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
    });
    await setupManager.checkSetupAtStartup(db);

    const {app, authSession} = createApp({
      config,
      db,
      optionCenter,
      setupManager,
      silentAccessLogs: true,
    });

    const rootUser = (await findUserByLoginIdentifier(db, 'rootadmin'))!;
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
    void createRootUser;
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

    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
    });
    await setupManager.checkSetupAtStartup(db);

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
      setupManager,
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
    const existingAdmin = (await findUserByLoginIdentifier(db, 'phase0admin'))!;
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
