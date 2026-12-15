import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Console navigation and usage logs', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    window.localStorage.clear();
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'adminp3',
        role: 100,
        status: 1,
      },
      accessToken: 'phase3-admin-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase3'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
  });

  it('keeps the API keys shortcut and removes the Playground links from the overview', async () => {
    api.defaults.adapter = async (config) => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
      data: {success: true, data: null},
    });

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/overview'],
    });
    const {container} = render(<RouterProvider router={router} />);

    const overview = await screen.findByTestId('dashboard-overview-page');
    expect(router.state.location.pathname).toBe('/overview');
    expect(
      within(overview).getByRole('link', {name: 'Overview'}),
    ).toHaveAttribute('href', '/overview');
    expect(
      container.querySelector(
        'a[href="/dashboard"], a[href="/dashboard/overview"]',
      ),
    ).toBeNull();
    expect(
      within(overview).getByRole('link', {name: 'API Keys'}),
    ).toHaveAttribute('href', '/keys');
    expect(container.querySelector('a[href^="/playground"]')).toBeNull();
  });

  it.each([
    ['/signin', ''],
    ['/dashboard', '?range=week'],
    ['/dashboard/overview', '?range=week'],
  ])(
    'directs authenticated visits to %s to the overview',
    async (path, search) => {
      const router = createMemoryRouter(buildRoutes(), {
        initialEntries: [path + search],
      });
      try {
        await waitFor(() =>
          expect(router.state.location.pathname).toBe('/overview'),
        );
        expect(router.state.location.search).toBe(search);
      } finally {
        router.dispose();
      }
    },
  );

  it('shows the not-found page for old Playground links', async () => {
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/playground?model=test'],
    });
    render(<RouterProvider router={router} />);

    expect(await screen.findByTestId('not-found')).toBeInTheDocument();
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
