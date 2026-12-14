import {useCallback, useEffect, useMemo, useState} from 'react';

import {api} from '@/utilities/http';

// ============================================================================
// 1. Declarative 8-Category × 39-Section System Settings Registry (`ROADMAP.md:426-434`)
// ============================================================================

export type SettingsFieldKind =
  'text' | 'number' | 'boolean' | 'json' | 'select';

export interface SettingsFieldSpec {
  readonly optionKey: string;
  readonly label: string;
  readonly kind: SettingsFieldKind;
  readonly defaultValue: string;
  readonly options?: readonly string[];
  readonly description?: string;
}

export interface SettingsSectionSpec {
  readonly category: SettingsCategoryId;
  readonly section: string;
  readonly title: string;
  readonly description: string;
  readonly fields: readonly SettingsFieldSpec[];
}

export const SETTINGS_CATEGORIES = [
  {id: 'site', title: 'Site & Navigation'},
  {id: 'auth', title: 'Authentication & SSO'},
  {id: 'billing', title: 'Billing & Monetization'},
  {id: 'models', title: 'Model Adaptors'},
  {id: 'request-policies', title: 'Request Policies & Affinity'},
  {id: 'security', title: 'Security & Rate Limits'},
  {id: 'content', title: 'Console Content & Embeds'},
  {id: 'operations', title: 'Operations & Observability'},
] as const;

export type SettingsCategoryId = (typeof SETTINGS_CATEGORIES)[number]['id'];

/**
 * Exact **39 sections across 8 categories** (`ROADMAP.md:426-434`):
 * - `site` (4): `system-info`, `notice`, `header-navigation`, `sidebar-modules`
 * - `auth` (5): `basic-auth`, `oauth`, `passkey`, `bot-protection`, `custom-oauth`
 * - `billing` (6): `quota`, `currency`, `model-pricing`, `group-pricing`, `payment`, `checkin`
 * - `models` (5): `global`, `gemini`, `claude`, `grok`, `model-deployment`
 * - `request-policies` (2): `routing`, `health`
 * - `security` (3): `rate-limit`, `ssrf`, `token-limits`
 * - `content` (7): `dashboard`, `announcements`, `api-info`, `faq`, `uptime-kuma`, `chat`, `drawing`
 * - `operations` (7): `behavior`, `alerts`, `email`, `worker`, `logs`, `performance`, `update-checker`
 */
