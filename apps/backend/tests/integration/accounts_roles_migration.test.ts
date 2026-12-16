import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {USER_ROLE} from '../../api/enums/user_role.js';
import {AuthzAndPatService} from '../../services/user_service/service/authz_pat_service.js';
import {
  findUniqueUserByEmail,
  findUserById,
  findUserByIdUnscoped,
  hardDeleteUserAndAuthArtifactsInTx,
  replaceBuiltinRole,
  searchUsersPage,
} from '../../services/user_service/repository/user_repository.js';

it('splits an existing database into credentials, profiles and role-based permissions without changing user IDs', async () => {
  const pg = new PGlite();
  const db = drizzle(pg) as unknown as DatabaseClient;
  const migration = '0018_accounts_roles.sql';
  const apply = async (name: string) => {
    const script = await readFile(
      join(DEFAULT_MIGRATIONS_FOLDER, name),
      'utf8',
    );
    await pg.exec('BEGIN;\n' + script + '\nCOMMIT;');
  };
  const rows = async (query: string) => (await pg.query(query)).rows;
  try {
    for (const name of (await readdir(DEFAULT_MIGRATIONS_FOLDER)).sort()) {
      if (name.endsWith('.sql') && name < migration) await apply(name);
    }
    await pg.exec(`
    INSERT INTO users (username,password,email,role,status,auth_version,last_login_at,github_id,used_quota,request_count,setting)
    VALUES ('root','hash1','Root@local.test',100,1,7,500,'',40,3,'{"language":"zh-CN"}'),
           ('admin','hash2','admin@local.test',10,1,2,400,'1234',8,2,'{}'),
           ('peer','','',10,1,3,300,'4321',0,0,'{}'),
           ('viewer','hash4','viewer@local.test',1,2,4,200,'',3,1,'{}'),
           ('legacy','hash5','legacy@local.test',11,1,1,0,'',0,0,'{}');
    UPDATE users SET deleted_at=now() WHERE id=4;
    INSERT INTO authz_roles (id,code,name) VALUES (1,'admin','Custom administrator name');
    INSERT INTO casbin_rule (v0,v1,v2,v3)
    VALUES ('role:admin','channel','operate','deny'),
           ('user:2','channel','write','allow'), ('user:2','channel','write','deny'),
           ('user:2','audit','read','allow');
    INSERT INTO external_identity_claims (user_id,provider_type,provider_key,external_id) VALUES (2,'builtin','github','1234');
    INSERT INTO user_oauth_bindings (user_id,provider_id,external_id) VALUES (2,1,'external');
    INSERT INTO tokens (user_id,key) VALUES (2,'test-secret');
    INSERT INTO user_access_tokens (user_id,name,token_hash,token_hint,scopes) VALUES(2,'test','hash','hint','["channel:write"]');
  `);
    await apply(migration);
    expect(
      await rows(
        `SELECT column_name FROM information_schema.columns WHERE table_name='users' AND column_name IN ('role','email','password','auth_version','github_id','status')`,
      ),
    ).toEqual([]);
    expect(
      await rows(
        `SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('authz_roles','casbin_rule')`,
      ),
    ).toEqual([]);
    expect(await rows(`SELECT id FROM roles WHERE code='admin'`)).toEqual([
      {id: 1},
    ]);
    expect(await rows('SELECT count(*)::int AS total FROM accounts')).toEqual([
      {total: 5},
    ]);
    expect(await findUniqueUserByEmail(db, ' ROOT@LOCAL.TEST ')).toMatchObject({
      kind: 'found',
      user: {
        id: 1,
        role: 100,
        password: 'hash1',
        authVersion: 7,
        lastLoginAt: 500,
        usedQuota: 40,
        requestCount: 3,
        setting: {language: 'zh-CN'},
      },
    });
    expect(await findUserById(db, 2)).toMatchObject({
      role: 10,
      githubId: '1234',
      password: 'hash2',
    });
    expect(await findUserById(db, 4)).toBeUndefined();
    expect(await findUserByIdUnscoped(db, 4)).toMatchObject({
      status: 2,
      role: 1,
    });
    const page = await searchUsersPage(db, {
      role: 10,
      status: 1,
      page: 1,
      pageSize: 10,
    });
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.id)).toEqual([3, 2]);
    const service = new AuthzAndPatService({db});
    const catalog = service
      .getAllCatalogDefinitions()
      .flatMap((r) => r.actions.map((a) => r.resource + ':' + a))
      .sort();
    const grants = await pg.query<{scope: string}>(
      `SELECT resource || ':' || action AS scope FROM permissions`,
    );
    expect(grants.rows.map((row) => row.scope).sort()).toEqual(catalog);
    const matrix = async (id: number) =>
      (await service.getUserRbacPermissions(id)).effective_permissions;
    expect(await matrix(2)).toMatchObject({
      'channel:write': false,
      'audit:read': true,
      'channel:operate': false,
    });
    expect((await findUserById(db, 5))?.role).toBe(11);
    expect(await matrix(5)).toEqual(await matrix(3));
    expect(await matrix(3)).toMatchObject({
      'channel:write': true,
      'audit:read': false,
      'channel:operate': false,
    });
    expect(await service.getAuthzCatalog()).toContainEqual(
      expect.objectContaining({
        resource: 'channel',
        actions: expect.arrayContaining([
          expect.objectContaining({
            action: 'operate',
            default_admin_granted: false,
          }),
        ]),
      }),
    );
    await db.transaction((tx) => replaceBuiltinRole(tx, 2, USER_ROLE.COMMON));
    expect((await findUserById(db, 2))?.role).toBe(1);
    expect((await matrix(2))['audit:read']).toBe(false);
    await db.transaction((tx) => replaceBuiltinRole(tx, 2, USER_ROLE.ADMIN));
    expect((await matrix(2))['audit:read']).toBe(true);
    await service.setUserRbacPermissions({targetUserId: 2, overrides: []});
    expect(await matrix(2)).toEqual(await matrix(3));
    await service.setUserRbacPermissions({
      targetUserId: 2,
      overrides: [{resource: 'channel', action: 'operate', effect: 'allow'}],
    });
    expect((await matrix(2))['channel:operate']).toBe(false);
    await expect(
      service.setUserRbacPermissions({targetUserId: 1, overrides: []}),
    ).rejects.toThrow(/root/);
    await db.transaction((tx) => hardDeleteUserAndAuthArtifactsInTx(tx, 2));
    for (const name of [
      'accounts',
      'user_roles',
      'tokens',
      'user_access_tokens',
      'user_oauth_bindings',
      'external_identity_claims',
    ]) {
      expect(await rows(`SELECT 1 FROM ${name} WHERE user_id=2`)).toEqual([]);
    }
    expect(await rows('SELECT 1 FROM roles WHERE owner_user_id=2')).toEqual([]);
    expect(await findUserById(db, 3)).toMatchObject({role: 10});
  } finally {
    await pg.close();
  }
}, 30000);
