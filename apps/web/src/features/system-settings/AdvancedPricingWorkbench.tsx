import {
  Badge,
  Button,
  Card,
  Checkbox,
  FormControl,
  Heading,
  NativeSelect,
  Separator,
  Text,
  TextInput,
  Textarea,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatNumber, formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';

interface RuleDraftItem {
  id: string;
  probeType: 'param' | 'header' | 'hour' | 'weekday';
  probeKey: string;
  operator: '==' | '!=' | '>=' | '<=';
  compareValue: string;
  multiplier: string;
}

interface SimulationOutputDto {
  expression: string;
  excluded_tokens: Record<string, unknown>;
  raw_cost: number;
  matched_tier: string;
  billing_unit: 'token' | 'request';
  fixed_price?: number;
  request_rules: Array<{condition: string; factor: number; matched: boolean}>;
  quota_before_group: number;
  quota_after_group: number;
}

interface SyncChannelDto {
  id: number;
  name: string;
  base_url: string;
  default_endpoint: string;
  is_preset: boolean;
  has_key: boolean;
}

interface SyncDiffItemDto {
  model_name: string;
  upstream_id: number;
  upstream_name: string;
  format: string;
  low_confidence: boolean;
  confidence: 'high' | 'low';
  suppressed_by_tiered_expr: boolean;
  diffs: Array<{field: string; local_value: unknown; upstream_value: unknown}>;
  suggested_pricing: Record<string, unknown>;
}

interface SyncFetchResultDto {
  items: SyncDiffItemDto[];
  test_results: Array<{
    id: number;
    name: string;
    status: 'success' | 'error';
    format?: string;
    model_count: number;
    diff_count: number;
    error?: string;
  }>;
}

function buildRuleConditionText(rule: RuleDraftItem): string {
  const key = rule.probeKey.trim() || 'UTC';
  const left =
    rule.probeType === 'param' || rule.probeType === 'header'
      ? `${rule.probeType}(${JSON.stringify(key)})`
      : `${rule.probeType}(${JSON.stringify(key)})`;
  const valTrim = rule.compareValue.trim();
  const right =
    rule.probeType === 'hour' ||
    rule.probeType === 'weekday' ||
    /^\d+(\.\d+)?$/.test(valTrim)
      ? valTrim || '0'
      : JSON.stringify(valTrim);
  const mult =
    Number(rule.multiplier) >= 0 ? rule.multiplier.trim() || '1' : '1';
  return `(${left} ${rule.operator} ${right} ? ${mult} : 1)`;
}

/**
 * Phase 7 Advanced Pricing & Monetization Compliance Workbench (`ROADMAP.md:324`):
 * - Root browser-session Payment Compliance Gate (`POST /api/option/payment_compliance`)
 * - Visual request-rule condition composer (`(${base}) * ${rules}`)
 * - Live AST billing simulator (`POST /api/option/model_pricing/simulate`)
 * - Concurrent 4-format Upstream Price Sync diff panel (`GET /api/ratio_sync/channels`, `POST /api/ratio_sync/fetch`)
 */
export function AdvancedPricingWorkbench(props: {
  optionMap: Record<string, string>;
  selectedModelName: string;
  currentExpr: string;
  onApplyComposedExpression: (expr: string) => void;
  onMutateOptions: () => Promise<unknown>;
  onMutateSnapshot: () => Promise<unknown>;
  entryVersionByModel: Map<string, string>;
  emptyVersion: string;
}) {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);

  // 1. Payment Compliance Gate
  const isComplianceConfirmed =
    props.optionMap['payment_setting.compliance_confirmed'] === 'true' &&
    props.optionMap['payment_setting.compliance_terms_version'] === 'v1';
  const [confirmingCompliance, setConfirmingCompliance] = useState(false);

  const handleConfirmCompliance = async () => {
    setConfirmingCompliance(true);
    try {
      const res = await api.post<ApiEnvelope<unknown>>(
        '/api/option/payment_compliance',
        {confirmed: true, terms_version: 'v1'},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      await props.onMutateOptions();
      toast.success(t('Payment compliance terms v1 confirmed'));
    } catch (err) {
      handleServerError(err, t('Failed to confirm payment compliance'));
    } finally {
      setConfirmingCompliance(false);
    }
  };

  // 2. Visual Request Rule Condition Tree Composer (`(${base}) * ${rules}`)
  const [baseExpr, setBaseExpr] = useState(
    () => props.currentExpr || 'tier("standard", p * 2.5 + cr * 0.25 + c * 10)',
  );
  const [rules, setRules] = useState<RuleDraftItem[]>([]);

  const handleAddRule = () => {
    setRules((prev) => [
      ...prev,
      {
        id: String(Date.now() + prev.length),
        probeType: 'param',
        probeKey: 'quality',
        operator: '==',
        compareValue: 'hd',
        multiplier: '2',
      },
    ]);
  };

  const composedExpression =
    rules.length === 0
      ? baseExpr.trim()
      : `(${baseExpr.trim()}) * ${rules.map(buildRuleConditionText).join(' * ')}`;

  // 3. Live Billing Simulator
  const [simClaudeSemantic, setSimClaudeSemantic] = useState(false);
  const [simPromptTokens, setSimPromptTokens] = useState('2000');
  const [simCompletionTokens, setSimCompletionTokens] = useState('500');
  const [simCacheReadTokens, setSimCacheReadTokens] = useState('400');
  const [simCacheCreateTokens, setSimCacheCreateTokens] = useState('0');
  const [simRequestBodyJson, setSimRequestBodyJson] = useState(
    '{"quality":"hd","size":"1024x1792"}',
  );
  const [simResult, setSimResult] = useState<SimulationOutputDto | null>(null);
  const [simulating, setSimulating] = useState(false);

  const handleRunSimulation = async () => {
    const exprToRun = (props.currentExpr || composedExpression).trim();
    if (!exprToRun) {
      toast.error(t('Enter or compose an expression first'));
      return;
    }
    let parsedBody: unknown;
    try {
      parsedBody = simRequestBodyJson.trim()
        ? JSON.parse(simRequestBodyJson)
        : {};
    } catch {
      toast.error(t('Sample request JSON is invalid'));
      return;
    }

    setSimulating(true);
    try {
      const res = await api.post<ApiEnvelope<SimulationOutputDto>>(
        '/api/option/model_pricing/simulate',
        {
          expression: exprToRun,
          usage: {
            isClaudeSemantic: simClaudeSemantic,
            promptTokens: Number(simPromptTokens) || 0,
            completionTokens: Number(simCompletionTokens) || 0,
            cacheReadTokens: Number(simCacheReadTokens) || 0,
            cacheCreationTokens: Number(simCacheCreateTokens) || 0,
          },
          request_body: parsedBody,
        },
        {skipErrorHandler: true},
      );
      setSimResult(requireServerSuccess(res.data).data ?? null);
    } catch (err) {
      handleServerError(err, t('Simulation failed'));
    } finally {
      setSimulating(false);
    }
  };

  // 4. Upstream Price Sync Diff Panel
  const {data: syncChannels = []} = useSWR<SyncChannelDto[]>(
    'ratio-sync-channels',
    async () => {
      const res = await api.get<ApiEnvelope<SyncChannelDto[]>>(
        '/api/ratio_sync/channels',
        {disableDuplicate: true},
      );
      const list = requireServerSuccess(res.data).data;
      return Array.isArray(list) ? list : [];
    },
  );

  const [selectedUpstreamIds, setSelectedUpstreamIds] = useState<number[]>([
    -100,
  ]);
  const [syncResult, setSyncResult] = useState<SyncFetchResultDto | null>(null);
  const [fetchingSync, setFetchingSync] = useState(false);
  const [applyingDiffModel, setApplyingDiffModel] = useState<string | null>(
    null,
  );

  const handleFetchUpstreamDiffs = async () => {
    if (selectedUpstreamIds.length === 0) {
      toast.error(t('Select at least one upstream source'));
      return;
    }
    setFetchingSync(true);
    try {
      const res = await api.post<ApiEnvelope<SyncFetchResultDto>>(
        '/api/ratio_sync/fetch',
        {channel_ids: selectedUpstreamIds},
        {skipErrorHandler: true},
      );
      setSyncResult(requireServerSuccess(res.data).data ?? null);
      toast.success(t('Upstream pricing synced for review'));
    } catch (err) {
      handleServerError(err, t('Upstream pricing sync failed'));
    } finally {
      setFetchingSync(false);
    }
  };

  const handleApplyUpstreamDiff = async (item: SyncDiffItemDto) => {
    setApplyingDiffModel(item.model_name);
    try {
      const expectedVersion =
        props.entryVersionByModel.get(item.model_name) ?? props.emptyVersion;
      const res = await api.post<ApiEnvelope<{updated_models: string[]}>>(
        '/api/option/model_pricing',
        {
          changes: [
            {
              model_name: item.model_name,
              expected_version: expectedVersion,
              pricing: item.suggested_pricing,
            },
          ],
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      await props.onMutateSnapshot();
      toast.success(`${t('Applied pricing for')} ${item.model_name}`);
    } catch (err) {
      handleServerError(err, t('Failed to apply upstream pricing diff'));
    } finally {
      setApplyingDiffModel(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Payment Compliance Confirmation Card */}
      <Card padding="normal" data-testid="payment-compliance-card">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Heading as="h2" size="medium">
                {t('Monetization & Payment Compliance Gate')}
              </Heading>
              <Badge
                variant={isComplianceConfirmed ? 'primary' : 'outline'}
                size="small"
              >
                {isComplianceConfirmed ? t('Confirmed (v1)') : t('Unconfirmed')}
              </Badge>
            </div>
            <Text size="small" className="mt-1 block text-ink-muted">
              {t(
                'Top-ups, subscriptions, redemption codes, and referral rewards remain disabled until a root administrator confirms compliance terms v1 from a browser session.',
              )}
            </Text>
          </div>
          {!isComplianceConfirmed && (
            <Button
              type="button"
              variant="primary"
              disabled={confirmingCompliance}
              onClick={() => void handleConfirmCompliance()}
            >
              {confirmingCompliance
                ? t('Confirming...')
                : t('Confirm Compliance Terms (v1)')}
            </Button>
          )}
        </div>
      </Card>

      {/* Visual Condition Tree / Request-Rule Composer */}
      <Card padding="normal" data-testid="visual-expr-composer-card">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading as="h2" size="medium">
              {t('Visual Tiered Expression & Request Rule Composer')}
            </Heading>
            <Button
              type="button"
              size="small"
              variant="default"
              onClick={handleAddRule}
            >
              {t('Add Request Rule Factor')}
            </Button>
          </div>
          <Separator />

          <FormControl id="composer-base-expr">
            <FormControl.Label>
              {t('Base Expression ($/1M tokens or fixed(USD))')}
            </FormControl.Label>
            <TextInput
              id="composer-base-expr"
              value={baseExpr}
              onChange={(e) => setBaseExpr(e.target.value)}
              block
            />
          </FormControl>

          {rules.map((rule, index) => (
            <div
              key={rule.id}
              className="grid gap-2 rounded border border-line p-3 sm:grid-cols-6"
            >
              <NativeSelect
                aria-label={`Rule ${index + 1} probe`}
                value={rule.probeType}
                onChange={(e) =>
                  setRules((prev) =>
                    prev.map((r) =>
                      r.id === rule.id
                        ? {
                            ...r,
                            probeType: e.target
                              .value as RuleDraftItem['probeType'],
                          }
                        : r,
                    ),
                  )
                }
                block
              >
                <NativeSelect.Option value="param">param()</NativeSelect.Option>
                <NativeSelect.Option value="header">
                  header()
                </NativeSelect.Option>
                <NativeSelect.Option value="hour">hour()</NativeSelect.Option>
                <NativeSelect.Option value="weekday">
                  weekday()
                </NativeSelect.Option>
              </NativeSelect>

              <TextInput
                aria-label={`Rule ${index + 1} key`}
                placeholder="path / header / tz"
                value={rule.probeKey}
                onChange={(e) =>
                  setRules((prev) =>
                    prev.map((r) =>
                      r.id === rule.id ? {...r, probeKey: e.target.value} : r,
                    ),
                  )
                }
                block
              />

              <NativeSelect
                aria-label={`Rule ${index + 1} operator`}
                value={rule.operator}
                onChange={(e) =>
                  setRules((prev) =>
                    prev.map((r) =>
                      r.id === rule.id
                        ? {
                            ...r,
                            operator: e.target
                              .value as RuleDraftItem['operator'],
                          }
                        : r,
                    ),
                  )
                }
                block
              >
                <NativeSelect.Option value="==">==</NativeSelect.Option>
                <NativeSelect.Option value="!=">!=</NativeSelect.Option>
                <NativeSelect.Option value=">=">&gt;=</NativeSelect.Option>
                <NativeSelect.Option value="<=">&lt;=</NativeSelect.Option>
              </NativeSelect>

              <TextInput
                aria-label={`Rule ${index + 1} value`}
                placeholder="value"
                value={rule.compareValue}
                onChange={(e) =>
                  setRules((prev) =>
                    prev.map((r) =>
                      r.id === rule.id
                        ? {...r, compareValue: e.target.value}
                        : r,
                    ),
                  )
                }
                block
              />

              <TextInput
                aria-label={`Rule ${index + 1} multiplier`}
                type="number"
                step="0.01"
                min={0}
                placeholder="multiplier"
                value={rule.multiplier}
                onChange={(e) =>
                  setRules((prev) =>
                    prev.map((r) =>
                      r.id === rule.id ? {...r, multiplier: e.target.value} : r,
                    ),
                  )
                }
                block
              />

              <Button
                type="button"
                variant="danger"
                size="small"
                onClick={() =>
                  setRules((prev) => prev.filter((r) => r.id !== rule.id))
                }
              >
                {t('Remove')}
              </Button>
            </div>
          ))}

          <FormControl id="composer-output-expr">
            <FormControl.Label>
              {t('Composed Expression (`(${base}) * ${rules}`)')}
            </FormControl.Label>
            <Textarea
              id="composer-output-expr"
              rows={2}
              readOnly
              value={composedExpression}
              block
            />
          </FormControl>

          <div className="flex justify-end">
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                props.onApplyComposedExpression(composedExpression);
                toast.success(
                  `${t('Loaded composed expression into')} ${props.selectedModelName}`,
                );
              }}
            >
              {t('Use Composed Expression in Editor')}
            </Button>
          </div>
        </div>
      </Card>

      {/* Live Billing Simulator */}
      <Card padding="normal" data-testid="live-billing-simulator-card">
        <div className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Live Billing Simulator')}
          </Heading>
          <Separator />

          <div className="grid gap-3 sm:grid-cols-4">
            <FormControl id="sim-prompt">
              <FormControl.Label>{t('Prompt Tokens')}</FormControl.Label>
              <TextInput
                id="sim-prompt"
                type="number"
                min={0}
                value={simPromptTokens}
                onChange={(e) => setSimPromptTokens(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="sim-completion">
              <FormControl.Label>{t('Completion Tokens')}</FormControl.Label>
              <TextInput
                id="sim-completion"
                type="number"
                min={0}
                value={simCompletionTokens}
                onChange={(e) => setSimCompletionTokens(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="sim-cache-read">
              <FormControl.Label>{t('Cache Read (cr)')}</FormControl.Label>
              <TextInput
                id="sim-cache-read"
                type="number"
                min={0}
                value={simCacheReadTokens}
                onChange={(e) => setSimCacheReadTokens(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="sim-cache-create">
              <FormControl.Label>{t('Cache Write (cc)')}</FormControl.Label>
              <TextInput
                id="sim-cache-create"
                type="number"
                min={0}
                value={simCacheCreateTokens}
                onChange={(e) => setSimCacheCreateTokens(e.target.value)}
                block
              />
            </FormControl>
          </div>

          <FormControl id="sim-req-body">
            <FormControl.Label>
              {t('Sample Request JSON (for param() probes)')}
            </FormControl.Label>
            <TextInput
              id="sim-req-body"
              value={simRequestBodyJson}
              onChange={(e) => setSimRequestBodyJson(e.target.value)}
              block
            />
          </FormControl>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={simClaudeSemantic}
                onChange={(e) => setSimClaudeSemantic(e.target.checked)}
              />
              <span>
                {t('Anthropic / Claude exclusive input_tokens semantics')}
              </span>
            </label>

            <Button
              type="button"
              variant="primary"
              disabled={simulating}
              onClick={() => void handleRunSimulation()}
            >
              {simulating ? t('Simulating...') : t('Simulate Settlement')}
            </Button>
          </div>

          {simResult && (
            <div className="space-y-1.5 rounded border border-line bg-canvas p-3 text-xs">
              <div>
                <strong>{t('Matched Tier')}:</strong> {simResult.matched_tier} ·{' '}
                <strong>{t('Unit')}:</strong> {simResult.billing_unit} ·{' '}
                <strong>{t('Final Quota')}:</strong>{' '}
                {formatQuotaWithCurrency(
                  simResult.quota_after_group,
                  currency,
                  language,
                )}{' '}
                ({formatNumber(simResult.quota_after_group, language)} raw)
              </div>
              <div>
                <strong>{t('Auto-Excluded Tokens')}:</strong>{' '}
                <code>{JSON.stringify(simResult.excluded_tokens)}</code>
              </div>
              {simResult.request_rules.length > 0 && (
                <div>
                  <strong>{t('Request Rule Trace')}:</strong>{' '}
                  <code>{JSON.stringify(simResult.request_rules)}</code>
                </div>
              )}
            </div>
          )}
        </div>
      </Card>

      {/* Concurrent Upstream Price Sync Diff Panel */}
      <Card padding="normal" data-testid="upstream-price-sync-card">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading as="h2" size="medium">
              {t('Upstream Price Sync')}
            </Heading>
            <Button
              type="button"
              variant="primary"
              size="small"
              disabled={fetchingSync}
              onClick={() => void handleFetchUpstreamDiffs()}
            >
              {fetchingSync ? t('Syncing...') : t('Fetch & Compare Upstreams')}
            </Button>
          </div>
          <Separator />

          <div className="flex flex-wrap gap-3">
            {syncChannels.map((ch) => (
              <label
                key={ch.id}
                className="flex cursor-pointer items-center gap-2 rounded border border-line px-2.5 py-1.5 text-xs"
              >
                <Checkbox
                  checked={selectedUpstreamIds.includes(ch.id)}
                  onChange={(e) =>
                    setSelectedUpstreamIds((prev) =>
                      e.target.checked
                        ? [...prev, ch.id]
                        : prev.filter((id) => id !== ch.id),
                    )
                  }
                />
                <span>
                  {ch.name} ({ch.default_endpoint})
                </span>
              </label>
            ))}
          </div>

          {syncResult && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                {syncResult.test_results.map((tr) => (
                  <Badge
                    key={tr.id}
                    variant={tr.status === 'success' ? 'primary' : 'outline'}
                    size="small"
                  >
                    {tr.name}: {tr.status}
                    {tr.status === 'success'
                      ? ` (${tr.diff_count}/${tr.model_count} diffs)`
                      : ` (${tr.error ?? 'failed'})`}
                  </Badge>
                ))}
              </div>

              {syncResult.items.filter((i) => i.diffs.length > 0).length >
                0 && (
                <div className="max-h-80 overflow-y-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-line text-ink-muted">
                        <th className="py-1.5 pr-2">{t('Model')}</th>
                        <th className="py-1.5 pr-2">{t('Source')}</th>
                        <th className="py-1.5 pr-2">{t('Changes')}</th>
                        <th className="py-1.5 pr-2">{t('Confidence')}</th>
                        <th className="py-1.5">{t('Action')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {syncResult.items
                        .filter((i) => i.diffs.length > 0)
                        .slice(0, 50)
                        .map((item) => (
                          <tr
                            key={`${item.upstream_id}:${item.model_name}`}
                            className="border-b border-line/60"
                          >
                            <td className="py-1.5 pr-2 font-mono">
                              {item.model_name}
                            </td>
                            <td className="py-1.5 pr-2">
                              {item.upstream_name}
                            </td>
                            <td className="py-1.5 pr-2">
                              {item.diffs
                                .map(
                                  (d) =>
                                    `${d.field}: ${String(d.local_value ?? 'unset')} -> ${String(d.upstream_value)}`,
                                )
                                .join(', ')}
                            </td>
                            <td className="py-1.5 pr-2">
                              <Badge
                                variant={
                                  item.low_confidence ? 'outline' : 'primary'
                                }
                                size="small"
                              >
                                {item.low_confidence
                                  ? t('Low (37.5/1.0)')
                                  : t('High')}
                              </Badge>
                            </td>
                            <td className="py-1.5">
                              <Button
                                type="button"
                                size="small"
                                variant="default"
                                disabled={applyingDiffModel === item.model_name}
                                onClick={() =>
                                  void handleApplyUpstreamDiff(item)
                                }
                              >
                                {t('Apply')}
                              </Button>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
