import {SparkleRegular} from '@gamecrafters/base-ui-icons';
import {Card, Checkbox, Heading, Text} from '@gamecrafters/base-ui/react';
import type {ReactNode} from 'react';
import {Link} from 'react-router';

import {LanguageSwitcher} from '@/components/layout/LanguageSwitcher';
import {ThemeSwitch} from '@/components/layout/ThemeSwitch';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

/** Centered card layout shared across `/sign-in`, `/sign-up`, `/forgot-password`, and `/user/reset`. */
export function AuthShell(props: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const systemName = useSystemConfigStore((state) => state.systemName);
  const logo = useSystemConfigStore((state) => state.logo);

  return (
    <div className="relative flex min-h-dvh flex-col justify-center bg-canvas px-4 py-12 text-ink sm:px-6">
      <div className="absolute top-4 right-4 flex items-center gap-2 sm:top-6 sm:right-6">
        <LanguageSwitcher />
        <ThemeSwitch />
      </div>

      <div className="mx-auto w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center">
          <Link
            to="/"
            className="mb-3 flex flex-col items-center gap-2 no-underline"
          >
            {logo ? (
              <img
                src={logo}
                alt={systemName}
                className="size-11 rounded-xl object-contain"
              />
            ) : (
              <span className="flex size-11 items-center justify-center rounded-xl bg-brand text-on-brand">
                <SparkleRegular size={22} />
              </span>
            )}
            <Text weight="semibold" size="medium" className="text-ink">
              {systemName}
            </Text>
          </Link>
          <Heading as="h1" size="large">
            {props.title}
          </Heading>
          {props.subtitle && (
            <Text as="p" size="small" className="mt-1 block text-ink-muted">
              {props.subtitle}
            </Text>
          )}
        </div>

        <Card padding="normal">{props.children}</Card>

        {props.footer && (
          <div className="text-center text-sm text-ink-muted">
            {props.footer}
          </div>
        )}
      </div>
    </div>
  );
}

/** Optional legal agreement consent checkbox shown when user agreement or privacy policy is configured. */
export function LegalConsentField(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const {t} = useTranslation();
  const userAgreementEnabled = useSystemConfigStore(
    (state) => state.userAgreementEnabled,
  );
  const privacyPolicyEnabled = useSystemConfigStore(
    (state) => state.privacyPolicyEnabled,
  );

  if (!userAgreementEnabled && !privacyPolicyEnabled) {
    return null;
  }

  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-xs text-ink-muted">
      <Checkbox
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span>
        {t('I have read and agree to')}{' '}
        {userAgreementEnabled && (
          <Link to="/user-agreement" className="text-accent underline">
            {t('User Agreement')}
          </Link>
        )}
        {userAgreementEnabled && privacyPolicyEnabled ? ' & ' : ''}
        {privacyPolicyEnabled && (
          <Link to="/privacy-policy" className="text-accent underline">
            {t('Privacy Policy')}
          </Link>
        )}
      </span>
    </label>
  );
}
