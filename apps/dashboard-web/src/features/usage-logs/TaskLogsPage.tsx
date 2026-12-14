import {
  Badge,
  Button,
  Card,
  Dialog,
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

interface TaskLogItemDto {
  task_id: string;
  platform: string;
  action: string;
  model: string;
  status: string;
  progress: string;
  quota: number;
  submit_time: number;
  fail_reason: string;
}

interface TaskArtifactItemDto {
  key: string;
  mimeType: string;
  filename?: string;
  signed_content_url: string;
}

/**
 * Phase 9 `/usage-logs/task` Console (`ROADMAP.md:395`):
 * Lists async video/music/responses tasks (`GET /api/task/self` or `GET /api/task`)
 * and provides online artifact preview via HMAC-signed `?access=` URLs.
 */
export function TaskLogsPage() {
  const {t} = useTranslation();
  const userRole = useAuthStore((s) => s.user?.role ?? 1);
  const isAdmin = userRole >= 10;

  const [scope, setScope] = useState<'self' | 'all'>('self');
  const [previewTaskId, setPreviewTaskId] = useState<string | null>(null);

  const {data, isLoading} = useSWR<{items: TaskLogItemDto[]; total: number}>(
    ['phase9-task-logs', scope, isAdmin],
    async () => {
      const endpoint =
        isAdmin && scope === 'all' ? '/api/task' : '/api/task/self';
      const res = await api.get<
        ApiEnvelope<{items: TaskLogItemDto[]; total: number}>
      >(endpoint, {disableDuplicate: true, skipErrorHandler: true});
      const checked = requireServerSuccess(res.data);
      return checked.data ?? {items: [], total: 0};
    },
  );

  const {data: previewArtifacts, isLoading: loadingArtifacts} = useSWR<
    TaskArtifactItemDto[]
  >(
    previewTaskId ? ['phase9-task-artifacts', previewTaskId] : null,
    async () => {
      const res = await api.get<ApiEnvelope<TaskArtifactItemDto[]>>(
        `/api/task/${encodeURIComponent(previewTaskId!)}/artifacts`,
        {disableDuplicate: true, skipErrorHandler: true},
      );
      const checked = requireServerSuccess(res.data);
      return Array.isArray(checked.data) ? checked.data : [];
    },
  );

  return (
    <div className="space-y-6" data-testid="task-logs-page">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Heading as="h1" size="large">
            {t('Async Task Logs')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'Inspect async video, music, and background response tasks and preview artifacts',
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
              {t('My Tasks')}
            </Button>
            <Button
              type="button"
              variant={scope === 'all' ? 'primary' : 'default'}
              size="small"
              onClick={() => setScope('all')}
            >
              {t('All Tasks')}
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
            {t('No async task logs found.')}
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-ink-muted">
                  <th className="pr-3 pb-2">{t('Task ID')}</th>
                  <th className="pr-3 pb-2">{t('Driver')}</th>
                  <th className="pr-3 pb-2">{t('Model')}</th>
                  <th className="pr-3 pb-2">{t('Status')}</th>
                  <th className="pr-3 pb-2">{t('Quota')}</th>
                  <th className="pb-2 text-right">{t('Artifacts')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {(data?.items ?? []).map((item) => (
                  <tr key={item.task_id}>
                    <td className="py-2.5 pr-3 font-mono text-xs">
                      {item.task_id}
                    </td>
                    <td className="py-2.5 pr-3">{item.platform}</td>
                    <td className="py-2.5 pr-3 font-mono text-xs">
                      {item.model}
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
                    <td className="py-2.5 pr-3 font-mono text-xs">
                      {item.quota}
                    </td>
                    <td className="py-2.5 text-right">
                      <Button
                        type="button"
                        variant="default"
                        size="small"
                        onClick={() => setPreviewTaskId(item.task_id)}
                      >
                        {t('Preview Artifacts')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {previewTaskId && (
        <Dialog
          title={`${t('Task Artifacts')}: ${previewTaskId}`}
          onClose={() => setPreviewTaskId(null)}
        >
          <Dialog.Body>
            {loadingArtifacts ? (
              <div className="flex justify-center py-6">
                <Spinner />
              </div>
            ) : (previewArtifacts ?? []).length === 0 ? (
              <Text size="small" className="text-ink-muted">
                {t('No artifacts available for this task yet.')}
              </Text>
            ) : (
              <div className="space-y-3">
                {(previewArtifacts ?? []).map((art) => (
                  <div
                    key={art.key}
                    className="space-y-2 rounded border border-line p-3 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <strong>{art.filename ?? art.key}</strong>
                      <Badge variant="outline" size="small">
                        {art.mimeType}
                      </Badge>
                    </div>
                    <a
                      href={art.signed_content_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-brand underline"
                    >
                      {t('Open Signed Stream')} ({art.key})
                    </a>
                  </div>
                ))}
              </div>
            )}
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setPreviewTaskId(null)}
            >
              {t('Close')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}
    </div>
  );
}
