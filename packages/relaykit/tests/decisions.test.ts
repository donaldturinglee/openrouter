import {describe, expect, it} from 'vitest';
import {
  RELAY_FORMAT_OPENAI_DECISIONS,
  parseDecisionRequest,
  extractDecisionTokenCountMeta,
  guessRelayFormatFromRequest,
  inferResponseRelayFormat,
  canonicalUsageFromResponse,
} from '../src/index.js';

describe('OpenAI Decisions', () => {
  const base = {model: 'gpt-6-luna', input: 'The PDF is blank.'};
  const predicate = {type: 'predicate', instructions: 'Is this a bug report?'};
  it('preserves typed values and detects decision input before Responses', () => {
    const body = {
      ...base,
      input: [{role: 'user', content: 'a'}],
      questions: [
        predicate,
        {
          type: 'choice',
          instructions: 'Pick',
          choices: [{value: 'true'}, {value: true}],
        },
        {
          type: 'score',
          instructions: 'Rate',
          levels: [{label: 'low'}, {label: 'high'}],
        },
      ],
    };
    expect(guessRelayFormatFromRequest(body)).toBe(
      RELAY_FORMAT_OPENAI_DECISIONS,
    );
    expect(
      JSON.parse(
        JSON.stringify(parseDecisionRequest({...body, stream: false})),
      ),
    ).toEqual(body);
  });
  it('counts images in inputs and questions without dereferencing data or URLs', () => {
    const image = {
      type: 'input_image',
      image_url: 'https://images.example.test/sample.png',
    };
    const evidence = {
      type: 'input_json',
      data: {...image, image_url: 'plain evidence'},
    };
    const req = parseDecisionRequest({
      ...base,
      input: [{role: 'user', content: [image, evidence]}],
      questions: [
        {
          type: 'predicate',
          instructions: [
            {type: 'input_text', text: 'Compare'},
            {...image, image_url: 'data:image/png;base64,AAA'},
          ],
        },
      ],
    });
    const meta = extractDecisionTokenCountMeta(req);
    expect(meta.files).toHaveLength(2);
    expect(meta.files.every((file) => !file.source)).toBe(true);
    expect(meta.combineText).toContain('plain evidence');
    expect(meta.combineText).toContain('Compare');
    expect(meta.combineText).not.toMatch(/https:|base64/);
  });
  it('rejects invalid questions and enforces request size bounds', () => {
    expect(
      parseDecisionRequest({...base, questions: Array(400).fill(predicate)})
        .questions,
    ).toHaveLength(400);
    for (const questions of [
      [],
      Array(401).fill(predicate),
      [{...predicate, type: 'unknown'}],
      [{...predicate, instructions: []}],
      [
        {
          ...predicate,
          type: 'choice',
          choices: [{value: false}, {value: false}],
        },
      ],
      [
        {
          ...predicate,
          type: 'choice',
          choices: [{value: true}, {value: false, description: 1}],
        },
      ],
      [{...predicate, type: 'score', levels: [{label: 'one'}]}],
      [
        {
          ...predicate,
          type: 'score',
          levels: [{label: 'one'}, {label: 'two', description: true}],
        },
      ],
    ]) {
      expect(() => parseDecisionRequest({...base, questions})).toThrow(
        /questions/,
      );
    }
  });
  it('keeps input counters separate from free output and rejects inconsistent usage', () => {
    const response = {
      model: base.model,
      answers: [{type: 'predicate', probability: 0.8}],
      usage: {
        input_tokens: 200,
        input_tokens_details: {cached_tokens: 25, cache_write_tokens: 20},
        output_tokens: 2,
        total_tokens: 202,
      },
    };
    expect(inferResponseRelayFormat(response)).toBe(
      RELAY_FORMAT_OPENAI_DECISIONS,
    );
    expect(canonicalUsageFromResponse(response)).toMatchObject({
      prompt_tokens: 200,
      completion_tokens: 0,
      total_tokens: 200,
      prompt_tokens_details: {cached_tokens: 25, cache_write_tokens: 20},
      billing_usage: {source: 'oai_decisions'},
    });
    expect(response.usage.output_tokens).toBe(2);
    expect(canonicalUsageFromResponse({...response, answers: []})).toBeNull();
    expect(
      canonicalUsageFromResponse({...response, answers: [null]}),
    ).toBeNull();
    expect(
      canonicalUsageFromResponse({
        ...response,
        usage: {...response.usage, input_tokens: 40},
      }),
    ).toBeNull();
  });
});
