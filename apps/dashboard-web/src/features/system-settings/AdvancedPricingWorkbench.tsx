import {
  Button,
  Card,
  Checkbox,
  FormControl,
  Heading,
  Separator,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatNumber, formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';

interface SimulationOutputDto {
  expression: string;
  excluded_tokens: Record<string, unknown>;
  raw_cost: number;
  matched_tier: string;
  billing_unit: 'token' | 'request';
  fixed_price?: number;
  quota: number;
}

export function AdvancedPricingWorkbench(props: {currentExpr: string}) {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);
  // Live Billing Simulator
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
    const exprToRun = props.currentExpr.trim();
    if (!exprToRun) {
      toast.error(t('Billing expression is required'));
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

  return (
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
              {formatQuotaWithCurrency(simResult.quota, currency, language)} (
              {formatNumber(simResult.quota, language)} {t('raw')})
            </div>
            <div>
              <strong>{t('Auto-Excluded Tokens')}:</strong>{' '}
              <code>{JSON.stringify(simResult.excluded_tokens)}</code>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