export const SYSTEM_SETTINGS_SECTIONS: readonly SettingsSectionSpec[] = [
  // --- 1. `site` (4) ---
  {
    category: 'site',
    section: 'system-info',
    title: 'System Branding & Addresses',
    description:
      'Configure system name, logo, server address, and footer HTML.',
    fields: [
      {
        optionKey: 'SystemName',
        label: 'System Name',
        kind: 'text',
        defaultValue: 'openrouter',
      },
      {optionKey: 'Logo', label: 'Logo URL', kind: 'text', defaultValue: ''},
      {
        optionKey: 'ServerAddress',
        label: 'Server Address',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'Footer',
        label: 'Custom Footer HTML',
        kind: 'text',
        defaultValue: '',
      },
    ],
  },
  {
    category: 'site',
    section: 'notice',
    title: 'Site Notice Banner',
    description: 'Markdown/HTML notice modal displayed to signed-in users.',
    fields: [
      {
        optionKey: 'Notice',
        label: 'Notice Content',
        kind: 'json',
        defaultValue: '',
      },
    ],
  },
  {
    category: 'site',
    section: 'header-navigation',
    title: 'Header Navigation Modules',
    description:
      'Control public, login-only, or disabled visibility for Pricing and Rankings.',
    fields: [
      {
        optionKey: 'HeaderNavModules',
        label: 'HeaderNavModules JSON',
        kind: 'json',
        defaultValue: '{}',
      },
      {
        optionKey: 'general_setting.docs_link',
        label: 'Documentation Link',
        kind: 'text',
        defaultValue: 'https://docs.newapi.pro',
      },
    ],
  },
  {
    category: 'site',
    section: 'sidebar-modules',
    title: 'Sidebar Modules Visibility',
    description: 'Gate console sidebar items globally for users and admins.',
    fields: [
      {
        optionKey: 'SidebarModulesAdmin',
        label: 'SidebarModulesAdmin JSON',
        kind: 'json',
        defaultValue: '{}',
      },
    ],
  },

  // --- 2. `auth` (5) ---
  {
    category: 'auth',
    section: 'basic-auth',
    title: 'Password & Email Authentication',
    description: 'Manage sign-up, password login, and email verification.',
    fields: [
      {
        optionKey: 'RegisterEnabled',
        label: 'Enable Registration',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'PasswordLoginEnabled',
        label: 'Enable Password Login',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'PasswordRegisterEnabled',
        label: 'Enable Password Registration',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'EmailVerificationEnabled',
        label: 'Require Email Verification',
        kind: 'boolean',
        defaultValue: 'false',
      },
    ],
  },
  {
    category: 'auth',
    section: 'oauth',
    title: 'Built-in OAuth Providers',
    description:
      'Configure GitHub, Discord, OIDC, LinuxDO, Telegram, and WeChat SSO.',
    fields: [
      {
        optionKey: 'GitHubOAuthEnabled',
        label: 'Enable GitHub OAuth',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'GitHubClientId',
        label: 'GitHub Client ID',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'TelegramOAuthEnabled',
        label: 'Enable Telegram OIDC',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'LinuxDOOAuthEnabled',
        label: 'Enable LinuxDO OAuth',
        kind: 'boolean',
        defaultValue: 'false',
      },
    ],
  },
  {
    category: 'auth',
    section: 'passkey',
    title: 'WebAuthn Passkeys',
    description:
      'Configure WebAuthn Relying Party ID, origin, and passwordless login.',
    fields: [
      {
        optionKey: 'passkey.enabled',
        label: 'Enable Passkey Login',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'passkey.rp_id',
        label: 'RP ID',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'passkey.rp_display_name',
        label: 'RP Display Name',
        kind: 'text',
        defaultValue: 'openrouter',
      },
    ],
  },
  {
    category: 'auth',
    section: 'bot-protection',
    title: 'Cloudflare Turnstile Protection',
    description:
      'Protect registration, password reset, and sensitive flows with Turnstile.',
    fields: [
      {
        optionKey: 'TurnstileCheckEnabled',
        label: 'Enable Turnstile Check',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'TurnstileSiteKey',
        label: 'Turnstile Site Key',
        kind: 'text',
        defaultValue: '',
      },
    ],
  },
  {
    category: 'auth',
    section: 'custom-oauth',
    title: 'Custom OAuth & OIDC Providers',
    description:
      'Manage custom enterprise OIDC providers and claim access policies.',
    fields: [
      {
        optionKey: 'oidc.enabled',
        label: 'Enable Built-in OIDC',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'oidc.client_id',
        label: 'OIDC Client ID',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'oidc.well_known',
        label: 'OIDC Well-Known URL',
        kind: 'text',
        defaultValue: '',
      },
    ],
  },

  // --- 3. `billing` (6) ---
  {
    category: 'billing',
    section: 'quota',
    title: 'Quota & Pre-Consume Rules',
    description:
      'Configure base quota per unit, new-user quota, and pre-consume trust thresholds.',
    fields: [
      {
        optionKey: 'QuotaPerUnit',
        label: 'Quota Per USD Unit',
        kind: 'number',
        defaultValue: '500000',
      },
      {
        optionKey: 'QuotaForNewUser',
        label: 'Initial Quota For New Users',
        kind: 'number',
        defaultValue: '0',
      },
      {
        optionKey: 'quota_setting.trust_quota_usd',
        label: 'Trust Quota (USD)',
        kind: 'number',
        defaultValue: '10',
      },
      {
        optionKey: 'quota_setting.pre_consume_multiplier',
        label: 'Pre-Consume Multiplier',
        kind: 'number',
        defaultValue: '1',
      },
    ],
  },
  {
    category: 'billing',
    section: 'currency',
    title: 'Currency & Exchange Rates',
    description: 'Choose USD, CNY, TOKENS, or CUSTOM display currency.',
    fields: [
      {
        optionKey: 'general_setting.quota_display_type',
        label: 'Quota Display Mode',
        kind: 'select',
        defaultValue: 'USD',
        options: ['USD', 'CNY', 'TOKENS', 'CUSTOM'],
      },
      {
        optionKey: 'USDExchangeRate',
        label: 'USD to CNY Exchange Rate',
        kind: 'number',
        defaultValue: '7.3',
      },
      {
        optionKey: 'general_setting.custom_currency_symbol',
        label: 'Custom Currency Symbol',
        kind: 'text',
        defaultValue: '¤',
      },
    ],
  },
  {
    category: 'billing',
    section: 'model-pricing',
    title: 'Model Pricing & Tiered Expressions',
    description:
      'Configure ModelRatio, ModelPrice, CompletionRatio, and billing_expr.',
    fields: [
      {
        optionKey: 'ExposeRatioEnabled',
        label: 'Expose /api/ratio_config Publicly',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'tool_price_setting.prices',
        label: 'Tool Call Surcharges JSON',
        kind: 'json',
        defaultValue: '{}',
      },
    ],
  },
  {
    category: 'billing',
    section: 'group-pricing',
    title: 'Group Ratios & Auto Groups',
    description:
      'Manage GroupRatio, GroupGroupRatio, and ordered AutoGroups failover.',
    fields: [
      {
        optionKey: 'group_ratio_setting.group_ratio',
        label: 'Group Ratio JSON',
        kind: 'json',
        defaultValue: '{"default":1,"vip":1}',
      },
      {
        optionKey: 'AutoGroups',
        label: 'Auto Groups Cascade JSON',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'billing',
    section: 'payment',
    title: 'Payment Gateways & Top-Up Options',
    description:
      'Configure Stripe, EPay, Creem, Waffo Pancake, and preset amounts.',
    fields: [
      {
        optionKey: 'payment_setting.amount_options',
        label: 'Top-Up Amount Options JSON',
        kind: 'json',
        defaultValue: '[10,20,50,100]',
      },
      {
        optionKey: 'payment_setting.epay_sign_type',
        label: 'EPay Signature Type',
        kind: 'select',
        defaultValue: 'MD5',
        options: ['MD5', 'RSA'],
      },
    ],
  },
  {
    category: 'billing',
    section: 'checkin',
    title: 'Daily Check-In Rewards',
    description: 'Enable daily check-in quota grants and min/max bounds.',
    fields: [
      {
        optionKey: 'checkin_setting.enabled',
        label: 'Enable Daily Check-In',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'checkin_setting.min_quota',
        label: 'Minimum Check-In Quota',
        kind: 'number',
        defaultValue: '1000',
      },
      {
        optionKey: 'checkin_setting.max_quota',
        label: 'Maximum Check-In Quota',
        kind: 'number',
        defaultValue: '10000',
      },
    ],
  },

  // --- 4. `models` (5) ---
  {
    category: 'models',
    section: 'global',
    title: 'Global Relay & Passthrough Settings',
    description:
      'Configure global passthrough mode, store disabling, and Chat->Responses policy.',
    fields: [
      {
        optionKey: 'global.pass_through_request_enabled',
        label: 'Global Passthrough Mode',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'global.disable_store',
        label: 'Force store=false Upstream',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'global.thinking_model_blacklist',
        label: 'Thinking Blacklist JSON',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'models',
    section: 'gemini',
    title: 'Google Gemini Adaptor Settings',
    description:
      'Configure safety thresholds, API versions, and thinking budget percentage.',
    fields: [
      {
        optionKey: 'gemini.thinking_adapter_enabled',
        label: 'Enable Gemini Thinking Adapter',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'gemini.thinking_adapter_budget_tokens_percentage',
        label: 'Thinking Budget Percentage',
        kind: 'number',
        defaultValue: '0.6',
      },
      {
        optionKey: 'gemini.safety_settings',
        label: 'Safety Settings JSON',
        kind: 'json',
        defaultValue: '{"default":"OFF"}',
      },
    ],
  },
  {
    category: 'models',
    section: 'claude',
    title: 'Anthropic Claude Adaptor Settings',
    description:
      'Configure default max_tokens, model headers, and thinking budget.',
    fields: [
      {
        optionKey: 'claude.thinking_adapter_enabled',
        label: 'Enable Claude Thinking Adapter',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'claude.thinking_adapter_budget_tokens_percentage',
        label: 'Thinking Budget Percentage',
        kind: 'number',
        defaultValue: '0.8',
      },
      {
        optionKey: 'claude.default_max_tokens',
        label: 'Default Max Tokens JSON',
        kind: 'json',
        defaultValue: '{"default":8192}',
      },
    ],
  },
  {
    category: 'models',
    section: 'grok',
    title: 'xAI Grok Violation Fee Policy',
    description:
      'Configure content moderation violation deductions for xAI Grok.',
    fields: [
      {
        optionKey: 'grok.violation_deduction_enabled',
        label: 'Enable Violation Fee Deduction',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'grok.violation_deduction_amount',
        label: 'Violation Fee (USD)',
        kind: 'number',
        defaultValue: '0.05',
      },
    ],
  },
  {
    category: 'models',
    section: 'model-deployment',
    title: 'io.net GPU Deployment Credentials',
    description:
      'Configure io.net container deployment region and task pricing ratios.',
    fields: [
      {
        optionKey: 'task_pricing_setting.vertex_resolution_4k_ratio',
        label: 'Vertex 4K Video Ratio',
        kind: 'number',
        defaultValue: '2',
      },
    ],
  },

  // --- 5. `request-policies` (2) ---
  {
    category: 'request-policies',
    section: 'routing',
    title: 'Session Channel Affinity & Retry Routing',
    description:
      'Configure session affinity rules, modes, SwitchOnSuccess, KeepOnChannelDisabled, and RetryTimes.',
    fields: [
      {
        optionKey: 'channel_affinity_setting.enabled',
        label: 'Enable Channel Affinity',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'channel_affinity_setting.session_mode',
        label: 'Default Affinity Session Mode',
        kind: 'select',
        defaultValue: 'prefer',
        options: ['', 'off', 'prefer', 'strict', 'inherit'],
      },
      {
        optionKey: 'channel_affinity_setting.switch_on_success',
        label: 'Switch Binding On Fallback Success',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'channel_affinity_setting.keep_on_channel_disabled',
        label: 'Keep Binding When Channel Disabled',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'channel_affinity_setting.default_ttl_seconds',
        label: 'Default Affinity TTL (s)',
        kind: 'number',
        defaultValue: '3600',
      },
      {
        optionKey: 'RetryTimes',
        label: 'Relay Retry Attempts',
        kind: 'number',
        defaultValue: '0',
      },
    ],
  },
  {
    category: 'request-policies',
    section: 'health',
    title: 'Channel Auto-Disable & Scheduled Probing',
    description:
      'Configure auto-disable keywords, status codes, and scheduled channel test concurrency.',
    fields: [
      {
        optionKey: 'AutomaticDisableChannelEnabled',
        label: 'Auto-Disable Failing Channels',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'AutomaticEnableChannelEnabled',
        label: 'Auto-Enable Recovered Channels',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'monitor_setting.auto_test_channel_enabled',
        label: 'Enable Scheduled Channel Testing',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'monitor_setting.channel_test_mode',
        label: 'Scheduled Channel Test Mode',
        kind: 'select',
        defaultValue: 'scheduled_all',
        options: ['scheduled_all', 'auto_ban_only', 'passive_recovery'],
      },
      {
        optionKey: 'monitor_setting.channel_test_concurrency',
        label: 'Channel Test Concurrency (1-32)',
        kind: 'number',
        defaultValue: '1',
      },
    ],
  },

  // --- 6. `security` (3) ---
  {
    category: 'security',
    section: 'rate-limit',
    title: 'Model Request Rate Limits',
    description:
      'Configure per-user and per-token sliding-window request rate limits.',
    fields: [
      {
        optionKey: 'ModelRequestRateLimitEnabled',
        label: 'Enable Model Request Rate Limit',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'ModelRequestRateLimitCount',
        label: 'Total Requests Per Window',
        kind: 'number',
        defaultValue: '0',
      },
      {
        optionKey: 'ModelRequestRateLimitSuccessCount',
        label: 'Success Requests Per Window',
        kind: 'number',
        defaultValue: '60',
      },
      {
        optionKey: 'ModelRequestRateLimitDurationMinutes',
        label: 'Window Duration (Minutes)',
        kind: 'number',
        defaultValue: '1',
      },
    ],
  },
  {
    category: 'security',
    section: 'ssrf',
    title: 'Outbound SSRF & Fetch Protection',
    description:
      'Block private IP literal and DNS-rebound outbound fetches with domain allowlists.',
    fields: [
      {
        optionKey: 'fetch_setting.enable_ssrf_protection',
        label: 'Enable SSRF Protection',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'fetch_setting.allow_private_ip',
        label: 'Allow Private IP Targets',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'fetch_setting.domain_allowlist',
        label: 'Domain Allowlist JSON',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'security',
    section: 'token-limits',
    title: 'API Key & Token Creation Limits',
    description: 'Cap maximum active relay tokens per user account.',
    fields: [
      {
        optionKey: 'token_setting.max_user_tokens',
        label: 'Max API Keys Per User',
        kind: 'number',
        defaultValue: '1000',
      },
    ],
  },

  // --- 7. `content` (7) ---
  {
    category: 'content',
    section: 'dashboard',
    title: 'Dashboard Panels Visibility',
    description:
      'Toggle announcements, API info, FAQ, and Uptime Kuma widgets on Dashboard.',
    fields: [
      {
        optionKey: 'console_setting.announcements_enabled',
        label: 'Show Announcements Panel',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'console_setting.api_info_enabled',
        label: 'Show API Addresses Panel',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'console_setting.faq_enabled',
        label: 'Show FAQ Panel',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'console_setting.uptime_kuma_enabled',
        label: 'Show Uptime Kuma Panel',
        kind: 'boolean',
        defaultValue: 'true',
      },
    ],
  },
  {
    category: 'content',
    section: 'announcements',
    title: 'Console Announcements',
    description: 'Publish announcements displayed in /dashboard/overview.',
    fields: [
      {
        optionKey: 'console_setting.announcements',
        label: 'Announcements JSON Array',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'content',
    section: 'api-info',
    title: 'API Endpoint Directory',
    description: 'Configure public gateway endpoints and color badges.',
    fields: [
      {
        optionKey: 'console_setting.api_info',
        label: 'API Info JSON Array',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'content',
    section: 'faq',
    title: 'Frequently Asked Questions',
    description: 'Configure question-and-answer items for console users.',
    fields: [
      {
        optionKey: 'console_setting.faq',
        label: 'FAQ JSON Array',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'content',
    section: 'uptime-kuma',
    title: 'Uptime Kuma Status Groups',
    description: 'Configure Uptime Kuma base URLs and status-page slugs.',
    fields: [
      {
        optionKey: 'console_setting.uptime_kuma_groups',
        label: 'Uptime Kuma Groups JSON',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'content',
    section: 'chat',
    title: 'External Chat Launchers',
    description:
      'Configure Cherry Studio, LobeChat, and embedded chat templates.',
    fields: [
      {
        optionKey: 'Chats',
        label: 'Chat Launchers JSON',
        kind: 'json',
        defaultValue: '[]',
      },
    ],
  },
  {
    category: 'content',
    section: 'drawing',
    title: 'Midjourney & Drawing Options',
    description:
      'Configure Midjourney image proxy, mode clearing, and action checks.',
    fields: [
      {
        optionKey: 'DrawingEnabled',
        label: 'Enable Drawing Console',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'MjForwardUrlEnabled',
        label: 'Redirect Direct Upstream MJ Image URLs',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'MjModeClearEnabled',
        label: 'Strip Mode Flags From MJ Prompts',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'MjActionCheckSuccessEnabled',
        label: 'Require Parent Success Before MJ Action',
        kind: 'boolean',
        defaultValue: 'true',
      },
    ],
  },

  // --- 8. `operations` (7) ---
  {
    category: 'operations',
    section: 'behavior',
    title: 'Operational Behavior & Keep-Alive',
    description:
      'Configure SSE early keep-alive pings and consumption logging.',
    fields: [
      {
        optionKey: 'LogConsumeEnabled',
        label: 'Record Consume Usage Logs',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'DataExportEnabled',
        label: 'Enable Hourly Analytics Aggregation',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'general_setting.ping_interval_enabled',
        label: 'Enable SSE Keep-Alive Ping',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'general_setting.ping_interval_seconds',
        label: 'SSE Ping Interval (Seconds)',
        kind: 'number',
        defaultValue: '60',
      },
    ],
  },
  {
    category: 'operations',
    section: 'alerts',
    title: 'Quota & Channel Alert Thresholds',
    description:
      'Configure low-quota reminders and admin notification targets.',
    fields: [
      {
        optionKey: 'QuotaRemindThreshold',
        label: 'Quota Reminder Threshold',
        kind: 'number',
        defaultValue: '1000',
      },
      {
        optionKey: 'ChannelDisableThreshold',
        label: 'Channel Balance Disable Threshold',
        kind: 'number',
        defaultValue: '5',
      },
    ],
  },
  {
    category: 'operations',
    section: 'email',
    title: 'SMTP & Transactional Email',
    description: 'Configure SMTP server, port, TLS, and domain whitelists.',
    fields: [
      {
        optionKey: 'SMTPServer',
        label: 'SMTP Host',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'SMTPPort',
        label: 'SMTP Port',
        kind: 'number',
        defaultValue: '587',
      },
      {
        optionKey: 'SMTPFrom',
        label: 'Sender Email Address',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'EmailDomainRestrictionEnabled',
        label: 'Restrict Registration Email Domains',
        kind: 'boolean',
        defaultValue: 'false',
      },
    ],
  },
  {
    category: 'operations',
    section: 'worker',
    title: 'Cloudflare Worker Proxy',
    description:
      'Proxy external image fetches and Webhook/Bark/Gotify notifications.',
    fields: [
      {
        optionKey: 'WorkerUrl',
        label: 'Worker Proxy URL',
        kind: 'text',
        defaultValue: '',
      },
      {
        optionKey: 'WorkerAllowHttpImageRequestEnabled',
        label: 'Allow Plain HTTP Image Fetches',
        kind: 'boolean',
        defaultValue: 'false',
      },
    ],
  },
  {
    category: 'operations',
    section: 'logs',
    title: 'Logs, NDJSON Export, & Task Retention',
    description:
      'Configure user log export permission, max export days, and system task history retention.',
    fields: [
      {
        optionKey: 'log_setting.user_export_enabled',
        label: 'Allow User Self Log Export',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'log_setting.max_range_days',
        label: 'Max Log Query/Export Span (Days)',
        kind: 'number',
        defaultValue: '365',
      },
      {
        optionKey: 'system_task_setting.retention_days',
        label: 'System Task Retention (Days)',
        kind: 'number',
        defaultValue: '30',
      },
    ],
  },
  {
    category: 'operations',
    section: 'performance',
    title: 'Overload Protection, Disk Cache, & Perf Metrics',
    description:
      'Configure 5s CPU/memory/disk overload guard thresholds, body disk cache, and perf_metrics buckets.',
    fields: [
      {
        optionKey: 'performance_setting.monitor_enabled',
        label: 'Enable Overload Protection (503)',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'performance_setting.monitor_cpu_threshold',
        label: 'CPU Overload Threshold (%)',
        kind: 'number',
        defaultValue: '90',
      },
      {
        optionKey: 'performance_setting.monitor_memory_threshold',
        label: 'Memory Overload Threshold (%)',
        kind: 'number',
        defaultValue: '90',
      },
      {
        optionKey: 'performance_setting.monitor_disk_threshold',
        label: 'Disk Overload Threshold (%)',
        kind: 'number',
        defaultValue: '95',
      },
      {
        optionKey: 'performance_setting.disk_cache_enabled',
        label: 'Enable Large Body Disk Cache',
        kind: 'boolean',
        defaultValue: 'false',
      },
      {
        optionKey: 'perf_metrics_setting.enabled',
        label: 'Enable Real-Time Perf Metrics',
        kind: 'boolean',
        defaultValue: 'true',
      },
      {
        optionKey: 'perf_metrics_setting.bucket_time',
        label: 'Perf Metrics Bucket Granularity',
        kind: 'select',
        defaultValue: 'hour',
        options: ['minute', '5min', 'hour'],
      },
      {
        optionKey: 'perf_metrics_setting.flush_interval',
        label: 'Perf Metrics Flush Interval (Min)',
        kind: 'number',
        defaultValue: '5',
      },
    ],
  },
  {
    category: 'operations',
    section: 'update-checker',
    title: 'Version Update Checker',
    description:
      'Check for upstream release updates and display version notices.',
    fields: [
      {
        optionKey: 'UpdateCheckerEnabled',
        label: 'Enable Version Update Checker',
        kind: 'boolean',
        defaultValue: 'true',
      },
    ],
  },
];

// ============================================================================
// 2. `useSettingsForm` Dirty-Field Diff Hook & Leave Guard (`ROADMAP.md:426`)
// ============================================================================

export function useSettingsForm(
  sectionSpec: SettingsSectionSpec,
  serverOptions: Readonly<Record<string, string>>,
  onReloadOptions: () => Promise<unknown>,
) {
  const baseline = useMemo(() => {
    const base: Record<string, string> = {};
    for (const f of sectionSpec.fields) {
      base[f.optionKey] = serverOptions[f.optionKey] ?? f.defaultValue;
    }
    return base;
  }, [sectionSpec, serverOptions]);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const values = useMemo(() => {
    const merged: Record<string, string> = {...baseline};
    for (const [k, v] of Object.entries(drafts)) {
      if (k in baseline) {
        merged[k] = v;
      }
    }
    return merged;
  }, [baseline, drafts]);

  const dirtyEntries = useMemo(() => {
    const diffs: Array<{key: string; value: string}> = [];
    for (const f of sectionSpec.fields) {
      const curVal = values[f.optionKey] ?? '';
      const baseVal = baseline[f.optionKey] ?? '';
      if (curVal !== baseVal) {
        diffs.push({key: f.optionKey, value: curVal});
      }
    }
    return diffs;
  }, [baseline, sectionSpec.fields, values]);

  const isDirty = dirtyEntries.length > 0;

  // Browser `beforeunload` leave guard while unsaved dirty fields exist
  useEffect(() => {
    if (!isDirty) return undefined;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const setFieldValue = useCallback((optionKey: string, nextValue: string) => {
    setDrafts((prev) => ({...prev, [optionKey]: nextValue}));
  }, []);

  const resetDirty = useCallback(() => {
    setDrafts({});
  }, []);

  /** Submits ONLY the dirty field diff (`dirtyEntries`) to `POST /api/option/`! */
  const submitDirtyDiff = useCallback(async (): Promise<number> => {
    if (dirtyEntries.length === 0) {
      return 0;
    }
    setSaving(true);
    try {
      await api.post('/api/option/', {options: dirtyEntries});
      await onReloadOptions();
      setDrafts({});
      return dirtyEntries.length;
    } finally {
      setSaving(false);
    }
  }, [dirtyEntries, onReloadOptions]);

  return {
    values,
    dirtyEntries,
    isDirty,
    saving,
    setFieldValue,
    resetDirty,
    submitDirtyDiff,
  };
}
