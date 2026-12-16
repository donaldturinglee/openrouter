import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InternalAxiosRequestConfig} from 'axios';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {buildRoutes} from '@/router';
import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {clearAuthentication} from '@/utilities/authSession';
import {api} from '@/utilities/http';

function seedRootSession() {
  useAuthStore.getState().setSessionBundle({
    user: {
      id: 1,
      username: 'rootadmin',
      role: 100,
      status: 1,
    },
    accessToken: 'root-jwt-phase5',
    accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
    session: {sid: 'sid-root-p5'},
  });
}

describe('Phase 5 frontend: 51-provider Channels workbench, operational actions, and Model & Protocol Settings', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(() => {
    window.localStorage.clear();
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

  it('supports all 51 text channel types, ParamOverride/HeaderOverride/AdvancedCustom JSON editors, HTTP transport & relay settings, and Ollama/Codex/vLLM/SGLang operational actions', async () => {
    seedRootSession();

    const apiCalls: Array<{method: string; url: string; body: unknown}> = [];
    const sampleChannels = [
      {
        id: 401,
        type: 4,
        name: 'Local Ollama',
        status: 1,
        weight: 0,
        priority: 10,
        base_url: 'http://127.0.0.1:11434',
        other: '',
        balance: 0,
        used_quota: 0,
        models: 'llama3.3',
        tag: '',
        model_mapping: '',
        status_code_mapping: '',
        param_override: '',
        header_override: '',
        test_model: 'llama3.3',
        remark: '',
        setting: '{}',
        settings: '{}',
        response_time: 15,
        test_time: 1_755_000_000,
      },
      {
        id: 570,
        type: 57,
        name: 'Codex Pool',
        status: 1,
        weight: 0,
        priority: 9,
        base_url: 'https://chatgpt.com/backend-api/codex',
        other: '',
        balance: 0,
        used_quota: 0,
        models: 'gpt-5-codex',
        tag: '',
        model_mapping: '',
        status_code_mapping: '',
        param_override: '',
        header_override: '',
        test_model: 'gpt-5-codex',
        remark: '',
        setting: '{}',
        settings: '{}',
        response_time: 22,
        test_time: 1_755_000_000,
      },
      {
        id: 620,
        type: 62,
        name: 'vLLM Cluster',
        status: 1,
        weight: 0,
        priority: 8,
        base_url: 'http://127.0.0.1:8000',
        other: '',
        balance: 0,
        used_quota: 0,
        models: 'Qwen/Qwen3-32B',
        tag: '',
        model_mapping: '',
        status_code_mapping: '',
        param_override: '',
        header_override: '',
        test_model: 'Qwen/Qwen3-32B',
        remark: '',
        setting: '{}',
        settings: '{}',
        response_time: 8,
        test_time: 1_755_000_000,
      },
      {
        id: 630,
        type: 63,
        name: 'SGLang Cluster',
        status: 1,
        weight: 0,
        priority: 7,
        base_url: 'http://127.0.0.1:30000',
        other: '',
        balance: 0,
        used_quota: 0,
        models: 'deepseek-ai/DeepSeek-V3',
        tag: '',
        model_mapping: '',
        status_code_mapping: '',
        param_override: '',
        header_override: '',
        test_model: 'deepseek-ai/DeepSeek-V3',
        remark: '',
        setting: '{}',
        settings: '{}',
        response_time: 9,
        test_time: 1_755_000_000,
      },
    ];

    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const url = config.url ?? '';
      const method = (config.method ?? 'get').toLowerCase();
      const parsedBody =
        typeof config.data === 'string' && config.data.trim() !== ''
          ? (JSON.parse(config.data) as unknown)
          : config.data;
      apiCalls.push({method, url, body: parsedBody});

      if (method === 'get' && url === '/api/channel/') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              items: sampleChannels,
              total: sampleChannels.length,
              type_counts: {'4': 1, '57': 1, '62': 1, '63': 1},
            },
          },
        };
      }

      if (method === 'get' && url === '/api/channel/models') {
        const names =
          config.params?.type === 26
            ? ['glm-4-plus', 'glm-4-air']
            : [
                'gpt-4o',
                'gpt-6-luna',
                'gpt-5',
                'gpt-5-mini',
                'gpt-5-nano',
                'gpt-4.1',
              ];
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: names.map((id) => ({id}))},
        };
      }

      if (method === 'post' && url === '/api/channel/fetch_models') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: ['glm-4', 'glm-5']},
        };
      }

      if (method === 'get' && url === '/api/channel/default_base_urls') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {
              '1': 'https://api.openai.com',
              '26': 'https://open.bigmodel.cn',
              '57': 'https://chatgpt.com/backend-api/codex',
            },
          },
        };
      }

      if (method === 'get' && url === '/api/channel/ollama/version/401') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: {version: '0.6.2'}},
        };
      }

      if (method === 'post' && url === '/api/channel/ollama/pull') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: {status: 'success'}},
        };
      }

      if (method === 'post' && url === '/api/channel/ollama/delete') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: {deleted: true}},
        };
      }

      if (method === 'post' && url === '/api/channel/570/codex/refresh') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {id: 570, account_id: 'acc_refreshed', expires_in: 3600},
          },
        };
      }

      if (method === 'get' && url === '/api/channel/570/codex/usage') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {id: 570, plan_type: 'pro', used_percent: 12},
          },
        };
      }

      if (method === 'post' && url === '/api/channel/570/codex/usage/reset') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {success: true, data: {id: 570, reset: true}},
        };
      }

      if (method === 'get' && url === '/api/channel/620/vllm/status') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {engine: 'vllm', healthy: true, version: '0.8.1'},
          },
        };
      }

      if (method === 'get' && url === '/api/channel/630/sglang/status') {
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: {
            success: true,
            data: {engine: 'sglang', healthy: true, model_info: {tp_size: 4}},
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
      initialEntries: ['/channels'],
    });
    render(<RouterProvider router={router} />);

    const clickSwitch = (label: string) => {
      fireEvent.click(screen.getByLabelText(label));
    };
    const closeDialog = () => {
      fireEvent.click(
        document.querySelector('[data-component="Dialog.CloseButton"]')!,
      );
    };

    // Wait for channel rows to render (rendered in both desktop table and mobile cards)
    expect(
      (await screen.findAllByText(/Local Ollama/i)).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText(/Codex Pool/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/vLLM Cluster/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/SGLang Cluster/i).length).toBeGreaterThan(0);

    // 1. Ollama operational quick actions
    fireEvent.click(screen.getAllByRole('button', {name: 'Ollama Ops'})[0]!);
    fireEvent.click(screen.getByRole('button', {name: 'Check Version'}));
    await waitFor(() => {
      expect(screen.getByTestId('channel-ops-output').textContent).toContain(
        '0.6.2',
      );
    });
    fireEvent.change(screen.getByLabelText('OllamaModelNameInput'), {
      target: {value: 'qwen2.5:7b'},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Pull Model'}));
    await waitFor(() => {
      expect(
        apiCalls.some(
          (c) =>
            c.url === '/api/channel/ollama/pull' &&
            (c.body as {model?: string})?.model === 'qwen2.5:7b',
        ),
      ).toBe(true);
    });
    fireEvent.click(screen.getByRole('button', {name: 'Delete Model'}));
    await waitFor(() => {
      expect(
        apiCalls.some(
          (c) =>
            c.url === '/api/channel/ollama/delete' &&
            (c.body as {model?: string})?.model === 'qwen2.5:7b',
        ),
      ).toBe(true);
    });
    closeDialog();

    // 2. Codex operational quick actions
    fireEvent.click(screen.getAllByRole('button', {name: 'Codex Ops'})[0]!);
    fireEvent.click(screen.getByRole('button', {name: 'Refresh OAuth'}));
    await waitFor(() => {
      expect(screen.getByTestId('channel-ops-output').textContent).toContain(
        'acc_refreshed',
      );
    });
    fireEvent.click(screen.getByRole('button', {name: 'Fetch Usage'}));
    await waitFor(() => {
      expect(screen.getByTestId('channel-ops-output').textContent).toContain(
        'used_percent',
      );
    });
    fireEvent.click(screen.getByRole('button', {name: 'Reset Rate Limits'}));
    await waitFor(() => {
      expect(
        apiCalls.some((c) => c.url === '/api/channel/570/codex/usage/reset'),
      ).toBe(true);
    });
    closeDialog();

    // 3. vLLM & SGLang status probes
    fireEvent.click(screen.getAllByRole('button', {name: 'vLLM Status'})[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('channel-ops-output').textContent).toContain(
        '0.8.1',
      );
    });
    closeDialog();

    fireEvent.click(screen.getAllByRole('button', {name: 'SGLang Status'})[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('channel-ops-output').textContent).toContain(
        'tp_size',
      );
    });
    closeDialog();

    // Provider search is available only when editing an existing channel.
    fireEvent.click(screen.getAllByRole('button', {name: 'Edit'})[0]!);
    const searchInput = await screen.findByLabelText(
      'Search provider types...',
    );
    expect(screen.getByLabelText('ChannelModelsInput')).toBeInstanceOf(
      HTMLTextAreaElement,
    );
    fireEvent.change(searchInput, {target: {value: 'zhipu'}});
    expect(
      screen
        .getByLabelText('ChannelProviderTypeSelect')
        .querySelectorAll('option').length,
    ).toBeLessThan(10);
    fireEvent.click(screen.getByRole('button', {name: 'Cancel'}));

    // Creating a channel always shows the complete provider list.
    fireEvent.click(screen.getByRole('button', {name: 'Add Channel'}));
    const providerSelect = (await screen.findByLabelText(
      'ChannelProviderTypeSelect',
    )) as HTMLSelectElement;
    expect(screen.queryByLabelText('Search provider types...')).toBeNull();
    expect(providerSelect.querySelectorAll('option')).toHaveLength(51);
    expect(screen.queryByLabelText('Creation Mode')).toBeNull();
    expect(screen.queryByText('Batch Create (one channel per key)')).toBeNull();
    expect(screen.getByText('API Key')).toBeTruthy();
    const modelInput = screen.getByLabelText('ChannelModelsInput');
    expect(modelInput.getAttribute('role')).toBe('combobox');
    expect(modelInput.hasAttribute('placeholder')).toBe(false);
    expect(modelInput.getAttribute('aria-expanded')).toBe('false');
    expect(
      screen.queryByRole('listbox', {name: 'Suggested models'}),
    ).toBeNull();
    fireEvent.focus(modelInput);
    await screen.findByRole('option', {name: 'gpt-6-luna'});
    expect(modelInput.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('option', {name: 'gpt-4o'})).toBeNull();
    fireEvent.change(modelInput, {target: {value: 'luna'}});
    expect(screen.queryByRole('option', {name: 'gpt-5'})).toBeNull();
    fireEvent.click(screen.getByRole('option', {name: 'gpt-6-luna'}));
    expect((modelInput as HTMLInputElement).value).toBe('');
    expect(screen.getByLabelText('Remove gpt-6-luna')).toBeTruthy();
    expect(screen.queryByRole('option', {name: 'gpt-6-luna'})).toBeNull();
    fireEvent.keyDown(modelInput, {key: 'ArrowDown'});
    expect(modelInput.getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', {name: 'gpt-5'}).id,
    );
    fireEvent.keyDown(modelInput, {key: 'Enter'});
    expect(screen.getByLabelText('Remove gpt-5')).toBeTruthy();
    fireEvent.keyDown(modelInput, {key: 'Escape'});
    expect(modelInput.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByLabelText('Model options'));
    expect(modelInput.getAttribute('aria-expanded')).toBe('true');
    fireEvent.blur(modelInput);
    expect(modelInput.getAttribute('aria-expanded')).toBe('false');
    fireEvent.change(providerSelect, {target: {value: '26'}});
    fireEvent.click(modelInput);
    await screen.findByRole('option', {name: 'glm-4-plus'});
    expect(screen.queryByRole('option', {name: 'gpt-5-mini'})).toBeNull();
    expect(screen.getByLabelText('Remove gpt-6-luna')).toBeTruthy();

    // Coding-plan preset button appears for ZhipuV4 (26)
    const codingPlanBtn = await screen.findByRole('button', {
      name: 'glm-coding-plan',
    });
    fireEvent.click(codingPlanBtn);
    expect(
      (screen.getByLabelText('ChannelBaseUrlInput') as HTMLInputElement).value,
    ).toBe('glm-coding-plan');

    // Models in the create drawer are tags, but the API still expects a CSV string.
    const models = screen.getByLabelText('ChannelModelsInput');
    expect(models).toBeInstanceOf(HTMLInputElement);
    expect(screen.getByLabelText('Remove gpt-4o')).toBeTruthy();
    expect(screen.getByLabelText('Remove gpt-4o-mini')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Fetch from upstream'}));
    await screen.findByLabelText('Remove glm-4');
    expect(screen.queryByLabelText('Remove gpt-4o')).toBeNull();
    fireEvent.click(screen.getByLabelText('Remove glm-4'));
    expect(screen.queryByLabelText('Remove glm-4')).toBeNull();
    expect(models.hasAttribute('placeholder')).toBe(false);
    fireEvent.click(screen.getByLabelText('Clear all models'));
    expect(models.getAttribute('placeholder')).toBe('Search or enter a model');
    fireEvent.change(models, {target: {value: 'glm-5,'}});
    expect(models.hasAttribute('placeholder')).toBe(false);
    fireEvent.change(models, {target: {value: ' glm-5-plus '}});
    expect(fireEvent.keyDown(models, {key: 'Enter'})).toBe(false);
    expect(screen.getByLabelText('Remove glm-5-plus')).toBeTruthy();
    fireEvent.change(models, {target: {value: 'glm-5-turbo，'}});
    fireEvent.paste(models, {
      clipboardData: {
        getData: () => 'glm-5,\r\n glm-5-turbo\nvendor/custom:free, ,',
      },
    });
    expect(screen.getAllByLabelText('Remove glm-5-turbo')).toHaveLength(1);
    expect(screen.getByLabelText('Remove vendor/custom:free')).toBeTruthy();
    expect(fireEvent.keyDown(models, {key: 'Enter'})).toBe(false);

    // Switch to AdvancedCustom (58)
    fireEvent.change(providerSelect, {target: {value: '58'}});
    fireEvent.change(screen.getByLabelText('ChannelNameInput'), {
      target: {value: 'Gateway Custom Route'},
    });
    fireEvent.change(screen.getByLabelText('ChannelBaseUrlInput'), {
      target: {value: 'https://gateway.example.com'},
    });

    // Insert templates for AdvancedCustom, ParamOverride, and HeaderOverride
    const insertBtns = screen.getAllByRole('button', {name: 'Insert Template'});
    expect(insertBtns).toHaveLength(3);
    fireEvent.click(insertBtns[0]!);
    fireEvent.click(insertBtns[1]!);
    fireEvent.click(insertBtns[2]!);

    expect(
      (
        screen.getByLabelText(
          'AdvancedCustomConfigInput',
        ) as HTMLTextAreaElement
      ).value,
    ).toContain('advanced_routes');
    expect(
      (screen.getByLabelText('ParamOverrideInput') as HTMLTextAreaElement)
        .value,
    ).toContain('operations');
    expect(
      (screen.getByLabelText('HeaderOverrideInput') as HTMLTextAreaElement)
        .value,
    ).toContain('x-custom-upstream-auth');

    // Invalid JSON in ParamOverride blocks submit
    fireEvent.change(screen.getByLabelText('ParamOverrideInput'), {
      target: {value: '{bad json'},
    });
    const postCountBeforeBadSave = apiCalls.filter(
      (c) => c.method === 'post' && c.url === '/api/channel/',
    ).length;
    fireEvent.click(screen.getByRole('button', {name: 'Save'}));
    expect(
      apiCalls.filter((c) => c.method === 'post' && c.url === '/api/channel/')
        .length,
    ).toBe(postCountBeforeBadSave);

    // Fix ParamOverride JSON and configure Phase 5 Relay & Transport switches
    fireEvent.click(insertBtns[1]!);
    clickSwitch('PassThroughBodySwitch');
    clickSwitch('ForceFormatSwitch');
    clickSwitch('ThinkingToContentSwitch');
    fireEvent.change(screen.getByLabelText('ToolLossPolicySelect'), {
      target: {value: 'safe'},
    });
    fireEvent.change(screen.getByLabelText('ChannelSystemPromptInput'), {
      target: {value: 'Always cite sources.'},
    });
    clickSwitch('SystemPromptOverrideSwitch');
    fireEvent.change(screen.getByLabelText('Http2ConnectionShardsInput'), {
      target: {value: '4'},
    });
    clickSwitch('TlsInsecureSkipVerifySwitch');

    fireEvent.click(screen.getByRole('button', {name: 'Save'}));

    await waitFor(() => {
      const createCall = apiCalls.find(
        (c) => c.method === 'post' && c.url === '/api/channel/',
      );
      expect(createCall).toBeDefined();
      expect(Object.keys(createCall!.body as object)).toEqual(['channel']);
      const payload = (
        createCall!.body as {
          channel: {
            type: number;
            models: string;
            param_override: string;
            header_override: string;
            setting: string;
            settings: string;
          };
        }
      ).channel;
      expect(payload.type).toBe(58);
      expect(payload.models).toBe(
        'glm-5,glm-5-plus,glm-5-turbo,vendor/custom:free',
      );
      expect(JSON.parse(payload.param_override)).toHaveProperty('operations');
      expect(JSON.parse(payload.header_override)).toHaveProperty(
        'x-custom-upstream-auth',
      );
      const savedSetting = JSON.parse(payload.setting) as Record<
        string,
        unknown
      >;
      expect(savedSetting).toMatchObject({
        pass_through_body_enabled: true,
        force_format: true,
        thinking_to_content: true,
        system_prompt: 'Always cite sources.',
        system_prompt_override: true,
        http_protocol: 'auto',
        http2_connection_shards: 4,
        tls_insecure_skip_verify: true,
      });
      const savedOther = JSON.parse(payload.settings) as Record<
        string,
        unknown
      >;
      expect(savedOther.tool_loss_policy).toBe('safe');
      expect(savedOther.advanced_custom).toBeDefined();
    });
  });

  it('loads and saves Phase 5 Model & Protocol Settings in /system-settings', async () => {
    seedRootSession();

    const postedOptions: Array<Array<{key: string; value: string}>> = [];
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
              {
                key: 'global.pass_through_request_enabled',
                value: 'false',
              },
              {key: 'global.disable_store', value: 'false'},
              {
                key: 'global.thinking_model_blacklist',
                value: '["kimi-k2-thinking"]',
              },
              {
                key: 'global.effort_tail_model_ids',
                value: '["gpt-5.1-codex-max"]',
              },
              {
                key: 'global.chat_completions_to_responses_policy',
                value:
                  '{"enabled":false,"all_channels":true,"channel_ids":[],"channel_types":[],"model_patterns":[]}',
              },
              {
                key: 'claude.thinking_adapter_enabled',
                value: 'true',
              },
              {
                key: 'claude.thinking_adapter_budget_tokens_percentage',
                value: '0.8',
              },
              {
                key: 'gemini.thinking_adapter_enabled',
                value: 'true',
              },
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
              entries: [],
              options: {},
              empty_version: '0'.repeat(64),
            },
          },
        };
      }

      if (method === 'post' && url === '/api/option/') {
        const parsed =
          typeof config.data === 'string'
            ? (JSON.parse(config.data) as {
                options?: Array<{key: string; value: string}>;
              })
            : (config.data as {options?: Array<{key: string; value: string}>});
        if (parsed.options) {
          postedOptions.push(parsed.options);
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

    const saveBtn = await screen.findByTestId(
      'save-model-protocol-settings-btn',
    );
    await waitFor(() => {
      expect(
        (screen.getByLabelText('ThinkingModelBlacklist') as HTMLTextAreaElement)
          .value,
      ).toBe('["kimi-k2-thinking"]');
    });

    const clickSwitch2 = (label: string) => {
      fireEvent.click(screen.getByLabelText(label));
    };

    clickSwitch2('GlobalDisableStoreSwitch');
    clickSwitch2('ChatToResponsesUpgradeSwitch');
    fireEvent.change(screen.getByLabelText('ChatToResponsesModelPatterns'), {
      target: {value: '^gpt-5.*,^o[34].*'},
    });
    fireEvent.change(screen.getByLabelText('ClaudeThinkingBudgetPercentage'), {
      target: {value: '0.75'},
    });
    clickSwitch2('GeminiRemoveFunctionResponseIdSwitch');

    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(postedOptions.length).toBe(1);
    });

    const optionMap = Object.fromEntries(
      postedOptions[0]!.map((item) => [item.key, item.value]),
    );
    expect(optionMap['global.disable_store']).toBe('true');
    expect(optionMap['claude.thinking_adapter_budget_tokens_percentage']).toBe(
      '0.75',
    );
    expect(optionMap['gemini.remove_function_response_id_enabled']).toBe(
      'false',
    );

    const policy = JSON.parse(
      optionMap['global.chat_completions_to_responses_policy']!,
    ) as {enabled: boolean; model_patterns: string[]};
    expect(policy.enabled).toBe(true);
    expect(policy.model_patterns).toEqual(['^gpt-5.*', '^o[34].*']);
  });
});
