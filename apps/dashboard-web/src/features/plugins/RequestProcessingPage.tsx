import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  FormControl,
  Heading,
  NativeSelect,
  Separator,
  Spinner,
  Text,
  TextInput,
  Textarea,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

interface ConfigFieldSchema {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  format?: string;
  default?: unknown;
  description: string;
}

interface RequestPluginCatalogItem {
  key: string;
  name: string;
  version: string;
  description: string;
  stages: string[];
  configSchema: Record<string, ConfigFieldSchema>;
}

interface RequestPluginInstanceDto {
  id: string;
  pluginKey: string;
  name?: string;
  enabled: boolean;
  optional?: boolean;
  scope?: 'global' | 'group' | 'channel';
  config?: Record<string, unknown>;
}

interface RequestPluginBootstrapDto {
  catalog: RequestPluginCatalogItem[];
  instances: RequestPluginInstanceDto[];
}

/**
 * Phase 9 `/request-processing` Console (`ROADMAP.md:394-395`):
 * - Ordered pipeline instance editor across the 6 built-in + custom request-processing plugins
 * - `configSchema`-driven dynamic configuration fields
 * - Interactive `DryRun` debugger (`POST /api/request_plugin/dry_run`)
 */
export function RequestProcessingPage() {
  const {t} = useTranslation();

  const [selectedPluginKey, setSelectedPluginKey] = useState('request-filter');
  const [newScope, setNewScope] = useState<'global' | 'group' | 'channel'>(
    'global',
  );
  const [newOptional, setNewOptional] = useState(false);
  const [draftConfigValues, setDraftConfigValues] = useState<
    Record<string, string>
  >({
    keywords: '["forbidden_secret"]',
    action: 'mask',
    mask: '[MASKED]',
  });

  // DryRun state
  const [dryRunStage, setDryRunStage] = useState('ingress');
  const [dryRunBodyJson, setDryRunBodyJson] = useState(
    '{"model":"gpt-4o","messages":[{"role":"user","content":"My key is sk-abcdef1234567890 and forbidden_secret"}]}',
  );
  const [dryRunResult, setDryRunResult] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [runningDryRun, setRunningDryRun] = useState(false);

  const {data, isLoading, mutate} = useSWR<RequestPluginBootstrapDto>(
    'phase9-request-plugins',
    async () => {
      const res = await api.get<ApiEnvelope<RequestPluginBootstrapDto>>(
        '/api/request_plugin',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return checked.data ?? {catalog: [], instances: []};
    },
  );

  const catalog = data?.catalog ?? [];
  const instances = data?.instances ?? [];
  const selectedSchema =
    catalog.find((c) => c.key === selectedPluginKey)?.configSchema ?? {};

  const saveInstances = async (nextList: RequestPluginInstanceDto[]) => {
    try {
      const res = await api.post<
        ApiEnvelope<{instances: RequestPluginInstanceDto[]}>
      >('/api/request_plugin', {instances: nextList}, {skipErrorHandler: true});
      requireServerSuccess(res.data);
      toast.success(t('Request-processing pipeline updated'));
      await mutate();
    } catch (err) {
      handleServerError(err, t('Failed to save request-processing pipeline'));
    }
  };

  const handleAddInstance = async () => {
    const builtConfig: Record<string, unknown> = {};
    for (const [field, spec] of Object.entries(selectedSchema)) {
      const rawVal = draftConfigValues[field];
      if (rawVal === undefined || rawVal === '') {
        if (spec.default !== undefined) {
          builtConfig[field] = spec.default;
        }
        continue;
      }
      if (spec.type === 'boolean') {
        builtConfig[field] = rawVal === 'true';
      } else if (spec.type === 'number') {
        builtConfig[field] = Number(rawVal);
      } else if (spec.type === 'array' || spec.type === 'object') {
        try {
          builtConfig[field] = JSON.parse(rawVal) as unknown;
        } catch {
          builtConfig[field] = rawVal
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
      } else {
        builtConfig[field] = rawVal;
      }
    }

    let seq = instances.length + 1;
    while (instances.some((item) => item.id === `inst_${seq}`)) {
      seq += 1;
    }
    const nextInst: RequestPluginInstanceDto = {
      id: `inst_${seq}`,
      pluginKey: selectedPluginKey,
      enabled: true,
      optional: newOptional,
      scope: newScope,
      config: builtConfig,
    };
    await saveInstances([...instances, nextInst]);
  };

  const handleMoveInstance = async (idx: number, dir: -1 | 1) => {
    const targetIdx = idx + dir;
    if (targetIdx < 0 || targetIdx >= instances.length) return;
    const copy = [...instances];
    const tmp = copy[idx]!;
    copy[idx] = copy[targetIdx]!;
    copy[targetIdx] = tmp;
    await saveInstances(copy);
  };

  const handleRemoveInstance = async (id: string) => {
    await saveInstances(instances.filter((i) => i.id !== id));
  };

  const handleRunDryRun = async () => {
    setRunningDryRun(true);
    try {
      let sampleBody: unknown = {};
      try {
        sampleBody = JSON.parse(dryRunBodyJson);
      } catch {
        toast.error(t('Invalid DryRun sample JSON'));
        return;
      }
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/request_plugin/dry_run',
        {
          stage: dryRunStage,
          sample_body: sampleBody,
        },
        {skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      setDryRunResult(checked.data ?? null);
    } catch (err) {
      handleServerError(err, t('DryRun execution failed'));
    } finally {
      setRunningDryRun(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="request-processing-page">
      <div>
        <Heading as="h1" size="large">
          {t('6-Stage Request-Processing Pipeline')}
        </Heading>
        <Text size="small" className="mt-1 block text-ink-muted">
          {t(
            'Order and configure transactional requestpatch plugins across ingress, request, outbound, egress, reply, and async report stages',
          )}
        </Text>
      </div>

      <Card padding="normal">
        {isLoading ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : (
          <div className="space-y-4">
            <Heading as="h2" size="medium">
              {t('Ordered Pipeline Instances')} ({instances.length})
            </Heading>
            {instances.length === 0 ? (
              <Alert variant="default">
                {t('No request-processing plugin instances configured yet.')}
              </Alert>
            ) : (
              <div className="space-y-2">
                {instances.map((inst, idx) => (
                  <div
                    key={inst.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-line p-3 text-sm"
                  >
                    <div>
                      <span className="font-mono text-xs text-ink-muted">
                        #{idx + 1}
                      </span>{' '}
                      <strong>{inst.pluginKey}</strong>{' '}
                      <Badge variant="outline" size="small">
                        {inst.scope ?? 'global'}
                      </Badge>{' '}
                      {inst.optional && (
                        <Badge variant="attention" size="small">
                          {t('optional')}
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="default"
                        size="small"
                        disabled={idx === 0}
                        onClick={() => void handleMoveInstance(idx, -1)}
                      >
                        ↑
                      </Button>
                      <Button
                        type="button"
                        variant="default"
                        size="small"
                        disabled={idx === instances.length - 1}
                        onClick={() => void handleMoveInstance(idx, 1)}
                      >
                        ↓
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="small"
                        onClick={() => void handleRemoveInstance(inst.id)}
                      >
                        {t('Remove')}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <Separator />

            <Heading as="h3" size="small">
              {t('Add Plugin Instance (configSchema-Driven)')}
            </Heading>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <FormControl id="rp-plugin-select">
                <FormControl.Label>{t('Plugin')}</FormControl.Label>
                <NativeSelect
                  id="rp-plugin-select"
                  value={selectedPluginKey}
                  onChange={(e) => setSelectedPluginKey(e.target.value)}
                >
                  {catalog.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.name} ({c.key})
                    </option>
                  ))}
                </NativeSelect>
              </FormControl>
              <FormControl id="rp-scope-select">
                <FormControl.Label>{t('Scope')}</FormControl.Label>
                <NativeSelect
                  id="rp-scope-select"
                  value={newScope}
                  onChange={(e) =>
                    setNewScope(
                      e.target.value as 'global' | 'group' | 'channel',
                    )
                  }
                >
                  <option value="global">global</option>
                  <option value="group">group</option>
                  <option value="channel">channel</option>
                </NativeSelect>
              </FormControl>
              <div className="flex items-end pb-2">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={newOptional}
                    onChange={(e) => setNewOptional(e.target.checked)}
                  />
                  <span>{t('Optional (do not fail-close on error)')}</span>
                </label>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {Object.entries(selectedSchema).map(([field, spec]) => (
                <FormControl key={field} id={`rp-cfg-${field}`}>
                  <FormControl.Label>
                    {field} ({spec.type})
                  </FormControl.Label>
                  <TextInput
                    id={`rp-cfg-${field}`}
                    value={
                      draftConfigValues[field] ??
                      (spec.default !== undefined
                        ? typeof spec.default === 'string'
                          ? spec.default
                          : JSON.stringify(spec.default)
                        : '')
                    }
                    onChange={(e) =>
                      setDraftConfigValues((prev) => ({
                        ...prev,
                        [field]: e.target.value,
                      }))
                    }
                    block
                  />
                </FormControl>
              ))}
            </div>

            <Button
              type="button"
              variant="primary"
              onClick={() => void handleAddInstance()}
            >
              {t('Add Instance to Pipeline')}
            </Button>
          </div>
        )}
      </Card>

      <Card padding="normal">
        <div className="space-y-4" data-testid="request-plugin-dryrun-panel">
          <Heading as="h2" size="medium">
            {t('Interactive DryRun Debugger')}
          </Heading>
          <FormControl id="dryrun-stage-select">
            <FormControl.Label>{t('Stage')}</FormControl.Label>
            <NativeSelect
              id="dryrun-stage-select"
              value={dryRunStage}
              onChange={(e) => setDryRunStage(e.target.value)}
            >
              <option value="ingress">ingress</option>
              <option value="outbound">outbound</option>
              <option value="egress">egress</option>
            </NativeSelect>
          </FormControl>
          <FormControl id="dryrun-sample-body">
            <FormControl.Label>{t('Sample Request JSON')}</FormControl.Label>
            <Textarea
              id="dryrun-sample-body"
              rows={4}
              value={dryRunBodyJson}
              onChange={(e) => setDryRunBodyJson(e.target.value)}
              block
            />
          </FormControl>
          <Button
            type="button"
            variant="primary"
            disabled={runningDryRun}
            onClick={() => void handleRunDryRun()}
          >
            {runningDryRun ? t('Simulating...') : t('Execute DryRun')}
          </Button>
          {dryRunResult && (
            <pre
              data-testid="dryrun-output-json"
              className="bg-surface-subtle max-h-64 overflow-auto rounded p-3 font-mono text-xs"
            >
              {JSON.stringify(dryRunResult, null, 2)}
            </pre>
          )}
        </div>
      </Card>
    </div>
  );
}
