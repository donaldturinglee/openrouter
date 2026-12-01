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
import useSWR from 'swr';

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
  cache_write_mode?: string;
}

interface ModelPricingSnapshotDto {
  entries: ModelPricingEntryDto[];
  options: Record<string, string>;
  empty_version: string;
}

interface ModelPricingPreviewDto {
  effective?: Record<string, unknown>;
  cache_write_mode?: string;
  billing_details?: Record<string, unknown>;
}

interface ModelPricingConvertDto {
  expression?: string;
  unsupported_reason?: string;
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
 * base quota & pre-consume rules, group pricing, optimistic-locked model pricing (`ExpectedVersion`),
 * legacy ratio reset, and custom/built-in tool call price overrides.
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

function readConfiguredFields(entry: ModelPricingEntryDto | undefined): {
  billingMode: 'ratio' | 'tiered_expr';
  modelRatio: string;
  modelPrice: string;
  completionRatio: string;
  cacheRatio: string;
  createCacheRatio: string;
  billingExpr: string;
} {
  if (!entry) {
    return {
      billingMode: 'ratio',
      modelRatio: '',
      modelPrice: '',
      completionRatio: '',
      cacheRatio: '',
      createCacheRatio: '',
      billingExpr: '',
    };
  }
  const cfg = entry.configured;
  return {
    billingMode:
      cfg['billing_setting.billing_mode'] === 'tiered_expr'
        ? 'tiered_expr'
        : 'ratio',
    modelRatio:
      typeof cfg.ModelRatio === 'number' ? String(cfg.ModelRatio) : '',
    modelPrice:
      typeof cfg.ModelPrice === 'number' ? String(cfg.ModelPrice) : '',
    completionRatio:
      typeof cfg.CompletionRatio === 'number'
        ? String(cfg.CompletionRatio)
        : '',
    cacheRatio:
      typeof cfg.CacheRatio === 'number' ? String(cfg.CacheRatio) : '',
    createCacheRatio:
      typeof cfg.CreateCacheRatio === 'number'
        ? String(cfg.CreateCacheRatio)
        : '',
    billingExpr:
      typeof cfg['billing_setting.billing_expr'] === 'string'
        ? cfg['billing_setting.billing_expr']
        : '',
  };
}

function SystemSettingsWorkbench(props: {
  optionMap: Record<string, string>;
  pricingSnapshot: ModelPricingSnapshotDto;
  mutateOptions: () => Promise<Record<string, string> | undefined>;
  mutateSnapshot: () => Promise<ModelPricingSnapshotDto | undefined>;
}) {
  const {optionMap, pricingSnapshot, mutateOptions, mutateSnapshot} = props;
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

  // 1. Base quota & violation settings state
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
  const [exposeRatioEnabled, setExposeRatioEnabled] = useState(
    () => optionMap.ExposeRatioEnabled === 'true',
  );
  const [selfUseModeEnabled, setSelfUseModeEnabled] = useState(
    () => optionMap.SelfUseModeEnabled === 'true',
  );
  const [enableFreeModelPreConsume, setEnableFreeModelPreConsume] = useState(
    () =>
      (optionMap['quota_setting.enable_free_model_pre_consume'] ?? 'true') ===
      'true',
  );
  const [trustQuotaUsd, setTrustQuotaUsd] = useState(
    () => optionMap['quota_setting.trust_quota_usd'] ?? '10',
  );
  const [preConsumeMultiplier, setPreConsumeMultiplier] = useState(
    () => optionMap['quota_setting.pre_consume_multiplier'] ?? '1',
  );
  const [violationEnabled, setViolationEnabled] = useState(
    () => (optionMap['grok.violation_deduction_enabled'] ?? 'true') === 'true',
  );
  const [violationAmount, setViolationAmount] = useState(
    () => optionMap['grok.violation_deduction_amount'] ?? '0.05',
  );
  const [savingBase, setSavingBase] = useState(false);

  // 2. Group ratio settings state
  const [groupRatioJson, setGroupRatioJson] = useState(
    () => optionMap.GroupRatio || '{"default":1,"vip":1,"svip":1}',
  );
  const [groupGroupRatioJson, setGroupGroupRatioJson] = useState(
    () => optionMap.GroupGroupRatio || '{"vip":{"edit_this":0.9}}',
  );
  const [usableGroupsJson, setUsableGroupsJson] = useState(
    () =>
      optionMap.UserUsableGroups ||
      '{"default":"Default group","vip":"VIP group"}',
  );
  const [savingGroups, setSavingGroups] = useState(false);

  // 3. Model pricing editor state
  const initialModel = pricingSnapshot.entries[0]?.model_name ?? 'gpt-4o';
  const initialFields = readConfiguredFields(
    entryByModelName.get(initialModel),
  );
  const [selectedModelName, setSelectedModelName] = useState(initialModel);
  const [billingMode, setBillingMode] = useState<'ratio' | 'tiered_expr'>(
    initialFields.billingMode,
  );
  const [modelRatioInput, setModelRatioInput] = useState(
    initialFields.modelRatio,
  );
  const [modelPriceInput, setModelPriceInput] = useState(
    initialFields.modelPrice,
  );
  const [completionRatioInput, setCompletionRatioInput] = useState(
    initialFields.completionRatio,
  );
  const [cacheRatioInput, setCacheRatioInput] = useState(
    initialFields.cacheRatio,
  );
  const [createCacheRatioInput, setCreateCacheRatioInput] = useState(
    initialFields.createCacheRatio,
  );
  const [billingExprInput, setBillingExprInput] = useState(
    initialFields.billingExpr,
  );
  const [previewSummary, setPreviewSummary] = useState<string>('');
  const [conflictMessage, setConflictMessage] = useState<string>('');
  const [savingModelPricing, setSavingModelPricing] = useState(false);
  const [resettingRatios, setResettingRatios] = useState(false);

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
    setModelRatioInput(next.modelRatio);
    setModelPriceInput(next.modelPrice);
    setCompletionRatioInput(next.completionRatio);
    setCacheRatioInput(next.cacheRatio);
    setCreateCacheRatioInput(next.createCacheRatio);
    setBillingExprInput(next.billingExpr);
  };

