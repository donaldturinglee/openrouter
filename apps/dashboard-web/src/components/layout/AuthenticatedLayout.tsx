import {
  AppsRegular,
  ChevronDownRegular,
  ChevronRightRegular,
  ChevronUpDownRegular,
  CodeRegular,
  DocumentTextRegular,
  GaugeRegular,
  KeyRegular,
  NavigationRegular,
  PanelLeftContractRegular,
  PanelLeftExpandRegular,
  PeopleRegular,
  PersonRegular,
  PulseRegular,
  SettingsRegular,
  ShieldLockRegular,
  SignOutRegular,
  SparkleRegular,
} from '@gamecrafters/base-ui-icons';
import {
  ActionList,
  ActionMenu,
  Avatar,
  Badge,
  Drawer,
  IconButton,
  Tooltip,
  type IconButtonProps,
} from '@gamecrafters/base-ui/react';
import {Suspense, useState, type ElementType, type ReactNode} from 'react';
import {Link, Outlet, useLocation, useNavigate} from 'react-router';

import {AppLoadingScreen} from '@/components/feedback/AppLoadingScreen';
import {LanguageSwitcher} from '@/components/layout/LanguageSwitcher';
import {ThemeSwitch} from '@/components/layout/ThemeSwitch';
import {executeLogout} from '@/features/auth/api';
import {useAuthStore} from '@/stores/auth';
import {useLayoutStore} from '@/stores/layout';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {formatDisplayVersion} from '@/utilities/format';

const LinkItem: ElementType = ActionList.LinkItem;

interface SidebarNavEntry {
  key: string;
  labelKey: string;
  to: string;
  icon: IconButtonProps['icon'];
}

const ACCOUNT_LINKS = [
  {key: 'profile', labelKey: 'Profile', to: '/profile', icon: PersonRegular},
  {
    key: 'security',
    labelKey: 'Security',
    to: '/security',
    icon: ShieldLockRegular,
  },
] satisfies SidebarNavEntry[];

const LOGS_LINK: SidebarNavEntry = {
  key: 'logs',
  labelKey: 'Logs',
  to: '/usage-logs',
  icon: DocumentTextRegular,
};

const CONSOLE_ITEMS: SidebarNavEntry[] = [
  {key: 'overview', labelKey: 'Dashboard', to: '/overview', icon: GaugeRegular},
  {key: 'keys', labelKey: 'API Keys', to: '/keys', icon: KeyRegular},
];

const SETTINGS_ITEMS: SidebarNavEntry[] = [
  {
    key: 'channels',
    labelKey: 'Channels',
    to: '/channels',
    icon: AppsRegular,
  },
  {
    key: 'models',
    labelKey: 'Model Management',
    to: '/models',
    icon: SparkleRegular,
  },
  {key: 'users', labelKey: 'Users', to: '/users', icon: PeopleRegular},
  {
    key: 'rules',
    labelKey: 'Rules',
    to: '/rules',
    icon: CodeRegular,
  },
  {
    key: 'system-info',
    labelKey: 'System Info',
    to: '/system-info',
    icon: GaugeRegular,
  },
  {
    key: 'settings',
    labelKey: 'System Settings',
    to: '/system-settings',
    icon: SettingsRegular,
  },
  LOGS_LINK,
];

function SystemMonitoring({
  children,
  active,
}: {
  children: ReactNode;
  active: boolean;
}) {
  const {t} = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const Chevron = expanded ? ChevronDownRegular : ChevronRightRegular;

  return (
    <ActionList.Item
      aria-expanded={expanded}
      active={active && !expanded}
      onSelect={() => setExpanded((value) => !value)}
    >
      <ActionList.LeadingVisual>
        <PulseRegular size={18} />
      </ActionList.LeadingVisual>
      {t('System Monitoring')}
      <ActionList.TrailingVisual>
        <Chevron size={16} aria-hidden />
      </ActionList.TrailingVisual>
      {expanded && (
        <ActionList.SubItem>
          <ActionList variant="full" className="pl-6">
            {children}
          </ActionList>
        </ActionList.SubItem>
      )}
    </ActionList.Item>
  );
}

