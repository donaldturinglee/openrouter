import {useInRouterContext, useLocation} from 'react-router';

import {HourglassPictogram} from '@/components/feedback/HourglassPictogram';
import {ShimmerText} from '@/components/feedback/ShimmerText';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

type LoadingVariant = 'overview' | 'studio' | 'catalog' | 'auth' | 'console';

function resolveLoadingVariant(pathname: string): LoadingVariant {
  if (pathname.startsWith('/playground')) {
    return 'studio';
  }
  if (pathname.startsWith('/pricing') || pathname.startsWith('/rankings')) {
    return 'catalog';
  }
  if (
    pathname.startsWith('/signin') ||
    pathname.startsWith('/sign-up') ||
    pathname.startsWith('/forgot-password') ||
    pathname.startsWith('/setup')
  ) {
    return 'auth';
  }
  if (
    pathname.startsWith('/dashboard') ||
    pathname.startsWith('/keys') ||
    pathname.startsWith('/channels') ||
    pathname.startsWith('/models') ||
    pathname.startsWith('/usage-logs') ||
    pathname.startsWith('/wallet') ||
    pathname.startsWith('/system-settings')
  ) {
    return 'console';
  }
  return 'overview';
}

export interface AppLoadingScreenProps {
  /** Render inside an existing shell (e.g. `AuthenticatedLayout`) without forcing `min-h-dvh`. */
  embedded?: boolean;
  /** Optional status text override (defaults to localized `Loading…`). */
  statusLabel?: string;
  /** Optional `data-testid` override (defaults to `app-loading-screen`). */
  testId?: string;
}

function AppLoadingScreenBody(
  props: AppLoadingScreenProps & {pathname: string},
) {
  const {t} = useTranslation();
  const systemName = useSystemConfigStore((state) => state.systemName);
  const label = props.statusLabel ?? t('Loading…');
  const activeVariant = resolveLoadingVariant(props.pathname);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={`${t('Loading')} ${systemName}`}
      data-testid={props.testId ?? 'app-loading-screen'}
      data-loading-variant={activeVariant}
      data-page-loading=""
      className={
        props.embedded
          ? 'flex min-h-[55vh] w-full flex-1 flex-col bg-surface font-sans text-ink antialiased'
          : 'flex min-h-dvh w-full flex-col bg-surface font-sans text-ink antialiased'
      }
    >
      <div className="gc-loading-fade-in flex flex-1 flex-col items-center justify-center gap-4 px-4 py-12">
        <HourglassPictogram size="sm" />
        <span className="text-[14px] leading-[20px] font-normal">
          <ShimmerText>{label}</ShimmerText>
        </span>
      </div>
    </div>
  );
}

function RouterAwareLoadingScreen(props: AppLoadingScreenProps) {
  const location = useLocation();
  return <AppLoadingScreenBody {...props} pathname={location.pathname} />;
}

/**
 * Editorial route & hydration loading screen modeled on Anthropic / Claude Academy:
 * centered 64x64 60-frame 12fps hand-drawn `HourglassPictogram` + `ShimmerText` status label.
 */
export function AppLoadingScreen(props: AppLoadingScreenProps = {}) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <RouterAwareLoadingScreen {...props} />;
  }
  const pathname =
    typeof window !== 'undefined' ? window.location.pathname : '/';
  return <AppLoadingScreenBody {...props} pathname={pathname} />;
}

/** Standalone routable Loading page (`/loading`) for direct preview and full-screen loading states. */
export function LoadingPage() {
  return <AppLoadingScreen />;
}
