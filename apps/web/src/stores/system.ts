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

/** Public system branding, authentication switches, and status configuration mirrored from `GET /api/status`. */
export interface SystemConfigState {
  systemName: string;
  logo: string;
  version: string;
  footerHtml: string;
  docsLink: string;
  serverAddress: string;
  demoSiteEnabled: boolean;
  selfUseModeEnabled: boolean;
  registerEnabled: boolean;
  passwordLoginEnabled: boolean;
  passwordRegisterEnabled: boolean;
  emailVerificationEnabled: boolean;
  passwordLoginEncryptionEnabled: boolean;
  turnstileCheck: boolean;
  turnstileSiteKey: string;
  userAgreementEnabled: boolean;
  privacyPolicyEnabled: boolean;
  quotaRemindEnabled: boolean;
  quotaRemindThreshold: number;
  setup: boolean | undefined;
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

/** Global persisted system branding, auth switches, and currency configuration store. */
export const useSystemConfigStore = create<SystemConfigState>()(
  persist(
    (set) => ({
      systemName: 'openrouter',
      logo: '',
      version: 'v0.0.0',
      footerHtml: '',
      docsLink: 'https://docs.newapi.pro',
      serverAddress: '',
      demoSiteEnabled: false,
      selfUseModeEnabled: false,
      registerEnabled: true,
      passwordLoginEnabled: true,
      passwordRegisterEnabled: true,
      emailVerificationEnabled: false,
      passwordLoginEncryptionEnabled: false,
      turnstileCheck: false,
      turnstileSiteKey: '',
      userAgreementEnabled: false,
      privacyPolicyEnabled: false,
      quotaRemindEnabled: false,
      quotaRemindThreshold: 1000,
      setup: undefined,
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
                ? payload.system_name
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
            demoSiteEnabled:
              typeof payload.demo_site_enabled === 'boolean'
                ? payload.demo_site_enabled
                : prev.demoSiteEnabled,
            selfUseModeEnabled:
              typeof payload.self_use_mode_enabled === 'boolean'
                ? payload.self_use_mode_enabled
                : prev.selfUseModeEnabled,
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
            setup:
              typeof payload.setup === 'boolean' ? payload.setup : prev.setup,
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
    },
  ),
);
