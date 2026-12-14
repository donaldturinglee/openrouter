import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {drizzle} from 'drizzle-orm/pglite';
import {migrate} from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {
  DEFAULT_MIGRATIONS_FOLDER,
  type DatabaseClient,
} from '../../framework/database/postgresql.js';
import {loadAppConfig} from '../../infrastructure/configuration/application.js';
import {createApp} from '../../main.js';
import {ChannelType} from '../../services/channel_service/domain/channel.js';
import {ChannelCacheManager} from '../../services/channel_service/service/channel_cache_service.js';
import type {RequestPluginHooks} from '../../services/relay_service/service/http_transport.js';
import {OptionCenter} from '../../services/system_service/service/option_service.js';
import {SetupManager} from '../../services/system_service/service/setup_service.js';
import {RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER} from '../unit/valkey_lua_test_helper.js';

const FAST_ARGON2 = {memory: 64, passes: 1, parallelism: 1};

interface CapturedUpstreamCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  rawBody: string;
  jsonBody: Record<string, unknown> | null;
  redirect?: RequestInit['redirect'];
}

function readInitBodyString(body: RequestInit['body']): string {
  if (!body) {
    return '';
  }
  if (typeof body === 'string') {
    return body;
  }
  if (Buffer.isBuffer(body)) {
    return body.toString('utf8');
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString('utf8');
  }
  return String(body);
}

function makeSseResponse(
  frames: string[],
  extraHeaders?: Record<string, string>,
): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const frame of frames) {
        ctrl.enqueue(enc.encode(frame));
      }
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      ...(extraHeaders ?? {}),
    },
  });
}

