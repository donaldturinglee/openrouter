import {
  FRONTEND_LOCALE_BUNDLES,
  INTERFACE_LANGUAGE_CODES,
  type InterfaceLanguageCode,
} from '@/i18n/locales';

const SUPPORTED_SET = new Set<string>(INTERFACE_LANGUAGE_CODES);

/**
 * Converts a detected browser/storage language tag into an internal interface code.
 * Preserves round-trip stability (`'zhTW' -> 'zhTW'`, `'zhCN' -> 'zhCN'`).
 */
export function convertDetectedLanguage(value: string): string {
  const lower = value.trim().replaceAll('_', '-').toLowerCase();
  if (!lower.startsWith('zh')) {
    return value;
  }
  if (
    lower === 'zhtw' ||
    lower === 'zh-tw' ||
    lower === 'zh-hk' ||
    lower === 'zh-mo' ||
    lower.startsWith('zh-hant')
  ) {
    return 'zhTW';
  }
  return 'zhCN';
}

/**
 * Normalizes any language string into one of the 7 supported interface language codes,
 * falling back to `'en'`.
 */
export function normalizeInterfaceLanguage(
  value?: string | null,
): InterfaceLanguageCode {
  if (!value) {
    return 'en';
  }
  const converted = convertDetectedLanguage(value.trim());
  if (SUPPORTED_SET.has(converted)) {
    return converted as InterfaceLanguageCode;
  }
  const primary = converted.replaceAll('_', '-').split('-')[0]?.toLowerCase();
  if (primary && SUPPORTED_SET.has(primary)) {
    return primary as InterfaceLanguageCode;
  }
  return 'en';
}

/**
 * Maps an interface language code (`zhCN`, `zhTW`, etc.) to a valid BCP-47 locale tag
 * suitable for `Intl.*`, `toLocale*String`, and `<LocaleProvider locale={...}>`.
 */
export function toIntlLocale(value?: string | null): string | undefined {
  if (!value) {
    return undefined;
  }
  switch (value) {
    case 'zhCN':
      return 'zh-CN';
    case 'zhTW':
      return 'zh-TW';
    default:
      break;
  }
  try {
    return Intl.getCanonicalLocales(value)[0];
  } catch {
    return undefined;
  }
}

/** Options controlling template interpolation in `translateMessage`. */
export interface TranslateOptions {
  params?: Readonly<Record<string, unknown>>;
  skipInterpolation?: boolean;
}

/**
 * Translates a flat English source key into `language` (with `'en'` fallback)
 * and performs single-pass `{{placeholder}}` interpolation.
 */
export function translateMessage(
  language: InterfaceLanguageCode,
  key: string,
  options?: TranslateOptions,
): string {
  const bundle =
    FRONTEND_LOCALE_BUNDLES[language] ?? FRONTEND_LOCALE_BUNDLES.en;
  const template = bundle[key] ?? FRONTEND_LOCALE_BUNDLES.en[key] ?? key;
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
  language: InterfaceLanguageCode,
  text: string,
): string {
  return translateMessage(language, text, {skipInterpolation: true});
}
