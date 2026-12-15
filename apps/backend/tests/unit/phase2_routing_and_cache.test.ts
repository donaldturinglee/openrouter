import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {checkTokenClientIpAllowed} from '../../framework/security/token_auth_middleware.js';
import {
  createBodyStorage,
  getTrackedDiskCacheBytes,
  readBodyJsonFields,
} from '../../framework/web/body_storage.js';
import {
  ChannelType,
  DEFAULT_CHANNEL_INFO,
} from '../../services/channel_service/domain/channel.js';
import {
  NAME_RULE_CONTAINS,
  NAME_RULE_EXACT,
  NAME_RULE_PREFIX,
  NAME_RULE_SUFFIX,
  resolveModelMetadataByPrecedence,
} from '../../services/channel_service/domain/model_meta.js';
import {
  buildCachedChannelEntry,
  channelSatisfiesFilters,
} from '../../services/channel_service/service/channel_cache_service.js';
import {
  ChannelConstraints,
  PIN_RANK_ORIGIN_TASK,
  PIN_RANK_TOKEN,
  resolveChainedModelMapping,
} from '../../services/channel_service/service/channel_select_service.js';
import {
  collectPendingUpstreamModelChanges,
  planChannelPriorityMove,
} from '../../services/channel_service/service/channel_service.js';
import {
  generateTokenKey,
  maskTokenKey,
} from '../../services/token_service/domain/token.js';
import {insertToken} from '../../services/token_service/repository/token_repository.js';
import {
  TokenCacheManager,
  deriveTokenCacheFenceKey,
  deriveTokenCacheKey,
} from '../../services/token_service/service/token_cache_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from './valkey_lua_test_helper.js';

