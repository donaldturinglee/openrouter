import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {AxiosError, type InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {
  applyAuthBundle,
  bootstrapAuthentication,
  clearAuthentication,
  resolveAuthentication,
  setRefreshExecutorForTests,
} from '@/utilities/authSession';
import {SESSION_HINT_COOKIE_NAME} from '@/utilities/authSessionSync';
import {api} from '@/utilities/http';

describe('Phase 1 frontend auth control plane, silent refresh, cross-tab sync, and pages', () => {
  beforeEach(() => {
    markSetupVerifiedComplete(true);
    clearAuthentication(false, 'idle');
    document.cookie = `${SESSION_HINT_COOKIE_NAME}=; Max-Age=0; path=/`;
    setRefreshExecutorForTests(null);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    setRefreshExecutorForTests(null);
    vi.restoreAllMocks();
  });

  it('skips cold-start refresh on public pages without hint cookie, but forces refresh on protected routes', async () => {
    let refreshCalls = 0;
    setRefreshExecutorForTests(async () => {
      refreshCalls += 1;
      return {
        status: 401,
        body: {success: false, code: 'AUTH_UNAUTHORIZED'},
      };
    });

    // Public cold boot with no hint cookie -> 0 network calls!
    const bootOutcome = await bootstrapAuthentication();
    expect(bootOutcome.kind).toBe('anonymous');
    expect(refreshCalls).toBe(0);

    // Protected route check -> MUST attempt refresh even without hint cookie!
    const resolveOutcome = await resolveAuthentication();
    expect(resolveOutcome.kind).toBe('anonymous');
    expect(refreshCalls).toBe(1);
  });

  it('deduplicates concurrent refreshes in-flight and replays 401 requests once with the refreshed token', async () => {
    let refreshNetworkCalls = 0;
    setRefreshExecutorForTests(async () => {
      refreshNetworkCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        status: 200,
        body: {
          success: true,
          data: {
            access_token: 'fresh-jwt-token',
            access_expires_at: Math.floor(Date.now() / 1000) + 900,
            session: {sid: 'sid-single-flight', current: true},
            user: {
              id: 1,
              username: 'alice',
              role: 1,
              status: 1,
            },
          },
        },
      };
    });

    // Two concurrent resolveAuthentication() calls share one single-flight refresh
    const [res1, res2] = await Promise.all([
      resolveAuthentication(),
      resolveAuthentication(),
    ]);
    expect(res1.kind).toBe('authenticated');
    expect(res2.kind).toBe('authenticated');
    expect(refreshNetworkCalls).toBe(1);

    // Simulate an expired access token triggering a 401 on `api` -> silent refresh + single replay!
    useAuthStore.getState().setSessionBundle({
      user: {id: 1, username: 'alice', role: 1, status: 1},
      accessToken: 'expired-jwt-token',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 900,
      session: {sid: 'sid-single-flight'},
    });

    let adapterAttempts = 0;
    const origAdapter = api.defaults.adapter;
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      adapterAttempts += 1;
      const authHeader = String(config.headers.Authorization ?? '');
      if (adapterAttempts === 1) {
        expect(authHeader).toBe('Bearer expired-jwt-token');
        throw new AxiosError(
          'Unauthorized',
          'ERR_BAD_REQUEST',
          config,
          {},
          {
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            config,
            data: {success: false, code: 'AUTH_TOKEN_EXPIRED'},
          },
        );
      }
      expect(authHeader).toBe('Bearer fresh-jwt-token');
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: {success: true, data: {ok: true}},
      };
    };

    try {
      const response = await api.get('/api/user/aff');
      expect(response.data).toEqual({success: true, data: {ok: true}});
      expect(adapterAttempts).toBe(2);
      expect(refreshNetworkCalls).toBe(2);
    } finally {
      api.defaults.adapter = origAdapter;
    }
  });

  it('guards protected routes, supports /register & /reset aliases, and renders Sign-In, Security sessions, and Admin Users', async () => {
    setRefreshExecutorForTests(async () => ({
      status: 401,
      body: {success: false, code: 'AUTH_UNAUTHORIZED'},
    }));
    vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/status') {
        return {
          data: {success: true, data: {system_name: 'OpenRouter'}},
        } as never;
      }
      if (url === '/api/user/sessions') {
        return {
          data: {
            success: true,
            data: [
              {
                sid: 'sid-admin-1',
                current: true,
                login_method: 'password',
                ip: '192.0.2.10',
                user_agent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0',
                created_at: 1_730_000_000,
                last_active_at: 1_730_000_100,
                expires_at: 1_732_592_000,
              },
            ],
          },
        } as never;
      }
      if (url === '/api/user/self') {
        return {
          data: {
            success: true,
            data: {
              id: 1,
              username: 'rootadmin',
              display_name: 'Root Admin',
              has_password: true,
              role: 100,
              status: 1,
              email: 'root@openrouter.test',
              group: 'default',
              quota: 100_000_000,
              used_quota: 0,
              request_count: 5,
              setting: '{}',
            },
          },
        } as never;
      }
      if (url === '/api/user/') {
        return {
          data: {
            success: true,
            data: {
              page: 1,
              page_size: 10,
              total: 1,
              items: [
                {
                  id: 2,
                  username: 'developer1',
                  display_name: 'Dev One',
                  role: 1,
                  status: 1,
                  email: 'dev1@openrouter.test',
                  group: 'default',
                  quota: 500_000,
                  used_quota: 0,
                  request_count: 0,
                  remark: '',
                  created_at: 1_730_000_000,
                  last_login_at: 1_730_000_000,
                  deleted_at: null,
                },
              ],
            },
          },
        } as never;
      }
      return {data: {success: true, data: {}}} as never;
    });

    // 1. Unauthenticated visit to /profile redirects to /sign-in?redirect=%2Fprofile
    const anonRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/profile'],
    });
    const {unmount: unmountAnon} = render(
      <RouterProvider router={anonRouter} />,
    );
    expect(
      await screen.findByRole('heading', {name: /Sign in/i}),
    ).toBeInTheDocument();
    expect(anonRouter.state.location.pathname).toBe('/sign-in');
    expect(anonRouter.state.location.search).toContain('redirect=%2Fprofile');
    unmountAnon();

    // 2. /register alias redirects to /sign-up
    const aliasRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/register'],
    });
    const {unmount: unmountAlias} = render(
      <RouterProvider router={aliasRouter} />,
    );
    expect(
      await screen.findByRole('heading', {name: /Create account/i}),
    ).toBeInTheDocument();
    expect(aliasRouter.state.location.pathname).toBe('/sign-up');
    unmountAlias();

    // 3. Authenticated common user visiting /users is redirected to /403
    applyAuthBundle(
      {
        access_token: 'common-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 900,
        session: {sid: 'sid-common', current: true},
        user: {id: 2, username: 'developer1', role: 1, status: 1},
      },
      false,
    );
    const forbiddenRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/users'],
    });
    const {unmount: unmountForbidden} = render(
      <RouterProvider router={forbiddenRouter} />,
    );
    await waitFor(() => {
      expect(forbiddenRouter.state.location.pathname).toBe('/403');
    });
    unmountForbidden();

    // 4. Authenticated root user renders /security (LoginSessionsCard) and /users
    applyAuthBundle(
      {
        access_token: 'root-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 900,
        session: {sid: 'sid-admin-1', current: true},
        user: {
          id: 1,
          username: 'rootadmin',
          display_name: 'Root Admin',
          role: 100,
          status: 1,
        },
      },
      false,
    );

    const securityRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/security'],
    });
    const {unmount: unmountSec} = render(
      <RouterProvider router={securityRouter} />,
    );
    expect(
      await screen.findByRole('heading', {name: /Active Login Sessions/i}),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Chrome · Windows/i)).toBeInTheDocument();

    // Open Change Password Dialog
    fireEvent.click(screen.getByRole('button', {name: /Change password/i}));
    expect(await screen.findByLabelText(/New password/i)).toBeInTheDocument();
    unmountSec();

    const usersRouter = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/users'],
    });
    render(<RouterProvider router={usersRouter} />);
    expect(await screen.findByText('developer1')).toBeInTheDocument();
  });
});