describe('Phase 5 end-to-end protocol conversion, provider adaptors, and channel ops acceptance', () => {
  let pglite: PGlite;
  let db: DatabaseClient;
  let staticBuildDir: string;

  beforeAll(async () => {
    pglite = new PGlite();
    db = drizzle({client: pglite}) as unknown as DatabaseClient;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: DEFAULT_MIGRATIONS_FOLDER,
    });
    staticBuildDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'openrouter-phase5-web-'),
    );
    await fs.writeFile(
      path.join(staticBuildDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
      'utf8',
    );
  });

  afterAll(async () => {
    await pglite?.close();
    if (staticBuildDir) {
      await fs.rm(staticBuildDir, {recursive: true, force: true});
    }
  });

  it('verifies all Phase 5 relay protocols, pre-auth hooks, 4x4 conversions, passthrough, auto-upgrade, redirect:manual, mainstream adaptors, and Ollama/Codex/vLLM/SGLang ops', async () => {
    const clockMs = 1_756_000_000_000;
    const valkeySim = RATE_LIMIT_FIXED_WINDOW_LUA_TEST_HELPER(() => clockMs);
    const upstreamCalls: CapturedUpstreamCall[] = [];
    const passThroughObserved: string[] = [];
    let predictLongRunningHandled = false;

    const pluginHooks: RequestPluginHooks = {
      passThrough: (_req, _info, rawBytes) => {
        if (rawBytes) {
          passThroughObserved.push(
            typeof rawBytes === 'string'
              ? rawBytes
              : Buffer.from(rawBytes).toString('utf8'),
          );
        }
      },
      predictLongRunning: async (req, res) => {
        if (!predictLongRunningHandled) {
          return false;
        }
        res.status(200).json({
          name: 'operations/veo-op-123',
          done: false,
          metadata: {target: req.path},
        });
        return true;
      },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrsObj: Record<string, string> = {};
      const h = new Headers(init?.headers);
      h.forEach((v, k) => {
        hdrsObj[k.toLowerCase()] = v;
      });
      const rawBody = readInitBodyString(init?.body);
      let jsonBody: Record<string, unknown> | null = null;
      if (rawBody.trim().startsWith('{')) {
        try {
          jsonBody = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          jsonBody = null;
        }
      }
      upstreamCalls.push({
        method,
        url,
        headers: hdrsObj,
        rawBody,
        jsonBody,
        redirect: init?.redirect,
      });

      // SSRF redirect test: never follow 302 to internal target!
      if (url.startsWith('https://redirect.upstream.test')) {
        return new Response('Found', {
          status: 302,
          headers: {Location: 'http://169.254.169.254/latest/meta-data/'},
        });
      }
      if (url.startsWith('http://169.254.169.254')) {
        throw new Error('SSRF VIOLATION: 302 redirect was followed!');
      }

      // OpenAI Chat / Responses / Embeddings / AlphaSearch upstream
      if (url.startsWith('https://openai.upstream.test')) {
        if (url.endsWith('/v1/responses/compact')) {
          return new Response(
            JSON.stringify({
              id: 'resp_compact_1',
              object: 'response.compaction',
              created_at: 1_756_000_000,
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{type: 'output_text', text: 'Compacted summary'}],
                },
              ],
              usage: {input_tokens: 40, output_tokens: 10, total_tokens: 50},
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        if (url.endsWith('/v1/alpha/search')) {
          return new Response(
            JSON.stringify({
              results: [{title: 'Phase 5 Spec', url: 'https://example.com'}],
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        if (url.endsWith('/v1/embeddings')) {
          return new Response(
            JSON.stringify({
              object: 'list',
              model: 'text-embedding-3-small',
              data: [
                {object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3]},
              ],
              usage: {prompt_tokens: 6, total_tokens: 6},
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        if (url.endsWith('/v1/responses')) {
          if (jsonBody?.stream === true) {
            return makeSseResponse([
              `event: response.created\ndata: ${JSON.stringify({
                type: 'response.created',
                response: {
                  id: 'resp_sse_1',
                  model: String(jsonBody?.model ?? 'gpt-5'),
                  status: 'in_progress',
                },
              })}\n\n`,
              `event: response.output_text.delta\ndata: ${JSON.stringify({
                type: 'response.output_text.delta',
                output_index: 0,
                content_index: 0,
                delta: 'Upgraded ',
              })}\n\n`,
              `event: response.output_text.delta\ndata: ${JSON.stringify({
                type: 'response.output_text.delta',
                output_index: 0,
                content_index: 0,
                delta: 'answer!',
              })}\n\n`,
              `event: response.completed\ndata: ${JSON.stringify({
                type: 'response.completed',
                response: {
                  id: 'resp_sse_1',
                  object: 'response',
                  model: String(jsonBody?.model ?? 'gpt-5'),
                  status: 'completed',
                  output: [
                    {
                      type: 'message',
                      role: 'assistant',
                      status: 'completed',
                      content: [
                        {type: 'output_text', text: 'Upgraded answer!'},
                      ],
                    },
                  ],
                  usage: {input_tokens: 15, output_tokens: 6, total_tokens: 21},
                },
              })}\n\n`,
            ]);
          }
          return new Response(
            JSON.stringify({
              id: 'resp_sync_1',
              object: 'response',
              created_at: 1_756_000_000,
              model: String(jsonBody?.model ?? 'gpt-5'),
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [
                    {type: 'output_text', text: 'Native responses reply'},
                  ],
                },
              ],
              usage: {input_tokens: 12, output_tokens: 5, total_tokens: 17},
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }

        // `/v1/chat/completions`
        const hasTools =
          Array.isArray(jsonBody?.tools) && jsonBody.tools.length > 0;
        if (jsonBody?.stream === true) {
          return makeSseResponse([
            `data: ${JSON.stringify({
              id: 'chatcmpl-p5-sse',
              object: 'chat.completion.chunk',
              created: 1_756_000_000,
              model: String(jsonBody?.model ?? 'gpt-4o'),
              choices: [
                {
                  index: 0,
                  delta: {role: 'assistant', content: 'Cross-protocol '},
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'chatcmpl-p5-sse',
              object: 'chat.completion.chunk',
              created: 1_756_000_000,
              model: String(jsonBody?.model ?? 'gpt-4o'),
              choices: [
                {
                  index: 0,
                  delta: {content: 'SSE works!'},
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: 11,
                completion_tokens: 7,
                total_tokens: 18,
              },
            })}\n\n`,
            'data: [DONE]\n\n',
          ]);
        }

        return new Response(
          JSON.stringify({
            id: 'chatcmpl-p5-sync',
            object: 'chat.completion',
            created: 1_756_000_000,
            model: String(jsonBody?.model ?? 'gpt-4o'),
            choices: [
              {
                index: 0,
                message: hasTools
                  ? {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'call_p5_1',
                          type: 'function',
                          function: {
                            name: 'lookup_stock',
                            arguments: '{"ticker":"GOOG"}',
                          },
                        },
                      ],
                    }
                  : {
                      role: 'assistant',
                      content: 'OpenAI upstream reply',
                    },
                finish_reason: hasTools ? 'tool_calls' : 'stop',
              },
            ],
            usage: {prompt_tokens: 10, completion_tokens: 6, total_tokens: 16},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Anthropic Claude upstream (`type: 14`)
      if (url.startsWith('https://claude.upstream.test')) {
        if (jsonBody?.stream === true) {
          await new Promise((r) => setTimeout(r, 1_080));
          return makeSseResponse([
            `event: message_start\ndata: ${JSON.stringify({
              type: 'message_start',
              message: {
                id: 'msg_stream_1',
                type: 'message',
                role: 'assistant',
                model: String(jsonBody?.model ?? 'claude-sonnet-4-5'),
                content: [],
                stop_reason: null,
                usage: {input_tokens: 20, output_tokens: 1},
              },
            })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: {type: 'thinking', thinking: ''},
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: {type: 'thinking_delta', thinking: 'Step 1 reasoning'},
            })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: 'content_block_stop',
              index: 0,
            })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 1,
              content_block: {type: 'text', text: ''},
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 1,
              delta: {type: 'text_delta', text: 'Final Claude answer'},
            })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: 'content_block_stop',
              index: 1,
            })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: {stop_reason: 'end_turn'},
              usage: {output_tokens: 14},
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({type: 'message_stop'})}\n\n`,
          ]);
        }

        return new Response(
          JSON.stringify({
            id: 'msg_sync_1',
            type: 'message',
            role: 'assistant',
            model: String(jsonBody?.model ?? 'claude-sonnet-4-5'),
            content: [
              {
                type: 'thinking',
                thinking: 'Careful thought',
                signature: 'sig_abc',
              },
              {type: 'text', text: 'Claude sync response'},
            ],
            stop_reason: 'end_turn',
            usage: {input_tokens: 18, output_tokens: 12},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Google Gemini (`type: 24`) & Vertex AI (`type: 41`)
      if (
        url.startsWith('https://gemini.upstream.test') ||
        url.includes('aiplatform.googleapis.com')
      ) {
        if (url.includes(':streamGenerateContent')) {
          return makeSseResponse([
            `data: ${JSON.stringify({
              candidates: [
                {
                  index: 0,
                  content: {
                    role: 'model',
                    parts: [{text: 'Gemini streamed chunk'}],
                  },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: {
                promptTokenCount: 9,
                candidatesTokenCount: 5,
                totalTokenCount: 14,
              },
            })}\n\n`,
          ]);
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                index: 0,
                content: {
                  role: 'model',
                  parts: [{text: 'Gemini sync answer'}],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 11,
              candidatesTokenCount: 7,
              totalTokenCount: 18,
            },
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // AWS Bedrock (`type: 33`)
      if (url.includes('bedrock-runtime.us-east-1.amazonaws.com')) {
        if (url.includes('amazon.nova-pro')) {
          return new Response(
            JSON.stringify({
              output: {
                message: {
                  role: 'assistant',
                  content: [{text: 'Hello from Amazon Nova Pro'}],
                },
              },
              stopReason: 'end_turn',
              usage: {inputTokens: 13, outputTokens: 8, totalTokens: 21},
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        return new Response(
          JSON.stringify({
            id: 'msg_bedrock_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5-20250929',
            content: [{type: 'text', text: 'Hello from AWS Bedrock Claude'}],
            stop_reason: 'end_turn',
            usage: {input_tokens: 16, output_tokens: 9},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Official DeepSeek (`https://api.deepseek.com`)
      if (url.startsWith('https://api.deepseek.com')) {
        if (url.endsWith('/v1/tools/search')) {
          return new Response(
            JSON.stringify({
              results: [{title: 'DeepSeek Search Hit', snippet: 'Found'}],
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        if (url.endsWith('/v1/tools/fetch')) {
          return new Response(
            JSON.stringify({
              url: 'https://example.org',
              markdown: '# Fetched Page',
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        if (url.endsWith('/v1/responses')) {
          return new Response(
            JSON.stringify({
              id: 'resp_ds_1',
              object: 'response',
              model: 'deepseek-v4-pro',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [
                    {type: 'output_text', text: 'DeepSeek Responses OK'},
                  ],
                },
              ],
              usage: {input_tokens: 22, output_tokens: 8, total_tokens: 30},
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-ds-1',
            object: 'chat.completion',
            created: 1_756_000_000,
            model: 'deepseek-v4-pro',
            choices: [
              {
                index: 0,
                message: {role: 'assistant', content: 'DeepSeek Chat OK'},
                finish_reason: 'stop',
              },
            ],
            usage: {prompt_tokens: 12, completion_tokens: 5, total_tokens: 17},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      // Ollama (`http://ollama.local.test`)
      if (url.startsWith('http://ollama.local.test')) {
        if (url.endsWith('/api/version')) {
          return new Response(JSON.stringify({version: '0.6.4'}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          });
        }
        if (url.endsWith('/api/pull')) {
          if (jsonBody?.stream === true) {
            const enc = new TextEncoder();
            const stream = new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(
                  enc.encode(
                    '{"status":"pulling manifest"}\n{"status":"success","completed":100,"total":100}\n',
                  ),
                );
                ctrl.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: {'Content-Type': 'application/x-ndjson'},
            });
          }
          return new Response(JSON.stringify({status: 'success'}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          });
        }
        if (url.endsWith('/api/delete')) {
          return new Response(JSON.stringify({status: 'deleted'}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          });
        }
        if (url.endsWith('/api/chat')) {
          return new Response(
            JSON.stringify({
              model: 'llama3.3',
              message: {role: 'assistant', content: 'Ollama local response'},
              done: true,
              prompt_eval_count: 9,
              eval_count: 6,
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
      }

      // Codex OAuth & backend (`chatgpt.com` / `auth.openai.com`)
      if (url === 'https://auth.openai.com/oauth/token') {
        return new Response(
          JSON.stringify({
            access_token: 'codex_refreshed_access_tok',
            refresh_token: 'codex_refreshed_refresh_tok',
            expires_in: 3600,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      if (url.startsWith('https://codex.upstream.test')) {
        if (url.endsWith('/rate-limit-reset-credits/consume')) {
          return new Response(JSON.stringify({reset: true}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          });
        }
        if (url.endsWith('/wham/usage') || url.endsWith('/api/codex/usage')) {
          return new Response(
            JSON.stringify({
              plan_type: 'pro',
              rate_limit: {primary_window: {used_percent: 25}},
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        // Codex `/responses` always streams SSE upstream!
        return makeSseResponse([
          `event: response.created\ndata: ${JSON.stringify({
            type: 'response.created',
            response: {
              id: 'resp_codex_1',
              model: 'gpt-5-codex',
              status: 'in_progress',
            },
          })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            delta: 'Codex buffered stream reply',
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_codex_1',
              object: 'response',
              model: 'gpt-5-codex',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [
                    {type: 'output_text', text: 'Codex buffered stream reply'},
                  ],
                },
              ],
              usage: {input_tokens: 14, output_tokens: 5, total_tokens: 19},
            },
          })}\n\n`,
        ]);
      }

      // vLLM (`http://vllm.local.test`) & SGLang (`http://sglang.local.test`)
      if (url.startsWith('http://vllm.local.test')) {
        if (url.endsWith('/health')) {
          return new Response('OK', {status: 200});
        }
        if (url.endsWith('/version')) {
          return new Response(JSON.stringify({version: '0.8.2'}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          });
        }
        if (url.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({data: [{id: 'Qwen/Qwen3-32B'}]}),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
      }

      if (url.startsWith('http://sglang.local.test')) {
        if (url.endsWith('/health')) {
          return new Response('OK', {status: 200});
        }
        if (url.endsWith('/get_model_info')) {
          return new Response(
            JSON.stringify({model_path: 'deepseek-ai/DeepSeek-V3', tp_size: 8}),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
        if (url.endsWith('/get_server_info')) {
          return new Response(JSON.stringify({version: '0.4.5'}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          });
        }
        if (url.endsWith('/v1/rerank')) {
          // SGLang native array rerank format!
          return new Response(
            JSON.stringify([
              {index: 1, score: 0.94},
              {index: 0, score: 0.31},
            ]),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        }
      }

      // AdvancedCustom (`https://adv.upstream.test`)
      if (url.startsWith('https://adv.upstream.test')) {
        return new Response(
          JSON.stringify({
            id: 'msg_adv_1',
            type: 'message',
            role: 'assistant',
            model: 'adv-claude-model',
            content: [{type: 'text', text: 'Converted via AdvancedCustom'}],
            stop_reason: 'end_turn',
            usage: {input_tokens: 10, output_tokens: 6},
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }

      return new Response(
        JSON.stringify({error: {message: `unhandled mock url ${url}`}}),
        {
          status: 500,
          headers: {'Content-Type': 'application/json'},
        },
      );
    };

    const config = loadAppConfig({
      SESSION_SECRET: 'phase5-acceptance-session-secret',
      CRYPTO_SECRET: 'phase5-acceptance-crypto-secret',
      FRONTEND_BUILD_DIR: staticBuildDir,
      CRITICAL_RATE_LIMIT: '500',
      GLOBAL_API_RATE_LIMIT: '5000',
      PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'false',
      PING_INTERVAL_ENABLED: 'true',
      PING_INTERVAL_SECONDS: '30',
    });

    const optionCenter = new OptionCenter();
    const setupManager = new SetupManager({
      version: config.version,
      optionCenter,
      argon2Overrides: FAST_ARGON2,
    });
    await setupManager.checkSetupAtStartup(db);
    await optionCenter.loadFromDatabase(db);

    const channelCache = new ChannelCacheManager({
      db,
      valkey: valkeySim.client,
      memoryCacheEnabled: true,
      syncFrequencySeconds: 60,
      nowSeconds: () => Math.floor(clockMs / 1000),
    });
    await channelCache.initChannelCacheWithSelfHealing();

    const created = createApp({
      config,
      db,
      optionCenter,
      setupManager,
      valkeyClient: valkeySim.client,
      channelCache,
      argon2Overrides: FAST_ARGON2,
      fetchFn: mockFetch,
      nowMs: () => clockMs,
      silentAccessLogs: true,
      requestPluginHooks: pluginHooks,
    });
    const app = created.app;

    try {
      // --- 1. Pre-Auth Hooks & Error Envelopes BEFORE setup/tokens ---
      // `:countTokens` on `/v1beta/models/*` returns 404 BEFORE TokenAuth (even with no token!)
      const countTokensRes = await request(app)
        .post('/v1beta/models/gemini-2.5-pro:countTokens')
        .send({contents: [{role: 'user', parts: [{text: 'hello'}]}]});
      expect(countTokensRes.status).toBe(404);

      // `:predictLongRunning` returns 404 when unhandled, and delegates before TokenAuth when handled!
      const predict404Res = await request(app)
        .post('/v1beta/models/veo-2.0:predictLongRunning')
        .send({instances: []});
      expect(predict404Res.status).toBe(404);

      predictLongRunningHandled = true;
      const predict200Res = await request(app)
        .post('/v1beta/models/veo-2.0:predictLongRunning')
        .send({instances: []});
      expect(predict200Res.status).toBe(200);
      expect(predict200Res.body.name).toBe('operations/veo-op-123');

      // `/v1/messages` missing token returns 401 in Anthropic `{ type: 'error', error: ... }` envelope!
      const unauthMessages = await request(app)
        .post('/v1/messages')
        .send({model: 'claude-sonnet-4-5', max_tokens: 64, messages: []});
      expect(unauthMessages.status).toBe(401);
      expect(unauthMessages.body.type).toBe('error');
      expect(unauthMessages.body.error.type).toBeTruthy();

      // `/v1/messages/count_tokens` is NOT registered and returns 404 in Anthropic error envelope!
      const messagesCountTokens = await request(app)
        .post('/v1/messages/count_tokens')
        .send({});
      expect(messagesCountTokens.status).toBe(404);
      expect(messagesCountTokens.body.type).toBe('error');

      // --- 2. Setup Root Admin & Create Relay API Token ---
      const setupRes = await request(app).post('/api/setup').send({
        username: 'rootp5',
        password: 'RootPassword123!',
        confirmPassword: 'RootPassword123!',
        SelfUseModeEnabled: true,
        DemoSiteEnabled: false,
      });
      expect(setupRes.status).toBe(200);

      const loginRes = await request(app).post('/api/user/login').send({
        username: 'rootp5',
        password: 'RootPassword123!',
      });
      expect(loginRes.status).toBe(200);
      const rootBearer = `Bearer ${loginRes.body.data.access_token as string}`;

      // Give root user generous quota for all Phase 5 relay calls
      const selfRes = await request(app)
        .get('/api/user/self')
        .set('Authorization', rootBearer);
      const rootUserId = selfRes.body.data.id as number;
      await request(app)
        .post('/api/user/manage')
        .set('Authorization', rootBearer)
        .send({id: rootUserId, action: 'add_quota', quota: 500_000_000});

      const createTokRes = await request(app)
        .post('/api/token/')
        .set('Authorization', rootBearer)
        .send({
          name: 'phase5-all-access',
          remain_quota: 250_000_000,
          unlimited_quota: true,
        });
      expect(createTokRes.status).toBe(200);

      const listTokRes = await request(app)
        .get('/api/token/?p=1&page_size=10')
        .set('Authorization', rootBearer);
      const tokenId = listTokRes.body.data.items[0].id as number;
      const revealTokRes = await request(app)
        .post(`/api/token/${tokenId}/key`)
        .set('Authorization', rootBearer);
      const skToken = revealTokRes.body.data.key as string;

      // Helper to create channels cleanly via admin API
      const createChannel = async (
        channel: Record<string, unknown>,
      ): Promise<number> => {
        const res = await request(app)
          .post('/api/channel/')
          .set('Authorization', rootBearer)
          .send({mode: 'single', channel});
        expect(res.status).toBe(200);
        const search = await request(app)
          .get(
            `/api/channel/search?keyword=${encodeURIComponent(String(channel.name))}`,
          )
          .set('Authorization', rootBearer);
        return search.body.data.items[0].id as number;
      };

      // Create channels across mainstream providers
      await createChannel({
        type: ChannelType.OpenAI,
        name: 'p5-openai',
        key: 'sk-openai-up',
        base_url: 'https://openai.upstream.test',
        models: 'gpt-4o,gpt-5,text-embedding-3-small',
        group: 'default',
        priority: 10,
      });

      await createChannel({
        type: ChannelType.Anthropic,
        name: 'p5-claude',
        key: 'sk-ant-up',
        base_url: 'https://claude.upstream.test',
        models: 'claude-sonnet-4-5',
        group: 'default',
        priority: 10,
        setting: JSON.stringify({thinking_to_content: true}),
        param_override: JSON.stringify({
          operations: [
            {
              path: 'metadata.injected_by',
              mode: 'set',
              value: 'param_override',
            },
          ],
        }),
        header_override: JSON.stringify({
          'X-Channel-Custom': 'claude-override-val',
        }),
      });

      await createChannel({
        type: ChannelType.Gemini,
        name: 'p5-gemini',
        key: 'AIza-gemini-up',
        base_url: 'https://gemini.upstream.test',
        models: 'gemini-2.5-pro,gemini-2.5-pro-strict',
        model_mapping: JSON.stringify({
          'gemini-2.5-pro-strict': 'gemini-2.5-pro',
        }),
        group: 'default',
        priority: 10,
        settings: JSON.stringify({tool_loss_policy: 'allow'}),
      });

      await createChannel({
        type: ChannelType.Gemini,
        name: 'p5-gemini-strict',
        key: 'AIza-gemini-strict',
        base_url: 'https://gemini.upstream.test',
        models: 'gemini-strict-only',
        model_mapping: JSON.stringify({'gemini-strict-only': 'gemini-2.5-pro'}),
        group: 'default',
        priority: 10,
        settings: JSON.stringify({tool_loss_policy: 'strict'}),
      });

      await createChannel({
        type: ChannelType.Aws,
        name: 'p5-bedrock',
        key: 'AKIAIOSFODNN7EXAMPLE|wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY|us-east-1',
        base_url: '',
        models: 'bedrock-claude,nova-pro',
        model_mapping: JSON.stringify({'bedrock-claude': 'claude-sonnet-4-5'}),
        group: 'default',
        priority: 10,
      });

      await createChannel({
        type: ChannelType.VertexAi,
        name: 'p5-vertex',
        key: 'vertex-express-key-123',
        base_url: '',
        other: JSON.stringify({
          default: 'global',
          'gemini-2.5-flash': 'us-central1',
        }),
        models: 'gemini-2.5-flash',
        group: 'default',
        priority: 10,
        settings: JSON.stringify({vertex_key_type: 'api_key'}),
      });

      await createChannel({
        type: ChannelType.DeepSeek,
        name: 'p5-deepseek',
        key: 'sk-deepseek-up',
        base_url: 'https://api.deepseek.com',
        models: 'deepseek-v4-pro,deepseek-search,deepseek-fetch',
        group: 'default',
        priority: 10,
      });

      const ollamaId = await createChannel({
        type: ChannelType.Ollama,
        name: 'p5-ollama',
        key: '',
        base_url: 'http://ollama.local.test',
        models: 'llama3.3',
        group: 'default',
        priority: 10,
      });

      const codexId = await createChannel({
        type: ChannelType.Codex,
        name: 'p5-codex',
        key: JSON.stringify({
          access_token: 'codex_initial_tok',
          refresh_token: 'codex_refresh_tok',
          account_id: 'acc_team_42',
        }),
        base_url: 'https://codex.upstream.test',
        models: 'gpt-5-codex',
        group: 'default',
        priority: 10,
      });

      const vllmId = await createChannel({
        type: ChannelType.VLLM,
        name: 'p5-vllm',
        key: '',
        base_url: 'http://vllm.local.test',
        models: 'Qwen/Qwen3-32B',
        group: 'default',
        priority: 10,
      });

      const sglangId = await createChannel({
        type: ChannelType.SGLang,
        name: 'p5-sglang',
        key: '',
        base_url: 'http://sglang.local.test',
        models: 'bge-reranker-sglang',
        group: 'default',
        priority: 10,
      });

      await createChannel({
        type: ChannelType.AdvancedCustom,
        name: 'p5-adv-custom',
        key: 'adv-secret-key',
        base_url: 'https://adv.upstream.test',
        models: 'adv-claude-model',
        group: 'default',
        priority: 10,
        settings: JSON.stringify({
          advanced_custom: {
            advanced_routes: [
              {
                incoming_path: '/v1/chat/completions',
                upstream_path: '/custom/anthropic/messages',
                converter: 'openai_chat_completions_to_anthropic_messages',
                auth: {type: 'query', name: 'api_key', value: '{api_key}'},
              },
            ],
          },
        }),
      });

      await createChannel({
        type: ChannelType.OpenAI,
        name: 'p5-passthrough',
        key: 'sk-pass-up',
        base_url: 'https://openai.upstream.test',
        models: 'gpt-passthrough',
        group: 'default',
        priority: 10,
        setting: JSON.stringify({pass_through_body_enabled: true}),
      });

      await createChannel({
        type: ChannelType.OpenAI,
        name: 'p5-redirect',
        key: 'sk-redir-up',
        base_url: 'https://redirect.upstream.test',
        models: 'gpt-redirect',
        group: 'default',
        priority: 10,
      });

      // --- 3. Verify `/v1/models` & `/v1beta/models` Format Negotiation ---
      const anthModels = await request(app)
        .get('/v1/models')
        .set('x-api-key', skToken)
        .set('anthropic-version', '2023-06-01');
      expect(anthModels.status).toBe(200);
      expect(anthModels.body.data[0]).toHaveProperty('type', 'model');
      expect(anthModels.body.data[0]).toHaveProperty('display_name');

      const gemModels = await request(app)
        .get('/v1beta/models')
        .set('x-goog-api-key', skToken);
      expect(gemModels.status).toBe(200);
      expect(Array.isArray(gemModels.body.models)).toBe(true);
      expect(gemModels.body.models[0].name).toMatch(/^models\//);

      // --- 4. Anthropic `/v1/messages`: repeated `anthropic-beta` join + early SSE keepalive + cross-protocol ---
      await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          options: [
            {key: 'general_setting.ping_interval_enabled', value: 'true'},
            {key: 'general_setting.ping_interval_seconds', value: '1'},
          ],
        });

      const claudeStreamRes = await request(app)
        .post('/v1/messages')
        .set('x-api-key', skToken)
        .set('anthropic-version', '2023-06-01')
        .set('anthropic-beta', [
          'prompt-caching-2024-07-31',
          'token-efficient-tools-2025-02-19',
        ] as unknown as string)
        .send({
          model: 'claude-sonnet-4-5',
          max_tokens: 256,
          stream: true,
          messages: [{role: 'user', content: 'Stream with beta headers'}],
        });
      expect(claudeStreamRes.status).toBe(200);
      expect(claudeStreamRes.text).toContain(': PING');
      expect(claudeStreamRes.text).toContain('event: message_start');
      expect(claudeStreamRes.text).toContain('Final Claude answer');
      const lastClaudeCall = upstreamCalls.at(-1)!;
      expect(lastClaudeCall.headers['anthropic-beta']).toContain(
        'prompt-caching-2024-07-31',
      );
      expect(lastClaudeCall.headers['anthropic-beta']).toContain(
        'token-efficient-tools-2025-02-19',
      );
      expect(lastClaudeCall.headers['x-channel-custom']).toBe(
        'claude-override-val',
      );
      expect(
        (lastClaudeCall.jsonBody?.metadata as Record<string, unknown>)
          ?.injected_by,
      ).toBe('param_override');

      // Claude client -> OpenAI upstream (`gpt-4o`) sync tool-call conversion + SSE streaming conversion!
      const claudeToOaiSync = await request(app)
        .post('/v1/messages')
        .set('x-api-key', skToken)
        .set('anthropic-version', '2023-06-01')
        .send({
          model: 'gpt-4o',
          max_tokens: 256,
          tools: [
            {
              name: 'lookup_stock',
              description: 'Lookup stock price',
              input_schema: {
                type: 'object',
                properties: {ticker: {type: 'string'}},
              },
            },
          ],
          messages: [{role: 'user', content: 'Check GOOG'}],
        });
      expect(claudeToOaiSync.status).toBe(200);
      expect(claudeToOaiSync.body.type).toBe('message');
      expect(claudeToOaiSync.body.stop_reason).toBe('tool_use');
      expect(claudeToOaiSync.body.content[0]).toMatchObject({
        type: 'tool_use',
        name: 'lookup_stock',
        input: {ticker: 'GOOG'},
      });

      const claudeToOaiStream = await request(app)
        .post('/v1/messages')
        .set('x-api-key', skToken)
        .set('anthropic-version', '2023-06-01')
        .send({
          model: 'gpt-4o',
          max_tokens: 256,
          stream: true,
          messages: [{role: 'user', content: 'Hello stream'}],
        });
      expect(claudeToOaiStream.status).toBe(200);
      expect(claudeToOaiStream.text).toContain('event: message_start');
      expect(claudeToOaiStream.text).toContain('Cross-protocol ');
      expect(claudeToOaiStream.text).toContain('event: message_stop');

      // OpenAI client -> Claude upstream (`claude-sonnet-4-5@thinking:2048`) with `thinking_to_content: true`!
      const oaiToClaudeSync = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'claude-sonnet-4-5@thinking:2048',
          max_tokens: 4096,
          messages: [{role: 'user', content: 'Solve carefully'}],
        });
      expect(oaiToClaudeSync.status).toBe(200);
      expect(oaiToClaudeSync.body.choices[0].message.content).toContain(
        '<think>Careful thought</think>',
      );
      expect(oaiToClaudeSync.body.choices[0].message.content).toContain(
        'Claude sync response',
      );

      // --- 5. Gemini `/v1beta/models/*`, `/v1/models/*`, Cross-Protocol, and `ToolLossPolicy = strict` ---
      const geminiNativeRes = await request(app)
        .post('/v1beta/models/gemini-2.5-pro:generateContent')
        .set('x-goog-api-key', skToken)
        .send({
          contents: [{role: 'user', parts: [{text: 'Native Gemini'}]}],
        });
      expect(geminiNativeRes.status).toBe(200);
      expect(geminiNativeRes.body.candidates[0].content.parts[0].text).toBe(
        'Gemini sync answer',
      );

      const geminiV1Res = await request(app)
        .post('/v1/models/gemini-2.5-pro:streamGenerateContent?alt=sse')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          contents: [{role: 'user', parts: [{text: 'Stream v1 Gemini'}]}],
        });
      expect(geminiV1Res.status).toBe(200);
      expect(geminiV1Res.text).toContain('Gemini streamed chunk');

      // `ToolLossPolicy: strict` rejects custom freeform tool conversion into Gemini with HTTP 400!
      const strictLossRes = await request(app)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'gemini-strict-only',
          input: 'Use custom tool',
          tools: [
            {type: 'custom', name: 'sql_runner', description: 'Run raw SQL'},
          ],
        });
      expect(strictLossRes.status).toBe(400);

      // --- 6. `/v1/responses`, `/v1/responses/compact`, `/v1/alpha/search`, `/v1/engines/:model/embeddings`, `/v1/tools/{search,fetch}` ---
      const responsesSync = await request(app)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${skToken}`)
        .send({model: 'gpt-5', input: 'Hello Responses'});
      expect(responsesSync.status).toBe(200);
      expect(responsesSync.body.output[0].content[0].text).toBe(
        'Native responses reply',
      );

      const compactRes = await request(app)
        .post('/v1/responses/compact')
        .set('Authorization', `Bearer ${skToken}`)
        .send({model: 'gpt-5', input: 'Compact history'});
      expect(compactRes.status).toBe(200);
      expect(compactRes.body.object).toBe('response.compaction');

      const alphaSearchRes = await request(app)
        .post('/v1/alpha/search')
        .set('Authorization', `Bearer ${skToken}`)
        .send({model: 'gpt-5', query: 'Phase 5'});
      expect(alphaSearchRes.status).toBe(200);
      expect(alphaSearchRes.body.results[0].title).toBe('Phase 5 Spec');

      const engineEmbedRes = await request(app)
        .post('/v1/engines/text-embedding-3-small/embeddings')
        .set('Authorization', `Bearer ${skToken}`)
        .send({input: 'embed via engines route'});
      expect(engineEmbedRes.status).toBe(200);
      expect(engineEmbedRes.body.data[0].embedding).toEqual([0.1, 0.2, 0.3]);

      const dsSearchRes = await request(app)
        .post('/v1/tools/search')
        .set('Authorization', `Bearer ${skToken}`)
        .send({query: 'deepseek docs'});
      expect(dsSearchRes.status).toBe(200);
      expect(dsSearchRes.body.results[0].title).toBe('DeepSeek Search Hit');

      const dsFetchRes = await request(app)
        .post('/v1/tools/fetch')
        .set('Authorization', `Bearer ${skToken}`)
        .send({url: 'https://example.org'});
      expect(dsFetchRes.status).toBe(200);
      expect(dsFetchRes.body.markdown).toBe('# Fetched Page');

      // --- 7. Passthrough Mode, Chat -> Responses Auto-Upgrade (`ResponsesBufferedAccumulator`), and `redirect: 'manual'` ---
      const passThroughPayload = {
        model: 'gpt-passthrough@effort:high',
        service_tier: 'priority',
        inference_geo: 'us',
        messages: [{role: 'user', content: 'Keep raw body intact'}],
      };
      const passRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send(passThroughPayload);
      expect(passRes.status).toBe(200);
      expect(passThroughObserved.length).toBeGreaterThanOrEqual(1);
      const passUpstream = upstreamCalls.at(-1)!;
      // Passthrough skips `@` modifier stripping and `removeDisabledFields`!
      expect(passUpstream.jsonBody?.model).toBe('gpt-passthrough@effort:high');
      expect(passUpstream.jsonBody?.service_tier).toBe('priority');
      expect(passUpstream.jsonBody?.inference_geo).toBe('us');

      // Enable `ChatCompletionsToResponsesPolicy` for `gpt-5` and Codex -> test `ResponsesBufferedAccumulator`!
      const saveUpgradeRes = await request(app)
        .post('/api/option/')
        .set('Authorization', rootBearer)
        .send({
          key: 'global.chat_completions_to_responses_policy',
          value: JSON.stringify({
            enabled: true,
            all_channels: true,
            model_patterns: ['^gpt-5.*'],
          }),
        });
      expect(saveUpgradeRes.status).toBe(200);

      // Non-streaming `/v1/chat/completions` routed to Codex (`gpt-5-codex`), which returns SSE `response.*` frames!
      const codexUpgradedSync = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'gpt-5-codex',
          stream: false,
          messages: [{role: 'user', content: 'Buffer SSE into sync chat'}],
        });
      expect(codexUpgradedSync.status).toBe(200);
      expect(codexUpgradedSync.body.object).toBe('chat.completion');
      expect(codexUpgradedSync.body.choices[0].message.content).toBe(
        'Codex buffered stream reply',
      );
      expect(codexUpgradedSync.body.usage.total_tokens).toBe(19);

      // Upstream 302 redirect (`redirect: 'manual'`) is NOT followed!
      const redirRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'gpt-redirect',
          messages: [{role: 'user', content: 'Test SSRF redirect safety'}],
        });
      expect(redirRes.status).toBe(302);
      expect(redirRes.headers.location).toBeUndefined();
      const redirCall = upstreamCalls.find((c) =>
        c.url.startsWith('https://redirect.upstream.test'),
      );
      expect(redirCall?.redirect).toBe('manual');
      expect(
        upstreamCalls.some((c) => c.url.startsWith('http://169.254.169.254')),
      ).toBe(false);

      // --- 8. AWS Bedrock (Claude + Nova SigV4), Vertex AI, DeepSeek `finalizeResponsesRequest`, AdvancedCustom, SGLang Rerank ---
      const bedrockClaudeRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'bedrock-claude',
          messages: [{role: 'user', content: 'Hi Bedrock Claude'}],
        });
      expect(bedrockClaudeRes.status).toBe(200);
      expect(bedrockClaudeRes.body.choices[0].message.content).toBe(
        'Hello from AWS Bedrock Claude',
      );
      const bedrockCall = upstreamCalls.at(-1)!;
      expect(bedrockCall.headers.authorization).toContain('AWS4-HMAC-SHA256');
      expect(bedrockCall.url).toContain(
        'anthropic.claude-sonnet-4-5-20250929-v1%3A0/invoke',
      );

      const bedrockNovaRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'nova-pro',
          messages: [{role: 'user', content: 'Hi Nova'}],
        });
      expect(bedrockNovaRes.status).toBe(200);
      expect(bedrockNovaRes.body.choices[0].message.content).toBe(
        'Hello from Amazon Nova Pro',
      );

      const vertexRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'gemini-2.5-flash',
          messages: [{role: 'user', content: 'Hi Vertex'}],
        });
      expect(vertexRes.status).toBe(200);
      expect(vertexRes.body.choices[0].message.content).toBe(
        'Gemini sync answer',
      );
      expect(upstreamCalls.at(-1)!.url).toContain(
        'https://us-central1-aiplatform.googleapis.com/',
      );

      // DeepSeek `-thinking` suffix + `finalizeResponsesRequest` placeholder reasoning injection
      const dsRespRes = await request(app)
        .post('/v1/responses')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'deepseek-v4-pro-thinking',
          input: [
            {role: 'user', content: 'Call tool'},
            {
              type: 'function_call',
              call_id: 'call_ds_1',
              name: 'get_time',
              arguments: '{}',
            },
            {
              type: 'function_call_output',
              call_id: 'call_ds_1',
              output: '12:00',
            },
          ],
        });
      expect(dsRespRes.status).toBe(200);
      const dsUpstreamInput = upstreamCalls.at(-1)!.jsonBody?.input as Array<
        Record<string, unknown>
      >;
      expect(dsUpstreamInput[1]?.type).toBe('reasoning');

      // AdvancedCustom converter (`openai_chat_completions_to_anthropic_messages`) + query auth
      const advRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'adv-claude-model',
          messages: [{role: 'user', content: 'Via AdvancedCustom'}],
        });
      expect(advRes.status).toBe(200);
      expect(advRes.body.choices[0].message.content).toBe(
        'Converted via AdvancedCustom',
      );
      expect(upstreamCalls.at(-1)!.url).toBe(
        'https://adv.upstream.test/custom/anthropic/messages?api_key=adv-secret-key',
      );

      // SGLang `jina_rerank_to_sglang` array response normalization
      const sglangRerankRes = await request(app)
        .post('/v1/rerank')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'bge-reranker-sglang',
          query: 'best vector database',
          documents: ['doc zero', 'doc one'],
          return_documents: true,
        });
      expect(sglangRerankRes.status).toBe(200);
      expect(sglangRerankRes.body.results[0]).toEqual({
        index: 1,
        relevance_score: 0.94,
        document: {text: 'doc one'},
      });

      // Ollama native `/api/chat` relay
      const ollamaChatRes = await request(app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${skToken}`)
        .send({
          model: 'llama3.3',
          messages: [{role: 'user', content: 'Hi Ollama'}],
        });
      expect(ollamaChatRes.status).toBe(200);
      expect(ollamaChatRes.body.choices[0].message.content).toBe(
        'Ollama local response',
      );

      // --- 9. Phase 5 Console Channel Management Endpoints (Ollama, Codex, vLLM, SGLang) ---
      const ollamaVerRes = await request(app)
        .get(`/api/channel/ollama/version/${ollamaId}`)
        .set('Authorization', rootBearer);
      expect(ollamaVerRes.status).toBe(200);
      expect(ollamaVerRes.body.data.version).toBe('0.6.4');

      const ollamaPullRes = await request(app)
        .post('/api/channel/ollama/pull')
        .set('Authorization', rootBearer)
        .send({id: ollamaId, model: 'llama3.3'});
      expect(ollamaPullRes.status).toBe(200);
      expect(ollamaPullRes.body.data.status).toBe('success');

      const ollamaPullStreamRes = await request(app)
        .post('/api/channel/ollama/pull/stream')
        .set('Authorization', rootBearer)
        .send({id: ollamaId, model: 'llama3.3'});
      expect(ollamaPullStreamRes.status).toBe(200);
      expect(ollamaPullStreamRes.headers['content-type']).toContain(
        'text/event-stream',
      );
      expect(ollamaPullStreamRes.text).toContain('pulling manifest');
      expect(ollamaPullStreamRes.text).toContain('data: [DONE]');

      const ollamaDelPostRes = await request(app)
        .post('/api/channel/ollama/delete')
        .set('Authorization', rootBearer)
        .send({id: ollamaId, model: 'llama3.3'});
      expect(ollamaDelPostRes.status).toBe(200);

      const ollamaDelMethodRes = await request(app)
        .delete('/api/channel/ollama/delete')
        .set('Authorization', rootBearer)
        .send({id: ollamaId, model: 'llama3.3'});
      expect(ollamaDelMethodRes.status).toBe(200);

      const codexRefreshRes = await request(app)
        .post(`/api/channel/${codexId}/codex/refresh`)
        .set('Authorization', rootBearer)
        .send({});
      expect(codexRefreshRes.status).toBe(200);
      expect(codexRefreshRes.body.data.account_id).toBe('acc_team_42');

      const codexUsageRes = await request(app)
        .get(`/api/channel/${codexId}/codex/usage`)
        .set('Authorization', rootBearer);
      expect(codexUsageRes.status).toBe(200);
      expect(codexUsageRes.body.data.plan_type).toBe('pro');

      const codexResetRes = await request(app)
        .post(`/api/channel/${codexId}/codex/usage/reset`)
        .set('Authorization', rootBearer)
        .send({});
      expect(codexResetRes.status).toBe(200);
      expect(codexResetRes.body.data.redeemed).toBe(true);
      expect(codexResetRes.body.data.reset).toBe(true);

      const vllmStatusRes = await request(app)
        .get(`/api/channel/${vllmId}/vllm/status`)
        .set('Authorization', rootBearer);
      expect(vllmStatusRes.status).toBe(200);
      expect(vllmStatusRes.body.data.healthy).toBe(true);
      expect(vllmStatusRes.body.data.version).toBe('0.8.2');

      const sglangStatusRes = await request(app)
        .get(`/api/channel/${sglangId}/sglang/status`)
        .set('Authorization', rootBearer);
      expect(sglangStatusRes.status).toBe(200);
      expect(sglangStatusRes.body.data.healthy).toBe(true);
      expect(sglangStatusRes.body.data.server_info.version).toBe('0.4.5');
    } finally {
      created.dispose();
    }
  }, 30_000);
});
