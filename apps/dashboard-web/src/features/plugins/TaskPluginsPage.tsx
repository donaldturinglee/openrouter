import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  FormControl,
  Heading,
  NativeSelect,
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

interface InstalledPluginDto {
  key: string;
  version: string;
  name: string;
  author: string;
  description: string;
  origin: string;
  isFactory: boolean;
  hasDbOverride: boolean;
  enabled: boolean;
  active: boolean;
  hasIcon: boolean;
  meta: {
    models?: string[];
    pollingMode?: string;
    routes?: Array<{method: string; path: string}>;
  };
}

interface MarketplaceSourceCatalogDto {
  sourceName: string;
  origin: 'official' | 'github' | 'community' | 'third_party';
  plugins: Array<{
    key: string;
    version: string;
    name?: string;
    author?: string;
    description?: string;
    source?: string;
    sha256?: string;
    readme?: string;
    changelog?: string;
  }>;
}

const DEFAULT_SANDBOX_SAMPLE = `module.exports = {
  meta: {
    key: "acme_demo-driver",
    version: "1.0.0",
    name: "Acme Demo Video Driver",
    models: ["acme-video-1"]
  },
  submit(input) {
    console.log("Submitting demo task for", input.model);
    return {
      action: "generate",
      upstreamPath: "/v1/generate",
      payload: input.body,
      usageFacts: { duration: 6, count: 1 }
    };
  }
};`;

/**
 * Phase 9 `/task-plugins` Console (`ROADMAP.md:394-395`):
 * - Installed factory & custom JS plugin management with cascading channel reference checks
 * - Interactive `PluginSandbox` runner (`POST /api/plugin/task/sandbox`)
 * - Marketplace browser & SHA-256 verified installer (`/api/plugin/task/marketplace*`)
 */
