import type {PublicStatusVo} from '../../../api/vo/status_response.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import type {AppConfig} from '../../../infrastructure/configuration/application.js';
import type {OptionCenter} from './option_service.js';
import type {SetupManager} from './setup_service.js';

function parseJsonArraySafe<T>(raw: string): T[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function resolvePasskeyRpIds(optionCenter: OptionCenter): {
  rpId: string;
  rpIds: string[];
} {
  const configuredRpId = optionCenter.get('passkey.rp_id').trim();
  const legacyRaw = optionCenter.get('passkey.legacy_rp_ids').trim();
  const legacyIds = legacyRaw
    ? legacyRaw
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];

  let effectiveRpId = configuredRpId;
  if (!effectiveRpId) {
    const rawServerAddress =
      optionCenter.get('ServerAddress').trim() || 'http://localhost:3000';
    try {
      effectiveRpId = new URL(rawServerAddress).hostname.toLowerCase();
    } catch {
      effectiveRpId = 'localhost';
    }
  }

  const allRpIds = Array.from(
    new Set([effectiveRpId, ...legacyIds].filter(Boolean)),
  );
  return {rpId: effectiveRpId, rpIds: allRpIds};
}

/** Builds the public `GET /api/status` response object (`footer_html` included without ETag). */
export async function buildPublicStatus(deps: {
  config: AppConfig;
  startTimeSeconds: number;
  optionCenter: OptionCenter;
  setupManager: SetupManager;
  db: DatabaseClient;
}): Promise<PublicStatusVo> {
  const {config, startTimeSeconds, optionCenter, setupManager, db} = deps;
  const isSetup = await setupManager.resolveIsInitialized(db);

  const serverAddress =
    optionCenter.get('ServerAddress').trim() || 'http://localhost:3000';
  const quotaDisplayType =
    optionCenter.get('general_setting.quota_display_type') || 'USD';
  const telegramClientId = optionCenter.get('telegram.client_id').trim();
  const telegramClientSecret = optionCenter
    .get('telegram.client_secret')
    .trim();
  const oidcDisplayName =
    optionCenter.get('oidc.display_name').trim() || 'OIDC';
  const passkeyRp = resolvePasskeyRpIds(optionCenter);

  const apiInfoEnabled = optionCenter.getBool(
    'console_setting.api_info_enabled',
  );
  const uptimeKumaEnabled = optionCenter.getBool(
    'console_setting.uptime_kuma_enabled',
  );
  const announcementsEnabled = optionCenter.getBool(
    'console_setting.announcements_enabled',
  );
  const faqEnabled = optionCenter.getBool('console_setting.faq_enabled');

  const status: PublicStatusVo = {
    version: config.version,
    start_time: startTimeSeconds,
    email_verification: optionCenter.getBool('EmailVerificationEnabled'),
    github_oauth: optionCenter.getBool('GitHubOAuthEnabled'),
    github_client_id: optionCenter.get('GitHubClientId'),
    discord_oauth: optionCenter.getBool('discord.enabled'),
    discord_client_id: optionCenter.get('discord.client_id'),
    linuxdo_oauth: optionCenter.getBool('LinuxDOOAuthEnabled'),
    linuxdo_client_id: optionCenter.get('LinuxDOClientId'),
    linuxdo_minimum_trust_level: optionCenter.getNumber(
      'LinuxDOMinimumTrustLevel',
      0,
    ),
    telegram_oauth: optionCenter.getBool('TelegramOAuthEnabled'),
    telegram_oauth_configured:
      telegramClientId !== '' && telegramClientSecret !== '',
    telegram_bot_name: optionCenter.get('TelegramBotName'),
    theme: 'default',
    system_name: optionCenter.get('SystemName') || 'New API',
    logo: optionCenter.get('Logo'),
    footer_html: optionCenter.get('Footer'),
    wechat_qrcode: optionCenter.get('WeChatAccountQRCodeImageURL'),
    wechat_login: optionCenter.getBool('WeChatAuthEnabled'),
    server_address: serverAddress,
    turnstile_check: optionCenter.getBool('TurnstileCheckEnabled'),
    turnstile_site_key: optionCenter.get('TurnstileSiteKey'),
    docs_link:
      optionCenter.get('general_setting.docs_link') ||
      'https://docs.newapi.pro',
    quota_per_unit: optionCenter.getNumber('QuotaPerUnit', 500_000),
    display_in_currency: quotaDisplayType !== 'TOKENS',
    quota_display_type: quotaDisplayType,
    custom_currency_symbol:
      optionCenter.get('general_setting.custom_currency_symbol') || '¤',
    custom_currency_exchange_rate: optionCenter.getNumber(
      'general_setting.custom_currency_exchange_rate',
      1,
    ),
    enable_batch_update: config.batchUpdateEnabled,
    enable_drawing: optionCenter.getBool('DrawingEnabled'),
    enable_task: optionCenter.getBool('TaskEnabled'),
    enable_data_export: optionCenter.getBool('DataExportEnabled'),
    data_export_default_time:
      optionCenter.get('DataExportDefaultTime') || 'hour',
    default_collapse_sidebar: optionCenter.getBool('DefaultCollapseSidebar'),
    mj_notify_enabled: optionCenter.getBool('MjNotifyEnabled'),
    chats: parseJsonArraySafe<Record<string, string>>(
      optionCenter.get('Chats'),
    ),
    demo_site_enabled: optionCenter.getBool('DemoSiteEnabled'),
    self_use_mode_enabled: optionCenter.getBool('SelfUseModeEnabled'),
    register_enabled: optionCenter.getBool('RegisterEnabled'),
    password_login_enabled: optionCenter.getBool('PasswordLoginEnabled'),
    password_register_enabled: optionCenter.getBool('PasswordRegisterEnabled'),
    default_use_auto_group: optionCenter.getBool('DefaultUseAutoGroup'),
    password_login_encryption_enabled: config.passwordLoginEncryptionEnabled,
    usd_exchange_rate: optionCenter.getNumber('USDExchangeRate', 7.3),
    price: optionCenter.getNumber('Price', 7.3),
    stripe_unit_price: optionCenter.getNumber('StripeUnitPrice', 8),
    api_info_enabled: apiInfoEnabled,
    uptime_kuma_enabled: uptimeKumaEnabled,
    announcements_enabled: announcementsEnabled,
    faq_enabled: faqEnabled,
    HeaderNavModules: optionCenter.get('HeaderNavModules'),
    SidebarModulesAdmin: optionCenter.get('SidebarModulesAdmin'),
    oidc_enabled: optionCenter.getBool('oidc.enabled'),
    oidc_client_id: optionCenter.get('oidc.client_id'),
    oidc_authorization_endpoint: optionCenter.get(
      'oidc.authorization_endpoint',
    ),
    oidc_display_name: oidcDisplayName,
    passkey_login: optionCenter.getBool('passkey.enabled'),
    passkey_display_name:
      optionCenter.get('passkey.rp_display_name') || 'New API',
    passkey_rp_id: passkeyRp.rpId,
    passkey_rp_ids: passkeyRp.rpIds,
    passkey_allow_insecure: optionCenter.getBool(
      'passkey.allow_insecure_origin',
    ),
    passkey_user_verification:
      optionCenter.get('passkey.user_verification') || 'preferred',
    passkey_attachment: optionCenter.get('passkey.attachment_preference'),
    setup: isSetup,
    user_agreement_enabled: optionCenter.get('legal.user_agreement') !== '',
    privacy_policy_enabled: optionCenter.get('legal.privacy_policy') !== '',
    checkin_enabled: optionCenter.getBool('checkin_setting.enabled'),
    log_export_enabled: optionCenter.getBool('log_setting.user_export_enabled'),
    log_max_range_days: optionCenter.getNumber(
      'log_setting.max_range_days',
      365,
    ),
    quota_remind_enabled: optionCenter.getBool('QuotaRemindEnabled'),
    quota_remind_threshold: optionCenter.getNumber(
      'QuotaRemindThreshold',
      1000,
    ),
  };

  if (apiInfoEnabled) {
    status.api_info = parseJsonArraySafe<Record<string, unknown>>(
      optionCenter.get('console_setting.api_info'),
    );
  }
  if (announcementsEnabled) {
    const items = parseJsonArraySafe<Record<string, unknown>>(
      optionCenter.get('console_setting.announcements'),
    );
    items.sort((a, b) => {
      const timeA = Date.parse(String(a.publishDate ?? ''));
      const timeB = Date.parse(String(b.publishDate ?? ''));
      return (
        (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA)
      );
    });
    status.announcements = items;
  }
  if (faqEnabled) {
    status.faq = parseJsonArraySafe<Record<string, unknown>>(
      optionCenter.get('console_setting.faq'),
    );
  }

  return status;
}
