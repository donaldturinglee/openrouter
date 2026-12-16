import {
  Alert,
  FormControl,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useEffect, useState, type FormEvent} from 'react';
import {Link} from 'react-router';

import {AuthShell} from '@/features/auth/AuthShell';
import {TurnstileWidget} from '@/features/auth/TurnstileWidget';
import {sendPasswordResetEmail} from '@/features/auth/api';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {handleServerError} from '@/utilities/error';

/** Forgot-password request page (`/forgot-password`). */
export function ForgotPasswordPage() {
  const {t} = useTranslation();
  const turnstileCheck = useSystemConfigStore((state) => state.turnstileCheck);

  const [email, setEmail] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [sentOnce, setSentOnce] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (cooldownSeconds <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim()) {
      toast.error(t('Please enter a valid email address'));
      return;
    }
    if (turnstileCheck && !turnstileToken) {
      toast.error(t('Turnstile token is empty'));
      return;
    }

    setIsSubmitting(true);
    try {
      await sendPasswordResetEmail({
        email,
        turnstileToken,
      });
      setSentOnce(true);
      setCooldownSeconds(30);
      toast.success(
        t('If an account matches that email, a password reset link was sent.'),
      );
    } catch (error) {
      handleServerError(error, t('Failed to request password reset'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AuthShell
      title={t('Reset password')}
      subtitle={t('Enter your bound email address to receive a reset link')}
      footer={
        <Text size="small" className="text-ink-muted">
          <Link to="/signin" className="gc-ui-signin-link">
            {t('Back to Sign in')}
          </Link>
        </Text>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {sentOnce && (
          <Alert variant="success">
            {t(
              'If an account matches that email, a password reset link was sent.',
            )}
          </Alert>
        )}

        <FormControl id="forgot-email" required>
          <FormControl.Label>{t('Email')}</FormControl.Label>
          <TextInput
            id="forgot-email"
            type="email"
            autoComplete="email"
            placeholder="name@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            block
          />
        </FormControl>

        <TurnstileWidget onTokenChange={setTurnstileToken} />

        <button
          type="submit"
          className="gc-auth-btn-primary"
          aria-busy={isSubmitting}
          disabled={isSubmitting || cooldownSeconds > 0}
        >
          {cooldownSeconds > 0
            ? `${t('Send reset link')} (${cooldownSeconds}s)`
            : t('Send reset link')}
        </button>
      </form>
    </AuthShell>
  );
}
