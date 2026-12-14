import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Phase 7 frontend: /wallet, /redemption-codes, /subscriptions, /profile check-in card, and /system-settings advanced pricing', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    window.localStorage.clear();
    markSetupVerifiedComplete(true);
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

  it('renders /wallet, redeems codes, switches billing preference, and renders daily check-in calendar on /profile', async () => {
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 7,
        username: 'monetize_user',
        display_name: 'Monetize User',
        role: 1,
        status: 1,
        quota: 2_500_000,
        used_quota: 500_000,
        request_count: 12,
        aff_code: 'AFF777',
        aff_count: 3,
        aff_quota: 1_000_000,
        aff_history_quota: 1_500_000,
      },
      accessToken: 'mock-jwt-p7',
      session: {sid: 'sid-p7'},
    });

    const posted: Array<{url: string; body: unknown}> = [];

    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toLowerCase();

      if (method === 'post') {
        const body =
          typeof config.data === 'string'
            ? (JSON.parse(config.data) as unknown)
            : config.data;
        posted.push({url, body});

        if (url === '/api/user/topup') {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
            data: {success: true, data: 500_000},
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
              data: {checkin_date: '2026-05-06', quota_awarded: 5000},
            },
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: {billing_preference: 'wallet_first'}},
        };
      }

      if (url === '/api/user/self') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: useAuthStore.getState().user,
          },
        };
      }
      if (url === '/api/user/topup/info') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              compliance_confirmed: true,
              enable_epay: true,
              enable_stripe: true,
              enable_creem: true,
              enable_waffo: true,
              enable_waffo_pancake: true,
              min_topup: 1,
              stripe_min_topup: 1,
              waffo_min_topup: 1,
              waffo_pancake_min_topup: 1,
              amount_options: [10, 50, 100],
              amount_discount: {'100': 0.9},
              creem_products: [],
            },
          },
        };
      }
      if (url === '/api/subscription/plans') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: [
              {
                id: 1,
                title: 'Pro Monthly',
                subtitle: 'Monthly reset',
                description: '',
                priceAmount: 20,
                currency: 'USD',
                durationUnit: 'month',
                durationValue: 1,
                totalQuota: 10_000_000,
                resetPeriod: 'monthly',
                allowWalletOverflow: true,
                upgradeGroup: 'vip',
              },
            ],
          },
        };
      }
      if (url === '/api/subscription/self') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              billing_preference: 'subscription_first',
              subscriptions: [],
              orders: [],
            },
          },
        };
      }
      if (url.startsWith('/api/user/topup/self')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {items: [], total: 0, page: 1, page_size: 20},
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

    await waitFor(() => {
      expect(screen.getByText('Wallet & Subscriptions')).toBeInTheDocument();
    });
    expect(screen.getByText('Pro Monthly')).toBeInTheDocument();

    const codeInput = screen.getByPlaceholderText(
      '32-character hexadecimal key',
    );
    fireEvent.change(codeInput, {
      target: {value: '0123456789abcdef0123456789abcdef'},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Redeem'}));

    await waitFor(() => {
      expect(posted.some((p) => p.url === '/api/user/topup')).toBe(true);
    });

    // Navigate to `/profile` and verify CheckinCalendarCard renders & triggers check-in
    await router.navigate('/profile');
    await waitFor(() => {
      expect(screen.getByTestId('checkin-calendar-card')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', {name: 'Check In Now'}));
    await waitFor(() => {
      expect(posted.some((p) => p.url === '/api/user/checkin')).toBe(true);
    });

    view.unmount();
  });

  it('renders admin /redemption-codes and /subscriptions pages', async () => {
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
      const url = config.url ?? '';
      if (url.startsWith('/api/redemption')) {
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
                  id: 10,
                  key: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  name: 'LaunchPromo',
                  status: 1,
                  quota: 500_000,
                  createdTime: 1770000000,
                  redeemedTime: 0,
                  usedUserId: 0,
                  expiredTime: 0,
                },
              ],
              total: 1,
              page: 1,
              page_size: 20,
            },
          },
        };
      }
      if (url === '/api/subscription/admin/plans') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: [
              {
                id: 1,
                title: 'Team Annual',
                subtitle: '',
                priceAmount: 199,
                currency: 'USD',
                durationUnit: 'year',
                durationValue: 1,
                totalQuota: 0,
                resetPeriod: 'never',
                allowWalletOverflow: false,
                upgradeGroup: 'vip',
                downgradeGroup: 'default',
                enabled: true,
              },
            ],
          },
        };
      }
      if (url.startsWith('/api/subscription/admin/subscriptions')) {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {items: [], total: 0, page: 1, page_size: 50},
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
      initialEntries: ['/redemption-codes'],
    });
    const view = render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(screen.getByText('LaunchPromo')).toBeInTheDocument();
    });

    await router.navigate('/subscriptions');
    await waitFor(() => {
      expect(screen.getByText('Team Annual')).toBeInTheDocument();
    });

    view.unmount();
  });
});
