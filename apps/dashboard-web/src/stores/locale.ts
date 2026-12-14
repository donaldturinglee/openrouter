import {useCallback} from 'react';
import {create} from 'zustand';
import {persist} from 'zustand/middleware';

import type {InterfaceLanguageCode} from '@/i18n/locales';
import {
  normalizeInterfaceLanguage,
  toIntlLocale,
  translateMessage,
  type TranslateOptions,
} from '@/utilities/i18n';

function detectInitialLanguage(): InterfaceLanguageCode {
  if (typeof navigator !== 'undefined' && navigator.language) {
    return normalizeInterfaceLanguage(navigator.language);
  }
  return 'en-US';
}

/** Persisted interface language store. */
export interface LocaleStoreState {
  language: InterfaceLanguageCode;
  setLanguage: (code: string) => void;
}

/** Global persisted interface language store (`openrouter.locale`). */
export const useLocaleStore = create<LocaleStoreState>()(
  persist(
    (set) => ({
      language: detectInitialLanguage(),
      setLanguage: (code) => set({language: normalizeInterfaceLanguage(code)}),
    }),
    {
      name: 'openrouter.locale',
      merge: (persisted, current) => {
        const raw =
          persisted &&
          typeof persisted === 'object' &&
          'language' in persisted &&
          typeof (persisted as {language?: unknown}).language === 'string'
            ? (persisted as {language: string}).language
            : undefined;
        return {
          ...current,
          language: raw ? normalizeInterfaceLanguage(raw) : current.language,
        };
      },
    },
  ),
);

/** Imperative translator reading the active language from `useLocaleStore`. */
export function t(
  key: string,
  params?: Readonly<Record<string, unknown>>,
): string {
  return translateMessage(useLocaleStore.getState().language, key, {params});
}

/** Hook returning the active interface language, BCP-47 `intlLocale`, `setLanguage`, and `t()`. */
export function useTranslation() {
  const language = useLocaleStore((state) => state.language);
  const setLanguage = useLocaleStore((state) => state.setLanguage);

  const translate = useCallback(
    (
      key: string,
      paramsOrOptions?: Readonly<Record<string, unknown>> | TranslateOptions,
    ): string => {
      if (
        paramsOrOptions &&
        ('skipInterpolation' in paramsOrOptions || 'params' in paramsOrOptions)
      ) {
        return translateMessage(
          language,
          key,
          paramsOrOptions as TranslateOptions,
        );
      }
      return translateMessage(language, key, {
        params: paramsOrOptions as
          Readonly<Record<string, unknown>> | undefined,
      });
    },
    [language],
  );

  return {
    language,
    intlLocale: toIntlLocale(language) ?? 'en-US',
    setLanguage,
    t: translate,
  };
}
