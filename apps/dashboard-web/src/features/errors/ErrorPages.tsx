import {
  CloudOffRegular,
  ErrorCircleRegular,
  LockClosedRegular,
  ShieldLockRegular,
} from '@gamecrafters/base-ui-icons';
import {useEffect, type ComponentType, type ReactNode} from 'react';
import {
  useInRouterContext,
  useLocation,
  useNavigate,
  useParams,
  useRouteError,
} from 'react-router';

import {CompassPictogram} from '@/components/feedback/CompassPictogram';
import {AppLink} from '@/components/layout/AppLink';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {getServerErrorStatus} from '@/utilities/error';

function useLocationResetKey(): string {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return 'standalone';
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useLocation().key;
}

function EditorialErrorBrandBar() {
  const systemName = useSystemConfigStore((state) => state.systemName);

  return (
    <div
      data-testid="not-found-brand"
      className="flex w-full justify-center px-4 pt-8 pb-2"
    >
      <AppLink
        to="/"
        className="inline-flex h-6 items-center text-ink no-underline transition-opacity hover:opacity-80"
      >
        <span className="font-serif text-[20px] leading-[22px] font-medium tracking-[-0.02em] select-none">
          {systemName}
        </span>
      </AppLink>
    </div>
  );
}

function StandardErrorActions(props: {primaryLabel?: string} = {}) {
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
      <button
        type="button"
        onClick={handleGoBack}
        className="gc-btn-secondary min-h-[2.5rem] px-4 text-[14.5px]"
      >
        {t('Go Back')}
      </button>
      <AppLink
        to="/"
        className="gc-btn-primary min-h-[2.5rem] px-4 text-[14.5px]"
      >
        {props.primaryLabel ?? t('Back to Home')}
      </AppLink>
    </div>
  );
}

interface ErrorViewShellProps {
  code: number | string;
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
          ? 'flex min-h-[60vh] w-full flex-col items-center justify-center p-6 text-center text-ink'
          : 'relative isolate flex min-h-dvh w-full flex-col items-center bg-surface text-center text-ink antialiased'
      }
    >
      {!props.embedded && <EditorialErrorBrandBar />}

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 px-5 py-12">
        <span className="inline-flex size-14 items-center justify-center rounded-2xl border border-line bg-canvas text-ink">
          <Icon size={28} />
        </span>

        <h1 className="font-serif text-5xl leading-none font-normal tracking-[-0.02em] text-ink sm:text-6xl">
          {props.code}
        </h1>

        <div className="space-y-2">
          <p className="font-serif text-[22px] leading-7 font-normal text-ink">
            {props.title}
          </p>
          <div className="space-y-1 text-[14px] leading-5 text-ink-muted">
            {props.descriptionLines.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        </div>

        {props.actions && <div className="pt-2">{props.actions}</div>}
      </main>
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

/**
 * Editorial 404 Not Found page (`/404`, `/errors/not-found`, and unmatched `*` routes)
 * modeled on Anthropic / Claude's standalone animated compass 404 screen.
 */
export function NotFoundErrorPage(props: {embedded?: boolean} = {}) {
  const {t} = useTranslation();
  const systemName = useSystemConfigStore((state) => state.systemName);
  const locationKey = useLocationResetKey();

  useEffect(() => {
    if (props.embedded || typeof document === 'undefined') {
      return;
    }
    const previousTitle = document.title;
    document.title = `${t('Page not found')} - ${systemName}`;
    return () => {
      document.title = previousTitle;
    };
  }, [props.embedded, systemName, t]);

  return (
    <div
      data-testid="not-found"
      className={
        props.embedded
          ? 'flex min-h-[60vh] w-full flex-col items-center justify-center p-6 font-sans text-[14px] leading-5 text-ink antialiased'
          : 'relative isolate flex min-h-dvh w-full flex-col items-center bg-surface font-sans text-[14px] leading-5 text-ink antialiased'
      }
    >
      {!props.embedded && <EditorialErrorBrandBar />}

      <main className="mx-auto grid w-full max-w-md flex-1 grid-cols-1 content-center justify-items-center gap-7 px-5 py-12 text-center select-text">
        <CompassPictogram key={locationKey} />

        <div role="alert" className="flex w-full flex-col items-center gap-3">
          <span className="rounded-full border border-line bg-canvas px-2.5 py-0.5 font-mono text-[11px] tracking-[0.08em] text-ink-muted uppercase">
            404
          </span>

          <h1 className="m-0 font-serif text-[26px] leading-8 font-normal tracking-[-0.015em] text-ink">
            {t('Page not found')}
          </h1>

          <p className="m-0 max-w-[21rem] font-sans text-[14px] leading-5 font-normal text-pretty text-ink-muted">
            {systemName}{' '}
            {t(
              'can route across 50+ frontier models, but finding this page isn’t one of them.',
            )}
          </p>
        </div>

        <div className="mt-1 flex max-w-full flex-wrap items-center justify-center gap-3 text-center">
          <StandardErrorActions primaryLabel={t('Go back home')} />
        </div>
      </main>
    </div>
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
          <a
            href="https://github.com/QuantumNous/new-api/issues"
            target="_blank"
            rel="noopener noreferrer"
            className="gc-btn-secondary min-h-[2.5rem] px-4 text-[14.5px]"
          >
            {t('Report an issue')}
          </a>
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
        <AppLink to="/" className="gc-btn-primary min-h-[2.5rem] px-4">
          {t('Learn more')}
        </AppLink>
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
