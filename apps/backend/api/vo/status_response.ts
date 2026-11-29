/** Public system status payload returned by GET /api/status. */
export interface PublicStatusVo {
  version: string;
  start_time: number;
  email_verification: boolean;
  github_oauth: boolean;
  github_client_id: string;
  discord_oauth: boolean;
  discord_client_id: string;
  linuxdo_oauth: boolean;
  linuxdo_client_id: string;
  linuxdo_minimum_trust_level: number;
  telegram_oauth: boolean;
  telegram_oauth_configured: boolean;
  telegram_bot_name: string;
  theme: string;
  system_name: string;
  logo: string;
  footer_html: string;
  wechat_qrcode: string;
  wechat_login: boolean;
  server_address: string;
  turnstile_check: boolean;
  turnstile_site_key: string;
  docs_link: string;
  quota_per_unit: number;
  display_in_currency: boolean;
  quota_display_type: string;
  custom_currency_symbol: string;
  custom_currency_exchange_rate: number;
  enable_batch_update: boolean;
  enable_drawing: boolean;
  enable_task: boolean;
  enable_data_export: boolean;
  data_export_default_time: string;
  default_collapse_sidebar: boolean;
  mj_notify_enabled: boolean;
  chats: Array<Record<string, string>>;
  demo_site_enabled: boolean;
  self_use_mode_enabled: boolean;
  register_enabled: boolean;
  password_login_enabled: boolean;
  password_register_enabled: boolean;
  default_use_auto_group: boolean;
  password_login_encryption_enabled: boolean;
  usd_exchange_rate: number;
  price: number;
  stripe_unit_price: number;
  api_info_enabled: boolean;
  uptime_kuma_enabled: boolean;
  announcements_enabled: boolean;
  faq_enabled: boolean;
  HeaderNavModules: string;
  SidebarModulesAdmin: string;
  oidc_enabled: boolean;
  oidc_client_id: string;
  oidc_authorization_endpoint: string;
  oidc_display_name: string;
  passkey_login: boolean;
  passkey_display_name: string;
  passkey_rp_id: string;
  passkey_rp_ids: string[];
  passkey_allow_insecure: boolean;
  passkey_user_verification: string;
  passkey_attachment: string;
  setup: boolean;
  user_agreement_enabled: boolean;
  privacy_policy_enabled: boolean;
  checkin_enabled: boolean;
  log_export_enabled: boolean;
  log_max_range_days: number;
  quota_remind_enabled: boolean;
  quota_remind_threshold: number;
  api_info?: Array<Record<string, unknown>>;
  announcements?: Array<Record<string, unknown>>;
  faq?: Array<Record<string, unknown>>;
  custom_oauth_providers?: Array<Record<string, unknown>>;
}

/** Health check payload returned by GET /api/status/test. */
export interface AdminStatusTestVo {
  success: true;
  message: string;
  http_stats: {
    active_connections: number;
  };
}
