import {
  Badge,
  Button,
  Card,
  EmptyState,
  Heading,
  Separator,
  Spinner,
  Text,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import {useNavigate} from 'react-router';
import useSWR from 'swr';

import type {AuthSessionMeta} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {clearAuthentication} from '@/utilities/authSession';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';

function summarizeUserAgent(rawUa: string | undefined): string {
  const ua = rawUa?.trim() ?? '';
  if (!ua) {
    return 'Unknown client';
  }
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Chrome/')
      ? 'Chrome'
      : ua.includes('Firefox/')
        ? 'Firefox'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Browser';
  const os = ua.includes('Windows')
    ? 'Windows'
    : ua.includes('Mac OS X') || ua.includes('Macintosh')
      ? 'macOS'
      : ua.includes('Android')
        ? 'Android'
        : ua.includes('iPhone') || ua.includes('iPad')
          ? 'iOS'
          : ua.includes('Linux')
            ? 'Linux'
            : '';
  return os ? `${browser} · ${os}` : browser;
}

/** Active login session management card (`GET /api/user/sessions`, revoke single / revoke others). */
export function LoginSessionsCard() {
  const {t, language} = useTranslation();
  const navigate = useNavigate();

  const [revokingSid, setRevokingSid] = useState<string | null>(null);
  const [isRevokingOthers, setIsRevokingOthers] = useState(false);

  const {
    data: sessions,
    isLoading,
    mutate: reloadSessions,
  } = useSWR<AuthSessionMeta[]>('user-active-sessions', async () => {
    const res = await api.get<ApiEnvelope<AuthSessionMeta[]>>(
      '/api/user/sessions',
      {disableDuplicate: true},
    );
    const checked = requireServerSuccess(res.data);
    return checked.data ?? [];
  });

  const otherSessionsCount = (sessions ?? []).filter((s) => !s.current).length;

  const handleRevokeSession = async (session: AuthSessionMeta) => {
    setRevokingSid(session.sid);
    try {
      const res = await api.delete<
        ApiEnvelope<{revoked_sid: string; current: boolean}>
      >(`/api/user/sessions/${encodeURIComponent(session.sid)}`, {
        skipErrorHandler: true,
      });
      const checked = requireServerSuccess(res.data);
      if (checked.data?.current || session.current) {
        clearAuthentication(true, 'complete');
        toast.success(t('Signed out of current session'));
        await navigate('/sign-in', {replace: true});
        return;
      }
      toast.success(t('Session revoked'));
      await reloadSessions();
    } catch (error) {
      handleServerError(error, t('Failed to revoke session'));
    } finally {
      setRevokingSid(null);
    }
  };

  const handleRevokeOthers = async () => {
    setIsRevokingOthers(true);
    try {
      const res = await api.post<ApiEnvelope<{revoked_count: number}>>(
        '/api/user/sessions/revoke-others',
        {},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Other sessions signed out'));
      await reloadSessions();
    } catch (error) {
      handleServerError(error, t('Failed to revoke other sessions'));
    } finally {
      setIsRevokingOthers(false);
    }
  };

  return (
    <Card padding="normal">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <Heading as="h2" size="medium">
              {t('Active Login Sessions')}
            </Heading>
            <Text size="small" className="block text-ink-muted">
              {t('Manage devices currently signed in to your account')}
            </Text>
          </div>

          {otherSessionsCount > 0 && (
            <Button
              type="button"
              variant="danger"
              size="small"
              disabled={isRevokingOthers}
              onClick={handleRevokeOthers}
            >
              {isRevokingOthers
                ? t('Revoking...')
                : t('Sign out other sessions')}
            </Button>
          )}
        </div>

        <Separator />

        {isLoading ? (
          <div className="flex justify-center py-8">
            <Spinner />
          </div>
        ) : !sessions || sessions.length === 0 ? (
          <EmptyState title={t('No active sessions')} />
        ) : (
          <div className="divide-y divide-line">
            {sessions.map((session) => (
              <div
                key={session.sid}
                className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Text weight="semibold">
                      {summarizeUserAgent(session.user_agent)}
                    </Text>
                    {session.current && (
                      <Badge variant="success" size="small">
                        {t('Current')}
                      </Badge>
                    )}
                    {session.login_method && (
                      <Badge variant="outline" size="small">
                        {session.login_method}
                      </Badge>
                    )}
                  </div>
                  <Text size="small" className="block text-ink-muted">
                    {session.ip || '127.0.0.1'}
                    {session.last_active_at
                      ? ` · ${t('Last active')}: ${formatTimestamp(session.last_active_at, language)}`
                      : ''}
                    {session.expires_at
                      ? ` · ${t('Expires')}: ${formatTimestamp(session.expires_at, language)}`
                      : ''}
                  </Text>
                </div>

                <div>
                  <Button
                    type="button"
                    variant="default"
                    size="small"
                    disabled={revokingSid === session.sid}
                    onClick={() => void handleRevokeSession(session)}
                  >
                    {session.current ? t('Sign out') : t('Revoke')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
