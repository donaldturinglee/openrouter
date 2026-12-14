import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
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

describe('Phase 8 frontend: /security PAT + 2FA + Passkey, /users RBAC PermissionMatrix, and /usage-logs/audit', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    markSetupVerifiedComplete(true);
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootp8',
        role: 100,
        status: 1,
        email: 'root@openrouter.test',
        group: 'default',
      },
      accessToken: 'phase8-root-jwt',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-phase8'},
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('renders /security with 2FA, Passkey, and creates a scoped nap_ PAT via PermissionMatrix', async () => {
    const pats: Array<{
      id: number;
      name: string;
      token_hint: string;
      scopes: string[];
      expires_at: number;
      last_used_at: number;
      last_used_ip: string;
      created_at: number;
    }> = [];

    api.defaults.adapter = async (config) => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toUpperCase();

      if (url === '/api/status') {
        return jsonOk(config, {system_name: 'OpenRouter', setup: true});
      }
      if (url === '/api/user/self') {
        return jsonOk(config, {
          id: 1,
          username: 'rootp8',
          role: 100,
          status: 1,
          email: 'root@openrouter.test',
          has_password: true,
        });
      }
      if (url === '/api/user/sessions') {
        return jsonOk(config, [
          {
            sid: 'sid-phase8',
            current: true,
            login_method: 'password',
            ip: '127.0.0.1',
            user_agent: 'Vitest',
            created_at: 1_750_000_000,
            last_active_at: 1_750_000_000,
            expires_at: 1_752_592_000,
          },
        ]);
      }
      if (url === '/api/user/2fa/status') {
        return jsonOk(config, {
          enabled: true,
          enabled_at: 1_750_000_000,
          unused_backup_codes: 4,
        });
      }
      if (url === '/api/user/passkey') {
        return jsonOk(config, {enrolled: false, credential: null});
      }
      if (url === '/api/user/oauth/bindings') {
        return jsonOk(config, {
          builtin: {
            email: 'root@openrouter.test',
            github_id: '',
            discord_id: '',
            oidc_id: '',
            linux_do_id: '',
            telegram_id: '',
            wechat_id: '',
          },
          custom_providers: [],
        });
      }
      if (url === '/api/user/access_tokens/catalog') {
        return jsonOk(config, {
          groups: [
            {
              group: 'self',
              resources: [
                {
                  resource: 'profile',
                  label: 'User Profile & Preferences',
                  source: 'static',
                  actions: ['read', 'write'],
                },
              ],
            },
            {
              group: 'admin',
              resources: [
                {
                  resource: 'channel',
                  label: 'Upstream Channels',
                  source: 'authz',
                  actions: ['read', 'write'],
                },
              ],
            },
          ],
        });
      }
      if (url === '/api/user/access_tokens' && method === 'GET') {
        return jsonOk(config, pats);
      }
      if (url === '/api/user/access_tokens' && method === 'POST') {
        const body = JSON.parse(String(config.data ?? '{}')) as {
          name: string;
          scopes: string[];
          expires_at: number;
        };
        const item = {
          id: 10,
          name: body.name,
          token_hint: '9zAB',
          scopes: body.scopes,
          expires_at: body.expires_at,
          last_used_at: 0,
          last_used_ip: '',
          created_at: 1_750_000_100,
        };
        pats.push(item);
        return jsonOk(config, {
          token: 'nap_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabc9zAB',
          item,
        });
      }
      return jsonOk(config, null);
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/security'],
    });
    render(<RouterProvider router={router} />);

    expect(
      await screen.findByText(/Personal Access Tokens \(PAT\)/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('open-create-pat-btn'));
    expect(
      await screen.findByTestId('permission-matrix-pat'),
    ).toBeInTheDocument();

    const nameInput = screen.getByPlaceholderText('CI / Automation Token');
    fireEvent.change(nameInput, {target: {value: 'Deploy Bot'}});

    const channelReadCheckbox = screen.getByLabelText('channel:read');
    fireEvent.click(channelReadCheckbox);

    fireEvent.click(screen.getByTestId('submit-pat-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('minted-pat-value')).toHaveTextContent(
        'nap_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabc9zAB',
      );
    });
    expect(await screen.findByText('Deploy Bot')).toBeInTheDocument();
  });

  it('edits admin Casbin RBAC overrides in /users via PermissionMatrix and renders /usage-logs/audit', async () => {
    let savedOverrides: unknown[] = [];

    api.defaults.adapter = async (config) => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toUpperCase();

      if (url === '/api/status') {
        return jsonOk(config, {system_name: 'OpenRouter', setup: true});
      }
      if (url === '/api/user/' || url === '/api/user') {
        return jsonOk(config, {
          page: 1,
          page_size: 10,
          total: 1,
          items: [
            {
              id: 2,
              username: 'opsadmin',
              display_name: 'Ops Admin',
              role: 10,
              status: 1,
              email: 'ops@openrouter.test',
              group: 'default',
              quota: 0,
              used_quota: 0,
              request_count: 0,
              remark: '',
              created_at: 1_750_000_000,
              last_login_at: 1_750_000_000,
              deleted_at: null,
            },
          ],
        });
      }
      if (url === '/api/authz/catalog') {
        return jsonOk(config, [
          {
            resource: 'audit',
            label: 'Global Security & Operation Audit Logs',
            actions: [
              {
                action: 'read',
                scope: 'audit:read',
                default_admin_granted: false,
                root_only: false,
              },
            ],
          },
        ]);
      }
      if (url === '/api/user/2/permissions' && method === 'GET') {
        return jsonOk(config, {
          user_id: 2,
          role: 10,
          overrides: [],
          effective_permissions: {'audit:read': false},
        });
      }
      if (url === '/api/user/2/permissions' && method === 'POST') {
        const body = JSON.parse(String(config.data ?? '{}')) as {
          overrides: unknown[];
        };
        savedOverrides = body.overrides;
        return jsonOk(config, {overrides: savedOverrides});
      }
      if (url === '/api/audit') {
        return jsonOk(config, {
          page: 1,
          page_size: 20,
          total: 1,
          items: [
            {
              id: 77,
              created_at: 1_750_000_200,
              category: 'security',
              action: 'authz.user_permissions.updated',
              actor_user_id: 1,
              actor_username: 'rootp8',
              target_type: 'user_rbac',
              target_id: '2',
              auth_method: 'session',
              access_token_id: 0,
              status: 'success',
              status_code: 200,
              ip: '127.0.0.1',
              user_agent: 'Vitest',
              request_id: 'req-77',
              method: 'POST',
              path: '/api/user/2/permissions',
              metadata: {
                overrides: [
                  {resource: 'audit', action: 'read', effect: 'allow'},
                ],
              },
            },
          ],
        });
      }
      return jsonOk(config, null);
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/users'],
    });
    render(<RouterProvider router={router} />);

    const permBtn = await screen.findByTestId('permissions-btn-2');
    fireEvent.click(permBtn);

    expect(
      await screen.findByTestId('permission-matrix-rbac'),
    ).toBeInTheDocument();
    const select = screen.getByLabelText('rbac-audit:read');
    fireEvent.change(select, {target: {value: 'allow'}});
    fireEvent.click(screen.getByTestId('save-user-permissions-btn'));

    await waitFor(() => {
      expect(savedOverrides).toEqual([
        {resource: 'audit', action: 'read', effect: 'allow'},
      ]);
    });

    await router.navigate('/usage-logs/audit');
    expect(
      await screen.findByText('authz.user_permissions.updated'),
    ).toBeInTheDocument();
  });
});
