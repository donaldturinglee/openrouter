/** Supported notification channels in `users.setting`. */
export type NotifyType = 'email' | 'webhook' | 'bark' | 'gotify';

/** Normalized user setting payload sent to `POST /api/user/setting`. */
export interface UserSettingsPayload {
  notify_type: NotifyType;
  quota_warning_threshold: number;
  quota_warning_enabled?: boolean;
  webhook_url: string;
  webhook_secret: string;
  notification_email: string;
  bark_url: string;
  gotify_url: string;
  gotify_token: string;
  gotify_priority: number;
  upstream_model_update_notify_enabled: boolean;
  channel_notify_enabled?: boolean;
  accept_unset_model_ratio_model: boolean;
  record_ip_log: boolean;
}

/** Parses `user.setting` (JSON string or object) into a safe `UserSettingsPayload` with defaults. */
export function parseNormalizedUserSettings(
  rawSetting: string | Record<string, unknown> | undefined | null,
): UserSettingsPayload {
  let parsed: Record<string, unknown> = {};
  if (typeof rawSetting === 'string' && rawSetting.trim() !== '') {
    try {
      const json = JSON.parse(rawSetting) as unknown;
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  } else if (
    rawSetting &&
    typeof rawSetting === 'object' &&
    !Array.isArray(rawSetting)
  ) {
    parsed = rawSetting;
  }

  const rawNotify = parsed.notify_type;
  const notifyType: NotifyType =
    rawNotify === 'webhook' || rawNotify === 'bark' || rawNotify === 'gotify'
      ? rawNotify
      : 'email';

  return {
    notify_type: notifyType,
    quota_warning_threshold:
      typeof parsed.quota_warning_threshold === 'number'
        ? parsed.quota_warning_threshold
        : 0,
    quota_warning_enabled:
      typeof parsed.quota_warning_enabled === 'boolean'
        ? parsed.quota_warning_enabled
        : undefined,
    webhook_url:
      typeof parsed.webhook_url === 'string' ? parsed.webhook_url : '',
    webhook_secret:
      typeof parsed.webhook_secret === 'string' ? parsed.webhook_secret : '',
    notification_email:
      typeof parsed.notification_email === 'string'
        ? parsed.notification_email
        : '',
    bark_url: typeof parsed.bark_url === 'string' ? parsed.bark_url : '',
    gotify_url: typeof parsed.gotify_url === 'string' ? parsed.gotify_url : '',
    gotify_token:
      typeof parsed.gotify_token === 'string' ? parsed.gotify_token : '',
    gotify_priority:
      typeof parsed.gotify_priority === 'number' ? parsed.gotify_priority : 5,
    upstream_model_update_notify_enabled: Boolean(
      parsed.upstream_model_update_notify_enabled,
    ),
    channel_notify_enabled:
      typeof parsed.channel_notify_enabled === 'boolean'
        ? parsed.channel_notify_enabled
        : undefined,
    accept_unset_model_ratio_model: Boolean(
      parsed.accept_unset_model_ratio_model,
    ),
    record_ip_log: Boolean(parsed.record_ip_log),
  };
}
