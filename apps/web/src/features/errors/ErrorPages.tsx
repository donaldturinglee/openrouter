import {
  CloudOffRegular,
  DocumentQuestionMarkRegular,
  ErrorCircleRegular,
  LockClosedRegular,
  ShieldLockRegular,
} from '@gamecrafters/base-ui-icons';
import {Button, EmptyState, Heading, Text} from '@gamecrafters/base-ui/react';
import {useEffect, type ComponentType, type ReactNode} from 'react';
import {
  useInRouterContext,
  useNavigate,
  useParams,
  useRouteError,
} from 'react-router';

import {AppLink} from '@/components/layout/AppLink';
import {useTranslation} from '@/stores/locale';
import {getServerErrorStatus} from '@/utilities/error';

interface ErrorViewShellProps {
  code?: number | string;
  title: string;
  descriptionLines: readonly string[];
  icon: ComponentType<{size?: number; className?: string}>;
  actions?: ReactNode;
  embedded?: boolean;
}

function ErrorViewShell(props: ErrorViewShellProps) {
  const Icon = props.icon;
  return (
    <div
      className={
        props.embedded
          ? 'flex min-h-[60vh] w-full flex-col items-center justify-center p-6 text-center'
          : 'flex min-h-dvh w-full flex-col items-center justify-center bg-surface p-6 text-center text-ink'
      }
    >
      {props.code !== undefined && (
        <Heading
          as="h1"
          size="large"
          className="mb-2 text-6xl font-bold tracking-tight sm:text-7xl"
        >
          {props.code}
        </Heading>
      )}
      <EmptyState
        icon={<Icon size={36} />}
        title={props.title}
        description={
          <span className="block space-y-1">
            {props.descriptionLines.map((line) => (
              <Text key={line} as="span" size="medium" className="block">
                {line}
              </Text>
            ))}
          </span>
        }
        actions={props.actions}
      />
    </div>
  );
}

function StandardErrorActions() {
  const {t} = useTranslation();
  const inRouter = useInRouterContext();
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const navigate = inRouter ? useNavigate() : undefined;

  const handleGoBack = () => {
    if (navigate) {
      void navigate(-1);
    } else if (typeof window !== 'undefined') {
      window.history.back();
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-center gap-3">
      <Button variant="default" onClick={handleGoBack}>
        {t('Go Back')}
      </Button>
      <Button as={AppLink} to="/" variant="primary">
        {t('Back to Home')}
      </Button>
    </div>
  );
}

/** 401 Unauthorized page (`/401` and `/errors/unauthorized`). */
export function UnauthorizedErrorPage(props: {embedded?: boolean} = {}) {
  const {t} = useTranslation();
  return (
    <ErrorViewShell
      code={401}
      icon={LockClosedRegular}
      title={t('Unauthorized Access')}
      descriptionLines={[
        t('Please log in with the appropriate credentials'),
        t('to access this resource.'),
      ]}
      actions={<StandardErrorActions />}
      embedded={props.embedded}
    />
  );
}

/** 403 Forbidden page (`/403` and `/errors/forbidden`). */
export function ForbiddenErrorPage(props: {embedded?: boolean} = {}) {
  const {t} = useTranslation();
  return (
    <ErrorViewShell
      code={403}
      icon={ShieldLockRegular}
      title={t('Access Forbidden')}
      descriptionLines={[
        t("You don't have necessary permission"),
        t('to view this resource.'),
      ]}
      actions={<StandardErrorActions />}
      embedded={props.embedded}
    />
  );
}

/** 404 Not Found page (`/404`, `/errors/not-found`, and unmatched routes). */
export function NotFoundErrorPage(props: {embedded?: boolean} = {}) {
  const {t} = useTranslation();
  return (
    <ErrorViewShell
      code={404}
      icon={DocumentQuestionMarkRegular}
      title={t('Oops! Page Not Found!')}
      descriptionLines={[
        t("It seems like the page you're looking for"),
        t('does not exist or might have been removed.'),
      ]}
      actions={<StandardErrorActions />}
      embedded={props.embedded}
    />
  );
}

function isStaleChunkError(error: unknown): error is Error {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === 'ChunkLoadError' ||
    /^Loading (CSS )?chunk .+ failed\./.test(error.message) ||
    error.message.includes('Failed to fetch dynamically imported module')
  );
}

/** 500 Internal Server Error & route error boundary (`/500` and `/errors/internal-server-error`). */
export function InternalServerErrorPage(
  props: {embedded?: boolean; error?: unknown} = {},
) {
  const {t} = useTranslation();
  const inRouter = useInRouterContext();
  let routeError: unknown;
  if (inRouter && props.error === undefined) {
    try {
      // eslint-disable-next-line react-hooks/rules-of-hooks
      routeError = useRouteError();
    } catch {
      routeError = undefined;
    }
  }
  const activeError = props.error ?? routeError;

  useEffect(() => {
    if (!isStaleChunkError(activeError) || typeof window === 'undefined') {
      return;
    }
    const reloadKey = `router_chunk_reload:${activeError.message}`;
    try {
      if (!sessionStorage.getItem(reloadKey)) {
        sessionStorage.setItem(reloadKey, '1');
        window.location.reload();
      }
    } catch {
      // Ignore blocked sessionStorage to avoid infinite reload loops.
    }
  }, [activeError]);

  const status = getServerErrorStatus(activeError);
  const displayCode = status ?? 500;
  const isRateLimited = status === 429;

  return (
    <ErrorViewShell
      code={displayCode}
      icon={ErrorCircleRegular}
      title={
        isRateLimited
          ? t('Too many requests')
          : `${t('Oops! Something went wrong')}`
      }
      descriptionLines={[
        t('We apologize for the inconvenience.'),
        isRateLimited
          ? t('Please wait a moment before trying again.')
          : t('Please try again later.'),
      ]}
      actions={
        <div className="flex flex-wrap items-center justify-center gap-3">
          <StandardErrorActions />
          <Button
            as="a"
            href="https://github.com/QuantumNous/new-api/issues"
            target="_blank"
            rel="noopener noreferrer"
            variant="default"
          >
            {t('Report an issue')}
          </Button>
        </div>
      }
      embedded={props.embedded}
    />
  );
}

/** 503 Service Unavailable / Maintenance page (`/503` and `/errors/maintenance-error`). */
export function MaintenanceErrorPage(props: {embedded?: boolean} = {}) {
  const {t} = useTranslation();
  return (
    <ErrorViewShell
      code={503}
      icon={CloudOffRegular}
      title={t('Website is under maintenance!')}
      descriptionLines={[
        t('The site is not available at the moment.'),
        t("We'll be back online shortly."),
      ]}
      actions={
        <Button as={AppLink} to="/" variant="default">
          {t('Learn more')}
        </Button>
      }
      embedded={props.embedded}
    />
  );
}

const CONSOLE_ERROR_MAP: Readonly<
  Record<string, ComponentType<{embedded?: boolean}>>
> = {
  unauthorized: UnauthorizedErrorPage,
  forbidden: ForbiddenErrorPage,
  'not-found': NotFoundErrorPage,
  'internal-server-error': InternalServerErrorPage,
  'maintenance-error': MaintenanceErrorPage,
};

/** Dynamic error view rendered inside `AuthenticatedLayout` at `/errors/:error`. */
export function ConsoleErrorRoutePage() {
  const {error} = useParams<{error: string}>();
  const ResolvedComponent =
    (error ? CONSOLE_ERROR_MAP[error] : undefined) ?? NotFoundErrorPage;
  return <ResolvedComponent embedded />;
}
