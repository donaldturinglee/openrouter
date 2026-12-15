import {beforeEach, describe, expect, it} from 'vitest';

import {
  FRONTEND_LOCALE_BUNDLES,
  INTERFACE_LANGUAGE_CODES,
} from '@/i18n/locales';
import {useLocaleStore} from '@/stores/locale';
import {
  createServerError,
  getServerMessage,
  handleServerError,
  markServerErrorHandled,
} from '@/utilities/error';
import {
  formatCompactNumber,
  formatDisplayVersion,
  formatNumber,
  formatQuotaWithCurrency,
} from '@/utilities/format';
import {
  convertDetectedLanguage,
  normalizeInterfaceLanguage,
  toIntlLocale,
  translateMessage,
} from '@/utilities/i18n';

describe('Cause-chain WeakSet error deduplication and en-US / zh-CN i18n', () => {
  beforeEach(() => {
    useLocaleStore.getState().setLanguage('en-US');
  });

  it('deduplicates error toasts across nested cause chains using WeakSet', () => {
    const notifications: string[] = [];
    const notify = (title: string) => {
      notifications.push(title);
    };

    const apiPayload = {
      success: false,
      message: 'Username must be 12 characters or fewer',
      message_key: 'Username must be {{max}} characters or fewer',
      message_params: {max: 12},
    };
    const wrappedOnce = createServerError(apiPayload);
    const wrappedTwice = new Error('Outer SWR wrapper', {cause: wrappedOnce});

    // First report fires exactly one toast.
    expect(handleServerError(wrappedTwice, undefined, undefined, notify)).toBe(
      true,
    );
    // Re-reporting the inner error or raw payload must NOT fire a duplicate toast!
    expect(handleServerError(wrappedOnce, undefined, undefined, notify)).toBe(
      false,
    );
    expect(handleServerError(apiPayload, undefined, undefined, notify)).toBe(
      false,
    );
    expect(notifications).toEqual(['Username must be 12 characters or fewer']);

    // Independent Error instances still toast normally.
    expect(
      handleServerError(
        new Error('Independent failure'),
        undefined,
        undefined,
        notify,
      ),
    ).toBe(true);
    expect(notifications).toHaveLength(2);

    // Explicitly marked errors stay silent.
    const silentErr = new Error('Handled inline');
    markServerErrorHandled(silentErr);
    expect(handleServerError(silentErr, undefined, undefined, notify)).toBe(
      false,
    );

    // Cancelled / AbortError chains never toast.
    const abortErr = new DOMException('Aborted', 'AbortError');
    const wrappedAbort = new Error('Cancelled wrapper', {cause: abortErr});
    expect(handleServerError(wrappedAbort, undefined, undefined, notify)).toBe(
      false,
    );
    expect(notifications).toHaveLength(2);
  });

  it('supports en-US and zh-CN interface languages and maps toIntlLocale safely', () => {
    expect(INTERFACE_LANGUAGE_CODES).toEqual(['zh-CN', 'en-US']);

    expect(convertDetectedLanguage('zh-CN')).toBe('zh-CN');
    expect(convertDetectedLanguage('zhCN')).toBe('zh-CN');
    expect(convertDetectedLanguage('zh-HK')).toBe('zh-CN');
    expect(convertDetectedLanguage('en-US')).toBe('en-US');
    expect(normalizeInterfaceLanguage('fr-FR')).toBe('en-US');
    expect(normalizeInterfaceLanguage('unknown-tag')).toBe('en-US');

    expect(toIntlLocale('zh-CN')).toBe('zh-CN');
    expect(toIntlLocale('zhCN')).toBe('zh-CN');
    expect(toIntlLocale('en-US')).toBe('en-US');

    // Verify Intl formatters never throw on zh-CN / en-US
    expect(formatNumber(123456, 'zh-CN')).toContain('123');
    expect(formatCompactNumber(1_500_000, 'en-US')).toBeTruthy();
    expect(
      formatQuotaWithCurrency(
        100_000_000,
        {
          displayInCurrency: true,
          quotaDisplayType: 'USD',
          quotaPerUnit: 500_000,
          usdExchangeRate: 7.3,
          customCurrencySymbol: '¤',
          customCurrencyExchangeRate: 1,
        },
        'zh-CN',
      ),
    ).toContain('200');

    // Translate backend message_key + message_params into Simplified Chinese
    expect(
      translateMessage(
        'zh-CN',
        'Username must be {{max}} characters or fewer',
        {
          params: {max: 12},
        },
      ),
    ).toBe('用户名长度不能超过 12 个字符');

    expect(formatDisplayVersion('0.0.1')).toBe('v0.0.1');
    expect(formatDisplayVersion('v0.0.1')).toBe('v0.0.1');
    expect(formatDisplayVersion('')).toBe('v0.0.0');
  });

  it('keeps Chinese translations nonempty and preserves every placeholder', () => {
    const en = FRONTEND_LOCALE_BUNDLES['en-US'];
    const zh = FRONTEND_LOCALE_BUNDLES['zh-CN'];
    const placeholders = (text: string) =>
      (text.match(/\{\{\s*\w+\s*\}\}/g) ?? []).sort();
    expect(Object.keys(en).filter((key) => !Object.hasOwn(zh, key))).toEqual(
      [],
    );
    for (const [key, translated] of Object.entries(zh)) {
      expect(translated.trim(), key).toBeTruthy();
      expect(placeholders(translated), key).toEqual(
        placeholders(en[key] ?? key),
      );
      expect(translated.replace(/\{\{\s*\w+\s*\}\}/g, ''), key).not.toMatch(
        /\{\{|\}\}/,
      );
    }
  });

  it('localizes API token errors with server-supplied values', () => {
    useLocaleStore.getState().setLanguage('zh-CN');
    expect(
      getServerMessage({
        message_key: 'Maximum number of tokens reached ({{max}})',
        message_params: {max: 5},
      }),
    ).toBe('令牌数量已达上限（5 个）');
  });
});
