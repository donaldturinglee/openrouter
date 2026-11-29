import {
  ArrowLeftRegular,
  ArrowRightRegular,
  CheckmarkCircleRegular,
  DatabaseRegular,
  GlobeRegular,
  HomeRegular,
  SparkleRegular,
} from '@gamecrafters/base-ui-icons';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  FormControl,
  Heading,
  PasswordInput,
  RadioCard,
  RadioGroup,
  Separator,
  Spinner,
  Steps,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useEffect, useState} from 'react';
import {useNavigate} from 'react-router';
import useSWR from 'swr';

import {LanguageSwitcher} from '@/components/layout/LanguageSwitcher';
import {PasswordStrength} from '@/features/setup/PasswordStrength';
import {
  buildSetupPayload,
  fetchSetupStatus,
  markSetupVerifiedComplete,
  postSetupInitialization,
} from '@/features/setup/api';
import {
  evaluatePasswordStrength,
  getUtf8ByteLength,
} from '@/features/setup/passwordPolicy';
import type {SetupFormValues, SetupUsageMode} from '@/features/setup/types';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {handleServerError, requireServerSuccess} from '@/utilities/error';
import {fetchPublicStatus} from '@/utilities/http';

const STEP_META = [
  {
    titleKey: 'Database check',
    descKey: 'Verify your database connection',
  },
  {
    titleKey: 'Administrator account',
    descKey: 'Create credentials for the root user',
  },
  {
    titleKey: 'Usage mode',
    descKey: 'Choose how the platform will operate',
  },
  {
    titleKey: 'Review & initialize',
    descKey: 'Confirm settings and finish setup',
  },
] as const;

/**
 * 4-step first-run system initialization wizard (`/setup`).
 * Refuses access and redirects to `/` once `status === true`.
 */
