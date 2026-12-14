import {beforeEach, describe, expect, it} from 'vitest';

import {
  CONVERTER_CLAUDE_MESSAGES_TO_GEMINI_CONTENT,
  CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT,
  CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_RESPONSES,
  CONVERTER_GEMINI_CONTENT_TO_CLAUDE_MESSAGES,
  CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT,
  CONVERTER_GEMINI_CONTENT_TO_OPENAI_RESPONSES,
  CONVERTER_OPENAI_CHAT_TO_CLAUDE_MESSAGES,
  CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT,
  CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES,
  CONVERTER_OPENAI_RESPONSES_TO_CLAUDE_MESSAGES,
  CONVERTER_OPENAI_RESPONSES_TO_GEMINI_CONTENT,
  CONVERTER_OPENAI_RESPONSES_TO_OPENAI_CHAT,
  ConvMetaValues,
  ConversionLossError,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  ResponsesBufferedAccumulator,
  convertRequest,
  convertRequestVia,
  convertResponse,
  convertResponseById,
  convertStreamResponseChunk,
  createClaudeRequest,
  createClaudeResponse,
  createGeminiChatRequest,
  createGeminiChatResponse,
  createOpenAIChatRequest,
  createOpenAIResponsesRequest,
  createOpenAIResponsesResponse,
  createOpenAIStreamResponse,
  createOpenAITextResponse,
  createResponsesStreamEvent,
  encodeBase64Bytes,
  encodeUtf8Bytes,
  finalizeStreamResponse,
  listBuiltinTextConverters,
  newResponseStreamState,
  parseDeepSeekV4ThinkingSuffix,
  parseModelModifiers,
  parseOpenAIReasoningEffortFromModelSuffix,
  setMediaResolver,
  type ChatToResponsesStreamEvent,
  type ClaudeRequest,
  type GeminiChatRequest,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  type OpenAITextResponse,
  type RelayFormat,
} from '../src/index.js';

const FOUR_FORMATS: RelayFormat[] = [
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
];

function makeSampleRequest(format: RelayFormat): unknown {
  switch (format) {
    case RELAY_FORMAT_OPENAI:
      return createOpenAIChatRequest({
        model: 'gpt-4o',
        max_completion_tokens: 1024,
        reasoning_effort: 'medium',
        messages: [
          {role: 'system', content: 'You are a helpful assistant.'},
          {role: 'user', content: 'What is the weather in Tokyo?'},
          {
            role: 'assistant',
            content: 'Checking Tokyo weather...',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'get_weather',
                  arguments: '{"city":"Tokyo"}',
                },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'call_1',
            content: '{"temp_c":22,"condition":"Sunny"}',
          },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get current weather',
              parameters: {
                type: 'object',
                properties: {city: {type: 'string'}},
                required: ['city'],
              },
            },
          },
        ],
      });

    case RELAY_FORMAT_OPENAI_RESPONSES:
      return createOpenAIResponsesRequest({
        model: 'gpt-5',
        max_output_tokens: 1024,
        instructions: 'You are a helpful assistant.',
        reasoning: {effort: 'medium'},
        input: [
          {role: 'user', content: 'What is the weather in Tokyo?'},
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'get_weather',
            arguments: '{"city":"Tokyo"}',
          },
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: '{"temp_c":22,"condition":"Sunny"}',
          },
        ],
        tools: [
          {
            type: 'function',
            name: 'get_weather',
            description: 'Get current weather',
            parameters: {
              type: 'object',
              properties: {city: {type: 'string'}},
              required: ['city'],
            },
          },
        ],
      });

    case RELAY_FORMAT_CLAUDE:
      return createClaudeRequest({
        model: 'claude-sonnet-4-5',
        max_tokens: 2048,
        system: 'You are a helpful assistant.',
        thinking: {type: 'enabled', budget_tokens: 1024},
        messages: [
          {role: 'user', content: 'What is the weather in Tokyo?'},
          {
            role: 'assistant',
            content: [
              {type: 'text', text: 'Checking...'},
              {
                type: 'tool_use',
                id: 'call_1',
                name: 'get_weather',
                input: {city: 'Tokyo'},
              },
              {type: 'text', text: 'Waiting for tool...'},
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_1',
                content: '{"temp_c":22}',
              },
            ],
          },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Get current weather',
            input_schema: {
              type: 'object',
              properties: {city: {type: 'string'}},
              required: ['city'],
            },
          },
        ],
      });

    case RELAY_FORMAT_GEMINI:
      return createGeminiChatRequest({
        model: 'gemini-2.5-pro',
        systemInstruction: {parts: [{text: 'You are a helpful assistant.'}]},
        generationConfig: {
          maxOutputTokens: 2048,
          thinkingConfig: {thinkingBudget: 1024, includeThoughts: true},
        },
        contents: [
          {role: 'user', parts: [{text: 'What is the weather in Tokyo?'}]},
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call_1',
                  name: 'get_weather',
                  args: {city: 'Tokyo'},
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call_1',
                  name: 'get_weather',
                  response: {temp_c: 22},
                },
              },
            ],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_weather',
                description: 'Get current weather',
                parameters: {
                  type: 'OBJECT',
                  properties: {city: {type: 'STRING'}},
                  required: ['city'],
                },
              },
            ],
          },
        ],
      });

    default:
      throw new Error(`unexpected format ${format}`);
  }
}

