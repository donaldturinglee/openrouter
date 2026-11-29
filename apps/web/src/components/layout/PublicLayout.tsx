import {NavigationRegular, SparkleRegular} from '@gamecrafters/base-ui-icons';
import {
  ActionList,
  Button,
  Drawer,
  IconButton,
  Text,
} from '@gamecrafters/base-ui/react';
import {useState, type ElementType, type ReactNode} from 'react';
import {useInRouterContext, useLocation} from 'react-router';

import {AppLink} from '@/components/layout/AppLink';
import {LanguageSwitcher} from '@/components/layout/LanguageSwitcher';
import {ThemeSwitch} from '@/components/layout/ThemeSwitch';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

const LinkItem: ElementType = ActionList.LinkItem;

function useSafePathname(): string {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return typeof window !== 'undefined' ? window.location.pathname : '/';
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useLocation().pathname;
}

/** Public shell wrapping `/`, legal pages, and marketing routes with a responsive header. */
export function PublicLayout(props: {
  children: ReactNode;
  showMainContainer?: boolean;
}) {
  const {t} = useTranslation();
  const pathname = useSafePathname();
  const [mobileOpen, setMobileOpen] = useState(false);

  const systemName = useSystemConfigStore((state) => state.systemName);
  const logo = useSystemConfigStore((state) => state.logo);
  const docsLink = useSystemConfigStore((state) => state.docsLink);
  const isAuthenticated = useAuthStore((state) => Boolean(state.user));

  const navLinks = [
    {label: t('Home'), href: '/', external: false},
    {label: t('Console'), href: '/dashboard', external: false},
    {label: t('Model Square'), href: '/pricing', external: false},
    {label: t('Rankings'), href: '/rankings', external: false},
    {
      label: t('Docs'),
      href: docsLink || '/docs',
      external: /^https?:\/\//i.test(docsLink || ''),
    },
  ];

  const showContainer = props.showMainContainer ?? true;

  return (
    <div className="relative min-h-dvh overflow-x-clip bg-surface text-ink">
      <header className="sticky top-0 z-40 border-b border-line bg-surface/85 backdrop-blur-md">
        <nav className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6">
          <AppLink to="/" className="flex items-center gap-2.5 no-underline">
            {logo ? (
              <img
                src={logo}
                alt={systemName}
                className="size-8 rounded-md object-contain"
              />
            ) : (
              <span className="flex size-8 items-center justify-center rounded-md bg-brand text-on-brand">
                <SparkleRegular size={18} />
              </span>
            )}
            <Text weight="semibold" size="medium" className="text-ink">
              {systemName}
            </Text>
          </AppLink>

          <div className="hidden items-center gap-6 lg:flex">
            {navLinks.map((item) =>
              item.external ? (
                <a
                  key={item.label}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm font-medium text-ink-muted transition-colors hover:text-ink"
                >
                  {item.label}
                </a>
              ) : (
                <AppLink
                  key={item.label}
                  to={item.href}
                  className={
                    pathname === item.href
                      ? 'text-sm font-semibold text-ink'
                      : 'text-sm font-medium text-ink-muted transition-colors hover:text-ink'
                  }
                >
                  {item.label}
                </AppLink>
              ),
            )}
          </div>

          <div className="flex items-center gap-2">
            <LanguageSwitcher />
            <ThemeSwitch />
            <div className="hidden sm:block">
              <Button
                as={AppLink}
                to={isAuthenticated ? '/dashboard' : '/sign-in'}
                variant="primary"
                size="small"
              >
                {isAuthenticated ? t('Go to Dashboard') : t('Sign in')}
              </Button>
            </div>
            <div className="lg:hidden">
              <IconButton
                variant="invisible"
                icon={NavigationRegular}
                aria-label={t('Toggle navigation menu')}
                onClick={() => setMobileOpen(true)}
              />
            </div>
          </div>
        </nav>
      </header>

      {mobileOpen && (
        <Drawer position="left" size={280} onClose={() => setMobileOpen(false)}>
          <Drawer.Header>
            <Drawer.Title>{systemName}</Drawer.Title>
            <Drawer.CloseButton />
          </Drawer.Header>
          <Drawer.Body>
            <ActionList variant="full">
              {navLinks.map((item) =>
                item.external ? (
                  <LinkItem
                    key={item.label}
                    href={item.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setMobileOpen(false)}
                  >
                    {item.label}
                  </LinkItem>
                ) : (
                  <LinkItem
                    key={item.label}
                    as={AppLink}
                    to={item.href}
                    active={pathname === item.href}
                    onClick={() => setMobileOpen(false)}
                  >
                    {item.label}
                  </LinkItem>
                ),
              )}
            </ActionList>
          </Drawer.Body>
          <Drawer.Footer>
            <Button
              as={AppLink}
              to={isAuthenticated ? '/dashboard' : '/sign-in'}
              variant="primary"
              block
              onClick={() => setMobileOpen(false)}
            >
              {isAuthenticated ? t('Go to Dashboard') : t('Sign in')}
            </Button>
          </Drawer.Footer>
        </Drawer>
      )}

      {showContainer ? (
        <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
          {props.children}
        </main>
      ) : (
        props.children
      )}
    </div>
  );
}