export function TaskPluginsPage() {
  const {t} = useTranslation();
  const [activeTab, setActiveTab] = useState<
    'installed' | 'sandbox' | 'marketplace'
  >('installed');

  // Upload dialog
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadSource, setUploadSource] = useState(DEFAULT_SANDBOX_SAMPLE);
  const [uploadRemark, setUploadRemark] = useState('');
  const [uploading, setUploading] = useState(false);

  // Cascading confirmation state when channel bindings exist
  const [cascadePrompt, setCascadePrompt] = useState<{
    key: string;
    action: 'disable' | 'delete';
    message: string;
  } | null>(null);

  // PluginSandbox state
  const [sandboxSource, setSandboxSource] = useState(DEFAULT_SANDBOX_SAMPLE);
  const [sandboxHook, setSandboxHook] = useState('submit');
  const [sandboxInputJson, setSandboxInputJson] = useState(
    '{"model":"acme-video-1","body":{"prompt":"ocean sunset","duration":6}}',
  );
  const [sandboxOutput, setSandboxOutput] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [runningSandbox, setRunningSandbox] = useState(false);

  const {
    data: installedPlugins,
    isLoading,
    mutate: reloadInstalled,
  } = useSWR<InstalledPluginDto[]>('phase9-task-plugins', async () => {
    const res = await api.get<ApiEnvelope<InstalledPluginDto[]>>(
      '/api/plugin/task',
      {disableDuplicate: true, skipErrorHandler: true},
    );
    const checked = requireServerSuccess(res.data);
    return Array.isArray(checked.data) ? checked.data : [];
  });

  const {data: marketplaceCatalog, isLoading: loadingMarket} = useSWR<
    MarketplaceSourceCatalogDto[]
  >(
    activeTab === 'marketplace' ? 'phase9-plugin-marketplace' : null,
    async () => {
      const res = await api.get<ApiEnvelope<MarketplaceSourceCatalogDto[]>>(
        '/api/plugin/task/marketplace',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return Array.isArray(checked.data) ? checked.data : [];
    },
  );

  const handleToggleEnable = async (
    plugin: InstalledPluginDto,
    force = false,
  ) => {
    try {
      const endpoint = plugin.enabled
        ? `/api/plugin/task/${encodeURIComponent(plugin.key)}/disable`
        : `/api/plugin/task/${encodeURIComponent(plugin.key)}/enable`;
      const res = await api.post<ApiEnvelope<{enabled: boolean}>>(
        endpoint,
        {force},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(
        plugin.enabled ? t('Plugin disabled') : t('Plugin enabled'),
      );
      setCascadePrompt(null);
      await reloadInstalled();
    } catch (err: unknown) {
      const respData = (
        err as {
          response?: {
            status?: number;
            data?: {code?: string; message?: string};
          };
        }
      )?.response;
      if (
        respData?.status === 409 &&
        respData.data?.code === 'PLUGIN_REFERENCED_BY_CHANNELS'
      ) {
        setCascadePrompt({
          key: plugin.key,
          action: 'disable',
          message:
            respData.data.message ?? t('Plugin is bound to active channels'),
        });
        return;
      }
      handleServerError(err, t('Failed to update plugin state'));
    }
  };

  const handleDeletePlugin = async (key: string, force = false) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(
        `/api/plugin/task/${encodeURIComponent(key)}${force ? '?force=true' : ''}`,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Plugin deleted'));
      setCascadePrompt(null);
      await reloadInstalled();
    } catch (err: unknown) {
      const respData = (
        err as {
          response?: {
            status?: number;
            data?: {code?: string; message?: string};
          };
        }
      )?.response;
      if (
        respData?.status === 409 &&
        respData.data?.code === 'PLUGIN_REFERENCED_BY_CHANNELS'
      ) {
        setCascadePrompt({
          key,
          action: 'delete',
          message:
            respData.data.message ?? t('Plugin is bound to active channels'),
        });
        return;
      }
      handleServerError(err, t('Failed to delete plugin'));
    }
  };

  const handleUploadPlugin = async () => {
    setUploading(true);
    try {
      const res = await api.post<ApiEnvelope<InstalledPluginDto>>(
        '/api/plugin/task',
        {
          source: uploadSource,
          remark: uploadRemark,
          origin: 'manual',
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('JS plugin validated and installed'));
      setUploadOpen(false);
      await reloadInstalled();
    } catch (err) {
      handleServerError(err, t('Plugin upload failed'));
    } finally {
      setUploading(false);
    }
  };

  const handleRunSandbox = async () => {
    setRunningSandbox(true);
    try {
      let parsedInput: unknown = {};
      try {
        parsedInput = JSON.parse(sandboxInputJson);
      } catch {
        toast.error(t('Invalid JSON input payload'));
        return;
      }
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/plugin/task/sandbox',
        {
          source: sandboxSource,
          hook: sandboxHook,
          input: parsedInput,
        },
        {skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      setSandboxOutput(checked.data ?? null);
    } catch (err) {
      handleServerError(err, t('Sandbox execution failed'));
    } finally {
      setRunningSandbox(false);
    }
  };

  const handleInstallMarketplaceItem = async (
    origin: MarketplaceSourceCatalogDto['origin'],
    pkg: MarketplaceSourceCatalogDto['plugins'][number],
  ) => {
    try {
      const res = await api.post<ApiEnvelope<InstalledPluginDto>>(
        '/api/plugin/task/marketplace/install',
        {
          origin,
          source: pkg.source ?? '',
          sha256: pkg.sha256,
          readme: pkg.readme,
          changelog: pkg.changelog,
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Installed plugin from marketplace'));
      await reloadInstalled();
    } catch (err) {
      handleServerError(err, t('Marketplace installation failed'));
    }
  };

  return (
    <div className="space-y-6" data-testid="task-plugins-page">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Heading as="h1" size="large">
            {t('Task & Relay JS Plugins')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'Manage isolated Task Plugin API v1 drivers, provider relay plugins, PluginSandbox testing, and marketplace packages',
            )}
          </Text>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={activeTab === 'installed' ? 'primary' : 'default'}
            onClick={() => setActiveTab('installed')}
          >
            {t('Installed Plugins')}
          </Button>
          <Button
            type="button"
            variant={activeTab === 'sandbox' ? 'primary' : 'default'}
            onClick={() => setActiveTab('sandbox')}
          >
            {t('PluginSandbox')}
          </Button>
          <Button
            type="button"
            variant={activeTab === 'marketplace' ? 'primary' : 'default'}
            onClick={() => setActiveTab('marketplace')}
          >
            {t('Marketplace')}
          </Button>
          <Button
            type="button"
            variant="primary"
            onClick={() => setUploadOpen(true)}
          >
            {t('Upload Plugin')}
          </Button>
        </div>
      </div>

      {activeTab === 'installed' && (
        <Card padding="normal">
          {isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-ink-muted">
                    <th className="pr-3 pb-2">{t('Key & Name')}</th>
                    <th className="pr-3 pb-2">{t('Version')}</th>
                    <th className="pr-3 pb-2">{t('Origin')}</th>
                    <th className="pr-3 pb-2">{t('Models')}</th>
                    <th className="pr-3 pb-2">{t('Status')}</th>
                    <th className="pb-2 text-right">{t('Actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {(installedPlugins ?? []).map((p) => (
                    <tr key={p.key}>
                      <td className="py-3 pr-3">
                        <div className="font-medium">{p.name}</div>
                        <div className="font-mono text-xs text-ink-muted">
                          {p.key}
                        </div>
                      </td>
                      <td className="py-3 pr-3 font-mono text-xs">
                        {p.version}
                      </td>
                      <td className="py-3 pr-3">
                        <Badge variant="outline" size="small">
                          {p.origin}
                        </Badge>
                      </td>
                      <td className="py-3 pr-3 text-xs">
                        {(p.meta.models ?? []).slice(0, 3).join(', ') || '-'}
                      </td>
                      <td className="py-3 pr-3">
                        <Badge
                          variant={p.enabled ? 'success' : 'attention'}
                          size="small"
                        >
                          {p.enabled ? t('Enabled') : t('Disabled')}
                        </Badge>
                      </td>
                      <td className="space-x-2 py-3 text-right">
                        <Button
                          type="button"
                          variant="default"
                          size="small"
                          onClick={() => void handleToggleEnable(p)}
                        >
                          {p.enabled ? t('Disable') : t('Enable')}
                        </Button>
                        {p.hasDbOverride && (
                          <Button
                            type="button"
                            variant="danger"
                            size="small"
                            onClick={() => void handleDeletePlugin(p.key)}
                          >
                            {t('Delete')}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {activeTab === 'sandbox' && (
        <Card padding="normal">
          <div className="space-y-4" data-testid="plugin-sandbox-panel">
            <Heading as="h2" size="medium">
              {t('Isolated JS PluginSandbox Debugger')}
            </Heading>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormControl id="sandbox-hook-select">
                <FormControl.Label>{t('Target Hook')}</FormControl.Label>
                <NativeSelect
                  id="sandbox-hook-select"
                  value={sandboxHook}
                  onChange={(e) => setSandboxHook(e.target.value)}
                >
                  <option value="submit">submit</option>
                  <option value="poll">poll</option>
                  <option value="adjustBillingOnSubmit">
                    adjustBillingOnSubmit
                  </option>
                  <option value="ingress">ingress</option>
                  <option value="outbound">outbound</option>
                </NativeSelect>
              </FormControl>
              <FormControl id="sandbox-input-json">
                <FormControl.Label>{t('Hook Input JSON')}</FormControl.Label>
                <TextInput
                  id="sandbox-input-json"
                  value={sandboxInputJson}
                  onChange={(e) => setSandboxInputJson(e.target.value)}
                  block
                />
              </FormControl>
            </div>

            <FormControl id="sandbox-source-code">
              <FormControl.Label>{t('Plugin JS Source')}</FormControl.Label>
              <Textarea
                id="sandbox-source-code"
                rows={10}
                value={sandboxSource}
                onChange={(e) => setSandboxSource(e.target.value)}
                block
              />
            </FormControl>

            <Button
              type="button"
              variant="primary"
              disabled={runningSandbox}
              onClick={() => void handleRunSandbox()}
            >
              {runningSandbox ? t('Executing...') : t('Run in Sandbox')}
            </Button>

            {sandboxOutput && (
              <pre
                data-testid="sandbox-output-json"
                className="bg-surface-subtle max-h-72 overflow-auto rounded p-3 font-mono text-xs"
              >
                {JSON.stringify(sandboxOutput, null, 2)}
              </pre>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'marketplace' && (
        <Card padding="normal">
          {loadingMarket ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : (marketplaceCatalog ?? []).every(
              (s) => s.plugins.length === 0,
            ) ? (
            <Text size="small" className="text-ink-muted">
              {t(
                'No remote marketplace packages returned from configured index URLs.',
              )}
            </Text>
          ) : (
            <div className="space-y-4">
              {(marketplaceCatalog ?? []).map((src) =>
                src.plugins.map((pkg) => (
                  <div
                    key={`${src.sourceName}:${pkg.key}`}
                    className="flex items-center justify-between border-b border-line pb-3"
                  >
                    <div>
                      <div className="font-medium">
                        {pkg.name ?? pkg.key}{' '}
                        <Badge variant="outline" size="small">
                          {src.sourceName}
                        </Badge>
                      </div>
                      <div className="text-xs text-ink-muted">
                        {pkg.key}@{pkg.version} — {pkg.description}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      size="small"
                      onClick={() =>
                        void handleInstallMarketplaceItem(src.origin, pkg)
                      }
                    >
                      {t('Install')}
                    </Button>
                  </div>
                )),
              )}
            </div>
          )}
        </Card>
      )}

      {uploadOpen && (
        <Dialog
          title={t('Upload Custom JS Plugin')}
          onClose={() => setUploadOpen(false)}
        >
          <Dialog.Body>
            <div className="space-y-4">
              <FormControl id="upload-plugin-source" required>
                <FormControl.Label>{t('plugin.js Source')}</FormControl.Label>
                <Textarea
                  id="upload-plugin-source"
                  rows={10}
                  value={uploadSource}
                  onChange={(e) => setUploadSource(e.target.value)}
                  block
                />
              </FormControl>
              <FormControl id="upload-plugin-remark">
                <FormControl.Label>{t('Remark')}</FormControl.Label>
                <TextInput
                  id="upload-plugin-remark"
                  value={uploadRemark}
                  onChange={(e) => setUploadRemark(e.target.value)}
                  block
                />
              </FormControl>
            </div>
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setUploadOpen(false)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={uploading}
              onClick={() => void handleUploadPlugin()}
            >
              {uploading ? t('Installing...') : t('Validate & Install')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}

      {cascadePrompt && (
        <Dialog
          title={t('Channel Dependency Warning')}
          onClose={() => setCascadePrompt(null)}
        >
          <Dialog.Body>
            <Alert variant="warning">{cascadePrompt.message}</Alert>
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setCascadePrompt(null)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => {
                if (cascadePrompt.action === 'delete') {
                  void handleDeletePlugin(cascadePrompt.key, true);
                } else {
                  const target = (installedPlugins ?? []).find(
                    (x) => x.key === cascadePrompt.key,
                  );
                  if (target) {
                    void handleToggleEnable(target, true);
                  }
                }
              }}
            >
              {t('Force Proceed')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}
    </div>
  );
}
