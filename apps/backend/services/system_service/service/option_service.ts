import {z} from 'zod';

import type {
  CompletionRatioMetaEntry,
  OptionItemVo,
} from '../../../api/vo/option_response.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {
  isValidEmailAddressSpec,
  isValidHttpUrl,
  parseHttpStatusCodeRanges,
} from '../../../framework/validation/http_status_ranges.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import * as optionRepository from '../repository/option_repository.js';
import {
  CONFIG_FIELD_REGISTRY,
  DEFAULT_SYSTEM_NAME,
  exportDefaultConfigModuleMap,
} from './config_modules.js';
import {
  BUILTIN_BILLING_EXPR,
  DEFAULT_AUDIO_COMPLETION_RATIO,
  DEFAULT_AUDIO_RATIO,
  DEFAULT_CACHE_RATIO,
  DEFAULT_COMPLETION_RATIO,
  DEFAULT_CREATE_CACHE_RATIO,
  DEFAULT_IMAGE_RATIO,
  DEFAULT_MODEL_PRICE,
  DEFAULT_MODEL_RATIO,
  formatMatchingModelName,
  resolveCompletionRatioInfo,
} from './default_ratios.js';

/** Exact 6 case-sensitive suffixes filtered out of `GET /api/option/`. */
export const SENSITIVE_OPTION_SUFFIXES = [
  'Token',
  'Secret',
  'Key',
  'secret',
  'api_key',
  'private_key',
] as const;

/** Default chat launcher links seeded in `OptionMap['Chats']`. */
export const DEFAULT_CHATS_JSON = JSON.stringify([
  {
    'Cherry Studio':
      'cherrystudio://providers/api-keys?v=1&data={cherryConfig}',
  },
  {AionUI: 'aionui://provider/add?v=1&data={aionuiConfig}'},
  {流畅阅读: 'fluentread'},
  {'CC Switch': 'ccswitch'},
  {DeepChat: 'deepchat://provider/install?v=1&data={deepchatConfig}'},
  {AQBot: 'aqbot://providers?{aqbotConfig}'},
  {
    'Lobe Chat 官方示例':
      'https://chat-preview.lobehub.com/?settings={"keyVaults":{"openai":{"apiKey":"{key}","baseURL":"{address}/v1"}}}',
  },
  {
    'AI as Workspace':
      'https://aiaw.app/set-provider?provider={"type":"openai","settings":{"apiKey":"{key}","baseURL":"{address}/v1","compatibility":"strict"}}',
  },
  {'AMA 问天': 'ama://set-api-key?server={address}&key={key}'},
  {OpenCat: 'opencat://team/join?domain={address}&token={key}'},
]);

const DEFAULT_MARKETPLACE_SOURCES_JSON = JSON.stringify([
  {
    name: 'Official',
    index_url: 'https://www.newapi.ai/api/v1/plugins/index.json',
  },
  {
    name: 'GitHub',
    index_url:
      'https://raw.githubusercontent.com/QuantumNous/new-api-plugins/main/index.json',
  },
  {
    name: 'Community',
    index_url: 'https://www.newapi.ai/api/v1/community/index.json',
  },
]);

const DEFAULT_PAY_METHODS_JSON = JSON.stringify([
  {icon: 'SiAlipay', name: '支付宝', type: 'alipay'},
  {icon: 'SiWechat', name: '微信', type: 'wxpay'},
  {icon: 'LuCreditCard', min_topup: '50', name: '自定义1', type: 'custom1'},
]);

const DEFAULT_WAFFO_PAY_METHODS_JSON = JSON.stringify([
  {
    name: 'Card',
    icon: '/pay-card.png',
    payMethodType: 'CREDITCARD,DEBITCARD',
    payMethodName: '',
  },
  {
    name: 'Apple Pay',
    icon: '/pay-apple.png',
    payMethodType: 'APPLEPAY',
    payMethodName: 'APPLEPAY',
  },
  {
    name: 'Google Pay',
    icon: '/pay-google.png',
    payMethodType: 'GOOGLEPAY',
    payMethodName: 'GOOGLEPAY',
  },
]);

const DEFAULT_AUTO_DISABLE_KEYWORDS = [
  'Your credit balance is too low',
  'This organization has been disabled.',
  'You exceeded your current quota',
  'Permission denied',
  'The security token included in the request is invalid',
  'Operation not allowed',
  'Your account is not authorized',
].join('\n');

