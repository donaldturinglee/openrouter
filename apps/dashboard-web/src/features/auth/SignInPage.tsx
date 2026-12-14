import {toast} from '@gamecrafters/base-ui/react';
import {useEffect, useId, useRef, useState, type FormEvent} from 'react';
import {Link, useLocation, useNavigate, useSearchParams} from 'react-router';

import {
  AuthAlertErrorIcon,
  AuthFieldErrorIcon,
  DiscordMarkIcon,
  GitHubMarkIcon,
  GoogleMarkIcon,
  OidcShieldIcon,
  PasskeyKeyIcon,
  PasswordEyeIcon,
  PasswordEyeOffIcon,
} from '@/features/auth/AuthIcons';
import {AuthShell, LegalConsentField} from '@/features/auth/AuthShell';
import {TurnstileWidget} from '@/features/auth/TurnstileWidget';
import {
  loginWithPasskey,
  loginWithPassword,
  startOAuthLogin,
} from '@/features/auth/api';
import {readCarriedIdentifier} from '@/features/auth/carriedIdentifier';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {sanitizeRedirectPath} from '@/utilities/authSession';
import {getServerErrorMessage} from '@/utilities/error';

interface ExternalSignInOption {
  id: string;
  providerName: string;
  label: string;
  kind: 'oauth' | 'passkey';
  providerSlug?: string;
}

/**
 * Standalone Sign-In page (`/signin`) modeled 1:1 on
 * `gamecrafters-frontend/packages/ui/components/auth/SignInScreen.tsx` & `SignInCard.tsx`:
 * - Pure `#ffffff` / `#111111` surface, top centered 28px brand lockup, serif display heading & two-line subtitle
 * - Elevated `2rem` card with borderless `rounded-[10px]` SSO/Passkey buttons, centered uppercase `OR`,
 *   two-step progressive identifier -> password flow, show/hide password eye toggle, Turnstile single-use
 *   token reset, carried-identifier handoff to `/sign-up`, and in-card Privacy Policy footnote.
 */
