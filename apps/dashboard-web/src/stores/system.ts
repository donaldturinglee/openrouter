import {create} from 'zustand';
import {persist} from 'zustand/middleware';

/** Currency display settings synchronized from `/api/status`. */
export interface CurrencySettings {
  displayInCurrency: boolean;
  quotaDisplayType: 'USD' | 'CNY' | 'TOKENS' | 'CUSTOM';
  quotaPerUnit: number;
  usdExchangeRate: number;
  customCurrencySymbol: string;
  customCurrencyExchangeRate: number;
}

export interface CustomOAuthProviderPublicItem {
  id?: number;
  slug: string;
  name: string;
  icon?: string;
}

/** Public system branding, authentication switches, and status configuration mirrored from `GET /api/status`. */
export interface SystemConfigState {
  systemName: string;
  logo: string;
  version: string;
  footerHtml: string;
  docsLink: string;
  serverAddress: string;
  registerEnabled: boolean;
  passwordLoginEnabled: boolean;
  passwordRegisterEnabled: boolean;
  emailVerificationEnabled: boolean;
  passwordLoginEncryptionEnabled: boolean;
  githubOauthEnabled: boolean;
  discordOauthEnabled: boolean;
  linuxdoOauthEnabled: boolean;
  oidcEnabled: boolean;
  oidcDisplayName: string;
  passkeyLoginEnabled: boolean;
  customOauthProviders: readonly CustomOAuthProviderPublicItem[];
  turnstileCheck: boolean;
  turnstileSiteKey: string;
  userAgreementEnabled: boolean;
  privacyPolicyEnabled: boolean;
  quotaRemindEnabled: boolean;
  quotaRemindThreshold: number;
  currency: CurrencySettings;
  applyStatusPayload: (payload: Record<string, unknown>) => void;
}

const DEFAULT_CURRENCY: CurrencySettings = {
  displayInCurrency: true,
  quotaDisplayType: 'USD',
  quotaPerUnit: 500_000,
  usdExchangeRate: 1,
  customCurrencySymbol: '¤',
  customCurrencyExchangeRate: 1,
};

function normalizeDisplaySystemName(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'openrouter') {
    return 'OpenRouter';
  }
  return trimmed;
}

