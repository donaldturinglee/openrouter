import {toast} from '@gamecrafters/base-ui/react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from 'react';
import {Link, useLocation, useNavigate, useSearchParams} from 'react-router';

import {
  AuthAlertErrorIcon,
  AuthFieldErrorIcon,
  PasswordEyeIcon,
  PasswordEyeOffIcon,
} from '@/features/auth/AuthIcons';
import {AuthShell, LegalConsentField} from '@/features/auth/AuthShell';
import {TurnstileWidget} from '@/features/auth/TurnstileWidget';
import {
  registerWithPassword,
  sendEmailVerificationCode,
} from '@/features/auth/api';
import {readCarriedIdentifier} from '@/features/auth/carriedIdentifier';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {sanitizeRedirectPath} from '@/utilities/authSession';
import {getServerErrorMessage} from '@/utilities/error';
import {evaluatePasswordStrength} from '@/utilities/passwordPolicy';

interface SignUpFieldRowProps {
  inputRef?: Ref<HTMLInputElement>;
  id: string;
  label: string;
  type: 'email' | 'text' | 'password';
  autoComplete: string;
  placeholder: string;
  value: string;
  hint?: string;
  error?: string | null;
  onChange: (value: string) => void;
  reveal?: {
    visible: boolean;
    onToggle: () => void;
    showLabel: string;
    hideLabel: string;
  };
}

