import {
  Badge,
  Button,
  Card,
  Dialog,
  EmptyState,
  FormControl,
  Heading,
  NativeSelect,
  Spinner,
  Text,
  TextInput,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import {Link} from 'react-router';
import useSWR from 'swr';

import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {formatTimestamp} from '@/utilities/format';
import {api} from '@/utilities/http';

export interface AuditLogEntryDto {
  id: number;
  created_at: number;
  category: string;
  action: string;
  actor_user_id: number;
  actor_username: string;
  actor_role?: number;
  target_user_id?: number;
  target_type: string;
  target_id: string;
  auth_method: string;
  access_token_id: number;
  status: string;
  status_code: number;
  ip: string;
  user_agent: string;
  request_id: string;
  method: string;
  path: string;
  metadata: Record<string, unknown>;
}

interface AuditLogPageResponse {
  items: AuditLogEntryDto[];
  total: number;
  page: number;
  page_size: number;
}

/**
 * Permanent separate audit log viewer (`/usage-logs/audit`, `ROADMAP.md:359, 363`):
 * Supports personal self-audit (`GET /api/audit/self` with `SelfView=true`) and global admin
 * audit inspection (`GET /api/audit` gated by `audit:read`, hiding root events from non-root admins).
 */
export function AuditLogsPage() {
  const {t, language} = useTranslation();
  const user = useAuthStore((s) => s.user);
  const isAdmin = (user?.role ?? 0) >= 10;

  const [scope, setScope] = useState<'self' | 'global'>(
    isAdmin ? 'global' : 'self',
  );
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState('');
  const [keyword, setKeyword] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [selectedItem, setSelectedItem] = useState<AuditLogEntryDto | null>(
    null,
  );

  const {data, isLoading, error} = useSWR<AuditLogPageResponse>(
    ['audit-logs', scope, category, status, appliedKeyword, page, pageSize],
    async () => {
      const endpoint =
        scope === 'global' && isAdmin ? '/api/audit' : '/api/audit/self';
      const params: Record<string, string | number> = {
        p: page,
        page_size: pageSize,
      };
      if (category) params.category = category;
      if (status) params.status = status;
      if (appliedKeyword) params.keyword = appliedKeyword;

      const res = await api.get<ApiEnvelope<AuditLogPageResponse>>(endpoint, {
        params,
        disableDuplicate: true,
        skipErrorHandler: true,
      });
      const checked = requireServerSuccess(res.data);
      return (
        checked.data ?? {
          items: [],
          total: 0,
          page: 1,
          page_size: pageSize,
        }
      );
    },
  );

  const items = data?.items ?? [];
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Heading as="h1" size="large">
            {t('Security & Operation Audit Logs')}
          </Heading>
          <Text size="small" className="mt-1 block text-ink-muted">
            {t(
              'Permanent audit trail across login, security, operation, and personal access token events',
            )}
          </Text>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/usage-logs/common">
            <Button type="button" variant="default" size="small">
              {t('API Usage Logs')}
            </Button>
          </Link>
          {isAdmin && (
            <NativeSelect
              aria-label={t('Audit scope')}
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as 'self' | 'global');
                setPage(1);
              }}
            >
              <option value="global">{t('Global Audit (audit:read)')}</option>
              <option value="self">{t('My Security Activity')}</option>
            </NativeSelect>
          )}
        </div>
      </div>

      <Card padding="normal">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          <FormControl id="audit-category-filter">
            <FormControl.Label>{t('Category')}</FormControl.Label>
            <NativeSelect
              id="audit-category-filter"
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setPage(1);
              }}
            >
              <option value="">{t('All Categories')}</option>
              <option value="login">{t('Login')}</option>
              <option value="security">{t('Security')}</option>
              <option value="operation">{t('Operation')}</option>
              <option value="access_token">{t('Access Token (PAT)')}</option>
            </NativeSelect>
          </FormControl>

          <FormControl id="audit-status-filter">
            <FormControl.Label>{t('Outcome')}</FormControl.Label>
            <NativeSelect
              id="audit-status-filter"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
              }}
            >
              <option value="">{t('All Outcomes')}</option>
              <option value="success">{t('Success')}</option>
              <option value="denied">{t('Denied')}</option>
              <option value="failure">{t('Failure')}</option>
            </NativeSelect>
          </FormControl>

          <FormControl id="audit-keyword-filter">
            <FormControl.Label>{t('Search')}</FormControl.Label>
            <TextInput
              id="audit-keyword-filter"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder={t('Action, username, path, or IP')}
              block
            />
          </FormControl>

          <div className="flex items-end">
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setAppliedKeyword(keyword.trim());
                setPage(1);
              }}
            >
              {t('Filter')}
            </Button>
          </div>
        </div>
      </Card>

      <Card padding="normal">
        {isLoading ? (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        ) : error ? (
          <EmptyState
            title={t('Audit Access Denied or Unavailable')}
            description={error instanceof Error ? error.message : String(error)}
          />
        ) : items.length === 0 ? (
          <EmptyState
            title={t('No audit records found')}
            description={t(
              'No security or operation events match your filters.',
            )}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-ink-muted">
                  <th className="py-2 pr-3">{t('Time')}</th>
                  <th className="py-2 pr-3">{t('Category')}</th>
                  <th className="py-2 pr-3">{t('Action')}</th>
                  <th className="py-2 pr-3">{t('Actor')}</th>
                  <th className="py-2 pr-3">{t('Auth')}</th>
                  <th className="py-2 pr-3">{t('Status')}</th>
                  <th className="py-2 pr-3">{t('IP')}</th>
                  <th className="py-2 text-right">{t('Details')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="border-b border-line/60">
                    <td className="py-2.5 pr-3 text-xs whitespace-nowrap">
                      {formatTimestamp(item.created_at, language)}
                    </td>
                    <td className="py-2.5 pr-3">
                      <Badge variant="outline" size="small">
                        {item.category}
                      </Badge>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs">
                      {item.action}
                    </td>
                    <td className="py-2.5 pr-3">
                      {item.actor_username || `#${item.actor_user_id}`}
                    </td>
                    <td className="py-2.5 pr-3 text-xs">
                      {item.auth_method || '-'}
                    </td>
                    <td className="py-2.5 pr-3">
                      <Badge
                        variant={
                          item.status === 'success' ? 'primary' : 'danger'
                        }
                        size="small"
                      >
                        {item.status} ({item.status_code})
                      </Badge>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs">
                      {item.ip || '-'}
                    </td>
                    <td className="py-2.5 text-right">
                      <Button
                        type="button"
                        variant="default"
                        size="small"
                        onClick={() => setSelectedItem(item)}
                      >
                        {t('Inspect')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="mt-4 flex items-center justify-between text-xs text-ink-muted">
              <span>
                {t('Total')}: {data?.total ?? 0}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="default"
                  size="small"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {t('Previous')}
                </Button>
                <span>
                  {page} / {totalPages}
                </span>
                <Button
                  type="button"
                  variant="default"
                  size="small"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  {t('Next')}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Card>

      {selectedItem && (
        <Dialog
          title={`${t('Audit Event')} #${selectedItem.id} (${selectedItem.action})`}
          onClose={() => setSelectedItem(null)}
        >
          <Dialog.Body>
            <div className="space-y-3 text-xs">
              <div>
                <strong>{t('Path')}:</strong>{' '}
                <code>
                  {selectedItem.method} {selectedItem.path}
                </code>
              </div>
              <div>
                <strong>{t('Request ID')}:</strong>{' '}
                <code>{selectedItem.request_id || '-'}</code>
              </div>
              <div>
                <strong>{t('Metadata')}:</strong>
                <pre className="bg-surface-subtle mt-1 max-h-64 overflow-auto rounded p-3 font-mono text-xs">
                  {JSON.stringify(selectedItem.metadata, null, 2)}
                </pre>
              </div>
            </div>
          </Dialog.Body>
          <Dialog.Footer>
            <Button
              type="button"
              variant="default"
              onClick={() => setSelectedItem(null)}
            >
              {t('Close')}
            </Button>
          </Dialog.Footer>
        </Dialog>
      )}
    </div>
  );
}
