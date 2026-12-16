import type {CurrencySettings} from '@/stores/system';
import {toIntlLocale} from '@/utilities/i18n';

/** Formats a numeric value using `Intl.NumberFormat` after passing the language through `toIntlLocale`. */
export function formatNumber(
  value: number,
  language?: string | null,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(toIntlLocale(language), options).format(value);
}

/** Formats a large count in compact notation (e.g. `1.2K`, `3.5M`) using `toIntlLocale`. */
export function formatCompactNumber(
  value: number,
  language?: string | null,
): string {
  return new Intl.NumberFormat(toIntlLocale(language), {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

/** Formats a byte count using binary IEC units. */
export function formatBytes(bytes: number, language?: string | null): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exponent = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const scaled = bytes / 1024 ** exponent;
  const formatted = new Intl.NumberFormat(toIntlLocale(language), {
    maximumFractionDigits: exponent === 0 ? 0 : 2,
  }).format(scaled);
  return `${formatted} ${units[exponent]}`;
}

/** Formats a USD amount according to the active `CurrencySettings` and `toIntlLocale`. */
export function formatCurrencyFromUsd(
  usdAmount: number,
  currency: CurrencySettings,
  language?: string | null,
): string {
  const intlLocale = toIntlLocale(language);
  switch (currency.quotaDisplayType) {
    case 'CNY':
      return new Intl.NumberFormat(intlLocale, {
        style: 'currency',
        currency: 'CNY',
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      }).format(usdAmount * currency.usdExchangeRate);
    case 'CUSTOM': {
      const scaled = usdAmount * currency.customCurrencyExchangeRate;
      const num = new Intl.NumberFormat(intlLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      }).format(scaled);
      return `${currency.customCurrencySymbol}${num}`;
    }
    case 'TOKENS':
      return new Intl.NumberFormat(intlLocale, {
        maximumFractionDigits: 0,
      }).format(Math.trunc(usdAmount * currency.quotaPerUnit));
    case 'USD':
    default:
      return new Intl.NumberFormat(intlLocale, {
        style: 'currency',
        currency: 'USD',
        currencyDisplay: 'narrowSymbol',
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      }).format(usdAmount);
  }
}

/** Formats raw integer quota units according to `CurrencySettings` (`500_000` units = `$1.00 USD` by default). */
export function formatQuotaWithCurrency(
  quotaUnits: number,
  currency: CurrencySettings,
  language?: string | null,
): string {
  if (
    !currency.displayInCurrency ||
    currency.quotaDisplayType === 'TOKENS' ||
    currency.quotaPerUnit <= 0
  ) {
    return formatNumber(quotaUnits, language, {maximumFractionDigits: 0});
  }
  return formatCurrencyFromUsd(
    quotaUnits / currency.quotaPerUnit,
    currency,
    language,
  );
}

/** Formats a Unix timestamp (seconds) into a localized date/time string via `toIntlLocale`. */
export function formatTimestamp(
  unixSeconds: number,
  language?: string | null,
): string {
  return new Date(unixSeconds * 1000).toLocaleString(toIntlLocale(language));
}

/** Formats a SemVer version string with a leading `v` prefix for UI display (e.g. `0.0.1` -> `v0.0.1`). */
export function formatDisplayVersion(version?: string | null): string {
  const trimmed = (version ?? '').trim();
  if (!trimmed) {
    return 'v0.0.0';
  }
  return /^[vV]/.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}
