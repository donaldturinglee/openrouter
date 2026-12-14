import {
  LocaleProvider,
  Spinner,
  ThemeProvider,
  Toaster,
} from '@gamecrafters/base-ui/react';
import {Suspense, useEffect, useMemo, useRef} from 'react';
import {
  Outlet,
  RouterProvider,
  ScrollRestoration,
  createBrowserRouter,
  redirect,
  useLocation,
  useNavigate,
  type LoaderFunctionArgs,
  type RouteObject,
} from 'react-router';
import {SWRConfig, useSWRConfig} from 'swr';

import {AuthenticatedLayout} from '@/components/layout/AuthenticatedLayout';
import {
  fetchSetupStatus,
  isSetupVerifiedComplete,
  markSetupVerifiedComplete,
} from '@/features/setup/api';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useThemeStore} from '@/stores/theme';
import {
  bootstrapAuthentication,
  clearAuthentication,
  resolveAuthentication,
  sanitizeRedirectPath,
} from '@/utilities/authSession';
import {subscribeAuthSessionEvents} from '@/utilities/authSessionSync';
import {createAppSwrConfig, fetchPublicStatus} from '@/utilities/http';

import {
  LazyInternalServerError,
  LazyNotFound,
  ROUTES,
  type Route,
} from './routes';

function LazyFallback() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <Spinner />
    </div>
  );
}

function SwrAndCrossTabSessionSync() {
  const sid = useAuthStore((state) => state.session?.sid);
  const {cache} = useSWRConfig();
  const navigate = useNavigate();
  const prevSidRef = useRef(sid);

  useEffect(() => {
    // Clear cached SWR entries whenever the active session SID rotates or signs out.
    if (prevSidRef.current !== sid) {
      prevSidRef.current = sid;
      if (cache instanceof Map) {
        cache.clear();
      }
    }
  }, [cache, sid]);

  useEffect(() => {
    return subscribeAuthSessionEvents((event) => {
      const currentSid = useAuthStore.getState().session?.sid;
      if (event.kind === 'authenticated') {
        if (event.sid && event.sid !== currentSid) {
          clearAuthentication(false, 'idle');
          window.location.reload();
        }
        return;
      }
      if (event.kind === 'signed_out') {
        if (currentSid && event.sid === currentSid) {
          if (cache instanceof Map) {
            cache.clear();
          }
          clearAuthentication(false, 'complete');
          void navigate('/sign-in', {replace: true});
        }
      }
    });
  }, [cache, navigate]);

  return null;
}

function RootLayout() {
  const {intlLocale} = useTranslation();
  const colorMode = useThemeStore((state) => state.colorMode);
  const navigate = useNavigate();
  const location = useLocation();

  const swrConfig = useMemo(
    () => ({
      ...createAppSwrConfig(() => {
        void navigate('/500');
      }),
      provider: () => new Map(),
    }),
    [navigate],
  );

  // Capture `?aff=<code>` referral parameter across public visits.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const aff = params.get('aff')?.trim();
    if (aff) {
      try {
        window.localStorage.setItem('aff', aff);
      } catch {
        // Ignore storage errors in restricted contexts.
      }
    }
  }, [location.search]);

  useEffect(() => {
    void fetchPublicStatus().catch(() => {
      // Non-blocking when rendered standalone without backend.
    });
    void bootstrapAuthentication().catch(() => {
      // Non-blocking cold boot on public pages.
    });
  }, []);

  return (
    <LocaleProvider locale={intlLocale}>
      <ThemeProvider colorMode={colorMode} className="min-h-dvh">
        <SWRConfig value={swrConfig}>
          <SwrAndCrossTabSessionSync />
          <ScrollRestoration />
          <Suspense fallback={<LazyFallback />}>
            <Outlet />
          </Suspense>
          <Toaster
            position="top-center"
            closeButton
            richColors
            duration={5000}
          />
          <div data-portal-root />
        </SWRConfig>
      </ThemeProvider>
    </LocaleProvider>
  );
}

/**
 * Global route pre-check loader: redirects any non-`/setup` visit to `/setup`
 * until first-run system initialization completes.
 */
export async function rootSetupPrecheckLoader({
  request,
}: LoaderFunctionArgs): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname === '/setup' || pathname.startsWith('/setup/')) {
    return null;
  }
  if (isSetupVerifiedComplete()) {
    return null;
  }

  try {
    const envelope = await fetchSetupStatus();
    if (
      envelope &&
      typeof envelope === 'object' &&
      envelope.success === true &&
      envelope.data
    ) {
      if (envelope.data.status === false) {
        return redirect('/setup');
      }
      if (envelope.data.status === true) {
        markSetupVerifiedComplete(true);
      }
    }
  } catch {
    // Fail open on transient network errors or standalone Vite dev runs.
  }

  return null;
}

