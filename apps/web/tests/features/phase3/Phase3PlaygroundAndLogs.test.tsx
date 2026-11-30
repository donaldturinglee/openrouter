import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Phase 3 frontend: /playground multi-turn SSE streaming and /usage-logs/common viewer', () => {
  const originalAdapter = api.defaults.adapter;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    markSetupVerifiedComplete(true);
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'adminp3',
        role: 100,
        status: 1,
        group: 'default',
      },
      accessToken: 'phase3-admin-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase3'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('streams multi-turn SSE completions and reasoning in /playground via POST /pg/chat/completions', async () => {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      if (url === '/api/user/self/groups') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              default: {ratio: 1, desc: 'Default'},
              auto: {ratio: 'auto', desc: 'Auto'},
            },
          },
        };
      }
      if (url.startsWith('/api/user/models')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: ['gpt-4o', 'o3-mini'],
          },
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {success: true, data: {}},
      };
    };

    const pgBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_input, init) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<
        string,
        unknown
      >;
      pgBodies.push(parsedBody);

      const sseChunks = [
        'data: {"id":"c1","object":"chat.completion.chunk","created":1755000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"reasoning_content":"Step 1: think."},"finish_reason":null}]}\n\n',
        'data: {"id":"c1","object":"chat.completion.chunk","created":1755000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"Streamed playground answer!"},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"c1","object":"chat.completion.chunk","created":1755000000,"model":"gpt-4o","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":6,"total_tokens":16}}\n\n',
        'data: [DONE]\n\n',
      ];
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const frame of sseChunks) {
            ctrl.enqueue(encoder.encode(frame));
          }
          ctrl.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {'Content-Type': 'text/event-stream'},
      });
    });

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/playground'],
    });
    render(<RouterProvider router={router} />);

    const promptArea = await screen.findByLabelText('Message Prompt');
    fireEvent.change(promptArea, {target: {value: 'Explain gateway failover'}});
    fireEvent.click(screen.getByRole('button', {name: 'Send'}));

    await waitFor(() => {
      expect(
        screen.getAllByText('Streamed playground answer!').length,
      ).toBeGreaterThan(0);
    });
    expect(screen.getByText('Step 1: think.')).toBeInTheDocument();
    expect(pgBodies).toHaveLength(1);
    expect(pgBodies[0]?.model).toBe('gpt-4o');
    expect(pgBodies[0]?.stream).toBe(true);
  });

  it('renders /usage-logs/common with TTFT, tokens, retry chain, stats bar, and role-scoped switching', async () => {
    const requestedUrls: string[] = [];
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      requestedUrls.push(url);

      if (
        url.startsWith('/api/log/stat') ||
        url.startsWith('/api/log/self/stat')
      ) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {quota: 250_000, rpm: 12, tpm: 3400},
          },
        };
      }

      if (url.startsWith('/api/log')) {
        const isSelf = url.startsWith('/api/log/self');
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              page: 1,
              page_size: 20,
              total: 1,
              items: [
                {
                  id: 77,
                  user_id: 1,
                  created_at: 1755000100,
                  type: 2,
                  content: '',
                  username: 'adminp3',
                  token_name: 'prod-sdk',
                  model_name: 'gpt-4o',
                  quota: 250_000,
                  prompt_tokens: 120,
                  completion_tokens: 80,
                  use_time: 2,
                  is_stream: true,
                  channel: 2,
                  channel_name: isSelf ? '' : 'Backup-OpenAI',
                  token_id: 5,
                  group: 'default',
                  ip: '',
                  request_id: 'req_phase3_log_77',
                  upstream_request_id: 'up_phase3_77',
                  other: isSelf
                    ? '{"frt":350,"request_path":"/v1/chat/completions","cache_tokens":20}'
                    : '{"frt":350,"request_path":"/v1/chat/completions","cache_tokens":20,"admin_info":{"use_channel":["1","2"]}}',
                },
              ],
            },
          },
        };
      }

      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {success: true, data: {}},
      };
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/usage-logs'],
    });
    render(<RouterProvider router={router} />);

    // Verify `/usage-logs` alias redirected to `/usage-logs/common` and rendered row + TTFT + retry chain
    expect((await screen.findAllByText('prod-sdk')).length).toBeGreaterThan(0);
    expect(router.state.location.pathname).toBe('/usage-logs/common');
    expect(screen.getAllByText('TTFT: 0.35s').length).toBeGreaterThan(0);
    expect(screen.getAllByText('1 → 2').length).toBeGreaterThan(0);
    expect(screen.getByText('3,400')).toBeInTheDocument();

    // Open Details modal
    const detailsButtons = screen.getAllByRole('button', {name: 'Details'});
    fireEvent.click(detailsButtons[0]!);
    expect(await screen.findByText('req_phase3_log_77')).toBeInTheDocument();
    expect(screen.getByText('up_phase3_77')).toBeInTheDocument();

    // Switch to `My Logs` scope and confirm `/api/log/self` is queried
    fireEvent.click(screen.getByRole('button', {name: 'My Logs'}));
    await waitFor(() => {
      expect(requestedUrls.some((u) => u.startsWith('/api/log/self?'))).toBe(
        true,
      );
    });
  });
});