function SignUpFieldRow({
  inputRef,
  id,
  label,
  type,
  autoComplete,
  placeholder,
  value,
  hint,
  error,
  onChange,
  reveal,
}: SignUpFieldRowProps) {
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  return (
    <div className="flex flex-col gap-2 text-start">
      <div
        className={`flex h-10 w-full cursor-text items-center rounded-[10px] bg-[var(--gc-signin-field-fill)] text-[15px] leading-[22px] font-normal text-[var(--gc-signin-text-primary)] transition-[background-color,box-shadow] duration-75 ${
          reveal ? 'gap-2 ps-4 pe-2.5' : 'px-4'
        } ${
          error
            ? 'shadow-[inset_0_0_0_1px_var(--gc-signin-fill-danger)] focus-within:shadow-[var(--gc-signin-focus-shadow-danger)]'
            : 'focus-within:shadow-[var(--gc-signin-focus-shadow)] hover:not-focus-within:bg-[var(--gc-signin-field-hover)]'
        }`}
      >
        <input
          ref={inputRef}
          id={id}
          type={reveal?.visible ? 'text' : type}
          autoComplete={autoComplete}
          dir={type === 'email' ? 'ltr' : undefined}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : hint ? hintId : undefined}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-[15px] leading-[22px] font-normal text-[var(--gc-signin-text-primary)] outline-none placeholder:text-[var(--gc-signin-text-secondary)]"
        />

        {reveal && (
          <button
            type="button"
            aria-label={reveal.visible ? reveal.hideLabel : reveal.showLabel}
            aria-pressed={reveal.visible}
            onClick={reveal.onToggle}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-[var(--gc-signin-text-secondary)] transition-colors duration-75 outline-none hover:text-[var(--gc-signin-text-primary)] focus-visible:shadow-[var(--gc-signin-focus-shadow)]"
          >
            {reveal.visible ? <PasswordEyeOffIcon /> : <PasswordEyeIcon />}
          </button>
        )}
      </div>

      {error ? (
        <p
          id={errorId}
          className="m-0 flex items-start gap-1 text-[13px] leading-[1.375] font-normal text-pretty text-[var(--gc-signin-text-danger)]"
        >
          <AuthFieldErrorIcon className="mt-px shrink-0" />
          <span>{error}</span>
        </p>
      ) : hint ? (
        <p
          id={hintId}
          className="m-0 text-[13px] leading-[1.375] font-normal text-pretty text-[var(--gc-signin-text-secondary)]"
        >
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Standalone Registration page (`/sign-up`, aliased from `/register`) modeled 1:1 on
 * `gamecrafters-frontend/packages/ui/components/auth/SignUpScreen.tsx` & `SignUpCard.tsx`.
 */
export function SignUpPage() {
  const {language, t} = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const systemName = useSystemConfigStore((state) => state.systemName);
  const registerEnabled = useSystemConfigStore(
    (state) => state.registerEnabled,
  );
  const passwordRegisterEnabled = useSystemConfigStore(
    (state) => state.passwordRegisterEnabled,
  );
  const emailVerificationEnabled = useSystemConfigStore(
    (state) => state.emailVerificationEnabled,
  );
  const userAgreementEnabled = useSystemConfigStore(
    (state) => state.userAgreementEnabled,
  );
  const privacyPolicyEnabled = useSystemConfigStore(
    (state) => state.privacyPolicyEnabled,
  );
  const turnstileCheck = useSystemConfigStore((state) => state.turnstileCheck);

  const carried = readCarriedIdentifier(location.state);
  const carriedIsEmail = carried.includes('@');

  const usernameId = useId();
  const passwordId = useId();
  const confirmId = useId();
  const emailId = useId();
  const codeId = useId();
  const legalLineId = useId();

  const usernameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const confirmRef = useRef<HTMLInputElement | null>(null);

  const [username, setUsername] = useState(() =>
    carriedIsEmail ? '' : carried,
  );
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [email, setEmail] = useState(() => (carriedIsEmail ? carried : ''));
  const [verificationCode, setVerificationCode] = useState('');

  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileAttempt, setTurnstileAttempt] = useState(0);
  const [agreedToLegal, setAgreedToLegal] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [isSendingCode, setIsSendingCode] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const requiresLegalConsent = userAgreementEnabled || privacyPolicyEnabled;
  const uncheckedTurnstile = turnstileCheck && !turnstileToken;
  const redirectTarget = sanitizeRedirectPath(searchParams.get('redirect'));
  const signinHref =
    redirectTarget !== '/dashboard'
      ? `/signin?redirect=${encodeURIComponent(redirectTarget)}`
      : '/signin';

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const previousTitle = document.title;
    document.title =
      language === 'zh-CN'
        ? `创建账户 | ${systemName}`
        : `Create an account | ${systemName}`;
    return () => {
      document.title = previousTitle;
    };
  }, [language, systemName]);

  useEffect(() => {
    if (cooldownSeconds <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const handleSendVerificationCode = async () => {
    setBannerError(null);
    if (!email.trim()) {
      const msg = t('Please enter a valid email address');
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
    setIsSendingCode(true);
    try {
      await sendEmailVerificationCode({
        email,
        turnstileToken,
      });
      setCooldownSeconds(30);
      toast.success(t('Verification code sent! Please check your inbox.'));
    } catch (error) {
      setBannerError(
        getServerErrorMessage(error) || t('Failed to send verification code'),
      );
    } finally {
      setIsSendingCode(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setBannerError(null);

    const trimmedUsername = username.trim();
    if (!trimmedUsername || Array.from(trimmedUsername).length > 20) {
      const msg = t('Username must be 1 to 20 characters');
      setUsernameError(msg);
      usernameRef.current?.focus();
      return;
    }
    setUsernameError(null);

    const strength = evaluatePasswordStrength(password);
    if (!strength.meetsLengthPolicy) {
      const msg = t('Password must contain between 8 and 128 characters.');
      setPasswordError(msg);
      passwordRef.current?.focus();
      return;
    }
    setPasswordError(null);

    if (password !== confirmPassword) {
      const msg = t('Passwords do not match');
      setConfirmError(msg);
      confirmRef.current?.focus();
      return;
    }
    setConfirmError(null);

    if (
      emailVerificationEnabled &&
      (!email.trim() || !verificationCode.trim())
    ) {
      const msg = t(
        'Email verification is enabled, please enter email address and verification code',
      );
      setBannerError(msg);
      toast.error(msg);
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

    let affCode: string;
    try {
      affCode = window.localStorage.getItem('aff') ?? '';
    } catch {
      affCode = '';
    }

    setIsSubmitting(true);
    try {
      await registerWithPassword({
        username: trimmedUsername,
        password,
        email: emailVerificationEnabled ? email : undefined,
        verificationCode: emailVerificationEnabled
          ? verificationCode
          : undefined,
        affCode: affCode || undefined,
        turnstileToken,
      });
      toast.success(t('Registration successful! Please sign in.'));
      await navigate(signinHref, {
        replace: true,
        state: {identifier: trimmedUsername},
      });
    } catch (error) {
      setBannerError(getServerErrorMessage(error) || t('Registration failed'));
      setTurnstileToken('');
      setTurnstileAttempt((prev) => prev + 1);
    } finally {
      setIsSubmitting(false);
    }
  };

  const carriedBack = {
    identifier: username.trim() || email.trim(),
  };

  return (
    <AuthShell
      testId="signup-page"
      cardTestId="signup-card"
      legalLineId={legalLineId}
      title={t('Create account')}
    >
      <div className="flex flex-col gap-4 pb-2" data-step="details">
        {bannerError && !isSubmitting && (
          <div
            role="alert"
            className="relative box-border w-full rounded-[12px] bg-[var(--gc-signin-card-bg)] py-3.5 ps-11 pe-4 text-start text-[14px] leading-5 text-pretty text-[var(--gc-signin-text-primary)] shadow-[var(--gc-signin-banner-ring)]"
          >
            <AuthAlertErrorIcon className="absolute start-4 top-3.5 text-[var(--gc-signin-fill-danger)]" />
            {bannerError}
          </div>
        )}

        {!registerEnabled || !passwordRegisterEnabled ? (
          <div
            role="status"
            className="rounded-[12px] bg-[var(--gc-signin-field-fill)] px-4 py-3.5 text-center text-[13.5px] leading-relaxed text-[var(--gc-signin-text-secondary)]"
          >
            {!registerEnabled
              ? t('New user registration has been disabled by administrator')
              : t(
                  'Password registration has been disabled by administrator, please use third-party account verification',
                )}
          </div>
        ) : (
          <form
            onSubmit={(event) => void handleSubmit(event)}
            noValidate
            className="m-0 flex flex-col gap-3.5"
          >
            <SignUpFieldRow
              inputRef={usernameRef}
              id={usernameId}
              label={t('Username')}
              type="text"
              autoComplete="username"
              placeholder={t('Enter a username')}
              value={username}
              hint={t('1–20 letters, numbers, or underscores.')}
              error={usernameError}
              onChange={(val) => {
                setUsername(val);
                if (usernameError && val.trim().length > 0) {
                  setUsernameError(null);
                }
              }}
            />

            <SignUpFieldRow
              inputRef={passwordRef}
              id={passwordId}
              label={t('Password')}
              type="password"
              autoComplete="new-password"
              placeholder={t('Create a password')}
              value={password}
              hint={t('At least 8 characters.')}
              error={passwordError}
              onChange={(val) => {
                setPassword(val);
                if (passwordError && val.length >= 8) {
                  setPasswordError(null);
                }
              }}
              reveal={{
                visible: passwordVisible,
                onToggle: () => setPasswordVisible((v) => !v),
                showLabel: t('Show password'),
                hideLabel: t('Hide password'),
              }}
            />

            <SignUpFieldRow
              inputRef={confirmRef}
              id={confirmId}
              label={t('Confirm password')}
              type="password"
              autoComplete="new-password"
              placeholder={t('Enter the password again')}
              value={confirmPassword}
              error={confirmError}
              onChange={(val) => {
                setConfirmPassword(val);
                if (confirmError && val === password) {
                  setConfirmError(null);
                }
              }}
              reveal={{
                visible: confirmVisible,
                onToggle: () => setConfirmVisible((v) => !v),
                showLabel: t('Show password'),
                hideLabel: t('Hide password'),
              }}
            />

            {emailVerificationEnabled && (
              <>
                <div className="flex gap-2">
                  <div className="flex h-10 flex-1 cursor-text items-center rounded-[10px] bg-[var(--gc-signin-field-fill)] px-4 text-[15px] leading-[22px] text-[var(--gc-signin-text-primary)] transition-[background-color,box-shadow] duration-75 focus-within:shadow-[var(--gc-signin-focus-shadow)] hover:not-focus-within:bg-[var(--gc-signin-field-hover)]">
                    <input
                      id={emailId}
                      type="email"
                      autoComplete="email"
                      dir="ltr"
                      aria-label={t('Email')}
                      placeholder={t('Enter your email')}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-[15px] leading-[22px] text-[var(--gc-signin-text-primary)] outline-none placeholder:text-[var(--gc-signin-text-secondary)]"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={isSendingCode || cooldownSeconds > 0}
                    onClick={() => void handleSendVerificationCode()}
                    className="inline-flex min-h-10 shrink-0 cursor-pointer items-center justify-center rounded-[10px] border-0 bg-[var(--gc-signin-fill-secondary)] px-3.5 text-[13.5px] font-[435] text-[var(--gc-signin-text-primary)] transition-[background-color,opacity] duration-75 outline-none hover:enabled:bg-[var(--gc-signin-fill-secondary-hover)] disabled:opacity-50"
                  >
                    {cooldownSeconds > 0
                      ? `${cooldownSeconds}s`
                      : t('Send code')}
                  </button>
                </div>

                <div className="flex h-10 w-full cursor-text items-center rounded-[10px] bg-[var(--gc-signin-field-fill)] px-4 text-[15px] leading-[22px] text-[var(--gc-signin-text-primary)] transition-[background-color,box-shadow] duration-75 focus-within:shadow-[var(--gc-signin-focus-shadow)] hover:not-focus-within:bg-[var(--gc-signin-field-hover)]">
                  <input
                    id={codeId}
                    type="text"
                    autoComplete="one-time-code"
                    aria-label={t('Verification code')}
                    placeholder={t('Enter 6-character code')}
                    value={verificationCode}
                    onChange={(e) => setVerificationCode(e.target.value)}
                    className="h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-[15px] leading-[22px] text-[var(--gc-signin-text-primary)] outline-none placeholder:text-[var(--gc-signin-text-secondary)]"
                  />
                </div>
              </>
            )}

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
              data-testid="signup-submit"
              disabled={isSubmitting || uncheckedTurnstile}
              aria-busy={isSubmitting}
              aria-describedby={legalLineId}
              className="inline-flex min-h-10 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border-0 bg-[var(--gc-signin-fill-primary)] px-4 py-[9px] text-[15px] leading-[22px] font-[435] text-balance text-[var(--gc-signin-on-primary)] transition-[background-color,box-shadow,opacity] duration-75 outline-none select-none focus-visible:shadow-[var(--gc-signin-focus-shadow)] hover:enabled:bg-[var(--gc-signin-fill-primary-hover)] active:enabled:bg-[var(--gc-signin-fill-primary-pressed)] disabled:cursor-default aria-[busy=true]:opacity-75 [&:disabled:not([aria-busy=true])]:bg-[var(--gc-signin-fill-disabled)] [&:disabled:not([aria-busy=true])]:text-[var(--gc-signin-text-disabled)]"
            >
              {isSubmitting ? t('Creating account...') : t('Create account')}
            </button>
          </form>
        )}

        <p className="m-0 text-[13px] leading-5 text-[var(--gc-signin-text-secondary)]">
          {t('Already have an account?')}{' '}
          <Link
            to={signinHref}
            state={carriedBack}
            className="gc-ui-signin-link"
          >
            {t('Sign in')}
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}
