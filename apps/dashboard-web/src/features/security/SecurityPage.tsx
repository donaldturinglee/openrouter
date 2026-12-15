import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  FormControl,
  Heading,
  NativeSelect,
  PasswordInput,
  Separator,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import {useNavigate} from 'react-router';
import useSWR from 'swr';

import {PasswordStrength} from '@/components/feedback/PasswordStrength';
import {parseNormalizedUserSettings} from '@/features/profile/userSettings';
import {LoginSessionsCard} from '@/features/security/LoginSessionsCard';
import {
  PermissionMatrix,
  type PatCatalogGroupDto,
} from '@/features/security/PermissionMatrix';
import {SecurityProofDialog} from '@/features/security/SecurityProofDialog';
import {useAuthStore, type AuthUser} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {clearAuthentication} from '@/utilities/authSession';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';
import {evaluatePasswordStrength} from '@/utilities/passwordPolicy';

interface TwoFaStatusDto {
  enabled: boolean;
  enabled_at: number;
  unused_backup_codes: number;
}

interface PasskeyStatusDto {
  enrolled: boolean;
  credential: {
    id: number;
    credential_id: string;
    rp_id: string;
    display_name: string;
    created_at: number;
    last_used_at: number;
  } | null;
}

interface PatItemDto {
  id: number;
  name: string;
  token_hint: string;
  scopes: string[];
  expires_at: number;
  last_used_at: number;
  last_used_ip: string;
  created_at: number;
}

interface UserOauthBindingsDto {
  builtin: {
    email: string;
    github_id: string;
    discord_id: string;
    oidc_id: string;
    linux_do_id: string;
    telegram_id: string;
    wechat_id: string;
  };
  custom_providers: Array<{
    provider_id: number;
    slug: string;
    name: string;
    enabled: boolean;
    external_id: string;
    external_username: string;
  }>;
}

interface PendingProofRequest {
  scope: string;
  context?: Record<string, unknown>;
  title?: string;
  onVerified: (proofJwt: string) => Promise<void>;
}

/**
 * Full Phase 8 Security & Permissions Center (`/security`, `ROADMAP.md:362`):
 * Password change, authenticated email change, OAuth/WeChat binding & unbinding,
 * TOTP 2FA & backup codes, WebAuthn Passkeys, active sessions, scoped `nap_` PAT
 * management with `PermissionMatrix`, privacy switch, account deletion, and
 * non-replayable `X-Security-Proof` step-up verification.
 */
