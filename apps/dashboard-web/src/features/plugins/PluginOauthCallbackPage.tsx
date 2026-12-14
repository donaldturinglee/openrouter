import {
  Alert,
  Button,
  Card,
  Heading,
  Spinner,
} from '@gamecrafters/base-ui/react';
import {useEffect, useState} from 'react';
import {Link, useParams, useSearchParams} from 'react-router';

import {useTranslation} from '@/stores/locale';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {api} from '@/utilities/http';

/**
 * Phase 9 `/oauth/plugin/:key/callback` (`ROADMAP.md:391, 395`):
 * Completes interactive provider relay plugin `redirect` login by calling
 * `POST /api/channel/plugin_login/callback` (resolving channel via `auth_flows`).
 */
export function PluginOauthCallbackPage() {
  const {t} = useTranslation();
  const {key} = useParams<{key: string}>();
  const [searchParams] = useSearchParams();
  const code = searchParams.get('code') ?? '';
  const state = searchParams.get('state') ?? '';

  const [status, setStatus] = useState<'loading' | 'done' | 'error'>(() =>
    code && state ? 'loading' : 'error',
  );
  const [message, setMessage] = useState(() =>
    code && state ? '' : t('Missing OAuth code or state parameter'),
  );

  useEffect(() => {
    if (!code || !state) {
      return;
    }
    let cancelled = false;
    void api
      .post<ApiEnvelope<{channel_id: number; plugin_key: string}>>(
        '/api/channel/plugin_login/callback',
        {code, state},
        {skipErrorHandler: true},
      )
      .then((res) => {
        if (cancelled) return;
        const checked = requireServerSuccess(res.data);
        setStatus('done');
        setMessage(
          `${t('Plugin credentials linked to channel')} #${checked.data?.channel_id ?? ''}`,
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setStatus('error');
        setMessage(
          err instanceof Error
            ? err.message
            : t('Plugin OAuth callback verification failed'),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [code, state, t]);

  return (
    <div
      className="mx-auto max-w-md py-12"
      data-testid="plugin-oauth-callback-page"
    >
      <Card padding="normal">
        <div className="space-y-4">
          <Heading as="h1" size="medium">
            {t('Provider Plugin Login')} ({key})
          </Heading>
          {status === 'loading' && (
            <div className="flex items-center gap-3 py-4">
              <Spinner />
              <span>{t('Finalizing plugin OAuth handshake...')}</span>
            </div>
          )}
          {status === 'done' && (
            <>
              <Alert variant="success">{message}</Alert>
              <Button as={Link} to="/channels" variant="primary" block>
                {t('Return to Channels')}
              </Button>
            </>
          )}
          {status === 'error' && (
            <>
              <Alert variant="danger">{message}</Alert>
              <Button as={Link} to="/channels" variant="default" block>
                {t('Back to Channels')}
              </Button>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}