describe('Phase 2 unit tests: token cache MAC & fence, BodyStorage, constraints, model_mapping cycles, priority & metadata precedence', () => {
  let pglite: PGlite;
  let db: DatabaseClient;
  let tempCacheRoot: string;

  beforeAll(async () => {
    pglite = new PGlite();
    db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });
    tempCacheRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'openrouter-phase2-body-'),
    );
  });

  afterAll(async () => {
    await pglite?.close();
    if (tempCacheRoot) {
      await fs.rm(tempCacheRoot, {recursive: true, force: true});
    }
  });

  it('masks raw token keys accurately and verifies Valkey CacheMAC, counter preservation on repair, and 10s mutation fence', async () => {
    expect(maskTokenKey('abcd')).toBe('****');
    expect(maskTokenKey('abcdefgh')).toBe('ab****gh');
    const raw48 = generateTokenKey();
    expect(raw48).toHaveLength(48);
    expect(maskTokenKey(raw48)).toBe(
      `${raw48.slice(0, 4)}**********${raw48.slice(-4)}`,
    );

    let nowMs = 1_740_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => nowMs);
    const cryptoSecret = 'unit-test-token-crypto-secret';
    const tokenCache = new TokenCacheManager({
      db,
      valkey: valkeySim.client,
      cryptoSecret,
      syncFrequencySeconds: 60,
      nowMs: () => nowMs,
    });

    const created = await insertToken(db, {
      userId: 42,
      name: 'prod-key',
      key: raw48,
      status: 1,
      createdTime: 1_740_000_000,
      accessedTime: 1_740_000_000,
      expiredTime: -1,
      remainQuota: 500_000,
      unlimitedQuota: false,
      modelLimitsEnabled: true,
      modelLimits: 'gpt-4o',
      allowIps: '',
      usedQuota: 100,
      allowUserQuotaQuery: true,
    });

    // Cold read populates Valkey
    const firstRead = await tokenCache.getTokenByKey(raw48);
    expect(firstRead?.id).toBe(created.id);
    const cacheKey = deriveTokenCacheKey(cryptoSecret, raw48);
    expect(valkeySim.hashes.has(cacheKey)).toBe(true);

    // Volatile Lua counter adjustments (`RemainQuota`, `UsedQuota`, `AccessedTime`) keep CacheMAC valid!
    await tokenCache.applyTokenQuotaDelta(
      raw48,
      created.id,
      -50_000,
      50_000,
      1_740_000_099,
    );
    const cachedAfterDelta = await tokenCache.getCachedTokenByKey(raw48);
    expect(cachedAfterDelta?.remainQuota).toBe(450_000);
    expect(cachedAfterDelta?.usedQuota).toBe(50_100);
    expect(cachedAfterDelta?.accessedTime).toBe(1_740_000_099);

    // Tampering with a protected field (`ModelLimits`) invalidates CacheMAC; fallback DB repair restores metadata
    // WHILE preserving the valid in-flight numeric quota counters (`450_000` & `50_100`)!
    valkeySim.hashes.get(cacheKey)!.Group = 'legacy';
    valkeySim.hashes.get(cacheKey)!.ModelLimits = 'tampered-model';
    expect(await tokenCache.getCachedTokenByKey(raw48)).toBeUndefined();
    const repaired = await tokenCache.getTokenByKey(raw48);
    expect(repaired?.modelLimits).toBe('gpt-4o');
    const afterRepairCached = await tokenCache.getCachedTokenByKey(raw48);
    expect(afterRepairCached?.modelLimits).toBe('gpt-4o');
    expect(valkeySim.hashes.get(cacheKey)).not.toHaveProperty('Group');
    expect(afterRepairCached?.remainQuota).toBe(450_000);
    expect(afterRepairCached?.usedQuota).toBe(50_100);

    // Mutation raises 10s fence `token:fence:{token:<hmac>}` -> blocks cache re-initialization until 10s elapses!
    await tokenCache.invalidateTokenCacheForMutation(raw48);
    const fenceKey = deriveTokenCacheFenceKey(cryptoSecret, raw48);
    expect(valkeySim.strings.get(fenceKey)).toBe('1');
    expect(valkeySim.hashes.has(cacheKey)).toBe(false);

    const fencedInitCode = await tokenCache.cacheInitToken(created);
    expect(fencedInitCode).toBe(0);
    expect(valkeySim.hashes.has(cacheKey)).toBe(false);

    // Advance past 10-second fence window -> cache can initialize again
    nowMs += 10_500;
    const unfencedInitCode = await tokenCache.cacheInitToken(created);
    expect(unfencedInitCode).toBe(1);
    expect(valkeySim.hashes.has(cacheKey)).toBe(true);
  });

  it('spills large BodyStorage payloads to disk, reads JSON fields through bounded windows, and rejects duplicate model keys', async () => {
    const duplicateJson = Buffer.from(
      '{"model":"gpt-4o","messages":[],"\\u006dodel":"gpt-4o-mini"}',
      'utf8',
    );
    const memDup = await createBodyStorage(duplicateJson, {
      diskCacheEnabled: false,
    });
    await expect(
      readBodyJsonFields(memDup, ['model'], {checkDuplicateModelKey: true}),
    ).rejects.toThrow('model must be provided once');
    await memDup.close();

    // Disk-backed BodyStorage (`threshold = 0 MB` so even a 2 KB payload spills to disk)
    const largePayload = JSON.stringify({
      model: 'claude-sonnet-4-5-20250929',
      metadata: 'sample',
      messages: [{role: 'user', content: 'x'.repeat(2048)}],
    });
    const diskStorage = await createBodyStorage(
      Buffer.from(largePayload, 'utf8'),
      {
        diskCacheEnabled: true,
        diskCacheThresholdMb: 0,
        diskCacheMaxSizeMb: 10,
        diskCachePath: tempCacheRoot,
      },
    );
    expect(diskStorage.isDisk()).toBe(true);
    expect(getTrackedDiskCacheBytes()).toBeGreaterThan(2000);

    const fields = await readBodyJsonFields(
      diskStorage,
      ['model', 'metadata'],
      {
        checkDuplicateModelKey: true,
      },
    );
    expect(fields).toEqual({
      model: 'claude-sonnet-4-5-20250929',
      metadata: 'sample',
    });

    // Independent zero-copy replay streams can read concurrently or sequentially
    const readStreamToString = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of diskStorage.newReader()) {
        chunks.push(Buffer.from(chunk as Uint8Array));
      }
      return Buffer.concat(chunks).toString('utf8');
    };
    expect(await readStreamToString()).toBe(largePayload);
    expect(await readStreamToString()).toBe(largePayload);

    await diskStorage.close();
    expect(getTrackedDiskCacheBytes()).toBe(0);
  });

  it('resolves chained model_mapping redirects and detects cycles while allowing direct and terminal self-maps', () => {
    const chainMap = {
      'gpt-4': 'gpt-4-turbo',
      'gpt-4-turbo': 'gpt-4o-2024-11-20',
    };
    expect(resolveChainedModelMapping('gpt-4', chainMap)).toEqual({
      upstreamModelName: 'gpt-4o-2024-11-20',
      isModelMapped: true,
    });

    // Base model fallback strips `@` modifiers
    expect(
      resolveChainedModelMapping('qwen3-max@thinking:on', {
        'qwen3-max': 'qwen-max-latest',
      }),
    ).toEqual({
      upstreamModelName: 'qwen-max-latest',
      isModelMapped: true,
    });

    // Direct self-map on origin (`a -> a`) is a no-op (`isModelMapped: false`)
    expect(resolveChainedModelMapping('gpt-4o', {'gpt-4o': 'gpt-4o'})).toEqual({
      upstreamModelName: 'gpt-4o',
      isModelMapped: false,
    });

    // Terminal self-map after hop (`a -> b`, `b -> b`) terminates cleanly at `b`
    expect(
      resolveChainedModelMapping('alias-m', {
        'alias-m': 'real-m',
        'real-m': 'real-m',
      }),
    ).toEqual({
      upstreamModelName: 'real-m',
      isModelMapped: true,
    });

    // Multi-node cycle (`a -> b -> c -> a`) throws `model_mapping_contains_cycle`
    expect(() =>
      resolveChainedModelMapping('m-a', {
        'm-a': 'm-b',
        'm-b': 'm-c',
        'm-c': 'm-a',
      }),
    ).toThrow('model_mapping_contains_cycle');
  });

  it('enforces ranked ChannelConstraints pin merging, filter order, IPv4/IPv6 CIDR matching, priority moves, upstream model diff, and name_rule precedence', () => {
    // 1. Pin ranking & merge
    const constraints = new ChannelConstraints();
    constraints.addPin({
      channelId: 9,
      source: 'origin_task',
      rank: PIN_RANK_ORIGIN_TASK,
      retryMode: 'same_channel',
    });
    constraints.addPin({
      channelId: 3,
      source: 'token',
      rank: PIN_RANK_TOKEN,
      retryMode: 'single_attempt',
    });
    const resolved = constraints.resolvedPin();
    expect(resolved.found).toBe(true);
    if (resolved.found) {
      expect(resolved.pin.channelId).toBe(3);
      expect(resolved.pin.source).toBe('token');
      expect(resolved.overridden.map((p) => p.channelId)).toEqual([9]);
    }
    expect(constraints.suppressesRetry()).toBe(true);

    // Same-channel merge keeps stricter retry mode
    const sameCh = new ChannelConstraints();
    sameCh.addPin({
      channelId: 5,
      source: 'origin_task',
      rank: PIN_RANK_ORIGIN_TASK,
      retryMode: 'same_channel',
    });
    sameCh.addPin({
      channelId: 5,
      source: 'token',
      rank: PIN_RANK_TOKEN,
      retryMode: 'single_attempt',
    });
    const merged = sameCh.resolvedPin();
    expect(merged.found && merged.pin.retryMode).toBe('single_attempt');

    // 2. filter evaluation order (`request_path` fails before `responses_websocket`)
    const advChannel = buildCachedChannelEntry({
      id: 77,
      type: ChannelType.AdvancedCustom,
      key: 'sk-upstream',
      openaiOrganization: null,
      testModel: null,
      status: 1,
      name: 'adv',
      weight: 1,
      createdTime: 0,
      testTime: 0,
      responseTime: 0,
      baseUrl: 'https://example.com',
      other: '',
      balance: 0,
      balanceUpdatedTime: 0,
      models: 'gpt-4o',
      usedQuota: 0,
      modelMapping: '',
      statusCodeMapping: '',
      priority: 0,
      autoBan: 1,
      otherInfo: '',
      tag: '',
      setting: JSON.stringify({responses_websocket_enabled: false}),
      paramOverride: '',
      headerOverride: '',
      remark: '',
      channelInfo: {...DEFAULT_CHANNEL_INFO},
      settings: JSON.stringify({
        advanced_custom: {
          routes: {'/v1/chat/completions': {enabled: true}},
        },
      }),
    });
    const filterRes = channelSatisfiesFilters(advChannel, 'gpt-4o', [
      {kind: 'responses_websocket'},
      {kind: 'request_path', requestPath: '/v1/embeddings'},
    ]);
    expect(filterRes).toEqual({
      satisfied: false,
      failedKind: 'request_path',
    });

    // 3. IPv4 / IPv6 / IPv4-mapped IPv6 CIDR matching
    expect(
      checkTokenClientIpAllowed('::ffff:10.12.34.56', ['10.0.0.0/8']),
    ).toBe('allowed');
    expect(checkTokenClientIpAllowed('192.168.1.99', ['10.0.0.0/8'])).toBe(
      'denied',
    );
    expect(checkTokenClientIpAllowed('2001:db8::42', ['2001:db8::/32'])).toBe(
      'allowed',
    );

    // 4. Priority reorder planner
    const items = [
      {id: 1, priority: 10},
      {id: 2, priority: 5},
      {id: 3, priority: 0},
    ];
    const moveAbove = planChannelPriorityMove(items, {
      id: 3,
      target_id: 1,
      position: 'before',
    });
    expect(moveAbove).toEqual([{id: 3, previous: 0, priority: 20}]);

    // 5. Upstream model diff (`model_mapping` virtual source preserved, target covered, `regex:` ignored)
    const diff = collectPendingUpstreamModelChanges({
      localModels: ['virtual-gpt4', 'gpt-4o', 'retired-model'],
      upstreamModels: [
        'gpt-4o',
        'gpt-4o-2024-11-20',
        'gpt-4o-realtime-preview',
        'new-model-1',
      ],
      ignoredModels: ['regex:^gpt-4o-realtime'],
      modelMapping: {'virtual-gpt4': 'gpt-4o-2024-11-20'},
    });
    expect(diff.pendingAddModels).toEqual(['new-model-1']);
    expect(diff.pendingRemoveModels).toEqual(['retired-model']);

    // 6. Metadata `name_rule` precedence: exact (`0`) -> prefix (`1`) -> suffix (`3`) -> contains (`2`)
    const metaRules = [
      {id: 1, modelName: 'flash', nameRule: NAME_RULE_CONTAINS},
      {id: 2, modelName: '-preview', nameRule: NAME_RULE_SUFFIX},
      {id: 3, modelName: 'gemini-', nameRule: NAME_RULE_PREFIX},
      {id: 4, modelName: 'gemini-2.5-flash', nameRule: NAME_RULE_EXACT},
    ];
    const resolvedMeta = resolveModelMetadataByPrecedence(metaRules, [
      'gemini-2.5-flash',
      'gemini-2.0-flash-preview',
      'custom-flash-preview',
      'my-flash-v1',
    ]);
    expect(resolvedMeta.get('gemini-2.5-flash')?.id).toBe(4); // exact wins
    expect(resolvedMeta.get('gemini-2.0-flash-preview')?.id).toBe(3); // prefix beats suffix & contains
    expect(resolvedMeta.get('custom-flash-preview')?.id).toBe(2); // suffix beats contains
    expect(resolvedMeta.get('my-flash-v1')?.id).toBe(1); // contains fallback
  });
});
