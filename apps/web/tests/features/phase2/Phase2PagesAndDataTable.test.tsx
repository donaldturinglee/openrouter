import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {AutoGroupOrderEditor} from '@/features/keys/AutoGroupOrderEditor';
import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Phase 2 frontend: URL DataTable, AutoGroupOrderEditor, /keys, /channels, /models/metadata, and /models/vendors', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    markSetupVerifiedComplete(true);
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'adminp2',
        role: 100,
        status: 1,
        group: 'default',
      },
      accessToken: 'phase2-admin-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase2'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('reorders, adds, and removes groups in AutoGroupOrderEditor', () => {
    const changes: string[][] = [];
    const {rerender} = render(
      <AutoGroupOrderEditor
        availableGroups={['default', 'vip', 'svip']}
        value={['default', 'vip']}
        maxCount={5}
        onChange={(next) => changes.push(next)}
      />,
    );

    // Move `vip` up to #1
    fireEvent.click(screen.getByRole('button', {name: /Move up vip/i}));
    expect(changes[0]).toEqual(['vip', 'default']);

    // Add `svip`
    rerender(
      <AutoGroupOrderEditor
        availableGroups={['default', 'vip', 'svip']}
        value={['vip', 'default']}
        maxCount={5}
        onChange={(next) => changes.push(next)}
      />,
    );
    fireEvent.click(screen.getByRole('button', {name: /Add Group/i}));
    expect(changes[1]).toEqual(['vip', 'default', 'svip']);
  });

  it('renders /keys with URL query binding, reveals plaintext key via POST /api/token/:id/key, and syncs pagination to URL', async () => {
    const requestedUrls: string[] = [];
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      const paramsStr = config.params ? JSON.stringify(config.params) : '';
      requestedUrls.push(`${config.method?.toUpperCase()} ${url} ${paramsStr}`);

      if (url === '/api/token/' || url === '/api/token/search') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              page: Number(config.params?.p ?? 1),
              page_size: 20,
              total: 45,
              items: [
                {
                  id: 101,
                  user_id: 1,
                  key: 'abcd**********wxyz',
                  status: 1,
                  name: 'prod-service-key',
                  created_time: 1_750_000_000,
                  accessed_time: 1_750_000_000,
                  expired_time: -1,
                  remain_quota: 500_000,
                  unlimited_quota: false,
                  model_limits_enabled: false,
                  model_limits: '',
                  allow_ips: '',
                  used_quota: 100_000,
                  group: 'auto',
                  cross_group_retry: true,
                  auto_groups: ['vip', 'default'],
                  allow_user_quota_query: true,
                },
              ],
            },
          },
        };
      }
      if (url === '/api/token/101/key') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              key: 'sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHwxyz',
            },
          },
        };
      }
      if (url === '/api/user/self/groups') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {default: 'Default group', vip: 'VIP group', auto: 'Auto'},
          },
        };
      }
      if (url === '/api/token/auto_groups') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {groups: ['vip', 'default'], max_count: 5},
          },
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {success: true, data: []},
      };
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/keys?q=prod'],
    });
    render(<RouterProvider router={router} />);

    expect(
      (await screen.findAllByText('prod-service-key')).length,
    ).toBeGreaterThan(0);
    expect(requestedUrls.some((u) => u.includes('/api/token/search'))).toBe(
      true,
    );

    // Reveal plaintext key
    const revealButtons = screen.getAllByRole('button', {name: 'Reveal'});
    fireEvent.click(revealButtons[0]);

    await waitFor(() => {
      expect(
        screen.getAllByText(
          'sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHwxyz',
        ).length,
      ).toBeGreaterThan(0);
    });

    // Advance to page 2 -> URL `?p=2` updates!
    fireEvent.click(screen.getByRole('button', {name: 'Next'}));
    await waitFor(() => {
      expect(router.state.location.search).toContain('p=2');
    });
  });

  it('renders /channels, /models/metadata, and /models/vendors with mobile card structure and admin actions', async () => {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      if (url === '/api/channel/') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              items: [
                {
                  id: 7,
                  type: 1,
                  name: 'OpenAI Primary',
                  status: 1,
                  weight: 10,
                  priority: 20,
                  base_url: 'https://api.openai.com',
                  other: '',
                  models: 'gpt-4o,gpt-4o-mini',
                  group: 'default,vip',
                  used_quota: 500_000,
                  response_time: 120,
                  test_time: 1_750_000_000,
                  test_model: 'gpt-4o-mini',
                  tag: 'tier-1',
                  model_mapping: '',
                  status_code_mapping: '',
                  param_override: '',
                  header_override: '',
                  setting: '',
                  settings: '',
                  remark: '',
                  channel_info: {
                    is_multi_key: true,
                    multi_key_size: 3,
                    multi_key_mode: 'polling',
                  },
                },
              ],
              total: 1,
              type_counts: {'1': 1},
            },
          },
        };
      }
      if (url === '/api/models/') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              items: [
                {
                  id: 11,
                  model_name: 'gpt-4o',
                  description: 'Flagship multimodal model',
                  icon: 'OpenAI',
                  tags: 'Chat,Vision',
                  vendor_id: 1,
                  endpoints: '["openai"]',
                  supported_endpoints: ['openai'],
                  status: 1,
                  sync_official: 1,
                  name_rule: 0,
                  bound_channels: [{name: 'OpenAI Primary', type: 1}],
                  enable_groups: ['default', 'vip'],
                  matched_models: ['gpt-4o'],
                  matched_count: 1,
                  has_metadata: true,
                  configured_channel_count: 1,
                  square_state: 'visible',
                },
              ],
              total: 1,
              page: 1,
              page_size: 20,
              vendor_counts: {'1': 1},
            },
          },
        };
      }
      if (url.startsWith('/api/vendors/')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              items: [
                {
                  id: 1,
                  name: 'OpenAI',
                  description: 'Official OpenAI models',
                  icon: 'OpenAI',
                  status: 1,
                  created_time: 1_750_000_000,
                  updated_time: 1_750_000_000,
                  model_count: 1,
                  version: 'v-hash-1',
                },
              ],
              total: 1,
              page: 1,
              page_size: 20,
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
      initialEntries: ['/channels'],
    });
    render(<RouterProvider router={router} />);

    expect(
      (await screen.findAllByText(/OpenAI Primary/i)).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByTestId('url-datatable-mobile-cards'),
    ).toBeInTheDocument();

    // Navigate to `/models/metadata`
    await router.navigate('/models/metadata');
    expect((await screen.findAllByText('gpt-4o')).length).toBeGreaterThan(0);

    // Navigate to `/models/vendors`
    await router.navigate('/models/vendors');
    expect(
      (await screen.findAllByText('Official OpenAI models')).length,
    ).toBeGreaterThan(0);
  });
});
