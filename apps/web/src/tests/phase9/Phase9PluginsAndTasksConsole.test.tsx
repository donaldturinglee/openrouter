import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {AxiosError, type InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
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

describe('Phase 9 frontend: /task-plugins, /request-processing, /usage-logs/task, and /usage-logs/drawing', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    markSetupVerifiedComplete(true);
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootp9',
        role: 100,
        status: 1,
        email: 'root@openrouter.test',
        group: 'default',
      },
      accessToken: 'phase9-root-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase9'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('renders /task-plugins with installed drivers, cascading warning dialog, and interactive PluginSandbox', async () => {
    let sandboxCalls = 0;

    api.defaults.adapter = async (config) => {
      const method = (config.method ?? 'get').toLowerCase();
      const url = config.url ?? '';

      if (method === 'get' && url === '/api/plugin/task') {
        return jsonOk(config, [
          {
            key: 'sora',
            version: '1.0.0',
            name: 'OpenAI Sora Video Driver',
            author: 'openrouter',
            description: 'Sora video driver',
            origin: 'factory',
            isFactory: true,
            hasDbOverride: false,
            enabled: true,
            active: true,
            hasIcon: false,
            meta: {models: ['sora-2']},
          },
        ]);
      }

      if (method === 'post' && url === '/api/plugin/task/sora/disable') {
        const body = JSON.parse(String(config.data ?? '{}')) as {
          force?: boolean;
        };
        if (!body.force) {
          throw new AxiosError(
            'Conflict',
            '409',
            config,
            {},
            {
              data: {
                success: false,
                code: 'PLUGIN_REFERENCED_BY_CHANNELS',
                message: 'Plugin "sora" is bound to channel(s) [2]',
              },
              status: 409,
              statusText: 'Conflict',
              headers: {},
              config,
            },
          );
        }
        return jsonOk(config, {enabled: false});
      }

      if (method === 'post' && url === '/api/plugin/task/sandbox') {
        sandboxCalls += 1;
        return jsonOk(config, {
          meta: {key: 'acme_demo-driver', version: '1.0.0'},
          hooks: ['submit'],
          output: {action: 'generate', usageFacts: {duration: 6}},
          logs: ['Submitting demo task'],
          fetch_calls: 0,
        });
      }

      return jsonOk(config, null);
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/task-plugins'],
    });
    render(<RouterProvider router={router} />);

    expect(
      await screen.findByText('OpenAI Sora Video Driver'),
    ).toBeInTheDocument();

    // Trigger cascading dependency warning on Disable
    fireEvent.click(screen.getByRole('button', {name: /^Disable$/i}));
    expect(
      await screen.findByText(/bound to channel\(s\) \[2\]/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: /Force Proceed/i}));

    // Switch to PluginSandbox tab & execute
    fireEvent.click(screen.getByRole('button', {name: /PluginSandbox/i}));
    expect(
      await screen.findByTestId('plugin-sandbox-panel'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {name: /Run in Sandbox/i}));

    await waitFor(() => {
      expect(sandboxCalls).toBe(1);
    });
    expect(await screen.findByTestId('sandbox-output-json')).toHaveTextContent(
      'acme_demo-driver',
    );
  });

  it('configures /request-processing with DryRun and previews artifacts in /usage-logs/task and /usage-logs/drawing', async () => {
    let savedPipelineCount = 0;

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
        savedPipelineCount = body.instances.length;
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

    const rpRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/request-processing'],
    });
    const {unmount: unmountRp} = render(<RouterProvider router={rpRouter} />);

    expect(
      await screen.findByTestId('request-processing-page'),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', {name: /Add Instance to Pipeline/i}),
    );
    await waitFor(() => {
      expect(savedPipelineCount).toBe(1);
    });

    fireEvent.click(screen.getByRole('button', {name: /Execute DryRun/i}));
    expect(await screen.findByTestId('dryrun-output-json')).toHaveTextContent(
      '[MASKED]',
    );
    unmountRp();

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
