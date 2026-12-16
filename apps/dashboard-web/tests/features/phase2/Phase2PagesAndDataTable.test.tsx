import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useLocaleStore} from '@/stores/locale';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Phase 2 frontend: URL DataTable, /keys, /channels, /models, and /models/vendors', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'adminp2',
        role: 100,
        status: 1,
      },
      accessToken: 'phase2-admin-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase2'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    useLocaleStore.getState().setLanguage('en-US');
    vi.restoreAllMocks();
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
                  model_limits_enabled: false,
                  model_limits: '',
                  allow_ips: '',
                  used_quota: 100_000,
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

  it('controls expiration and allowed models in the Chinese token form without fetching retired options', async () => {
    useLocaleStore.getState().setLanguage('zh-CN');
    const calls: string[] = [];
    const saves: unknown[] = [];
    api.defaults.adapter = async (config) => {
      calls.push(config.url ?? '');
      if (config.url === '/api/token/' && config.method === 'post') {
        saves.push(JSON.parse(config.data));
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {
          success: true,
          data:
            config.url === '/api/user/models'
              ? ['test-model']
              : {items: [], total: 0},
        },
      };
    };
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/keys'],
    });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('button', {name: '创建 API 令牌'}));
    const never = await screen.findByRole('switch', {name: '永不过期'});
    const restrict = screen.getByRole('switch', {name: '限制可用模型'});
    expect(never).toBeChecked();
    expect(restrict).not.toBeChecked();
    expect(screen.queryByLabelText(/过期时间/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/允许使用的模型/)).not.toBeInTheDocument();
    expect(screen.queryByText('无限额度')).not.toBeInTheDocument();
    expect(screen.queryByText('绑定分组')).not.toBeInTheDocument();
    expect(calls).not.toContain('/api/user/self/groups');
    expect(calls).not.toContain('/api/token/auto_groups');

    fireEvent.change(screen.getByLabelText(/令牌名称/), {
      target: {value: 'test-key'},
    });
    fireEvent.click(screen.getByText('永不过期'));
    fireEvent.click(screen.getByText('限制可用模型'));
    expect(never).not.toBeChecked();
    expect(restrict).toBeChecked();
    const expiration = screen.getByLabelText(/过期时间/);
    const models = screen.getByLabelText(/允许使用的模型/);
    const save = screen.getByRole('button', {name: '保存'});
    fireEvent.click(save);
    expect(saves).toHaveLength(0);
    const date = '2034-07-15T16:45:26';
    fireEvent.change(expiration, {target: {value: date}});
    fireEvent.change(models, {target: {value: ' ,，'}});
    fireEvent.click(save);
    expect(saves).toHaveLength(0);
    fireEvent.change(models, {target: {value: 'example，example'}});
    fireEvent.click(await screen.findByRole('button', {name: '+ test-model'}));
    fireEvent.click(save);
    await waitFor(() =>
      expect(saves).toEqual([
        expect.objectContaining({
          name: 'test-key',
          expired_time: Date.parse(date) / 1000,
          model_limits_enabled: true,
          model_limits: 'example,test-model',
        }),
      ]),
    );
  });

  it('renders /channels, /models, and /models/vendors with mobile card structure and admin actions', async () => {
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
                  matched_models: ['gpt-4o'],
                  matched_count: 1,
                  has_metadata: true,
                  configured_channel_count: 1,
                  square_state: 'visible',
                  token_pricing: {
                    kind: 'tokens',
                    cache_write_mode: 'none',
                    rates: {input: 2.5, output: 10, cached_input: 1.25},
                  },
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

    expect(document.querySelector('a[href="/models"]')).not.toBeNull();
    expect(
      document.querySelector('a[href="/pricing"],a[href="/rankings"]'),
    ).toBeNull();
    await router.navigate('/models/metadata');
    expect(router.state.location.pathname).toBe('/models');
    expect((await screen.findAllByText('gpt-4o')).length).toBeGreaterThan(0);

    const manager = screen.getByRole('region', {name: 'Model Management'});
    const card = within(manager).getByRole('article', {name: 'gpt-4o'});
    expect(within(manager).getAllByRole('article')).toHaveLength(1);
    expect(card).toHaveTextContent('Flagship multimodal model');
    expect(card).toHaveTextContent('Exact match');
    expect(card).toHaveTextContent('1 channel');
    expect(card).toHaveTextContent('Vision');
    expect(within(card).getByRole('link', {name: 'gpt-4o'})).toHaveAttribute(
      'href',
      '/models/detail/gpt-4o',
    );
    const pricing = within(card).getByRole('table', {name: 'Pricing'});
    expect(
      within(pricing).getByRole('row', {name: 'Pricing Per 1M tokens'}),
    ).toBeInTheDocument();
    expect(pricing).not.toHaveTextContent('Flat rate');
    expect(pricing).not.toHaveTextContent('write');
    expect(pricing).not.toHaveTextContent('Long context');
    for (const [metric, value] of [
      ['Input', '$2.50'],
      ['Output', '$10.00'],
      ['Cached input', '$1.25'],
    ]) {
      const row = within(pricing)
        .getByRole('rowheader', {name: metric})
        .closest('tr');
      expect(row).toHaveTextContent(value);
    }
    fireEvent.click(within(card).getByRole('checkbox'));
    expect(
      within(manager).getByRole('checkbox', {name: 'Select page'}),
    ).toBeChecked();
    expect(
      within(manager).getByRole('button', {name: 'Delete Selected'}),
    ).toBeInTheDocument();
    fireEvent.click(
      within(manager).getByRole('button', {name: 'Clear selection'}),
    );
    expect(within(card).getByRole('checkbox')).not.toBeChecked();
    expect(
      within(card).getByRole('button', {name: 'Delete'}),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {name: 'Model Management'}),
    ).toBeInTheDocument();

    expect(
      screen.getByRole('link', {name: 'Available models'}),
    ).toHaveAttribute('href', '/models?view=available');

    act(() => useLocaleStore.getState().setLanguage('zh-CN'));
    const chinesePricing = within(card).getByRole('table', {name: '模型定价'});
    expect(
      within(chinesePricing).getByRole('row', {name: '模型定价 每百万 Token'}),
    ).toBeInTheDocument();
    expect(within(chinesePricing).getByText('$2.50')).toBeInTheDocument();
    expect(chinesePricing).not.toHaveTextContent('US$');
    act(() => useLocaleStore.getState().setLanguage('en-US'));

    // Navigate to `/models/vendors`
    await router.navigate('/models/vendors');
    expect(
      (await screen.findAllByText('Official OpenAI models')).length,
    ).toBeGreaterThan(0);
  });
});
