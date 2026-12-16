import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {expect, it} from 'vitest';
import {DEFAULT_MIGRATIONS_FOLDER} from '../../framework/database/postgresql.js';

it('splits key pools without re-enabling disabled credentials or duplicating historical usage', async () => {
  const db = new PGlite();
  const migration = '0016_retire_channel_key_pools.sql';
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
      INSERT INTO channels (name, key, status, used_quota, models, channel_info) VALUES
        ('pool', E'disabled\\r\\nactive\\nother\\nauto', 1, 440, 'model',
          '{"is_multi_key":true,"multi_key_status_list":{"0":2,"3":3}}'),
        ('off', '["first","second"]', 2, 30, 'model', '{"is_multi_key":true}'),
        ('single', 'untouched', 1, 70, 'model', '{"is_multi_key":false}'),
        ('empty', '', 1, 0, 'model', '{"is_multi_key":true}');
      INSERT INTO abilities (model, channel_id, enabled, priority, weight)
        SELECT 'model', id, status = 1, 10, 5 FROM channels;
    `);
    await apply(migration);
    expect(
      await rows(`
      SELECT key, status, used_quota, enabled FROM channels
      JOIN abilities ON channel_id = id WHERE model = 'model' AND abilities.priority=10 AND abilities.weight=5 ORDER BY key
    `),
    ).toEqual([
      {key: '', status: 2, used_quota: 0, enabled: false},
      {key: 'active', status: 1, used_quota: 440, enabled: true},
      {key: 'auto', status: 3, used_quota: 0, enabled: false},
      {key: 'disabled', status: 2, used_quota: 0, enabled: false},
      {key: 'first', status: 2, used_quota: 30, enabled: false},
      {key: 'other', status: 1, used_quota: 0, enabled: true},
      {key: 'second', status: 2, used_quota: 0, enabled: false},
      {key: 'untouched', status: 1, used_quota: 70, enabled: true},
    ]);
    expect(
      await rows("SELECT id, name FROM channels WHERE key = 'active'"),
    ).toEqual([{id: 1, name: 'pool'}]);
    expect(
      await rows(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'channels' AND column_name = 'channel_info'",
      ),
    ).toEqual([]);
  } finally {
    await db.close();
  }
}, 30_000);
