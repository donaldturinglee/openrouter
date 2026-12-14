import {useEffect, useRef, useState, type ReactNode} from 'react';
import {useInRouterContext, useLocation} from 'react-router';

import {
  ArrowUpRightIcon,
  CloseIcon,
  SearchIcon,
} from '@/components/editorial/EditorialVisuals';
import {AppLink} from '@/components/layout/AppLink';
import {LanguageSwitcher} from '@/components/layout/LanguageSwitcher';
import {ThemeSwitch} from '@/components/layout/ThemeSwitch';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

function sanitizeInlineFooterHtml(raw: string): string {
  return raw.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '');
}

/**
 * Anthropic-inspired minimal editorial public shell wrapping `/`, `/pricing`, `/rankings`,
 * and legal pages with a clean brand header, quick directory search, and a deep slate multi-column footer.
 */
export function PublicLayout(props: {
  children: ReactNode;
  showMainContainer?: boolean;
  showFooter?: boolean;
}) {
  const {t} = useTranslation();
  const inRouter = useInRouterContext();
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const pathname = inRouter ? useLocation().pathname : '/';
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isScrolled, setIsScrolled] = useState(
    () => typeof window !== 'undefined' && window.scrollY > 20,
  );

  const headerRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const systemName = useSystemConfigStore((state) => state.systemName);
  const docsLink = useSystemConfigStore((state) => state.docsLink);
  const footerHtml = useSystemConfigStore((state) => state.footerHtml);
  const userAgreementEnabled = useSystemConfigStore(
    (state) => state.userAgreementEnabled,
  );
  const privacyPolicyEnabled = useSystemConfigStore(
    (state) => state.privacyPolicyEnabled,
  );
  const isAuthenticated = useAuthStore((state) => Boolean(state.user));

  useEffect(() => {
    const onScroll = () => {
      setIsScrolled(window.scrollY > 20);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, {passive: true});
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (
        headerRef.current &&
        !headerRef.current.contains(event.target as Node)
      ) {
        setSearchOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  const docsHref = docsLink || '/pricing';
  const docsExternal = /^https?:\/\//i.test(docsHref);

  const quickDirectory = [
    {
      id: 'model-square',
      title: t('Model Square'),
      category: t('Catalog'),
      summary: t(
        'Explore available models, supported endpoints, and effective billing rates across groups.',
      ),
      href: '/pricing',
    },
    {
      id: 'playground',
      title: t('Playground'),
      category: t('Studio'),
      summary: t(
        'Test prompts, thinking traces, and protocol conversion interactively.',
      ),
      href: '/playground',
    },
    {
      id: 'rankings',
      title: t('Model Rankings'),
      category: t('Telemetry'),
      summary: t('Real-time model token share and request leaderboard'),
      href: '/rankings',
    },
    {
      id: 'api-keys',
      title: t('API Keys'),
      category: t('Access'),
      summary: t(
        'Issue scoped API tokens with subnet, model, and quota guardrails.',
      ),
      href: '/keys',
    },
    {
      id: 'traffic-flow',
      title: t('Traffic Sankey Flow'),
      category: t('Analytics'),
      summary: t(
        'Inspect end-to-end token routing across groups, models, and upstream channels.',
      ),
      href: '/dashboard/flow',
    },
  ];

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredDirectory = quickDirectory.filter((entry) => {
    if (!normalizedQuery) {
      return true;
    }
    return (
      entry.title.toLowerCase().includes(normalizedQuery) ||
      entry.summary.toLowerCase().includes(normalizedQuery) ||
      entry.category.toLowerCase().includes(normalizedQuery)
    );
  });

  const footerColumns = [
    {
      title: t('Platform'),
      links: [
        {label: t('Console'), href: '/dashboard', external: false},
        {label: t('Playground'), href: '/playground', external: false},
        {label: t('Model Square'), href: '/pricing', external: false},
        {label: t('Model Rankings'), href: '/rankings', external: false},
        {label: t('API Keys'), href: '/keys', external: false},
      ],
    },
    {
      title: t('Protocols'),
      links: [
        {
          label: 'OpenAI Chat (/v1/chat/completions)',
          href: '/pricing',
          external: false,
        },
        {
          label: 'OpenAI Responses (/v1/responses)',
          href: '/pricing',
          external: false,
        },
        {
          label: 'Anthropic Messages (/v1/messages)',
          href: '/pricing',
          external: false,
        },
        {
          label: 'Google Gemini (/v1beta)',
          href: '/pricing',
          external: false,
        },
      ],
    },
    {
      title: t('Developers'),
      links: [
        {
          label: t('Traffic Sankey Flow'),
          href: '/dashboard/flow',
          external: false,
        },
        {
          label: t('Usage Logs'),
          href: '/usage-logs/common',
          external: false,
        },
        {label: t('Audit Logs'), href: '/usage-logs/audit', external: false},
        {label: t('Wallet'), href: '/wallet', external: false},
        {label: t('Docs'), href: docsHref, external: docsExternal},
      ],
    },
    {
      title: t('Governance & Legal'),
      links: [
        {label: t('Security & Access'), href: '/security', external: false},
        {label: t('Profile'), href: '/profile', external: false},
        ...(userAgreementEnabled
          ? [
              {
                label: t('User Agreement'),
                href: '/user-agreement',
                external: false,
              },
            ]
          : []),
        ...(privacyPolicyEnabled
          ? [
              {
                label: t('Privacy Policy'),
                href: '/privacy-policy',
                external: false,
              },
            ]
          : []),
      ],
    },
  ];

  const showContainer = props.showMainContainer ?? true;
  const showFooter = props.showFooter ?? true;

  return (
    <div className="relative isolate flex min-h-dvh flex-col overflow-x-clip bg-surface text-ink">
      <header
        ref={headerRef}
        data-site-nav="true"
        className={`sticky top-0 z-40 border-b bg-surface/92 backdrop-blur-md transition-colors duration-200 ${
          isScrolled ? 'border-line' : 'border-transparent'
        }`}
      >
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-4 focus:z-50 focus:rounded-lg focus:bg-gc-slate focus:px-4 focus:py-2 focus:text-sm focus:text-gc-ivory"
        >
          {t('Skip to Main')}
        </a>

        <nav
          aria-label="Main"
          className="gc-container flex h-[72px] items-center justify-between gap-4 sm:h-[78px]"
        >
          {/* Left editorial wordmark */}
          <AppLink
            to="/"
            aria-label={systemName}
            data-compact={isScrolled}
            className="inline-flex items-center text-ink no-underline transition-opacity hover:opacity-80"
          >
            <span className="font-serif text-[22px] leading-7 font-medium tracking-[-0.02em] whitespace-nowrap">
              {systemName}
            </span>
          </AppLink>

          {/* Right action cluster: quick search, locale, theme, primary CTA */}
          <div className="flex items-center justify-end gap-2">
            {searchOpen ? (
              <div className="relative hidden md:block">
                <div className="flex h-8 w-60 items-center gap-2 rounded-full border border-line-strong bg-surface px-3 lg:w-68">
                  <SearchIcon className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder={t('Search models, studio, logs...')}
                    aria-label={t('Search site')}
                    className="w-full border-0 bg-transparent text-[13px] text-ink placeholder:text-ink-muted focus:outline-none"
                  />
                </div>

                <div
                  role="listbox"
                  aria-label={t('Quick navigation')}
                  className="absolute top-[calc(100%+10px)] right-0 z-50 max-h-80 w-84 overflow-y-auto rounded-2xl border border-line bg-surface p-2 shadow-lg"
                >
                  {filteredDirectory.length === 0 ? (
                    <p className="px-3 py-4 text-center text-[13px] text-ink-muted">
                      {t('No matching sections found.')}
                    </p>
                  ) : (
                    filteredDirectory.map((entry) => (
                      <AppLink
                        key={entry.id}
                        to={entry.href}
                        onClick={() => {
                          setSearchOpen(false);
                          setSearchQuery('');
                        }}
                        className="flex flex-col gap-0.5 rounded-xl px-3 py-2 no-underline transition-colors hover:bg-hover"
                      >
                        <span className="flex items-center justify-between gap-2 text-[13px] font-medium text-ink">
                          <span>{entry.title}</span>
                          <span className="font-mono text-[10px] tracking-[0.05em] text-ink-muted uppercase">
                            {entry.category}
                          </span>
                        </span>
                        <span className="text-[12px] text-ink-muted">
                          {entry.summary}
                        </span>
                      </AppLink>
                    ))
                  )}
                </div>
              </div>
            ) : null}

            <button
              type="button"
              aria-label={searchOpen ? t('Close search') : t('Search site')}
              aria-expanded={searchOpen}
              onClick={() => setSearchOpen((prev) => !prev)}
              className="gc-icon-btn hidden md:inline-flex"
            >
              {searchOpen ? <CloseIcon /> : <SearchIcon />}
            </button>

            <AppLink
              to="/pricing"
              aria-current={
                pathname === '/pricing' || pathname.startsWith('/pricing/')
                  ? 'page'
                  : undefined
              }
              className={`inline-flex items-center rounded-lg px-2.5 py-1.5 text-[14px] font-medium no-underline transition-colors ${
                pathname === '/pricing' || pathname.startsWith('/pricing/')
                  ? 'text-ink'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              {t('Models')}
            </AppLink>

            <AppLink
              to="/rankings"
              aria-current={
                pathname === '/rankings' || pathname.startsWith('/rankings/')
                  ? 'page'
                  : undefined
              }
              className={`inline-flex items-center rounded-lg px-2.5 py-1.5 text-[14px] font-medium no-underline transition-colors ${
                pathname === '/rankings' || pathname.startsWith('/rankings/')
                  ? 'text-ink'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              {t('Rankings')}
            </AppLink>

            {docsExternal ? (
              <a
                href={docsHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center rounded-lg px-2.5 py-1.5 text-[14px] font-medium text-ink-muted no-underline transition-colors hover:text-ink"
              >
                {t('Docs')}
              </a>
            ) : (
              <AppLink
                to={docsHref}
                aria-current={pathname === docsHref ? 'page' : undefined}
                className={`inline-flex items-center rounded-lg px-2.5 py-1.5 text-[14px] font-medium no-underline transition-colors ${
                  pathname === docsHref
                    ? 'text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {t('Docs')}
              </AppLink>
            )}

            <AppLink
              to={isAuthenticated ? '/dashboard' : '/signin'}
              className="gc-btn-primary ml-1 min-h-[2.125rem] px-3.5 py-1.5 text-[13.5px]"
            >
              {isAuthenticated ? t('Go to Dashboard') : t('Sign in')}
            </AppLink>
          </div>
        </nav>
      </header>

      <div id="main-content" className="flex-1">
        {showContainer ? (
          <main className="gc-container py-10">{props.children}</main>
        ) : (
          props.children
        )}
      </div>

      {showFooter && (
        <footer className="relative z-20 border-t border-gc-stone-750 bg-gc-slate text-gc-ivory">
          <div className="gc-container py-16 md:py-22">
            <div className="grid grid-cols-1 gap-y-12 lg:grid-cols-12 lg:gap-x-10">
              {/* Left editorial brand column */}
              <div className="lg:col-span-4">
                <AppLink
                  to="/"
                  className="inline-flex items-center text-gc-ivory no-underline transition-opacity hover:opacity-85"
                >
                  <span className="font-serif text-[22px] leading-7 font-medium tracking-[-0.02em]">
                    {systemName}
                  </span>
                </AppLink>
              </div>

              {/* Four editorial directory columns */}
              <div className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-4 lg:col-span-8">
                {footerColumns.map((column) => (
                  <div key={column.title}>
                    <h3 className="font-sans text-[12.5px] font-normal tracking-[0.02em] text-gc-stone-500">
                      {column.title}
                    </h3>
                    <ul className="mt-3.5 space-y-2.5">
                      {column.links.map((link) => {
                        const cls =
                          'inline-flex items-center gap-1 text-[14px] leading-[21px] text-gc-stone-300 no-underline transition-colors hover:text-gc-ivory';
                        if (link.external) {
                          return (
                            <li key={link.label}>
                              <a
                                href={link.href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={cls}
                              >
                                <span>{link.label}</span>
                                <ArrowUpRightIcon className="h-3 w-3 opacity-70" />
                              </a>
                            </li>
                          );
                        }
                        return (
                          <li key={link.label}>
                            <AppLink to={link.href} className={cls}>
                              {link.label}
                            </AppLink>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            </div>

            {/* Bottom footer bar: copyright & language/theme switchers */}
            <div className="mt-14 flex flex-col gap-4 border-t border-gc-stone-750/80 pt-6 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-[12.5px] leading-relaxed text-gc-stone-500">
                {footerHtml ? (
                  <div
                    dangerouslySetInnerHTML={{
                      __html: sanitizeInlineFooterHtml(footerHtml),
                    }}
                  />
                ) : (
                  <p>
                    © {new Date().getFullYear()} {systemName} ·{' '}
                    {t('Powerful API Management Platform')}
                  </p>
                )}
              </div>

              <div
                data-color-mode="dark"
                className="flex items-center gap-1.5 text-gc-stone-300"
              >
                <LanguageSwitcher />
                <ThemeSwitch />
              </div>
            </div>
          </div>
        </footer>
      )}
    </div>
  );
}
