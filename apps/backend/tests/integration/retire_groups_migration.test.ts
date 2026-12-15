import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {expect, it} from 'vitest';
import {DEFAULT_MIGRATIONS_FOLDER} from '../../framework/database/postgresql.js';

it('merges overlapping usage buckets and keeps restricted channels offline when retiring groups', async () => {
  const db = new PGlite();
  const migration = '0015_retire_groups.sql';
  const apply = async (name: string) => {
    const sql = await readFile(join(DEFAULT_MIGRATIONS_FOLDER, name), 'utf8');
    await db.exec('BEGIN;\n' + sql + '\nCOMMIT;');
  };
  const rows = async (sql: string) => (await db.query(sql)).rows;
  try {
    const files = await readdir(DEFAULT_MIGRATIONS_FOLDER);
    for (const file of files.sort()) {
      if (file.endsWith('.sql') && file < migration) await apply(file);
    }
    await db.exec(`
      INSERT INTO users (username,password,quota,"group") VALUES ('tester','',50000,'vip');
      INSERT INTO tokens ("key","group",model_limits_enabled,model_limits,remain_quota) VALUES ('unused','vip',true,'foo',1200);
      INSERT INTO channels ("group") VALUES ('vip, default'),('vip');
      INSERT INTO abilities ("group",model,channel_id,enabled) VALUES ('default','foo',1,true),('vip','foo',1,true),('vip','foo',2,true);
      INSERT INTO logs (quota,"group") VALUES (41,'vip');
      INSERT INTO tasks (created_at,updated_at,task_id,platform,user_id,channel_id,user_group) VALUES (1,1,'job','test',1,2,'vip');
      INSERT INTO quota_data ("group",count,quota,token_used) VALUES ('vip',7,41,13),('default',2,4,8);
      INSERT INTO perf_metrics ("group",bucket_time,total_count,success_count,updated_at,latency_sum_ms) VALUES ('vip',10,3,2,50,112),('default',10,5,1,90,5),('vip',20,1,0,12,20);
    `);
    await apply(migration);

    expect(await rows('SELECT id, status FROM channels ORDER BY id')).toEqual([
      {id: 1, status: 1},
      {id: 2, status: 2},
    ]);
    expect(
      await rows(
        'SELECT channel_id, enabled FROM abilities ORDER BY channel_id',
      ),
    ).toEqual([
      {channel_id: 1, enabled: true},
      {channel_id: 2, enabled: false},
    ]);
    expect(
      await rows('SELECT count, quota, token_used FROM quota_data'),
    ).toEqual([{count: 9, quota: 45, token_used: 21}]);
    expect(
      await rows(
        'SELECT total_count, success_count, updated_at, latency_sum_ms FROM perf_metrics ORDER BY bucket_time',
      ),
    ).toEqual([
      {total_count: 8, success_count: 3, updated_at: 90, latency_sum_ms: 117},
      {total_count: 1, success_count: 0, updated_at: 12, latency_sum_ms: 20},
    ]);
    expect(await rows('SELECT quota FROM users')).toEqual([{quota: 50000}]);
    expect(
      await rows(
        'SELECT model_limits_enabled,model_limits,remain_quota FROM tokens',
      ),
    ).toEqual([
      {model_limits_enabled: true, model_limits: 'foo', remain_quota: 1200},
    ]);
    expect(
      await rows(
        'SELECT quota, "group" FROM logs JOIN archived_log_groups USING (id)',
      ),
    ).toEqual([{quota: 41, group: 'vip'}]);
    expect(
      await rows(
        'SELECT task_id,user_group FROM tasks JOIN archived_task_groups USING (id)',
      ),
    ).toEqual([{task_id: 'job', user_group: 'vip'}]);
  } finally {
    await db.close();
  }
}, 30_000);
