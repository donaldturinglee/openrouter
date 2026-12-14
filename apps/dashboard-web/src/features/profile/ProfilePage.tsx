import {
  Avatar,
  Badge,
  Button,
  Card,
  Checkbox,
  FormControl,
  Heading,
  NativeSelect,
  Separator,
  Spinner,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {CheckinCalendarCard} from '@/features/profile/CheckinCalendarCard';
import {
  parseNormalizedUserSettings,
  type NotifyType,
  type UserSettingsPayload,
} from '@/features/profile/userSettings';
import {
  INTERFACE_LANGUAGE_OPTIONS,
  type InterfaceLanguageCode,
} from '@/i18n/locales';
import {useAuthStore, type AuthUser} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {formatNumber, formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';

function roleLabelKey(role: number): string {
  if (role >= 100) {
    return 'Root';
  }
  if (role >= 10) {
    return 'Admin';
  }
  return 'User';
}

/** User profile page (`/profile`) covering profile editing, notification channels, and interface language. */
export function ProfilePage() {
  const {t, language, setLanguage} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);
  const storeUser = useAuthStore((state) => state.user);
  const updateStoreUser = useAuthStore((state) => state.updateUser);

  const {
    data: profile,
    isLoading,
    mutate: reloadProfile,
  } = useSWR<AuthUser>('self-profile', async () => {
    const res = await api.get<ApiEnvelope<AuthUser>>('/api/user/self', {
      disableDuplicate: true,
    });
    const checked = requireServerSuccess(res.data);
    if (!checked.data) {
      throw new Error('Failed to load profile');
    }
    updateStoreUser(checked.data);
    return checked.data;
  });

  const activeUser = profile ?? storeUser;

  const [usernameDraft, setUsernameDraft] = useState<string | null>(null);
  const [displayNameDraft, setDisplayNameDraft] = useState<string | null>(null);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  const [settingsDraft, setSettingsDraft] =
    useState<UserSettingsPayload | null>(null);
  const [isSavingSettings, setIsSavingSettings] = useState(false);

  const username = usernameDraft ?? activeUser?.username ?? '';
  const displayName = displayNameDraft ?? activeUser?.display_name ?? '';
  const settingsForm =
    settingsDraft ?? parseNormalizedUserSettings(activeUser?.setting);

  const updateSettingsForm = (
    updater: (prev: UserSettingsPayload) => UserSettingsPayload,
  ) => {
    setSettingsDraft((prev) =>
      updater(prev ?? parseNormalizedUserSettings(activeUser?.setting)),
    );
  };

  if (isLoading && !activeUser) {
    return (
      <div className="flex flex-1 items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  if (!activeUser) {
    return null;
  }

  const handleSaveProfile = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedUser = username.trim();
    if (!trimmedUser || Array.from(trimmedUser).length > 20) {
      toast.error(t('Username must be 1 to 20 characters'));
      return;
    }
    setIsSavingProfile(true);
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/user/self',
        {
          username: trimmedUser,
          display_name: displayName.trim(),
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Update successful'));
      setUsernameDraft(null);
      setDisplayNameDraft(null);
      await reloadProfile();
    } catch (error) {
      handleServerError(error, t('Failed to update profile'));
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleSaveNotifications = async (event: FormEvent) => {
    event.preventDefault();
    setIsSavingSettings(true);
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/user/setting',
        settingsForm,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Settings updated'));
      setSettingsDraft(null);
      await reloadProfile();
    } catch (error) {
      handleServerError(error, t('Failed to update settings'));
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleLanguageSelect = async (nextLang: InterfaceLanguageCode) => {
    setLanguage(nextLang);
    try {
      const res = await api.post<ApiEnvelope<null>>(
        '/api/user/self',
        {language: nextLang},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Update successful'));
      setUsernameDraft(null);
      setDisplayNameDraft(null);
      await reloadProfile();
    } catch (error) {
      handleServerError(error, t('Failed to update language preference'));
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <div>
        <Heading as="h1" size="large">
          {t('Profile')}
        </Heading>
        <Text as="p" size="small" className="mt-1 block text-ink-muted">
          {t('Manage your account profile, notification methods, and language')}
        </Text>
      </div>

      {/* Overview Header Card */}
      <Card padding="normal">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3.5">
            <Avatar size={48}>
              <Avatar.Fallback
                name={activeUser.display_name || activeUser.username}
              />
            </Avatar>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Heading as="h2" size="medium">
                  {activeUser.display_name || activeUser.username}
                </Heading>
                <Badge variant="primary" size="small">
                  {t(roleLabelKey(activeUser.role))}
                </Badge>
                <Badge variant="outline" size="small">
                  ID: {activeUser.id}
                </Badge>
              </div>
              <Text size="small" className="block text-ink-muted">
                @{activeUser.username}
                {activeUser.email ? ` · ${activeUser.email}` : ''}
                {activeUser.group
                  ? ` · ${t('Group')}: ${activeUser.group}`
                  : ''}
              </Text>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-4 border-t border-line pt-3 sm:border-t-0 sm:pt-0">
            <div>
              <Text size="small" className="block text-ink-muted">
                {t('Balance')}
              </Text>
              <Text weight="semibold">
                {formatQuotaWithCurrency(
                  activeUser.quota ?? 0,
                  currency,
                  language,
                )}
              </Text>
            </div>
            <div>
              <Text size="small" className="block text-ink-muted">
                {t('Used Quota')}
              </Text>
              <Text weight="semibold">
                {formatQuotaWithCurrency(
                  activeUser.used_quota ?? 0,
                  currency,
                  language,
                )}
              </Text>
            </div>
            <div>
              <Text size="small" className="block text-ink-muted">
                {t('Requests')}
              </Text>
              <Text weight="semibold">
                {formatNumber(activeUser.request_count ?? 0, language)}
              </Text>
            </div>
          </div>
        </div>
      </Card>

      {/* Daily Check-In Calendar Card */}
      <CheckinCalendarCard onCheckedIn={reloadProfile} />

      {/* Basic Profile Form */}
      <Card padding="normal">
        <form onSubmit={handleSaveProfile} className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Basic Information')}
          </Heading>
          <Separator />

          <div className="grid gap-4 sm:grid-cols-2">
            <FormControl id="profile-username" required>
              <FormControl.Label>{t('Username')}</FormControl.Label>
              <TextInput
                id="profile-username"
                value={username}
                onChange={(e) => setUsernameDraft(e.target.value)}
                block
              />
            </FormControl>

            <FormControl id="profile-display-name">
              <FormControl.Label>{t('Display name')}</FormControl.Label>
              <TextInput
                id="profile-display-name"
                value={displayName}
                onChange={(e) => setDisplayNameDraft(e.target.value)}
                block
              />
            </FormControl>
          </div>

          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={isSavingProfile}>
              {isSavingProfile ? t('Saving...') : t('Save profile')}
            </Button>
          </div>
        </form>
      </Card>

      {/* Notification Settings Card */}
      <Card padding="normal">
        <form onSubmit={handleSaveNotifications} className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Notification Settings')}
          </Heading>
          <Separator />

          <div className="grid gap-4 sm:grid-cols-2">
            <FormControl id="profile-notify-type">
              <FormControl.Label>{t('Notification method')}</FormControl.Label>
              <NativeSelect
                id="profile-notify-type"
                value={settingsForm.notify_type}
                onChange={(e) =>
                  updateSettingsForm((prev) => ({
                    ...prev,
                    notify_type: e.target.value as NotifyType,
                  }))
                }
                block
              >
                <NativeSelect.Option value="email">
                  {t('Email')}
                </NativeSelect.Option>
                <NativeSelect.Option value="webhook">
                  Webhook
                </NativeSelect.Option>
                <NativeSelect.Option value="bark">Bark</NativeSelect.Option>
                <NativeSelect.Option value="gotify">Gotify</NativeSelect.Option>
              </NativeSelect>
            </FormControl>

            <FormControl id="profile-warning-threshold">
              <FormControl.Label>
                {t('Quota warning threshold')}
              </FormControl.Label>
              <TextInput
                id="profile-warning-threshold"
                type="number"
                min={0}
                value={String(settingsForm.quota_warning_threshold)}
                onChange={(e) =>
                  updateSettingsForm((prev) => ({
                    ...prev,
                    quota_warning_threshold: Math.max(
                      0,
                      Number(e.target.value) || 0,
                    ),
                  }))
                }
                block
              />
            </FormControl>
          </div>

          {settingsForm.notify_type === 'email' && (
            <FormControl id="profile-notification-email">
              <FormControl.Label>{t('Notification email')}</FormControl.Label>
              <TextInput
                id="profile-notification-email"
                type="email"
                placeholder={activeUser.email || 'alerts@example.com'}
                value={settingsForm.notification_email}
                onChange={(e) =>
                  updateSettingsForm((prev) => ({
                    ...prev,
                    notification_email: e.target.value,
                  }))
                }
                block
              />
            </FormControl>
          )}

          {settingsForm.notify_type === 'webhook' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormControl id="profile-webhook-url" required>
                <FormControl.Label>Webhook URL</FormControl.Label>
                <TextInput
                  id="profile-webhook-url"
                  placeholder="https://hooks.example.com/notify"
                  value={settingsForm.webhook_url}
                  onChange={(e) =>
                    updateSettingsForm((prev) => ({
                      ...prev,
                      webhook_url: e.target.value,
                    }))
                  }
                  block
                />
              </FormControl>
              <FormControl id="profile-webhook-secret">
                <FormControl.Label>{t('Webhook secret')}</FormControl.Label>
                <TextInput
                  id="profile-webhook-secret"
                  value={settingsForm.webhook_secret}
                  onChange={(e) =>
                    updateSettingsForm((prev) => ({
                      ...prev,
                      webhook_secret: e.target.value,
                    }))
                  }
                  block
                />
              </FormControl>
            </div>
          )}

          {settingsForm.notify_type === 'bark' && (
            <FormControl id="profile-bark-url" required>
              <FormControl.Label>Bark URL</FormControl.Label>
              <TextInput
                id="profile-bark-url"
                placeholder="https://api.day.app/your-key"
                value={settingsForm.bark_url}
                onChange={(e) =>
                  updateSettingsForm((prev) => ({
                    ...prev,
                    bark_url: e.target.value,
                  }))
                }
                block
              />
            </FormControl>
          )}

          {settingsForm.notify_type === 'gotify' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormControl id="profile-gotify-url" required>
                <FormControl.Label>Gotify URL</FormControl.Label>
                <TextInput
                  id="profile-gotify-url"
                  placeholder="https://gotify.example.com"
                  value={settingsForm.gotify_url}
                  onChange={(e) =>
                    updateSettingsForm((prev) => ({
                      ...prev,
                      gotify_url: e.target.value,
                    }))
                  }
                  block
                />
              </FormControl>
              <FormControl id="profile-gotify-token" required>
                <FormControl.Label>Gotify Token</FormControl.Label>
                <TextInput
                  id="profile-gotify-token"
                  value={settingsForm.gotify_token}
                  onChange={(e) =>
                    updateSettingsForm((prev) => ({
                      ...prev,
                      gotify_token: e.target.value,
                    }))
                  }
                  block
                />
              </FormControl>
            </div>
          )}

          <div className="space-y-2 pt-1">
            <label className="flex cursor-pointer items-center gap-2.5 text-sm">
              <Checkbox
                checked={Boolean(settingsForm.quota_warning_enabled)}
                onChange={(e) =>
                  updateSettingsForm((prev) => ({
                    ...prev,
                    quota_warning_enabled: e.target.checked,
                  }))
                }
              />
              <span>{t('Enable low-balance warning notifications')}</span>
            </label>

            {activeUser.role >= 10 && (
              <label className="flex cursor-pointer items-center gap-2.5 text-sm">
                <Checkbox
                  checked={Boolean(settingsForm.channel_notify_enabled)}
                  onChange={(e) =>
                    updateSettingsForm((prev) => ({
                      ...prev,
                      channel_notify_enabled: e.target.checked,
                    }))
                  }
                />
                <span>{t('Enable admin channel health alerts')}</span>
              </label>
            )}
          </div>

          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={isSavingSettings}>
              {isSavingSettings ? t('Saving...') : t('Save settings')}
            </Button>
          </div>
        </form>
      </Card>

      {/* Language Preference Card */}
      <Card padding="normal">
        <div className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Language Preference')}
          </Heading>
          <Separator />

          <FormControl id="profile-language">
            <FormControl.Label>{t('Interface language')}</FormControl.Label>
            <NativeSelect
              id="profile-language"
              value={language}
              onChange={(e) =>
                void handleLanguageSelect(
                  e.target.value as InterfaceLanguageCode,
                )
              }
              block
            >
              {INTERFACE_LANGUAGE_OPTIONS.map((opt) => (
                <NativeSelect.Option key={opt.code} value={opt.code}>
                  {opt.label}
                </NativeSelect.Option>
              ))}
            </NativeSelect>
          </FormControl>
        </div>
      </Card>
    </div>
  );
}
