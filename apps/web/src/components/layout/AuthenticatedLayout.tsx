import {
  AppsRegular,
  CodeRegular,
  DataUsageRegular,
  GaugeRegular,
  KeyRegular,
  NavigationRegular,
  PanelLeftContractRegular,
  PanelLeftExpandRegular,
  PeopleRegular,
  PersonRegular,
  SettingsRegular,
  ShieldLockRegular,
  SignOutRegular,
  SparkleRegular,
  WalletRegular,
} from '@gamecrafters/base-ui-icons';
import {
  ActionList,
  Avatar,
  Badge,
  Button,
  Drawer,
  IconButton,
  Spinner,
  Text,
  Tooltip,
  type IconButtonProps,
} from '@gamecrafters/base-ui/react';
import {Suspense, useState, type ElementType, type ReactNode} from 'react';
import {Link, Outlet, useLocation, useNavigate} from 'react-router';

import {LanguageSwitcher} from '@/components/layout/LanguageSwitcher';
import {ThemeSwitch} from '@/components/layout/ThemeSwitch';
import {executeLogout} from '@/features/auth/api';
import {useAuthStore} from '@/stores/auth';
import {useLayoutStore} from '@/stores/layout';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

const LinkItem: ElementType = ActionList.LinkItem;

interface SidebarNavEntry {
  key: string;
  labelKey: string;
  to: string;
  icon: IconButtonProps['icon'];
}

const SIDEBAR_GROUPS: ReadonlyArray<{
  groupKey: string;
  adminOnly?: boolean;
  items: readonly SidebarNavEntry[];
}> = [
  {
    groupKey: 'Console',
    items: [
      {
        key: 'dashboard',
        labelKey: 'Dashboard',
        to: '/dashboard',
        icon: GaugeRegular,
      },
      {
        key: 'playground',
        labelKey: 'Playground',
        to: '/playground',
        icon: CodeRegular,
      },
      {
        key: 'pricing',
        labelKey: 'Model Square',
        to: '/pricing',
        icon: SparkleRegular,
      },
      {
        key: 'rankings',
        labelKey: 'Rankings',
        to: '/rankings',
        icon: DataUsageRegular,
      },
      {key: 'keys', labelKey: 'API Keys', to: '/keys', icon: KeyRegular},
      {
        key: 'usage-logs',
        labelKey: 'Usage Logs',
        to: '/usage-logs/common',
        icon: DataUsageRegular,
      },
      {
        key: 'audit-logs',
        labelKey: 'Audit Logs',
        to: '/usage-logs/audit',
        icon: ShieldLockRegular,
      },
      {
        key: 'task-logs',
        labelKey: 'Task Logs',
        to: '/usage-logs/task',
        icon: DataUsageRegular,
      },
      {
        key: 'drawing-logs',
        labelKey: 'Drawing Logs',
        to: '/usage-logs/drawing',
        icon: SparkleRegular,
      },
    ],
  },
  {
    groupKey: 'Profile',
    items: [
      {key: 'wallet', labelKey: 'Wallet', to: '/wallet', icon: WalletRegular},
      {
        key: 'profile',
        labelKey: 'Profile',
        to: '/profile',
        icon: PersonRegular,
      },
      {
        key: 'security',
        labelKey: 'Security & Access',
        to: '/security',
        icon: ShieldLockRegular,
      },
    ],
  },
  {
    groupKey: 'System Settings',
    adminOnly: true,
    items: [
      {
        key: 'channels',
        labelKey: 'Channels',
        to: '/channels',
        icon: AppsRegular,
      },
      {
        key: 'models',
        labelKey: 'Models',
        to: '/models/metadata',
        icon: SparkleRegular,
      },
      {key: 'users', labelKey: 'Users', to: '/users', icon: PeopleRegular},
      {
        key: 'redemption-codes',
        labelKey: 'Redemption Codes',
        to: '/redemption-codes',
        icon: KeyRegular,
      },
      {
        key: 'subscriptions',
        labelKey: 'Subscriptions',
        to: '/subscriptions',
        icon: WalletRegular,
      },
      {
        key: 'task-plugins',
        labelKey: 'Task Plugins',
        to: '/task-plugins',
        icon: AppsRegular,
      },
      {
        key: 'request-processing',
        labelKey: 'Request Processing',
        to: '/request-processing',
        icon: CodeRegular,
      },
      {
        key: 'deployments',
        labelKey: 'Model Deployments',
        to: '/models/deployments',
        icon: AppsRegular,
      },
      {
        key: 'system-info',
        labelKey: 'Cluster & Tasks',
        to: '/system-info',
        icon: GaugeRegular,
      },
      {
        key: 'settings',
        labelKey: 'System Settings',
        to: '/system-settings',
        icon: SettingsRegular,
      },
    ],
  },
];

