import {
  Badge,
  Button,
  Card,
  FormControl,
  Heading,
  NativeSelect,
  Spinner,
  Switch,
  Text,
  TextInput,
  Textarea,
  toast,
} from '@gamecrafters/base-ui/react';
import {useMemo, useState, type FormEvent} from 'react';
import useSWR, {useSWRConfig} from 'swr';

import {AdvancedPricingWorkbench} from '@/features/system-settings/AdvancedPricingWorkbench';
import {SecurityAuthSettingsCard} from '@/features/system-settings/SecurityAuthSettingsCard';
import {SystemSettingsCategoryDirectory} from '@/features/system-settings/SystemSettingsDrillIn';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  getServerErrorMessage,
  getServerErrorStatus,
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

interface OptionItemDto {
  key: string;
  value: string;
}

interface ModelPricingEntryDto {
  model_name: string;
  version: string;
  configured: Record<string, unknown>;
  effective?: Record<string, unknown>;
}

interface ModelPricingSnapshotDto {
  entries: ModelPricingEntryDto[];
  options: Record<string, string>;
  empty_version: string;
}

interface ModelPricingPreviewDto {
  effective?: Record<string, unknown>;
}

async function fetchVisibleOptions(): Promise<Record<string, string>> {
  const res = await api.get<ApiEnvelope<OptionItemDto[]>>('/api/option/', {
    disableDuplicate: true,
  });
  const list = requireServerSuccess(res.data).data ?? [];
  const map: Record<string, string> = {};
  for (const item of list) {
    map[item.key] = item.value;
  }
  return map;
}

async function fetchModelPricingSnapshot(): Promise<ModelPricingSnapshotDto> {
  const res = await api.get<ApiEnvelope<ModelPricingSnapshotDto>>(
    '/api/option/model_pricing',
    {disableDuplicate: true},
  );
  const snapshot = requireServerSuccess(res.data).data;
  return (
    snapshot ?? {
      entries: [],
      options: {},
      empty_version: '',
    }
  );
}

function parseToolPricesMap(raw: string | undefined): Record<string, number> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // Ignore invalid JSON
  }
  return {};
}

/**
 * Root-accessible System Settings workbench (`/system-settings`) managing
 * usage units, optimistic-locked model pricing (`ExpectedVersion`),
 * and custom/built-in tool call price overrides.
 */
