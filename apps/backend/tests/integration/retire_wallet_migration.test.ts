import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {expect, it} from 'vitest';
import {DEFAULT_MIGRATIONS_FOLDER} from '../../framework/database/postgresql.js';

it('archives balances and check-ins while preserving usage and access controls', async () => {
  const db = new PGlite();
  const migration = '0017_retire_wallet.sql';
  const apply = async (name: string) => {
    const sql = await readFile(join(DEFAULT_MIGRATIONS_FOLDER, name), 'utf8');
    await db.exec('BEGIN;\n' + sql + '\nCOMMIT;');
  };
  const rows = async (sql: string) =>
    (await db.query<Record<string, unknown>>(sql)).rows;
  try {
    const files = await readdir(DEFAULT_MIGRATIONS_FOLDER);
    for (const file of files.sort()) {
      if (file.endsWith('.sql') && file < migration) await apply(file);
    }
    await db.exec(`
      INSERT INTO users (username,password,quota,used_quota,request_count,setting)
        VALUES ('user','',1200,400,7,'{"quota_warning_enabled":true,"quota_warning_threshold":100,"language":"zh-CN"}');
      INSERT INTO tokens (key,status,expired_time,remain_quota,used_quota,deleted_at) VALUES
        ('active',1,-1,100,50,NULL), ('manual',2,-1,0,50,NULL), ('expired',3,1,0,50,NULL),
        ('exhausted',4,-1,0,50,NULL),('past',4,1,0,50,NULL), ('deleted',4,-1,0,50,now());
      INSERT INTO checkins(user_id,checkin_date,quota_awarded) VALUES(1,'2026-01-01',20);
      INSERT INTO user_access_tokens(user_id,name,token_hash,token_hint,scopes)
        VALUES(1,'pat','hash','hint','["wallet:read","profile:read","wallet:write"]');
      INSERT INTO tasks(created_at,updated_at,platform,user_id,channel_id,task_id,billing_context) VALUES(1,1,'video',1,1,'job','{"rawTokenKey":"removed","tokenUnlimited":true,"plan":{}}');
    `);
    await apply(migration);
    expect(
      await rows('SELECT used_quota, request_count, setting FROM users'),
    ).toEqual([
      {used_quota: 400, request_count: 7, setting: {language: 'zh-CN'}},
    ]);
    expect(await rows('SELECT quota FROM archived_user_balances')).toEqual([
      {quota: 1200},
    ]);
    expect(await rows('SELECT quota_awarded FROM archived_checkins')).toEqual([
      {quota_awarded: 20},
    ]);
    expect(
      await rows(
        'SELECT remain_quota FROM archived_token_limits WHERE token_id=1',
      ),
    ).toEqual([{remain_quota: 100}]);
    expect(
      (
        await rows('SELECT status FROM tokens WHERE used_quota=50 ORDER BY id')
      ).map((row) => row.status),
    ).toEqual([1, 2, 3, 1, 3, 4]);
    expect(
      await rows('SELECT scopes::jsonb AS scopes FROM user_access_tokens'),
    ).toEqual([{scopes: ['profile:read']}]);
    expect(
      await rows('SELECT billing_context::jsonb AS context FROM tasks'),
    ).toEqual([{context: {plan: {}}}]);
    expect(
      await rows(`SELECT column_name FROM information_schema.columns WHERE
       (table_name='users' AND column_name='quota') OR
       (table_name='tokens' AND column_name IN ('remain_quota','unlimited_quota','allow_user_quota_query')) OR
       table_name='checkins'`),
    ).toEqual([]);
  } finally {
    await db.close();
  }
}, 30000);
