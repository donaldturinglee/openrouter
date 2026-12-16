import {render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Profile and retired pages', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    window.localStorage.clear();
    clearAuthentication(false, 'idle');
    useSystemConfigStore.getState().applyStatusPayload({
      display_in_currency: true,
      quota_display_type: 'USD',
      quota_per_unit: 500_000,
      usd_exchange_rate: 7.3,
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('loads the profile without wallet links or check-in requests', async () => {
    const user = {
      id: 7,
      username: 'quota_user',
      display_name: 'Quota User',
      role: 1,
      status: 1,
      used_quota: 500_000,
      request_count: 12,
    };
    useAuthStore.getState().setSessionBundle({
      user,
      accessToken: 'mock-jwt-p7',
      session: {sid: 'sid-p7'},
    });
    const requests: string[] = [];
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      requests.push(config.url ?? '');
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {
          success: true,
          data: config.url === '/api/user/self' ? user : null,
        },
      };
    };
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/profile'],
    });
    const view = render(<RouterProvider router={router} />);
    expect(
      await screen.findByRole('heading', {name: 'Profile', level: 1}),
    ).toBeInTheDocument();
    await waitFor(() => expect(requests).toContain('/api/user/self'));
    expect(screen.getByText('Used Quota')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(
      screen.queryByRole('link', {name: 'Wallet'}),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('checkin-calendar-card'),
    ).not.toBeInTheDocument();
    expect(requests).not.toContain('/api/user/checkin');
    view.unmount();
  });

  it('hides retired admin links and rejects old page URLs', async () => {
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootadmin',
        role: 100,
        status: 1,
      },
      accessToken: 'mock-root-jwt',
      session: {sid: 'sid-root'},
    });

    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {success: true, data: null},
      };
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/profile'],
    });
    const view = render(<RouterProvider router={router} />);

    expect(
      await screen.findByRole('heading', {name: 'Profile', level: 1}),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', {name: 'Wallet'}),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', {name: 'Subscriptions'}),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', {name: 'Redemption Codes'}),
    ).not.toBeInTheDocument();

    for (const path of ['/wallet', '/redemption-codes', '/subscriptions']) {
      await router.navigate(path);
      expect(await screen.findByTestId('not-found')).toBeInTheDocument();
    }
    view.unmount();
  });
});