const FLAT_LEGACY_DEFAULTS: Readonly<Record<string, string>> = {
  FileUploadPermission: '0',
  FileDownloadPermission: '0',
  ImageUploadPermission: '0',
  ImageDownloadPermission: '0',
  PasswordLoginEnabled: 'true',
  PasswordRegisterEnabled: 'true',
  EmailVerificationEnabled: 'false',
  GitHubOAuthEnabled: 'false',
  LinuxDOOAuthEnabled: 'false',
  TelegramOAuthEnabled: 'false',
  WeChatAuthEnabled: 'false',
  TurnstileCheckEnabled: 'false',
  RegisterEnabled: 'true',
  GitHubClientId: '',
  GitHubClientSecret: '',
  LinuxDOClientId: '',
  LinuxDOClientSecret: '',
  LinuxDOMinimumTrustLevel: '0',
  TelegramBotToken: '',
  TelegramBotName: '',
  WeChatServerAddress: '',
  WeChatServerToken: '',
  WeChatAccountQRCodeImageURL: '',
  TurnstileSiteKey: '',
  TurnstileSecretKey: '',
  EmailDomainRestrictionEnabled: 'false',
  EmailAliasRestrictionEnabled: 'false',
  EmailDomainWhitelist:
    'gmail.com,163.com,126.com,qq.com,outlook.com,hotmail.com,icloud.com,yahoo.com,foxmail.com',
  EmailProvider: 'smtp',
  ResendApiKey: '',
  ResendFrom: '',
  SMTPServer: '',
  SMTPPort: '587',
  SMTPAccount: '',
  SMTPFrom: '',
  SMTPToken: '',
  SMTPSSLEnabled: 'false',
  SMTPStartTLSEnabled: 'false',
  SMTPInsecureSkipVerify: 'false',
  SMTPForceAuthLogin: 'false',
  SystemName: DEFAULT_SYSTEM_NAME,
  Logo: '',
  Footer: '',
  Notice: '',
  About: '',
  HomePageContent: '',
  ServerAddress: '',
  TaskPublicAddress: '',
  WorkerUrl: '',
  WorkerValidKey: '',
  WorkerAllowHttpImageRequestEnabled: 'false',
  TopUpLink: '',
  Chats: DEFAULT_CHATS_JSON,
  DefaultCollapseSidebar: 'false',
  LogConsumeEnabled: 'true',
  DisplayInCurrencyEnabled: 'true',
  DisplayTokenStatEnabled: 'true',
  DrawingEnabled: 'true',
  TaskEnabled: 'true',
  TaskPluginEnabled: 'true',
  TaskPluginMarketplaceSources: DEFAULT_MARKETPLACE_SOURCES_JSON,
  TaskPluginDisabledFactoryKeys: '[]',
  DataExportEnabled: 'true',
  DataExportInterval: '5',
  DataExportDefaultTime: 'hour',
  RetryTimes: '0',
  AutomaticDisableChannelEnabled: 'false',
  AutomaticEnableChannelEnabled: 'false',
  ChannelDisableThreshold: '5',
  AutomaticDisableKeywords: DEFAULT_AUTO_DISABLE_KEYWORDS,
  AutomaticDisableStatusCodes: '401',
  AutomaticRetryStatusCodes:
    '100-199,300-399,401-407,409-499,500-503,505-523,525-599',
  MjNotifyEnabled: 'false',
  MjAccountFilterEnabled: 'false',
  MjModeClearEnabled: 'false',
  MjForwardUrlEnabled: 'true',
  MjActionCheckSuccessEnabled: 'true',
  QuotaPerUnit: '500000',
  QuotaForNewUser: '0',
  QuotaForInviter: '0',
  QuotaForInvitee: '0',
  QuotaRemindEnabled: 'true',
  QuotaRemindThreshold: '1000',
  PreConsumedQuota: '500',
  AutoGroups: '["default"]',
  DefaultUseAutoGroup: 'false',
  MaxTokenAutoGroups: '5',
  UserUsableGroups: '{"default":"Default group","vip":"VIP group"}',
  GroupRatio: '{"default":1,"vip":1,"svip":1}',
  GroupGroupRatio: '{"vip":{"edit_this":0.9}}',
  TopupGroupRatio: '{"default":1,"vip":1,"svip":1}',
  ExposeRatioEnabled: 'false',
  ModelRequestRateLimitEnabled: 'false',
  ModelRequestRateLimitCount: '0',
  ModelRequestRateLimitDurationMinutes: '1',
  ModelRequestRateLimitSuccessCount: '1000',
  ModelRequestRateLimitGroup: '{}',
  ModelRatio: JSON.stringify(DEFAULT_MODEL_RATIO),
  ModelPrice: JSON.stringify(DEFAULT_MODEL_PRICE),
  CompletionRatio: JSON.stringify(DEFAULT_COMPLETION_RATIO),
  CacheRatio: JSON.stringify(DEFAULT_CACHE_RATIO),
  CreateCacheRatio: JSON.stringify(DEFAULT_CREATE_CACHE_RATIO),
  ImageRatio: JSON.stringify(DEFAULT_IMAGE_RATIO),
  AudioRatio: JSON.stringify(DEFAULT_AUDIO_RATIO),
  AudioCompletionRatio: JSON.stringify(DEFAULT_AUDIO_COMPLETION_RATIO),
  Price: '7.3',
  USDExchangeRate: '7.3',
  MinTopUp: '1',
  PayAddress: '',
  CustomCallbackAddress: '',
  EpayId: '',
  EpayKey: '',
  PayMethods: DEFAULT_PAY_METHODS_JSON,
  StripeMinTopUp: '1',
  StripeApiSecret: '',
  StripeWebhookSecret: '',
  StripePriceId: '',
  StripeUnitPrice: '8',
  StripePromotionCodesEnabled: 'false',
  CreemApiKey: '',
  CreemProducts: '[]',
  CreemTestMode: 'false',
  CreemWebhookSecret: '',
  WaffoEnabled: 'false',
  WaffoApiKey: '',
  WaffoPrivateKey: '',
  WaffoPublicCert: '',
  WaffoSandboxPublicCert: '',
  WaffoSandboxApiKey: '',
  WaffoSandboxPrivateKey: '',
  WaffoSandbox: 'false',
  WaffoMerchantId: '',
  WaffoNotifyUrl: '',
  WaffoReturnUrl: '',
  WaffoSubscriptionReturnUrl: '',
  WaffoCurrency: '',
  WaffoUnitPrice: '1',
  WaffoMinTopUp: '1',
  WaffoPayMethods: DEFAULT_WAFFO_PAY_METHODS_JSON,
  WaffoPancakeMerchantID: '',
  WaffoPancakePrivateKey: '',
  WaffoPancakeReturnURL: '',
  WaffoPancakeUnitPrice: '1',
  WaffoPancakeMinTopUp: '1',
  WaffoPancakeStoreID: '',
  WaffoPancakeProductID: '',
};

