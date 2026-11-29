import {
  LocaleProvider,
  Spinner,
  ThemeProvider,
  Toaster,
} from '@gamecrafters/base-ui/react';
import {Suspense, useEffect, useMemo} from 'react';
import {
  Outlet,
  RouterProvider,
  ScrollRestoration,
  createBrowserRouter,
  redirect,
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
import {createAppSwrConfig, fetchPublicStatus} from '@/utilities/http';

import {LazyInternalServerError, LazyNotFound, ROUTES} from './routes';

function LazyFallback() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <Spinner />
    </div>
  );
}

function SwrSessionCacheSync() {
  const sid = useAuthStore((state) => state.session?.sid);
  const {cache} = useSWRConfig();

  useEffect(() => {
    // Clear cached SWR entries whenever the active session SID rotates or signs out.
    if (cache instanceof Map) {
      cache.clear();
    }
  }, [cache, sid]);

  return null;
}

function RootLayout() {
  const {intlLocale} = useTranslation();
  const colorMode = useThemeStore((state) => state.colorMode);
  const navigate = useNavigate();

  const swrConfig = useMemo(
    () =>
      createAppSwrConfig(() => {
        void navigate('/500');
      }),
    [navigate],
  );

  useEffect(() => {
    void fetchPublicStatus().catch(() => {
      // Non-blocking when rendered standalone without backend.
    });
  }, []);

  return (
    <LocaleProvider locale={intlLocale}>
      <ThemeProvider colorMode={colorMode} className="min-h-dvh">
        <SWRConfig value={swrConfig}>
          <SwrSessionCacheSync />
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

/** Returns the complete Phase 0 route tree with global `/setup` pre-check and error routes. */
export function buildRoutes(): RouteObject[] {
  const rootRoutes = ROUTES.filter((route) => route.layout !== 'authenticated');
  const authenticatedRoutes = ROUTES.filter(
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
        ...rootRoutes.map(({path, component}): RouteObject => ({
          path,
          Component: component,
          ...(path === '/setup' ? {loader: setupRouteGuardLoader} : {}),
        })),
        {
          Component: AuthenticatedLayout,
          children: authenticatedRoutes.map(
            ({path, component}): RouteObject => ({
              path,
              Component: component,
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
