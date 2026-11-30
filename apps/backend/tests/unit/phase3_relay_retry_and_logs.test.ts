import type {Request} from 'express';
import {
  ERROR_CODE_BAD_RESPONSE_BODY,
  ERROR_CODE_CHANNEL_INVALID_KEY,
  FILE_TYPE_AUDIO,
  FILE_TYPE_FILE,
  FILE_TYPE_IMAGE,
  FILE_TYPE_VIDEO,
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  extractAudioSpeechTokenCountMeta,
  extractOpenAITokenCountMeta,
} from '@openrouter/relaykit';
import {imageTokens} from '@openrouter/tokenkit';
import {describe, expect, it} from 'vitest';

import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  ChannelType,
} from '../../services/channel_service/domain/channel.js';
import {
  ChannelConstraints,
  PIN_RANK_TOKEN,
} from '../../services/channel_service/service/channel_select_service.js';
import {
  LogOther,
  formatLogOtherJson,
} from '../../services/relay_service/domain/log.js';
import {
  RelayMode,
  path2RelayMode,
} from '../../services/relay_service/domain/relay_mode.js';
import {
  AZURE_NO_REMOVE_DOT_UNIX_SEC,
  OpenAIAdaptor,
} from '../../services/relay_service/service/openai_adaptor.js';
import {RelayInfo} from '../../services/relay_service/service/relay_info.js';
import {
  AhoCorasickMatcher,
  decideRelayRetry,
  resetStatusCodeFromMapping,
  shouldDisableChannel,
  shouldEnableChannel,
} from '../../services/relay_service/service/relay_retry_service.js';
import {StreamWriteBudget} from '../../services/relay_service/service/stream_scanner.js';
import {
  FLAT_AUDIO_TOKENS,
  FLAT_FILE_TOKENS,
  FLAT_VIDEO_TOKENS,
  countRequestToken,
  estimateRequestToken,
  probeImageDimensions,
} from '../../services/relay_service/service/token_counter_service.js';
import {RetryParam} from '../../services/channel_service/service/channel_select_service.js';

function buildMinimalPngHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

