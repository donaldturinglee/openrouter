import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {beforeAll, afterAll, describe, expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {
  ChannelType,
  channels,
} from '../../services/channel_service/domain/channel.js';
import {insertChannelAbilities} from '../../services/channel_service/repository/ability_repository.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {
  generateTokenKey,
  tokens,
} from '../../services/token_service/domain/token.js';
import {insertUser} from '../../services/user_service/repository/user_repository.js';

describe('POST /v1/decisions', () => {
  const model = 'gpt-6-luna';
  const token = generateTokenKey();
  const other = generateTokenKey();
  const body = {
    model,
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_json',
            data: {issue: 'Frozen screen', image_url: 'data only'},
          },
        ],
      },
    ],
    prompt_cache_options: {mode: 'explicit', ttl: '30m'},
    questions: [
      {type: 'predicate', name: 'urgent', instructions: 'Is this urgent?'},
      {
        type: 'choice',
        instructions: 'Select a team',
        choices: [{value: 'support'}, {value: 'billing'}],
      },
      {
        type: 'score',
        instructions: 'Rate the severity',
        levels: [{label: 'minor'}, {label: 'major'}],
      },
    ],
  };
  const upstream = {
    model,
    answers: [
      {type: 'predicate', name: 'urgent', probability: 0.9},
      {
        type: 'choice',
        name: null,
        choice: 'support',
        confidence: 0.8,
        probabilities: [
          {value: 'support', probability: 0.9},
          {value: 'billing', probability: 0.1},
        ],
      },
      {type: 'refusal', name: null},
    ],
    usage: {
      input_tokens: 1000,
      input_tokens_details: {cached_tokens: 200, cache_write_tokens: 80},
      output_tokens: 0,
      total_tokens: 1000,
    },
  };
  const calls: {url: string; auth: string | null; body: unknown}[] = [];
  let pg: PGlite;
  let created: ReturnType<typeof createApp>;
  let failPrimary = false;
  let invalidResponse: unknown;
  beforeAll(async () => {
    pg = new PGlite();
    const database = drizzle(pg);
    await migrate(database, {migrationsFolder: DEFAULT_MIGRATIONS_FOLDER});
    const db = database as unknown as DatabaseClient;
    const user = await insertUser(db, {
      username: 'classifier',
      passwordHash: '',
    });
    await db.insert(tokens).values(
      [token, other].map((key) => ({
        userId: user!.id,
        key,
        modelLimitsEnabled: true,
        modelLimits: key === token ? model : 'gpt-4o',
      })),
    );
    const rows = await db
      .insert(channels)
      .values([
        {
          type: ChannelType.Anthropic,
          name: 'incompatible',
          models: model,
          key: 'unused',
          priority: 20,
          baseUrl: 'https://other.test',
        },
        {
          type: ChannelType.OpenAI,
          name: 'primary',
          models: model,
          key: 'primary',
          priority: 10,
          baseUrl: 'https://primary.test',
          setting: '{"force_format":true}',
        },
        {
          type: ChannelType.OpenAI,
          name: 'backup',
          models: model,
          key: 'backup',
          priority: 5,
          baseUrl: 'https://backup.test/v1',
          modelMapping: JSON.stringify({[model]: 'mapped-luna'}),
        },
      ])
      .returning();
    for (const row of rows) await insertChannelAbilities(db, row);
    const optionCenter = new OptionCenter();
    await optionCenter.loadFromDatabase(db);
    optionCenter.applyCommittedOptionMapEntries({RetryTimes: '1'});
    created = createApp({
      db,
      optionCenter,
      silentAccessLogs: true,
      config: loadAppConfig({
        SESSION_SECRET: 'decisions-test-session',
        CRYPTO_SECRET: 'decisions-test-crypto',
        MEMORY_CACHE_ENABLED: 'false',
        BATCH_UPDATE_ENABLED: 'false',
      }),
      fetchFn: async (input, init) => {
        const url = String(input);
        calls.push({
          url,
          auth: new Headers(init?.headers).get('authorization'),
          body: JSON.parse(String(init?.body)),
        });
        if (failPrimary && url.includes('primary.test'))
          return Response.json(
            {error: {type: 'server_error', message: 'try again'}},
            {status: 500},
          );
        if (invalidResponse !== undefined)
          return Response.json(invalidResponse);
        return Response.json(upstream);
      },
    });
  }, 30000);

  afterAll(async () => {
    created?.dispose();
    await pg?.close();
  });
  const send = (key = token) =>
    request(created.app)
      .post('/v1/decisions')
      .set('Authorization', 'Bearer sk-' + key);

  it('checks token permissions and input before sending anything upstream', async () => {
    const start = calls.length;
    await request(created.app).post('/v1/decisions').send(body).expect(401);
    await send(other).send(body).expect(403);
    await send().send({model, questions: body.questions}).expect(400);
    await send()
      .send({...body, questions: []})
      .expect(400);
    await send()
      .send({...body, stream: true})
      .expect(400);
    expect(calls).toHaveLength(start);
  });

  it('returns native answers, counts cached inputs once and records one charge for the request', async () => {
    const before = await pg.query<{quota: number}>(
      'SELECT used_quota AS quota FROM users',
    );
    const res = await send().send(body);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual(upstream);
    expect(calls.at(-1)).toEqual({
      url: 'https://primary.test/v1/decisions',
      auth: 'Bearer primary',
      body,
    });
    // (720 * $0.10 + 200 * $0.01 + 80 * $0.125) * 500000 / 1000000 = 42.
    const after = await pg.query<{quota: number}>(
      'SELECT used_quota AS quota FROM users',
    );
    expect(after.rows[0]!.quota - before.rows[0]!.quota).toBe(42);
    const log = await pg.query(
      'SELECT model_name,prompt_tokens,completion_tokens,quota FROM logs WHERE type=2 ORDER BY id DESC LIMIT 1',
    );
    expect(log.rows[0]).toEqual({
      model_name: model,
      prompt_tokens: 1000,
      completion_tokens: 0,
      quota: 42,
    });
  });

  it('rebuilds the body with the backup model and key on retry', async () => {
    const start = calls.length;
    failPrimary = true;
    try {
      await send().send(body).expect(200);
      expect(calls.slice(start)).toEqual([
        {
          url: 'https://primary.test/v1/decisions',
          auth: 'Bearer primary',
          body,
        },
        {
          url: 'https://backup.test/v1/decisions',
          auth: 'Bearer backup',
          body: {...body, model: 'mapped-luna'},
        },
      ]);
    } finally {
      failPrimary = false;
    }
  });

  it('leaves usage unchanged and returns 502 for invalid HTTP 200 responses', async () => {
    const usage = async () =>
      (
        await pg.query(
          'SELECT u.used_quota AS user_usage, t.used_quota AS token_usage FROM users u JOIN tokens t ON u.id=t.user_id WHERE t.key=$1',
          [token],
        )
      ).rows[0];
    const before = await usage();
    expect(before).toBeDefined();
    try {
      for (const payload of [
        null,
        {error: {type: 'server_error', message: 'invalid result'}},
        {answers: upstream.answers},
      ]) {
        invalidResponse = payload;
        await send().send(body).expect(502);
        expect(await usage()).toEqual(before);
      }
    } finally {
      invalidResponse = undefined;
    }
  });

  it('advertises the Decisions endpoint for the configured model', async () => {
    const catalog = await created.pricingService.getPricingResponse();
    expect(catalog.supported_endpoint['openai-decisions']).toEqual({
      path: '/v1/decisions',
      method: 'POST',
    });
    expect(catalog.data).toContainEqual(
      expect.objectContaining({
        model_name: model,
        supported_endpoint_types: expect.arrayContaining(['openai-decisions']),
      }),
    );
  });
});