  const handleSelectModelName = (nextName: string): void => {
    setSelectedModelName(nextName);
    setConflictMessage('');
    setPreviewSummary('');
    syncModelFieldsFromSnapshot(nextName, pricingSnapshot);
  };

  // 4. Tool price overrides state
  const [toolPrices, setToolPrices] = useState<Record<string, number>>(() =>
    parseToolPricesMap(optionMap['tool_price_setting.prices']),
  );
  const [newToolKey, setNewToolKey] = useState('');
  const [newToolPrice, setNewToolPrice] = useState('');
  const [savingTools, setSavingTools] = useState(false);

  const buildCurrentModelPricingDraft = (): Record<string, unknown> => {
    const draft: Record<string, unknown> = {
      'billing_setting.billing_mode': billingMode,
    };
    if (modelRatioInput.trim() !== '') {
      draft.ModelRatio = Number(modelRatioInput);
    }
    if (modelPriceInput.trim() !== '') {
      draft.ModelPrice = Number(modelPriceInput);
    }
    if (completionRatioInput.trim() !== '') {
      draft.CompletionRatio = Number(completionRatioInput);
    }
    if (cacheRatioInput.trim() !== '') {
      draft.CacheRatio = Number(cacheRatioInput);
    }
    if (createCacheRatioInput.trim() !== '') {
      draft.CreateCacheRatio = Number(createCacheRatioInput);
    }
    if (billingExprInput.trim() !== '') {
      draft['billing_setting.billing_expr'] = billingExprInput.trim();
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
          {key: 'ExposeRatioEnabled', value: exposeRatioEnabled},
          {key: 'SelfUseModeEnabled', value: selfUseModeEnabled},
          {
            key: 'quota_setting.enable_free_model_pre_consume',
            value: enableFreeModelPreConsume,
          },
          {key: 'quota_setting.trust_quota_usd', value: trustQuotaUsd},
          {
            key: 'quota_setting.pre_consume_multiplier',
            value: preConsumeMultiplier,
          },
          {
            key: 'grok.violation_deduction_enabled',
            value: violationEnabled,
          },
          {key: 'grok.violation_deduction_amount', value: violationAmount},
        ],
      });
      requireServerSuccess(res.data);
      applyStatusPayload({
        quota_per_unit: Number(quotaPerUnit),
        quota_display_type: quotaDisplayType,
        usd_exchange_rate: Number(usdExchangeRate),
        self_use_mode_enabled: selfUseModeEnabled,
      });
      await mutateOptions();
      toast.success(t('Settings updated'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setSavingBase(false);
    }
  };

  const handleSaveGroupSettings = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setSavingGroups(true);
    try {
      const res = await api.post<ApiEnvelope<null>>('/api/option/', {
        options: [
          {key: 'GroupRatio', value: groupRatioJson},
          {key: 'GroupGroupRatio', value: groupGroupRatioJson},
          {key: 'UserUsableGroups', value: usableGroupsJson},
        ],
      });
      requireServerSuccess(res.data);
      await mutateOptions();
      toast.success(t('Group pricing updated'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setSavingGroups(false);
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

  const handleConvertPricing = async (): Promise<void> => {
    try {
      const res = await api.post<ApiEnvelope<ModelPricingConvertDto>>(
        '/api/option/model_pricing/convert',
        {
          model_name: selectedModelName.trim(),
          pricing: buildCurrentModelPricingDraft(),
        },
        {skipErrorHandler: true},
      );
      const converted = requireServerSuccess(res.data).data;
      if (converted?.unsupported_reason) {
        toast.error(converted.unsupported_reason);
        return;
      }
      if (converted?.expression) {
        setBillingMode('tiered_expr');
        setBillingExprInput(converted.expression);
        toast.success(t('Converted to billing expression'));
      }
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
      await mutateSnapshot();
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

  const handleResetModelRatios = async (): Promise<void> => {
    setResettingRatios(true);
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/option/rest_model_ratio',
      );
      requireServerSuccess(res.data);
      await Promise.all([mutateOptions(), mutateSnapshot()]);
      toast.success(t('Model ratios reset'));
    } catch (err) {
      handleServerError(err);
    } finally {
      setResettingRatios(false);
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
          {t(
            'Configure base quota units, pre-consumption safety thresholds, group multipliers, optimistic-locked model pricing, and tool surcharges.',
          )}
        </Text>
      </div>

      {/* 1. Base Quota, Pre-Consume & Violation Fee */}
      <Card className="p-5">
        <form
          onSubmit={(e) => void handleSaveBaseSettings(e)}
          className="space-y-4"
        >
          <Heading as="h2" size="medium">
            {t('Quota, Display & Pre-Consumption Safety')}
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
                <option value="USD">USD</option>
                <option value="CNY">CNY</option>
                <option value="TOKENS">TOKENS</option>
                <option value="CUSTOM">CUSTOM</option>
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

            <FormControl>
              <FormControl.Label>
                {t('Trust Quota Threshold (USD)')}
              </FormControl.Label>
              <TextInput
                aria-label="TrustQuotaUSD"
                value={trustQuotaUsd}
                onChange={(e) => setTrustQuotaUsd(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>
                {t('Pre-Consume Multiplier')}
              </FormControl.Label>
              <TextInput
                aria-label="PreConsumeMultiplier"
                value={preConsumeMultiplier}
                onChange={(e) => setPreConsumeMultiplier(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>
                {t('Grok Violation Fee (USD)')}
              </FormControl.Label>
              <TextInput
                aria-label="ViolationDeductionAmount"
                value={violationAmount}
                onChange={(e) => setViolationAmount(e.target.value)}
              />
            </FormControl>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex items-center justify-between rounded border border-line p-3">
              <Text size="small">{t('Expose Ratio API')}</Text>
              <Switch
                aria-label="ExposeRatioEnabled"
                checked={exposeRatioEnabled}
                onCheckedChange={setExposeRatioEnabled}
              />
            </div>

            <div className="flex items-center justify-between rounded border border-line p-3">
              <Text size="small">{t('Self-Use Mode')}</Text>
              <Switch
                aria-label="SelfUseModeEnabled"
                checked={selfUseModeEnabled}
                onCheckedChange={setSelfUseModeEnabled}
              />
            </div>

            <div className="flex items-center justify-between rounded border border-line p-3">
              <Text size="small">{t('Pre-Consume Free Models')}</Text>
              <Switch
                aria-label="EnableFreeModelPreConsume"
                checked={enableFreeModelPreConsume}
                onCheckedChange={setEnableFreeModelPreConsume}
              />
            </div>

            <div className="flex items-center justify-between rounded border border-line p-3">
              <Text size="small">{t('Grok Violation Fee Enabled')}</Text>
              <Switch
                aria-label="ViolationDeductionEnabled"
                checked={violationEnabled}
                onCheckedChange={setViolationEnabled}
              />
            </div>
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

      {/* 2. Group Ratios */}
      <Card className="p-5">
        <form
          onSubmit={(e) => void handleSaveGroupSettings(e)}
          className="space-y-4"
        >
          <Heading as="h2" size="medium">
            {t('Group Ratios & Usable Groups')}
          </Heading>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <FormControl>
              <FormControl.Label>GroupRatio (JSON)</FormControl.Label>
              <Textarea
                aria-label="GroupRatio"
                rows={4}
                value={groupRatioJson}
                onChange={(e) => setGroupRatioJson(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>GroupGroupRatio (JSON)</FormControl.Label>
              <Textarea
                aria-label="GroupGroupRatio"
                rows={4}
                value={groupGroupRatioJson}
                onChange={(e) => setGroupGroupRatioJson(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>UserUsableGroups (JSON)</FormControl.Label>
              <Textarea
                aria-label="UserUsableGroups"
                rows={4}
                value={usableGroupsJson}
                onChange={(e) => setUsableGroupsJson(e.target.value)}
              />
            </FormControl>
          </div>
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              disabled={savingGroups}
              data-testid="save-group-ratios-btn"
            >
              {t('Save Group Settings')}
            </Button>
          </div>
        </form>
      </Card>

      {/* 3. Optimistic-Locked Model Pricing Editor */}
      <Card className="p-5">
        <form
          onSubmit={(e) => void handleSaveModelPricing(e)}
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
            <Button
              type="button"
              variant="danger"
              size="small"
              disabled={resettingRatios}
              onClick={() => void handleResetModelRatios()}
              data-testid="reset-model-ratios-btn"
            >
              {t('Reset Model Ratios')}
            </Button>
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
                  if (e.target.value !== '__custom__') {
                    handleSelectModelName(e.target.value);
                  }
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
                value={selectedModelName}
                onChange={(e) => handleSelectModelName(e.target.value)}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Billing Mode')}</FormControl.Label>
              <NativeSelect
                aria-label="PricingBillingMode"
                value={billingMode}
                onChange={(e) =>
                  setBillingMode(e.target.value as 'ratio' | 'tiered_expr')
                }
              >
                <option value="ratio">{t('Legacy Ratio / Per-Call')}</option>
                <option value="tiered_expr">{t('Tiered Expression')}</option>
              </NativeSelect>
            </FormControl>
          </div>

          {billingMode === 'ratio' ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <FormControl>
                <FormControl.Label>ModelRatio</FormControl.Label>
                <TextInput
                  aria-label="PricingModelRatio"
                  value={modelRatioInput}
                  onChange={(e) => setModelRatioInput(e.target.value)}
                  placeholder="e.g. 1.25"
                />
              </FormControl>

              <FormControl>
                <FormControl.Label>ModelPrice (USD)</FormControl.Label>
                <TextInput
                  aria-label="PricingModelPrice"
                  value={modelPriceInput}
                  onChange={(e) => setModelPriceInput(e.target.value)}
                  placeholder="Optional per-call"
                />
              </FormControl>

              <FormControl>
                <FormControl.Label>CompletionRatio</FormControl.Label>
                <TextInput
                  aria-label="PricingCompletionRatio"
                  value={completionRatioInput}
                  onChange={(e) => setCompletionRatioInput(e.target.value)}
                  placeholder="e.g. 4"
                />
              </FormControl>

              <FormControl>
                <FormControl.Label>CacheRatio</FormControl.Label>
                <TextInput
                  aria-label="PricingCacheRatio"
                  value={cacheRatioInput}
                  onChange={(e) => setCacheRatioInput(e.target.value)}
                  placeholder="e.g. 0.5"
                />
              </FormControl>

              <FormControl>
                <FormControl.Label>CreateCacheRatio</FormControl.Label>
                <TextInput
                  aria-label="PricingCreateCacheRatio"
                  value={createCacheRatioInput}
                  onChange={(e) => setCreateCacheRatioInput(e.target.value)}
                  placeholder="e.g. 1.25"
                />
              </FormControl>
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
              className="rounded bg-canvas p-3 font-mono text-xs text-ink"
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
            {billingMode === 'ratio' && (
              <Button
                type="button"
                variant="default"
                onClick={() => void handleConvertPricing()}
                data-testid="convert-model-pricing-btn"
              >
                {t('Convert to Expression')}
              </Button>
            )}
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

      {/* 4. Tool Call Price Overrides */}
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
              placeholder="e.g. my_custom_tool or web_search:gpt-4o*"
            />
          </FormControl>

          <FormControl>
            <FormControl.Label>{t('Price ($ / 1K Calls)')}</FormControl.Label>
            <TextInput
              aria-label="ToolPriceValue"
              value={newToolPrice}
              onChange={(e) => setNewToolPrice(e.target.value)}
              placeholder="e.g. 15"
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
                    variant="invisible"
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
    </div>
  );
}