/**
 * Route guard on `/setup`: refuses access and redirects to `/` once initialization is complete.
 */
export async function setupRouteGuardLoader(): Promise<Response | null> {
  if (isSetupVerifiedComplete()) {
    return redirect('/');
  }
  try {
    const envelope = await fetchSetupStatus();
    if (
      envelope &&
      typeof envelope === 'object' &&
      envelope.success === true &&
      envelope.data?.status === true
    ) {
      markSetupVerifiedComplete(true);
      return redirect('/');
    }
  } catch {
    // Let SetupWizard render its own retryable error view if /api/setup is unreachable.
  }
  return null;
}

/**
 * Route guard on `/sign-in`: always attempts a refresh and redirects already-authenticated users.
 */
export async function signInRouteGuardLoader({
  request,
}: LoaderFunctionArgs): Promise<Response | null> {
  const outcome = await resolveAuthentication();
  if (outcome.kind === 'authenticated') {
    const url = new URL(request.url);
    const target = sanitizeRedirectPath(url.searchParams.get('redirect'));
    return redirect(target);
  }
  return null;
}

/**
 * Route guard on `AuthenticatedLayout`: redirects unauthenticated visitors to `/sign-in?redirect=...`.
 */
export async function authenticatedRouteGuardLoader({
  request,
}: LoaderFunctionArgs): Promise<Response | null> {
  const url = new URL(request.url);
  // Error routes under `/errors/:error` remain viewable if navigated directly.
  if (url.pathname.startsWith('/errors/')) {
    return null;
  }

  const outcome = await resolveAuthentication();
  if (outcome.kind !== 'authenticated') {
    const returnTo = `${url.pathname}${url.search}`;
    return redirect(`/sign-in?redirect=${encodeURIComponent(returnTo)}`);
  }
  return null;
}

function buildRoleGuardLoader(minRole: number) {
  return async ({request}: LoaderFunctionArgs): Promise<Response | null> => {
    const outcome = await resolveAuthentication();
    if (outcome.kind !== 'authenticated') {
      const url = new URL(request.url);
      const returnTo = `${url.pathname}${url.search}`;
      return redirect(`/sign-in?redirect=${encodeURIComponent(returnTo)}`);
    }
    if ((outcome.bundle.user.role ?? 0) < minRole) {
      return redirect('/403');
    }
    return null;
  };
}

function buildAliasRedirectLoader(targetPath: string) {
  return ({request}: LoaderFunctionArgs): Response => {
    const url = new URL(request.url);
    return redirect(`${targetPath}${url.search}${url.hash}`);
  };
}

/** Returns the complete route tree with setup pre-check, auth guards, aliases, and error routes. */
export function buildRoutes(): RouteObject[] {
  const allRoutes: readonly Route[] = ROUTES;
  const rootRoutes = allRoutes.filter(
    (route) => route.layout !== 'authenticated',
  );
  const authenticatedRoutes = allRoutes.filter(
    (route) => route.layout === 'authenticated',
  );

  return [
    {
      path: '/',
      Component: RootLayout,
      HydrateFallback: LazyFallback,
      ErrorBoundary: LazyInternalServerError,
      loader: rootSetupPrecheckLoader,
      children: [
        {
          path: '/login',
          loader: buildAliasRedirectLoader('/sign-in'),
        },
        {
          path: '/register',
          loader: buildAliasRedirectLoader('/sign-up'),
        },
        {
          path: '/reset',
          loader: buildAliasRedirectLoader('/user/reset'),
        },
        {
          path: '/models',
          loader: buildAliasRedirectLoader('/models/metadata'),
        },
        {
          path: '/usage-logs',
          loader: buildAliasRedirectLoader('/usage-logs/common'),
        },
        ...rootRoutes.map(({path, component}): RouteObject => ({
          path,
          Component: component,
          ...(path === '/setup' ? {loader: setupRouteGuardLoader} : {}),
          ...(path === '/sign-in' ? {loader: signInRouteGuardLoader} : {}),
        })),
        {
          Component: AuthenticatedLayout,
          loader: authenticatedRouteGuardLoader,
          children: authenticatedRoutes.map(
            ({path, component, minRole}): RouteObject => ({
              path,
              Component: component,
              ...(minRole !== undefined
                ? {loader: buildRoleGuardLoader(minRole)}
                : {}),
            }),
          ),
        },
        {
          path: '*',
          Component: LazyNotFound,
        },
      ],
    },
  ];
}

let browserRouter: ReturnType<typeof createBrowserRouter> | undefined;

/** Serves the pages of the app at their paths. */
export function Router() {
  browserRouter ??= createBrowserRouter(buildRoutes());

  return <RouterProvider router={browserRouter} />;
}
