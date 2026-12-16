import {
  Alert,
  FormControl,
  NativeSelect,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import {Link, useNavigate, useSearchParams} from 'react-router';

import {AuthShell} from '@/features/auth/AuthShell';
import {useTranslation} from '@/stores/locale';
import {
  applyAuthBundle,
  sanitizeRedirectPath,
  type ServerAuthBundle,
} from '@/utilities/authSession';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

/**
 * Second-factor login verification page (`/otp`, `ROADMAP.md:361`):
 * Completes `auth.login` challenge via 6-digit TOTP, single-use backup code, or WebAuthn Passkey.
 */
export function OtpVerifyPage() {
  const {t} = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const flowToken = searchParams.get('flow_token') ?? '';
  const rawMethods = (searchParams.get('methods') ?? 'totp,backup_code')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  const redirectTarget = sanitizeRedirectPath(searchParams.get('redirect'));

  const [method, setMethod] = useState<string>(rawMethods[0] ?? 'totp');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!flowToken) {
      toast.error(t('Missing verification flow token'));
      return;
    }

    setSubmitting(true);
    try {
      if (method === 'passkey') {
        const beginRes = await api.post<
          ApiEnvelope<{flow_token: string; publicKey: Record<string, unknown>}>
        >(
          '/api/user/passkey/verify/begin',
          {login_flow_token: flowToken},
          {skipAuthRefresh: true, skipErrorHandler: true},
        );
        const beginChecked = requireServerSuccess(beginRes.data);
        if (!beginChecked.data || !navigator.credentials?.get) {
          throw new Error(t('WebAuthn Passkey is not available'));
        }
        const pk = beginChecked.data.publicKey;
        const challengeBytes = Uint8Array.from(
          atob(
            String(pk.challenge ?? '')
              .replace(/-/g, '+')
              .replace(/_/g, '/'),
          ),
          (c) => c.charCodeAt(0),
        );
        const cred = (await navigator.credentials.get({
          publicKey: {
            challenge: challengeBytes,
            rpId: String(pk.rpId ?? window.location.hostname),
            userVerification: 'required',
          },
        })) as PublicKeyCredential | null;
        if (!cred) {
          throw new Error(t('Passkey verification cancelled'));
        }
        const assertion = cred.response as AuthenticatorAssertionResponse;
        const toB64Url = (buf: ArrayBuffer) =>
          btoa(String.fromCharCode(...new Uint8Array(buf)))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
        const finishRes = await api.post<ApiEnvelope<ServerAuthBundle>>(
          '/api/user/passkey/verify/finish',
          {
            login_flow_token: flowToken,
            passkey_flow_token: beginChecked.data.flow_token,
            assertion: {
              id: cred.id,
              type: cred.type,
              response: {
                clientDataJSON: toB64Url(assertion.clientDataJSON),
                authenticatorData: toB64Url(assertion.authenticatorData),
                signature: toB64Url(assertion.signature),
              },
            },
          },
          {skipAuthRefresh: true, skipErrorHandler: true},
        );
        const checked = requireServerSuccess(finishRes.data);
        if (checked.data) {
          applyAuthBundle(checked.data, true);
        }
      } else {
        const res = await api.post<ApiEnvelope<ServerAuthBundle>>(
          '/api/user/login/verify',
          {
            flow_token: flowToken,
            method,
            code: code.trim(),
          },
          {skipAuthRefresh: true, skipErrorHandler: true},
        );
        const checked = requireServerSuccess(res.data);
        if (checked.data) {
          applyAuthBundle(checked.data, true);
        }
      }

      toast.success(t('Two-factor verification succeeded'));
      await navigate(redirectTarget, {replace: true});
    } catch (err) {
      handleServerError(err, t('Two-factor verification failed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title={t('Two-Factor Verification')}
      subtitle={t('Complete second-factor authentication to finish signing in')}
      footer={
        <Text size="small" className="text-ink-muted">
          <Link to="/signin" className="gc-ui-signin-link">
            {t('Back to sign in')}
          </Link>
        </Text>
      }
    >
      {!flowToken ? (
        <Alert variant="warning">
          {t('Login session expired. Please sign in again.')}
        </Alert>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <FormControl id="otp-method">
            <FormControl.Label>{t('Verification Method')}</FormControl.Label>
            <NativeSelect
              id="otp-method"
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            >
              {rawMethods.includes('totp') && (
                <option value="totp">
                  {t('Authenticator App (6-digit TOTP)')}
                </option>
              )}
              {rawMethods.includes('backup_code') && (
                <option value="backup_code">
                  {t('Single-Use Backup Code')}
                </option>
              )}
              {rawMethods.includes('passkey') && (
                <option value="passkey">{t('Passkey (WebAuthn)')}</option>
              )}
            </NativeSelect>
          </FormControl>

          {method !== 'passkey' && (
            <FormControl id="otp-code" required>
              <FormControl.Label>
                {method === 'backup_code'
                  ? t('Backup Recovery Code')
                  : t('6-Digit Verification Code')}
              </FormControl.Label>
              <TextInput
                id="otp-code"
                autoComplete="one-time-code"
                placeholder={method === 'backup_code' ? 'XXXX-XXXX' : '123456'}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                block
              />
            </FormControl>
          )}

          <button
            type="submit"
            className="gc-auth-btn-primary"
            aria-busy={submitting}
            disabled={submitting}
          >
            {submitting ? t('Verifying...') : t('Verify & Sign In')}
          </button>
        </form>
      )}
    </AuthShell>
  );
}
