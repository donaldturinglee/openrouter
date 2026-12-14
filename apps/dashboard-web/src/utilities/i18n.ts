import {
  FRONTEND_LOCALE_BUNDLES,
  type InterfaceLanguageCode,
} from '@/i18n/locales';

/**
 * Converts a detected browser/storage language tag into one of the supported interface codes
 * (`'zh-CN'` or `'en-US'`).
 */
export function convertDetectedLanguage(value: string): InterfaceLanguageCode {
  const lower = value.trim().replaceAll('_', '-').toLowerCase();
  if (lower.startsWith('zh')) {
    return 'zh-CN';
  }
  return 'en-US';
}

/**
 * Normalizes any language string into `'zh-CN'` or `'en-US'`,
 * falling back to `'en-US'`.
 */
export function normalizeInterfaceLanguage(
  value?: string | null,
): InterfaceLanguageCode {
  if (!value || !value.trim()) {
    return 'en-US';
  }
  return convertDetectedLanguage(value);
}

/**
 * Maps an interface language code into a canonical BCP-47 locale tag (`'zh-CN'` or `'en-US'`)
 * suitable for `Intl.*`, `toLocale*String`, and `<LocaleProvider locale={...}>`.
 */
export function toIntlLocale(value?: string | null): string | undefined {
  if (!value || !value.trim()) {
    return undefined;
  }
  return normalizeInterfaceLanguage(value);
}

/** Options controlling template interpolation in `translateMessage`. */
export interface TranslateOptions {
  params?: Readonly<Record<string, unknown>>;
  skipInterpolation?: boolean;
}

/**
 * Translates a flat English source key into `language` (with `'en-US'` fallback)
 * and performs single-pass `{{placeholder}}` interpolation.
 */
export function translateMessage(
  language: InterfaceLanguageCode | string,
  key: string,
  options?: TranslateOptions,
): string {
  const normalized = normalizeInterfaceLanguage(language);
  const bundle =
    FRONTEND_LOCALE_BUNDLES[normalized] ?? FRONTEND_LOCALE_BUNDLES['en-US'];
  const template = bundle[key] ?? FRONTEND_LOCALE_BUNDLES['en-US'][key] ?? key;
  if (options?.skipInterpolation || !options?.params) {
    return template;
  }
  const params = options.params;
  return template.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (match, name: string) => {
      if (Object.prototype.hasOwnProperty.call(params, name)) {
        const val = params[name];
        return val === undefined || val === null ? '' : String(val);
      }
      return match;
    },
  );
}

/** Translates parameterless backend-stored text with interpolation disabled. */
export function translateServerText(
  language: InterfaceLanguageCode | string,
  text: string,
): string {
  return translateMessage(language, text, {skipInterpolation: true});
}
