import {
  Alert,
  Button,
  FormControl,
  PasswordInput,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useEffect, useState, type FormEvent} from 'react';
import {Link, useNavigate} from 'react-router';

import {AuthShell, LegalConsentField} from '@/features/auth/AuthShell';
import {TurnstileWidget} from '@/features/auth/TurnstileWidget';
import {
  registerWithPassword,
  sendEmailVerificationCode,
} from '@/features/auth/api';
import {PasswordStrength} from '@/features/setup/PasswordStrength';
import {evaluatePasswordStrength} from '@/features/setup/passwordPolicy';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {handleServerError} from '@/utilities/error';

/** Registration page (`/sign-up`, aliased from `/register`). */
export function SignUpPage() {
  const {t} = useTranslation();
  const navigate = useNavigate();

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

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [email, setEmail] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [agreedToLegal, setAgreedToLegal] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [isSendingCode, setIsSendingCode] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const requiresLegalConsent = userAgreementEnabled || privacyPolicyEnabled;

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
    if (!email.trim()) {
      toast.error(t('Please enter a valid email address'));
      return;
    }
    if (turnstileCheck && !turnstileToken) {
      toast.error(t('Turnstile token is empty'));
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
      handleServerError(error, t('Failed to send verification code'));
    } finally {
      setIsSendingCode(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedUsername = username.trim();
    if (!trimmedUsername || Array.from(trimmedUsername).length > 20) {
      toast.error(t('Username must be 1 to 20 characters'));
      return;
    }

    const strength = evaluatePasswordStrength(password);
    if (!strength.meetsLengthPolicy) {
      toast.error(t('Password must contain between 8 and 128 characters.'));
      return;
    }
    if (password !== confirmPassword) {
      toast.error(t('Passwords do not match'));
      return;
    }
    if (
      emailVerificationEnabled &&
      (!email.trim() || !verificationCode.trim())
    ) {
      toast.error(
        t(
          'Email verification is enabled, please enter email address and verification code',
        ),
      );
      return;
    }
    if (requiresLegalConsent && !agreedToLegal) {
      toast.error(t('Please accept the terms before continuing'));
      return;
    }
    if (turnstileCheck && !turnstileToken) {
      toast.error(t('Turnstile token is empty'));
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
      await navigate('/sign-in', {replace: true});
    } catch (error) {
      handleServerError(error, t('Registration failed'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AuthShell
      title={t('Create account')}
      subtitle={t('Register a new account to start using the platform')}
      footer={
        <Text size="small" className="text-ink-muted">
          {t('Already have an account?')}{' '}
          <Link to="/sign-in" className="font-medium text-accent underline">
            {t('Sign in')}
          </Link>
        </Text>
      }
    >
      {!registerEnabled || !passwordRegisterEnabled ? (
        <Alert variant="warning">
          {!registerEnabled
            ? t('New user registration has been disabled by administrator')
            : t(
                'Password registration has been disabled by administrator, please use third-party account verification',
              )}
        </Alert>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <FormControl id="signup-username" required>
            <FormControl.Label>{t('Username')}</FormControl.Label>
            <TextInput
              id="signup-username"
              autoComplete="username"
              placeholder={t('Choose a username (max 20 chars)')}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              block
            />
          </FormControl>

          <div>
            <FormControl id="signup-password" required>
              <FormControl.Label>{t('Password')}</FormControl.Label>
              <PasswordInput
                id="signup-password"
                autoComplete="new-password"
                aria-describedby="signup-password-strength"
                placeholder={t('Set a secure password (min. 8 characters)')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                block
              />
            </FormControl>
            <PasswordStrength id="signup-password-strength" value={password} />
          </div>

          <FormControl id="signup-confirm-password" required>
            <FormControl.Label>{t('Confirm password')}</FormControl.Label>
            <PasswordInput
              id="signup-confirm-password"
              autoComplete="new-password"
              placeholder={t('Repeat your password')}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              block
            />
          </FormControl>

          {emailVerificationEnabled && (
            <>
              <FormControl id="signup-email" required>
                <FormControl.Label>{t('Email')}</FormControl.Label>
                <div className="flex gap-2">
                  <TextInput
                    id="signup-email"
                    type="email"
                    autoComplete="email"
                    placeholder="name@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    block
                  />
                  <Button
                    type="button"
                    variant="default"
                    disabled={isSendingCode || cooldownSeconds > 0}
                    onClick={handleSendVerificationCode}
                  >
                    {cooldownSeconds > 0
                      ? `${cooldownSeconds}s`
                      : t('Send code')}
                  </Button>
                </div>
              </FormControl>

              <FormControl id="signup-code" required>
                <FormControl.Label>{t('Verification code')}</FormControl.Label>
                <TextInput
                  id="signup-code"
                  autoComplete="one-time-code"
                  placeholder={t('Enter 6-character code')}
                  value={verificationCode}
                  onChange={(e) => setVerificationCode(e.target.value)}
                  block
                />
              </FormControl>
            </>
          )}

          <TurnstileWidget onTokenChange={setTurnstileToken} />

          <LegalConsentField
            checked={agreedToLegal}
            onChange={setAgreedToLegal}
          />

          <Button type="submit" variant="primary" block disabled={isSubmitting}>
            {isSubmitting ? t('Creating account...') : t('Sign up')}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
