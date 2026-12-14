import {
  Badge,
  Button,
  Card,
  Heading,
  Spinner,
  Text,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import useSWR from 'swr';

import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {api} from '@/utilities/http';

interface MjLogItemDto {
  id: string;
  action: string;
  prompt: string;
  status: string;
  progress: string;
  mode: string;
  imageUrl: string;
  quota: number;
}

/**
 * Phase 9 `/usage-logs/drawing` Console (`ROADMAP.md:395`):
 * Lists Midjourney async drawing tasks (`GET /api/mj/self` or `GET /api/mj`).
 */
export function DrawingLogsPage() {
  const {t} = useTranslation();
  const userRole = useAuthStore((s) => s.user?.role ?? 1);
  const isAdmin = userRole >= 10;
  const [scope, setScope] = useState<'self' | 'all'>('self');

  const {data, isLoading} = useSWR<{items: MjLogItemDto[]; total: number}>(
    ['midjourney-logs', scope, isAdmin],
    async () => {
      const endpoint = isAdmin && scope === 'all' ? '/api/mj' : '/api/mj/self';
      const res = await api.get<
        ApiEnvelope<{items: MjLogItemDto[]; total: number}>
      >(endpoint, {disableDuplicate: true, skipErrorHandler: true});
      const checked = requireServerSuccess(res.data);
      return checked.data ?? {items: [], total: 0};
    },
  );

  return (
    <div className="space-y-6" data-testid="drawing-logs-page">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Heading as="h1" size="large">
            {t('Midjourney Drawing Logs')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'View Midjourney async drawing prompts, actions, modes, and generated artwork',
            )}
          </Text>
        </div>
        {isAdmin && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant={scope === 'self' ? 'primary' : 'default'}
              size="small"
              onClick={() => setScope('self')}
            >
              {t('My Drawings')}
            </Button>
            <Button
              type="button"
              variant={scope === 'all' ? 'primary' : 'default'}
              size="small"
              onClick={() => setScope('all')}
            >
              {t('All Drawings')}
            </Button>
          </div>
        )}
      </div>

      <Card padding="normal">
        {isLoading ? (
          <div className="flex justify-center py-8">
            <Spinner />
          </div>
        ) : (data?.items ?? []).length === 0 ? (
          <Text size="small" className="text-ink-muted">
            {t('No Midjourney drawing logs found.')}
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-ink-muted">
                  <th className="pr-3 pb-2">{t('MJ Task ID')}</th>
                  <th className="pr-3 pb-2">{t('Action / Mode')}</th>
                  <th className="pr-3 pb-2">{t('Prompt')}</th>
                  <th className="pr-3 pb-2">{t('Status')}</th>
                  <th className="pb-2 text-right">{t('Image')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {(data?.items ?? []).map((item) => (
                  <tr key={item.id}>
                    <td className="py-2.5 pr-3 font-mono text-xs">{item.id}</td>
                    <td className="py-2.5 pr-3">
                      {item.action}{' '}
                      <Badge variant="outline" size="small">
                        {item.mode}
                      </Badge>
                    </td>
                    <td className="max-w-xs truncate py-2.5 pr-3 text-xs">
                      {item.prompt || '-'}
                    </td>
                    <td className="py-2.5 pr-3">
                      <Badge
                        variant={
                          item.status === 'SUCCESS'
                            ? 'success'
                            : item.status === 'FAILURE'
                              ? 'danger'
                              : 'attention'
                        }
                        size="small"
                      >
                        {item.status} ({item.progress})
                      </Badge>
                    </td>
                    <td className="py-2.5 text-right text-xs">
                      {item.imageUrl ? (
                        <a
                          href={item.imageUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-brand underline"
                        >
                          {t('View Image')}
                        </a>
                      ) : (
                        '-'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
