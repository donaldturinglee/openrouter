import {lazy, type ComponentType} from 'react';

/** Metadata for a lazily loaded top-level or nested route. */
export interface Route {
  key: string;
  path: string;
  component: ComponentType;
  layout?: 'root' | 'authenticated';
}

const LazyHome = lazy(async () => {
  const {Home} = await import('@/features/home/Home');
  return {default: Home};
});

const LazySetupWizard = lazy(async () => {
  const {SetupWizard} = await import('@/features/setup/SetupWizard');
  return {default: SetupWizard};
});

const LazyDashboardOverview = lazy(async () => {
  const {DashboardOverview} =
    await import('@/features/dashboard/DashboardOverview');
  return {default: DashboardOverview};
});

const LazyUnauthorized = lazy(async () => {
  const {UnauthorizedErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: UnauthorizedErrorPage};
});

const LazyForbidden = lazy(async () => {
  const {ForbiddenErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: ForbiddenErrorPage};
});

const LazyNotFound = lazy(async () => {
  const {NotFoundErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: NotFoundErrorPage};
});

const LazyInternalServerError = lazy(async () => {
  const {InternalServerErrorPage} =
    await import('@/features/errors/ErrorPages');
  return {default: InternalServerErrorPage};
});

const LazyMaintenance = lazy(async () => {
  const {MaintenanceErrorPage} = await import('@/features/errors/ErrorPages');
  return {default: MaintenanceErrorPage};
});

const LazyConsoleError = lazy(async () => {
  const {ConsoleErrorRoutePage} = await import('@/features/errors/ErrorPages');
  return {default: ConsoleErrorRoutePage};
});

/**
 * Every page the app serves in Phase 0, lazily loaded by domain.
 */
export const ROUTES = [
  {
    key: 'home',
    path: '/',
    component: LazyHome,
    layout: 'root',
  },
  {
    key: 'setup',
    path: '/setup',
    component: LazySetupWizard,
    layout: 'root',
  },
  {
    key: 'error-401',
    path: '/401',
    component: LazyUnauthorized,
    layout: 'root',
  },
  {
    key: 'error-403',
    path: '/403',
    component: LazyForbidden,
    layout: 'root',
  },
  {
    key: 'error-404',
    path: '/404',
    component: LazyNotFound,
    layout: 'root',
  },
  {
    key: 'error-500',
    path: '/500',
    component: LazyInternalServerError,
    layout: 'root',
  },
  {
    key: 'error-503',
    path: '/503',
    component: LazyMaintenance,
    layout: 'root',
  },
  {
    key: 'dashboard',
    path: '/dashboard',
    component: LazyDashboardOverview,
    layout: 'authenticated',
  },
  {
    key: 'authenticated-error',
    path: '/errors/:error',
    component: LazyConsoleError,
    layout: 'authenticated',
  },
] as const satisfies readonly Route[];

export {LazyInternalServerError, LazyNotFound};
