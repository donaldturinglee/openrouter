import {
  Alert,
  Button,
  Card,
  Checkbox,
  Dialog,
  FormControl,
  Heading,
  PasswordInput,
  Separator,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import {useNavigate} from 'react-router';
import useSWR from 'swr';

import {parseNormalizedUserSettings} from '@/features/profile/userSettings';
import {LoginSessionsCard} from '@/features/security/LoginSessionsCard';
import {PasswordStrength} from '@/features/setup/PasswordStrength';
import {evaluatePasswordStrength} from '@/features/setup/passwordPolicy';
import {useAuthStore, type AuthUser} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {clearAuthentication} from '@/utilities/authSession';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {api} from '@/utilities/http';

/** Security & Access page (`/security`): password change, active sessions, privacy switch, and account deletion. */
export function SecurityPage() {
  const {t} = useTranslation();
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

  const user = selfUser ?? storeUser;
  const isRoot = (user?.role ?? 0) >= 100;

  // Password Change Dialog state
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [originalPassword, setOriginalPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);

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
      await navigate('/sign-in', {replace: true});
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
          {t('Manage your password, active login sessions, and account safety')}
        </Text>
      </div>

      {/* Password Management Card */}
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
            {t('Change password')}
          </Button>
        </div>
      </Card>

      {/* Active Browser Sessions Card */}
      <LoginSessionsCard />

      {/* Privacy Card */}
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

      {/* Danger Zone: Delete Account */}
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
          width="medium"
        >
          <Dialog.Body>
            <form
              id="change-password-form"
              onSubmit={handleChangePassword}
              className="space-y-4"
            >
              {user?.has_password !== false && (
                <FormControl id="current-password" required>
                  <FormControl.Label>{t('Current password')}</FormControl.Label>
                  <PasswordInput
                    id="current-password"
                    autoComplete="current-password"
                    value={originalPassword}
                    onChange={(e) => setOriginalPassword(e.target.value)}
                    block
                  />
                </FormControl>
              )}

              <div>
                <FormControl id="new-password" required>
                  <FormControl.Label>{t('New password')}</FormControl.Label>
                  <PasswordInput
                    id="new-password"
                    autoComplete="new-password"
                    aria-describedby="security-password-strength"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    block
                  />
                </FormControl>
                <PasswordStrength
                  id="security-password-strength"
                  value={newPassword}
                />
              </div>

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
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                onClick={() => setPasswordDialogOpen(false)}
              >
                {t('Cancel')}
              </Button>
              <Button
                type="submit"
                form="change-password-form"
                variant="primary"
                disabled={isChangingPassword}
              >
                {isChangingPassword ? t('Updating...') : t('Update password')}
              </Button>
            </div>
          </Dialog.Footer>
        </Dialog>
      )}

      {/* Delete Account Dialog */}
      {deleteDialogOpen && user && (
        <Dialog
          title={t('Delete account')}
          onClose={() => setDeleteDialogOpen(false)}
          width="medium"
        >
          <Dialog.Body>
            <div className="space-y-4">
              <Alert variant="danger">
                {t(
                  'This action will sign you out immediately and disable your account.',
                )}
              </Alert>
              <FormControl id="delete-confirm-username" required>
                <FormControl.Label>
                  {t('Type "{{username}}" to confirm', {
                    username: user.username,
                  })}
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
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setDeleteDialogOpen(false)}>
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={
                  isDeletingAccount || confirmUsername.trim() !== user.username
                }
                onClick={() => void handleDeleteAccount()}
              >
                {isDeletingAccount ? t('Deleting...') : t('Delete account')}
              </Button>
            </div>
          </Dialog.Footer>
        </Dialog>
      )}
    </div>
  );
}