export function SecurityPage() {
  const {t, language} = useTranslation();
  const navigate = useNavigate();
  const storeUser = useAuthStore((state) => state.user);
  const updateStoreUser = useAuthStore((state) => state.updateUser);

  const {data: selfUser, mutate: reloadSelf} = useSWR<AuthUser>(
    'security-self-user',
    async () => {
      const res = await api.get<ApiEnvelope<AuthUser>>('/api/user/self', {
        disableDuplicate: true,
      });
      const checked = requireServerSuccess(res.data);
      if (!checked.data) {
        throw new Error('Failed to load user');
      }
      updateStoreUser(checked.data);
      return checked.data;
    },
  );

  const {data: twoFaStatus, mutate: reloadTwoFa} = useSWR<TwoFaStatusDto>(
    'security-2fa-status',
    async () => {
      const res = await api.get<ApiEnvelope<TwoFaStatusDto>>(
        '/api/user/2fa/status',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return (
        checked.data ?? {enabled: false, enabled_at: 0, unused_backup_codes: 0}
      );
    },
  );

  const {data: passkeyStatus, mutate: reloadPasskey} = useSWR<PasskeyStatusDto>(
    'security-passkey-status',
    async () => {
      const res = await api.get<ApiEnvelope<PasskeyStatusDto>>(
        '/api/user/passkey',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return checked.data ?? {enrolled: false, credential: null};
    },
  );

  const {data: bindingsData, mutate: reloadBindings} =
    useSWR<UserOauthBindingsDto>('security-oauth-bindings', async () => {
      const res = await api.get<ApiEnvelope<UserOauthBindingsDto>>(
        '/api/user/oauth/bindings',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return (
        checked.data ?? {
          builtin: {
            email: '',
            github_id: '',
            discord_id: '',
            oidc_id: '',
            linux_do_id: '',
            telegram_id: '',
            wechat_id: '',
          },
          custom_providers: [],
        }
      );
    });

  const {data: patCatalog} = useSWR<{groups: PatCatalogGroupDto[]}>(
    'security-pat-catalog',
    async () => {
      const res = await api.get<ApiEnvelope<{groups: PatCatalogGroupDto[]}>>(
        '/api/user/access_tokens/catalog',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return checked.data ?? {groups: []};
    },
  );

  const {data: patsList, mutate: reloadPats} = useSWR<PatItemDto[]>(
    'security-pat-list',
    async () => {
      const res = await api.get<ApiEnvelope<PatItemDto[]>>(
        '/api/user/access_tokens',
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return Array.isArray(checked.data) ? checked.data : [];
    },
  );

  const user = selfUser ?? storeUser;
  const isRoot = (user?.role ?? 0) >= 100;

  // Step-up dialog controller
  const [proofRequest, setProofRequest] = useState<PendingProofRequest | null>(
    null,
  );

  // Password Change Dialog state
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [originalPassword, setOriginalPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  // Email Bind/Change state
  const [emailDialogOpen, setEmailDialogOpen] = useState(false);
  const [nextEmailInput, setNextEmailInput] = useState('');
  const [emailFlowToken, setEmailFlowToken] = useState('');
  const [requiresOldEmailCode, setRequiresOldEmailCode] = useState(false);
  const [newEmailCode, setNewEmailCode] = useState('');
  const [oldEmailCode, setOldEmailCode] = useState('');

  // 2FA Setup Ceremony state
  const [twoFaSetupData, setTwoFaSetupData] = useState<{
    flow_token: string;
    secret: string;
    otpauth_url: string;
    backup_codes: string[];
  } | null>(null);
  const [twoFaConfirmCode, setTwoFaConfirmCode] = useState('');
  const [displayedBackupCodes, setDisplayedBackupCodes] = useState<
    string[] | null
  >(null);

  // PAT Create / Edit state (console preselects 30 days per `ROADMAP.md:353`!)
  const [patDialogMode, setPatDialogMode] = useState<'create' | 'edit' | null>(
    null,
  );
  const [editingPat, setEditingPat] = useState<PatItemDto | null>(null);
  const [patName, setPatName] = useState('');
  const [patExpiryDays, setPatExpiryDays] = useState('30');
  const [patScopes, setPatScopes] = useState<string[]>([]);
  const [newlyMintedPat, setNewlyMintedPat] = useState<string | null>(null);

  // Privacy switch state
  const [recordIpLogOverride, setRecordIpLogOverride] = useState<
    boolean | null
  >(null);
  const [isSavingPrivacy, setIsSavingPrivacy] = useState(false);
  const recordIpLog =
    recordIpLogOverride ??
    parseNormalizedUserSettings(user?.setting).record_ip_log;

  // Delete Account Dialog state
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [confirmUsername, setConfirmUsername] = useState('');
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);

  const handleChangePassword = async (event: FormEvent) => {
    event.preventDefault();
    const strength = evaluatePasswordStrength(newPassword);
    if (!strength.meetsLengthPolicy) {
      toast.error(t('Password must contain between 8 and 128 characters.'));
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error(t('Passwords do not match'));
      return;
    }

    const mfaActive =
      Boolean(twoFaStatus?.enabled) || Boolean(passkeyStatus?.enrolled);
    if (mfaActive || user?.has_password === false) {
      const scope =
        user?.has_password === false
          ? 'account.password.set'
          : 'account.password.change';
      setProofRequest({
        scope,
        title: t('Verify Identity to Update Password'),
        onVerified: async (proof) => {
          const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
            '/api/user/self',
            {password: newPassword},
            {
              headers: {'X-Security-Proof': proof},
              acceptAuthRotation: true,
              skipErrorHandler: true,
            },
          );
          requireServerSuccess(res.data);
          setPasswordDialogOpen(false);
          setOriginalPassword('');
          setNewPassword('');
          setConfirmPassword('');
          toast.success(
            t('Password updated. Other active sessions have been signed out.'),
          );
          await reloadSelf();
        },
      });
      return;
    }

    setIsChangingPassword(true);
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/user/self',
        {
          original_password: originalPassword,
          password: newPassword,
        },
        {
          acceptAuthRotation: true,
          skipErrorHandler: true,
        },
      );
      requireServerSuccess(res.data);
      setPasswordDialogOpen(false);
      setOriginalPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast.success(
        t('Password updated. Other active sessions have been signed out.'),
      );
      await reloadSelf();
    } catch (error) {
      handleServerError(error, t('Failed to change password'));
    } finally {
      setIsChangingPassword(false);
    }
  };

  // --- Email Binding & Change ---
  const handleStartEmailBind = () => {
    const trimmed = nextEmailInput.trim().toLowerCase();
    if (!trimmed) {
      toast.error(t('Enter a new email address'));
      return;
    }
    setProofRequest({
      scope: 'account.binding.bind',
      context: {email: trimmed},
      title: t('Verify Identity to Change Email'),
      onVerified: async (proof) => {
        const res = await api.post<
          ApiEnvelope<{
            flow_token: string;
            requires_old_email_code: boolean;
          }>
        >(
          '/api/oauth/email/bind/start',
          {email: trimmed},
          {
            headers: {'X-Security-Proof': proof},
            skipErrorHandler: true,
          },
        );
        const checked = requireServerSuccess(res.data);
        setEmailFlowToken(checked.data?.flow_token ?? '');
        setRequiresOldEmailCode(Boolean(checked.data?.requires_old_email_code));
        toast.success(t('Verification code sent'));
      },
    });
  };

  const handleConfirmEmailBind = async () => {
    try {
      const res = await api.post<ApiEnvelope<{email: string}>>(
        '/api/oauth/email/bind',
        {
          flow_token: emailFlowToken,
          new_code: newEmailCode.trim(),
          ...(requiresOldEmailCode ? {old_code: oldEmailCode.trim()} : {}),
        },
        {acceptAuthRotation: true, skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Email address updated'));
      setEmailDialogOpen(false);
      setEmailFlowToken('');
      setNewEmailCode('');
      setOldEmailCode('');
      await Promise.all([reloadSelf(), reloadBindings()]);
    } catch (err) {
      handleServerError(err, t('Failed to verify email binding code'));
    }
  };

  // --- TOTP 2FA ---
  const handleInitiateTwoFaSetup = () => {
    setProofRequest({
      scope: '2fa.setup',
      title: t('Verify Identity to Set Up 2FA'),
      onVerified: async (proof) => {
        const res = await api.post<
          ApiEnvelope<{
            flow_token: string;
            secret: string;
            otpauth_url: string;
            backup_codes: string[];
          }>
        >(
          '/api/user/2fa/setup',
          {},
          {headers: {'X-Security-Proof': proof}, skipErrorHandler: true},
        );
        const checked = requireServerSuccess(res.data);
        if (checked.data) {
          setTwoFaSetupData(checked.data);
          setTwoFaConfirmCode('');
        }
      },
    });
  };

  const handleEnableTwoFa = async () => {
    if (!twoFaSetupData) return;
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/user/2fa/enable',
        {
          flow_token: twoFaSetupData.flow_token,
          code: twoFaConfirmCode.trim(),
        },
        {acceptAuthRotation: true, skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setDisplayedBackupCodes(twoFaSetupData.backup_codes);
      setTwoFaSetupData(null);
      toast.success(t('Two-factor authentication enabled'));
      await reloadTwoFa();
    } catch (err) {
      handleServerError(err, t('Failed to enable 2FA'));
    }
  };

  const handleDisableTwoFa = () => {
    setProofRequest({
      scope: '2fa.disable',
      title: t('Verify MFA to Disable 2FA'),
      onVerified: async (proof) => {
        const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
          '/api/user/2fa/disable',
          {},
          {
            headers: {'X-Security-Proof': proof},
            acceptAuthRotation: true,
            skipErrorHandler: true,
          },
        );
        requireServerSuccess(res.data);
        toast.success(t('Two-factor authentication disabled'));
        await reloadTwoFa();
      },
    });
  };

  const handleRegenerateBackupCodes = () => {
    setProofRequest({
      scope: '2fa.backup_codes.regenerate',
      title: t('Verify 6-Digit TOTP or Passkey to Regenerate Backup Codes'),
      onVerified: async (proof) => {
        const res = await api.post<ApiEnvelope<{backup_codes: string[]}>>(
          '/api/user/2fa/backup_codes',
          {},
          {headers: {'X-Security-Proof': proof}, skipErrorHandler: true},
        );
        const checked = requireServerSuccess(res.data);
        setDisplayedBackupCodes(checked.data?.backup_codes ?? []);
        toast.success(t('Recovery backup codes regenerated'));
        await reloadTwoFa();
      },
    });
  };

  // --- Passkey ---
  const handleRemovePasskey = () => {
    setProofRequest({
      scope: 'passkey.delete',
      title: t('Verify MFA to Remove Passkey'),
      onVerified: async (proof) => {
        const res = await api.delete<ApiEnvelope<Record<string, unknown>>>(
          '/api/user/passkey',
          {
            headers: {'X-Security-Proof': proof},
            acceptAuthRotation: true,
            skipErrorHandler: true,
          },
        );
        requireServerSuccess(res.data);
        toast.success(t('Passkey removed'));
        await reloadPasskey();
      },
    });
  };

  // --- OAuth Unbind ---
  const handleUnbindOauth = (providerIdOrType: string | number) => {
    setProofRequest({
      scope: 'account.binding.unbind',
      title: t('Verify Identity to Unbind External Account'),
      onVerified: async (proof) => {
        const res = await api.delete<ApiEnvelope<null>>(
          `/api/user/oauth/bindings/${encodeURIComponent(String(providerIdOrType))}`,
          {headers: {'X-Security-Proof': proof}, skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('External account unlinked'));
        await reloadBindings();
      },
    });
  };

  // --- PAT CRUD ---
  const openCreatePatModal = () => {
    setPatDialogMode('create');
    setEditingPat(null);
    setPatName('');
    setPatExpiryDays('30'); // Console preselects 30 days (`ROADMAP.md:353`)!
    setPatScopes(['profile:read']);
  };

  const openEditPatModal = (pat: PatItemDto) => {
    setPatDialogMode('edit');
    setEditingPat(pat);
    setPatName(pat.name);
    setPatScopes([...pat.scopes]);
  };

  const handleSavePat = async () => {
    if (!patName.trim()) {
      toast.error(t('Enter a token name'));
      return;
    }

    if (patDialogMode === 'create') {
      const days = Number(patExpiryDays);
      const expiresAt =
        days > 0 ? Math.floor(Date.now() / 1000) + days * 86_400 : 0;
      try {
        const res = await api.post<
          ApiEnvelope<{token: string; item: PatItemDto}>
        >(
          '/api/user/access_tokens',
          {
            name: patName.trim(),
            scopes: patScopes,
            expires_at: expiresAt,
          },
          {skipErrorHandler: true},
        );
        const checked = requireServerSuccess(res.data);
        setNewlyMintedPat(checked.data?.token ?? null);
        setPatDialogMode(null);
        toast.success(t('Personal access token created'));
        await reloadPats();
      } catch (err) {
        handleServerError(err, t('Failed to create personal access token'));
      }
      return;
    }

    if (patDialogMode === 'edit' && editingPat) {
      const prevSet = new Set(editingPat.scopes);
      const scopesChanged =
        patScopes.length !== prevSet.size ||
        patScopes.some((s) => !prevSet.has(s));

      // Renaming needs NO step-up; changing scopes requires `access_token.update` step-up (`ROADMAP.md:354`)!
      if (!scopesChanged) {
        try {
          const res = await api.post<ApiEnvelope<PatItemDto>>(
            `/api/user/access_tokens/${editingPat.id}`,
            {name: patName.trim()},
            {skipErrorHandler: true},
          );
          requireServerSuccess(res.data);
          setPatDialogMode(null);
          toast.success(t('Personal access token renamed'));
          await reloadPats();
        } catch (err) {
          handleServerError(err, t('Failed to rename personal access token'));
        }
        return;
      }

      const targetId = editingPat.id;
      const nextName = patName.trim();
      const nextScopes = [...patScopes];
      setProofRequest({
        scope: 'access_token.update',
        context: {pat_id: targetId},
        title: t('Verify Identity to Update Token Scopes'),
        onVerified: async (proof) => {
          const res = await api.post<ApiEnvelope<PatItemDto>>(
            `/api/user/access_tokens/${targetId}`,
            {name: nextName, scopes: nextScopes},
            {headers: {'X-Security-Proof': proof}, skipErrorHandler: true},
          );
          requireServerSuccess(res.data);
          setPatDialogMode(null);
          toast.success(t('Personal access token scopes updated'));
          await reloadPats();
        },
      });
    }
  };

  const handleDeletePat = async (patId: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(
        `/api/user/access_tokens/${patId}`,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Personal access token revoked'));
      await reloadPats();
    } catch (err) {
      handleServerError(err, t('Failed to delete personal access token'));
    }
  };

  const handleTogglePrivacy = async (checked: boolean) => {
    setRecordIpLogOverride(checked);
    setIsSavingPrivacy(true);
    try {
      const payload = {
        ...parseNormalizedUserSettings(user?.setting),
        record_ip_log: checked,
      };
      const res = await api.post<ApiEnvelope<null>>(
        '/api/user/setting',
        payload,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Settings updated'));
      await reloadSelf();
      setRecordIpLogOverride(null);
    } catch (error) {
      setRecordIpLogOverride(null);
      handleServerError(error, t('Failed to update privacy settings'));
    } finally {
      setIsSavingPrivacy(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (!user || confirmUsername.trim() !== user.username) {
      toast.error(t('Please enter your exact username to confirm deletion'));
      return;
    }

    setIsDeletingAccount(true);
    try {
      const res = await api.delete<ApiEnvelope<Record<string, unknown>>>(
        '/api/user/self',
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      clearAuthentication(true, 'complete');
      toast.success(t('Account deleted'));
      await navigate('/signin', {replace: true});
    } catch (error) {
      handleServerError(error, t('Failed to delete account'));
    } finally {
      setIsDeletingAccount(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <div>
        <Heading as="h1" size="large">
          {t('Security & Access')}
        </Heading>
        <Text as="p" size="small" className="mt-1 block text-ink-muted">
          {t(
            'Manage passwords, 2FA, passkeys, email & OAuth bindings, personal access tokens, and active sessions',
          )}
        </Text>
      </div>

      {/* 1. Password Management Card */}
      <Card padding="normal">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <Heading as="h2" size="medium">
              {t('Password')}
            </Heading>
            <Text size="small" className="mt-0.5 block text-ink-muted">
              {t(
                'Changing your password immediately signs out all other sessions while keeping this browser signed in.',
              )}
            </Text>
          </div>
          <Button
            type="button"
            variant="primary"
            onClick={() => setPasswordDialogOpen(true)}
          >
            {user?.has_password === false
              ? t('Set password')
              : t('Change password')}
          </Button>
        </div>
      </Card>

      {/* 2. Email & Federated OAuth Bindings Card */}
      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Heading as="h2" size="medium">
                {t('Email & External Identity Bindings')}
              </Heading>
              <Text size="small" className="mt-0.5 block text-ink-muted">
                {t('Current email')}:{' '}
                <strong>{user?.email || t('Not bound')}</strong>
              </Text>
            </div>
            <Button
              type="button"
              variant="default"
              onClick={() => {
                setEmailDialogOpen(true);
                setEmailFlowToken('');
                setNextEmailInput('');
              }}
            >
              {user?.email ? t('Change Email') : t('Bind Email')}
            </Button>
          </div>

          {(bindingsData?.custom_providers ?? []).length > 0 && (
            <div className="space-y-2 border-t border-line pt-3">
              {(bindingsData?.custom_providers ?? []).map((cp) => (
                <div
                  key={cp.provider_id}
                  className="flex items-center justify-between text-sm"
                >
                  <div>
                    <strong>{cp.name}</strong> ({cp.slug}):{' '}
                    <code>{cp.external_username || cp.external_id}</code>
                  </div>
                  <Button
                    type="button"
                    variant="danger"
                    size="small"
                    onClick={() => handleUnbindOauth(cp.provider_id)}
                  >
                    {t('Unbind')}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* 3. Two-Factor Authentication (TOTP) Card */}
      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <Heading as="h2" size="medium">
                  {t('Two-Factor Authentication (TOTP)')}
                </Heading>
                <Badge
                  variant={twoFaStatus?.enabled ? 'primary' : 'outline'}
                  size="small"
                >
                  {twoFaStatus?.enabled ? t('Enabled') : t('Disabled')}
                </Badge>
              </div>
              <Text size="small" className="mt-0.5 block text-ink-muted">
                {twoFaStatus?.enabled
                  ? `${t('Unused recovery backup codes')}: ${twoFaStatus.unused_backup_codes}`
                  : t(
                      'Protect your account with an RFC 6238 6-digit authenticator code and 4 single-use backup codes.',
                    )}
              </Text>
            </div>
            <div className="flex flex-wrap gap-2">
              {!twoFaStatus?.enabled ? (
                <Button
                  type="button"
                  variant="primary"
                  onClick={handleInitiateTwoFaSetup}
                >
                  {t('Enable 2FA')}
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="default"
                    onClick={handleRegenerateBackupCodes}
                  >
                    {t('Regenerate Backup Codes')}
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    onClick={handleDisableTwoFa}
                  >
                    {t('Disable 2FA')}
                  </Button>
                </>
              )}
            </div>
          </div>

          {twoFaSetupData && (
            <div className="space-y-3 rounded-md border border-line p-4">
              <Text size="small" weight="semibold" className="block">
                {t(
                  'Scan or enter this Base32 TOTP secret in your authenticator app:',
                )}
              </Text>
              <code className="bg-surface-subtle block rounded p-2 text-xs">
                {twoFaSetupData.secret}
              </code>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="flex-1">
                  <FormControl id="twofa-enable-code">
                    <FormControl.Label>
                      {t('6-Digit Verification Code')}
                    </FormControl.Label>
                    <TextInput
                      id="twofa-enable-code"
                      value={twoFaConfirmCode}
                      onChange={(e) => setTwoFaConfirmCode(e.target.value)}
                      placeholder="123456"
                      block
                    />
                  </FormControl>
                </div>
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => void handleEnableTwoFa()}
                >
                  {t('Verify & Activate 2FA')}
                </Button>
              </div>
            </div>
          )}

          {displayedBackupCodes && (
            <Alert variant="warning">
              <div className="space-y-1">
                <strong>
                  {t('Save your 4 single-use recovery backup codes now:')}
                </strong>
                <div className="font-mono text-xs">
                  {displayedBackupCodes.join(' · ')}
                </div>
              </div>
            </Alert>
          )}
        </div>
      </Card>

      {/* 4. WebAuthn Passkeys Card */}
      <Card padding="normal">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Heading as="h2" size="medium">
                {t('Passkey (WebAuthn)')}
              </Heading>
              <Badge
                variant={passkeyStatus?.enrolled ? 'primary' : 'outline'}
                size="small"
              >
                {passkeyStatus?.enrolled ? t('Enrolled') : t('Not Enrolled')}
              </Badge>
            </div>
            <Text size="small" className="mt-0.5 block text-ink-muted">
              {passkeyStatus?.credential
                ? `${passkeyStatus.credential.display_name} (RP: ${passkeyStatus.credential.rp_id})`
                : t(
                    'Sign in passwordlessly or satisfy MFA challenges with a hardware security key or biometric passkey.',
                  )}
            </Text>
          </div>
          {passkeyStatus?.enrolled && (
            <Button
              type="button"
              variant="danger"
              onClick={handleRemovePasskey}
            >
              {t('Remove Passkey')}
            </Button>
          )}
        </div>
      </Card>

      {/* 5. Personal Access Tokens (`nap_`) Card */}
      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Heading as="h2" size="medium">
                {t('Personal Access Tokens (PAT)')}
              </Heading>
              <Text size="small" className="mt-0.5 block text-ink-muted">
                {t(
                  'Fine-grained scoped nap_ tokens (max 20) intersected live with your current role and RBAC permissions.',
                )}
              </Text>
            </div>
            <Button
              type="button"
              variant="primary"
              data-testid="open-create-pat-btn"
              onClick={openCreatePatModal}
            >
              {t('Create Personal Access Token')}
            </Button>
          </div>

          {newlyMintedPat && (
            <Alert variant="success">
              <div className="space-y-1">
                <strong>
                  {t('Copy your new personal access token now (shown once):')}
                </strong>
                <code
                  className="block text-xs break-all"
                  data-testid="minted-pat-value"
                >
                  {newlyMintedPat}
                </code>
              </div>
            </Alert>
          )}

          {(patsList ?? []).length > 0 && (
            <div className="space-y-2">
              {(patsList ?? []).map((pat) => (
                <div
                  key={pat.id}
                  className="flex flex-col gap-2 rounded-md border border-line p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <strong>{pat.name}</strong>
                      <code className="text-xs text-ink-muted">
                        nap_...{pat.token_hint}
                      </code>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {pat.scopes.map((sc) => (
                        <Badge key={sc} variant="outline" size="small">
                          {sc}
                        </Badge>
                      ))}
                    </div>
                    <Text size="small" className="block text-ink-muted">
                      {pat.expires_at > 0
                        ? `${t('Expires')}: ${formatTimestamp(pat.expires_at, language)}`
                        : t('Never expires')}
                    </Text>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="default"
                      size="small"
                      onClick={() => openEditPatModal(pat)}
                    >
                      {t('Edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      size="small"
                      onClick={() => void handleDeletePat(pat.id)}
                    >
                      {t('Revoke')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* 6. Active Browser Sessions Card */}
      <LoginSessionsCard />

      {/* 7. Privacy Card */}
      <Card padding="normal">
        <div className="space-y-3">
          <Heading as="h2" size="medium">
            {t('Privacy')}
          </Heading>
          <Separator />
          <label className="flex cursor-pointer items-center gap-2.5 text-sm">
            <Checkbox
              checked={recordIpLog}
              disabled={isSavingPrivacy}
              onChange={(e) => void handleTogglePrivacy(e.target.checked)}
            />
            <span>{t('Record client IP addresses in API usage logs')}</span>
          </label>
        </div>
      </Card>

      {/* 8. Danger Zone: Delete Account */}
      <Card padding="normal">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <Heading as="h2" size="medium" className="text-danger">
              {t('Delete Account')}
            </Heading>
            <Text size="small" className="mt-0.5 block text-ink-muted">
              {isRoot
                ? t('Cannot delete super administrator account')
                : t(
                    'Permanently deactivate your account and revoke all active sessions.',
                  )}
            </Text>
          </div>
          <Button
            type="button"
            variant="danger"
            disabled={isRoot}
            onClick={() => setDeleteDialogOpen(true)}
          >
            {t('Delete account')}
          </Button>
        </div>
      </Card>

      {/* Change Password Dialog */}
      {passwordDialogOpen && (
        <Dialog
          title={t('Change password')}
          onClose={() => setPasswordDialogOpen(false)}
        >
          <Dialog.Body>
            <form
              id="security-password-form"
              onSubmit={handleChangePassword}
              className="space-y-4"
            >
              {user?.has_password !== false &&
                !twoFaStatus?.enabled &&
                !passkeyStatus?.enrolled && (
                  <FormControl id="current-password" required>
                    <FormControl.Label>
                      {t('Current password')}
                    </FormControl.Label>
                    <PasswordInput
                      id="current-password"
                      autoComplete="current-password"
                      value={originalPassword}
                      onChange={(e) => setOriginalPassword(e.target.value)}
                      block
                    />
                  </FormControl>
                )}

              <FormControl id="new-password" required>
                <FormControl.Label>{t('New password')}</FormControl.Label>
                <PasswordInput
                  id="new-password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  block
                />
                <PasswordStrength value={newPassword} />
              </FormControl>

              <FormControl id="confirm-new-password" required>
                <FormControl.Label>{t('Confirm password')}</FormControl.Label>
                <PasswordInput
                  id="confirm-new-password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  block
                />
              </FormControl>
            </form>
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setPasswordDialogOpen(false)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="submit"
              form="security-password-form"
              variant="primary"
              disabled={isChangingPassword}
            >
              {isChangingPassword ? t('Updating...') : t('Update password')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}

      {/* Email Bind / Change Dialog */}
      {emailDialogOpen && (
        <Dialog
          title={
            user?.email ? t('Change Email Address') : t('Bind Email Address')
          }
          onClose={() => setEmailDialogOpen(false)}
        >
          <Dialog.Body>
            {!emailFlowToken ? (
              <div className="space-y-4">
                <FormControl id="bind-new-email" required>
                  <FormControl.Label>
                    {t('New Email Address')}
                  </FormControl.Label>
                  <TextInput
                    id="bind-new-email"
                    type="email"
                    value={nextEmailInput}
                    onChange={(e) => setNextEmailInput(e.target.value)}
                    placeholder="you@example.com"
                    block
                  />
                </FormControl>
              </div>
            ) : (
              <div className="space-y-4">
                <FormControl id="bind-new-email-code" required>
                  <FormControl.Label>
                    {t('New Email 6-Digit Verification Code')}
                  </FormControl.Label>
                  <TextInput
                    id="bind-new-email-code"
                    value={newEmailCode}
                    onChange={(e) => setNewEmailCode(e.target.value)}
                    placeholder="123456"
                    block
                  />
                </FormControl>
                {requiresOldEmailCode && (
                  <FormControl id="bind-old-email-code" required>
                    <FormControl.Label>
                      {t('Current Email 6-Digit Confirmation Code')}
                    </FormControl.Label>
                    <TextInput
                      id="bind-old-email-code"
                      value={oldEmailCode}
                      onChange={(e) => setOldEmailCode(e.target.value)}
                      placeholder="654321"
                      block
                    />
                  </FormControl>
                )}
              </div>
            )}
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setEmailDialogOpen(false)}
            >
              {t('Cancel')}
            </Button>
            {!emailFlowToken ? (
              <Button
                type="button"
                variant="primary"
                onClick={handleStartEmailBind}
              >
                {t('Send Verification Code')}
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleConfirmEmailBind()}
              >
                {t('Confirm Email Binding')}
              </Button>
            )}
          </Dialog.Footer>
        </Dialog>
      )}

      {/* PAT Create / Edit Dialog with `PermissionMatrix` */}
      {patDialogMode !== null && (
        <Dialog
          title={
            patDialogMode === 'create'
              ? t('Create Personal Access Token')
              : t('Edit Personal Access Token')
          }
          onClose={() => setPatDialogMode(null)}
        >
          <Dialog.Body>
            <div className="space-y-4">
              <FormControl id="pat-name-input" required>
                <FormControl.Label>{t('Token Name')}</FormControl.Label>
                <TextInput
                  id="pat-name-input"
                  value={patName}
                  onChange={(e) => setPatName(e.target.value)}
                  placeholder={t('CI / Automation Token')}
                  block
                />
              </FormControl>

              {patDialogMode === 'create' && (
                <FormControl id="pat-expiry-select">
                  <FormControl.Label>{t('Expiration')}</FormControl.Label>
                  <NativeSelect
                    id="pat-expiry-select"
                    value={patExpiryDays}
                    onChange={(e) => setPatExpiryDays(e.target.value)}
                  >
                    <option value="7">{t('7 days')}</option>
                    <option value="30">{t('30 days (Recommended)')}</option>
                    <option value="90">{t('90 days')}</option>
                    <option value="365">{t('1 year')}</option>
                    <option value="0">{t('Never expires')}</option>
                  </NativeSelect>
                </FormControl>
              )}

              <PermissionMatrix
                mode="pat"
                groups={patCatalog?.groups ?? []}
                selectedScopes={patScopes}
                onChangeScopes={setPatScopes}
              />
            </div>
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setPatDialogMode(null)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="primary"
              data-testid="submit-pat-btn"
              onClick={() => void handleSavePat()}
            >
              {patDialogMode === 'create' ? t('Generate Token') : t('Save')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}

      {/* Delete Account Dialog */}
      {deleteDialogOpen && (
        <Dialog
          title={t('Confirm Account Deletion')}
          onClose={() => setDeleteDialogOpen(false)}
        >
          <Dialog.Body>
            <div className="space-y-4">
              <Alert variant="danger">
                {t(
                  'This action immediately revokes all sessions and API keys and cannot be undone.',
                )}
              </Alert>
              <FormControl id="delete-confirm-username" required>
                <FormControl.Label>
                  {t('Type your username to confirm')}:{' '}
                  <strong>{user?.username}</strong>
                </FormControl.Label>
                <TextInput
                  id="delete-confirm-username"
                  value={confirmUsername}
                  onChange={(e) => setConfirmUsername(e.target.value)}
                  block
                />
              </FormControl>
            </div>
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setDeleteDialogOpen(false)}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={isDeletingAccount}
              onClick={() => void handleDeleteAccount()}
            >
              {isDeletingAccount ? t('Deleting...') : t('Delete permanently')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}

      {/* Reusable Non-Replayable `X-Security-Proof` Modal */}
      {proofRequest && (
        <SecurityProofDialog
          open
          scope={proofRequest.scope}
          {...(proofRequest.context ? {context: proofRequest.context} : {})}
          {...(proofRequest.title ? {title: proofRequest.title} : {})}
          onClose={() => setProofRequest(null)}
          onVerified={proofRequest.onVerified}
        />
      )}
    </div>
  );
}