const FLAT_BOOL_KEYS = new Set([
  'PasswordLoginEnabled',
  'PasswordRegisterEnabled',
  'EmailVerificationEnabled',
  'GitHubOAuthEnabled',
  'LinuxDOOAuthEnabled',
  'TelegramOAuthEnabled',
  'WeChatAuthEnabled',
  'TurnstileCheckEnabled',
  'RegisterEnabled',
  'EmailDomainRestrictionEnabled',
  'EmailAliasRestrictionEnabled',
  'SMTPSSLEnabled',
  'SMTPStartTLSEnabled',
  'SMTPInsecureSkipVerify',
  'SMTPForceAuthLogin',
  'WorkerAllowHttpImageRequestEnabled',
  'DefaultCollapseSidebar',
  'LogConsumeEnabled',
  'DisplayInCurrencyEnabled',
  'DisplayTokenStatEnabled',
  'DrawingEnabled',
  'TaskEnabled',
  'TaskPluginEnabled',
  'DataExportEnabled',
  'AutomaticDisableChannelEnabled',
  'AutomaticEnableChannelEnabled',
  'MjNotifyEnabled',
  'MjAccountFilterEnabled',
  'MjModeClearEnabled',
  'MjForwardUrlEnabled',
  'MjActionCheckSuccessEnabled',
  'QuotaRemindEnabled',
  'DefaultUseAutoGroup',
  'ExposeRatioEnabled',
  'ModelRequestRateLimitEnabled',
  'StripePromotionCodesEnabled',
  'CreemTestMode',
  'WaffoEnabled',
  'WaffoSandbox',
]);

const FLAT_INT_KEYS = new Set([
  'FileUploadPermission',
  'FileDownloadPermission',
  'ImageUploadPermission',
  'ImageDownloadPermission',
  'LinuxDOMinimumTrustLevel',
  'SMTPPort',
  'DataExportInterval',
  'RetryTimes',
  'QuotaForNewUser',
  'QuotaForInviter',
  'QuotaForInvitee',
  'QuotaRemindThreshold',
  'PreConsumedQuota',
  'MaxTokenAutoGroups',
  'ModelRequestRateLimitCount',
  'ModelRequestRateLimitDurationMinutes',
  'ModelRequestRateLimitSuccessCount',
  'MinTopUp',
  'StripeMinTopUp',
  'WaffoMinTopUp',
  'WaffoPancakeMinTopUp',
]);

const FLAT_FLOAT_KEYS = new Set([
  'ChannelDisableThreshold',
  'QuotaPerUnit',
  'Price',
  'USDExchangeRate',
  'StripeUnitPrice',
  'WaffoUnitPrice',
  'WaffoPancakeUnitPrice',
]);

const PRICING_RATIO_MAP_KEYS = [
  'ModelPrice',
  'ModelRatio',
  'CompletionRatio',
  'CacheRatio',
  'CreateCacheRatio',
  'ImageRatio',
  'AudioRatio',
  'AudioCompletionRatio',
] as const;

