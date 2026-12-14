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
  Text,
  TextInput,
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

interface PasskeyDomainPreviewDto {
  preview: boolean;
  effective_rp_id: string;
  legacy_rp_ids: string[];
  effective_origins: string[];
  affected_known_count: number;
  affected_unknown_count: number;
  total_affected_count: number;
  removed_count: number;
  removal_confirmation: string;
}

interface CustomOauthProviderDto {
  id: number;
  slug: string;
  name: string;
  enabled: boolean;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  authStyle: number;
  autoRegister: boolean;
}

/**
 * Phase 8 Authentication & Security Settings Workbench in `/system-settings` (`ROADMAP.md:363`):
 * - Passkey Multi-RPID domain dry-run preview & HMAC-confirmed update (`POST /api/option/passkey/domains`)
 * - Custom OAuth/OIDC provider CRUD + OIDC discovery (`/api/custom-oauth-provider/*`)
 * - 2D `ModelRequestRateLimit` & dial-time SSRF protection toggles (`POST /api/option/`)
 */
export function SecurityAuthSettingsCard(props: {
  optionMap: Record<string, string>;
  onOptionsSaved?: () => Promise<void> | void;
}) {
  const {t} = useTranslation();

  // Passkey domain state
  const [rpIdInput, setRpIdInput] = useState(
    props.optionMap['passkey.rp_id'] ?? '',
  );
  const [legacyRpIdsCsv, setLegacyRpIdsCsv] = useState('');
  const [domainPreview, setDomainPreview] =
    useState<PasskeyDomainPreviewDto | null>(null);
  const [savingDomain, setSavingDomain] = useState(false);

  // Custom OAuth provider form
  const [provSlug, setProvSlug] = useState('');
  const [provName, setProvName] = useState('');
  const [provWellKnown, setProvWellKnown] = useState('');
  const [provClientId, setProvClientId] = useState('');
  const [provClientSecret, setProvClientSecret] = useState('');
  const [provAuthEp, setProvAuthEp] = useState('');
  const [provTokenEp, setProvTokenEp] = useState('');
  const [provUserinfoEp, setProvUserinfoEp] = useState('');
  const [provAuthStyle, setProvAuthStyle] = useState(0);
  const [provAccessPolicy, setProvAccessPolicy] = useState('');

  // 2D ModelRequestRateLimit & SSRF quick controls
  const [modelRlEnabled, setModelRlEnabled] = useState(
    props.optionMap.ModelRequestRateLimitEnabled === 'true',
  );
  const [modelRlTotal, setModelRlTotal] = useState(
    props.optionMap.ModelRequestRateLimitCount ?? '0',
  );
  const [modelRlSuccess, setModelRlSuccess] = useState(
    props.optionMap.ModelRequestRateLimitSuccessCount ?? '0',
  );
  const [ssrfEnabled, setSsrfEnabled] = useState(
    props.optionMap['fetch_setting.enable_ssrf_protection'] !== 'false',
  );
  const [ssrfPorts, setSsrfPorts] = useState(
    props.optionMap['fetch_setting.allowed_ports'] ||
      '["80","443","8080","8443"]',
  );

  const {data: customProviders, mutate: reloadProviders} = useSWR<
    CustomOauthProviderDto[]
  >('admin-custom-oauth-providers', async () => {
    const res = await api.get<ApiEnvelope<CustomOauthProviderDto[]>>(
      '/api/custom-oauth-provider/',
      {disableDuplicate: true, skipErrorHandler: true},
    );
    const checked = requireServerSuccess(res.data);
    return Array.isArray(checked.data) ? checked.data : [];
  });

  const handlePreviewPasskeyDomain = async () => {
    setSavingDomain(true);
    try {
      const legacyArr = legacyRpIdsCsv.trim()
        ? legacyRpIdsCsv
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await api.post<ApiEnvelope<PasskeyDomainPreviewDto>>(
        '/api/option/passkey/domains',
        {
          rp_id: rpIdInput.trim(),
          ...(legacyArr !== undefined ? {legacy_rp_ids: legacyArr} : {}),
          preview: true,
        },
        {skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      setDomainPreview(checked.data ?? null);
    } catch (err) {
      handleServerError(err, t('Passkey domain preview failed'));
    } finally {
      setSavingDomain(false);
    }
  };

  const handleCommitPasskeyDomain = async () => {
    setSavingDomain(true);
    try {
      const legacyArr = legacyRpIdsCsv.trim()
        ? legacyRpIdsCsv
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await api.post<ApiEnvelope<PasskeyDomainPreviewDto>>(
        '/api/option/passkey/domains',
        {
          rp_id: rpIdInput.trim(),
          ...(legacyArr !== undefined ? {legacy_rp_ids: legacyArr} : {}),
          preview: false,
          ...(domainPreview?.removal_confirmation
            ? {removal_confirmation: domainPreview.removal_confirmation}
            : {}),
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Passkey RP ID domain settings updated'));
      setDomainPreview(null);
      await props.onOptionsSaved?.();
    } catch (err) {
      handleServerError(err, t('Failed to save passkey domain settings'));
    } finally {
      setSavingDomain(false);
    }
  };

  const handleDiscoverOidc = async () => {
    try {
      const res = await api.post<
        ApiEnvelope<{
          authorization_endpoint: string;
          token_endpoint: string;
          userinfo_endpoint: string;
        }>
      >(
        '/api/custom-oauth-provider/discovery',
        {well_known: provWellKnown.trim()},
        {skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      if (checked.data) {
        setProvAuthEp(checked.data.authorization_endpoint);
        setProvTokenEp(checked.data.token_endpoint);
        setProvUserinfoEp(checked.data.userinfo_endpoint);
        toast.success(t('OIDC endpoints populated from discovery'));
      }
    } catch (err) {
      handleServerError(err, t('OIDC discovery failed'));
    }
  };

  const handleCreateProvider = async () => {
    try {
      const res = await api.post<ApiEnvelope<CustomOauthProviderDto>>(
        '/api/custom-oauth-provider/',
        {
          slug: provSlug.trim(),
          name: provName.trim(),
          well_known: provWellKnown.trim(),
          client_id: provClientId.trim(),
          client_secret: provClientSecret.trim(),
          authorization_endpoint: provAuthEp.trim(),
          token_endpoint: provTokenEp.trim(),
          userinfo_endpoint: provUserinfoEp.trim(),
          auth_style: provAuthStyle,
          access_policy: provAccessPolicy.trim(),
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Custom OAuth provider created'));
      setProvSlug('');
      setProvName('');
      setProvClientId('');
      setProvClientSecret('');
      await reloadProviders();
    } catch (err) {
      handleServerError(err, t('Failed to create custom OAuth provider'));
    }
  };

  const handleDeleteProvider = async (id: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(
        `/api/custom-oauth-provider/${id}`,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Custom OAuth provider deleted'));
      await reloadProviders();
    } catch (err) {
      handleServerError(err, t('Failed to delete custom OAuth provider'));
    }
  };

  const handleSaveSecurityOptions = async () => {
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/option/',
        {
          options: [
            {
              key: 'ModelRequestRateLimitEnabled',
              value: modelRlEnabled ? 'true' : 'false',
            },
            {
              key: 'ModelRequestRateLimitCount',
              value: modelRlTotal.trim() || '0',
            },
            {
              key: 'ModelRequestRateLimitSuccessCount',
              value: modelRlSuccess.trim() || '0',
            },
            {
              key: 'fetch_setting.enable_ssrf_protection',
              value: ssrfEnabled ? 'true' : 'false',
            },
            {
              key: 'fetch_setting.allowed_ports',
              value: ssrfPorts.trim(),
            },
          ],
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Authentication & security policies saved'));
      await props.onOptionsSaved?.();
    } catch (err) {
      handleServerError(err, t('Failed to save security policies'));
    }
  };

  return (
    <Card padding="normal">
      <div className="space-y-6" data-testid="security-auth-settings-card">
        <div>
          <Heading as="h2" size="medium">
            {t('Authentication, Passkey Domains, Custom OAuth & SSRF Defense')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'Configure WebAuthn multi-RPID domain transitions, custom OIDC providers, two-dimensional model rate limits, and dial-time SSRF protection',
            )}
          </Text>
        </div>

        <Separator />

        {/* 1. Passkey Multi-RPID Domain Lock Workflow */}
        <div className="space-y-3">
          <Heading as="h3" size="small">
            {t('Passkey Multi-RPID Domain Configuration')}
          </Heading>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormControl id="passkey-rp-id-input">
              <FormControl.Label>{t('Effective RP ID')}</FormControl.Label>
              <TextInput
                id="passkey-rp-id-input"
                value={rpIdInput}
                onChange={(e) => setRpIdInput(e.target.value)}
                placeholder="console.example.com"
                block
              />
            </FormControl>
            <FormControl id="passkey-legacy-rp-ids">
              <FormControl.Label>
                {t('Explicit Legacy RP IDs (CSV, optional)')}
              </FormControl.Label>
              <TextInput
                id="passkey-legacy-rp-ids"
                value={legacyRpIdsCsv}
                onChange={(e) => setLegacyRpIdsCsv(e.target.value)}
                placeholder="old.example.com"
                block
              />
            </FormControl>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="default"
              disabled={savingDomain}
              onClick={() => void handlePreviewPasskeyDomain()}
            >
              {t('Preview Passkey Domain Impact')}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={savingDomain}
              onClick={() => void handleCommitPasskeyDomain()}
            >
              {t('Apply Passkey Domain Changes')}
            </Button>
          </div>

          {domainPreview && (
            <Alert
              variant={
                domainPreview.total_affected_count > 0 ? 'warning' : 'success'
              }
            >
              <div>
                {t('Effective RP ID')}:{' '}
                <code>{domainPreview.effective_rp_id}</code> ·{' '}
                {t('Affected Passkeys')}: {domainPreview.total_affected_count}
              </div>
            </Alert>
          )}
        </div>

        <Separator />

        {/* 2. Custom OAuth/OIDC Providers */}
        <div className="space-y-3">
          <Heading as="h3" size="small">
            {t('Custom OAuth / OIDC Providers')}
          </Heading>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FormControl id="custom-oauth-slug">
              <FormControl.Label>{t('Slug')}</FormControl.Label>
              <TextInput
                id="custom-oauth-slug"
                value={provSlug}
                onChange={(e) => setProvSlug(e.target.value)}
                placeholder="corp-sso"
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-name">
              <FormControl.Label>{t('Display Name')}</FormControl.Label>
              <TextInput
                id="custom-oauth-name"
                value={provName}
                onChange={(e) => setProvName(e.target.value)}
                placeholder="Corporate SSO"
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-style">
              <FormControl.Label>{t('Token AuthStyle')}</FormControl.Label>
              <NativeSelect
                id="custom-oauth-style"
                value={String(provAuthStyle)}
                onChange={(e) => setProvAuthStyle(Number(e.target.value))}
              >
                <option value="0">{t('0 - Default (Form Params)')}</option>
                <option value="1">{t('1 - Form Params')}</option>
                <option value="2">{t('2 - HTTP Basic Header')}</option>
              </NativeSelect>
            </FormControl>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1">
              <FormControl id="custom-oauth-wellknown">
                <FormControl.Label>
                  {t('OIDC Discovery Issuer / Well-Known URL')}
                </FormControl.Label>
                <TextInput
                  id="custom-oauth-wellknown"
                  value={provWellKnown}
                  onChange={(e) => setProvWellKnown(e.target.value)}
                  placeholder="https://idp.example.com/.well-known/openid-configuration"
                  block
                />
              </FormControl>
            </div>
            <Button
              type="button"
              variant="default"
              onClick={() => void handleDiscoverOidc()}
            >
              {t('Auto-Discover')}
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormControl id="custom-oauth-client-id">
              <FormControl.Label>{t('Client ID')}</FormControl.Label>
              <TextInput
                id="custom-oauth-client-id"
                value={provClientId}
                onChange={(e) => setProvClientId(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-client-secret">
              <FormControl.Label>{t('Client Secret')}</FormControl.Label>
              <TextInput
                id="custom-oauth-client-secret"
                value={provClientSecret}
                onChange={(e) => setProvClientSecret(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-auth-ep">
              <FormControl.Label>
                {t('Authorization Endpoint')}
              </FormControl.Label>
              <TextInput
                id="custom-oauth-auth-ep"
                value={provAuthEp}
                onChange={(e) => setProvAuthEp(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-token-ep">
              <FormControl.Label>{t('Token Endpoint')}</FormControl.Label>
              <TextInput
                id="custom-oauth-token-ep"
                value={provTokenEp}
                onChange={(e) => setProvTokenEp(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-userinfo-ep">
              <FormControl.Label>{t('UserInfo Endpoint')}</FormControl.Label>
              <TextInput
                id="custom-oauth-userinfo-ep"
                value={provUserinfoEp}
                onChange={(e) => setProvUserinfoEp(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="custom-oauth-policy">
              <FormControl.Label>
                {t('Recursive AccessPolicy JSON (optional)')}
              </FormControl.Label>
              <TextInput
                id="custom-oauth-policy"
                value={provAccessPolicy}
                onChange={(e) => setProvAccessPolicy(e.target.value)}
                placeholder='{"field":"email_verified","op":"eq","value":true}'
                block
              />
            </FormControl>
          </div>
          <Button
            type="button"
            variant="primary"
            onClick={() => void handleCreateProvider()}
          >
            {t('Add Custom OAuth Provider')}
          </Button>

          {(customProviders ?? []).length > 0 && (
            <div className="space-y-2 pt-2">
              {(customProviders ?? []).map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded border border-line p-2.5 text-sm"
                >
                  <div className="flex items-center gap-2">
                    <strong>{p.name}</strong>
                    <Badge variant="outline" size="small">
                      {p.slug}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    variant="danger"
                    size="small"
                    onClick={() => void handleDeleteProvider(p.id)}
                  >
                    {t('Delete')}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>

        <Separator />

        {/* 3. 2D ModelRequestRateLimit & SSRF Protection */}
        <div className="space-y-3">
          <Heading as="h3" size="small">
            {t('2D Model Rate Limiting & Dial-Time SSRF Protection')}
          </Heading>
          <div className="flex flex-wrap gap-6">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={modelRlEnabled}
                onChange={(e) => setModelRlEnabled(e.target.checked)}
              />
              <span>{t('Enable 2D ModelRequestRateLimit')}</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={ssrfEnabled}
                onChange={(e) => setSsrfEnabled(e.target.checked)}
              />
              <span>{t('Enable Dial-Time SSRF Protection')}</span>
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FormControl id="model-rl-total">
              <FormControl.Label>
                {t('Total Requests Limit (Token Bucket)')}
              </FormControl.Label>
              <TextInput
                id="model-rl-total"
                value={modelRlTotal}
                onChange={(e) => setModelRlTotal(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="model-rl-success">
              <FormControl.Label>
                {t('Successful Requests Limit (Sliding Window)')}
              </FormControl.Label>
              <TextInput
                id="model-rl-success"
                value={modelRlSuccess}
                onChange={(e) => setModelRlSuccess(e.target.value)}
                block
              />
            </FormControl>
            <FormControl id="ssrf-allowed-ports">
              <FormControl.Label>
                {t('Allowed Outbound Ports')}
              </FormControl.Label>
              <TextInput
                id="ssrf-allowed-ports"
                value={ssrfPorts}
                onChange={(e) => setSsrfPorts(e.target.value)}
                block
              />
            </FormControl>
          </div>
          <Button
            type="button"
            variant="primary"
            onClick={() => void handleSaveSecurityOptions()}
          >
            {t('Save Rate Limit & SSRF Policies')}
          </Button>
        </div>
      </div>
    </Card>
  );
}
