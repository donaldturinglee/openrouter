import {beforeEach, describe, expect, it} from 'vitest';

import {INTERFACE_LANGUAGE_CODES} from '@/i18n/locales';
import {useLocaleStore} from '@/stores/locale';
import {
  createServerError,
  handleServerError,
  markServerErrorHandled,
} from '@/utilities/error';
import {
  formatCompactNumber,
  formatNumber,
  formatQuotaWithCurrency,
} from '@/utilities/format';
import {
  convertDetectedLanguage,
  normalizeInterfaceLanguage,
  toIntlLocale,
  translateMessage,
} from '@/utilities/i18n';

describe('Cause-chain WeakSet error deduplication and 7-language i18n', () => {
  beforeEach(() => {
    useLocaleStore.getState().setLanguage('en');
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

  it('supports all 7 interface languages, round-trips zhCN/zhTW, and maps toIntlLocale safely', () => {
    expect(INTERFACE_LANGUAGE_CODES).toEqual([
      'zhCN',
      'en',
      'fr',
      'ru',
      'ja',
      'vi',
      'zhTW',
    ]);

    expect(convertDetectedLanguage('zhCN')).toBe('zhCN');
    expect(convertDetectedLanguage('zhTW')).toBe('zhTW');
    expect(convertDetectedLanguage('zh-HK')).toBe('zhTW');
    expect(convertDetectedLanguage('zh-CN')).toBe('zhCN');
    expect(normalizeInterfaceLanguage('fr-FR')).toBe('fr');
    expect(normalizeInterfaceLanguage('unknown-tag')).toBe('en');

    expect(toIntlLocale('zhCN')).toBe('zh-CN');
    expect(toIntlLocale('zhTW')).toBe('zh-TW');
    expect(toIntlLocale('ja')).toBe('ja');

    // Verify Intl formatters never throw on zhCN / zhTW
    expect(formatNumber(123456, 'zhCN')).toContain('123');
    expect(formatCompactNumber(1_500_000, 'zhTW')).toBeTruthy();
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
        'zhCN',
      ),
    ).toContain('200');

    // Translate backend message_key + message_params into Simplified Chinese
    expect(
      translateMessage('zhCN', 'Username must be {{max}} characters or fewer', {
        params: {max: 12},
      }),
    ).toBe('用户名长度不能超过 12 个字节');
  });
});