function SidebarMenuContent(props: {
  collapsed: boolean;
  isAdmin: boolean;
  onNavigate?: () => void;
}) {
  const {t} = useTranslation();
  const {pathname} = useLocation();
  const isActive = (item: SidebarNavEntry) =>
    pathname === item.to ||
    pathname.startsWith(`${item.to}/`) ||
    (item.key === 'overview' && pathname.startsWith('/dashboard/'));
  const visibleGroups = [
    {
      groupKey: 'Console',
      items: props.isAdmin ? CONSOLE_ITEMS : [...CONSOLE_ITEMS, LOGS_LINK],
    },
  ];
  if (props.isAdmin) {
    visibleGroups.push({groupKey: 'System Settings', items: SETTINGS_ITEMS});
  }

  if (props.collapsed) {
    return (
      <div className="flex flex-col items-center gap-2 py-2">
        {visibleGroups
          .flatMap((group) => group.items)
          .map((item) => {
            const active = isActive(item);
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
            const active = isActive(item);
            const link = (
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
            return item === LOGS_LINK && props.isAdmin ? (
              <SystemMonitoring key={item.key} active={active}>
                {link}
              </SystemMonitoring>
            ) : (
              link
            );
          })}
          {groupIndex < visibleGroups.length - 1 && <ActionList.Divider />}
        </ActionList.Group>
      ))}
    </ActionList>
  );
}

