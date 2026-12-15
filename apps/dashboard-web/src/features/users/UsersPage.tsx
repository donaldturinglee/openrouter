import {
  Badge,
  Button,
  Card,
  Dialog,
  EmptyState,
  FormControl,
  Heading,
  NativeSelect,
  PasswordInput,
  Spinner,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {isValidAccountEmail} from '@/features/auth/accountEmail';
import {
  PermissionMatrix,
  type AuthzCatalogResourceDto,
  type RbacOverrideItem,
} from '@/features/security/PermissionMatrix';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';
import {evaluatePasswordStrength} from '@/utilities/passwordPolicy';

interface AdminUserItem {
  id: number;
  username: string;
  display_name: string;
  role: number;
  status: number;
  email: string;
  group: string;
  quota: number;
  used_quota: number;
  request_count: number;
  remark: string;
  created_at: number;
  last_login_at: number;
  deleted_at: string | null;
}

interface UsersPageResponse {
  page: number;
  page_size: number;
  total: number;
  items: AdminUserItem[];
}

function getRoleBadge(role: number, t: (key: string) => string) {
  if (role >= 100) {
    return (
      <Badge variant="danger" size="small">
        {t('Root')}
      </Badge>
    );
  }
  if (role >= 10) {
    return (
      <Badge variant="primary" size="small">
        {t('Admin')}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" size="small">
      {t('User')}
    </Badge>
  );
}

/** Admin user management page (`/users`): search, role assignment, enable/disable, quota adjustment, and CRUD. */
export function UsersPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);
  const myRole = useAuthStore((state) => state.user?.role ?? 1);

  const [keyword, setKeyword] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 10;

  // Create / Edit Dialog state
  const [mutateMode, setMutateMode] = useState<'create' | 'edit' | null>(null);
  const [editingUser, setEditingUser] = useState<AdminUserItem | null>(null);
  const [formUsername, setFormUsername] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formDisplayName, setFormDisplayName] = useState('');
  const [formPassword, setFormPassword] = useState('');
  const [formGroup, setFormGroup] = useState('default');
  const [formRemark, setFormRemark] = useState('');
  const [formRole, setFormRole] = useState(1);
  const [isMutating, setIsMutating] = useState(false);

  // Quota Dialog state
  const [quotaTarget, setQuotaTarget] = useState<AdminUserItem | null>(null);
  const [quotaMode, setQuotaMode] = useState<'add' | 'subtract' | 'override'>(
    'add',
  );
  const [quotaAmount, setQuotaAmount] = useState('500000');
  const [isAdjustingQuota, setIsAdjustingQuota] = useState(false);

  // Admin RBAC `PermissionMatrix` Dialog state (`ROADMAP.md:363`)
  const [permTarget, setPermTarget] = useState<AdminUserItem | null>(null);
  const [authzCatalog, setAuthzCatalog] = useState<AuthzCatalogResourceDto[]>(
    [],
  );
  const [rbacOverrides, setRbacOverrides] = useState<RbacOverrideItem[]>([]);
  const [savingPermissions, setSavingPermissions] = useState(false);

  const openPermissionsDialog = async (target: AdminUserItem) => {
    try {
      const [catRes, permRes] = await Promise.all([
        api.get<ApiEnvelope<AuthzCatalogResourceDto[]>>('/api/authz/catalog', {
          disableDuplicate: true,
          skipErrorHandler: true,
        }),
        api.get<ApiEnvelope<{overrides: RbacOverrideItem[]}>>(
          `/api/user/${target.id}/permissions`,
          {disableDuplicate: true, skipErrorHandler: true},
        ),
      ]);
      const catChecked = requireServerSuccess(catRes.data);
      const permChecked = requireServerSuccess(permRes.data);
      setAuthzCatalog(Array.isArray(catChecked.data) ? catChecked.data : []);
      setRbacOverrides(permChecked.data?.overrides ?? []);
      setPermTarget(target);
    } catch (err) {
      handleServerError(err, t('Failed to load user RBAC permissions'));
    }
  };

  const handleSaveUserPermissions = async () => {
    if (!permTarget) return;
    setSavingPermissions(true);
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        `/api/user/${permTarget.id}/permissions`,
        {overrides: rbacOverrides},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Admin RBAC permissions updated'));
      setPermTarget(null);
    } catch (err) {
      handleServerError(err, t('Failed to save RBAC permissions'));
    } finally {
      setSavingPermissions(false);
    }
  };

  const hasFilters =
    appliedKeyword !== '' || roleFilter !== '' || statusFilter !== '';

  const {
    data: pageData,
    isLoading,
    mutate: reloadUsers,
  } = useSWR<UsersPageResponse>(
    ['admin-users', page, pageSize, appliedKeyword, roleFilter, statusFilter],
    async () => {
      const endpoint = hasFilters ? '/api/user/search' : '/api/user/';
      const params: Record<string, string | number> = {
        p: page,
        page_size: pageSize,
      };
      if (appliedKeyword) {
        params.keyword = appliedKeyword;
      }
      if (roleFilter) {
        params.role = Number(roleFilter);
      }
      if (statusFilter) {
        params.status = Number(statusFilter);
      }
      const res = await api.get<ApiEnvelope<UsersPageResponse>>(endpoint, {
        params,
        disableDuplicate: true,
      });
      const checked = requireServerSuccess(res.data);
      return (
        checked.data ?? {
          page: 1,
          page_size: pageSize,
          total: 0,
          items: [],
        }
      );
    },
  );

  const openCreateDialog = () => {
    setMutateMode('create');
    setEditingUser(null);
    setFormUsername('');
    setFormEmail('');
    setFormDisplayName('');
    setFormPassword('');
    setFormGroup('default');
    setFormRemark('');
    setFormRole(1);
  };

  const openEditDialog = (target: AdminUserItem) => {
    setMutateMode('edit');
    setEditingUser(target);
    setFormUsername(target.username);
    setFormDisplayName(target.display_name);
    setFormPassword('');
    setFormGroup(target.group || 'default');
    setFormRemark(target.remark || '');
    setFormRole(target.role);
  };

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    setPage(1);
    setAppliedKeyword(keyword.trim());
  };

  const handleSaveUser = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = formUsername.trim();
    if (!trimmedName || Array.from(trimmedName).length > 20) {
      toast.error(t('Username must be 1 to 20 characters'));
      return;
    }
    if (mutateMode === 'create' && !isValidAccountEmail(formEmail)) {
      toast.error(t('Please enter a valid email address'));
      return;
    }
    if (mutateMode === 'create' || formPassword !== '') {
      if (!evaluatePasswordStrength(formPassword).meetsLengthPolicy) {
        toast.error(t('Password must contain between 8 and 128 characters.'));
        return;
      }
    }

    setIsMutating(true);
    try {
      if (mutateMode === 'create') {
        const res = await api.post<ApiEnvelope<null>>(
          '/api/user/',
          {
            username: trimmedName,
            email: formEmail.trim(),
            password: formPassword,
            display_name: formDisplayName.trim() || trimmedName,
            role: formRole,
            group: formGroup.trim() || 'default',
            remark: formRemark.trim(),
          },
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('User created'));
      } else if (mutateMode === 'edit' && editingUser) {
        const res = await api.post<ApiEnvelope<null>>(
          `/api/user/${editingUser.id}`,
          {
            id: editingUser.id,
            username: trimmedName,
            display_name: formDisplayName.trim(),
            group: formGroup.trim() || 'default',
            remark: formRemark,
            ...(formPassword !== '' ? {password: formPassword} : {}),
          },
          {skipErrorHandler: true},
        );
        requireServerSuccess(res.data);
        toast.success(t('Update successful'));
      }
      setMutateMode(null);
      await reloadUsers();
    } catch (error) {
      handleServerError(error, t('Failed to save user'));
    } finally {
      setIsMutating(false);
    }
  };

  const handleManageAction = async (
    targetId: number,
    action: 'enable' | 'disable' | 'promote' | 'demote' | 'delete',
  ) => {
    try {
      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        '/api/user/manage',
        {id: targetId, action},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Update successful'));
      await reloadUsers();
    } catch (error) {
      handleServerError(error, t('Action failed'));
    }
  };

  const handlePermanentDelete = async (targetId: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(`/api/user/${targetId}`, {
        skipErrorHandler: true,
      });
      requireServerSuccess(res.data);
      toast.success(t('User permanently deleted'));
      await reloadUsers();
    } catch (error) {
      handleServerError(error, t('Failed to delete user'));
    }
  };

  const handleAdjustQuota = async (event: FormEvent) => {
    event.preventDefault();
    if (!quotaTarget) {
      return;
    }
    const numericVal = Math.trunc(Number(quotaAmount));
    if (!Number.isFinite(numericVal)) {
      toast.error(t('Invalid parameters'));
      return;
    }
    setIsAdjustingQuota(true);
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/user/manage',
        {
          id: quotaTarget.id,
          action: 'add_quota',
          mode: quotaMode,
          value: numericVal,
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Quota updated'));
      setQuotaTarget(null);
      await reloadUsers();
    } catch (error) {
      handleServerError(error, t('Failed to adjust quota'));
    } finally {
      setIsAdjustingQuota(false);
    }
  };

  const items = pageData?.items ?? [];
  const total = pageData?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h1" size="large">
            {t('Users')}
          </Heading>
          <Text as="p" size="small" className="mt-1 block text-ink-muted">
            {t('Manage user accounts, roles, status, and quota balances')}
          </Text>
        </div>

        <Button type="button" variant="primary" onClick={openCreateDialog}>
          {t('Add User')}
        </Button>
      </div>

      {/* Filters */}
      <Card padding="normal">
        <form
          onSubmit={handleSearchSubmit}
          className="grid gap-3 sm:grid-cols-4"
        >
          <TextInput
            placeholder={t('Search username, email, or ID')}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            block
          />
          <NativeSelect
            aria-label={t('Role')}
            value={roleFilter}
            onChange={(e) => {
              setPage(1);
              setRoleFilter(e.target.value);
            }}
            block
          >
            <NativeSelect.Option value="">{t('All roles')}</NativeSelect.Option>
            <NativeSelect.Option value="1">{t('User')}</NativeSelect.Option>
            <NativeSelect.Option value="10">{t('Admin')}</NativeSelect.Option>
            <NativeSelect.Option value="100">{t('Root')}</NativeSelect.Option>
          </NativeSelect>
          <NativeSelect
            aria-label={t('Status')}
            value={statusFilter}
            onChange={(e) => {
              setPage(1);
              setStatusFilter(e.target.value);
            }}
            block
          >
            <NativeSelect.Option value="">
              {t('All statuses')}
            </NativeSelect.Option>
            <NativeSelect.Option value="1">{t('Enabled')}</NativeSelect.Option>
            <NativeSelect.Option value="2">{t('Disabled')}</NativeSelect.Option>
            <NativeSelect.Option value="-1">{t('Deleted')}</NativeSelect.Option>
          </NativeSelect>
          <Button type="submit" variant="default">
            {t('Search')}
          </Button>
        </form>
      </Card>

      {/* Users Table */}
      <Card padding="normal">
        {isLoading ? (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        ) : items.length === 0 ? (
          <EmptyState title={t('No users found')} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-ink-muted uppercase">
                  <th className="py-2.5 pr-4">ID</th>
                  <th className="py-2.5 pr-4">{t('Username')}</th>
                  <th className="py-2.5 pr-4">{t('Role')}</th>
                  <th className="py-2.5 pr-4">{t('Status')}</th>
                  <th className="py-2.5 pr-4">{t('Group')}</th>
                  <th className="py-2.5 pr-4">{t('Balance')}</th>
                  <th className="py-2.5 text-right">{t('Actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((item) => {
                  const canManage = myRole === 100 || myRole > item.role;
                  const canHardDelete = myRole > item.role;
                  const isDeleted = item.deleted_at !== null;
                  return (
                    <tr key={item.id}>
                      <td className="py-3 pr-4 font-mono text-xs">{item.id}</td>
                      <td className="py-3 pr-4">
                        <div className="font-medium text-ink">
                          {item.username}
                        </div>
                        {item.email && (
                          <div className="text-xs text-ink-muted">
                            {item.email}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4">
                        {getRoleBadge(item.role, t)}
                      </td>
                      <td className="py-3 pr-4">
                        {isDeleted ? (
                          <Badge variant="danger" size="small">
                            {t('Deleted')}
                          </Badge>
                        ) : item.status === 1 ? (
                          <Badge variant="success" size="small">
                            {t('Enabled')}
                          </Badge>
                        ) : (
                          <Badge variant="attention" size="small">
                            {t('Disabled')}
                          </Badge>
                        )}
                      </td>
                      <td className="py-3 pr-4">{item.group}</td>
                      <td className="py-3 pr-4 font-mono text-xs">
                        {formatQuotaWithCurrency(
                          item.quota,
                          currency,
                          language,
                        )}
                      </td>
                      <td className="py-3 text-right">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {canManage && !isDeleted && (
                            <>
                              <Button
                                type="button"
                                size="small"
                                onClick={() => openEditDialog(item)}
                              >
                                {t('Edit')}
                              </Button>
                              <Button
                                type="button"
                                size="small"
                                onClick={() => {
                                  setQuotaTarget(item);
                                  setQuotaMode('add');
                                  setQuotaAmount('500000');
                                }}
                              >
                                {t('Quota')}
                              </Button>
                              {item.role < 100 && (
                                <Button
                                  type="button"
                                  size="small"
                                  onClick={() =>
                                    void handleManageAction(
                                      item.id,
                                      item.status === 1 ? 'disable' : 'enable',
                                    )
                                  }
                                >
                                  {item.status === 1
                                    ? t('Disable')
                                    : t('Enable')}
                                </Button>
                              )}
                              {myRole === 100 && item.role === 1 && (
                                <Button
                                  type="button"
                                  size="small"
                                  onClick={() =>
                                    void handleManageAction(item.id, 'promote')
                                  }
                                >
                                  {t('Promote')}
                                </Button>
                              )}
                              {myRole === 100 && item.role === 10 && (
                                <>
                                  <Button
                                    type="button"
                                    size="small"
                                    variant="default"
                                    data-testid={`permissions-btn-${item.id}`}
                                    onClick={() =>
                                      void openPermissionsDialog(item)
                                    }
                                  >
                                    {t('Permissions')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="small"
                                    onClick={() =>
                                      void handleManageAction(item.id, 'demote')
                                    }
                                  >
                                    {t('Demote')}
                                  </Button>
                                </>
                              )}
                            </>
                          )}
                          {canHardDelete && (
                            <Button
                              type="button"
                              variant="danger"
                              size="small"
                              onClick={() =>
                                void handlePermanentDelete(item.id)
                              }
                            >
                              {t('Delete')}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {total > pageSize && (
          <div className="mt-4 flex items-center justify-between border-t border-line pt-3 text-xs text-ink-muted">
            <span>
              {t('Page')} {page} / {totalPages} ({total})
            </span>
            <div className="flex gap-2">
              <Button
                type="button"
                size="small"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                {t('Previous')}
              </Button>
              <Button
                type="button"
                size="small"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                {t('Next')}
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Create / Edit User Dialog */}
      {mutateMode && (
        <Dialog
          title={mutateMode === 'create' ? t('Add User') : t('Edit User')}
          onClose={() => setMutateMode(null)}
          width="medium"
        >
          <Dialog.Body>
            <form
              id="admin-user-mutate-form"
              onSubmit={handleSaveUser}
              className="space-y-4"
            >
              <FormControl id="admin-user-username" required>
                <FormControl.Label>{t('Username')}</FormControl.Label>
                <TextInput
                  id="admin-user-username"
                  value={formUsername}
                  onChange={(e) => setFormUsername(e.target.value)}
                  block
                />
              </FormControl>

              {mutateMode === 'create' && (
                <FormControl id="admin-user-email" required>
                  <FormControl.Label>{t('Email')}</FormControl.Label>
                  <TextInput
                    id="admin-user-email"
                    type="email"
                    autoComplete="off"
                    required
                    value={formEmail}
                    onChange={(e) => setFormEmail(e.target.value)}
                    block
                  />
                </FormControl>
              )}

              <FormControl id="admin-user-display-name">
                <FormControl.Label>{t('Display name')}</FormControl.Label>
                <TextInput
                  id="admin-user-display-name"
                  value={formDisplayName}
                  onChange={(e) => setFormDisplayName(e.target.value)}
                  block
                />
              </FormControl>

              <FormControl
                id="admin-user-password"
                required={mutateMode === 'create'}
              >
                <FormControl.Label>
                  {mutateMode === 'create'
                    ? t('Password')
                    : t('New password (leave blank to keep current)')}
                </FormControl.Label>
                <PasswordInput
                  id="admin-user-password"
                  autoComplete="new-password"
                  value={formPassword}
                  onChange={(e) => setFormPassword(e.target.value)}
                  block
                />
              </FormControl>

              {mutateMode === 'create' && myRole === 100 && (
                <FormControl id="admin-user-role">
                  <FormControl.Label>{t('Role')}</FormControl.Label>
                  <NativeSelect
                    id="admin-user-role"
                    value={String(formRole)}
                    onChange={(e) => setFormRole(Number(e.target.value))}
                    block
                  >
                    <NativeSelect.Option value="1">
                      {t('User')}
                    </NativeSelect.Option>
                    <NativeSelect.Option value="10">
                      {t('Admin')}
                    </NativeSelect.Option>
                  </NativeSelect>
                </FormControl>
              )}

              <FormControl id="admin-user-group">
                <FormControl.Label>{t('Group')}</FormControl.Label>
                <TextInput
                  id="admin-user-group"
                  value={formGroup}
                  onChange={(e) => setFormGroup(e.target.value)}
                  block
                />
              </FormControl>

              <FormControl id="admin-user-remark">
                <FormControl.Label>{t('Remark')}</FormControl.Label>
                <TextInput
                  id="admin-user-remark"
                  value={formRemark}
                  onChange={(e) => setFormRemark(e.target.value)}
                  block
                />
              </FormControl>
            </form>
          </Dialog.Body>
          <Dialog.Footer>
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setMutateMode(null)}>
                {t('Cancel')}
              </Button>
              <Button
                type="submit"
                form="admin-user-mutate-form"
                variant="primary"
                disabled={isMutating}
              >
                {isMutating ? t('Saving...') : t('Save')}
              </Button>
            </div>
          </Dialog.Footer>
        </Dialog>
      )}

      {/* Quota Adjustment Dialog */}
      {quotaTarget && (
        <Dialog
          title={`${t('Adjust quota')}: ${quotaTarget.username}`}
          onClose={() => setQuotaTarget(null)}
          width="small"
        >
          <Dialog.Body>
            <form
              id="admin-quota-form"
              onSubmit={handleAdjustQuota}
              className="space-y-4"
            >
              <FormControl id="quota-mode">
                <FormControl.Label>{t('Mode')}</FormControl.Label>
                <NativeSelect
                  id="quota-mode"
                  value={quotaMode}
                  onChange={(e) =>
                    setQuotaMode(
                      e.target.value as 'add' | 'subtract' | 'override',
                    )
                  }
                  block
                >
                  <NativeSelect.Option value="add">
                    {t('Add')}
                  </NativeSelect.Option>
                  <NativeSelect.Option value="subtract">
                    {t('Subtract')}
                  </NativeSelect.Option>
                  <NativeSelect.Option value="override">
                    {t('Override')}
                  </NativeSelect.Option>
                </NativeSelect>
              </FormControl>

              <FormControl id="quota-amount" required>
                <FormControl.Label>
                  {t('Raw quota units')} (500,000 = $1.00)
                </FormControl.Label>
                <TextInput
                  id="quota-amount"
                  type="number"
                  value={quotaAmount}
                  onChange={(e) => setQuotaAmount(e.target.value)}
                  block
                />
              </FormControl>
            </form>
          </Dialog.Body>
          <Dialog.Footer>
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setQuotaTarget(null)}>
                {t('Cancel')}
              </Button>
              <Button
                type="submit"
                form="admin-quota-form"
                variant="primary"
                disabled={isAdjustingQuota}
              >
                {isAdjustingQuota ? t('Updating...') : t('Confirm')}
              </Button>
            </div>
          </Dialog.Footer>
        </Dialog>
      )}
      {/* Casbin RBAC `PermissionMatrix` Dialog (`ROADMAP.md:363`) */}
      {permTarget && (
        <Dialog
          title={`${t('Admin RBAC Permissions')}: ${permTarget.username}`}
          onClose={() => setPermTarget(null)}
        >
          <Dialog.Body>
            <PermissionMatrix
              mode="rbac"
              catalog={authzCatalog}
              overrides={rbacOverrides}
              onChangeOverrides={setRbacOverrides}
            />
          </Dialog.Body>
          <Dialog.Footer>
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setPermTarget(null)}>
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                data-testid="save-user-permissions-btn"
                disabled={savingPermissions}
                onClick={() => void handleSaveUserPermissions()}
              >
                {savingPermissions ? t('Saving...') : t('Save Permissions')}
              </Button>
            </div>
          </Dialog.Footer>
        </Dialog>
      )}
    </div>
  );
}
