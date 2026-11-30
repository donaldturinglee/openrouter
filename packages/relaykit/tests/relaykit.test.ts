import {describe, expect, it} from 'vitest';

import {
  ConvMetaValues,
  ENDPOINT_TYPES,
  NewApiError,
  RELAY_FORMATS,
  RELAY_FORMAT_OPENAI,
  TOKEN_TYPE_TEXT_NUMBER,
  TOKEN_TYPE_TOKENIZER,
  createEmptyUsage,
  decodeBase64FileData,
  extractAudioSpeechTokenCountMeta,
  extractOpenAITokenCountMeta,
  mergeUsageNonZero,
  resolveBase64Data,
  serializeOpenAIRequest,
  setMediaResolver,
} from '../src/index.js';

describe('@openrouter/relaykit', () => {
  it('exposes all 14 RelayFormat values and all 12 EndpointType values', () => {
    expect(RELAY_FORMATS).toHaveLength(14);
    expect(new Set(RELAY_FORMATS).size).toBe(14);
    expect(ENDPOINT_TYPES).toHaveLength(12);
    expect(new Set(ENDPOINT_TYPES).size).toBe(12);
  });

  it('distinguishes undefined from explicit 0, false, and empty string during serialization', () => {
    const serialized = serializeOpenAIRequest({
      model: 'gpt-4o',
      messages: [{role: 'user', content: ''}],
      temperature: 0,
      top_p: undefined,
      stream: false,
      parallel_tool_calls: false,
      seed: 0,
      frequency_penalty: 0,
      presence_penalty: undefined,
      thinking_budget: 2048, // stripped for non-Qwen models
    });
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed.temperature).toBe(0);
    expect('top_p' in parsed).toBe(false);
    expect(parsed.stream).toBe(false);
    expect(parsed.parallel_tool_calls).toBe(false);
    expect(parsed.seed).toBe(0);
    expect(parsed.frequency_penalty).toBe(0);
    expect('presence_penalty' in parsed).toBe(false);
    expect('thinking_budget' in parsed).toBe(false);

    const qwenSerialized = serializeOpenAIRequest({
      model: 'qwen3-235b',
      thinking_budget: 0,
    });
    expect(JSON.parse(qwenSerialized)).toEqual({
      model: 'qwen3-235b',
      thinking_budget: 0,
    });
  });

  it('extracts OpenAI and TTS TokenCountMeta and merges usage cleanly', () => {
    const meta = extractOpenAITokenCountMeta({
      model: 'gpt-4o',
      messages: [
        {role: 'system', content: 'Be helpful.'},
        {role: 'user', name: 'alice', content: 'Hello!'},
      ],
      tools: [
        {
          type: 'function',
          function: {name: 'lookup', description: 'Lookup item'},
        },
      ],
      max_completion_tokens: 512,
    });
    expect(meta.messagesCount).toBe(2);
    expect(meta.nameCount).toBe(1);
    expect(meta.toolsCount).toBe(1);
    expect(meta.maxTokens).toBe(512);
    expect(meta.tokenType).toBe(TOKEN_TYPE_TOKENIZER);

    expect(
      extractAudioSpeechTokenCountMeta({model: 'tts-1', input: '你好'})
        .tokenType,
    ).toBe(TOKEN_TYPE_TEXT_NUMBER);
    expect(
      extractAudioSpeechTokenCountMeta({
        model: 'gpt-4o-mini-tts',
        input: '你好',
      }).tokenType,
    ).toBe(TOKEN_TYPE_TOKENIZER);

    const u = createEmptyUsage();
    mergeUsageNonZero(u, {
      prompt_tokens: 15,
      completion_tokens: 0,
      prompt_tokens_details: {
        cached_tokens: 5,
        cached_tokens_details: {text_tokens: 0, image_tokens: 5},
      },
    });
    mergeUsageNonZero(u, {
      prompt_tokens: 0,
      completion_tokens: 25,
    });
    expect(u.prompt_tokens).toBe(15);
    expect(u.completion_tokens).toBe(25);
    expect(u.total_tokens).toBe(40);
    expect(u.prompt_tokens_details?.cached_tokens_details?.text_tokens).toBe(0);
  });

  it('supports ConvMetaValues, MediaResolver injection, and NewApiError classification', async () => {
    const meta = new ConvMetaValues({
      originModelName: 'gpt-4o',
      upstreamModelName: 'gpt-4o-2024-11-20',
      channelMetaAttached: true,
      channelId: 7,
      channelType: 1,
      isStream: true,
    });
    meta.appendRequestConversion(RELAY_FORMAT_OPENAI);
    meta.incrSendResponseCount();
    expect(meta.getSendResponseCount()).toBe(1);
    expect(meta.convOptions()).toEqual({});

    setMediaResolver({});
    await expect(
      resolveBase64Data({url: 'https://x.test/a.png'}),
    ).rejects.toThrow('relayconvert media resolver is not configured');

    setMediaResolver({
      getBase64Data: async () => ({base64Data: 'QUJD', mimeType: 'image/png'}),
      decodeBase64FileData: async () => ({
        mimeType: 'image/jpeg',
        base64Data: 'REVG',
      }),
    });
    await expect(
      resolveBase64Data({url: 'https://x.test/a.png'}, 'test'),
    ).resolves.toEqual({base64Data: 'QUJD', mimeType: 'image/png'});
    await expect(
      decodeBase64FileData('data:image/jpeg;base64,REVG'),
    ).resolves.toEqual({mimeType: 'image/jpeg', base64Data: 'REVG'});

    const chErr = new NewApiError('bad key sk-secret1234567890', {
      statusCode: 401,
      errorCode: 'channel:invalid_key',
    });
    expect(chErr.isChannelError()).toBe(true);
    expect(chErr.errorSource()).toBe('channel');
    expect(chErr.maskSensitiveErrorWithStatusCode()).toContain('sk-***');
  });
});