const numericRecordSchema = z.record(z.string(), z.number().finite());
const nonNegativeNumericRecordSchema = z.record(
  z.string(),
  z.number().finite().min(0),
);
const groupGroupRatioRecordSchema = z.record(
  z.string(),
  nonNegativeNumericRecordSchema,
);

/** Returns true if an option key ends with any of the 6 sensitive suffixes. */
export function isSensitiveOptionKey(key: string): boolean {
  return SENSITIVE_OPTION_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/** Retired settings can contain credentials embedded in JSON. Never load or re-save them. */
function isRetiredOption(key: string): boolean {
  return (
    key === 'IonetApiSettingsJson' ||
    key === 'IonetDeploymentsStateJson' ||
    key.startsWith('model_deployment.ionet.')
  );
}

/** Coerces a JSON option value into its canonical string representation (`Interface2String`). */
export function coerceOptionValueToString(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ResponseError({message: 'Invalid parameters', statusCode: 400});
    }
    return String(value);
  }
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}

function parseJsonRecordOrEmpty<T>(raw: string | undefined): Record<string, T> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, T>;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Dynamic runtime configuration center managing both flat legacy `OptionMap` keys
 * and all 27 `<module>.<field>` `GlobalConfig` modules.
 */
export class OptionCenter {
  private readonly store = new Map<string, string>();
  private readonly persistedKeys = new Set<string>();
  private readonly changeListeners = new Set<() => void>();

  constructor() {
    this.resetToDefaults();
  }

  /** Registers an observer notified whenever options are loaded, reset, or mutated. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChangeListeners(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  /** Resets the in-memory store to built-in flat + 27-module defaults. */
  resetToDefaults(): void {
    this.store.clear();
    this.persistedKeys.clear();
    for (const [key, value] of Object.entries(FLAT_LEGACY_DEFAULTS)) {
      this.store.set(key, value);
    }
    for (const [key, value] of Object.entries(exportDefaultConfigModuleMap())) {
      this.store.set(key, value);
    }
    this.notifyChangeListeners();
  }

  /** Loads all persisted rows from the `options` table on top of built-in defaults. */
  async loadFromDatabase(db: DatabaseClient): Promise<void> {
    this.resetToDefaults();
    const rows = await optionRepository.findAllOptions(db);
    for (const row of rows) {
      if (
        row.key === 'theme.frontend' ||
        row.key === 'LegacyAccessTokenRetireAt' ||
        isRetiredOption(row.key)
      ) {
        continue;
      }
      this.persistedKeys.add(row.key);
      this.applyValidatedKeyToMap(this.store, row.key, row.value);
    }
    this.notifyChangeListeners();
  }

  /** Reports whether `key` was explicitly persisted in the `options` table. */
  hasPersistedKey(key: string): boolean {
    return this.persistedKeys.has(key);
  }

  /** Reads the current string value of an option key (or `''` if unset). */
  get(key: string): string {
    return this.store.get(key) ?? '';
  }

  getSystemName(): string {
    return this.get('SystemName').trim() || DEFAULT_SYSTEM_NAME;
  }

  /** Use the site name unless a separate passkey display name was configured. */
  getPasskeyDisplayName(): string {
    const key = 'passkey.rp_display_name';
    const override = this.hasPersistedKey(key) ? this.get(key).trim() : '';
    return override || this.getSystemName();
  }

  /** Reads a boolean option (`'true'` -> `true`, with optional fallback when unset). */
  getBool(key: string, fallback = false): boolean {
    const raw = this.store.get(key);
    if (raw === undefined || raw.trim() === '') {
      return fallback;
    }
    return raw === 'true';
  }