function SidebarMenuContent(props: {
  collapsed: boolean;
  isAdmin: boolean;
  onNavigate?: () => void;
}) {
  const {t} = useTranslation();
  const location = useLocation();
  const visibleGroups = SIDEBAR_GROUPS.filter(
    (g) => !g.adminOnly || props.isAdmin,
  );

  if (props.collapsed) {
    return (
      <div className="flex flex-col items-center gap-2 py-2">
        {visibleGroups
          .flatMap((group) => group.items)
          .map((item) => {
            const active =
              location.pathname === item.to ||
              location.pathname.startsWith(`${item.to}/`);
            return (
              <Tooltip key={item.key} text={t(item.labelKey)} direction="e">
                <IconButton
                  as={Link}
                  to={item.to}
                  variant={active ? 'primary' : 'invisible'}
                  icon={item.icon}
                  aria-label={t(item.labelKey)}
                  onClick={props.onNavigate}
                />
              </Tooltip>
            );
          })}
      </div>
    );
  }

  return (
    <ActionList variant="full">
      {visibleGroups.map((group, groupIndex) => (
        <ActionList.Group key={group.groupKey}>
          <ActionList.GroupHeading as="h3">
            {t(group.groupKey)}
          </ActionList.GroupHeading>
          {group.items.map((item) => {
            const Icon = item.icon as ElementType;
            const active =
              location.pathname === item.to ||
              location.pathname.startsWith(`${item.to}/`);
            return (
              <LinkItem
                key={item.key}
                as={Link}
                to={item.to}
                active={active}
                onClick={props.onNavigate}
              >
                <ActionList.LeadingVisual>
                  <Icon size={18} />
                </ActionList.LeadingVisual>
                {t(item.labelKey)}
              </LinkItem>
            );
          })}
          {groupIndex < visibleGroups.length - 1 && <ActionList.Divider />}
        </ActionList.Group>
      ))}
    </ActionList>
  );
}

