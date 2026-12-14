import {
  Alert,
  Button,
  Dialog,
  FormControl,
  NativeSelect,
  PasswordInput,
  Spinner,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useEffect, useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

interface VerifyMethodsDto {
  scope: string;
  methods: Array<'totp' | 'backup_code' | 'passkey' | 'password' | 'oauth'>;
  mfa_required: boolean;
}

interface IssuedProofDto {
  proof: string;
  expires_at: number;
  scope: string;
  method: string;
  context_hash: string;
}

export interface SecurityProofDialogProps {
  open: boolean;
  scope: string;
  context?: Record<string, unknown>;
  title?: string;
  onClose: () => void;
  onVerified: (proofJwt: string) => Promise<void> | void;
}

/**
 * Non-replayable `X-Security-Proof` step-up modal (`ROADMAP.md:341, 362`):
 * Queries `GET /api/verify/methods?scope=...`, collects the strongest available factor
 * (`totp`, `backup_code`, `passkey`, `password`, or `oauth` popup re-auth), and mints a
 * single-use 1-minute `X-Security-Proof` JWT bound to `(scope, context)`.
 */
export function SecurityProofDialog(props: SecurityProofDialogProps) {
  const {t} = useTranslation();
  const [selectedMethodOverride, setSelectedMethod] = useState<string>('');
  const [codeValue, setCodeValue] = useState('');
  const [passwordValue, setPasswordValue] = useState('');
  const [oauthVerifyToken, setOauthVerifyToken] = useState('');
  const [oauthProviderSlug, setOauthProviderSlug] = useState('github');
  const [submitting, setSubmitting] = useState(false);

  const {data: methodsDto, isLoading: loadingMethods} =
    useSWR<VerifyMethodsDto>(
      props.open && props.scope
        ? ['security-verify-methods', props.scope]
        : null,
      async () => {
        try {
          const res = await api.get<ApiEnvelope<VerifyMethodsDto>>(
            '/api/verify/methods',
            {
              params: {scope: props.scope},
              disableDuplicate: true,
              skipErrorHandler: true,
            },
          );
          const checked = requireServerSuccess(res.data);
          return (
            checked.data ?? {
              scope: props.scope,
              methods: [],
              mfa_required: false,
            }
          );
        } catch (err) {
          handleServerError(err, t('Failed to load verification methods'));
          throw err;
        }
      },
    );

  const methods = methodsDto?.methods ?? [];
  const selectedMethod =
    selectedMethodOverride &&
    methods.includes(
      selectedMethodOverride as VerifyMethodsDto['methods'][number],
    )
      ? selectedMethodOverride
      : (methods[0] ?? '');

  // Listen for OAuth popup `intent="verify"` `postMessage` callback (`ROADMAP.md:341, 361`)
  useEffect(() => {
    if (!props.open) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) {
        return;
      }
      const data = event.data as
        | {type?: string; intent?: string; oauth_verify_token?: string}
        | undefined;
      if (
        data?.type === 'openrouter:oauth-callback' &&
        data.intent === 'verify' &&
        data.oauth_verify_token
      ) {
        setOauthVerifyToken(data.oauth_verify_token);
        toast.success(t('OAuth identity verified'));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [props.open, t]);

  if (!props.open) {
    return null;
  }

  const handleOpenOauthVerifyPopup = async () => {
    try {
      const res = await api.post<
        ApiEnvelope<{authorization_url: string; state: string}>
      >(
        '/api/oauth/state',
        {provider: oauthProviderSlug, intent: 'verify'},
        {skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      const url = checked.data?.authorization_url;
      if (url) {
        window.open(url, 'openrouter_oauth_verify', 'width=560,height=680');
      }
    } catch (err) {
      handleServerError(err, t('Failed to start OAuth verification'));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedMethod) {
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        scope: props.scope,
        method: selectedMethod,
        ...(props.context ? {context: props.context} : {}),
      };

      if (selectedMethod === 'totp' || selectedMethod === 'backup_code') {
        payload.code = codeValue.trim();
      } else if (selectedMethod === 'password') {
        payload.password = passwordValue;
      } else if (selectedMethod === 'oauth') {
        payload.oauth_verify_token = oauthVerifyToken.trim();
      } else if (selectedMethod === 'passkey') {
        const beginRes = await api.post<
          ApiEnvelope<{flow_token: string; publicKey: Record<string, unknown>}>
        >('/api/user/passkey/verify/begin', {}, {skipErrorHandler: true});
        const beginChecked = requireServerSuccess(beginRes.data);
        if (!beginChecked.data || !navigator.credentials?.get) {
          throw new Error(
            t('WebAuthn Passkey is not supported in this browser'),
          );
        }
        const pkOpts = beginChecked.data.publicKey;
        const challengeBytes = Uint8Array.from(
          atob(
            String(pkOpts.challenge ?? '')
              .replace(/-/g, '+')
              .replace(/_/g, '/'),
          ),
          (c) => c.charCodeAt(0),
        );
        const cred = (await navigator.credentials.get({
          publicKey: {
            challenge: challengeBytes,
            rpId: String(pkOpts.rpId ?? window.location.hostname),
            userVerification: 'required',
          },
        })) as PublicKeyCredential | null;
        if (!cred) {
          throw new Error(t('Passkey verification cancelled'));
        }
        const assertionResp = cred.response as AuthenticatorAssertionResponse;
        const toB64Url = (buf: ArrayBuffer) =>
          btoa(String.fromCharCode(...new Uint8Array(buf)))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
        payload.passkey_flow_token = beginChecked.data.flow_token;
        payload.passkey_assertion = {
          id: cred.id,
          type: cred.type,
          response: {
            clientDataJSON: toB64Url(assertionResp.clientDataJSON),
            authenticatorData: toB64Url(assertionResp.authenticatorData),
            signature: toB64Url(assertionResp.signature),
          },
        };
      }

      const verifyRes = await api.post<ApiEnvelope<IssuedProofDto>>(
        '/api/verify',
        payload,
        {skipErrorHandler: true},
      );
      const checked = requireServerSuccess(verifyRes.data);
      const proof = checked.data?.proof;
      if (!proof) {
        throw new Error('Missing security proof token');
      }
      await props.onVerified(proof);
      props.onClose();
    } catch (err) {
      handleServerError(err, t('Security verification failed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      title={props.title ?? t('Security Verification Required')}
      onClose={props.onClose}
    >
      <Dialog.Body>
        {loadingMethods ? (
          <div className="flex items-center justify-center py-6">
            <Spinner />
          </div>
        ) : methods.length === 0 ? (
          <Alert variant="warning">
            {t(
              'This sensitive operation requires 2FA or a Passkey. Please enroll 2FA or a Passkey first.',
            )}
          </Alert>
        ) : (
          <form
            id="security-proof-form"
            onSubmit={handleSubmit}
            className="space-y-4"
          >
            <Text size="small" className="block text-ink-muted">
              {t('Verify your identity to authorize')}:{' '}
              <code>{props.scope}</code>
            </Text>

            <FormControl id="verify-method-select">
              <FormControl.Label>{t('Verification Method')}</FormControl.Label>
              <NativeSelect
                id="verify-method-select"
                value={selectedMethod}
                onChange={(e) => setSelectedMethod(e.target.value)}
              >
                {methods.map((m) => (
                  <option key={m} value={m}>
                    {m === 'totp'
                      ? t('6-Digit Authenticator Code (TOTP)')
                      : m === 'backup_code'
                        ? t('2FA Recovery Backup Code')
                        : m === 'passkey'
                          ? t('Passkey (WebAuthn)')
                          : m === 'password'
                            ? t('Account Password')
                            : t('OAuth Account Re-authentication')}
                  </option>
                ))}
              </NativeSelect>
            </FormControl>

            {(selectedMethod === 'totp' ||
              selectedMethod === 'backup_code') && (
              <FormControl id="verify-otp-input" required>
                <FormControl.Label>
                  {selectedMethod === 'totp'
                    ? t('6-Digit TOTP Code')
                    : t('Backup Code')}
                </FormControl.Label>
                <TextInput
                  id="verify-otp-input"
                  value={codeValue}
                  onChange={(e) => setCodeValue(e.target.value)}
                  placeholder={
                    selectedMethod === 'totp' ? '123456' : 'XXXX-XXXX'
                  }
                  block
                />
              </FormControl>
            )}

            {selectedMethod === 'password' && (
              <FormControl id="verify-password-input" required>
                <FormControl.Label>{t('Current Password')}</FormControl.Label>
                <PasswordInput
                  id="verify-password-input"
                  value={passwordValue}
                  onChange={(e) => setPasswordValue(e.target.value)}
                  placeholder={t('Enter your password')}
                  block
                />
              </FormControl>
            )}

            {selectedMethod === 'oauth' && (
              <div className="space-y-2">
                <FormControl id="verify-oauth-provider">
                  <FormControl.Label>{t('OAuth Provider')}</FormControl.Label>
                  <TextInput
                    id="verify-oauth-provider"
                    value={oauthProviderSlug}
                    onChange={(e) => setOauthProviderSlug(e.target.value)}
                    block
                  />
                </FormControl>
                <Button
                  type="button"
                  variant="default"
                  onClick={() => void handleOpenOauthVerifyPopup()}
                >
                  {t('Open OAuth Verification Popup')}
                </Button>
              </div>
            )}
          </form>
        )}
      </Dialog.Body>
      <Dialog.Footer>
        <Button type="button" variant="default" onClick={props.onClose}>
          {t('Cancel')}
        </Button>
        {methods.length > 0 && (
          <Button
            type="submit"
            form="security-proof-form"
            variant="primary"
            disabled={submitting}
          >
            {submitting ? t('Verifying...') : t('Confirm & Continue')}
          </Button>
        )}
      </Dialog.Footer>
    </Dialog>
  );
}
