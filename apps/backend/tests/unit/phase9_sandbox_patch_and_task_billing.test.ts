import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, expect, it} from 'vitest';

import {
  runPluginSubcommand,
  runPluginSubcommandAsync,
} from '../../infrastructure/cli/main.js';
import {validateTieredExprSyntax} from '../../services/billing_service/service/tiered_expr_runtime.js';
import {
  extractMediaText,
  getCachedAhoCorasickMatcher,
  validateJsPluginSourceStatic,
  validateMarketplaceDocs,
  validatePluginCapabilities,
  validatePluginIconDataUri,
  validatePluginKeyForOrigin,
} from '../../services/plugin_service/service/aho_corasick_and_utils.js';
import {JsPluginSandboxPool} from '../../services/plugin_service/service/js_plugin_sandbox.js';
import {applyTransactionalRequestPatch} from '../../services/plugin_service/service/request_patch.js';
import {
  Utf16StreamingReplyHoldBackFilter,
  redactPiiInText,
} from '../../services/plugin_service/service/request_plugin_pipeline.js';
import {
  MAX_TASK_CARTESIAN_SMOKE_VECTORS,
  buildTaskCartesianSmokeVectors,
  validateTaskBillingExpr,
} from '../../services/plugin_service/service/task_billing_and_builtin_plugins.js';