describe('Phase 3 unit tests: host token counting, OpenAIAdaptor, 9-step DecideRelayRetry, auto-disable/recovery, and LogOther 64-bit isolation', () => {
  it('enforces CountRequestToken vs EstimateRequestToken, OpenAI framing, TTS character counting, image header probing, and media switches', async () => {
    const pngBytes = buildMinimalPngHeader(1600, 1200);
    expect(probeImageDimensions(pngBytes)).toEqual({width: 1600, height: 1200});

    const pngBase64 = Buffer.from(pngBytes).toString('base64');
    const chatMeta = extractOpenAITokenCountMeta({
      model: 'gpt-4o',
      messages: [
        {
          role: 'user',
          name: 'alice',
          content: [
            {type: 'text', text: 'Inspect all attachments'},
            {
              type: 'image_url',
              image_url: {
                url: `data:image/png;base64,${pngBase64}`,
                detail: 'high',
              },
            },
          ],
        },
      ],
      tools: [{type: 'function', function: {name: 'ping'}}],
    });
    chatMeta.files.push(
      {fileType: FILE_TYPE_AUDIO},
      {fileType: FILE_TYPE_VIDEO},
      {fileType: FILE_TYPE_FILE},
    );

    // CountToken=false makes `estimateRequestToken` return 0 while `countRequestToken` still counts!
    const estDisabled = await estimateRequestToken(
      {
        model: 'gpt-4o',
        relayFormat: RELAY_FORMAT_OPENAI,
        isStream: true,
        meta: chatMeta,
      },
      {
        countToken: false,
        getMediaToken: true,
        getMediaTokenNotStream: false,
      },
    );
    expect(estDisabled).toBe(0);

    const countedStream = await countRequestToken(
      {
        model: 'gpt-4o',
        relayFormat: RELAY_FORMAT_OPENAI,
        isStream: true,
        meta: chatMeta,
      },
      {
        countToken: false,
        getMediaToken: true,
        getMediaTokenNotStream: false,
      },
    );
    const expectedImgTokens = imageTokens('gpt-4o', {
      width: 1600,
      height: 1200,
      detail: 'high',
    });
    expect(countedStream).toBeGreaterThan(
      expectedImgTokens +
        FLAT_AUDIO_TOKENS +
        FLAT_VIDEO_TOKENS +
        FLAT_FILE_TOKENS +
        8 +
        3 +
        3 +
        3,
    );

    // Claude format skips OpenAI `+8*tools + 3*messages + 3*names + 3` framing overhead
    const countedClaudeFormat = await countRequestToken(
      {
        model: 'gpt-4o',
        relayFormat: RELAY_FORMAT_CLAUDE,
        isStream: true,
        meta: chatMeta,
      },
      {
        countToken: true,
        getMediaToken: true,
        getMediaTokenNotStream: false,
      },
    );
    expect(countedStream - countedClaudeFormat).toBe(8 * 1 + 3 * 1 + 3 * 1 + 3);

    // Gemini skips URL fetches even when `GET_MEDIA_TOKEN` and `isStream` are true
    let urlFetches = 0;
    await countRequestToken(
      {
        model: 'gemini-2.5-flash',
        relayFormat: RELAY_FORMAT_GEMINI,
        isStream: true,
        meta: {
          combineText: 'hi',
          tokenType: 'tokenizer',
          messagesCount: 1,
          nameCount: 0,
          toolsCount: 0,
          maxTokens: 0,
          files: [
            {
              fileType: FILE_TYPE_IMAGE,
              source: {url: 'https://example.test/remote.png'},
            },
          ],
        },
      },
      {
        countToken: true,
        getMediaToken: true,
        getMediaTokenNotStream: true,
        fetchFn: async () => {
          urlFetches += 1;
          return new Response(pngBytes, {
            status: 200,
            headers: {'content-type': 'image/png'},
          });
        },
      },
    );
    expect(urlFetches).toBe(0);

    // TTS character counting (`TokenTypeTextNumber`) vs `gpt` tokenizer
    const ttsNonGpt = await countRequestToken(
      {
        model: 'tts-1-hd',
        relayFormat: 'openai_audio',
        isStream: false,
        meta: extractAudioSpeechTokenCountMeta({
          model: 'tts-1-hd',
          input: '你好🙂',
        }),
      },
      {countToken: true, getMediaToken: true, getMediaTokenNotStream: false},
    );
    expect(ttsNonGpt).toBe(3); // 3 Unicode codepoints, not 4 UTF-16 code units!
  });

  it('keeps 9-step DecideRelayRetry, ShouldDisableChannel (Aho-Corasick), and ShouldEnableChannel strictly separate', () => {
    // Step 1: strict affinity
    expect(
      decideRelayRetry({
        err: new NewApiError('500', {statusCode: 500}),
        remainingRetryTimes: 3,
        strictAffinityFailed: true,
      }),
    ).toEqual({
      action: 'stop',
      reason: 'strict_session',
      source: 'session_rule',
    });

    // Step 2: pinned channel single attempt
    const pinnedConstraints = new ChannelConstraints();
    pinnedConstraints.addPin({
      channelId: 99,
      source: 'token',
      rank: PIN_RANK_TOKEN,
      retryMode: 'single_attempt',
    });
    expect(
      decideRelayRetry({
        err: new NewApiError('500', {statusCode: 500}),
        remainingRetryTimes: 3,
        constraints: pinnedConstraints,
      }).action,
    ).toBe('stop');

    // Step 3: `channel:*` retries even when `skipRetry: true` and `remainingRetryTimes === 0`!
    const chErr = new NewApiError('invalid key', {
      statusCode: 400,
      errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      skipRetry: true,
    });
    expect(decideRelayRetry({err: chErr, remainingRetryTimes: 0})).toEqual({
      action: 'retry',
      reason: 'channel_error',
      source: 'system',
    });

    // Step 4: non-channel `skipRetry` stops
    expect(
      decideRelayRetry({
        err: new NewApiError('bad req', {statusCode: 429, skipRetry: true}),
        remainingRetryTimes: 3,
      }).reason,
    ).toBe('non_retryable_error');

    // Step 5: budget exhausted stops
    expect(
      decideRelayRetry({
        err: new NewApiError('429', {statusCode: 429}),
        remainingRetryTimes: 0,
      }).reason,
    ).toBe('attempt_budget_exhausted');

    // Step 6 & 7: 2xx stops, <100 / >599 retries
    expect(
      decideRelayRetry({
        err: new NewApiError('ok?', {statusCode: 200}),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('stop');
    expect(
      decideRelayRetry({
        err: new NewApiError('weird status', {statusCode: 0}),
        remainingRetryTimes: 2,
      }),
    ).toEqual({
      action: 'retry',
      reason: 'unrecognized_status',
      source: 'system',
    });

    // Step 8: BadResponseBody, 504, and 524 always stop
    expect(
      decideRelayRetry({
        err: new NewApiError('bad json', {
          statusCode: 500,
          errorCode: ERROR_CODE_BAD_RESPONSE_BODY,
        }),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('stop');
    expect(
      decideRelayRetry({
        err: new NewApiError('gw timeout', {statusCode: 504}),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('stop');
    expect(
      decideRelayRetry({
        err: new NewApiError('cf timeout', {statusCode: 524}),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('stop');

    // Step 9: default retry ranges exclude 400 & 408, include 429 & 500
    expect(
      decideRelayRetry({
        err: new NewApiError('bad req', {statusCode: 400}),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('stop');
    expect(
      decideRelayRetry({
        err: new NewApiError('req timeout', {statusCode: 408}),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('stop');
    expect(
      decideRelayRetry({
        err: new NewApiError('rate limit', {statusCode: 429}),
        remainingRetryTimes: 2,
      }).action,
    ).toBe('retry');

    // `status_code_mapping`
    const mappedErr = new NewApiError('upstream 404', {statusCode: 404});
    resetStatusCodeFromMapping(mappedErr, '{"404": 400}');
    expect(mappedErr.statusCode).toBe(400);

    // `shouldDisableChannel` + Aho-Corasick
    const ac = new AhoCorasickMatcher([
      'your credit balance is too low',
      'quota exceeded',
    ]);
    expect(
      ac.matches('error: your credit balance is too low to continue'),
    ).toBe(true);
    expect(ac.matches('transient rate limit')).toBe(false);

    // `channel:*` ALWAYS disables even with `skipRetry: true` when `autoBan && AutomaticDisableChannelEnabled`
    expect(
      shouldDisableChannel({
        err: chErr,
        autoBan: true,
        automaticDisableChannelEnabled: true,
      }),
    ).toBe(true);
    // `local` error NEVER disables even if message contains a disable keyword!
    expect(
      shouldDisableChannel({
        err: new NewApiError('your credit balance is too low', {
          statusCode: 401,
          localError: true,
        }),
        autoBan: true,
        automaticDisableChannelEnabled: true,
        automaticDisableKeywordsRaw: 'your credit balance is too low',
      }),
    ).toBe(false);

    // `shouldEnableChannel` recovers ONLY `CHANNEL_STATUS_AUTO_DISABLED` (3), never manual (2)
    expect(shouldEnableChannel(null, CHANNEL_STATUS_AUTO_DISABLED, true)).toBe(
      true,
    );
    expect(
      shouldEnableChannel(null, CHANNEL_STATUS_MANUALLY_DISABLED, true),
    ).toBe(false);
    expect(shouldEnableChannel(null, CHANNEL_STATUS_AUTO_DISABLED, false)).toBe(
      false,
    );
  });

  it('builds exact URLs and headers in OpenAIAdaptor for OpenAI, Custom {model}, Azure OpenAI, and OpenRouter', () => {
    const adaptor = new OpenAIAdaptor({
      forceStreamOption: true,
      azureDefaultApiVersion: '2025-04-01-preview',
      relayTimeoutSeconds: 0,
      streamingTimeoutSeconds: 300,
      streamScannerMaxBufferMb: 128,
      pingIntervalEnabled: false,
      pingIntervalSeconds: 60,
    });

    const retryParam = new RetryParam({
      tokenGroup: 'default',
      userGroup: 'default',
      modelName: 'gpt-3.5-turbo',
      requestPath: '/v1/chat/completions',
      retry: 0,
      tokenAutoGroups: [],
      tokenCrossGroupRetry: false,
    });

    const makeInfo = (rawUrl: string) =>
      new RelayInfo({
        requestId: 'req-1',
        userId: 1,
        username: 'root',
        userGroup: 'default',
        usingGroup: 'default',
        tokenId: 1,
        tokenKey: 'k',
        tokenName: 't',
        tokenGroup: 'default',
        tokenUnlimited: true,
        relayMode: path2RelayMode(rawUrl),
        relayFormat: RELAY_FORMAT_OPENAI,
        rawOriginalUrl: rawUrl,
        originModelName: 'gpt-3.5-turbo',
        startTimeMs: 1000,
      });

    // 1. Custom channel (`8`): uses full `baseUrl` with `{model}` replaced, NOT appending `/v1/chat/completions`!
    const customInfo = makeInfo('/v1/chat/completions');
    customInfo.initChannelMeta({
      channelId: 8,
      channelName: 'custom',
      channelType: ChannelType.Custom,
      channelCreatedTime: 1800000000,
      selectedGroup: 'default',
      originModelName: 'gpt-3.5-turbo',
      upstreamModelName: 'my-model-v2',
      isModelMapped: true,
      apiKey: 'sk-custom',
      isMultiKey: false,
      multiKeyIndex: 0,
      baseUrl: 'https://gw.internal.test/invoke/{model}/chat',
      autoBan: true,
      modelMappingRaw: '',
      statusCodeMappingRaw: '',
      paramOverrideRaw: '',
      headerOverrideRaw: '',
      setting: {},
      otherSettings: {},
      other: '',
      retryParam,
    });
    expect(adaptor.getRequestUrl(customInfo)).toBe(
      'https://gw.internal.test/invoke/my-model-v2/chat',
    );

    // 2. Azure OpenAI (`3`): legacy dot removal (< 2025-05-10) vs modern dot preservation + `api-key` header
    const azureLegacyInfo = makeInfo('/v1/chat/completions');
    azureLegacyInfo.initChannelMeta({
      channelId: 3,
      channelName: 'azure-old',
      channelType: ChannelType.Azure,
      channelCreatedTime: AZURE_NO_REMOVE_DOT_UNIX_SEC - 10,
      selectedGroup: 'default',
      originModelName: 'gpt-3.5-turbo',
      upstreamModelName: 'gpt-3.5-turbo',
      isModelMapped: false,
      apiKey: 'az-secret-key',
      isMultiKey: false,
      multiKeyIndex: 0,
      baseUrl: 'https://demo.openai.azure.com',
      apiVersion: '2024-10-21',
      autoBan: true,
      modelMappingRaw: '',
      statusCodeMappingRaw: '',
      paramOverrideRaw: '',
      headerOverrideRaw: '',
      setting: {},
      otherSettings: {},
      other: '2024-10-21',
      retryParam,
    });
    expect(adaptor.getRequestUrl(azureLegacyInfo)).toBe(
      'https://demo.openai.azure.com/openai/deployments/gpt-35-turbo/chat/completions?api-version=2024-10-21',
    );
    const azHeaders = new Headers();
    const fakeReq = {header: () => undefined} as unknown as Request;
    adaptor.setupRequestHeader(fakeReq, azHeaders, azureLegacyInfo);
    expect(azHeaders.get('api-key')).toBe('az-secret-key');
    expect(azHeaders.get('authorization')).toBeNull();

    // 3. OpenRouter (`20`): injects `usage: {include: true}` and `HTTP-Referer` / `X-OpenRouter-Title`
    const orInfo = makeInfo('/v1/chat/completions');
    orInfo.initChannelMeta({
      channelId: 20,
      channelName: 'openrouter',
      channelType: ChannelType.OpenRouter,
      channelCreatedTime: 1800000000,
      selectedGroup: 'default',
      originModelName: 'gpt-4o',
      upstreamModelName: 'openai/gpt-4o',
      isModelMapped: true,
      apiKey: 'or-key',
      isMultiKey: false,
      multiKeyIndex: 0,
      baseUrl: 'https://openrouter.ai/api',
      autoBan: true,
      modelMappingRaw: '',
      statusCodeMappingRaw: '',
      paramOverrideRaw: '',
      headerOverrideRaw: '',
      setting: {},
      otherSettings: {},
      other: '',
      retryParam,
    });
    const convertedOr = adaptor.convertOpenAIRequest(fakeReq, orInfo, {
      model: 'gpt-4o',
      stream: true,
      reasoning_effort: 'high',
      messages: [{role: 'user', content: 'hi'}],
    });
    expect(convertedOr.usage).toEqual({include: true});
    expect(convertedOr.reasoning).toEqual({effort: 'high'});
    expect(convertedOr.stream_options).toBeUndefined();

    // 4. Sliding `StreamWriteBudget` & `path2RelayMode`
    const budget = new StreamWriteBudget();
    expect(budget.computeTimeoutMs(10_000, 8192)).toBe(31_000);
    expect(path2RelayMode('/pg/chat/completions')).toBe(
      RelayMode.ChatCompletions,
    );
    expect(path2RelayMode('/v1/responses/compact')).toBe(
      RelayMode.ResponsesCompact,
    );
  });

  it('isolates LogOther scopes by caller role while preserving 64-bit integer lexemes verbatim', () => {
    const other = new LogOther();
    other.setPublic('frt', 142);
    other.setPublic('admin_info', {injected: true}); // ignored: reserved key
    other.setPublic('channel_id', 99); // ignored: legacy sensitive key
    const rendered = other.setContent([
      {key: 'Billed {{amount}} units', params: {amount: 500}},
    ]);
    expect(rendered).toBe('Billed 500 units');
    other.setAdmin('use_channel', ['1', '2']);
    other.setAudit('plugin_trace', 'ok');
    other.setRoot('raw_upstream_secret_diag', 'root-only');

    // Inject raw 64-bit integer lexemes exceeding `Number.MAX_SAFE_INTEGER` (`9007199254740991`)
    const rawWith64Bit =
      '{"frt":142,"trace_u64":18446744073709551615,"signed_i64":9007199254740993,"content_parts":[{"key":"ok"}],"reject_reason":"legacy_ban","admin_info":{"use_channel":["1","2"],"big_admin":9007199254740995},"audit_info":{"ok":true},"root_info":{"secret_u64":18446744073709551614}}';

    const userProjected = formatLogOtherJson(rawWith64Bit, 'user');
    expect(userProjected).toContain('"trace_u64":18446744073709551615');
    expect(userProjected).toContain('"signed_i64":9007199254740993');
    expect(userProjected).not.toContain('admin_info');
    expect(userProjected).not.toContain('audit_info');
    expect(userProjected).not.toContain('root_info');
    expect(userProjected).not.toContain('reject_reason');

    const adminProjected = formatLogOtherJson(rawWith64Bit, 'admin');
    expect(adminProjected).toContain('"trace_u64":18446744073709551615');
    expect(adminProjected).toContain('"big_admin":9007199254740995');
    expect(adminProjected).toContain('"reject_reason":"legacy_ban"');
    expect(adminProjected).toContain('"audit_info":{"ok":true}');
    expect(adminProjected).not.toContain('root_info');

    const rootProjected = formatLogOtherJson(rawWith64Bit, 'root');
    expect(rootProjected).toContain('"secret_u64":18446744073709551614');
    expect(rootProjected).toContain('"reject_reason":"legacy_ban"');
  });
});
