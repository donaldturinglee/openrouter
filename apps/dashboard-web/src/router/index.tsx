import {
  LocaleProvider,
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
  useNavigate,
  type LoaderFunctionArgs,
  type RouteObject,
} from 'react-router';
import {SWRConfig, useSWRConfig} from 'swr';

import {AppLoadingScreen} from '@/components/feedback/AppLoadingScreen';
import {AuthenticatedLayout} from '@/components/layout/AuthenticatedLayout';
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
  return <AppLoadingScreen />;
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
          void navigate('/signin', {replace: true});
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

  const swrConfig = useMemo(
    () => ({
      ...createAppSwrConfig(() => {
        void navigate('/500');
      }),
      provider: () => new Map(),
    }),
    [navigate],
  );

  useEffect(() => {
    document.documentElement.lang = intlLocale;
  }, [intlLocale]);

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
 * Route guard on `/signin`: always attempts a refresh and redirects already-authenticated users.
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
 * Route guard on `AuthenticatedLayout`: redirects unauthenticated visitors to `/signin?redirect=...`.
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
    return redirect(`/signin?redirect=${encodeURIComponent(returnTo)}`);
  }
  return null;
}

function buildRoleGuardLoader(minRole: number) {
  return async ({request}: LoaderFunctionArgs): Promise<Response | null> => {
    const outcome = await resolveAuthentication();
    if (outcome.kind !== 'authenticated') {
      const url = new URL(request.url);
      const returnTo = `${url.pathname}${url.search}`;
      return redirect(`/signin?redirect=${encodeURIComponent(returnTo)}`);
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

/** Returns the complete route tree with auth guards, aliases, and error routes. */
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
      children: [
        {
          path: '/dashboard',
          loader: buildAliasRedirectLoader('/overview'),
        },
        {
          path: '/dashboard/overview',
          loader: buildAliasRedirectLoader('/overview'),
        },
        {
          path: '/reset',
          loader: buildAliasRedirectLoader('/user/reset'),
        },
        {
          path: '/models/metadata',
          loader: buildAliasRedirectLoader('/models'),
        },
        {
          path: '/request-processing',
          loader: buildAliasRedirectLoader('/rules'),
        },
        {
          path: '/pricing',
          loader: ({request}: LoaderFunctionArgs) => {
            const url = new URL(request.url);
            url.searchParams.set('view', 'available');
            return redirect(`/models${url.search}${url.hash}`);
          },
        },
        {
          path: '/pricing/:modelId',
          loader: ({params}: LoaderFunctionArgs) =>
            redirect(`/models/detail/${encodeURIComponent(params.modelId!)}`),
        },
        {
          path: '/usage-logs',
          loader: buildAliasRedirectLoader('/usage-logs/common'),
        },
        ...rootRoutes.map(({path, component}): RouteObject => ({
          path,
          Component: component,
          ...(path === '/signin' ? {loader: signInRouteGuardLoader} : {}),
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