describe('Phase 9 unit: isolated jsplugin sandbox, static validator, transactional requestpatch, UTF-16 streaming hold-back, and task u() billing isolation', () => {
  it('statically rejects async/await/import/export-from, dangerous SVG icons, and un-namespaced community keys, and executes CLI lint/test', async () => {
    expect(() =>
      validateJsPluginSourceStatic('module.exports = { async submit() {} };'),
    ).toThrow(/async/);
    expect(() =>
      validateJsPluginSourceStatic('function f() { return await g(); }'),
    ).toThrow(/await/);
    expect(() =>
      validateJsPluginSourceStatic('import fs from "node:fs";'),
    ).toThrow(/import/);
    expect(() =>
      validateJsPluginSourceStatic('export { x } from "./other.js";'),
    ).toThrow(/export \.\.\. from/);

    // Safe comments/strings mentioning "async import await" MUST NOT trigger false positives!
    expect(() =>
      validateJsPluginSourceStatic(
        '// async await import\nmodule.exports = { note: "async await import export from" };',
      ),
    ).not.toThrow();

    // SVG icon security rejection (rejected, NOT cleaned!)
    const badScriptSvg = `data:image/svg+xml;base64,${Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')}`;
    expect(() => validatePluginIconDataUri(badScriptSvg)).toThrow(/<script>/);

    const badForeignObjSvg = `data:image/svg+xml;base64,${Buffer.from('<svg><foreignObject></foreignObject></svg>').toString('base64')}`;
    expect(() => validatePluginIconDataUri(badForeignObjSvg)).toThrow(
      /foreignObject/,
    );

    const badEventSvg = `data:image/svg+xml;base64,${Buffer.from('<svg onload="evil()"></svg>').toString('base64')}`;
    expect(() => validatePluginIconDataUri(badEventSvg)).toThrow(
      /event-handler/,
    );

    const badExtRefSvg = `data:image/svg+xml;base64,${Buffer.from('<svg><image href="https://evil.test/x.png"/></svg>').toString('base64')}`;
    expect(() => validatePluginIconDataUri(badExtRefSvg)).toThrow(/external/);

    const safeSvg = `data:image/svg+xml;base64,${Buffer.from('<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>').toString('base64')}`;
    expect(() => validatePluginIconDataUri(safeSvg)).not.toThrow();

    // Marketplace key validation (`<author>_<name>` required for community/third_party, skipped for manual/official)
    expect(() => validatePluginKeyForOrigin('sora', 'community')).toThrow(
      /collide/,
    );
    expect(() => validatePluginKeyForOrigin('myplugin', 'community')).toThrow(
      /<author>_<name>/,
    );
    expect(() =>
      validatePluginKeyForOrigin('alice_video-pro', 'community'),
    ).not.toThrow();
    expect(() =>
      validatePluginKeyForOrigin('myplugin', 'manual'),
    ).not.toThrow();

    // Capabilities & Docs validation
    expect(() =>
      validatePluginCapabilities({
        requiredCapabilities: ['submit-sse-delta@1'],
        submitResponseTypes: ['json'],
      }),
    ).toThrow(/submitResponseTypes/);
    expect(() =>
      validateMarketplaceDocs({
        readme: '# Valid Plugin\nGreat docs.',
        changelog: '## [1.0.0] - 2026-06-01\n- Initial release',
      }),
    ).not.toThrow();

    // `mediaText` UTF-8 & PDF extraction
    const fakePdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\nstream\n(Hello PDF World) Tj\nendstream\n',
      'latin1',
    );
    expect(extractMediaText(fakePdf, 'application/pdf')).toContain(
      'Hello PDF World',
    );

    // CLI `openrouter plugin lint` and `openrouter plugin test --fixture`
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p9-cli-'));
    try {
      const goodPlugin = path.join(tmpDir, 'good.js');
      const badPlugin = path.join(tmpDir, 'bad.js');
      const fixtureFile = path.join(tmpDir, 'fix.json');
      await fs.writeFile(
        goodPlugin,
        'module.exports = { meta: { key: "acme_cli", version: "1.0.0" }, submit(inp) { return { doubled: inp.n * 2 }; } };',
        'utf8',
      );
      await fs.writeFile(
        badPlugin,
        'module.exports = { async submit() {} };',
        'utf8',
      );
      await fs.writeFile(
        fixtureFile,
        JSON.stringify({
          hook: 'submit',
          input: {n: 21},
          expected: {doubled: 42},
        }),
        'utf8',
      );

      const sink = () => ({write: () => true});
      expect(runPluginSubcommand(['lint', goodPlugin], sink(), sink())).toBe(0);
      expect(runPluginSubcommand(['lint', badPlugin], sink(), sink())).toBe(1);
      expect(
        await runPluginSubcommandAsync(
          ['test', goodPlugin, '--fixture', fixtureFile],
          sink(),
          sink(),
        ),
      ).toBe(0);
    } finally {
      await fs.rm(tmpDir, {recursive: true, force: true});
    }
  });

  it('stops infinite loops, runaway memory, dynamic eval/Function, and disallowed utils.fetch calls inside the worker sandbox', async () => {
    const pool = new JsPluginSandboxPool({
      memoryLimitMb: 24,
      defaultTimeoutMs: 250,
      fetchFn: async (url) =>
        new Response(JSON.stringify({reached: String(url)}), {status: 200}),
    });

    try {
      // 1. Dynamic `eval` & `Function` constructor blocked at V8 context level
      await expect(
        pool.executeHook({
          pluginKey: 'mal_eval',
          source: 'module.exports = { submit() { return eval("1 + 1"); } };',
          hook: 'submit',
          category: 'task_driver',
          input: {},
        }),
      ).rejects.toMatchObject({kind: 'eval_blocked'});

      await expect(
        pool.executeHook({
          pluginKey: 'mal_fn_ctor',
          source:
            'module.exports = { submit() { const F = (function(){}).constructor; return new F("return 9")(); } };',
          hook: 'submit',
          category: 'task_driver',
          input: {},
        }),
      ).rejects.toMatchObject({kind: 'eval_blocked'});

      // 2. Infinite loop terminated by watchdog & destroyed (never poisoning subsequent pool calls!)
      await expect(
        pool.executeHook({
          pluginKey: 'mal_loop',
          source: 'module.exports = { submit() { while (true) {} } };',
          hook: 'submit',
          category: 'task_driver',
          input: {},
          timeoutMs: 180,
        }),
      ).rejects.toMatchObject({kind: 'timeout'});

      // 3. Runaway memory allocation stopped inside worker isolate without crashing host!
      await expect(
        pool.executeHook({
          pluginKey: 'mal_oom',
          source:
            'module.exports = { submit() { const leak = []; while (true) { leak.push("X".repeat(1024 * 1024)); } } };',
          hook: 'submit',
          category: 'task_driver',
          input: {},
          timeoutMs: 3000,
        }),
      ).rejects.toMatchObject({kind: 'oom'});

      // 4. `utils.fetch` host & method isolation:
      // - Request-processing plugins NEVER allow `channel.baseUrl` unless explicitly in `allowedHosts` or `url` config!
      await expect(
        pool.executeHook({
          pluginKey: 'rp_escape',
          source:
            'module.exports = { ingress() { return utils.fetch("https://secret-channel.internal/v1/keys"); } };',
          hook: 'ingress',
          category: 'request_processing',
          channelBaseUrl: 'https://secret-channel.internal',
          declaredAllowedHosts: ['moderation.trusted.test'],
          input: {},
          timeoutMs: 8000,
        }),
      ).rejects.toMatchObject({kind: 'fetch_denied'});

      // - `outbound` stage gets NO network at all even to `allowedHosts`!
      await expect(
        pool.executeHook({
          pluginKey: 'rp_outbound_net',
          source:
            'module.exports = { outbound() { return utils.fetch("https://moderation.trusted.test/check"); } };',
          hook: 'outbound',
          category: 'request_processing',
          declaredAllowedHosts: ['moderation.trusted.test'],
          input: {},
          timeoutMs: 8000,
        }),
      ).rejects.toMatchObject({kind: 'fetch_denied'});

      // - Task driver hooks (`submit`) allow `GET` to `channel.baseUrl` but FORBID `POST`!
      await expect(
        pool.executeHook({
          pluginKey: 'drv_post_forbidden',
          source:
            'module.exports = { submit() { return utils.fetch("https://api.kling.test/v1/x", { method: "POST" }); } };',
          hook: 'submit',
          category: 'task_driver',
          channelBaseUrl: 'https://api.kling.test',
          input: {},
          timeoutMs: 8000,
        }),
      ).rejects.toMatchObject({kind: 'fetch_denied'});

      const allowedGet = await pool.executeHook<{status: number; body: string}>(
        {
          pluginKey: 'drv_ok_get',
          source:
            'module.exports = { submit() { return utils.fetch("https://api.kling.test/v1/status"); } };',
          hook: 'submit',
          category: 'task_driver',
          channelBaseUrl: 'https://api.kling.test',
          input: {},
          timeoutMs: 8000,
        },
      );
      expect(allowedGet.result.status).toBe(200);
      expect(allowedGet.fetchCallCount).toBe(1);
    } finally {
      await pool.dispose();
    }
  }, 30_000);

  it('enforces all-or-nothing transactional requestpatch guards, Aho-Corasick + PII redaction across UTF-16 streaming hold-back, and 64-vector task u() isolation', async () => {
    // 1. Transactional `requestpatch`: modifying a billing-guarded field in `outbound` rolls back ALL earlier ops!
    const origBody = {
      model: 'gpt-4o',
      temperature: 0.7,
      n: 1,
      messages: [{role: 'user', content: 'hi'}],
    };
    expect(() =>
      applyTransactionalRequestPatch({
        initialState: {body: origBody, headers: {'x-trace': '1'}},
        stageGuard: 'outbound',
        effects: [
          {
            type: 'json.patch',
            operations: [
              {op: 'replace', path: '/temperature', value: 0.2},
              {op: 'replace', path: '/n', value: 5}, // Guarded billing field!
            ],
          },
        ],
      }),
    ).toThrow(/billing-critical field "n"/);
    expect(origBody.temperature).toBe(0.7);
    expect(origBody.n).toBe(1);

    // Protected header rejection
    expect(() =>
      applyTransactionalRequestPatch({
        initialState: {body: origBody},
        stageGuard: 'outbound',
        effects: [
          {
            type: 'header.patch',
            headers: [{op: 'set', name: 'Authorization', value: 'Bearer evil'}],
          },
        ],
      }),
    ).toThrow(/protected/);

    // Copy-bomb DoS check
    expect(() =>
      applyTransactionalRequestPatch({
        initialState: {body: {seed: 'X'.repeat(512)}},
        stageGuard: 'unrestricted',
        maxBodyBytes: 800,
        effects: [
          {
            type: 'json.patch',
            operations: [{op: 'copy', from: '/seed', path: '/dup'}],
          },
        ],
      }),
    ).toThrow(/copy-bomb/);

    // 2. UTF-16 sliding hold-back streaming filter catches multi-chunk split secrets & keywords!
    const ac = getCachedAhoCorasickMatcher(['TOPSECRETWORD'], true);
    const holdBack = new Utf16StreamingReplyHoldBackFilter(
      64,
      async (win, isFinal) => {
        const maskedKw = ac.replaceAll(win, '[FILTERED]').text;
        const redacted = redactPiiInText(maskedKw, undefined, isFinal).text;
        return {transformedText: redacted};
      },
    );

    const outChunks: string[] = [];
    // Split both `TOPSECRETWORD` and `sk-1234567890abcdef` across tiny 5-char SSE chunks!
    const streamSource =
      'Hello TOPSEC' + 'RETWORD and key sk-1234' + '567890abcdef end.';
    for (let i = 0; i < streamSource.length; i += 5) {
      const step = await holdBack.pushDelta(streamSource.slice(i, i + 5));
      expect(step.action).toBe('emit');
      if (step.action === 'emit') outChunks.push(step.text);
    }
    const finalStep = await holdBack.flushFinal();
    if (finalStep.action === 'emit') outChunks.push(finalStep.text);
    const reassembled = outChunks.join('');
    expect(reassembled).toBe(
      'Hello [FILTERED] and key [REDACTED_API_KEY] end.',
    );

    // 3. Two-way chat vs task `u()` billing isolation & 64-vector Cartesian smoke test!
    // Chat forbids `u()`
    expect(() => validateTieredExprSyntax('u("duration") * 0.1')).toThrow(
      /usage keys/,
    );
    // Tasks forbid `fixed()` and the 13 chat token variables (`p`, `c`, `image_count`, etc.)
    expect(() => validateTaskBillingExpr('fixed(0.5)')).toThrow(/forbid fixed/);
    expect(() => validateTaskBillingExpr('p * 2 + c * 4')).toThrow(
      /13 chat token/,
    );
    expect(() => validateTaskBillingExpr('image_count * 0.04')).toThrow(
      /13 chat token/,
    );

    const richSchema = {
      duration: {type: 'number' as const, min: 1, max: 30},
      count: {type: 'number' as const, min: 1, max: 4},
      resolution: {
        type: 'string' as const,
        enum: ['480p', '720p', '1080p', '4k'],
      },
      audio: {type: 'boolean' as const},
    };
    const vectors = buildTaskCartesianSmokeVectors(richSchema);
    expect(vectors.length).toBe(MAX_TASK_CARTESIAN_SMOKE_VECTORS); // Exact 64 vectors!

    const validated = validateTaskBillingExpr(
      'u("duration") * u("count") * (u("resolution") == "4k" ? 0.25 : 0.10) * (u("audio") ? 1.2 : 1.0)',
      richSchema,
    );
    expect(validated.vectorCount).toBe(64);
    expect(validated.usedUsageKeys).toEqual([
      'audio',
      'count',
      'duration',
      'resolution',
    ]);
  });
});
