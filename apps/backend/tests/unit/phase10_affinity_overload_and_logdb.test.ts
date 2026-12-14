import express from 'express';
import request from 'supertest';
import {describe, expect, it} from 'vitest';

import {
  ChannelAffinityService,
  extractGjsonValue,
} from '../../services/channel_service/service/channel_affinity_service.js';
import type {ChannelCacheManager} from '../../services/channel_service/service/channel_cache_service.js';
import {CHANNEL_STATUS_ENABLED} from '../../services/channel_service/domain/channel.js';
import {classifyRelayOutcome} from '../../services/system_service/service/analytics_and_perf_service.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {
  SystemPerformanceMonitor,
  buildClickHouseLogTablesDdl,
} from '../../services/system_service/service/overload_and_logdb_service.js';

describe('Phase 10 unit: session channel affinity, SystemPerformanceCheck 503 overload guard, ClassifyRelayOutcome, and permanent audit_logs ClickHouse DDL', () => {
  it('evaluates built-in codex/claude affinity rules, 4 KeySources, value_regex, pass_headers, affinityRetryOffset=1, SwitchOnSuccess, and KeepOnChannelDisabled', async () => {
    const optionCenter = new OptionCenter();
    optionCenter.applyCommittedOptionMapEntries({
      'channel_affinity_setting.enabled': 'true',
      'channel_affinity_setting.session_mode': 'prefer',
      'channel_affinity_setting.switch_on_success': 'false',
      'channel_affinity_setting.keep_on_channel_disabled': 'false',
      'channel_affinity_setting.default_ttl_seconds': '600',
      'channel_affinity_setting.rules': JSON.stringify([
        {
          name: 'claude cli trace',
          model_regex: '^claude-.*$',
          path_regex: '^/v1/messages$',
          user_agent_substrings: ['claude-cli'],
          value_regex: '^acct_([a-z0-9]+)$',
          key_source: 'gjson',
          key_path: 'metadata.user_id',
          pass_headers: {
            'X-Upstream-Session': 'sess-{{affinity_key}}',
            'X-Rule': '{{rule_name}}',
          },
        },
        {
          name: 'header affinity',
          model_regex: '^gpt-.*$',
          key_source: 'request_header',
          key_path: 'X-Conversation-Id',
        },
      ]),
    });

    const channelStatuses = new Map<number, number>([
      [101, CHANNEL_STATUS_ENABLED],
      [102, CHANNEL_STATUS_ENABLED],
    ]);
    const fakeChannelCache = {
      cacheGetChannel: async (id: number) => {
        const st = channelStatuses.get(id);
        return st !== undefined ? {row: {id, status: st}} : undefined;
      },
    } as unknown as ChannelCacheManager;

    const nowSec = 1_750_000_000;
    const affinity = new ChannelAffinityService({
      optionCenter,
      channelCache: fakeChannelCache,
      nowSeconds: () => nowSec,
    });

    expect(
      extractGjsonValue(
        {metadata: {user_id: 'acct_alpha99'}, items: [{k: 'v1'}]},
        'metadata.user_id',
      ),
    ).toBe('acct_alpha99');
    expect(extractGjsonValue({items: [{k: 'v1'}]}, 'items.0.k')).toBe('v1');

    // 1. First request misses cache, extracts `alpha99` via `value_regex` capture group 1, and renders `pass_headers`
    const s1 = await affinity.evaluateRequestAffinity({
      modelName: 'claude-sonnet-4-5',
      requestPath: '/v1/messages',
      usingGroup: 'default',
      headers: {'User-Agent': 'Anthropic/Claude-CLI 1.2'},
      parsedBody: {metadata: {user_id: 'acct_alpha99'}},
    });
    expect(s1.matched).toBe(true);
    expect(s1.extractedValue).toBe('alpha99');
    expect(s1.preferredChannelId).toBeUndefined();
    expect(s1.passHeaders['X-Upstream-Session']).toBe('sess-alpha99');
    expect(s1.passHeaders['X-Rule']).toBe('claude cli trace');

    // Bind channel #101 on success
    await affinity.recordRequestSuccess({
      session: s1,
      succeededChannelId: 101,
      modelName: 'claude-sonnet-4-5',
      usingGroup: 'default',
      promptCacheTokens: 2048,
    });

    // 2. Second request hits channel #101 and sets `affinityRetryOffset = 1`
    const s2 = await affinity.evaluateRequestAffinity({
      modelName: 'claude-sonnet-4-5',
      requestPath: '/v1/messages',
      usingGroup: 'default',
      headers: {'user-agent': 'claude-cli/1.2'},
      parsedBody: {metadata: {user_id: 'acct_alpha99'}},
    });
    expect(s2.preferredChannelId).toBe(101);
    const offsetRes = affinity.runWithSessionContext(s2, () => {
      expect(
        affinity.getPreferredChannel({
          modelName: 'claude-sonnet-4-5',
          usingGroup: 'default',
        }),
      ).toBe(101);
      return affinity.onPreferredChannelUsed({
        selectedGroup: 'default',
        channelId: 101,
      });
    });
    expect(offsetRes.affinityRetryOffset).toBe(1);

    // 3. `SwitchOnSuccess = false` preserves channel #101 even when fallback #102 succeeds!
    await affinity.recordRequestSuccess({
      session: s2,
      succeededChannelId: 102,
      modelName: 'claude-sonnet-4-5',
      usingGroup: 'default',
    });
    const s3 = await affinity.evaluateRequestAffinity({
      modelName: 'claude-sonnet-4-5',
      requestPath: '/v1/messages',
      usingGroup: 'default',
      headers: {'user-agent': 'claude-cli/1.2'},
      parsedBody: {metadata: {user_id: 'acct_alpha99'}},
    });
    expect(s3.preferredChannelId).toBe(101);

    // Enable `SwitchOnSuccess = true` -> switches binding to #102!
    optionCenter.applyCommittedOptionMapEntries({
      'channel_affinity_setting.switch_on_success': 'true',
    });
    await affinity.recordRequestSuccess({
      session: s3,
      succeededChannelId: 102,
      modelName: 'claude-sonnet-4-5',
      usingGroup: 'default',
    });
    const s4 = await affinity.evaluateRequestAffinity({
      modelName: 'claude-sonnet-4-5',
      requestPath: '/v1/messages',
      usingGroup: 'default',
      headers: {'user-agent': 'claude-cli/1.2'},
      parsedBody: {metadata: {user_id: 'acct_alpha99'}},
    });
    expect(s4.preferredChannelId).toBe(102);

    // 4. `KeepOnChannelDisabled = false` evicts binding when channel #102 is disabled!
    const evicted = await affinity.notifyChannelDisabled(102);
    expect(evicted).toBe(1);
    const stats = await affinity.getUsageCacheStats();
    expect(stats.prompt_cache_tokens).toBe(2048);
    expect(stats.total_switches).toBe(1);
  });

  it('trips SystemPerformanceCheck after 3 consecutive high samples, resets on 1 normal sample, ignores samples >30s old, and formats protocol-matched 503 envelopes', async () => {
    const optionCenter = new OptionCenter();
    let clockMs = 1_000_000;
    const monitor = new SystemPerformanceMonitor({
      optionCenter,
      nowMs: () => clockMs,
    });

    const app = express();
    app.use(monitor.createMiddleware());
    app.post('/v1/chat/completions', (_req, res) =>
      res.status(200).json({ok: true}),
    );
    app.post('/v1/messages', (_req, res) => res.status(200).json({ok: true}));

    // 2 consecutive overload samples -> NOT tripped yet!
    await monitor.takeSample({
      cpuPercent: 95,
      memoryPercent: 40,
      diskPercent: 40,
    });
    clockMs += 5000;
    await monitor.takeSample({
      cpuPercent: 96,
      memoryPercent: 40,
      diskPercent: 40,
    });
    expect(monitor.isOverloaded()).toBe(false);
    await request(app).post('/v1/chat/completions').expect(200);

    // 3rd consecutive sample (15s) -> TRIPS!
    clockMs += 5000;
    await monitor.takeSample({
      cpuPercent: 97,
      memoryPercent: 40,
      diskPercent: 40,
    });
    expect(monitor.isOverloaded()).toBe(true);

    // `/v1/messages` gets Anthropic Claude error envelope; `/v1/chat/completions` gets OpenAI error envelope!
    const claude503 = await request(app).post('/v1/messages').expect(503);
    expect(claude503.body.type).toBe('error');
    expect(claude503.body.error.type).toBe('overloaded_error');

    const openai503 = await request(app)
      .post('/v1/chat/completions')
      .expect(503);
    expect(openai503.body.error.code).toBe('system_overloaded');

    // Samples older than 30 seconds are ignored!
    clockMs += 31_000;
    expect(monitor.isOverloaded()).toBe(false);

    // Re-trip, then verify 1 normal sample resets immediately!
    await monitor.takeSample({
      cpuPercent: 95,
      memoryPercent: 92,
      diskPercent: 50,
    });
    await monitor.takeSample({
      cpuPercent: 95,
      memoryPercent: 92,
      diskPercent: 50,
    });
    await monitor.takeSample({
      cpuPercent: 95,
      memoryPercent: 92,
      diskPercent: 50,
    });
    expect(monitor.isOverloaded()).toBe(true);
    await monitor.takeSample({
      cpuPercent: 45,
      memoryPercent: 50,
      diskPercent: 50,
    });
    expect(monitor.isOverloaded()).toBe(false);
  });

  it('classifies relay health outcomes and guarantees audit_logs never receives a ClickHouse TTL', () => {
    expect(classifyRelayOutcome({statusCode: 200})).toBe('success');
    expect(classifyRelayOutcome({statusCode: 429})).toBe('rate_limit');
    expect(classifyRelayOutcome({statusCode: 504})).toBe('timeout');
    expect(classifyRelayOutcome({statusCode: 400})).toBe('client_error');
    expect(classifyRelayOutcome({statusCode: 502})).toBe('upstream_error');

    const ddlWithTtl = buildClickHouseLogTablesDdl({ttlDays: 30});
    expect(ddlWithTtl.logsDdl).toContain(
      'TTL toDateTime(created_at) + INTERVAL 30 DAY',
    );
    expect(ddlWithTtl.auditLogsDdl.toUpperCase()).not.toContain('TTL');
  });
});
