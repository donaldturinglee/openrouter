import type {Request} from 'express';
import {
  NewApiError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
} from '@openrouter/relaykit';
import {describe, expect, it} from 'vitest';

import {RetryParam} from '../../services/channel_service/service/channel_select_service.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {
  ApiType,
  TEXT_CHANNEL_TYPE_IDS,
  channelTypeToApiType,
  decodeAwsEventStreamPayloads,
  doStandardUpstreamRequest,
  encodeAwsEventStreamChunkFrame,
  getAdaptor,
  signAwsSigV4,
  signTencentTc3,
  supportsResponsesCompact,
  type AdaptorRuntimeDeps,
} from '../../services/relay_service/adaptors/index.js';
import {RelayMode} from '../../services/relay_service/domain/relay_mode.js';
import {
  nextHttp2ShardIndex,
  resolveHttpTransportPolicy,
  validateHttpTransportSettings,
} from '../../services/relay_service/service/http_transport.js';
import {
  applyReasoningModelSuffix,
  canonicalBillingModelNames,
  evaluateModelModifiers,
} from '../../services/relay_service/service/model_modifiers.js';
import {
  PASSTHROUGH_SKIP_HEADERS_LOWER,
  applyHeaderOverride,
  applyParamOverrideWithRelayInfo,
  removeDisabledFields,
} from '../../services/relay_service/service/param_override.js';
import {RelayInfo} from '../../services/relay_service/service/relay_info.js';
import {ResponsesUsageAccumulator} from '../../services/relay_service/service/responses_usage_accumulator.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';

function makeDummyAdaptorDeps(
  optionCenter = new OptionCenter(),
  fetchFn?: typeof fetch,
): AdaptorRuntimeDeps {
  return {
    optionCenter,
    fetchFn,
    forceStreamOption: true,
    azureDefaultApiVersion: '2024-10-21',
    relayTimeoutSeconds: 30,
    streamingTimeoutSeconds: 30,
    streamScannerMaxBufferMb: 16,
    pingIntervalEnabled: false,
    pingIntervalSeconds: 60,
  };
}

function makeRelayInfo(
  overrides: {
    originModelName?: string;
    upstreamModelName?: string;
    isModelMapped?: boolean;
    relayFormat?:
      | typeof RELAY_FORMAT_OPENAI
      | typeof RELAY_FORMAT_OPENAI_RESPONSES
      | typeof RELAY_FORMAT_CLAUDE
      | typeof RELAY_FORMAT_GEMINI;
    apiKey?: string;
    channelType?: number;
    headersOverride?: Record<string, unknown> | null;
  } = {},
): RelayInfo {
  const originModelName = overrides.originModelName ?? 'gpt-4o';
  const info = new RelayInfo({
    requestId: 'req-p5-unit',
    userId: 42,
    username: 'alice',
    userGroup: 'vip',
    usingGroup: 'vip',
    tokenId: 7,
    tokenKey: 'tok_abc',
    tokenName: 'prod',
    tokenGroup: 'vip',
    tokenUnlimited: true,
    relayMode: RelayMode.ChatCompletions,
    relayFormat: overrides.relayFormat ?? RELAY_FORMAT_OPENAI,
    rawOriginalUrl: '/v1/chat/completions',
    originModelName,
    startTimeMs: Date.now(),
  });
  info.initChannelMeta({
    channelId: 101,
    channelName: 'test-channel',
    channelType: overrides.channelType ?? ChannelType.OpenAI,
    channelCreatedTime: 1_750_000_000,
    selectedGroup: 'vip',
    originModelName,
    upstreamModelName: overrides.upstreamModelName ?? originModelName,
    isModelMapped: overrides.isModelMapped ?? false,
    apiKey: overrides.apiKey ?? 'sk-secret-upstream-key',
    isMultiKey: false,
    multiKeyIndex: 0,
    baseUrl: 'https://api.openai.com',
    autoBan: true,
    modelMappingRaw: '',
    statusCodeMappingRaw: '',
    paramOverrideRaw: '',
    headerOverrideRaw: overrides.headersOverride
      ? JSON.stringify(overrides.headersOverride)
      : '',
    setting: {},
    otherSettings: {},
    other: '',
    retryParam: new RetryParam({
      tokenGroup: 'vip',
      userGroup: 'vip',
      modelName: originModelName,
      requestPath: '/v1/chat/completions',
    }),
  });
  return info;
}

