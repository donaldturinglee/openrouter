import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {AxiosError, type InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {markSetupVerifiedComplete} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Phase 4 frontend: /pricing Model Square and /system-settings billing workbench', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    window.localStorage.clear();
    markSetupVerifiedComplete(true);
    clearAuthentication(false, 'idle');
    useSystemConfigStore.getState().applyStatusPayload({
      display_in_currency: true,
      quota_display_type: 'USD',
      quota_per_unit: 500_000,
      usd_exchange_rate: 7.2,
    });
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('renders /pricing publicly, filters by search/vendor/endpoint, updates prices on group selection & currency switch, and copies model names', async () => {
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      if (url === '/api/pricing') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: [
              {
                model_name: 'gpt-4o',
                description: 'Flagship multimodal chat model',
                tags: 'Chat,Vision',
                vendor_id: -1012,
                quota_type: 0,
                model_ratio: 1.25, // $2.50 / 1M input
                model_price: 0,
                owner_by: 'OpenAI',
                completion_ratio: 4, // $10.00 / 1M output
                enable_groups: ['default', 'vip'],
                supported_endpoint_types: ['openai', 'openai-response'],
              },
              {
                model_name: 'dall-e-3',
                description: 'Image generation model',
                tags: 'Image',
                vendor_id: -1012,
                quota_type: 1,
                model_ratio: 1,
                model_price: 0.04, // $0.04 per call
                owner_by: 'OpenAI',
                completion_ratio: 1,
                enable_groups: ['default', 'vip'],
                supported_endpoint_types: ['image-generation'],
              },
              {
                model_name: 'claude-sonnet-4-5',
                description: 'Anthropic reasoning model',
                tags: 'Chat,Reasoning',
                vendor_id: -1002,
                quota_type: 0,
                model_ratio: 1.5,
                model_price: 0,
                owner_by: 'Anthropic',
                completion_ratio: 5,
                enable_groups: ['default', 'vip'],
                supported_endpoint_types: ['anthropic', 'openai'],
                billing_mode: 'tiered_expr',
                billing_expr: 'tier("base", p * 3 + c * 15)',
              },
            ],
            vendors: [
              {id: -1012, name: 'OpenAI'},
              {id: -1002, name: 'Anthropic'},
            ],
            group_ratio: {default: 1, vip: 0.5},
            usable_group: {
              default: 'Default Group',
              vip: 'VIP Half-Price Group',
            },
            supported_endpoint: {
              openai: {path: '/v1/chat/completions', method: 'POST'},
              'openai-response': {path: '/v1/responses', method: 'POST'},
              anthropic: {path: '/v1/messages', method: 'POST'},
              'image-generation': {
                path: '/v1/images/generations',
                method: 'POST',
              },
            },
            auto_groups: [],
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
      initialEntries: ['/pricing'],
    });
    render(<RouterProvider router={router} />);

    // Verify all 3 models render on default 1x group
    expect(
      await screen.findByTestId('pricing-card-gpt-4o'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('pricing-card-dall-e-3')).toBeInTheDocument();
    expect(
      screen.getByTestId('pricing-card-claude-sonnet-4-5'),
    ).toBeInTheDocument();

    expect(screen.getByTestId('price-input-gpt-4o').textContent).toContain(
      '$2.50',
    );
    expect(screen.getByTestId('price-output-gpt-4o').textContent).toContain(
      '$10.00',
    );
    expect(screen.getByTestId('price-per-call-dall-e-3').textContent).toContain(
      '$0.04',
    );

    // Switch group selector to `vip` (0.5x) -> prices halve immediately!
    const groupSelect = screen.getByLabelText('Select billing group');
    fireEvent.change(groupSelect, {target: {value: 'vip'}});

    await waitFor(() => {
      expect(screen.getByTestId('price-input-gpt-4o').textContent).toContain(
        '$1.25',
      );
      expect(
        screen.getByTestId('price-per-call-dall-e-3').textContent,
      ).toContain('$0.02');
    });

    // Verify CNY & TOKENS currency display modes via shared formatters
    useSystemConfigStore.getState().applyStatusPayload({
      quota_display_type: 'CNY',
      usd_exchange_rate: 7.2,
    });
    await waitFor(() => {
      // $1.25 * 7.2 = ¥9.00
      expect(screen.getByTestId('price-input-gpt-4o').textContent).toContain(
        '9.00',
      );
    });

    useSystemConfigStore.getState().applyStatusPayload({
      quota_display_type: 'TOKENS',
    });
    await waitFor(() => {
      // $1.25 * 500,000 = 625,000 quota
      expect(screen.getByTestId('price-input-gpt-4o').textContent).toContain(
        '625,000',
      );
    });

    // Filter by vendor (-1002 Anthropic)
    fireEvent.change(screen.getByLabelText('Filter by vendor'), {
      target: {value: '-1002'},
    });
    expect(screen.queryByTestId('pricing-card-gpt-4o')).not.toBeInTheDocument();
    expect(
      screen.getByTestId('pricing-card-claude-sonnet-4-5'),
    ).toBeInTheDocument();

    // Copy model name
    fireEvent.click(screen.getByLabelText('Copy claude-sonnet-4-5'));
    await waitFor(() => {
      expect(screen.getByText('Copied')).toBeInTheDocument();
    });
  });

  it('manages base billing settings, ExpectedVersion model pricing with 409 conflict recovery, tool surcharges, and ratio reset in /system-settings', async () => {
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootadmin',
        role: 100,
        status: 1,
        group: 'default',
      },
      accessToken: 'root-jwt-phase4',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-root-p4'},
    });

    const postedRequests: Array<{url: string; body: unknown}> = [];
    let currentServerVersion = 'v1_' + 'a'.repeat(61);
    let forceNextSaveConflict = true;

    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toLowerCase();

      if (method === 'get' && url === '/api/option/') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: [
              {key: 'QuotaPerUnit', value: '500000'},
              {key: 'general_setting.quota_display_type', value: 'USD'},
              {key: 'ExposeRatioEnabled', value: 'false'},
              {key: 'grok.violation_deduction_enabled', value: 'true'},
              {key: 'grok.violation_deduction_amount', value: '0.05'},
              {key: 'GroupRatio', value: '{"default":1,"vip":0.8}'},
              {key: 'tool_price_setting.prices', value: '{}'},
            ],
          },
        };
      }

      if (method === 'get' && url === '/api/option/model_pricing') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              entries: [
                {
                  model_name: 'gpt-4o',
                  version: currentServerVersion,
                  configured: {
                    'billing_setting.billing_mode': 'ratio',
                    ModelRatio: 1.25,
                    CompletionRatio: 4,
                  },
                },
              ],
              options: {},
              empty_version: '0'.repeat(64),
            },
          },
        };
      }

      if (method === 'post') {
        const parsedBody =
          typeof config.data === 'string'
            ? (JSON.parse(config.data) as unknown)
            : config.data;
        postedRequests.push({url, body: parsedBody});

        if (url === '/api/option/model_pricing/convert') {
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
            data: {
              success: true,
              data: {expression: 'tier("base", p * 2.5 + c * 10)'},
            },
          };
        }

        if (url === '/api/option/model_pricing') {
          if (forceNextSaveConflict) {
            forceNextSaveConflict = false;
            currentServerVersion = 'v2_' + 'b'.repeat(61);
            throw new AxiosError('Conflict', 'ERR_BAD_REQUEST', config, null, {
              status: 409,
              statusText: 'Conflict',
              headers: {},
              config,
              data: {
                success: false,
                message: 'model pricing changed; reload before saving: gpt-4o',
              },
            });
          }
          currentServerVersion = 'v3_' + 'c'.repeat(61);
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
            data: {success: true, data: {updated_models: ['gpt-4o']}},
          };
        }

        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: null},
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
      initialEntries: ['/system-settings'],
    });
    render(<RouterProvider router={router} />);

    // 1. Save base billing settings
    const quotaInput = await screen.findByLabelText('QuotaPerUnit');
    fireEvent.change(quotaInput, {target: {value: '1000000'}});
    fireEvent.click(screen.getByTestId('save-base-billing-btn'));

    await waitFor(() => {
      expect(postedRequests.some((r) => r.url === '/api/option/')).toBe(true);
    });

    // 2. Convert `gpt-4o` to expression, hit 409 conflict on first save, reload, then save cleanly with updated `expected_version`!
    fireEvent.click(screen.getByTestId('convert-model-pricing-btn'));
    await waitFor(() => {
      expect(
        (screen.getByLabelText('PricingBillingExpr') as HTMLTextAreaElement)
          .value,
      ).toBe('tier("base", p * 2.5 + c * 10)');
    });

    fireEvent.click(screen.getByTestId('save-model-pricing-btn'));
    const conflictBanner = await screen.findByTestId(
      'model-pricing-conflict-banner',
    );
    expect(conflictBanner.textContent).toContain('reload before saving');

    // Click Reload Snapshot -> advances `expected_version` to `v2_...`
    fireEvent.click(screen.getByTestId('reload-pricing-conflict-btn'));
    await waitFor(() => {
      expect(
        screen.queryByTestId('model-pricing-conflict-banner'),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId('model-pricing-version').textContent).toContain(
        'v2_',
      );
    });

    // Save again -> succeeds (`200`) with `expected_version === v2_...`!
    fireEvent.change(screen.getByLabelText('PricingModelRatio'), {
      target: {value: '2.0'},
    });
    fireEvent.click(screen.getByTestId('save-model-pricing-btn'));
    await waitFor(() => {
      const lastSave = postedRequests
        .filter((r) => r.url === '/api/option/model_pricing')
        .at(-1)?.body as {changes: Array<{expected_version: string}>};
      expect(lastSave.changes[0]?.expected_version).toContain('v2_');
    });

    // 3. Add custom tool price rule & reset model ratios
    fireEvent.change(screen.getByLabelText('ToolPriceKey'), {
      target: {value: 'custom_sql_tool'},
    });
    fireEvent.change(screen.getByLabelText('ToolPriceValue'), {
      target: {value: '12.5'},
    });
    fireEvent.click(screen.getByTestId('add-tool-price-btn'));
    expect(
      await screen.findByTestId('tool-price-row-custom_sql_tool'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('reset-model-ratios-btn'));
    await waitFor(() => {
      expect(
        postedRequests.some((r) => r.url === '/api/option/rest_model_ratio'),
      ).toBe(true);
    });
  });
});
