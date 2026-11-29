import {
  DEFAULT_BACKEND_LANGUAGE,
  type BackendLanguage,
} from '../../api/enums/language.js';
import {BACKEND_LOCALES} from './locales.js';

/** Context inputs used to resolve the effective backend language for a request. */
export interface BackendLanguageContext {
  /** Whether the caller's user setting object has already been loaded into context. */
  userSettingLoaded?: boolean;
  /** The language configured in the loaded user setting, if any. */
  userSettingLanguage?: string;
  /** Authenticated user ID (used for lazy language loading when userSettingLoaded is false). */
  userId?: number;
  /** Raw Accept-Language request header value. */
  acceptLanguage?: string;
  /** Process-level DEFAULT_LANGUAGE fallback. */
  defaultLanguage?: string;
}

/** Lazy loader callback that looks up a user's saved language preference by ID. */
export type UserLanguageLoader = (
  userId: number,
) => Promise<string | undefined> | string | undefined;

let registeredUserLanguageLoader: UserLanguageLoader | undefined;

/** Registers the lazy user-language loader used by backend i18n resolution. */
export function setUserLanguageLoader(
  loader: UserLanguageLoader | undefined,
): void {
  registeredUserLanguageLoader = loader;
}

/**
 * Normalizes a single language tag into one of the 3 backend languages (`en`, `zh-CN`, `zh-TW`).
 * Any unsupported non-empty tag normalizes immediately to `en` (per new-api's i18n contract).
 */
export function normalizeBackendLanguage(
  tag: string | undefined,
): BackendLanguage {
  const cleaned = (tag ?? '').trim().replaceAll('_', '-').toLowerCase();
  if (!cleaned) {
    return DEFAULT_BACKEND_LANGUAGE;
  }
  if (
    cleaned === 'zhtw' ||
    cleaned.startsWith('zh-tw') ||
    cleaned.startsWith('zh-hk') ||
    cleaned.startsWith('zh-mo') ||
    cleaned.startsWith('zh-hant')
  ) {
    return 'zh-TW';
  }
  if (cleaned.startsWith('zh')) {
    return 'zh-CN';
  }
  return 'en';
}

/**
 * Parses the first language tag from an Accept-Language header.
 * Returns empty string for blank or wildcard (`*`) headers so DEFAULT_LANGUAGE can apply;
 * returns a normalized BackendLanguage otherwise (unsupported tags become `'en'`).
 */
export function parseAcceptLanguageHeader(
  headerValue: string | undefined,
): BackendLanguage | '' {
  const raw = (headerValue ?? '').trim();
  if (!raw) {
    return '';
  }
  const firstSegment = raw.split(',')[0]?.split(';')[0]?.trim() ?? '';
  if (!firstSegment || firstSegment === '*') {
    return '';
  }
  return normalizeBackendLanguage(firstSegment);
}

/**
 * Resolves the effective backend language in exact precedence order:
 * 1. Loaded user setting language
 * 2. Lazily loaded user language (only if user setting was not already loaded)
 * 3. First Accept-Language tag (an unsupported tag resolves immediately to 'en')
 * 4. DEFAULT_LANGUAGE environment variable
 * 5. 'en'
 */
export async function resolveBackendLanguage(
  context: BackendLanguageContext,
  customLoader?: UserLanguageLoader,
): Promise<BackendLanguage> {
  if (context.userSettingLoaded) {
    const settingLang = (context.userSettingLanguage ?? '').trim();
    if (settingLang !== '') {
      return normalizeBackendLanguage(settingLang);
    }
  } else if (context.userId !== undefined && context.userId > 0) {
    const loader = customLoader ?? registeredUserLanguageLoader;
    if (loader) {
      const loaded = (await loader(context.userId))?.trim() ?? '';
      if (loaded !== '') {
        return normalizeBackendLanguage(loaded);
      }
    }
  }

  const fromHeader = parseAcceptLanguageHeader(context.acceptLanguage);
  if (fromHeader !== '') {
    return fromHeader;
  }

  const defaultLang = (context.defaultLanguage ?? '').trim();
  if (defaultLang !== '') {
    return normalizeBackendLanguage(defaultLang);
  }

  return DEFAULT_BACKEND_LANGUAGE;
}

/**
 * Translates a backend i18n key with single-pass interpolation of `{{.Name}}` and `{{Name}}`.
 */
export function translateBackend(
  language: BackendLanguage,
  key: string,
  params?: Readonly<Record<string, unknown>>,
): string {
  const bundle = BACKEND_LOCALES[language] ?? BACKEND_LOCALES.en;
  const template = bundle[key] ?? BACKEND_LOCALES.en[key] ?? key;
  if (!params) {
    return template;
  }
  return template.replace(
    /\{\{\s*\.?([a-zA-Z0-9_]+)\s*\}\}/g,
    (match, name: string) => {
      if (Object.prototype.hasOwnProperty.call(params, name)) {
        const value = params[name];
        return value === undefined || value === null ? '' : String(value);
      }
      return match;
    },
  );
}