function makeSampleResponse(format: RelayFormat): unknown {
  switch (format) {
    case RELAY_FORMAT_OPENAI:
      return createOpenAITextResponse({
        id: 'chatcmpl-123',
        object: 'chat.completion',
        created: 1700000000,
        model: 'gpt-4o',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              reasoning_content: 'User asked about Tokyo weather.',
              content: 'It is 22°C and Sunny in Tokyo.',
              tool_calls: [
                {
                  id: 'call_2',
                  type: 'function',
                  function: {
                    name: 'save_note',
                    arguments: '{"note":"Tokyo 22C"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          total_tokens: 140,
          prompt_tokens_details: {cached_tokens: 20},
          completion_tokens_details: {reasoning_tokens: 15},
        },
      });

    case RELAY_FORMAT_OPENAI_RESPONSES:
      return createOpenAIResponsesResponse({
        id: 'resp_123',
        object: 'response',
        created_at: 1700000000,
        status: 'completed',
        model: 'gpt-5',
        output: [
          {
            type: 'reasoning',
            id: 'rs_1',
            status: 'completed',
            summary: [{type: 'summary_text', text: 'Analyzed weather data.'}],
          },
          {
            type: 'message',
            id: 'msg_1',
            status: 'completed',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: 'It is 22°C and Sunny in Tokyo.',
                annotations: [],
              },
            ],
          },
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_2',
            status: 'completed',
            name: 'save_note',
            arguments: '{"note":"Tokyo 22C"}',
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 140,
          input_tokens: 100,
          output_tokens: 40,
          input_tokens_details: {cached_tokens: 20},
        },
      });

    case RELAY_FORMAT_CLAUDE:
      return createClaudeResponse({
        id: 'msg_123',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        stop_reason: 'tool_use',
        content: [
          {type: 'thinking', thinking: 'Checking weather output.'},
          {type: 'text', text: 'It is 22°C and Sunny in Tokyo.'},
          {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'save_note',
            input: {note: 'Tokyo 22C'},
          },
        ],
        usage: {
          input_tokens: 70,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 10,
          output_tokens: 40,
        },
      });

    case RELAY_FORMAT_GEMINI:
      return createGeminiChatResponse({
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            safetyRatings: [],
            content: {
              role: 'model',
              parts: [
                {text: 'Thinking about Tokyo.', thought: true},
                {text: 'It is 22°C and Sunny in Tokyo.'},
                {
                  functionCall: {
                    id: 'call_2',
                    name: 'save_note',
                    args: {note: 'Tokyo 22C'},
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 25,
          thoughtsTokenCount: 15,
          cachedContentTokenCount: 20,
          totalTokenCount: 140,
        },
      });

    default:
      throw new Error(`unexpected format ${format}`);
  }
}

function makeSampleStreamChunks(format: RelayFormat): unknown[] {
  switch (format) {
    case RELAY_FORMAT_OPENAI:
      return [
        createOpenAIStreamResponse({
          id: 'chatcmpl-stream-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              delta: {role: 'assistant', reasoning_content: 'Step 1. '},
              finish_reason: null,
            },
          ],
        }),
        createOpenAIStreamResponse({
          id: 'chatcmpl-stream-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-4o',
          choices: [
            {index: 0, delta: {content: 'Hello Tokyo!'}, finish_reason: null},
          ],
        }),
        createOpenAIStreamResponse({
          id: 'chatcmpl-stream-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_stream_1',
                    type: 'function',
                    function: {name: 'save_note', arguments: '{"city":'},
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        createOpenAIStreamResponse({
          id: 'chatcmpl-stream-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    type: 'function',
                    function: {arguments: '"Tokyo"}'},
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        createOpenAIStreamResponse({
          id: 'chatcmpl-stream-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-4o',
          choices: [],
          usage: {prompt_tokens: 50, completion_tokens: 20, total_tokens: 70},
        }),
      ];

    case RELAY_FORMAT_OPENAI_RESPONSES:
      return [
        createResponsesStreamEvent({
          type: 'response.created',
          response: createOpenAIResponsesResponse({
            id: 'resp_stream_1',
            object: 'response',
            created_at: 1700000000,
            status: 'in_progress',
            model: 'gpt-5',
            output: [],
          }),
        }),
        createResponsesStreamEvent({
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          delta: 'Thinking...',
        }),
        createResponsesStreamEvent({
          type: 'response.output_text.delta',
          output_index: 1,
          item_id: 'msg_1',
          delta: 'Hello Tokyo!',
        }),
        createResponsesStreamEvent({
          type: 'response.output_item.added',
          output_index: 2,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_stream_1',
            name: 'save_note',
            arguments: '',
          },
        }),
        createResponsesStreamEvent({
          type: 'response.function_call_arguments.delta',
          output_index: 2,
          item_id: 'fc_1',
          delta: '{"city":"Tokyo"}',
        }),
        createResponsesStreamEvent({
          type: 'response.completed',
          response: createOpenAIResponsesResponse({
            id: 'resp_stream_1',
            object: 'response',
            created_at: 1700000000,
            status: 'completed',
            model: 'gpt-5',
            output: [],
            usage: {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 70,
              input_tokens: 50,
              output_tokens: 20,
            },
          }),
        }),
      ];

    case RELAY_FORMAT_CLAUDE:
      return [
        createClaudeResponse({
          type: 'message_start',
          message: {
            id: 'msg_stream_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            usage: {input_tokens: 50, output_tokens: 0},
          },
        }),
        createClaudeResponse({
          type: 'content_block_start',
          index: 0,
          content_block: {type: 'thinking', thinking: ''},
        }),
        createClaudeResponse({
          type: 'content_block_delta',
          index: 0,
          delta: {type: 'thinking_delta', thinking: 'Thinking...'},
        }),
        createClaudeResponse({type: 'content_block_stop', index: 0}),
        createClaudeResponse({
          type: 'content_block_start',
          index: 1,
          content_block: {type: 'text', text: ''},
        }),
        createClaudeResponse({
          type: 'content_block_delta',
          index: 1,
          delta: {type: 'text_delta', text: 'Hello Tokyo!'},
        }),
        createClaudeResponse({type: 'content_block_stop', index: 1}),
        createClaudeResponse({
          type: 'content_block_start',
          index: 2,
          content_block: {
            type: 'tool_use',
            id: 'toolu_stream_1',
            name: 'save_note',
            input: {},
          },
        }),
        createClaudeResponse({
          type: 'content_block_delta',
          index: 2,
          delta: {type: 'input_json_delta', partial_json: '{"city":"Tokyo"}'},
        }),
        createClaudeResponse({type: 'content_block_stop', index: 2}),
        createClaudeResponse({
          type: 'message_delta',
          delta: {stop_reason: 'tool_use'},
          usage: {input_tokens: 0, output_tokens: 20},
        }),
        createClaudeResponse({type: 'message_stop'}),
      ];

    case RELAY_FORMAT_GEMINI:
      return [
        createGeminiChatResponse({
          candidates: [
            {
              index: 0,
              safetyRatings: [],
              content: {
                role: 'model',
                parts: [
                  {text: 'Thinking...', thought: true},
                  {text: 'Hello Tokyo!'},
                ],
              },
            },
          ],
          usageMetadata: {promptTokenCount: 50, candidatesTokenCount: 10},
        }),
        createGeminiChatResponse({
          candidates: [
            {
              index: 0,
              finishReason: 'STOP',
              safetyRatings: [],
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'call_stream_1',
                      name: 'save_note',
                      args: {city: 'Tokyo'},
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 50,
            candidatesTokenCount: 20,
            totalTokenCount: 70,
          },
        }),
      ];

    default:
      throw new Error(`unexpected format ${format}`);
  }
}

describe('Phase 5: @openrouter/relaykit 4x4 Protocol Conversion Engine', () => {
  beforeEach(() => {
    setMediaResolver({
      getBase64Data: async (src) => {
        if (src.url?.endsWith('.pdf')) {
          return {
            base64Data: encodeBase64Bytes(encodeUtf8Bytes('%PDF-1.4 mock')),
            mimeType: 'application/pdf',
          };
        }
        if (src.url?.endsWith('.txt')) {
          return {
            base64Data: encodeBase64Bytes(
              encodeUtf8Bytes('Hello from remote text file!'),
            ),
            mimeType: 'text/plain; charset=utf-8',
          };
        }
        return {
          base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
          mimeType: 'image/png',
        };
      },
      decodeBase64FileData: async (dataUri) => {
        const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUri);
        return {
          mimeType: match?.[1] ?? 'image/png',
          base64Data: match?.[2] ?? dataUri,
        };
      },
    });
  });

  it('registers all 12 directed text converters with exact direct vs 2-hop topology', () => {
    const specs = listBuiltinTextConverters();
    expect(specs).toHaveLength(12);

    const byId = new Map(specs.map((s) => [s.id, s]));
    expect(byId.has(CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT)).toBe(true);
    expect(byId.has(CONVERTER_OPENAI_CHAT_TO_CLAUDE_MESSAGES)).toBe(true);
    expect(byId.has(CONVERTER_GEMINI_CONTENT_TO_OPENAI_CHAT)).toBe(true);
    expect(byId.has(CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT)).toBe(true);
    expect(byId.has(CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES)).toBe(true);
    expect(byId.has(CONVERTER_OPENAI_RESPONSES_TO_OPENAI_CHAT)).toBe(true);
    expect(byId.has(CONVERTER_OPENAI_RESPONSES_TO_CLAUDE_MESSAGES)).toBe(true);

    // Asymmetric pairs: direct request, 2-hop response via openai
    const claudeToResp = byId.get(
      CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_RESPONSES,
    )!;
    expect(claudeToResp.req.convert).toBeTypeOf('function');
    expect(claudeToResp.resp.stepConverters).toEqual([
      CONVERTER_CLAUDE_MESSAGES_TO_OPENAI_CHAT,
      CONVERTER_OPENAI_CHAT_TO_OPENAI_RESPONSES,
    ]);

    const respToGemini = byId.get(
      CONVERTER_OPENAI_RESPONSES_TO_GEMINI_CONTENT,
    )!;
    expect(respToGemini.req.convert).toBeTypeOf('function');
    expect(respToGemini.resp.stepConverters).toEqual([
      CONVERTER_OPENAI_RESPONSES_TO_OPENAI_CHAT,
      CONVERTER_OPENAI_CHAT_TO_GEMINI_CONTENT,
    ]);

    // Pure 2-hop pairs via openai
    for (const id of [
      CONVERTER_CLAUDE_MESSAGES_TO_GEMINI_CONTENT,
      CONVERTER_GEMINI_CONTENT_TO_CLAUDE_MESSAGES,
      CONVERTER_GEMINI_CONTENT_TO_OPENAI_RESPONSES,
    ]) {
      const spec = byId.get(id)!;
      expect(spec.req.stepConverters).toHaveLength(2);
      expect(spec.resp.stepConverters).toHaveLength(2);
    }
  });

  it('converts requests, non-streaming responses, and stateful SSE streams across all 12 directed pairs', async () => {
    const twoHopRequests = new Set([
      `${RELAY_FORMAT_CLAUDE}->${RELAY_FORMAT_GEMINI}`,
      `${RELAY_FORMAT_GEMINI}->${RELAY_FORMAT_CLAUDE}`,
      `${RELAY_FORMAT_GEMINI}->${RELAY_FORMAT_OPENAI_RESPONSES}`,
    ]);
    const twoHopResponses = new Set([
      `${RELAY_FORMAT_CLAUDE}->${RELAY_FORMAT_GEMINI}`,
      `${RELAY_FORMAT_CLAUDE}->${RELAY_FORMAT_OPENAI_RESPONSES}`,
      `${RELAY_FORMAT_GEMINI}->${RELAY_FORMAT_CLAUDE}`,
      `${RELAY_FORMAT_GEMINI}->${RELAY_FORMAT_OPENAI_RESPONSES}`,
      `${RELAY_FORMAT_OPENAI_RESPONSES}->${RELAY_FORMAT_GEMINI}`,
    ]);

    for (const from of FOUR_FORMATS) {
      for (const to of FOUR_FORMATS) {
        if (from === to) {
          continue;
        }
        const key = `${from}->${to}`;
        const meta = new ConvMetaValues({
          originModelName:
            to === RELAY_FORMAT_CLAUDE
              ? 'claude-sonnet-4-5'
              : to === RELAY_FORMAT_GEMINI
                ? 'gemini-2.5-pro'
                : 'gpt-5',
          upstreamModelName:
            to === RELAY_FORMAT_CLAUDE
              ? 'claude-sonnet-4-5'
              : to === RELAY_FORMAT_GEMINI
                ? 'gemini-2.5-pro'
                : 'gpt-5',
          channelMetaAttached: true,
        });

        // 1. Request conversion
        const reqRes = await convertRequest(meta, to, makeSampleRequest(from));
        expect(reqRes.from).toBe(from);
        expect(reqRes.to).toBe(to);
        expect(reqRes.steps).toHaveLength(twoHopRequests.has(key) ? 2 : 1);
        expect(reqRes.value).toBeTruthy();

        // 2. Non-streaming response conversion
        const respRes = convertResponse(meta, from, makeSampleResponse(to));
        expect(respRes.from).toBe(to);
        expect(respRes.to).toBe(from);
        const respKey = `${to}->${from}`;
        expect(respRes.steps).toHaveLength(
          twoHopResponses.has(respKey) ? 2 : 1,
        );
        expect(respRes.usage?.prompt_tokens).toBe(100);
        expect(respRes.usage?.completion_tokens).toBe(40);
        expect(respRes.usage?.total_tokens).toBe(140);

        // 3. Stateful stream conversion
        const streamMeta = new ConvMetaValues({
          originModelName: 'test-model',
          upstreamModelName: 'test-model',
          channelMetaAttached: true,
          isStream: true,
        });
        const streamState = newResponseStreamState(to, from, {
          includeUsage: true,
          emitSequenceNumber: true,
        });
        expect(streamState.steps).toHaveLength(
          twoHopResponses.has(respKey) ? 2 : 1,
        );

        const emitted: unknown[] = [];
        for (const chunk of makeSampleStreamChunks(to)) {
          const out = convertStreamResponseChunk(
            streamMeta,
            streamState,
            chunk,
          );
          for (const item of out) {
            emitted.push(item.value);
          }
        }
        const tail = finalizeStreamResponse(streamMeta, streamState);
        for (const item of tail) {
          emitted.push(item.value);
        }

        expect(emitted.length).toBeGreaterThan(0);
        expect(streamState.usage()?.prompt_tokens).toBe(50);
        expect(streamState.usage()?.completion_tokens).toBe(20);
      }
    }
  });

  it('preserves interleaved [text, tool_use, text] order in claude -> openai_responses and convertRequestVia', async () => {
    const meta = new ConvMetaValues();
    const claudeReq = makeSampleRequest(RELAY_FORMAT_CLAUDE) as ClaudeRequest;
    const res = await convertRequest<OpenAIResponsesRequest>(
      meta,
      RELAY_FORMAT_OPENAI_RESPONSES,
      claudeReq,
    );
    const items = res.value.input as Array<Record<string, unknown>>;
    expect(items.map((i) => i.type ?? i.role)).toEqual([
      'user',
      'assistant',
      'function_call',
      'assistant',
      'function_call_output',
    ]);

    // Explicit multi-hop path via openai
    const viaRes = await convertRequestVia(
      new ConvMetaValues(),
      claudeReq,
      RELAY_FORMAT_OPENAI,
      RELAY_FORMAT_GEMINI,
    );
    expect(viaRes.steps).toHaveLength(2);
    expect(viaRes.to).toBe(RELAY_FORMAT_GEMINI);
  });

  it('flattens and restores Responses custom tools and <ns>__<name> namespaces across sync & streaming', async () => {
    const meta = new ConvMetaValues({
      originModelName: 'claude-sonnet-4-5',
      upstreamModelName: 'claude-sonnet-4-5',
      channelMetaAttached: true,
    });

    const respReq = createOpenAIResponsesRequest({
      model: 'claude-sonnet-4-5',
      max_output_tokens: 1024,
      input: [
        {role: 'user', content: 'Run patch and query'},
        {
          type: 'additional_tools',
          tools: [
            {
              type: 'namespace',
              name: 'crm',
              tools: [
                {
                  type: 'function',
                  name: 'lookup_user',
                  description: 'Find user',
                  parameters: {
                    type: 'object',
                    properties: {id: {type: 'string'}},
                  },
                },
              ],
            },
          ],
        },
      ],
      tools: [
        {
          type: 'custom',
          name: 'apply_patch',
          description: 'Apply unified diff',
          format: {
            type: 'grammar',
            syntax: 'lark',
            definition: 'start: /.+/',
          },
        },
      ],
      tool_choice: {type: 'custom', name: 'apply_patch'},
    });

    const claudeReqRes = await convertRequest<ClaudeRequest>(
      meta,
      RELAY_FORMAT_CLAUDE,
      respReq,
    );
    expect(
      claudeReqRes.diagnostics.some(
        (d) => d.code === 'custom_tool_as_function',
      ),
    ).toBe(true);
    const claudeTools = claudeReqRes.value.tools as Array<
      Record<string, unknown>
    >;
    expect(claudeTools.map((t) => t.name)).toEqual([
      'apply_patch',
      'crm__lookup_user',
    ]);
    expect(String(claudeTools[0]?.description)).toContain(
      'This tool takes freeform text',
    );
    expect(String(claudeTools[0]?.description)).toContain('Lark grammar');
    expect(claudeReqRes.value.tool_choice).toEqual({
      type: 'tool',
      name: 'apply_patch',
    });

    // Sync response restoration (claude -> openai -> openai_responses)
    const claudeResp = createClaudeResponse({
      id: 'msg_custom_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      stop_reason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          id: 'call_patch',
          name: 'apply_patch',
          input: {input: '*** Begin Patch\n+hello'},
        },
        {
          type: 'tool_use',
          id: 'call_crm',
          name: 'crm__lookup_user',
          input: {id: 'u_42'},
        },
      ],
      usage: {input_tokens: 30, output_tokens: 15},
    });

    const syncBack = convertResponseById<OpenAIResponsesResponse>(
      meta,
      'claude_messages_to_oai_responses_resp',
      claudeResp,
    );
    expect(syncBack.value.output).toEqual([
      {
        type: 'custom_tool_call',
        id: 'call_patch',
        status: 'completed',
        call_id: 'call_patch',
        name: 'apply_patch',
        input: '*** Begin Patch\n+hello',
      },
      {
        type: 'function_call',
        id: 'call_crm',
        status: 'completed',
        call_id: 'call_crm',
        name: 'lookup_user',
        namespace: 'crm',
        arguments: '{"id":"u_42"}',
      },
    ]);

    // Streaming restoration + ResponsesBufferedAccumulator
    const streamState = newResponseStreamState(
      RELAY_FORMAT_OPENAI,
      RELAY_FORMAT_OPENAI_RESPONSES,
      {emitSequenceNumber: true},
    );
    const acc = new ResponsesBufferedAccumulator();
    const chunks = [
      createOpenAIStreamResponse({
        id: 'chatcmpl-c1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: 'gpt-4o',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_patch_s',
                  type: 'function',
                  function: {
                    name: 'apply_patch',
                    arguments: '{"input":"*** Diff"}',
                  },
                },
                {
                  index: 1,
                  id: 'call_crm_s',
                  type: 'function',
                  function: {
                    name: 'crm__lookup_user',
                    arguments: '{"id":"99"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {prompt_tokens: 12, completion_tokens: 8, total_tokens: 20},
      }),
    ];

    for (const ch of chunks) {
      for (const ev of convertStreamResponseChunk<ChatToResponsesStreamEvent>(
        meta,
        streamState,
        ch,
      )) {
        acc.observe(ev.value);
      }
    }
    for (const ev of finalizeStreamResponse<ChatToResponsesStreamEvent>(
      meta,
      streamState,
    )) {
      acc.observe(ev.value);
    }

    const buffered = acc.buildResponse();
    expect(buffered.status).toBe('completed');
    expect(buffered.output[0]?.type).toBe('custom_tool_call');
    expect(buffered.output[0]?.input).toBe('*** Diff');
    expect(buffered.output[1]?.type).toBe('function_call');
    expect(buffered.output[1]?.namespace).toBe('crm');
    expect(buffered.output[1]?.name).toBe('lookup_user');
  });

  it('enforces ToolLossPolicy ("allow" | "safe" | "strict") on requests ONLY and never rejects responses or streams', async () => {
    const reqWithPresentationLoss = createOpenAIResponsesRequest({
      model: 'gpt-4o',
      input: 'hello',
      tools: [{type: 'custom', name: 'raw_sql', description: 'Execute SQL'}],
    });

    // 'safe' allows presentation warnings
    const safeMeta = new ConvMetaValues({options: {toolLossPolicy: 'safe'}});
    const safeRes = await convertRequest(
      safeMeta,
      RELAY_FORMAT_OPENAI,
      reqWithPresentationLoss,
    );
    expect(safeRes.diagnostics.some((d) => d.severity === 'warning')).toBe(
      true,
    );

    // 'strict' rejects presentation warnings
    const strictMeta = new ConvMetaValues({
      options: {toolLossPolicy: 'strict'},
    });
    await expect(
      convertRequest(strictMeta, RELAY_FORMAT_OPENAI, reqWithPresentationLoss),
    ).rejects.toBeInstanceOf(ConversionLossError);

    // Semantic loss (unsupported opaque tool like file_search) rejects under 'safe'
    const reqWithSemanticLoss = createOpenAIResponsesRequest({
      model: 'gpt-4o',
      input: 'search files',
      tools: [{type: 'file_search'}],
    });
    await expect(
      convertRequest(safeMeta, RELAY_FORMAT_OPENAI, reqWithSemanticLoss),
    ).rejects.toBeInstanceOf(ConversionLossError);

    // 'allow' succeeds and returns error diagnostic
    const allowMeta = new ConvMetaValues({options: {toolLossPolicy: 'allow'}});
    const allowRes = await convertRequest(
      allowMeta,
      RELAY_FORMAT_OPENAI,
      reqWithSemanticLoss,
    );
    expect(
      allowRes.diagnostics.some((d) => d.code === 'unsupported_opaque_tool'),
    ).toBe(true);

    // Response & stream conversion NEVER reject even when ToolLossPolicy is 'strict'
    const claudePauseResp = createClaudeResponse({
      id: 'msg_pause',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      stop_reason: 'pause_turn',
      content: [
        {type: 'redacted_thinking', data: 'encrypted'},
        {type: 'text', text: 'Partial answer'},
      ],
      usage: {input_tokens: 10, output_tokens: 5},
    });
    const strictResp = convertResponse<OpenAITextResponse>(
      strictMeta,
      RELAY_FORMAT_OPENAI,
      claudePauseResp,
    );
    expect(strictResp.value.choices[0]?.finish_reason).toBe('length');
    expect(
      strictResp.diagnostics.some((d) => d.code === 'continuation_state_lost'),
    ).toBe(true);
  });

  it('re-encodes hosted web_search across all 4 protocols and bridges URL/PDF/text media', async () => {
    const oaiReq = createOpenAIChatRequest({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      web_search_options: {
        search_context_size: 'high',
        user_location: {
          approximate: {country: 'JP', city: 'Tokyo'},
        },
      },
      messages: [
        {
          role: 'user',
          content: [
            {type: 'text', text: 'Read these:'},
            {
              type: 'image_url',
              image_url: {url: 'https://cdn.example/pic.png'},
            },
            {type: 'file', file: {file_data: 'https://cdn.example/doc.pdf'}},
            {type: 'file', file: {file_data: 'https://cdn.example/notes.txt'}},
          ],
        },
      ],
    });

    const toClaude = await convertRequest<ClaudeRequest>(
      new ConvMetaValues(),
      RELAY_FORMAT_CLAUDE,
      oaiReq,
    );
    const claudeTools = toClaude.value.tools as Array<Record<string, unknown>>;
    expect(claudeTools[0]).toMatchObject({
      type: 'web_search_20250305',
      name: 'web_search',
      user_location: {type: 'approximate', country: 'JP', city: 'Tokyo'},
    });

    const msgBlocks = toClaude.value.messages?.[0]?.content as Array<
      Record<string, unknown>
    >;
    expect(msgBlocks).toHaveLength(4);
    expect(msgBlocks[1]).toMatchObject({type: 'image'});
    expect(msgBlocks[2]).toMatchObject({
      type: 'document',
      source: {type: 'base64', media_type: 'application/pdf'},
    });
    // Self-decoded UTF-8 text attachment inside relaykit!
    expect(msgBlocks[3]).toMatchObject({
      type: 'document',
      source: {
        type: 'text',
        media_type: 'text/plain',
        data: 'Hello from remote text file!',
      },
    });

    // Re-encode Claude web_search -> Gemini googleSearch
    const toGemini = await convertRequest<GeminiChatRequest>(
      new ConvMetaValues(),
      RELAY_FORMAT_GEMINI,
      toClaude.value,
    );
    expect(toGemini.value.tools).toEqual([{googleSearch: {}}]);
  });

  it('parses @ model modifiers, EffortTail exemptions, DeepSeek V4 suffixes, and failResponsesStream', () => {
    const mod = parseModelModifiers(
      'claude-3-5-sonnet@20241022@effort:low@effort:high@temperature:0.3@topp:0.9',
    );
    expect(mod.base).toBe('claude-3-5-sonnet@20241022');
    expect(mod.modifiers).toEqual([
      {key: 'effort', value: 'low'},
      {key: 'effort', value: 'high'},
      {key: 'temperature', value: '0.3'},
      {key: 'topp', value: '0.9'},
    ]);

    expect(
      parseOpenAIReasoningEffortFromModelSuffix('gpt-5.1-codex-max', (m) =>
        m.endsWith('codex-max'),
      ),
    ).toEqual({effort: '', baseModel: 'gpt-5.1-codex-max'});
    expect(parseOpenAIReasoningEffortFromModelSuffix('o3-high')).toEqual({
      effort: 'high',
      baseModel: 'o3',
    });

    expect(parseDeepSeekV4ThinkingSuffix('deepseek-v4-max')).toEqual({
      found: true,
      baseModel: 'deepseek-v4',
      thinkingType: 'enabled',
      effort: 'max',
    });
    expect(parseDeepSeekV4ThinkingSuffix('deepseek-flash-none')).toEqual({
      found: true,
      baseModel: 'deepseek-flash',
      thinkingType: 'disabled',
      effort: 'none',
    });

    // 2-hop failResponsesStream (claude -> openai -> openai_responses)
    const state = newResponseStreamState(
      RELAY_FORMAT_CLAUDE,
      RELAY_FORMAT_OPENAI_RESPONSES,
      {emitSequenceNumber: true},
    );
    const failed = state.failResponsesStream(
      'upstream_error',
      'connection reset',
    );
    expect(failed.handled).toBe(true);
    expect(failed.results.map((r) => r.value.type)).toEqual([
      'response.created',
      'error',
      'response.failed',
    ]);
  });
});