/** Console layout shell featuring collapsible sidebar, top bar, user menu, theme switch, and 7-locale switcher. */
export function AuthenticatedLayout(props: {children?: ReactNode}) {
  const {t} = useTranslation();
  const navigate = useNavigate();
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const user = useAuthStore((state) => state.user);
  const isAdmin = (user?.role ?? 0) >= 10;

  const isSidebarCollapsed = useLayoutStore(
    (state) => state.isSidebarCollapsed,
  );
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);
  const systemName = useSystemConfigStore((state) => state.systemName);
  const logo = useSystemConfigStore((state) => state.logo);
  const version = useSystemConfigStore((state) => state.version);

  const handleSignOut = async () => {
    await executeLogout();
    await navigate('/sign-in', {replace: true});
  };

  return (
    <div className="isolate flex min-h-dvh min-w-0 bg-canvas text-ink">
      <a
        href="#main-content"
        className="sr-only rounded-md bg-brand px-3 py-2 text-on-brand focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50"
      >
        {t('Skip to Main')}
      </a>

      <aside
        className={`sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-line bg-surface transition-[width] duration-200 lg:flex ${
          isSidebarCollapsed ? 'w-16' : 'w-60'
        }`}
      >
        <div className="flex h-16 items-center gap-2.5 border-b border-line px-4">
          <Link
            to="/"
            className="flex min-w-0 items-center gap-2.5 no-underline"
          >
            {logo ? (
              <img
                src={logo}
                alt={systemName}
                className="size-8 shrink-0 rounded-md object-contain"
              />
            ) : (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-brand text-on-brand">
                <SparkleRegular size={18} />
              </span>
            )}
            {!isSidebarCollapsed && (
              <Text weight="semibold" className="truncate text-ink">
                {systemName}
              </Text>
            )}
          </Link>
        </div>

        <div className="flex-1 overflow-y-auto px-2 py-2">
          <SidebarMenuContent
            collapsed={isSidebarCollapsed}
            isAdmin={isAdmin}
          />
        </div>

        {!isSidebarCollapsed && (
          <div className="flex items-center justify-between border-t border-line px-4 py-3">
            <Badge variant="outline" size="small">
              {version}
            </Badge>
          </div>
        )}
      </aside>

      {mobileDrawerOpen && (
        <Drawer
          position="left"
          size={280}
          onClose={() => setMobileDrawerOpen(false)}
        >
          <Drawer.Header>
            <Drawer.Title>{systemName}</Drawer.Title>
            <Drawer.CloseButton />
          </Drawer.Header>
          <Drawer.Body>
            <SidebarMenuContent
              collapsed={false}
              isAdmin={isAdmin}
              onNavigate={() => setMobileDrawerOpen(false)}
            />
          </Drawer.Body>
        </Drawer>
      )}

      <div className="flex min-w-0 flex-1 flex-col p-0 lg:p-2">
        <div className="flex min-h-full flex-1 flex-col bg-surface lg:rounded-lg lg:border lg:border-line lg:shadow-xs">
          <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b border-line bg-surface/90 px-4 backdrop-blur-sm">
            <div className="flex items-center gap-2">
              <div className="lg:hidden">
                <IconButton
                  variant="invisible"
                  icon={NavigationRegular}
                  aria-label={t('Toggle navigation menu')}
                  onClick={() => setMobileDrawerOpen(true)}
                />
              </div>
              <div className="hidden lg:block">
                <IconButton
                  variant="invisible"
                  icon={
                    isSidebarCollapsed
                      ? PanelLeftExpandRegular
                      : PanelLeftContractRegular
                  }
                  aria-label={
                    isSidebarCollapsed
                      ? t('Expand sidebar')
                      : t('Collapse sidebar')
                  }
                  onClick={toggleSidebar}
                />
              </div>
              <Link
                to="/"
                className="hidden text-sm font-medium text-ink-muted hover:text-ink sm:inline"
              >
                {t('Home')}
              </Link>
            </div>

            <div className="flex items-center gap-2">
              <LanguageSwitcher />
              <ThemeSwitch />
              {user && (
                <div className="flex items-center gap-2 pl-1">
                  <Link
                    to="/profile"
                    className="flex items-center gap-2 no-underline"
                  >
                    <Avatar size={28}>
                      <Avatar.Fallback
                        name={user.display_name || user.username}
                      />
                    </Avatar>
                    <span className="hidden text-sm font-medium text-ink sm:inline">
                      {user.display_name || user.username}
                    </span>
                  </Link>
                  <Button
                    type="button"
                    variant="invisible"
                    size="small"
                    leadingVisual={SignOutRegular}
                    onClick={() => void handleSignOut()}
                  >
                    {t('Sign out')}
                  </Button>
                </div>
              )}
            </div>
          </header>

          <main id="main-content" className="flex flex-1 flex-col p-4 sm:p-6">
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center">
                  <Spinner />
                </div>
              }
            >
              {props.children ?? <Outlet />}
            </Suspense>
          </main>
        </div>
      </div>
    </div>
  );
}
