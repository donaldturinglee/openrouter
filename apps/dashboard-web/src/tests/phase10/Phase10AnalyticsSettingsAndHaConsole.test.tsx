import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  SETTINGS_CATEGORIES,
  SYSTEM_SETTINGS_SECTIONS,
} from '@/features/system-settings/settingsRegistry';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {api} from '@/utilities/http';

describe('Phase 10 Console: /system-settings/* dirty-field diff & leave guard, role-isolated Sankey /dashboard/flow, /rankings, /pricing/:modelId sparklines, and /system-info cluster convergence', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootadmin',
        role: 100,
        status: 1,
      },
      accessToken: 'root-jwt-phase10',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-root-p10'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
  });

  it('registers all 36 sections across 8 categories and submits ONLY dirty fields with an unsaved-changes leave guard', async () => {
    expect(SETTINGS_CATEGORIES.length).toBe(8);
    expect(SYSTEM_SETTINGS_SECTIONS.length).toBe(36);
    expect(
      SYSTEM_SETTINGS_SECTIONS.some(
        ({section}) => section === 'payment' || section === 'group-pricing',
      ),
    ).toBe(false);

    const expectedCounts: Record<string, number> = {
      site: 4,
      auth: 5,
      billing: 4,
      models: 4,
      'request-policies': 2,
      security: 3,
      content: 7,
      operations: 7,
    };
    for (const [cat, count] of Object.entries(expectedCounts)) {
      expect(
        SYSTEM_SETTINGS_SECTIONS.filter((s) => s.category === cat).length,
      ).toBe(count);
    }
    const pricing = SYSTEM_SETTINGS_SECTIONS.find(
      (s) => s.category === 'billing' && s.section === 'model-pricing',
    );
    expect(pricing?.fields).toContainEqual(
      expect.objectContaining({
        optionKey: 'task_pricing_setting.vertex_resolution_4k_ratio',
        kind: 'json',
      }),
    );

    const postedPayloads: Array<{
      options: Array<{key: string; value: string}>;
    }> = [];
    const optionState: Record<string, string> = {
      'performance_setting.monitor_enabled': 'true',
      'performance_setting.monitor_cpu_threshold': '90',
      'performance_setting.monitor_memory_threshold': '90',
      'performance_setting.monitor_disk_threshold': '95',
      'performance_setting.disk_cache_enabled': 'false',
      'perf_metrics_setting.enabled': 'true',
      'perf_metrics_setting.bucket_time': 'hour',
      'perf_metrics_setting.flush_interval': '5',
    };

    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toUpperCase();

      if (url.startsWith('/api/option/') && method === 'GET') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: Object.entries(optionState).map(([key, value]) => ({
              key,
              value,
            })),
          },
        };
      }

      if (url.startsWith('/api/option/') && method === 'POST') {
        const body = (
          typeof config.data === 'string'
            ? JSON.parse(config.data)
            : config.data
        ) as {
          options: Array<{key: string; value: string}>;
        };
        postedPayloads.push(body);
        for (const item of body.options) {
          optionState[item.key] = item.value;
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, message: ''},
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
      initialEntries: ['/system-settings/operations/performance'],
    });
    render(<RouterProvider router={router} />);

    await screen.findByTestId(
      'drill-in-operations-performance',
      {},
      {timeout: 5_000},
    );

    // Modify ONLY `CPU Overload Threshold (%)` from 90 -> 85
    const cpuInput = screen.getByLabelText('CPU Overload Threshold (%)');
    fireEvent.change(cpuInput, {target: {value: '85'}});

    expect(screen.getByTestId('dirty-fields-badge').textContent).toContain('1');

    // Attempt navigation while dirty -> triggers unsaved leave guard!
    fireEvent.click(screen.getByText(/All Settings Categories/i));
    expect(screen.getByTestId('unsaved-leave-guard')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Stay'));

    // Save -> ONLY the 1 modified field is sent in `POST /api/option/`!
    fireEvent.click(screen.getByTestId('save-dirty-settings-btn'));
    await waitFor(() => {
      expect(postedPayloads.length).toBe(1);
    });
    expect(postedPayloads[0]!.options).toEqual([
      {key: 'performance_setting.monitor_cpu_threshold', value: '85'},
    ]);
  });

  it('renders role-isolated Traffic Sankey (/dashboard/flow), single-instance runtime health (/system-info), and model detail (/pricing/gpt-4o)', async () => {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      if (url.startsWith('/api/data/sankey')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              layers: ['user', 'token', 'model', 'channel'],
              nodes: [
                {id: 'user:1', label: 'rootadmin', layer: 'user'},
                {id: 'token:1:10:prod', label: 'prod', layer: 'token'},
                {id: 'model:gpt-4o', label: 'gpt-4o', layer: 'model'},
                {id: 'channel:1', label: 'OpenAI-Primary', layer: 'channel'},
              ],
              links: [
                {
                  source: 'model:gpt-4o',
                  target: 'channel:1',
                  quota: 500000,
                  count: 42,
                  tokens: 18000,
                },
              ],
            },
          },
        };
      }
      if (url.startsWith('/api/performance/stats')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              sample: {cpuPercent: 18, memoryPercent: 42, diskPercent: 31},
              tripped: false,
              process_memory: {rss_bytes: 67108864, heap_used_bytes: 33554432},
              uptime_seconds: 3600,
            },
          },
        };
      }
      if (url.startsWith('/api/perf-metrics')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              buckets: [],
              sparklines: {
                'gpt-4o': {
                  model_name: 'gpt-4o',
                  bucket_timestamps: [1750000000, 1750003600],
                  ttft_ms: [110, 95],
                  tps: [78.4, 82.1],
                  latency_ms: [420, 390],
                  availability_pct: [99.9, 100],
                  success_rate_pct: [99.9, 100],
                },
              },
            },
          },
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {success: true, data: {items: [], total: 0}},
      };
    };

    const flowRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/dashboard/flow'],
    });
    const {unmount: unmountFlow} = render(
      <RouterProvider router={flowRouter} />,
    );
    expect(
      await screen.findByTestId('dashboard-flow-page'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('sankey-node-token:1:10:prod'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('sankey-node-model:gpt-4o')).toBeInTheDocument();
    unmountFlow();

    const sysRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/system-info'],
    });
    const {unmount: unmountSys} = render(<RouterProvider router={sysRouter} />);
    expect(await screen.findByTestId('system-info-page')).toBeInTheDocument();
    expect(document.querySelector('a[href="/models/deployments"]')).toBeNull();
    const healthCard = await screen.findByTestId(
      'system-runtime-health-card',
      {},
      {timeout: 5000},
    );
    expect(healthCard.textContent).toContain('18%');
    expect(screen.getByTestId('overload-guard-badge').textContent).toContain(
      'Healthy',
    );
    unmountSys();

    const removedRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/models/deployments'],
    });
    const {unmount: unmountRemoved} = render(
      <RouterProvider router={removedRouter} />,
    );
    expect(await screen.findByTestId('not-found')).toBeInTheDocument();
    unmountRemoved();

    const detailRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/pricing/gpt-4o'],
    });
    render(<RouterProvider router={detailRouter} />);
    expect(
      await screen.findByTestId('pricing-model-detail-page'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('model-detail-code-sample').textContent,
    ).toContain('gpt-4o');
  });
});