export function SignInPage() {
  const {language, t} = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const systemName = useSystemConfigStore((state) => state.systemName);
  const passwordLoginEnabled = useSystemConfigStore(
    (state) => state.passwordLoginEnabled,
  );
  const registerEnabled = useSystemConfigStore(
    (state) => state.registerEnabled,
  );
  const githubOauthEnabled = useSystemConfigStore(
    (state) => state.githubOauthEnabled,
  );
  const discordOauthEnabled = useSystemConfigStore(
    (state) => state.discordOauthEnabled,
  );
  const linuxdoOauthEnabled = useSystemConfigStore(
    (state) => state.linuxdoOauthEnabled,
  );
  const oidcEnabled = useSystemConfigStore((state) => state.oidcEnabled);
  const oidcDisplayName = useSystemConfigStore(
    (state) => state.oidcDisplayName,
  );
  const passkeyLoginEnabled = useSystemConfigStore(
    (state) => state.passkeyLoginEnabled,
  );
  const customOauthProviders = useSystemConfigStore(
    (state) => state.customOauthProviders,
  );
  const userAgreementEnabled = useSystemConfigStore(
    (state) => state.userAgreementEnabled,
  );
  const privacyPolicyEnabled = useSystemConfigStore(
    (state) => state.privacyPolicyEnabled,
  );
  const turnstileCheck = useSystemConfigStore((state) => state.turnstileCheck);

  const identifierInputId = useId();
  const identifierErrorId = `${identifierInputId}-error`;
  const passwordInputId = useId();
  const passwordErrorId = `${passwordInputId}-error`;
  const legalLineId = useId();

  const identifierInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  const [step, setStep] = useState<'identifier' | 'password'>('identifier');
  const [username, setUsername] = useState(() =>
    readCarriedIdentifier(location.state),
  );
  const [confirmedUsername, setConfirmedUsername] = useState('');
  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);

  const [identifierError, setIdentifierError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [credentialsRejected, setCredentialsRejected] = useState(false);

  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileAttempt, setTurnstileAttempt] = useState(0);
  const [agreedToLegal, setAgreedToLegal] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [pendingExternalId, setPendingExternalId] = useState<string | null>(
    null,
  );

  const requiresLegalConsent = userAgreementEnabled || privacyPolicyEnabled;
  const uncheckedTurnstile = turnstileCheck && !turnstileToken;
  const canOfferSignUp = registerEnabled;
  const redirectTarget = sanitizeRedirectPath(searchParams.get('redirect'));
  const signupHref =
    redirectTarget !== '/dashboard'
      ? `/sign-up?redirect=${encodeURIComponent(redirectTarget)}`
      : '/sign-up';

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const previousTitle = document.title;
    document.title =
      language === 'zh-CN'
        ? `登录或创建账户 | ${systemName}`
        : `Sign in or create an account | ${systemName}`;
    return () => {
      document.title = previousTitle;
    };
  }, [language, systemName]);

  const formatContinueLabel = (providerName: string) =>
    language === 'zh-CN'
      ? `使用 ${providerName} 继续`
      : `Continue with ${providerName}`;

  const formatRedirectingLabel = (providerName: string) =>
    language === 'zh-CN'
      ? `正在跳转至 ${providerName}…`
      : `Redirecting to ${providerName}…`;

  const externalOptions: ExternalSignInOption[] = [
    ...customOauthProviders
      .filter((p) => p.slug.toLowerCase() === 'google')
      .map((provider) => ({
        id: `custom-${provider.slug}`,
        providerName: provider.name || 'Google',
        label: formatContinueLabel(provider.name || 'Google'),
        kind: 'oauth' as const,
        providerSlug: provider.slug,
      })),
    ...(githubOauthEnabled
      ? [
          {
            id: 'github',
            providerName: 'GitHub',
            label: formatContinueLabel('GitHub'),
            kind: 'oauth' as const,
            providerSlug: 'github',
          },
        ]
      : []),
    ...(oidcEnabled
      ? [
          {
            id: 'oidc',
            providerName: oidcDisplayName || 'SSO',
            label: formatContinueLabel(oidcDisplayName || 'SSO'),
            kind: 'oauth' as const,
            providerSlug: 'oidc',
          },
        ]
      : []),
    ...(discordOauthEnabled
      ? [
          {
            id: 'discord',
            providerName: 'Discord',
            label: formatContinueLabel('Discord'),
            kind: 'oauth' as const,
            providerSlug: 'discord',
          },
        ]
      : []),
    ...(linuxdoOauthEnabled
      ? [
          {
            id: 'linuxdo',
            providerName: 'LinuxDO',
            label: formatContinueLabel('LinuxDO'),
            kind: 'oauth' as const,
            providerSlug: 'linuxdo',
          },
        ]
      : []),
    ...customOauthProviders
      .filter((p) => p.slug.toLowerCase() !== 'google')
      .map((provider) => ({
        id: `custom-${provider.slug}`,
        providerName: provider.name,
        label: formatContinueLabel(provider.name),
        kind: 'oauth' as const,
        providerSlug: provider.slug,
      })),
    ...(passkeyLoginEnabled
      ? [
          {
            id: 'passkey',
            providerName: 'Passkey',
            label: t('Sign in with Passkey'),
            kind: 'passkey' as const,
          },
        ]
      : []),
  ];

  const carriedState = {
    identifier:
      step === 'identifier' ? username.trim() : confirmedUsername.trim(),
  };

  const handleExternalOption = async (option: ExternalSignInOption) => {
    setBannerError(null);
    setCredentialsRejected(false);

    if (requiresLegalConsent && !agreedToLegal) {
      const msg = t('Please accept the terms before continuing');
      setBannerError(msg);
      toast.error(msg);
      return;
    }

    setPendingExternalId(option.id);
    try {
      if (option.kind === 'passkey') {
        await loginWithPasskey();
        toast.success(t('Signed in successfully'));
        await navigate(redirectTarget, {replace: true});
        return;
      }

      if (option.providerSlug) {
        const authUrl = await startOAuthLogin({
          provider: option.providerSlug,
          redirectPath: redirectTarget,
        });
        window.location.assign(authUrl);
      }
    } catch (error) {
      const message = getServerErrorMessage(error) || t('Sign in failed');
      setBannerError(message);
      setPendingExternalId(null);
    }
  };

  const handleIdentifierContinue = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBannerError(null);
    setCredentialsRejected(false);

    const normalized = username.trim();
    if (!normalized) {
      setIdentifierError(t('Please enter your username or email.'));
      identifierInputRef.current?.focus();
      return;
    }

    setIdentifierError(null);
    setConfirmedUsername(normalized);
    setStep('password');
  };

  const handlePasswordSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBannerError(null);
    setCredentialsRejected(false);

    if (!password) {
      setPasswordError(t('Please enter your password.'));
      passwordInputRef.current?.focus();
      return;
    }
    if (requiresLegalConsent && !agreedToLegal) {
      const msg = t('Please accept the terms before continuing');
      setBannerError(msg);
      toast.error(msg);
      return;
    }
    if (turnstileCheck && !turnstileToken) {
      const msg = t('Turnstile token is empty');
      setBannerError(msg);
      toast.error(msg);
      return;
    }

    setPasswordError(null);
    setIsSubmitting(true);
    try {
      const outcome = await loginWithPassword({
        username: confirmedUsername,
        password,
        turnstileToken,
      });
      if (outcome.kind === 'mfa_required') {
        const methodsCsv = outcome.methods.join(',');
        await navigate(
          `/otp?flow_token=${encodeURIComponent(outcome.flow_token)}&methods=${encodeURIComponent(methodsCsv)}&redirect=${encodeURIComponent(redirectTarget)}`,
          {replace: true},
        );
        return;
      }
      toast.success(t('Signed in successfully'));
      await navigate(redirectTarget, {replace: true});
    } catch (error) {
      const message = getServerErrorMessage(error) || t('Sign in failed');
      setBannerError(message);
      setCredentialsRejected(true);
      setTurnstileToken('');
      setTurnstileAttempt((prev) => prev + 1);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUseDifferentAccount = () => {
    setBannerError(null);
    setCredentialsRejected(false);
    setUsername(confirmedUsername);
    setPassword('');
    setPasswordVisible(false);
    setPasswordError(null);
    setTurnstileToken('');
    setStep('identifier');
  };

  const renderProviderIcon = (option: ExternalSignInOption) => {
    if (option.kind === 'passkey') {
      return <PasskeyKeyIcon className="-ms-1 shrink-0" />;
    }
    if (option.providerSlug?.toLowerCase() === 'google') {
      return <GoogleMarkIcon className="-ms-1 shrink-0" />;
    }
    if (option.providerSlug === 'github') {
      return <GitHubMarkIcon className="-ms-1 shrink-0" />;
    }
    if (option.providerSlug === 'discord') {
      return <DiscordMarkIcon className="-ms-1 shrink-0" />;
    }
    return <OidcShieldIcon className="-ms-1 shrink-0" />;
  };

  return (
    <AuthShell
      testId="signin-page"
      cardTestId="signin-card"
      legalLineId={legalLineId}
      title={t('Sign in')}
    >
      {step === 'identifier' ? (
        <div className="flex flex-col gap-3" data-step="identifier">
          {externalOptions.length > 0 && (
            <div className="grid gap-3">
              {externalOptions.map((option) => {
                const isPending = pendingExternalId === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    data-testid={`login-with-${option.id}`}
                    aria-describedby={legalLineId}
                    aria-busy={isPending}
                    disabled={pendingExternalId !== null}
                    onClick={() => void handleExternalOption(option)}
                    className="inline-flex min-h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border-0 bg-[var(--gc-signin-fill-secondary)] px-4 py-[9px] text-[15px] leading-[22px] font-[435] text-balance text-[var(--gc-signin-text-primary)] transition-[background-color,box-shadow,opacity] duration-75 outline-none select-none focus-visible:shadow-[var(--gc-signin-focus-shadow)] hover:enabled:bg-[var(--gc-signin-fill-secondary-hover)] active:enabled:bg-[var(--gc-signin-fill-secondary-pressed)] disabled:cursor-default aria-[busy=true]:opacity-75 [&:disabled:not([aria-busy=true])]:opacity-50"
                  >
                    {renderProviderIcon(option)}
                    <span>
                      {isPending
                        ? formatRedirectingLabel(option.providerName)
                        : option.label}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {bannerError && !isSubmitting && (
            <div
              role="alert"
              className="relative box-border w-full rounded-[12px] bg-[var(--gc-signin-card-bg)] py-3.5 ps-11 pe-4 text-start text-[14px] leading-5 text-pretty text-[var(--gc-signin-text-primary)] shadow-[var(--gc-signin-banner-ring)]"
            >
              <AuthAlertErrorIcon className="absolute start-4 top-3.5 text-[var(--gc-signin-fill-danger)]" />
              {bannerError}
            </div>
          )}

          {externalOptions.length > 0 && passwordLoginEnabled && (
            <p className="m-0 pb-px text-[12px] leading-4 font-normal text-[var(--gc-signin-text-secondary)] uppercase">
              {t('OR')}
            </p>
          )}

          {!passwordLoginEnabled ? (
            <div
              role="status"
              className="rounded-[12px] bg-[var(--gc-signin-field-fill)] px-4 py-3.5 text-center text-[13.5px] leading-relaxed text-[var(--gc-signin-text-secondary)]"
            >
              {t('Password login has been disabled by administrator')}
            </div>
          ) : (
            <form
              onSubmit={handleIdentifierContinue}
              noValidate
              className="m-0 flex flex-col gap-4"
            >
              <div className="flex flex-col gap-2 text-start">
                <div
                  className={`flex h-10 w-full cursor-text items-center rounded-[10px] bg-[var(--gc-signin-field-fill)] px-4 text-[15px] leading-[22px] font-normal text-[var(--gc-signin-text-primary)] transition-[background-color,box-shadow] duration-75 ${
                    identifierError
                      ? 'shadow-[inset_0_0_0_1px_var(--gc-signin-fill-danger)] focus-within:shadow-[var(--gc-signin-focus-shadow-danger)]'
                      : 'focus-within:shadow-[var(--gc-signin-focus-shadow)] hover:not-focus-within:bg-[var(--gc-signin-field-hover)]'
                  }`}
                >
                  <input
                    ref={identifierInputRef}
                    id={identifierInputId}
                    type="text"
                    autoComplete="username"
                    dir="ltr"
                    required
                    aria-label={t('Username or Email')}
                    aria-invalid={identifierError ? true : undefined}
                    aria-describedby={
                      identifierError ? identifierErrorId : undefined
                    }
                    placeholder={t('Enter your username or email')}
                    value={username}
                    onChange={(event) => {
                      const next = event.target.value;
                      setUsername(next);
                      if (identifierError && next.trim().length > 0) {
                        setIdentifierError(null);
                      }
                    }}
                    className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-[15px] leading-[22px] font-normal text-[var(--gc-signin-text-primary)] outline-none placeholder:text-[var(--gc-signin-text-secondary)]"
                  />
                </div>

                {identifierError && (
                  <p
                    id={identifierErrorId}
                    className="m-0 flex items-start gap-1 text-[13px] leading-[1.375] font-normal text-pretty text-[var(--gc-signin-text-danger)]"
                  >
                    <AuthFieldErrorIcon className="mt-px shrink-0" />
                    <span>{identifierError}</span>
                  </p>
                )}
              </div>

              {externalOptions.length > 0 && (
                <LegalConsentField
                  checked={agreedToLegal}
                  onChange={setAgreedToLegal}
                />
              )}

              <button
                type="submit"
                data-testid="signin-continue"
                aria-describedby={legalLineId}
                className="inline-flex min-h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border-0 bg-[var(--gc-signin-fill-primary)] px-4 py-[9px] text-[15px] leading-[22px] font-[435] text-balance text-[var(--gc-signin-on-primary)] transition-[background-color,box-shadow] duration-75 outline-none select-none hover:bg-[var(--gc-signin-fill-primary-hover)] focus-visible:shadow-[var(--gc-signin-focus-shadow)] active:bg-[var(--gc-signin-fill-primary-pressed)]"
              >
                {t('Continue with email')}
              </button>
            </form>
          )}

          {canOfferSignUp && (
            <p className="m-0 text-[13px] leading-5 text-[var(--gc-signin-text-secondary)]">
              {language === 'zh-CN'
                ? `初次使用 ${systemName}？`
                : `New to ${systemName}?`}{' '}
              <Link
                to={signupHref}
                state={carriedState}
                className="gc-ui-signin-link"
              >
                {t('Create an account')}
              </Link>
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4 pb-2" data-step="password">
          <div className="flex flex-col items-center gap-1 text-center">
            <p className="m-0 text-[14px] leading-5 text-[var(--gc-signin-text-secondary)]">
              {t('Enter your password for')}
            </p>
            <p
              dir="ltr"
              className="m-0 text-[14px] leading-5 font-medium break-all text-[var(--gc-signin-text-primary)]"
            >
              {confirmedUsername}
            </p>
          </div>

          {bannerError && !isSubmitting && (
            <div
              role="alert"
              className="relative box-border w-full rounded-[12px] bg-[var(--gc-signin-card-bg)] py-3.5 ps-11 pe-4 text-start text-[14px] leading-5 text-pretty text-[var(--gc-signin-text-primary)] shadow-[var(--gc-signin-banner-ring)]"
            >
              <AuthAlertErrorIcon className="absolute start-4 top-3.5 text-[var(--gc-signin-fill-danger)]" />
              {bannerError}
              {credentialsRejected && canOfferSignUp && (
                <span className="mt-1 block text-[var(--gc-signin-text-secondary)]">
                  {t('No account for this email?')}{' '}
                  <Link
                    to={signupHref}
                    state={carriedState}
                    className="gc-ui-signin-link"
                  >
                    {t('Create one')}
                  </Link>
                </span>
              )}
            </div>
          )}

          <form
            onSubmit={(event) => void handlePasswordSubmit(event)}
            noValidate
            className="m-0 flex flex-col gap-4"
          >
            <div className="flex flex-col gap-2 text-start">
              <div
                className={`flex h-10 w-full cursor-text items-center gap-2 rounded-[10px] bg-[var(--gc-signin-field-fill)] ps-4 pe-2.5 text-[15px] leading-[22px] font-normal text-[var(--gc-signin-text-primary)] transition-[background-color,box-shadow] duration-75 ${
                  passwordError
                    ? 'shadow-[inset_0_0_0_1px_var(--gc-signin-fill-danger)] focus-within:shadow-[var(--gc-signin-focus-shadow-danger)]'
                    : 'focus-within:shadow-[var(--gc-signin-focus-shadow)] hover:not-focus-within:bg-[var(--gc-signin-field-hover)]'
                }`}
              >
                <input
                  ref={passwordInputRef}
                  id={passwordInputId}
                  type={passwordVisible ? 'text' : 'password'}
                  autoComplete="current-password"
                  aria-label={t('Password')}
                  aria-invalid={passwordError ? true : undefined}
                  aria-describedby={passwordError ? passwordErrorId : undefined}
                  placeholder={t('Enter your password')}
                  autoFocus
                  value={password}
                  onChange={(event) => {
                    const next = event.target.value;
                    setPassword(next);
                    if (passwordError && next.length > 0) {
                      setPasswordError(null);
                    }
                  }}
                  className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-[15px] leading-[22px] font-normal text-[var(--gc-signin-text-primary)] outline-none placeholder:text-[var(--gc-signin-text-secondary)]"
                />

                <button
                  type="button"
                  aria-label={
                    passwordVisible ? t('Hide password') : t('Show password')
                  }
                  aria-pressed={passwordVisible}
                  onClick={() => setPasswordVisible((visible) => !visible)}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-[var(--gc-signin-text-secondary)] transition-colors duration-75 outline-none hover:text-[var(--gc-signin-text-primary)] focus-visible:shadow-[var(--gc-signin-focus-shadow)]"
                >
                  {passwordVisible ? (
                    <PasswordEyeOffIcon />
                  ) : (
                    <PasswordEyeIcon />
                  )}
                </button>
              </div>

              {passwordError && (
                <p
                  id={passwordErrorId}
                  className="m-0 flex items-start gap-1 text-[13px] leading-[1.375] font-normal text-pretty text-[var(--gc-signin-text-danger)]"
                >
                  <AuthFieldErrorIcon className="mt-px shrink-0" />
                  <span>{passwordError}</span>
                </p>
              )}
            </div>

            <TurnstileWidget
              key={turnstileAttempt}
              onTokenChange={setTurnstileToken}
            />

            <LegalConsentField
              checked={agreedToLegal}
              onChange={setAgreedToLegal}
            />

            <button
              type="submit"
              data-testid="signin-submit"
              disabled={isSubmitting || uncheckedTurnstile}
              aria-busy={isSubmitting}
              className="inline-flex min-h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border-0 bg-[var(--gc-signin-fill-primary)] px-4 py-[9px] text-[15px] leading-[22px] font-[435] text-balance text-[var(--gc-signin-on-primary)] transition-[background-color,box-shadow,opacity] duration-75 outline-none select-none focus-visible:shadow-[var(--gc-signin-focus-shadow)] hover:enabled:bg-[var(--gc-signin-fill-primary-hover)] active:enabled:bg-[var(--gc-signin-fill-primary-pressed)] disabled:cursor-default aria-[busy=true]:opacity-75 [&:disabled:not([aria-busy=true])]:bg-[var(--gc-signin-fill-disabled)] [&:disabled:not([aria-busy=true])]:text-[var(--gc-signin-text-disabled)]"
            >
              {isSubmitting ? t('Signing in...') : t('Sign in')}
            </button>
          </form>

          <div className="flex flex-col items-center gap-1.5 text-[14px] leading-5">
            <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
              <Link to="/forgot-password" className="gc-ui-signin-link">
                {t('Forgot password')}
              </Link>
              <button
                type="button"
                onClick={handleUseDifferentAccount}
                className="gc-ui-signin-link font-inherit cursor-pointer border-0 bg-transparent p-0"
              >
                {t('Use a different account')}
              </button>
            </div>

            {canOfferSignUp && (
              <p className="m-0 text-[13px] leading-5 text-[var(--gc-signin-text-secondary)]">
                {language === 'zh-CN'
                  ? `初次使用 ${systemName}？`
                  : `New to ${systemName}?`}{' '}
                <Link
                  to={signupHref}
                  state={carriedState}
                  className="gc-ui-signin-link"
                >
                  {t('Create an account')}
                </Link>
              </p>
            )}
          </div>
        </div>
      )}
    </AuthShell>
  );
}
