import {describe, expect, it} from 'vitest';

import {validateTieredExprSyntax} from '../../services/billing_service/service/tiered_expr_runtime.js';
import {getCachedAhoCorasickMatcher} from '../../services/task_service/service/aho_corasick.js';
import {applyTransactionalRequestPatch} from '../../services/task_service/service/request_patch.js';
import {
  Utf16StreamingReplyHoldBackFilter,
  redactPiiInText,
} from '../../services/task_service/service/request_plugin_pipeline.js';
import {
  MAX_TASK_CARTESIAN_SMOKE_VECTORS,
  buildTaskCartesianSmokeVectors,
  validateTaskBillingExpr,
} from '../../services/task_service/service/task_billing.js';

describe('Request patches, UTF-16 streaming filters and task billing', () => {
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
