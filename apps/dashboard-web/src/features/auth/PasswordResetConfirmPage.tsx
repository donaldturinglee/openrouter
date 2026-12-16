import {
  Alert,
  Button,
  Code,
  FormControl,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState} from 'react';
import {Link, useSearchParams} from 'react-router';

import {AuthShell} from '@/features/auth/AuthShell';
import {confirmPasswordReset} from '@/features/auth/api';
import {useTranslation} from '@/stores/locale';
import {handleServerError} from '@/utilities/error';

/** Landing page for password-reset emails (`/user/reset` and `/reset` alias). */
export function PasswordResetConfirmPage() {
  const {t} = useTranslation();
  const [searchParams] = useSearchParams();

  const email = searchParams.get('email') ?? '';
  const token = searchParams.get('token') ?? '';

  const [generatedPassword, setGeneratedPassword] = useState<string | null>(
    null,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleConfirmReset = async () => {
    if (!email.trim() || !token.trim()) {
      toast.error(t('Password reset link is invalid or has expired'));
      return;
    }

    setIsSubmitting(true);
    try {
      const nextPassword = await confirmPasswordReset({email, token});
      setGeneratedPassword(nextPassword);
      try {
        await navigator.clipboard?.writeText(nextPassword);
        toast.success(t('New password copied to clipboard'));
      } catch {
        toast.success(t('Password reset completed'));
      }
    } catch (error) {
      handleServerError(error, t('Failed to reset password'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopy = async () => {
    if (!generatedPassword) {
      return;
    }
    try {
      await navigator.clipboard?.writeText(generatedPassword);
      toast.success(t('Copied to clipboard'));
    } catch {
      toast.error(t('Failed to copy password'));
    }
  };

  return (
    <AuthShell
      title={t('Confirm password reset')}
      subtitle={t('Generate a temporary password and sign in to change it')}
      footer={
        <Text size="small" className="text-ink-muted">
          <Link to="/signin" className="gc-ui-signin-link">
            {t('Back to Sign in')}
          </Link>
        </Text>
      }
    >
      {!email || !token ? (
        <Alert variant="danger">
          {t('Password reset link is invalid or has expired')}
        </Alert>
      ) : generatedPassword ? (
        <div className="space-y-4">
          <Alert variant="success">
            {t(
              'Your password has been reset. Save this generated password immediately and update it after signing in.',
            )}
          </Alert>

          <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-canvas px-3 py-2.5">
            <Code data-testid="generated-reset-password">
              {generatedPassword}
            </Code>
            <Button type="button" size="small" onClick={handleCopy}>
              {t('Copy')}
            </Button>
          </div>

          <Link to="/signin" className="gc-auth-btn-primary">
            {t('Proceed to Sign in')}
          </Link>
        </div>
      ) : (
        <div className="space-y-4">
          <FormControl id="reset-email">
            <FormControl.Label>{t('Email')}</FormControl.Label>
            <TextInput id="reset-email" value={email} readOnly block />
          </FormControl>

          <button
            type="button"
            className="gc-auth-btn-primary"
            aria-busy={isSubmitting}
            disabled={isSubmitting}
            onClick={handleConfirmReset}
          >
            {isSubmitting
              ? t('Resetting password...')
              : t('Confirm password reset')}
          </button>
        </div>
      )}
    </AuthShell>
  );
}