function SidebarAccount({
  name,
  collapsed = false,
  onNavigate,
}: {
  name: string;
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const {t} = useTranslation();
  const navigate = useNavigate();

  const handleSignOut = async () => {
    onNavigate?.();
    await executeLogout();
    await navigate('/signin', {replace: true});
  };

  return (
    <ActionMenu>
      <ActionMenu.Anchor>
        <button
          type="button"
          aria-label={t('Account menu for {{name}}', {name})}
          title={name}
          className="flex w-full min-w-0 cursor-pointer items-center justify-center gap-2.5 rounded-lg p-1.5 text-ink transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent-line aria-expanded:bg-selected"
        >
          <Avatar size={32} className="shrink-0">
            <Avatar.Fallback name={name} />
          </Avatar>
          {!collapsed && (
            <>
              <span className="flex-1 truncate text-left text-[13.5px] font-medium">
                {name}
              </span>
              <ChevronUpDownRegular
                size={16}
                className="shrink-0 text-ink-muted"
                aria-hidden
              />
            </>
          )}
        </button>
      </ActionMenu.Anchor>
      <ActionMenu.Overlay
        side={collapsed ? 'outside-right' : 'outside-top'}
        align={collapsed ? 'end' : 'start'}
        width="xsmall"
      >
        <ActionList>
          {ACCOUNT_LINKS.map(({key, labelKey, to, icon: Icon}) => (
            <ActionList.Item
              key={key}
              onSelect={() => {
                onNavigate?.();
                void navigate(to);
              }}
            >
              <ActionList.LeadingVisual>
                <Icon size={18} />
              </ActionList.LeadingVisual>
              {t(labelKey)}
            </ActionList.Item>
          ))}
          <ActionList.Divider />
          <ActionList.Item
            variant="danger"
            onSelect={() => void handleSignOut()}
          >
            <ActionList.LeadingVisual>
              <SignOutRegular size={18} />
            </ActionList.LeadingVisual>
            {t('Sign out')}
          </ActionList.Item>
        </ActionList>
      </ActionMenu.Overlay>
    </ActionMenu>
  );
}

export function AuthenticatedLayout(props: {children?: ReactNode}) {
  const {t} = useTranslation();
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const user = useAuthStore((state) => state.user);
  const displayName = user?.display_name || user?.username;
  const isAdmin = (user?.role ?? 0) >= 10;

  const isSidebarCollapsed = useLayoutStore(
    (state) => state.isSidebarCollapsed,
  );
  const toggleSidebar = useLayoutStore((state) => state.toggleSidebar);
  const systemName = useSystemConfigStore((state) => state.systemName);
  const version = useSystemConfigStore((state) => state.version);
  const toggleLabel = isSidebarCollapsed
    ? t('Expand sidebar')
    : t('Collapse sidebar');

  return (
    <div className="isolate flex min-h-dvh min-w-0 bg-canvas text-ink">
      <a
        href="#main-content"
        className="sr-only rounded-md bg-brand px-3 py-2 text-on-brand focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50"
      >
        {t('Skip to Main')}
      </a>

      <aside
        data-sidebar="true"
        className={`sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-line bg-canvas transition-[width] duration-200 lg:flex ${
          isSidebarCollapsed ? 'w-16' : 'w-64'
        }`}
      >
        <div
          className={`flex h-16 shrink-0 items-center gap-2 border-b border-line ${
            isSidebarCollapsed
              ? 'justify-center'
              : 'justify-between pr-2.5 pl-4'
          }`}
        >
          {!isSidebarCollapsed && (
            <Link
              to="/"
              className="min-w-0 truncate font-serif text-[19px] font-medium tracking-[-0.02em] text-ink no-underline transition-opacity hover:opacity-80"
            >
              {systemName}
            </Link>
          )}
          <IconButton
            className="sidebar-toggle"
            variant="invisible"
            icon={
              isSidebarCollapsed
                ? PanelLeftExpandRegular
                : PanelLeftContractRegular
            }
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={!isSidebarCollapsed}
            onClick={toggleSidebar}
          />
        </div>

        <div className="flex-1 overflow-y-auto px-2.5 py-2.5">
          <SidebarMenuContent
            collapsed={isSidebarCollapsed}
            isAdmin={isAdmin}
          />
        </div>

        {displayName && (
          <div className="flex shrink-0 justify-center border-t border-line px-2.5 py-2">
            <SidebarAccount name={displayName} collapsed={isSidebarCollapsed} />
          </div>
        )}
      </aside>

      {mobileDrawerOpen && (
        <Drawer
          position="left"
          size={288}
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
          {displayName && (
            <Drawer.Footer>
              <SidebarAccount
                name={displayName}
                onNavigate={() => setMobileDrawerOpen(false)}
              />
            </Drawer.Footer>
          )}
        </Drawer>
      )}

      <div className="flex min-w-0 flex-1 flex-col p-0 lg:p-2.5">
        <div className="flex min-h-full flex-1 flex-col bg-surface lg:rounded-2xl lg:border lg:border-line">
          <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b border-line bg-surface/92 px-4 backdrop-blur-md sm:px-6 lg:rounded-t-2xl">
            <div className="flex items-center gap-2.5">
              <div className="lg:hidden">
                <IconButton
                  variant="invisible"
                  icon={NavigationRegular}
                  aria-label={t('Toggle navigation menu')}
                  onClick={() => setMobileDrawerOpen(true)}
                />
              </div>
              <Link to="/" className="gc-nav-pill hidden sm:inline-flex">
                {t('Home')}
              </Link>
            </div>

            <div className="flex items-center gap-1.5">
              <Badge variant="outline" size="small" className="mr-1.5">
                {formatDisplayVersion(version)}
              </Badge>
              <LanguageSwitcher />
              <ThemeSwitch />
            </div>
          </header>

          <main
            id="main-content"
            className="flex flex-1 flex-col p-4 sm:p-6 lg:p-8"
          >
            <Suspense fallback={<AppLoadingScreen embedded />}>
              {props.children ?? <Outlet />}
            </Suspense>
          </main>
        </div>
      </div>
    </div>
  );
}
