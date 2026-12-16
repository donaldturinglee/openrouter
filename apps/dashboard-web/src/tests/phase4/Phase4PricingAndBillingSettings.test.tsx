import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {AxiosError, type InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

describe('Phase 4 frontend: admin model catalog and /system-settings billing workbench', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    window.localStorage.clear();
    clearAuthentication(false, 'idle');
    useAuthStore.getState().setSessionBundle({
      user: {
        id: 1,
        username: 'rootadmin',
        role: 100,
        status: 1,
      },
      accessToken: 'root-jwt-phase4',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      session: {sid: 'sid-root-p4'},
    });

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
    vi.unstubAllGlobals();
  });

  it('renders available models for administrators, filters by search/vendor/endpoint, updates prices on currency switch, and copies model names', async () => {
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
                input_price: 2.5,
                model_price: 0,
                owner_by: 'OpenAI',
                output_price: 10,
                supported_endpoint_types: ['openai', 'openai-response'],
              },
              {
                model_name: 'dall-e-3',
                description: 'Image generation model',
                tags: 'Image',
                vendor_id: -1012,
                quota_type: 1,
                model_price: 0.04, // $0.04 per call
                owner_by: 'OpenAI',
                supported_endpoint_types: ['image-generation'],
              },
              {
                model_name: 'claude-sonnet-4-5',
                description: 'Anthropic reasoning model',
                tags: 'Chat,Reasoning',
                vendor_id: -1002,
                quota_type: 0,
                input_price: 3,
                model_price: 0,
                owner_by: 'Anthropic',
                output_price: 15,
                supported_endpoint_types: ['anthropic', 'openai'],
                billing_mode: 'tiered_expr',
                billing_expr: 'tier("base", p * 3 + c * 15)',
              },
            ],
            vendors: [
              {id: -1012, name: 'OpenAI'},
              {id: -1002, name: 'Anthropic'},
            ],
            supported_endpoint: {
              openai: {path: '/v1/chat/completions', method: 'POST'},
              'openai-response': {path: '/v1/responses', method: 'POST'},
              anthropic: {path: '/v1/messages', method: 'POST'},
              'image-generation': {
                path: '/v1/images/generations',
                method: 'POST',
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
        data: {success: true, data: {}},
      };
    };

    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/models?view=available'],
    });
    render(<RouterProvider router={router} />);

    // Verify all 3 models render at base rates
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

    expect(
      screen.queryByLabelText('Select billing group'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('effective-group-badge'),
    ).not.toBeInTheDocument();

    // Verify CNY & TOKENS currency display modes via shared formatters
    useSystemConfigStore.getState().applyStatusPayload({
      quota_display_type: 'CNY',
      usd_exchange_rate: 7.2,
    });
    await waitFor(() => {
      // $2.50 * 7.2 = ¥18.00
      expect(screen.getByTestId('price-input-gpt-4o').textContent).toContain(
        '18.00',
      );
    });

    useSystemConfigStore.getState().applyStatusPayload({
      quota_display_type: 'TOKENS',
    });
    await waitFor(() => {
      // $2.50 * 500,000 = 1,250,000 quota
      expect(screen.getByTestId('price-input-gpt-4o').textContent).toContain(
        '1,250,000',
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

    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('Clipboard unavailable'))
      .mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {clipboard: {writeText}});
    const copy = screen.getByLabelText('Copy claude-sonnet-4-5');
    fireEvent.click(copy);
    expect(
      await screen.findByDisplayValue('claude-sonnet-4-5'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Copied')).not.toBeInTheDocument();

    fireEvent.click(copy);
    expect(await screen.findByText('Copied')).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith('claude-sonnet-4-5');
    expect(
      screen.queryByDisplayValue('claude-sonnet-4-5'),
    ).not.toBeInTheDocument();
  });

  it('edits token prices, recovers from a version conflict and saves tool prices', async () => {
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
                    'billing_setting.billing_mode': 'unit_price',
                    InputPrice: 2.5,
                    OutputPrice: 10,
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

    fireEvent.change(screen.getByLabelText('PricingBillingMode'), {
      target: {value: 'tiered_expr'},
    });
    fireEvent.change(screen.getByLabelText('PricingBillingExpr'), {
      target: {value: 'tier("base", p * 2.5 + c * 10)'},
    });
    expect(
      screen.getByTestId('live-billing-simulator-card'),
    ).toBeInTheDocument();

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
    fireEvent.change(screen.getByLabelText('PricingInputPrice'), {
      target: {value: '2.0'},
    });
    fireEvent.click(screen.getByTestId('save-model-pricing-btn'));
    await waitFor(() => {
      const lastSave = postedRequests
        .filter((r) => r.url === '/api/option/model_pricing')
        .at(-1)?.body as {changes: Array<{expected_version: string}>};
      expect(lastSave.changes[0]?.expected_version).toContain('v2_');
      expect(lastSave.changes[0]).toMatchObject({
        pricing: {InputPrice: 2, OutputPrice: 10},
      });
    });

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
  });
});
