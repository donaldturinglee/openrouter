import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useLocaleStore} from '@/stores/locale';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

function jsonOk(config: InternalAxiosRequestConfig, data: unknown) {
  return {
    data: {success: true, message: '', data},
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  };
}

describe('Rules, task logs and drawing logs', () => {
  const originalAdapter = api.defaults.adapter;
  const originalLanguage = useLocaleStore.getState().language;

  beforeEach(() => {
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootp9',
        role: 100,
        status: 1,
        email: 'root@openrouter.test',
      },
      accessToken: 'phase9-root-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase9'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    useLocaleStore.getState().setLanguage(originalLanguage);
    vi.restoreAllMocks();
  });

  it.each(['/task-plugins', '/oauth/plugin/example/callback'])(
    'shows a 404 for retired route %s',
    async (path) => {
      const router = createMemoryRouter(buildRoutes(), {
        initialEntries: [path],
      });
      render(<RouterProvider router={router} />);
      expect(await screen.findByTestId('not-found')).toBeInTheDocument();
    },
  );

  it('redirects old links to /rules and uses the Chinese name in the sidebar and heading', async () => {
    useLocaleStore.getState().setLanguage('zh-CN');
    api.defaults.adapter = async (config) => jsonOk(config, null);
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/request-processing?stage=ingress'],
    });
    render(<RouterProvider router={router} />);

    expect(
      await screen.findByRole('heading', {level: 1, name: '规则管理'}),
    ).toBeInTheDocument();
    expect(router.state.location).toMatchObject({
      pathname: '/rules',
      search: '?stage=ingress',
    });
    expect(screen.getByRole('link', {name: '规则管理'})).toHaveAttribute(
      'href',
      '/rules',
    );
  });

  it.each(['/rules', '/request-processing'])(
    'keeps %s restricted to root users',
    async (path) => {
      useAuthStore.getState().updateUser({role: 10});
      const router = createMemoryRouter(buildRoutes(), {
        initialEntries: [path],
      });
      try {
        await waitFor(() =>
          expect(router.state.location.pathname).toBe('/403'),
        );
      } finally {
        router.dispose();
      }
    },
  );

  it('configures /rules with DryRun and previews artifacts in /usage-logs/task and /usage-logs/drawing', async () => {
    let savedRules: unknown[] = [];

    api.defaults.adapter = async (config) => {
      const method = (config.method ?? 'get').toLowerCase();
      const url = config.url ?? '';

      if (method === 'get' && url === '/api/request_plugin') {
        return jsonOk(config, {
          catalog: [
            {
              key: 'request-filter',
              name: 'Sensitive Keyword & Regex Filter',
              version: '1.0.0',
              description: 'Aho-Corasick filter',
              stages: ['ingress', 'reply'],
              configSchema: {
                keywords: {
                  type: 'array',
                  default: [],
                  description: 'Keywords',
                },
                regexes: {
                  type: 'array',
                  default: [],
                  description: 'Patterns',
                },
                action: {
                  type: 'string',
                  default: 'mask',
                  description: 'Action',
                },
              },
            },
          ],
          instances: [],
        });
      }

      if (method === 'post' && url === '/api/request_plugin') {
        const body = JSON.parse(String(config.data ?? '{}')) as {
          instances: unknown[];
        };
        savedRules = body.instances;
        return jsonOk(config, {instances: body.instances});
      }

      if (method === 'post' && url === '/api/request_plugin/dry_run') {
        return jsonOk(config, {
          accepted: true,
          patched_body: {
            model: 'gpt-4o',
            messages: [{role: 'user', content: '[MASKED]'}],
          },
          traces: [],
        });
      }

      if (method === 'get' && url === '/api/task/self') {
        return jsonOk(config, {
          items: [
            {
              task_id: 'video_abc123',
              platform: 'sora',
              action: 'generate',
              model: 'sora-2',
              status: 'SUCCESS',
              progress: '100%',
              quota: 250000,
              submit_time: 1750000000,
              fail_reason: '',
            },
          ],
          total: 1,
        });
      }

      if (method === 'get' && url === '/api/task/video_abc123/artifacts') {
        return jsonOk(config, [
          {
            key: 'main_mp4',
            mimeType: 'video/mp4',
            filename: 'demo.mp4',
            signed_content_url:
              '/v1/tasks/video_abc123/artifacts/main_mp4/content?access=1999999999.sig',
          },
        ]);
      }

      if (method === 'get' && url === '/api/mj/self') {
        return jsonOk(config, {
          items: [
            {
              id: 'mj_998877',
              action: 'IMAGINE',
              prompt: 'futuristic library',
              status: 'SUCCESS',
              progress: '100%',
              mode: 'turbo',
              imageUrl: 'https://cdn.mj.test/998877.png',
              quota: 50000,
            },
          ],
          total: 1,
        });
      }

      return jsonOk(config, null);
    };

    const rulesRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/rules'],
    });
    const {unmount: unmountRules} = render(
      <RouterProvider router={rulesRouter} />,
    );

    expect(
      await screen.findByRole('heading', {level: 1, name: 'Rules'}),
    ).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole('button', {name: 'Add Keyword filter'}),
    );
    fireEvent.change(await screen.findByLabelText('Regular expressions'), {
      target: {value: '[0-9]{3,5}'},
    });
    fireEvent.change(screen.getByLabelText('Rule scope'), {
      target: {value: 'channel'},
    });
    fireEvent.change(screen.getByLabelText(/Channel IDs/), {
      target: {value: '3, 8'},
    });
    expect(savedRules).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', {name: 'Save'}));
    await waitFor(() => {
      expect(savedRules).toMatchObject([
        {
          pluginKey: 'request-filter',
          scope: 'channel',
          channelIds: [3, 8],
          config: {regexes: ['[0-9]{3,5}']},
        },
      ]);
    });

    expect(await screen.findByText('Channel 3, 8')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: 'Test rules'}));
    const sample = await screen.findByLabelText('Sample Request JSON');
    fireEvent.change(sample, {target: {value: '{'}});
    fireEvent.click(screen.getByRole('button', {name: 'Run test'}));
    expect(screen.getByText('Enter a valid JSON object.')).toBeInTheDocument();
    fireEvent.change(sample, {target: {value: '{"input":"test 1234"}'}});
    fireEvent.click(screen.getByRole('button', {name: 'Run test'}));
    expect(await screen.findByTestId('dryrun-output-json')).toHaveTextContent(
      '[MASKED]',
    );
    unmountRules();

    // Render `/usage-logs/task` and open signed artifact preview
    const taskRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/usage-logs/task'],
    });
    const {unmount: unmountTasks} = render(
      <RouterProvider router={taskRouter} />,
    );
    expect(await screen.findByText('video_abc123')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: /Preview Artifacts/i}));
    expect(await screen.findByText(/demo\.mp4/i)).toBeInTheDocument();
    unmountTasks();

    // Render `/usage-logs/drawing`
    const mjRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/usage-logs/drawing'],
    });
    render(<RouterProvider router={mjRouter} />);
    expect(await screen.findByText('futuristic library')).toBeInTheDocument();
  });
});
