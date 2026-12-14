import {Checkbox, useTheme} from '@gamecrafters/base-ui/react';
import {useId, type ReactNode} from 'react';
import {Link} from 'react-router';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

/**
 * Unified 1:1 standalone authentication screen modeled directly on
 * `gamecrafters-frontend/packages/ui/components/auth/SignInScreen.tsx`:
 * - Pure white (`#ffffff`) / dark (`#111111`) full-screen canvas without site navigation bar or footer
 * - Top centered 28px brand mark + serif wordmark lockup at 32px (`pt-8`) top inset
 * - Centered editorial serif display heading and two-line account subtitle
 * - Elevated 2rem (32px) card housing auth controls and in-card Privacy Policy / User Agreement footnote.
 */
export function AuthShell(props: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  testId?: string;
  cardTestId?: string;
  legalLineId?: string;
}) {
  const {language, t} = useTranslation();
  const {colorScheme} = useTheme();
  const appearance = colorScheme === 'dark' ? 'dark' : 'light';
  const generatedLegalId = useId();
  const legalLineId = props.legalLineId ?? generatedLegalId;

  const systemName = useSystemConfigStore((state) => state.systemName);
  const userAgreementEnabled = useSystemConfigStore(
    (state) => state.userAgreementEnabled,
  );
  const privacyPolicyEnabled = useSystemConfigStore(
    (state) => state.privacyPolicyEnabled,
  );

  const defaultSubtitle =
    language === 'zh-CN' ? (
      <>
        <span className="sm:whitespace-nowrap">
          一个 {systemName} 账户，畅享控制台、
        </span>
        <span className="sm:block">
          AI&nbsp;演练场与统一&nbsp;API&nbsp;网关
        </span>
      </>
    ) : (
      <>
        <span className="sm:whitespace-nowrap">
          One {systemName} account for the console,
        </span>{' '}
        <span className="sm:block">
          AI&nbsp;Playground and the API&nbsp;Gateway
        </span>
      </>
    );

  return (
    <div
      data-testid={props.testId}
      data-appearance={appearance}
      className="gc-ui-signin-surface flex min-h-dvh w-full flex-col items-center font-sans text-[14px] leading-[21px] font-normal antialiased"
    >
      <header className="flex w-full justify-center px-4 pt-8">
        <Link
          to="/"
          aria-label={`${systemName} home`}
          className="inline-flex h-7 items-center text-[var(--gc-signin-text-primary)] no-underline outline-none focus-visible:rounded-md focus-visible:shadow-[var(--gc-signin-focus-shadow)]"
        >
          <span className="font-serif text-[25px] leading-7 font-medium tracking-[-0.02em] select-none">
            {systemName}
          </span>
        </Link>
      </header>

      <main className="flex w-full flex-1 flex-col items-center justify-center px-4 pt-10 pb-16 sm:pt-12 sm:pb-24">
        <div className="flex w-full max-w-[28rem] flex-col items-center text-center">
          <h1 className="m-0 text-center font-serif [font-feature-settings:'liga'_1] text-[2.75rem] leading-[1.02] font-normal tracking-[-0.015em] text-balance text-[var(--gc-signin-text-primary)] select-none min-[500px]:text-[3.5rem]">
            {props.title}
          </h1>

          <p className="m-0 mt-4 w-full text-center font-serif text-base leading-[1.35] font-normal text-[var(--gc-signin-text-primary)] md:text-lg">
            {props.subtitle ?? defaultSubtitle}
          </p>

          <div
            data-testid={props.cardTestId}
            data-appearance={appearance}
            className="gc-ui-signin-card mt-8 box-border flex w-full max-w-[28rem] flex-col gap-2 rounded-[2rem] border border-[var(--gc-signin-border)] bg-[var(--gc-signin-card-bg)] px-[min(1.75rem,8vw)] py-7 text-center shadow-[var(--gc-signin-card-shadow)]"
          >
            {props.children}

            {props.footer && (
              <div className="pt-1 text-center text-[13px] leading-5 text-[var(--gc-signin-text-secondary)]">
                {props.footer}
              </div>
            )}

            <div
              id={legalLineId}
              className="text-[12px] leading-[1.625] font-normal text-[var(--gc-signin-text-secondary)]"
            >
              {language === 'zh-CN' ? (
                <>
                  继续即表示您已阅读并知悉 {systemName} 的
                  {userAgreementEnabled && (
                    <>
                      <Link
                        to="/user-agreement"
                        className="gc-ui-signin-link mx-0.5"
                      >
                        {t('User Agreement')}
                      </Link>
                      {privacyPolicyEnabled || !userAgreementEnabled
                        ? '与'
                        : ''}
                    </>
                  )}
                  <Link
                    to="/privacy-policy"
                    className="gc-ui-signin-link mx-0.5"
                  >
                    {t('Privacy Policy')}
                  </Link>
                  。
                </>
              ) : (
                <>
                  By continuing, you acknowledge {systemName}’s{' '}
                  {userAgreementEnabled && (
                    <>
                      <Link to="/user-agreement" className="gc-ui-signin-link">
                        {t('User Agreement')}
                      </Link>
                      {' and '}
                    </>
                  )}
                  <Link to="/privacy-policy" className="gc-ui-signin-link">
                    {t('Privacy Policy')}
                  </Link>
                  .
                </>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

/** Optional legal agreement consent checkbox shown when explicit legal consent is enforced by admin settings. */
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
    <label className="flex cursor-pointer items-start gap-2.5 text-start text-[12.5px] leading-relaxed text-[var(--gc-signin-text-secondary)]">
      <Checkbox
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span>
        {t('I have read and agree to')}{' '}
        {userAgreementEnabled && (
          <Link to="/user-agreement" className="gc-ui-signin-link">
            {t('User Agreement')}
          </Link>
        )}
        {userAgreementEnabled && privacyPolicyEnabled ? ' & ' : ''}
        {privacyPolicyEnabled && (
          <Link to="/privacy-policy" className="gc-ui-signin-link">
            {t('Privacy Policy')}
          </Link>
        )}
      </span>
    </label>
  );
}