describe('Phase 5 unit: 51 channel adaptors, 23 ParamOverride modes, 9 condition modes, HeaderOverride, removeDisabledFields, @ modifiers, and SigV4/TC3 signing', () => {
  it('resolves all 51 text channel types and 38 active ApiType values while returning null only for AIProxyLibrary', () => {
    expect(TEXT_CHANNEL_TYPE_IDS).toHaveLength(51);
    const deps = makeDummyAdaptorDeps();

    for (const channelType of TEXT_CHANNEL_TYPE_IDS) {
      const {apiType} = channelTypeToApiType(channelType);
      if (channelType === ChannelType.AIProxyLibrary) {
        expect(apiType).toBe(ApiType.AIProxyLibrary);
        expect(getAdaptor(apiType, deps)).toBeNull();
      } else {
        const adaptor = getAdaptor(apiType, deps);
        expect(adaptor).not.toBeNull();
        expect(typeof adaptor?.getChannelName()).toBe('string');
        expect(Array.isArray(adaptor?.getModelList())).toBe(true);
      }
    }

    // Verify all 39 ApiType IDs (0..38): 38 active adaptors + 1 null (AIProxyLibrary = 7)
    let activeCount = 0;
    for (let id = 0; id <= 38; id += 1) {
      const adaptor = getAdaptor(id, deps);
      if (id === ApiType.AIProxyLibrary) {
        expect(adaptor).toBeNull();
      } else {
        expect(adaptor).not.toBeNull();
        activeCount += 1;
      }
    }
    expect(activeCount).toBe(38);
    expect(getAdaptor(ApiType.Dummy, deps)).toBeNull();

    // SupportsResponsesCompact checks
    expect(supportsResponsesCompact(ChannelType.OpenAI, ApiType.OpenAI)).toBe(
      true,
    );
    expect(supportsResponsesCompact(ChannelType.Codex, ApiType.Codex)).toBe(
      true,
    );
    expect(
      supportsResponsesCompact(ChannelType.VLLM, ApiType.AdvancedCustom),
    ).toBe(true);
    expect(
      supportsResponsesCompact(ChannelType.Anthropic, ApiType.Anthropic),
    ).toBe(false);
  });

  it('executes all 23 ParamOverride modes, negative indices, wildcards, legacy literal keys, sensitive audit, and reasoningEffort sync', () => {
    const info = makeRelayInfo({
      originModelName: 'o3',
      relayFormat: RELAY_FORMAT_OPENAI,
      headersOverride: {'x-existing': 'alpha, beta'},
    });
    info.setReasoningEffort('low');

    const mockReq = {
      headers: {
        'x-incoming-trace': 'trace-999',
        'x-copy-src': 'copied-hdr',
        'x-move-src': 'moved-hdr',
        'x-pass-1': 'pass-one',
        'x-pass-2': 'pass-two',
      },
    } as unknown as Request;

    const initialDoc = {
      model: 'o3',
      temperature: 0.5,
      keep_me: 'original',
      drop_me: 'bye',
      arr: ['mid'],
      str_pad: 'core',
      obj_merge: {existing: 1},
      pfx_str: 'pre_hello',
      sfx_str: 'world_suf',
      ens_pfx: 'body',
      ens_sfx: 'stem',
      spaced: '  padded text  ',
      upper_in: 'SHOUT',
      lower_in: 'whisper',
      repl_in: 'foo-bar-foo',
      regex_in: 'item_12_and_34',
      src_move: {nested: 'moved-val'},
      src_copy: 'copied-val',
      sync_src: 'synced-across',
      sync_dst: '',
      messages: [
        {role: 'system', content: 'sys'},
        {
          role: 'user',
          content: [
            {type: 'text', text: 'keep'},
            {type: 'ephemeral_debug', text: 'drop'},
          ],
        },
        {role: 'user', content: 'last-msg'},
      ],
    };

    const paramOverride = {
      // Legacy literal top-level key with dots stays literal on root!
      'literal.dotted.key': 'kept-literal',
      operations: [
        // 1. delete
        {mode: 'delete', path: 'drop_me'},
        // 2. set (with keep_origin=true preserving keep_me, and setting reasoning_effort)
        {mode: 'set', path: 'keep_me', value: 'overwritten', keep_origin: true},
        {mode: 'set', path: 'reasoning_effort', value: 'high'},
        // Negative index set on messages.-1.content
        {mode: 'set', path: 'messages.-1.content', value: 'updated-last-msg'},
        // 3. prepend (array + string + object)
        {mode: 'prepend', path: 'arr', value: 'first'},
        {mode: 'prepend', path: 'str_pad', value: 'pre-'},
        // 4. append (array + string + object)
        {mode: 'append', path: 'arr', value: 'last'},
        {mode: 'append', path: 'str_pad', value: '-post'},
        {
          mode: 'append',
          path: 'obj_merge',
          value: {existing: 99, added: 2},
          keep_origin: true,
        },
        // 5. trim_prefix
        {mode: 'trim_prefix', path: 'pfx_str', value: 'pre_'},
        // 6. trim_suffix
        {mode: 'trim_suffix', path: 'sfx_str', value: '_suf'},
        // 7. ensure_prefix
        {mode: 'ensure_prefix', path: 'ens_pfx', value: 'hdr_'},
        // 8. ensure_suffix
        {mode: 'ensure_suffix', path: 'ens_sfx', value: '_end'},
        // 9. trim_space
        {mode: 'trim_space', path: 'spaced'},
        // 10. to_lower
        {mode: 'to_lower', path: 'upper_in'},
        // 11. to_upper
        {mode: 'to_upper', path: 'lower_in'},
        // 12. replace
        {mode: 'replace', path: 'repl_in', from: 'foo', to: 'baz'},
        // 13. regex_replace
        {mode: 'regex_replace', path: 'regex_in', from: '\\d+', to: '#'},
        // 14. prune_objects
        {mode: 'prune_objects', path: 'messages', value: 'ephemeral_debug'},
        // 15. move
        {mode: 'move', from: 'src_move', to: 'dst_move'},
        // 16. copy
        {mode: 'copy', from: 'src_copy', to: 'dst_copy'},
        // 17. set_header (token mapping + $append)
        {
          mode: 'set_header',
          path: 'x-existing',
          value: {alpha: 'alpha-v2', $append: 'gamma'},
        },
        {mode: 'set_header', path: 'x-to-delete', value: 'temp'},
        // 18. delete_header
        {mode: 'delete_header', path: 'x-to-delete'},
        // 19. copy_header
        {mode: 'copy_header', from: 'x-copy-src', to: 'x-copy-dst'},
        // 20. move_header
        {mode: 'move_header', from: 'x-move-src', to: 'x-move-dst'},
        // 21. pass_headers
        {mode: 'pass_headers', value: ['x-pass-1', 'x-pass-2']},
        // 22. sync_fields (json -> json & header -> json)
        {mode: 'sync_fields', from: 'sync_src', to: 'sync_dst'},
        {
          mode: 'sync_fields',
          from: 'header:x-incoming-trace',
          to: 'json:metadata.trace_id',
        },
      ],
    };

    const result = applyParamOverrideWithRelayInfo(
      JSON.stringify(initialDoc),
      paramOverride,
      info,
      mockReq,
    );
    const out = JSON.parse(result.jsonText) as Record<string, unknown>;

    expect(out['literal.dotted.key']).toBe('kept-literal');
    expect('drop_me' in out).toBe(false);
    expect(out.keep_me).toBe('original');
    expect(out.reasoning_effort).toBe('high');
    expect(info.getReasoningEffort()).toBe('high');
    expect(out.arr).toEqual(['first', 'mid', 'last']);
    expect(out.str_pad).toBe('pre-core-post');
    expect(out.obj_merge).toEqual({existing: 1, added: 2});
    expect(out.pfx_str).toBe('hello');
    expect(out.sfx_str).toBe('world');
    expect(out.ens_pfx).toBe('hdr_body');
    expect(out.ens_sfx).toBe('stem_end');
    expect(out.spaced).toBe('padded text');
    expect(out.upper_in).toBe('shout');
    expect(out.lower_in).toBe('WHISPER');
    expect(out.repl_in).toBe('baz-bar-baz');
    expect(out.regex_in).toBe('item_#_and_#');
    expect('src_move' in out).toBe(false);
    expect(out.dst_move).toEqual({nested: 'moved-val'});
    expect(out.src_copy).toBe('copied-val');
    expect(out.dst_copy).toBe('copied-val');
    expect(out.sync_dst).toBe('synced-across');
    expect(out.metadata).toEqual({trace_id: 'trace-999'});

    const msgs = out.messages as Array<Record<string, unknown>>;
    expect(msgs[1]?.content).toEqual([{type: 'text', text: 'keep'}]);
    expect(msgs[2]?.content).toBe('updated-last-msg');

    expect(result.runtimeHeadersOverride['x-existing']).toBe(
      'alpha-v2,beta,gamma',
    );
    expect(result.runtimeHeadersOverride['x-to-delete']).toBeUndefined();
    expect(result.runtimeHeadersOverride['x-copy-dst']).toBe('copied-hdr');
    expect(result.runtimeHeadersOverride['x-move-dst']).toBe('moved-hdr');
    expect(result.runtimeHeadersOverride['x-pass-1']).toBe('pass-one');
    expect(result.runtimeHeadersOverride['x-pass-2']).toBe('pass-two');

    // Sensitive path audit triggered because `reasoning_effort` & `messages.-1.content` were touched
    expect(result.audit.some((a) => a.includes('reasoning_effort'))).toBe(true);

    // 23. return_error mode
    expect(() =>
      applyParamOverrideWithRelayInfo(
        JSON.stringify({model: 'gpt-4o'}),
        {
          operations: [
            {
              mode: 'return_error',
              value: {
                message: 'Blocked by channel policy',
                status_code: 422,
                code: 'policy_blocked',
              },
            },
          ],
        },
        info,
      ),
    ).toThrowError(
      expect.objectContaining({
        message: 'Blocked by channel policy',
        statusCode: 422,
        errorCode: 'policy_blocked',
      }),
    );
  });

  it('evaluates all 9 ParamOverride condition modes, invert, pass_missing_key without invert flip, AND/OR logic, and shorthand maps', () => {
    const info = makeRelayInfo({originModelName: 'claude-sonnet-4-5'});
    const baseBody = JSON.stringify({
      model: 'claude-sonnet-4-5',
      temperature: 0.8,
      max_tokens: 4096,
      tag: 'prod-eu-west',
    });

    const res = applyParamOverrideWithRelayInfo(
      baseBody,
      {
        operations: [
          // 1..5: full, prefix, suffix, contains, regex (combined with logic: AND)
          {
            mode: 'set',
            path: 'matched_string_ops',
            value: true,
            logic: 'AND',
            conditions: [
              {path: 'user_group', mode: 'full', value: 'vip'},
              {path: 'model', mode: 'prefix', value: 'claude-'},
              {path: 'tag', mode: 'suffix', value: '-west'},
              {path: 'tag', mode: 'contains', value: '-eu-'},
              {path: 'model', mode: 'regex', value: '^claude-sonnet-\\d'},
            ],
          },
          // 6..9: gt, gte, lt, lte (combined with logic: AND)
          {
            mode: 'set',
            path: 'matched_numeric_ops',
            value: true,
            logic: 'AND',
            conditions: [
              {path: 'temperature', mode: 'gt', value: 0.5},
              {path: 'temperature', mode: 'gte', value: 0.8},
              {path: 'max_tokens', mode: 'lt', value: 8192},
              {path: 'max_tokens', mode: 'lte', value: 4096},
            ],
          },
          // Missing key with invert=true and pass_missing_key=false MUST NOT match!
          {
            mode: 'set',
            path: 'should_not_fire',
            value: true,
            conditions: [
              {
                path: 'non_existent_field',
                mode: 'full',
                value: 'x',
                invert: true,
                pass_missing_key: false,
              },
            ],
          },
          // Missing key with pass_missing_key=true MUST match even when invert=true!
          {
            mode: 'set',
            path: 'missing_key_passed',
            value: true,
            conditions: [
              {
                path: 'non_existent_field',
                mode: 'full',
                value: 'x',
                invert: true,
                pass_missing_key: true,
              },
            ],
          },
          // Shorthand `{path: value}` map + default OR logic
          {
            mode: 'set',
            path: 'shorthand_matched',
            value: 'ok',
            conditions: {
              model: 'other-model',
              user_group: 'vip',
            },
          },
        ],
      },
      info,
    );

    const out = JSON.parse(res.jsonText) as Record<string, unknown>;
    expect(out.matched_string_ops).toBe(true);
    expect(out.matched_numeric_ops).toBe(true);
    expect(out.should_not_fire).toBeUndefined();
    expect(out.missing_key_passed).toBe(true);
    expect(out.shorthand_matched).toBe('ok');
  });

  it('enforces HeaderOverride 2-pass precedence, 18 skipped passthrough headers, {client_header} non-interpolation, and outbound pipeline order', async () => {
    expect(PASSTHROUGH_SKIP_HEADERS_LOWER.size).toBe(18);
    const info = makeRelayInfo({
      apiKey: 'sk-top-secret-999',
      channelType: ChannelType.Aws,
      headersOverride: {
        '*': '*',
        'x-trace': 'explicit-wins',
        'x-forwarded-client': '{client_header:x-untrusted}',
        'x-custom-key': 'Token {api_key}',
      },
    });

    // Queue plugin header effects: one trying to overwrite Authorization (which contains apiKey) and one setting x-plugin-hdr
    info.requestPluginHeaders.push(
      {action: 'set', name: 'Authorization', value: 'Bearer attacker'},
      {action: 'set', name: 'x-plugin-hdr', value: 'from-plugin'},
    );

    const headers = new Headers({
      Authorization: 'Bearer sk-top-secret-999',
    });
    const rawClientHeaders: Record<string, string> = {
      connection: 'keep-alive',
      cookie: 'sid=secret',
      authorization: 'Bearer sk-client',
      'x-api-key': 'client-x-key',
      'sec-websocket-key': 'ws-key',
      'x-trace': 'client-trace',
      'x-safe-pass': 'allowed-through',
      // Attempted {api_key} injection inside client header MUST NOT be interpolated!
      'x-untrusted': 'leak={api_key}',
    };
    const mockReq = {
      headers: rawClientHeaders,
      header(name: string) {
        return rawClientHeaders[name.toLowerCase()];
      },
    } as unknown as Request;

    applyHeaderOverride({
      headers,
      info,
      req: mockReq,
      pluginHeaderEffects: info.requestPluginHeaders,
    });

    // Credential header containing info.apiKey kept adaptor's value!
    expect(headers.get('authorization')).toBe('Bearer sk-top-secret-999');
    expect(headers.get('x-plugin-hdr')).toBe('from-plugin');
    // Unsafe headers skipped by '*' passthrough
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('x-api-key')).toBeNull();
    expect(headers.get('sec-websocket-key')).toBeNull();
    // Safe header passed through, explicit override won over passthrough
    expect(headers.get('x-safe-pass')).toBe('allowed-through');
    expect(headers.get('x-trace')).toBe('explicit-wins');
    // {api_key} interpolated on explicit template, NEVER on {client_header:...}
    expect(headers.get('x-custom-key')).toBe('Token sk-top-secret-999');
    expect(headers.get('x-forwarded-client')).toBe('leak={api_key}');

    // Verify exact doStandardUpstreamRequest execution order:
    // getRequestUrl -> setupRequestHeader -> applyHeaderOverride -> signUpstreamRequest -> fetch(redirect: 'manual')
    const callOrder: string[] = [];
    let capturedRedirect = '';
    const deps = makeDummyAdaptorDeps(
      new OptionCenter(),
      async (_url, init) => {
        callOrder.push('fetch');
        capturedRedirect = String(init?.redirect ?? '');
        return new Response('{}', {status: 200});
      },
    );

    const dummyAdaptor = getAdaptor(ApiType.OpenAI, deps)!;
    const orderAdaptor = {
      ...dummyAdaptor,
      init: () => undefined,
      getRequestUrl: () => {
        callOrder.push('getRequestUrl');
        return 'https://example.com/v1/chat/completions';
      },
      setupRequestHeader: (_r: Request, h: Headers) => {
        callOrder.push('setupRequestHeader');
        h.set('x-step', 'adaptor');
      },
      signUpstreamRequest: ({headers: h}: {headers: Headers}) => {
        callOrder.push('signUpstreamRequest');
        expect(h.get('x-trace')).toBe('explicit-wins');
        h.set('x-signed', 'sigv4');
      },
      convertOpenAIRequest:
        dummyAdaptor.convertOpenAIRequest.bind(dummyAdaptor),
      convertRerankRequest:
        dummyAdaptor.convertRerankRequest.bind(dummyAdaptor),
      convertEmbeddingRequest:
        dummyAdaptor.convertEmbeddingRequest.bind(dummyAdaptor),
      convertAudioRequest: dummyAdaptor.convertAudioRequest.bind(dummyAdaptor),
      convertImageRequest: dummyAdaptor.convertImageRequest.bind(dummyAdaptor),
      convertOpenAIResponsesRequest:
        dummyAdaptor.convertOpenAIResponsesRequest.bind(dummyAdaptor),
      convertClaudeRequest:
        dummyAdaptor.convertClaudeRequest.bind(dummyAdaptor),
      convertGeminiRequest:
        dummyAdaptor.convertGeminiRequest.bind(dummyAdaptor),
      doRequest: dummyAdaptor.doRequest.bind(dummyAdaptor),
      doResponse: dummyAdaptor.doResponse.bind(dummyAdaptor),
      getModelList: () => [],
      getChannelName: () => 'order-test',
    };

    await doStandardUpstreamRequest({
      adaptor: orderAdaptor,
      deps,
      req: mockReq,
      info,
      requestBody: '{"model":"gpt-4o"}',
    });

    expect(callOrder).toEqual([
      'getRequestUrl',
      'setupRequestHeader',
      'signUpstreamRequest',
      'fetch',
    ]);
    expect(capturedRedirect).toBe('manual');
  });

  it('strips default disabled privacy/cost fields via removeDisabledFields while honoring channel allowlists and passthrough', () => {
    const raw = JSON.stringify({
      model: 'gpt-5',
      service_tier: 'priority',
      inference_geo: 'us',
      speed: 'fast',
      store: true,
      safety_identifier: 'user-hash',
      stream_options: {include_usage: true, include_obfuscation: true},
    });

    const strippedDefault = JSON.parse(
      removeDisabledFields(raw, {}, false, true),
    ) as Record<string, unknown>;
    expect(strippedDefault).toEqual({
      model: 'gpt-5',
      stream_options: {include_usage: true},
    });

    const allowedSome = JSON.parse(
      removeDisabledFields(
        raw,
        {allow_service_tier: true, allow_speed: true},
        false,
        false,
      ),
    ) as Record<string, unknown>;
    expect(allowedSome.service_tier).toBe('priority');
    expect(allowedSome.speed).toBe('fast');
    expect(allowedSome.store).toBe(true);
    expect(allowedSome.inference_geo).toBeUndefined();

    // Passthrough preserves byte-for-byte
    expect(removeDisabledFields(raw, {}, true, true)).toBe(raw);
  });

  it('evaluates @ model modifiers, mapped-model overrides, blacklists, effort_tail exemptions, and canonicalBillingModelNames', () => {
    const options = new OptionCenter();

    // Default blacklisted thinking model preserves `-thinking` suffix (and keeps base when combined with @effort)
    expect(evaluateModelModifiers('kimi-k2-thinking', options)).toMatchObject({
      base: 'kimi-k2-thinking',
      hasThinking: false,
    });
    expect(
      evaluateModelModifiers('kimi-k2-thinking@effort:low', options),
    ).toMatchObject({
      base: 'kimi-k2-thinking',
      hasThinking: true,
    });

    // Blacklisted literal `@key:value` model name (`global.thinking_model_blacklist`) bypasses modifier validation
    options.applyCommittedOptionMapEntries({
      'global.thinking_model_blacklist': JSON.stringify([
        'kimi-k2-thinking',
        'vendor-model@v1:prod',
      ]),
    });
    expect(
      evaluateModelModifiers('vendor-model@v1:prod', options),
    ).toMatchObject({
      base: 'vendor-model@v1:prod',
      hasThinking: false,
    });

    // EffortTail preserves gpt-5.1-codex-max
    expect(evaluateModelModifiers('gpt-5.1-codex-max', options)).toMatchObject({
      base: 'gpt-5.1-codex-max',
      hasThinking: false,
    });

    // Unsupported modifier throws 400 NewApiError
    expect(() =>
      evaluateModelModifiers('gpt-4o@unknown:123', options),
    ).toThrowError(NewApiError);

    // Mapped model modifier overrides origin model modifier!
    const info = makeRelayInfo({
      originModelName: 'claude-sonnet-4-5@effort:low@temperature:0.2',
      upstreamModelName: 'claude-sonnet-4-5-20250929@thinking:4096@topp:0.85',
      isModelMapped: true,
      relayFormat: RELAY_FORMAT_CLAUDE,
    });
    const reqObj: Record<string, unknown> = {
      model: info.originModelName,
      max_tokens: 8192,
      messages: [{role: 'user', content: 'hi'}],
    };
    const diags = applyReasoningModelSuffix(info, reqObj, options);
    expect(info.getUpstreamModelName()).toBe('claude-sonnet-4-5-20250929');
    expect(reqObj.model).toBe('claude-sonnet-4-5-20250929');
    expect(reqObj.temperature).toBe(0.2);
    expect(reqObj.top_p).toBe(0.85);
    expect(diags.some((d) => d.code === 'mapped_model_modifier_override')).toBe(
      true,
    );

    // Canonical billing model candidates ignore @temperature/@topp and order specificity
    expect(
      canonicalBillingModelNames(
        'gpt-5@effort:high@temperature:0.4@topp:0.9',
        options,
      ),
    ).toEqual([
      'gpt-5@effort:high@temperature:0.4@topp:0.9',
      'gpt-5@effort:high@thinking:on',
      'gpt-5@thinking:on',
      'gpt-5',
    ]);
  });

  it('computes deterministic AWS SigV4 + EventStream framing, Tencent TC3 signatures, HTTP transport sharding, and ResponsesUsageAccumulator', () => {
    // 1. AWS SigV4 deterministic signature + hop-by-hop stripping
    const awsHeaders = new Headers({
      'Content-Type': 'application/json',
      Connection: 'keep-alive, x-temp-hop',
      'x-temp-hop': 'remove-me',
    });
    const awsUrl = new URL(
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2:0/invoke',
    );
    signAwsSigV4({
      method: 'POST',
      url: awsUrl,
      headers: awsHeaders,
      body: '{"max_tokens":128}',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      sessionToken: 'AQoDYXdzEJr...',
      region: 'us-east-1',
      service: 'bedrock',
      now: new Date('2026-05-01T12:00:00Z'),
    });
    expect(awsHeaders.get('connection')).toBeNull();
    expect(awsHeaders.get('x-temp-hop')).toBeNull();
    expect(awsHeaders.get('x-amz-date')).toBe('20260501T120000Z');
    expect(awsHeaders.get('x-amz-security-token')).toBe('AQoDYXdzEJr...');
    expect(awsHeaders.get('authorization')).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20260501\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );

    // Binary AWS EventStream frame round-trip
    const f1 = encodeAwsEventStreamChunkFrame({
      type: 'content_block_delta',
      delta: {type: 'text_delta', text: 'Hello Bedrock'},
    });
    const f2 = encodeAwsEventStreamChunkFrame({type: 'message_stop'});
    const decoded = decodeAwsEventStreamPayloads(Buffer.concat([f1, f2]));
    expect(decoded).toHaveLength(2);
    expect(JSON.parse(decoded[0]!)).toMatchObject({
      delta: {text: 'Hello Bedrock'},
    });

    // 2. Tencent TC3-HMAC-SHA256 deterministic signature
    const tcHeaders = new Headers();
    signTencentTc3({
      headers: tcHeaders,
      host: 'hunyuan.tencentcloudapi.com',
      body: '{"Model":"hunyuan-pro"}',
      secretId: 'AKID123456',
      secretKey: 'SK123456',
      timestampSeconds: 1_750_000_000,
    });
    expect(tcHeaders.get('X-TC-Action')).toBe('ChatCompletions');
    expect(tcHeaders.get('Authorization')).toMatch(
      /^TC3-HMAC-SHA256 Credential=AKID123456\/2025-06-15\/hunyuan\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
    );

    // 3. HTTP transport policy validation & sharding
    expect(
      validateHttpTransportSettings({
        http_protocol: 'http1',
        http2_connection_shards: 4,
      }),
    ).toContain('cannot be combined');
    expect(
      resolveHttpTransportPolicy({
        http_protocol: 'auto',
        http2_connection_shards: 3,
        tls_insecure_skip_verify: true,
      }),
    ).toEqual({
      protocol: 'auto',
      shards: 3,
      tlsInsecureSkipVerify: true,
      proxy: '',
    });
    const s0 = nextHttp2ShardIndex('https://upstream.local:8443/v1', 3);
    const s1 = nextHttp2ShardIndex('https://upstream.local:8443/v1', 3);
    const s2 = nextHttp2ShardIndex('https://upstream.local:8443/v1', 3);
    expect(new Set([s0, s1, s2])).toEqual(new Set([0, 1, 2]));

    // 4. ResponsesUsageAccumulator partial output estimation on interrupted stream
    const info = makeRelayInfo({
      originModelName: 'gpt-5',
      relayFormat: RELAY_FORMAT_OPENAI_RESPONSES,
    });
    info.estimatePromptTokens = 25;
    const acc = new ResponsesUsageAccumulator(info, (_m, txt) => txt.length);
    acc.observe({type: 'response.output_text.delta', delta: '1234567'});
    acc.observe({
      type: 'response.output_item.done',
      item: {type: 'web_search_call', id: 'ws_1'},
    });
    const partialUsage = acc.finish();
    expect(partialUsage).toEqual({
      prompt_tokens: 25,
      completion_tokens: 7,
      total_tokens: 32,
      input_tokens: 25,
      output_tokens: 7,
    });
    expect(info.builtInToolCounts.web_search).toBe(1);
  });
});