  /** Reads a numeric option with fallback. */
  getNumber(key: string, fallback = 0): number {
    const raw = this.get(key).trim();
    if (raw === '') {
      return fallback;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  /** Reads an integer option with fallback. */
  getInt(key: string, fallback = 0): number {
    return Math.trunc(this.getNumber(key, fallback));
  }

  /** Reads a floating-point option with fallback. */
  getFloat(key: string, fallback = 0): number {
    return this.getNumber(key, fallback);
  }

  /** Checks whether payment compliance has been confirmed (`compliance_confirmed && version === 'v1'`). */
  isPaymentComplianceConfirmed(
    map: ReadonlyMap<string, string> = this.store,
  ): boolean {
    return (
      map.get('payment_setting.compliance_confirmed') === 'true' &&
      map.get('payment_setting.compliance_terms_version') === 'v1'
    );
  }

  /**
   * Atomically confirms `v1` payment compliance (`POST /api/option/payment_compliance`, `ROADMAP.md:315`).
   * May only be invoked by a root administrator from a browser session (never via generic `POST /api/option/` or PATs).
   */
  async confirmPaymentCompliance(params: {
    db: DatabaseClient;
    actorUserId: number;
    clientIp: string;
    confirmedAtSeconds: number;
    termsVersion: string;
  }): Promise<{
    confirmed: true;
    terms_version: 'v1';
    confirmed_at: number;
    confirmed_by: number;
    confirmed_ip: string;
  }> {
    if (params.termsVersion !== 'v1') {
      throw new ResponseError({
        statusCode: 400,
        message: 'Unsupported compliance terms version (expected "v1")',
      });
    }
    const entries: Array<{key: string; value: string}> = [
      {key: 'payment_setting.compliance_confirmed', value: 'true'},
      {key: 'payment_setting.compliance_terms_version', value: 'v1'},
      {
        key: 'payment_setting.compliance_confirmed_at',
        value: String(params.confirmedAtSeconds),
      },
      {
        key: 'payment_setting.compliance_confirmed_by',
        value: String(params.actorUserId),
      },
      {
        key: 'payment_setting.compliance_confirmed_ip',
        value: params.clientIp,
      },
    ];

    await params.db.transaction(async (tx) => {
      await optionRepository.upsertOptionsBatch(tx, entries);
    });

    const record: Record<string, string> = {};
    for (const item of entries) {
      record[item.key] = item.value;
    }
    this.applyCommittedOptionMapEntries(record);

    return {
      confirmed: true,
      terms_version: 'v1',
      confirmed_at: params.confirmedAtSeconds,
      confirmed_by: params.actorUserId,
      confirmed_ip: params.clientIp,
    };
  }

  private computeEffectiveBilling(map: ReadonlyMap<string, string>): {
    modes: Record<string, string>;
    exprs: Record<string, string>;
  } {
    const persistedModes = parseJsonRecordOrEmpty<string>(
      map.get('billing_setting.billing_mode'),
    );
    const persistedExprs = parseJsonRecordOrEmpty<string>(
      map.get('billing_setting.billing_expr'),
    );

    const hasAdminLegacyPrice = this.persistedKeys.has('ModelPrice')
      ? parseJsonRecordOrEmpty<number>(map.get('ModelPrice'))
      : {};
    const hasAdminLegacyRatio = this.persistedKeys.has('ModelRatio')
      ? parseJsonRecordOrEmpty<number>(map.get('ModelRatio'))
      : {};

    const effectiveModes: Record<string, string> = {...persistedModes};
    const effectiveExprs: Record<string, string> = {...persistedExprs};

    for (const [modelName, builtinExpr] of Object.entries(
      BUILTIN_BILLING_EXPR,
    )) {
      const normalizedModel = formatMatchingModelName(modelName);
      const hasExplicitMode = Object.prototype.hasOwnProperty.call(
        effectiveModes,
        modelName,
      );
      const hasLegacyOverride =
        Object.prototype.hasOwnProperty.call(hasAdminLegacyPrice, modelName) ||
        Object.prototype.hasOwnProperty.call(
          hasAdminLegacyPrice,
          normalizedModel,
        ) ||
        Object.prototype.hasOwnProperty.call(hasAdminLegacyRatio, modelName) ||
        Object.prototype.hasOwnProperty.call(
          hasAdminLegacyRatio,
          normalizedModel,
        );

      if (!hasExplicitMode && !hasLegacyOverride) {
        effectiveModes[modelName] = 'tiered_expr';
      }
      if (
        effectiveModes[modelName] === 'tiered_expr' &&
        !Object.prototype.hasOwnProperty.call(effectiveExprs, modelName)
      ) {
        effectiveExprs[modelName] = builtinExpr;
      }
    }

    return {modes: effectiveModes, exprs: effectiveExprs};
  }

  private computeCompletionRatioMeta(
    map: ReadonlyMap<string, string>,
  ): Record<string, CompletionRatioMetaEntry> {
    const modelNames = new Set<string>();
    for (const ratioKey of PRICING_RATIO_MAP_KEYS) {
      const parsed = parseJsonRecordOrEmpty<number>(map.get(ratioKey));
      for (const name of Object.keys(parsed)) {
        modelNames.add(name);
      }
    }

    const configuredCompletion = parseJsonRecordOrEmpty<number>(
      map.get('CompletionRatio'),
    );
    const meta: Record<string, CompletionRatioMetaEntry> = {};
    for (const modelName of modelNames) {
      const normalized = formatMatchingModelName(modelName);
      const configured = Object.prototype.hasOwnProperty.call(
        configuredCompletion,
        normalized,
      )
        ? configuredCompletion[normalized]
        : undefined;
      meta[modelName] = resolveCompletionRatioInfo(modelName, configured);
    }
    return meta;
  }

  /**
   * Returns all root-visible options for `GET /api/option/`:
   * - Filters all 6 sensitive suffixes (`Token`, `Secret`, `Key`, `secret`, `api_key`, `private_key`).
   * - Hides `theme.frontend`.
   * - Injects computed `ResendKeyConfigured`, `CompletionRatioMeta`, and effective `billing_setting.billing_mode` / `billing_setting.billing_expr`.
   */
  listVisibleOptions(): OptionItemVo[] {
    const items: OptionItemVo[] = [];
    const skippedKeys = new Set([
      'theme.frontend',
      'billing_setting.billing_mode',
      'billing_setting.billing_expr',
      'ResendKeyConfigured',
      'CompletionRatioMeta',
    ]);

    for (const [key, value] of this.store.entries()) {
      if (skippedKeys.has(key) || isSensitiveOptionKey(key)) {
        continue;
      }
      items.push({key, value});
    }

    const resendConfigured = this.get('ResendApiKey').trim() !== '';
    const effectiveBilling = this.computeEffectiveBilling(this.store);
    const completionMeta = this.computeCompletionRatioMeta(this.store);

    items.push({
      key: 'ResendKeyConfigured',
      value: resendConfigured ? 'true' : 'false',
    });
    items.push({
      key: 'billing_setting.billing_mode',
      value: JSON.stringify(effectiveBilling.modes),
    });
    items.push({
      key: 'billing_setting.billing_expr',
      value: JSON.stringify(effectiveBilling.exprs),
    });
    items.push({
      key: 'CompletionRatioMeta',
      value: JSON.stringify(completionMeta),
    });

    return items;
  }

  private validateEntryAgainstState(
    staged: Map<string, string>,
    key: string,
    value: string,
  ): void {
    if (key === 'ResendKeyConfigured') {
      throw new ResponseError({
        message: 'Resend key configuration status is read-only',
      });
    }
    if (key === 'CompletionRatioMeta' || isRetiredOption(key)) {
      throw new ResponseError({message: 'Invalid parameters'});
    }
    if (key === 'LegacyAccessTokenRetireAt') {
      throw new ResponseError({
        message: 'LegacyAccessTokenRetireAt is managed by the server',
      });
    }
    if (key === 'theme.frontend') {
      if (value !== 'default') {
        throw new ResponseError({
          message:
            'The Classic frontend has been removed. The theme can only be set to default',
        });
      }
      return;
    }
    if (key.startsWith('payment_setting.compliance_')) {
      throw new ResponseError({
        message:
          'Compliance confirmation fields cannot be changed through the general settings API',
      });
    }
    if (key === 'request_plugin_setting.instances') {
      throw new ResponseError({
        message:
          'Request plugin instances cannot be changed through the general settings API',
      });
    }

    const moduleSpec = CONFIG_FIELD_REGISTRY.get(key);
    if (moduleSpec) {
      const validationError = moduleSpec.validate(value);
      if (validationError) {
        throw new ResponseError({message: validationError});
      }
    } else {
      this.validateFlatKey(key, value);
    }

    // Apply candidate into staged map before checking cross-option prerequisites.
    this.applyValidatedKeyToMap(staged, key, value);
    this.validateCrossOptionInvariants(staged, key, value);
  }

  private validateFlatKey(key: string, value: string): void {
    if (FLAT_BOOL_KEYS.has(key)) {
      if (value !== 'true' && value !== 'false') {
        throw new ResponseError({message: 'Invalid parameters'});
      }
      return;
    }

    if (FLAT_INT_KEYS.has(key)) {
      if (!/^-?\d+$/.test(value.trim())) {
        throw new ResponseError({message: 'Invalid parameters'});
      }
      const parsed = Number(value.trim());
      if (!Number.isSafeInteger(parsed)) {
        throw new ResponseError({message: 'Invalid parameters'});
      }
      if (key === 'MaxTokenAutoGroups' && parsed <= 0) {
        throw new ResponseError({
          message: 'MaxTokenAutoGroups must be greater than 0',
        });
      }
      return;
    }

    if (FLAT_FLOAT_KEYS.has(key)) {
      const parsed = Number(value.trim());
      if (value.trim() === '' || !Number.isFinite(parsed)) {
        throw new ResponseError({message: 'Invalid parameters'});
      }
      if (key === 'QuotaPerUnit' && parsed <= 0) {
        throw new ResponseError({
          message: 'QuotaPerUnit must be greater than 0',
        });
      }
      return;
    }

    if (
      key === 'AutomaticDisableStatusCodes' ||
      key === 'AutomaticRetryStatusCodes'
    ) {
      try {
        parseHttpStatusCodeRanges(value);
      } catch (error) {
        throw new ResponseError({
          message:
            error instanceof Error ? error.message : 'Invalid status codes',
        });
      }
      return;
    }

    if (key === 'TaskPublicAddress' && value.trim() !== '') {
      if (!isValidHttpUrl(value.trim())) {
        throw new ResponseError({
          message: 'TaskPublicAddress must be a valid HTTP or HTTPS URL',
        });
      }
      return;
    }

    if (key === 'EmailProvider') {
      if (value !== 'smtp' && value !== 'resend') {
        throw new ResponseError({
          message: 'Email sending method must be SMTP or Resend',
        });
      }
      return;
    }

    if (key === 'GroupRatio' || key === 'TopupGroupRatio') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new ResponseError({message: 'Invalid JSON map'});
      }
      const res = nonNegativeNumericRecordSchema.safeParse(parsed);
      if (!res.success) {
        throw new ResponseError({
          message: 'group ratio must be not less than 0',
        });
      }
      return;
    }

    if (key === 'GroupGroupRatio') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new ResponseError({message: 'Invalid JSON map'});
      }
      const res = groupGroupRatioRecordSchema.safeParse(parsed);
      if (!res.success) {
        throw new ResponseError({
          message: 'group ratio must be not less than 0',
        });
      }
      return;
    }

    if ((PRICING_RATIO_MAP_KEYS as readonly string[]).includes(key)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new ResponseError({message: 'Invalid JSON map'});
      }
      if (!numericRecordSchema.safeParse(parsed).success) {
        throw new ResponseError({message: 'Invalid ratio map'});
      }
      return;
    }

    if (key === 'ModelRequestRateLimitGroup') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new ResponseError({message: 'Invalid JSON map'});
      }
      const groupSchema = z.record(
        z.string(),
        z.tuple([z.number().int().min(0), z.number().int().min(1)]),
      );
      if (!groupSchema.safeParse(parsed).success) {
        throw new ResponseError({
          message: 'Invalid ModelRequestRateLimitGroup configuration',
        });
      }
      return;
    }

    if (key === 'AutoGroups' || key === 'TaskPluginDisabledFactoryKeys') {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (!z.array(z.string()).safeParse(parsed).success) {
          throw new ResponseError({message: 'Invalid JSON array'});
        }
      } catch (error) {
        if (error instanceof ResponseError) {
          throw error;
        }
        throw new ResponseError({message: 'Invalid JSON array'});
      }
    }
  }

  private validateCrossOptionInvariants(
    staged: ReadonlyMap<string, string>,
    key: string,
    value: string,
  ): void {
    if (
      (key === 'QuotaForInviter' || key === 'QuotaForInvitee') &&
      Number(value) > 0 &&
      !this.isPaymentComplianceConfirmed(staged)
    ) {
      throw new ResponseError({
        message:
          'Payment, redemption, subscription, and invitation reward features are disabled. The administrator must confirm compliance terms before enabling them.',
      });
    }

    if (value === 'true') {
      if (
        key === 'GitHubOAuthEnabled' &&
        (staged.get('GitHubClientId') ?? '').trim() === ''
      ) {
        throw new ResponseError({
          message: createMessage(
            'Cannot enable {{provider}}. Enter the {{provider}} Client ID and Client Secret first.',
            {provider: 'GitHub OAuth'},
          ),
        });
      }
      if (
        key === 'discord.enabled' &&
        (staged.get('discord.client_id') ?? '').trim() === ''
      ) {
        throw new ResponseError({
          message: createMessage(
            'Cannot enable {{provider}}. Enter the {{provider}} Client ID and Client Secret first.',
            {provider: 'Discord OAuth'},
          ),
        });
      }
      if (
        key === 'oidc.enabled' &&
        (staged.get('oidc.client_id') ?? '').trim() === ''
      ) {
        throw new ResponseError({
          message: createMessage(
            'Cannot enable {{provider}}. Enter the {{provider}} Client ID and Client Secret first.',
            {provider: 'OIDC'},
          ),
        });
      }
      if (
        key === 'LinuxDOOAuthEnabled' &&
        (staged.get('LinuxDOClientId') ?? '').trim() === ''
      ) {
        throw new ResponseError({
          message: createMessage(
            'Cannot enable {{provider}}. Enter the {{provider}} Client ID and Client Secret first.',
            {provider: 'LinuxDO OAuth'},
          ),
        });
      }
      if (key === 'EmailDomainRestrictionEnabled') {
        const domains = (staged.get('EmailDomainWhitelist') ?? '')
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean);
        if (domains.length === 0) {
          throw new ResponseError({
            message:
              'Cannot enable the email domain restriction. Enter the allowed email domains first.',
          });
        }
      }
      if (
        key === 'WeChatAuthEnabled' &&
        (staged.get('WeChatServerAddress') ?? '').trim() === ''
      ) {
        throw new ResponseError({
          message:
            'Cannot enable WeChat login. Enter the WeChat login settings first.',
        });
      }
      if (
        key === 'TurnstileCheckEnabled' &&
        (staged.get('TurnstileSiteKey') ?? '').trim() === ''
      ) {
        throw new ResponseError({
          message:
            'Cannot enable Turnstile verification. Enter the Turnstile settings first.',
        });
      }
      if (key === 'TelegramOAuthEnabled') {
        const clientId = (staged.get('telegram.client_id') ?? '').trim();
        const clientSecret = (
          staged.get('telegram.client_secret') ?? ''
        ).trim();
        if (!clientId || !clientSecret) {
          throw new ResponseError({
            code: 'TELEGRAM_OAUTH_NOT_CONFIGURED',
            message:
              'Telegram OAuth is not configured or enabled. Please contact your administrator.',
          });
        }
      }
    }

    if (
      key === 'EmailProvider' ||
      key === 'ResendApiKey' ||
      key === 'ResendFrom'
    ) {
      const effectiveProvider = staged.get('EmailProvider') ?? 'smtp';
      if (effectiveProvider === 'resend') {
        const apiKey = (staged.get('ResendApiKey') ?? '').trim();
        const resendFrom = (staged.get('ResendFrom') ?? '').trim();
        if (!apiKey || /[\r\n\0]/.test(apiKey)) {
          throw new ResponseError({
            message: 'Resend API key is not configured or invalid',
          });
        }
        if (!isValidEmailAddressSpec(resendFrom)) {
          throw new ResponseError({
            message: 'Resend sender address is not configured or invalid',
          });
        }
      }
    }
  }

  private applyValidatedKeyToMap(
    target: Map<string, string>,
    key: string,
    rawValue: string,
  ): void {
    if (
      key === 'theme.frontend' ||
      key === 'LegacyAccessTokenRetireAt' ||
      isRetiredOption(key)
    ) {
      target.delete(key);
      return;
    }
    const normalizedValue =
      key === 'AutomaticDisableKeywords' ? rawValue.toLowerCase() : rawValue;
    target.set(key, normalizedValue);

    if (key === 'DisplayInCurrencyEnabled') {
      target.set(
        'general_setting.quota_display_type',
        normalizedValue === 'true' ? 'USD' : 'TOKENS',
      );
    }
    if (key === 'GroupRatio') {
      target.set('group_ratio_setting.group_ratio', normalizedValue);
    } else if (key === 'group_ratio_setting.group_ratio') {
      target.set('GroupRatio', normalizedValue);
    } else if (key === 'GroupGroupRatio') {
      target.set('group_ratio_setting.group_group_ratio', normalizedValue);
    } else if (key === 'group_ratio_setting.group_group_ratio') {
      target.set('GroupGroupRatio', normalizedValue);
    }
  }

  /** Updates a single option in PostgreSQL and commits it to the in-memory map. */
  async updateSingleOption(
    db: DatabaseClient,
    key: string,
    rawValue: unknown,
  ): Promise<void> {
    const stringValue = coerceOptionValueToString(rawValue);
    const staged = new Map(this.store);
    this.validateEntryAgainstState(staged, key, stringValue);

    if (key !== 'theme.frontend') {
      await optionRepository.upsertOption(db, key, stringValue);
      this.persistedKeys.add(key);
    }
    this.applyValidatedKeyToMap(this.store, key, stringValue);
    this.notifyChangeListeners();
  }

  /**
   * Validates and persists multiple options inside a single PostgreSQL transaction.
   * Rolls back all writes and leaves the in-memory `OptionCenter` untouched on any failure.
   */
  async updateOptionsBatch(
    db: DatabaseClient,
    rawEntries: ReadonlyArray<{key: string; value: unknown}>,
  ): Promise<void> {
    const staged = new Map(this.store);
    const normalizedEntries: Array<{key: string; value: string}> = [];

    for (const item of rawEntries) {
      const stringValue = coerceOptionValueToString(item.value);
      this.validateEntryAgainstState(staged, item.key, stringValue);
      if (item.key !== 'theme.frontend') {
        normalizedEntries.push({key: item.key, value: stringValue});
      }
    }

    // Deduplicate keys preserving last-write-wins order before single SQL statement.
    const deduped = new Map<string, string>();
    for (const entry of normalizedEntries) {
      deduped.set(entry.key, entry.value);
    }
    const batchRows = Array.from(deduped.entries()).map(([key, value]) => ({
      key,
      value,
    }));

    await db.transaction(async (tx) => {
      await optionRepository.upsertOptionsBatch(tx, batchRows);
    });

    for (const item of rawEntries) {
      const stringValue = coerceOptionValueToString(item.value);
      if (item.key !== 'theme.frontend') {
        this.persistedKeys.add(item.key);
      }
      this.applyValidatedKeyToMap(this.store, item.key, stringValue);
    }
    this.notifyChangeListeners();
  }

  /** Commits already-persisted option entries (e.g. from `UpdateModelPricing` transaction) into memory. */
  applyCommittedOptionMapEntries(
    entries: Readonly<Record<string, string>>,
  ): void {
    for (const [key, value] of Object.entries(entries)) {
      this.persistedKeys.add(key);
      this.applyValidatedKeyToMap(this.store, key, value);
    }
    this.notifyChangeListeners();
  }
}