export function SetupWizard() {
  const {t} = useTranslation();
  const navigate = useNavigate();
  const systemName = useSystemConfigStore((state) => state.systemName);
  const logo = useSystemConfigStore((state) => state.logo);

  const [currentStep, setCurrentStep] = useState(0);
  const [formValues, setFormValues] = useState<SetupFormValues>({
    username: '',
    password: '',
    confirmPassword: '',
    usageMode: 'external',
  });
  const [fieldErrors, setFieldErrors] = useState<{
    username?: string;
    password?: string;
    confirmPassword?: string;
  }>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const {
    data: setupStatus,
    error: statusError,
    isLoading,
    mutate: reloadStatus,
  } = useSWR(
    'setup-status',
    async () => {
      const envelope = requireServerSuccess(await fetchSetupStatus());
      if (!envelope.data) {
        throw new Error(t('We could not load the setup status.'));
      }
      return envelope.data;
    },
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
    },
  );

  // Refuse visiting /setup once the system is already initialized.
  useEffect(() => {
    if (setupStatus?.status === true) {
      markSetupVerifiedComplete(true);
      void navigate('/', {replace: true});
    }
  }, [navigate, setupStatus?.status]);

  const rootInitialized = Boolean(setupStatus?.root_init);

  const validateAdminStep = (): boolean => {
    if (rootInitialized) {
      setFieldErrors({});
      return true;
    }

    const trimmedUsername = formValues.username.trim();
    if (trimmedUsername === '') {
      const msg = t('Please enter an administrator username');
      setFieldErrors({username: msg});
      toast.error(msg);
      return false;
    }

    if (getUtf8ByteLength(formValues.username) > 12) {
      const msg = t('Username must be {{max}} characters or fewer', {max: 12});
      setFieldErrors({username: msg});
      toast.error(msg);
      return false;
    }

    const strength = evaluatePasswordStrength(formValues.password);
    if (!strength.meetsLengthPolicy) {
      const msg = t('Password must contain between 8 and 128 characters.');
      setFieldErrors({password: msg});
      toast.error(msg);
      return false;
    }

    if (formValues.password !== formValues.confirmPassword) {
      const msg = t('Passwords do not match');
      setFieldErrors({confirmPassword: msg});
      toast.error(msg);
      return false;
    }

    setFieldErrors({});
    return true;
  };

  const handleNext = () => {
    if (currentStep === 1 && !validateAdminStep()) {
      return;
    }
    setCurrentStep((prev) => Math.min(STEP_META.length - 1, prev + 1));
  };

  const handleBack = () => {
    setCurrentStep((prev) => Math.max(0, prev - 1));
  };

  const handleSubmit = async () => {
    if (!validateAdminStep()) {
      setCurrentStep(1);
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = buildSetupPayload(formValues, rootInitialized);
      await postSetupInitialization(payload);
      markSetupVerifiedComplete(true);
      toast.success(t('System initialized successfully! Redirecting…'));
      void fetchPublicStatus().catch(() => {
        // Non-blocking status refresh.
      });
      await navigate('/', {replace: true});
    } catch (error) {
      handleServerError(error, t('Failed to initialize system'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const dbType = setupStatus?.database_type || 'postgres';
  const dbLabel = dbType === 'postgres' ? 'PostgreSQL' : dbType || t('Unknown');

  const usageModeSummaryLabel =
    formValues.usageMode === 'self'
      ? t('Personal use mode')
      : formValues.usageMode === 'demo'
        ? t('Demo site mode')
        : t('External operations mode');

  return (
    <div className="relative min-h-dvh bg-canvas py-10 text-ink">
      <div className="absolute top-4 right-4 sm:top-6 sm:right-6">
        <LanguageSwitcher />
      </div>

      <div className="mx-auto max-w-4xl space-y-6 px-4 sm:px-6">
        <div className="flex flex-col items-center text-center">
          {logo ? (
            <img
              src={logo}
              alt={systemName}
              className="mb-3 size-12 rounded-full object-contain"
            />
          ) : (
            <span className="mb-3 flex size-12 items-center justify-center rounded-full bg-brand text-on-brand">
              <SparkleRegular size={24} />
            </span>
          )}
          <Heading as="h1" size="large">
            {t('Initialize')} {systemName}
          </Heading>
          <Text as="p" size="medium" className="mt-1 block text-ink-muted">
            {t(
              'Follow the guided steps to prepare your workspace before the first login.',
            )}
          </Text>
        </div>

        <Card padding="normal">
          <div className="space-y-6">
            <div>
              <Heading as="h2" size="medium">
                {t('System setup wizard')}
              </Heading>
              <Text as="p" size="small" className="mt-1 block text-ink-muted">
                {t('Complete these steps to finish the initial installation.')}
              </Text>
            </div>

            <Steps currentStep={currentStep} orientation="horizontal">
              {STEP_META.map((step, index) => (
                <Steps.Item
                  key={step.titleKey}
                  status={
                    index < currentStep
                      ? 'complete'
                      : index === currentStep
                        ? 'current'
                        : 'incomplete'
                  }
                >
                  <Steps.Indicator />
                  <Steps.Body>
                    <Steps.Title>{t(step.titleKey)}</Steps.Title>
                    <Steps.Description>{t(step.descKey)}</Steps.Description>
                  </Steps.Body>
                </Steps.Item>
              ))}
            </Steps>

            <Separator />

            {isLoading && (
              <div className="flex flex-col items-center justify-center gap-3 py-12">
                <Spinner />
                <Text size="small" className="text-ink-muted">
                  {t('Loading setup status…')}
                </Text>
              </div>
            )}

            {!isLoading && statusError && (
              <EmptyState
                title={t('We could not load the setup status.')}
                actions={
                  <Button variant="primary" onClick={() => void reloadStatus()}>
                    {t('Retry')}
                  </Button>
                }
              />
            )}

            {!isLoading && !statusError && setupStatus?.status === false && (
              <form
                className="space-y-6"
                onSubmit={(event) => {
                  event.preventDefault();
                }}
              >
                {/* Step 0: Database Check */}
                {currentStep === 0 && (
                  <div className="space-y-4">
                    <Card padding="normal">
                      <div className="flex items-center justify-between gap-4">
                        <div className="space-y-1">
                          <Text size="small" className="block text-ink-muted">
                            {t('Detected database')}
                          </Text>
                          <Heading as="h3" size="small">
                            {dbLabel}
                          </Heading>
                          <Text
                            as="p"
                            size="small"
                            className="block text-ink-muted"
                          >
                            {t(
                              'PostgreSQL offers advanced reliability and data integrity for production workloads.',
                            )}
                          </Text>
                        </div>
                        <Badge
                          variant="success"
                          leadingVisual={DatabaseRegular}
                        >
                          {dbLabel}
                        </Badge>
                      </div>
                    </Card>

                    <Alert variant="default">
                      <Text weight="semibold" className="block">
                        {t('PostgreSQL detected')}
                      </Text>
                      <Text size="small" className="mt-1 block text-ink-muted">
                        {t(
                          'PostgreSQL offers strong reliability guarantees. Double check your maintenance window and retention policies before going live.',
                        )}
                      </Text>
                    </Alert>
                  </div>
                )}

                {/* Step 1: Administrator Account */}
                {currentStep === 1 &&
                  (rootInitialized ? (
                    <Alert variant="success">
                      {t(
                        'The administrator account is already initialized. You can keep your existing credentials and continue to the next step.',
                      )}
                    </Alert>
                  ) : (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <FormControl id="setup-username" required>
                        <FormControl.Label>
                          {t('Administrator username')}
                        </FormControl.Label>
                        <TextInput
                          id="setup-username"
                          autoComplete="username"
                          placeholder={t('Choose a username')}
                          value={formValues.username}
                          validationStatus={
                            fieldErrors.username ? 'error' : undefined
                          }
                          onChange={(e) => {
                            setFormValues((prev) => ({
                              ...prev,
                              username: e.target.value,
                            }));
                            setFieldErrors((prev) => ({
                              ...prev,
                              username: undefined,
                            }));
                          }}
                          block
                        />
                        <FormControl.Caption>
                          {t('Maximum 12 UTF-8 bytes')} (
                          {getUtf8ByteLength(formValues.username)}/12)
                        </FormControl.Caption>
                        {fieldErrors.username && (
                          <FormControl.Validation variant="error">
                            {fieldErrors.username}
                          </FormControl.Validation>
                        )}
                      </FormControl>

                      <div>
                        <FormControl id="setup-password" required>
                          <FormControl.Label>{t('Password')}</FormControl.Label>
                          <PasswordInput
                            id="setup-password"
                            autoComplete="new-password"
                            placeholder={t(
                              'Set a secure password (min. 8 characters)',
                            )}
                            aria-describedby="setup-admin-password-strength"
                            value={formValues.password}
                            validationStatus={
                              fieldErrors.password ? 'error' : undefined
                            }
                            onChange={(e) => {
                              setFormValues((prev) => ({
                                ...prev,
                                password: e.target.value,
                              }));
                              setFieldErrors((prev) => ({
                                ...prev,
                                password: undefined,
                              }));
                            }}
                            block
                          />
                          {fieldErrors.password && (
                            <FormControl.Validation variant="error">
                              {fieldErrors.password}
                            </FormControl.Validation>
                          )}
                        </FormControl>
                        <PasswordStrength
                          id="setup-admin-password-strength"
                          value={formValues.password}
                        />
                      </div>

                      <div className="sm:col-span-2">
                        <FormControl id="setup-confirm-password" required>
                          <FormControl.Label>
                            {t('Confirm password')}
                          </FormControl.Label>
                          <PasswordInput
                            id="setup-confirm-password"
                            autoComplete="new-password"
                            placeholder={t('Repeat the administrator password')}
                            value={formValues.confirmPassword}
                            validationStatus={
                              fieldErrors.confirmPassword ? 'error' : undefined
                            }
                            onChange={(e) => {
                              setFormValues((prev) => ({
                                ...prev,
                                confirmPassword: e.target.value,
                              }));
                              setFieldErrors((prev) => ({
                                ...prev,
                                confirmPassword: undefined,
                              }));
                            }}
                            block
                          />
                          {formValues.confirmPassword.length > 0 &&
                            !fieldErrors.confirmPassword && (
                              <FormControl.Caption>
                                {formValues.password ===
                                formValues.confirmPassword
                                  ? t('Passwords match')
                                  : t('Passwords do not match')}
                              </FormControl.Caption>
                            )}
                          {fieldErrors.confirmPassword && (
                            <FormControl.Validation variant="error">
                              {fieldErrors.confirmPassword}
                            </FormControl.Validation>
                          )}
                        </FormControl>
                      </div>
                    </div>
                  ))}

                {/* Step 2: Usage Mode (3-mode RadioGroup -> SelfUseModeEnabled / DemoSiteEnabled) */}
                {currentStep === 2 && (
                  <RadioGroup
                    name="setup-usage-mode"
                    onChange={(selected) =>
                      setFormValues((prev) => ({
                        ...prev,
                        usageMode: selected as SetupUsageMode,
                      }))
                    }
                  >
                    <RadioGroup.Label>
                      {t('How will you use the platform?')}
                    </RadioGroup.Label>
                    <div className="mt-3 grid gap-3 sm:grid-cols-3">
                      <RadioCard
                        value="external"
                        checked={formValues.usageMode === 'external'}
                      >
                        <RadioCard.LeadingVisual>
                          <GlobeRegular size={20} />
                        </RadioCard.LeadingVisual>
                        <RadioCard.Label>
                          {t('External operations')}
                        </RadioCard.Label>
                        <RadioCard.Description>
                          {t(
                            'Serve multiple users or teams with billing and quota control.',
                          )}
                        </RadioCard.Description>
                      </RadioCard>

                      <RadioCard
                        value="self"
                        checked={formValues.usageMode === 'self'}
                      >
                        <RadioCard.LeadingVisual>
                          <HomeRegular size={20} />
                        </RadioCard.LeadingVisual>
                        <RadioCard.Label>{t('Personal use')}</RadioCard.Label>
                        <RadioCard.Description>
                          {t(
                            'Best for single-tenant deployments. Pricing and billing options stay hidden.',
                          )}
                        </RadioCard.Description>
                      </RadioCard>

                      <RadioCard
                        value="demo"
                        checked={formValues.usageMode === 'demo'}
                      >
                        <RadioCard.LeadingVisual>
                          <SparkleRegular size={20} />
                        </RadioCard.LeadingVisual>
                        <RadioCard.Label>{t('Demo site')}</RadioCard.Label>
                        <RadioCard.Description>
                          {t(
                            'Showcase core capabilities with demo credentials and limited access.',
                          )}
                        </RadioCard.Description>
                      </RadioCard>
                    </div>
                  </RadioGroup>
                )}

                {/* Step 3: Review & Initialize */}
                {currentStep === 3 && (
                  <div className="space-y-4">
                    <div className="flex flex-col items-center text-center">
                      <span className="mb-2 flex size-12 items-center justify-center rounded-full bg-success-muted text-success">
                        <CheckmarkCircleRegular size={26} />
                      </span>
                      <Heading as="h3" size="small">
                        {t('Ready to initialize')}
                      </Heading>
                      <Text
                        as="p"
                        size="small"
                        className="mt-1 block text-ink-muted"
                      >
                        {t(
                          'Double check the configuration below. Your system will be locked until initialization is complete.',
                        )}
                      </Text>
                    </div>

                    <Card padding="normal">
                      <dl className="space-y-3 text-sm">
                        <div className="flex items-center justify-between">
                          <dt className="font-medium text-ink-muted">
                            {t('Database')}
                          </dt>
                          <dd>
                            <Badge variant="success">{dbLabel}</Badge>
                          </dd>
                        </div>
                        <Separator />
                        <div className="flex items-center justify-between">
                          <dt className="font-medium text-ink-muted">
                            {t('Administrator account')}
                          </dt>
                          <dd className="font-semibold">
                            {rootInitialized
                              ? t('Existing account will be reused')
                              : formValues.username || t('Not set yet')}
                          </dd>
                        </div>
                        <Separator />
                        <div className="flex items-center justify-between">
                          <dt className="font-medium text-ink-muted">
                            {t('Usage mode')}
                          </dt>
                          <dd className="font-semibold">
                            {usageModeSummaryLabel}
                          </dd>
                        </div>
                      </dl>
                    </Card>
                  </div>
                )}

                <Separator />

                <div className="flex items-center justify-end gap-3">
                  {currentStep > 0 && (
                    <Button
                      variant="default"
                      leadingVisual={ArrowLeftRegular}
                      onClick={handleBack}
                      disabled={isSubmitting}
                    >
                      {t('Back')}
                    </Button>
                  )}

                  {currentStep < STEP_META.length - 1 ? (
                    <Button
                      variant="primary"
                      trailingVisual={ArrowRightRegular}
                      onClick={handleNext}
                    >
                      {t('Next')}
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      leadingVisual={CheckmarkCircleRegular}
                      loading={isSubmitting}
                      disabled={isSubmitting}
                      onClick={() => void handleSubmit()}
                    >
                      {isSubmitting
                        ? t('Initializing…')
                        : t('Initialize system')}
                    </Button>
                  )}
                </div>
              </form>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
