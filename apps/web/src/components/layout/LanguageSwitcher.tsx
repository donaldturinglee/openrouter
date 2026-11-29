import {LocalLanguageRegular} from '@gamecrafters/base-ui-icons';
import {ActionList, ActionMenu, IconButton} from '@gamecrafters/base-ui/react';
import {useEffect} from 'react';

import {INTERFACE_LANGUAGE_OPTIONS} from '@/i18n/locales';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {api} from '@/utilities/http';

/** 7-language interface switcher (`zhCN`, `en`, `fr`, `ru`, `ja`, `vi`, `zhTW`). */
export function LanguageSwitcher() {
  const {language, intlLocale, setLanguage, t} = useTranslation();
  const signedInUser = useAuthStore((state) => state.user);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = intlLocale;
    }
  }, [intlLocale]);

  const handleSelectLanguage = (code: string) => {
    setLanguage(code);
    if (signedInUser) {
      // Best-effort sync to backend user settings via POST (Cross-Phase Rule 6).
      void api
        .post('/api/user/self', {language: code}, {skipErrorHandler: true})
        .catch(() => {
          // Non-blocking in Phase 0 before Phase 1 user endpoints are active.
        });
    }
  };

  return (
    <ActionMenu>
      <ActionMenu.Anchor>
        <IconButton
          variant="invisible"
          icon={LocalLanguageRegular}
          aria-label={t('Change language')}
        />
      </ActionMenu.Anchor>
      <ActionMenu.Overlay align="end">
        <ActionList selectionVariant="single">
          {INTERFACE_LANGUAGE_OPTIONS.map((option) => (
            <ActionList.Item
              key={option.code}
              selected={language === option.code}
              onSelect={() => handleSelectLanguage(option.code)}
            >
              {option.label}
            </ActionList.Item>
          ))}
        </ActionList>
      </ActionMenu.Overlay>
    </ActionMenu>
  );
}
