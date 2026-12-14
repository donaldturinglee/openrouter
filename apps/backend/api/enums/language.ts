/** Supported backend localization languages. */
export const BACKEND_LANGUAGES = ['en-US', 'zh-CN'] as const;

/** A language tag supported by backend relay/email/notification localization. */
export type BackendLanguage = (typeof BACKEND_LANGUAGES)[number];

/** Default backend fallback language. */
export const DEFAULT_BACKEND_LANGUAGE: BackendLanguage = 'en-US';

/** Supported frontend console interface language codes. */
export const FRONTEND_LANGUAGES = ['en-US', 'zh-CN'] as const;

/** A language code supported by the frontend console. */
export type FrontendLanguage = (typeof FRONTEND_LANGUAGES)[number];