export function SystemSettingsPage() {
  const {
    data: optionMap,
    isLoading: optionsLoading,
    mutate: mutateOptions,
  } = useSWR<Record<string, string>>('/api/option/', fetchVisibleOptions);

  const {
    data: pricingSnapshot,
    isLoading: snapshotLoading,
    mutate: mutateSnapshot,
  } = useSWR<ModelPricingSnapshotDto>(
    '/api/option/model_pricing',
    fetchModelPricingSnapshot,
  );

  if (optionsLoading || snapshotLoading || !optionMap || !pricingSnapshot) {
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  return (
    <SystemSettingsWorkbench
      optionMap={optionMap}
      pricingSnapshot={pricingSnapshot}
      mutateOptions={mutateOptions}
      mutateSnapshot={mutateSnapshot}
    />
  );
}

function resolveInitialDisplayType(
  raw: string | undefined,
): 'USD' | 'CNY' | 'TOKENS' | 'CUSTOM' {
  if (raw === 'USD' || raw === 'CNY' || raw === 'TOKENS' || raw === 'CUSTOM') {
    return raw;
  }
  return 'USD';
}

type BillingMode = 'unit_price' | 'fixed_price' | 'tiered_expr';
const tokenPrices = [
  'InputPrice',
  'OutputPrice',
  'CachedInputPrice',
  'CacheWritePrice',
  'CacheWrite1hPrice',
  'CacheWrite12hPrice',
  'ImageInputPrice',
  'AudioInputPrice',
  'AudioOutputPrice',
] as const;
type PriceKey = (typeof tokenPrices)[number] | 'ModelPrice';

function readConfiguredFields(entry?: ModelPricingEntryDto) {
  const cfg = entry?.effective ?? entry?.configured ?? {};
  const billingMode: BillingMode =
    cfg['billing_setting.billing_mode'] === 'tiered_expr'
      ? 'tiered_expr'
      : typeof cfg.ModelPrice === 'number'
        ? 'fixed_price'
        : 'unit_price';
  const prices: Partial<Record<PriceKey, string>> = {};
  for (const key of [...tokenPrices, 'ModelPrice'] as const) {
    if (typeof cfg[key] === 'number') prices[key] = String(cfg[key]);
  }
  const expr = cfg['billing_setting.billing_expr'];
  return {
    billingMode,
    prices,
    billingExpr: typeof expr === 'string' ? expr : '',
  };
}

function ToggleSwitch(props: {
  'aria-label'?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      onCheckedChange={props.onCheckedChange}
    >
      <Switch.Control>
        <Switch.Thumb />
      </Switch.Control>
      <Switch.HiddenInput aria-label={props['aria-label']} />
    </Switch>
  );
}

function SystemSettingsWorkbench(props: {
  optionMap: Record<string, string>;
  pricingSnapshot: ModelPricingSnapshotDto;
  mutateOptions: () => Promise<Record<string, string> | undefined>;
  mutateSnapshot: () => Promise<ModelPricingSnapshotDto | undefined>;
}) {
  const {optionMap, pricingSnapshot, mutateOptions, mutateSnapshot} = props;
  const {mutate} = useSWRConfig();
  const {t} = useTranslation();
  const applyStatusPayload = useSystemConfigStore(
    (state) => state.applyStatusPayload,
  );

  const entryByModelName = useMemo(() => {
    const map = new Map<string, ModelPricingEntryDto>();
    for (const entry of pricingSnapshot.entries) {
      map.set(entry.model_name, entry);
    }
    return map;
  }, [pricingSnapshot.entries]);

  // 1. Usage display settings
  const [quotaPerUnit, setQuotaPerUnit] = useState(
    () => optionMap.QuotaPerUnit ?? '500000',
  );
  const [quotaDisplayType, setQuotaDisplayType] = useState<
    'USD' | 'CNY' | 'TOKENS' | 'CUSTOM'
  >(() =>
    resolveInitialDisplayType(optionMap['general_setting.quota_display_type']),
  );
  const [usdExchangeRate, setUsdExchangeRate] = useState(
    () => optionMap.USDExchangeRate ?? '7.3',
  );
  const [savingBase, setSavingBase] = useState(false);

  // 2. Model pricing editor state
  const initialModel = pricingSnapshot.entries[0]?.model_name ?? 'gpt-4o';
  const initialFields = readConfiguredFields(
    entryByModelName.get(initialModel),
  );
  const [selectedModelName, setSelectedModelName] = useState(initialModel);
  const [billingMode, setBillingMode] = useState<BillingMode>(
    initialFields.billingMode,
  );
  const [prices, setPrices] = useState(initialFields.prices);
  const labels: Record<PriceKey, string> = {
    InputPrice: t('Input'),
    OutputPrice: t('Output'),
    CachedInputPrice: t('Cached input'),
    CacheWritePrice: t('Cache write'),
    CacheWrite1hPrice: t('1h cache write'),
    CacheWrite12hPrice: t('12h cache write'),
    ImageInputPrice: t('Image input'),
    AudioInputPrice: t('Audio input'),
    AudioOutputPrice: t('Audio output'),
    ModelPrice: t('Price per request (USD)'),
  };
  const priceFields: readonly PriceKey[] =
    billingMode === 'fixed_price' ? ['ModelPrice'] : tokenPrices;
  const [billingExprInput, setBillingExprInput] = useState(
    initialFields.billingExpr,
  );
  const [previewSummary, setPreviewSummary] = useState<string>('');
  const [conflictMessage, setConflictMessage] = useState<string>('');
  const [savingModelPricing, setSavingModelPricing] = useState(false);

  const expectedVersion =
    entryByModelName.get(selectedModelName.trim())?.version ??
    pricingSnapshot.empty_version;

  const syncModelFieldsFromSnapshot = (
    modelName: string,
    snap: ModelPricingSnapshotDto,
  ): void => {
    const found = snap.entries.find((e) => e.model_name === modelName.trim());
    const next = readConfiguredFields(found);
    setBillingMode(next.billingMode);
    setPrices(next.prices);
    setBillingExprInput(next.billingExpr);
  };

  const handleSelectModelName = (nextName: string): void => {
    setSelectedModelName(nextName);
    setConflictMessage('');
    setPreviewSummary('');
    syncModelFieldsFromSnapshot(nextName, pricingSnapshot);
  };

  // 3. Tool price overrides state
  const [toolPrices, setToolPrices] = useState<Record<string, number>>(() =>
    parseToolPricesMap(optionMap['tool_price_setting.prices']),
  );
  const [newToolKey, setNewToolKey] = useState('');
  const [newToolPrice, setNewToolPrice] = useState('');
  const [savingTools, setSavingTools] = useState(false);

  // 4. Phase 5 Model & Protocol Settings (`global`, `claude`, `gemini`)
  const initialUpgradePolicy = useMemo(() => {
    try {
      const parsed = JSON.parse(
        optionMap['global.chat_completions_to_responses_policy'] ||
          '{"enabled":false,"all_channels":true}',
      ) as {
        enabled?: boolean;
        all_channels?: boolean;
        channel_ids?: number[];
        channel_types?: number[];
        model_patterns?: string[];
      };
      return {
        enabled: Boolean(parsed.enabled),
        allChannels: parsed.all_channels !== false,
        channelIds: Array.isArray(parsed.channel_ids)
          ? parsed.channel_ids.join(',')
          : '',
        channelTypes: Array.isArray(parsed.channel_types)
          ? parsed.channel_types.join(',')
          : '',
        modelPatterns: Array.isArray(parsed.model_patterns)
          ? parsed.model_patterns.join(',')
          : '',
      };
    } catch {
      return {
        enabled: false,
        allChannels: true,
        channelIds: '',
        channelTypes: '',
        modelPatterns: '',
      };
    }
  }, [optionMap]);

  const [globalPassThrough, setGlobalPassThrough] = useState(
    () => optionMap['global.pass_through_request_enabled'] === 'true',
  );
  const [globalDisableStore, setGlobalDisableStore] = useState(
    () =>
      optionMap['global.disable_store'] === 'true' ||
      optionMap.DisableStore === 'true',
  );
  const [thinkingBlacklistJson, setThinkingBlacklistJson] = useState(
    () =>
      optionMap['global.thinking_model_blacklist'] ||
      '["moonshotai/kimi-k2-thinking","kimi-k2-thinking"]',
  );
  const [effortTailIdsJson, setEffortTailIdsJson] = useState(
    () =>
      optionMap['global.effort_tail_model_ids'] ||
      '["gpt-5.1-codex-max","qwen-image-edit-max","qwen-max","stable-diffusion-3-medium","yi-medium"]',
  );
  const [upgradeEnabled, setUpgradeEnabled] = useState(
    initialUpgradePolicy.enabled,
  );
  const [upgradeAllChannels, setUpgradeAllChannels] = useState(
    initialUpgradePolicy.allChannels,
  );
  const [upgradeChannelIds, setUpgradeChannelIds] = useState(
    initialUpgradePolicy.channelIds,
  );
  const [upgradeChannelTypes, setUpgradeChannelTypes] = useState(
    initialUpgradePolicy.channelTypes,
  );
  const [upgradeModelPatterns, setUpgradeModelPatterns] = useState(
    initialUpgradePolicy.modelPatterns,
  );

  const [claudeHeadersJson, setClaudeHeadersJson] = useState(
    () => optionMap['claude.model_headers_settings'] || '{}',
  );
  const [claudeMaxTokensJson, setClaudeMaxTokensJson] = useState(
    () => optionMap['claude.default_max_tokens'] || '{"default":8192}',
  );
  const [claudeThinkingAdapter, setClaudeThinkingAdapter] = useState(
    () => (optionMap['claude.thinking_adapter_enabled'] ?? 'true') !== 'false',
  );
  const [claudeThinkingBudgetPct, setClaudeThinkingBudgetPct] = useState(
    () =>
      optionMap['claude.thinking_adapter_budget_tokens_percentage'] ?? '0.8',
  );

  const [geminiSafetyJson, setGeminiSafetyJson] = useState(
    () => optionMap['gemini.safety_settings'] || '{"default":"OFF"}',
  );
  const [geminiVersionJson, setGeminiVersionJson] = useState(
    () =>
      optionMap['gemini.version_settings'] ||
      '{"default":"v1beta","gemini-1.0-pro":"v1"}',
  );
  const [geminiImagineModelsJson, setGeminiImagineModelsJson] = useState(
    () =>
      optionMap['gemini.supported_imagine_models'] ||
      '["gemini-2.0-flash-exp-image-generation","gemini-2.0-flash-exp","gemini-3-pro-image-preview","gemini-3-pro-image","gemini-2.5-flash-image"]',
  );
  const [geminiThinkingAdapter, setGeminiThinkingAdapter] = useState(
    () => optionMap['gemini.thinking_adapter_enabled'] === 'true',
  );
  const [geminiThinkingBudgetPct, setGeminiThinkingBudgetPct] = useState(
    () =>
      optionMap['gemini.thinking_adapter_budget_tokens_percentage'] ?? '0.6',
  );
  const [geminiThoughtSig, setGeminiThoughtSig] = useState(
    () =>
      (optionMap['gemini.function_call_thought_signature_enabled'] ??
        'true') !== 'false',
  );
  const [geminiRemoveRespId, setGeminiRemoveRespId] = useState(
    () =>
      (optionMap['gemini.remove_function_response_id_enabled'] ?? 'true') !==
      'false',
  );
  const [savingProtocolSettings, setSavingProtocolSettings] = useState(false);

  const handleSaveModelProtocolSettings = async (
    e: FormEvent,
  ): Promise<void> => {
    e.preventDefault();
    const parseIntCsv = (raw: string): number[] =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '')
        .map((s) => Math.trunc(Number(s)))
        .filter((n) => Number.isFinite(n));
    const patterns = upgradeModelPatterns
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');

    const policyPayload = {
      enabled: upgradeEnabled,
      all_channels: upgradeAllChannels,
      ...(upgradeChannelIds.trim() !== ''
        ? {channel_ids: parseIntCsv(upgradeChannelIds)}
        : {}),
      ...(upgradeChannelTypes.trim() !== ''
        ? {channel_types: parseIntCsv(upgradeChannelTypes)}
        : {}),
      model_patterns: patterns,
    };

    setSavingProtocolSettings(true);
    try {
      const res = await api.post<ApiEnvelope<null>>('/api/option/', {
        options: [
          {
            key: 'global.pass_through_request_enabled',
            value: String(globalPassThrough),
          },
          {key: 'global.disable_store', value: String(globalDisableStore)},
          {
            key: 'global.thinking_model_blacklist',
            value: thinkingBlacklistJson.trim(),
          },
          {
            key: 'global.effort_tail_model_ids',
            value: effortTailIdsJson.trim(),
          },
          {
            key: 'global.chat_completions_to_responses_policy',
            value: JSON.stringify(policyPayload),
          },
          {
            key: 'claude.model_headers_settings',
            value: claudeHeadersJson.trim(),
          },
          {
            key: 'claude.default_max_tokens',
            value: claudeMaxTokensJson.trim(),
          },
          {
            key: 'claude.thinking_adapter_enabled',
            value: String(claudeThinkingAdapter),
          },
          {
            key: 'claude.thinking_adapter_budget_tokens_percentage',
            value: claudeThinkingBudgetPct.trim(),
          },
          {key: 'gemini.safety_settings', value: geminiSafetyJson.trim()},
          {key: 'gemini.version_settings', value: geminiVersionJson.trim()},
          {
            key: 'gemini.supported_imagine_models',
            value: geminiImagineModelsJson.trim(),
          },
          {
            key: 'gemini.thinking_adapter_enabled',
            value: String(geminiThinkingAdapter),
          },
          {
            key: 'gemini.thinking_adapter_budget_tokens_percentage',
            value: geminiThinkingBudgetPct.trim(),
          },
          {
            key: 'gemini.function_call_thought_signature_enabled',
            value: String(geminiThoughtSig),
          },
          {
            key: 'gemini.remove_function_response_id_enabled',
            value: String(geminiRemoveRespId),
          },
        ],
      });
      requireServerSuccess(res.data);
      await mutateOptions();
      toast.success(t('Model & protocol settings updated'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setSavingProtocolSettings(false);
    }
  };

  const buildCurrentModelPricingDraft = (): Record<string, unknown> => {
    const draft: Record<string, unknown> = {};
    const configured = entryByModelName.get(
      selectedModelName.trim(),
    )?.configured;
    const taskExpr = configured?.['billing_setting.task_billing_expr'];
    if (taskExpr) draft['billing_setting.task_billing_expr'] = taskExpr;
    if (billingMode === 'tiered_expr') {
      draft['billing_setting.billing_mode'] = billingMode;
      draft['billing_setting.billing_expr'] = billingExprInput.trim();
    } else {
      if (billingMode === 'unit_price')
        draft['billing_setting.billing_mode'] = billingMode;
      for (const key of priceFields) {
        const value = prices[key]?.trim();
        if (value) draft[key] = Number(value);
      }
    }
    return draft;
  };

  const handleSaveBaseSettings = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setSavingBase(true);
    try {
      const res = await api.post<ApiEnvelope<null>>('/api/option/', {
        options: [
          {key: 'QuotaPerUnit', value: quotaPerUnit},
          {key: 'general_setting.quota_display_type', value: quotaDisplayType},
          {key: 'USDExchangeRate', value: usdExchangeRate},
        ],
      });
      requireServerSuccess(res.data);
      applyStatusPayload({
        quota_per_unit: Number(quotaPerUnit),
        quota_display_type: quotaDisplayType,
        usd_exchange_rate: Number(usdExchangeRate),
      });
      await mutateOptions();
      toast.success(t('Settings updated'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setSavingBase(false);
    }
  };

  const handlePreviewPricing = async (): Promise<void> => {
    try {
      const res = await api.post<ApiEnvelope<ModelPricingPreviewDto>>(
        '/api/option/model_pricing/preview',
        {
          model_name: selectedModelName.trim(),
          pricing: buildCurrentModelPricingDraft(),
        },
        {skipErrorHandler: true},
      );
      const preview = requireServerSuccess(res.data).data;
      setPreviewSummary(JSON.stringify(preview?.effective ?? {}));
    } catch (err) {
      handleServerError(err);
    }
  };

  const handleSaveModelPricing = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const trimmedModel = selectedModelName.trim();
    if (!trimmedModel) {
      toast.error(t('Model name is required'));
      return;
    }
    setSavingModelPricing(true);
    setConflictMessage('');
    try {
      const res = await api.post<ApiEnvelope<{updated_models: string[]}>>(
        '/api/option/model_pricing',
        {
          changes: [
            {
              model_name: trimmedModel,
              expected_version: expectedVersion,
              pricing: buildCurrentModelPricingDraft(),
            },
          ],
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      // Clear every cached model page so back navigation cannot reuse a pre-save response.
      await Promise.all([
        mutateSnapshot(),
        mutate(
          (key) =>
            key === '/api/pricing' ||
            (Array.isArray(key) && key[0] === 'admin-models-meta'),
          undefined,
        ),
      ]);
      setPreviewSummary('');
      toast.success(t('Model pricing saved'));
    } catch (err) {
      if (getServerErrorStatus(err) === 409) {
        setConflictMessage(
          getServerErrorMessage(err) ||
            t('Model pricing changed on server; reload before saving'),
        );
      } else {
        handleServerError(err);
      }
    } finally {
      setSavingModelPricing(false);
    }
  };

  const handleReloadAfterConflict = async (): Promise<void> => {
    setConflictMessage('');
    const refreshed = await mutateSnapshot();
    if (refreshed) {
      syncModelFieldsFromSnapshot(selectedModelName, refreshed);
    }
  };

  const handleAddOrUpdateToolPrice = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const key = newToolKey.trim();
    const parsedPrice = Number(newToolPrice);
    if (!key || !Number.isFinite(parsedPrice) || parsedPrice < 0) {
      toast.error(t('Invalid tool price entry'));
      return;
    }
    const nextPrices = {...toolPrices, [key]: parsedPrice};
    setSavingTools(true);
    try {
      const res = await api.post<ApiEnvelope<null>>('/api/option/', {
        key: 'tool_price_setting.prices',
        value: JSON.stringify(nextPrices),
      });
      requireServerSuccess(res.data);
      setToolPrices(nextPrices);
      setNewToolKey('');
      setNewToolPrice('');
      await mutateOptions();
      toast.success(t('Tool prices updated'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setSavingTools(false);
    }
  };

  const handleDeleteToolPrice = async (keyToRemove: string): Promise<void> => {
    const nextPrices = {...toolPrices};
    delete nextPrices[keyToRemove];
    setSavingTools(true);
    try {
      const res = await api.post<ApiEnvelope<null>>('/api/option/', {
        key: 'tool_price_setting.prices',
        value: JSON.stringify(nextPrices),
      });
      requireServerSuccess(res.data);
      setToolPrices(nextPrices);
      await mutateOptions();
      toast.success(t('Tool prices updated'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setSavingTools(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <Heading as="h1" size="large">
          {t('System Settings')}
        </Heading>
        <Text className="text-ink-muted">
          {t('Configure usage units, model prices, and tool costs.')}
        </Text>
      </div>

      <SystemSettingsCategoryDirectory />

      {/* 1. Usage display */}
      <Card className="p-5">
        <form
          onSubmit={(e) => void handleSaveBaseSettings(e)}
          className="space-y-4"
        >
          <Heading as="h2" size="medium">
            {t('Usage and currency display')}
          </Heading>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <FormControl>
              <FormControl.Label>
                {t('Quota Per Unit ($1 USD)')}
              </FormControl.Label>
              <TextInput
                aria-label="QuotaPerUnit"
                value={quotaPerUnit}
                onChange={(e) => setQuotaPerUnit(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Quota Display Type')}</FormControl.Label>
              <NativeSelect
                aria-label="QuotaDisplayType"
                value={quotaDisplayType}
                onChange={(e) =>
                  setQuotaDisplayType(
                    e.target.value as 'USD' | 'CNY' | 'TOKENS' | 'CUSTOM',
                  )
                }
              >
                <option value="USD">{t('USD')}</option>
                <option value="CNY">{t('CNY')}</option>
                <option value="TOKENS">{t('TOKENS')}</option>
                <option value="CUSTOM">{t('CUSTOM')}</option>
              </NativeSelect>
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('USD Exchange Rate')}</FormControl.Label>
              <TextInput
                aria-label="USDExchangeRate"
                value={usdExchangeRate}
                onChange={(e) => setUsdExchangeRate(e.target.value)}
              />
            </FormControl>
          </div>

          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              disabled={savingBase}
              data-testid="save-base-billing-btn"
            >
              {t('Save Billing Settings')}
            </Button>
          </div>
        </form>
      </Card>

      {/* Model pricing editor */}
      <Card className="p-5">
        <form
          onSubmit={(e) => void handleSaveModelPricing(e)}
          onChange={() => setPreviewSummary('')}
          className="space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <Heading as="h2" size="medium">
                {t('Model Pricing Editor')}
              </Heading>
              <Text size="small" className="text-ink-muted">
                {t('Version Hash')}:{' '}
                <code data-testid="model-pricing-version">
                  {expectedVersion ? `${expectedVersion.slice(0, 12)}...` : '—'}
                </code>
              </Text>
            </div>
          </div>

          {conflictMessage && (
            <div
              role="alert"
              data-testid="model-pricing-conflict-banner"
              className="flex flex-wrap items-center justify-between gap-3 rounded border border-danger bg-danger/10 p-3"
            >
              <Text className="text-sm font-medium text-danger">
                {conflictMessage}
              </Text>
              <Button
                type="button"
                size="small"
                variant="default"
                onClick={() => void handleReloadAfterConflict()}
                data-testid="reload-pricing-conflict-btn"
              >
                {t('Reload Snapshot')}
              </Button>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <FormControl>
              <FormControl.Label>
                {t('Select Configured Model')}
              </FormControl.Label>
              <NativeSelect
                aria-label="SelectConfiguredModel"
                value={
                  entryByModelName.has(selectedModelName)
                    ? selectedModelName
                    : '__custom__'
                }
                onChange={(e) => {
                  handleSelectModelName(
                    e.target.value === '__custom__' ? '' : e.target.value,
                  );
                }}
              >
                <option value="__custom__">{t('Custom / New Model')}</option>
                {pricingSnapshot.entries.map((entry) => (
                  <option key={entry.model_name} value={entry.model_name}>
                    {entry.model_name}
                  </option>
                ))}
              </NativeSelect>
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Model Name')}</FormControl.Label>
              <TextInput
                aria-label="PricingModelName"
                block
                value={selectedModelName}
                onChange={(e) => handleSelectModelName(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Billing Mode')}</FormControl.Label>
              <NativeSelect
                aria-label="PricingBillingMode"
                value={billingMode}
                onChange={(e) => setBillingMode(e.target.value as BillingMode)}
              >
                <option value="unit_price">{t('Per 1M tokens')} (USD)</option>
                <option value="fixed_price">{t('Per Request')}</option>
                <option value="tiered_expr">{t('Tiered Expression')}</option>
              </NativeSelect>
            </FormControl>
          </div>

          {billingMode !== 'tiered_expr' ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {priceFields.map((key) => (
                <FormControl key={key}>
                  <FormControl.Label>{labels[key]}</FormControl.Label>
                  <TextInput
                    type="number"
                    min={0}
                    step="any"
                    block
                    required={
                      key === 'InputPrice' ||
                      key === 'OutputPrice' ||
                      key === 'ModelPrice'
                    }
                    aria-label={`Pricing${key}`}
                    value={prices[key] ?? ''}
                    onChange={(e) =>
                      setPrices({...prices, [key]: e.target.value})
                    }
                  />
                </FormControl>
              ))}
            </div>
          ) : (
            <FormControl>
              <FormControl.Label>{t('Billing Expression')}</FormControl.Label>
              <Textarea
                aria-label="PricingBillingExpr"
                rows={3}
                value={billingExprInput}
                onChange={(e) => setBillingExprInput(e.target.value)}
                placeholder='tier("base", p * 2.5 + c * 10)'
              />
            </FormControl>
          )}

          {previewSummary && (
            <div
              className="rounded bg-canvas p-3 font-mono text-xs break-all text-ink"
              data-testid="model-pricing-preview-box"
            >
              {previewSummary}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="default"
              onClick={() => void handlePreviewPricing()}
              data-testid="preview-model-pricing-btn"
            >
              {t('Preview')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={savingModelPricing}
              data-testid="save-model-pricing-btn"
            >
              {t('Save Model Pricing')}
            </Button>
          </div>
        </form>
      </Card>
      {billingMode === 'tiered_expr' && (
        <AdvancedPricingWorkbench
          key={selectedModelName}
          currentExpr={billingExprInput}
        />
      )}

      {/* 3. Tool Call Price Overrides */}
      <Card className="space-y-4 p-5">
        <Heading as="h2" size="medium">
          {t('Tool Call Price Overrides ($ / 1K Calls)')}
        </Heading>

        <form
          onSubmit={(e) => void handleAddOrUpdateToolPrice(e)}
          className="grid grid-cols-1 gap-3 sm:grid-cols-3"
        >
          <FormControl>
            <FormControl.Label>{t('Tool Key / Prefix Rule')}</FormControl.Label>
            <TextInput
              aria-label="ToolPriceKey"
              value={newToolKey}
              onChange={(e) => setNewToolKey(e.target.value)}
              placeholder={t('e.g. my_custom_tool or web_search:gpt-4o*')}
            />
          </FormControl>

          <FormControl>
            <FormControl.Label>{t('Price ($ / 1K Calls)')}</FormControl.Label>
            <TextInput
              aria-label="ToolPriceValue"
              value={newToolPrice}
              onChange={(e) => setNewToolPrice(e.target.value)}
              placeholder={t('e.g. {{value}}', {value: '15'})}
            />
          </FormControl>

          <div className="flex items-end">
            <Button
              type="submit"
              variant="primary"
              disabled={savingTools}
              data-testid="add-tool-price-btn"
            >
              {t('Save Tool Rule')}
            </Button>
          </div>
        </form>

        <div className="divide-y divide-line rounded border border-line">
          {Object.keys(toolPrices).length === 0 ? (
            <div className="p-3 text-sm text-ink-muted">
              {t(
                'Using built-in default tool prices (no custom overrides configured).',
              )}
            </div>
          ) : (
            Object.entries(toolPrices)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([ruleKey, price]) => (
                <div
                  key={ruleKey}
                  className="flex items-center justify-between px-3 py-2 text-sm"
                  data-testid={`tool-price-row-${ruleKey}`}
                >
                  <div className="flex items-center gap-2">
                    <code className="font-mono text-ink">{ruleKey}</code>
                    <Badge variant="outline" size="small">
                      ${price} / 1K
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    size="small"
                    variant="danger"
                    onClick={() => void handleDeleteToolPrice(ruleKey)}
                    aria-label={`${t('Remove')} ${ruleKey}`}
                  >
                    {t('Delete')}
                  </Button>
                </div>
              ))
          )}
        </div>
      </Card>

      {/* 4. Phase 5 Model & Protocol Settings (`model_setting.global`, `claude`, `gemini`) */}
      <Card className="space-y-4 p-5">
        <Heading as="h2" size="medium">
          {t('Model & Protocol Settings')}
        </Heading>

        <form
          onSubmit={(e) => void handleSaveModelProtocolSettings(e)}
          className="space-y-4"
          data-testid="model-protocol-settings-form"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded border border-line px-3 py-2">
              <Text size="small">{t('Global Passthrough Mode')}</Text>
              <ToggleSwitch
                aria-label="GlobalPassThroughSwitch"
                checked={globalPassThrough}
                onCheckedChange={setGlobalPassThrough}
              />
            </div>

            <div className="flex items-center justify-between rounded border border-line px-3 py-2">
              <Text size="small">{t('Global Disable Store')}</Text>
              <ToggleSwitch
                aria-label="GlobalDisableStoreSwitch"
                checked={globalDisableStore}
                onCheckedChange={setGlobalDisableStore}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormControl>
              <FormControl.Label>
                {t('Thinking Model Blacklist (JSON array)')}
              </FormControl.Label>
              <Textarea
                aria-label="ThinkingModelBlacklist"
                rows={2}
                value={thinkingBlacklistJson}
                onChange={(e) => setThinkingBlacklistJson(e.target.value)}
                block
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>
                {t('Effort Tail Model IDs (JSON array)')}
              </FormControl.Label>
              <Textarea
                aria-label="EffortTailModelIds"
                rows={2}
                value={effortTailIdsJson}
                onChange={(e) => setEffortTailIdsJson(e.target.value)}
                block
              />
            </FormControl>
          </div>

          <div className="space-y-3 rounded border border-line p-3">
            <div className="flex items-center justify-between">
              <Text weight="medium" size="small">
                {t('Auto-Upgrade Chat/Claude to Responses')}
              </Text>
              <ToggleSwitch
                aria-label="ChatToResponsesUpgradeSwitch"
                checked={upgradeEnabled}
                onCheckedChange={setUpgradeEnabled}
              />
            </div>
            <div className="flex items-center justify-between">
              <Text size="small">{t('Match All Channels')}</Text>
              <ToggleSwitch
                aria-label="ChatToResponsesAllChannelsSwitch"
                checked={upgradeAllChannels}
                onCheckedChange={setUpgradeAllChannels}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <FormControl>
                <FormControl.Label>
                  {t('Model Regex Patterns (comma-separated)')}
                </FormControl.Label>
                <TextInput
                  aria-label="ChatToResponsesModelPatterns"
                  value={upgradeModelPatterns}
                  onChange={(e) => setUpgradeModelPatterns(e.target.value)}
                  placeholder="^gpt-5.*,^o[34].*"
                  block
                />
              </FormControl>
              <FormControl>
                <FormControl.Label>{t('Channel IDs (CSV)')}</FormControl.Label>
                <TextInput
                  aria-label="ChatToResponsesChannelIds"
                  value={upgradeChannelIds}
                  onChange={(e) => setUpgradeChannelIds(e.target.value)}
                  placeholder="1,2"
                  disabled={upgradeAllChannels}
                  block
                />
              </FormControl>
              <FormControl>
                <FormControl.Label>
                  {t('Channel Types (CSV)')}
                </FormControl.Label>
                <TextInput
                  aria-label="ChatToResponsesChannelTypes"
                  value={upgradeChannelTypes}
                  onChange={(e) => setUpgradeChannelTypes(e.target.value)}
                  placeholder="1,57"
                  disabled={upgradeAllChannels}
                  block
                />
              </FormControl>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormControl>
              <FormControl.Label>
                {t('Claude Model Headers Settings (JSON)')}
              </FormControl.Label>
              <Textarea
                aria-label="ClaudeModelHeadersSettings"
                rows={2}
                value={claudeHeadersJson}
                onChange={(e) => setClaudeHeadersJson(e.target.value)}
                block
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>
                {t('Claude Default Max Tokens (JSON)')}
              </FormControl.Label>
              <Textarea
                aria-label="ClaudeDefaultMaxTokens"
                rows={2}
                value={claudeMaxTokensJson}
                onChange={(e) => setClaudeMaxTokensJson(e.target.value)}
                block
              />
            </FormControl>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded border border-line px-3 py-2">
              <Text size="small">{t('Claude Thinking Adapter Enabled')}</Text>
              <ToggleSwitch
                aria-label="ClaudeThinkingAdapterSwitch"
                checked={claudeThinkingAdapter}
                onCheckedChange={setClaudeThinkingAdapter}
              />
            </div>

            <FormControl>
              <FormControl.Label>
                {t('Claude Thinking Budget Percentage')}
              </FormControl.Label>
              <TextInput
                aria-label="ClaudeThinkingBudgetPercentage"
                value={claudeThinkingBudgetPct}
                onChange={(e) => setClaudeThinkingBudgetPct(e.target.value)}
                block
              />
            </FormControl>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FormControl>
              <FormControl.Label>
                {t('Gemini Safety Settings (JSON)')}
              </FormControl.Label>
              <Textarea
                aria-label="GeminiSafetySettings"
                rows={2}
                value={geminiSafetyJson}
                onChange={(e) => setGeminiSafetyJson(e.target.value)}
                block
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>
                {t('Gemini Version Settings (JSON)')}
              </FormControl.Label>
              <Textarea
                aria-label="GeminiVersionSettings"
                rows={2}
                value={geminiVersionJson}
                onChange={(e) => setGeminiVersionJson(e.target.value)}
                block
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>
                {t('Gemini Supported Imagine Models (JSON array)')}
              </FormControl.Label>
              <Textarea
                aria-label="GeminiSupportedImagineModels"
                rows={2}
                value={geminiImagineModelsJson}
                onChange={(e) => setGeminiImagineModelsJson(e.target.value)}
                block
              />
            </FormControl>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded border border-line px-3 py-2">
              <Text size="small">{t('Gemini Thinking Adapter Enabled')}</Text>
              <ToggleSwitch
                aria-label="GeminiThinkingAdapterSwitch"
                checked={geminiThinkingAdapter}
                onCheckedChange={setGeminiThinkingAdapter}
              />
            </div>

            <FormControl>
              <FormControl.Label>
                {t('Gemini Thinking Budget Percentage')}
              </FormControl.Label>
              <TextInput
                aria-label="GeminiThinkingBudgetPercentage"
                value={geminiThinkingBudgetPct}
                onChange={(e) => setGeminiThinkingBudgetPct(e.target.value)}
                block
              />
            </FormControl>

            <div className="flex items-center justify-between rounded border border-line px-3 py-2">
              <Text size="small">{t('Gemini Thought Signature Enabled')}</Text>
              <ToggleSwitch
                aria-label="GeminiThoughtSignatureSwitch"
                checked={geminiThoughtSig}
                onCheckedChange={setGeminiThoughtSig}
              />
            </div>

            <div className="flex items-center justify-between rounded border border-line px-3 py-2">
              <Text size="small">{t('Gemini Strip Function Response ID')}</Text>
              <ToggleSwitch
                aria-label="GeminiRemoveFunctionResponseIdSwitch"
                checked={geminiRemoveRespId}
                onCheckedChange={setGeminiRemoveRespId}
              />
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              disabled={savingProtocolSettings}
              data-testid="save-model-protocol-settings-btn"
            >
              {t('Save Model & Protocol Settings')}
            </Button>
          </div>
        </form>
      </Card>

      <SecurityAuthSettingsCard
        optionMap={optionMap}
        onOptionsSaved={async () => {
          await mutateOptions();
        }}
      />
    </div>
  );
}
