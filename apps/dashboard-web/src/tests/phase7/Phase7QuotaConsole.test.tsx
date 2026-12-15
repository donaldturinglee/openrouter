import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Wallet and check-in', () => {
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

  it('shows wallet usage without a plan selector and supports daily check-in', async () => {
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 7,
        username: 'quota_user',
        display_name: 'Quota User',
        role: 1,
        status: 1,
        quota: 2_500_000,
        used_quota: 500_000,
        request_count: 12,
      },
      accessToken: 'mock-jwt-p7',
      session: {sid: 'sid-p7'},
    });

    let requestCount = 12;
    const requests: string[] = [];
    const posted: Array<{url: string; body: unknown}> = [];

    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      requests.push(url);
      const method = (config.method ?? 'get').toLowerCase();

      if (method === 'post') {
        const body =
          typeof config.data === 'string'
            ? (JSON.parse(config.data) as unknown)
            : config.data;
        posted.push({url, body});

        if (url === '/api/user/checkin') {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
            data: {
              success: true,
              data: {checkin_date: '2026-05-06', quota_awarded: 5000},
            },
          };
        }
      }

      if (url === '/api/user/self') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              ...useAuthStore.getState().user,
              request_count: requestCount,
            },
          },
        };
      }
      if (url === '/api/user/checkin') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              enabled: true,
              min_quota: 1000,
              max_quota: 10000,
              today: '2026-05-06',
              checked_in_today: false,
              today_quota: 0,
              total_checkins: 2,
              records: [
                {
                  id: 1,
                  checkinDate: '2026-05-04',
                  quotaAwarded: 3000,
                  createdAt: 1,
                },
                {
                  id: 2,
                  checkinDate: '2026-05-05',
                  quotaAwarded: 4000,
                  createdAt: 2,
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
        data: {success: true, data: null},
      };
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/wallet'],
    });
    const view = render(<RouterProvider router={router} />);

    expect(
      await screen.findByRole('heading', {name: 'Wallet'}),
    ).toBeInTheDocument();
    expect(await screen.findByText('12')).toBeInTheDocument();
    expect(screen.getByText('Wallet Balance')).toBeInTheDocument();
    expect(screen.getByText('Historical Usage')).toBeInTheDocument();
    expect(screen.getByRole('link', {name: 'API Usage Logs'})).toHaveAttribute(
      'href',
      '/usage-logs/common',
    );
    expect(
      screen.queryByLabelText('Deduction Preference'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Active Subscriptions')).not.toBeInTheDocument();
    expect(screen.queryByText('Referral Rewards')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', {name: 'Transfer'}),
    ).not.toBeInTheDocument();

    expect(
      screen.queryByRole('button', {name: 'Redeem'}),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText('32-character hexadecimal key'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', {name: 'Create Top-Up Order'}),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Payment Gateway')).not.toBeInTheDocument();
    expect(
      requests.some(
        (url) =>
          url.startsWith('/api/user/topup') ||
          url.startsWith('/api/subscription/'),
      ),
    ).toBe(false);
    // Navigate to `/profile` and verify CheckinCalendarCard renders & triggers check-in
    await router.navigate('/profile');
    await waitFor(() => {
      expect(screen.getByTestId('checkin-calendar-card')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', {name: 'Check In Now'}));
    await waitFor(() => {
      expect(posted.some((p) => p.url === '/api/user/checkin')).toBe(true);
    });

    requestCount = 13;
    await router.navigate('/wallet');
    expect(await screen.findByText('13')).toBeInTheDocument();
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
      initialEntries: ['/wallet'],
    });
    const view = render(<RouterProvider router={router} />);

    expect(
      await screen.findByRole('heading', {name: 'Wallet'}),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', {name: 'Subscriptions'}),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', {name: 'Redemption Codes'}),
    ).not.toBeInTheDocument();

    for (const path of ['/redemption-codes', '/subscriptions']) {
      await router.navigate(path);
      expect(await screen.findByTestId('not-found')).toBeInTheDocument();
    }
    view.unmount();
  });
});
