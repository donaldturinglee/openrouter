import {
  Alert,
  Button,
  FormControl,
  PasswordInput,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import {Link, useNavigate, useSearchParams} from 'react-router';

import {AuthShell, LegalConsentField} from '@/features/auth/AuthShell';
import {TurnstileWidget} from '@/features/auth/TurnstileWidget';
import {loginWithPassword} from '@/features/auth/api';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {sanitizeRedirectPath} from '@/utilities/authSession';
import {handleServerError} from '@/utilities/error';

/** Sign-in page (`/sign-in`) supporting username/email + password, optional transport encryption, and Turnstile. */
export function SignInPage() {
  const {t} = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const passwordLoginEnabled = useSystemConfigStore(
    (state) => state.passwordLoginEnabled,
  );
  const registerEnabled = useSystemConfigStore(
    (state) => state.registerEnabled,
  );
  const selfUseModeEnabled = useSystemConfigStore(
    (state) => state.selfUseModeEnabled,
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
  const [turnstileToken, setTurnstileToken] = useState('');
  const [agreedToLegal, setAgreedToLegal] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const requiresLegalConsent = userAgreementEnabled || privacyPolicyEnabled;
  const redirectTarget = sanitizeRedirectPath(searchParams.get('redirect'));

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) {
      toast.error(t('Please enter your username and password'));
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

    setIsSubmitting(true);
    try {
      const outcome = await loginWithPassword({
        username,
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
      handleServerError(error, t('Sign in failed'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AuthShell
      title={t('Sign in')}
      subtitle={t('Enter your credentials to access the console')}
      footer={
        !selfUseModeEnabled && registerEnabled ? (
          <Text size="small" className="text-ink-muted">
            {t("Don't have an account?")}{' '}
            <Link to="/sign-up" className="font-medium text-accent underline">
              {t('Sign up')}
            </Link>
          </Text>
        ) : undefined
      }
    >
      {!passwordLoginEnabled ? (
        <Alert variant="warning">
          {t('Password login has been disabled by administrator')}
        </Alert>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <FormControl id="signin-username" required>
            <FormControl.Label>{t('Username or Email')}</FormControl.Label>
            <TextInput
              id="signin-username"
              autoComplete="username"
              placeholder={t('Enter username or email')}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              block
            />
          </FormControl>

          <FormControl id="signin-password" required>
            <div className="flex items-center justify-between">
              <FormControl.Label>{t('Password')}</FormControl.Label>
              <Link
                to="/forgot-password"
                className="text-xs font-medium text-accent hover:underline"
              >
                {t('Forgot password?')}
              </Link>
            </div>
            <PasswordInput
              id="signin-password"
              autoComplete="current-password"
              placeholder={t('Enter password')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              block
            />
          </FormControl>

          <TurnstileWidget onTokenChange={setTurnstileToken} />

          <LegalConsentField
            checked={agreedToLegal}
            onChange={setAgreedToLegal}
          />

          <Button type="submit" variant="primary" block disabled={isSubmitting}>
            {isSubmitting ? t('Signing in...') : t('Sign in')}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