/** Global persisted system branding, auth switches, and currency configuration store. */
export const useSystemConfigStore = create<SystemConfigState>()(
  persist(
    (set) => ({
      systemName: normalizeDisplaySystemName(import.meta.env.VITE_APP_TITLE),
      logo: '',
      version: '0.0.0',
      footerHtml: '',
      docsLink: 'https://docs.newapi.pro',
      serverAddress: '',
      registerEnabled: true,
      passwordLoginEnabled: true,
      passwordRegisterEnabled: true,
      emailVerificationEnabled: false,
      passwordLoginEncryptionEnabled: false,
      githubOauthEnabled: false,
      discordOauthEnabled: false,
      linuxdoOauthEnabled: false,
      oidcEnabled: false,
      oidcDisplayName: 'SSO',
      passkeyLoginEnabled: false,
      customOauthProviders: [],
      turnstileCheck: false,
      turnstileSiteKey: import.meta.env.VITE_TURNSTILE_SITE_KEY || '',
      userAgreementEnabled: false,
      privacyPolicyEnabled: false,
      quotaRemindEnabled: false,
      quotaRemindThreshold: 1000,
      currency: DEFAULT_CURRENCY,
      applyStatusPayload: (payload) =>
        set((prev) => {
          const displayTypeRaw = payload.quota_display_type;
          const quotaDisplayType =
            displayTypeRaw === 'USD' ||
            displayTypeRaw === 'CNY' ||
            displayTypeRaw === 'TOKENS' ||
            displayTypeRaw === 'CUSTOM'
              ? displayTypeRaw
              : prev.currency.quotaDisplayType;

          return {
            systemName:
              typeof payload.system_name === 'string' && payload.system_name
                ? normalizeDisplaySystemName(payload.system_name)
                : prev.systemName,
            logo: typeof payload.logo === 'string' ? payload.logo : prev.logo,
            version:
              typeof payload.version === 'string'
                ? payload.version
                : prev.version,
            footerHtml:
              typeof payload.footer_html === 'string'
                ? payload.footer_html
                : prev.footerHtml,
            docsLink:
              typeof payload.docs_link === 'string' && payload.docs_link
                ? payload.docs_link
                : prev.docsLink,
            serverAddress:
              typeof payload.server_address === 'string'
                ? payload.server_address
                : prev.serverAddress,
            registerEnabled:
              typeof payload.register_enabled === 'boolean'
                ? payload.register_enabled
                : prev.registerEnabled,
            passwordLoginEnabled:
              typeof payload.password_login_enabled === 'boolean'
                ? payload.password_login_enabled
                : prev.passwordLoginEnabled,
            passwordRegisterEnabled:
              typeof payload.password_register_enabled === 'boolean'
                ? payload.password_register_enabled
                : prev.passwordRegisterEnabled,
            emailVerificationEnabled:
              typeof payload.email_verification === 'boolean'
                ? payload.email_verification
                : prev.emailVerificationEnabled,
            passwordLoginEncryptionEnabled:
              typeof payload.password_login_encryption_enabled === 'boolean'
                ? payload.password_login_encryption_enabled
                : prev.passwordLoginEncryptionEnabled,
            githubOauthEnabled:
              typeof payload.github_oauth === 'boolean'
                ? payload.github_oauth
                : prev.githubOauthEnabled,
            discordOauthEnabled:
              typeof payload.discord_oauth === 'boolean'
                ? payload.discord_oauth
                : prev.discordOauthEnabled,
            linuxdoOauthEnabled:
              typeof payload.linuxdo_oauth === 'boolean'
                ? payload.linuxdo_oauth
                : prev.linuxdoOauthEnabled,
            oidcEnabled:
              typeof payload.oidc_enabled === 'boolean'
                ? payload.oidc_enabled
                : prev.oidcEnabled,
            oidcDisplayName:
              typeof payload.oidc_display_name === 'string' &&
              payload.oidc_display_name.trim()
                ? payload.oidc_display_name.trim()
                : prev.oidcDisplayName,
            passkeyLoginEnabled:
              typeof payload.passkey_login === 'boolean'
                ? payload.passkey_login
                : prev.passkeyLoginEnabled,
            customOauthProviders: Array.isArray(payload.custom_oauth_providers)
              ? payload.custom_oauth_providers
                  .filter(
                    (p): p is Record<string, unknown> =>
                      Boolean(p) && typeof p === 'object',
                  )
                  .map((p) => ({
                    id: typeof p.id === 'number' ? p.id : undefined,
                    slug: typeof p.slug === 'string' ? p.slug : '',
                    name: typeof p.name === 'string' ? p.name : '',
                    icon: typeof p.icon === 'string' ? p.icon : undefined,
                  }))
                  .filter((p) => Boolean(p.slug && p.name))
              : prev.customOauthProviders,
            turnstileCheck:
              typeof payload.turnstile_check === 'boolean'
                ? payload.turnstile_check
                : prev.turnstileCheck,
            turnstileSiteKey:
              typeof payload.turnstile_site_key === 'string'
                ? payload.turnstile_site_key
                : prev.turnstileSiteKey,
            userAgreementEnabled:
              typeof payload.user_agreement_enabled === 'boolean'
                ? payload.user_agreement_enabled
                : prev.userAgreementEnabled,
            privacyPolicyEnabled:
              typeof payload.privacy_policy_enabled === 'boolean'
                ? payload.privacy_policy_enabled
                : prev.privacyPolicyEnabled,
            quotaRemindEnabled:
              typeof payload.quota_remind_enabled === 'boolean'
                ? payload.quota_remind_enabled
                : prev.quotaRemindEnabled,
            quotaRemindThreshold:
              typeof payload.quota_remind_threshold === 'number'
                ? payload.quota_remind_threshold
                : prev.quotaRemindThreshold,
            currency: {
              displayInCurrency:
                typeof payload.display_in_currency === 'boolean'
                  ? payload.display_in_currency
                  : prev.currency.displayInCurrency,
              quotaDisplayType,
              quotaPerUnit:
                typeof payload.quota_per_unit === 'number' &&
                payload.quota_per_unit > 0
                  ? payload.quota_per_unit
                  : prev.currency.quotaPerUnit,
              usdExchangeRate:
                typeof payload.usd_exchange_rate === 'number' &&
                payload.usd_exchange_rate > 0
                  ? payload.usd_exchange_rate
                  : prev.currency.usdExchangeRate,
              customCurrencySymbol:
                typeof payload.custom_currency_symbol === 'string' &&
                payload.custom_currency_symbol
                  ? payload.custom_currency_symbol
                  : prev.currency.customCurrencySymbol,
              customCurrencyExchangeRate:
                typeof payload.custom_currency_exchange_rate === 'number' &&
                payload.custom_currency_exchange_rate > 0
                  ? payload.custom_currency_exchange_rate
                  : prev.currency.customCurrencyExchangeRate,
            },
          };
        }),
    }),
    {
      name: 'openrouter.system-config',
      merge: (persisted, current) => {
        const merged = {
          ...current,
          ...(persisted && typeof persisted === 'object' ? persisted : {}),
        } as SystemConfigState;
        return {
          ...merged,
          systemName: normalizeDisplaySystemName(merged.systemName),
        };
      },
    },
  ),
);
