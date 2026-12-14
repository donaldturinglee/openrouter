import {Alert, Button, Spinner, Text} from '@gamecrafters/base-ui/react';
import {useEffect, useState} from 'react';
import {Link, useNavigate, useParams, useSearchParams} from 'react-router';

import {AuthShell} from '@/features/auth/AuthShell';
import {useTranslation} from '@/stores/locale';
import {
  applyAuthBundle,
  sanitizeRedirectPath,
  type ServerAuthBundle,
} from '@/utilities/authSession';
import {
  getServerErrorMessage,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

type CallbackPayload = ServerAuthBundle & {
  intent?: 'login' | 'bind' | 'verify';
  redirect_path?: string;
  provider?: string;
  external_id?: string;
  oauth_verify_token?: string;
  mfa_required?: boolean;
  flow_token?: string;
  methods?: string[];
};

/**
 * Federated authentication callback page (`/oauth` for WeChat & `/oauth/:provider` for unified
 * OAuth/OIDC `login`, `bind`, and `verify` popup `postMessage` callbacks, `ROADMAP.md:361`).
 */
export function OauthCallbackPage() {
  const {t} = useTranslation();
  const navigate = useNavigate();
  const {provider} = useParams<{provider?: string}>();
  const [searchParams] = useSearchParams();

  const code = searchParams.get('code') ?? '';
  const state = searchParams.get('state') ?? '';

  const [status, setStatus] = useState<'loading' | 'done' | 'error'>(() =>
    code ? 'loading' : 'error',
  );
  const [message, setMessage] = useState(() =>
    code ? '' : t('Missing OAuth authorization code'),
  );

  useEffect(() => {
    if (!code) {
      return;
    }

    let cancelled = false;
    const endpoint = provider
      ? `/api/oauth/${encodeURIComponent(provider)}`
      : '/api/oauth/wechat';
    const params: Record<string, string> = provider ? {code, state} : {code};

    void api
      .get<ApiEnvelope<CallbackPayload>>(endpoint, {
        params,
        disableDuplicate: true,
        skipAuthRefresh: true,
        skipErrorHandler: true,
      })
      .then(async (res) => {
        if (cancelled) return;
        const checked = requireServerSuccess(res.data);
        const data = checked.data;
        if (!data) {
          throw new Error(t('Empty OAuth callback payload'));
        }

        if (data.mfa_required && data.flow_token) {
          const methodsParam = (data.methods ?? ['totp']).join(',');
          await navigate(
            `/otp?flow_token=${encodeURIComponent(data.flow_token)}&methods=${encodeURIComponent(methodsParam)}`,
            {replace: true},
          );
          return;
        }

        if (data.intent === 'bind' || data.intent === 'verify') {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(
              {
                type: 'openrouter:oauth-callback',
                intent: data.intent,
                provider: data.provider ?? provider ?? 'wechat',
                external_id: data.external_id,
                oauth_verify_token: data.oauth_verify_token,
              },
              window.location.origin,
            );
          }
          setStatus('done');
          setMessage(
            data.intent === 'verify'
              ? t(
                  'Identity verified. You may close this window and return to the security dialog.',
                )
              : t('External account linked successfully.'),
          );
          return;
        }

        if (data.access_token) {
          applyAuthBundle(data, true);
          const target = sanitizeRedirectPath(data.redirect_path);
          await navigate(target, {replace: true});
          return;
        }

        setStatus('done');
        setMessage(t('Authentication completed.'));
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setStatus('error');
          setMessage(getServerErrorMessage(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [navigate, provider, searchParams, t]);

  return (
    <AuthShell
      title={
        provider
          ? `${t('OAuth Callback')} (${provider})`
          : t('WeChat Authentication')
      }
      subtitle={t('Completing external identity verification')}
    >
      {status === 'loading' && (
        <div className="flex flex-col items-center gap-3 py-6">
          <Spinner />
          <Text size="small" className="text-ink-muted">
            {t('Verifying authorization code...')}
          </Text>
        </div>
      )}

      {status === 'done' && (
        <div className="space-y-4">
          <Alert variant="success">{message}</Alert>
          <Button
            type="button"
            variant="primary"
            block
            onClick={() => {
              if (window.opener && !window.opener.closed) {
                window.close();
              } else {
                void navigate('/security', {replace: true});
              }
            }}
          >
            {t('Continue')}
          </Button>
        </div>
      )}

      {status === 'error' && (
        <div className="space-y-4">
          <Alert variant="danger">{message}</Alert>
          <Link
            to="/sign-in"
            className="block text-center text-sm text-accent underline"
          >
            {t('Return to sign in')}
          </Link>
        </div>
      )}
    </AuthShell>
  );
}
