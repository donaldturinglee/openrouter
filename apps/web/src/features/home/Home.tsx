import {
  ArrowRightRegular,
  CodeRegular,
  GlobeRegular,
  ShieldLockRegular,
  SparkleRegular,
} from '@gamecrafters/base-ui-icons';
import {
  Badge,
  Button,
  Card,
  Heading,
  Markdown,
  Text,
  useTheme,
} from '@gamecrafters/base-ui/react';
import {useCallback, useEffect, useRef, useState} from 'react';

import {AppLink} from '@/components/layout/AppLink';
import {PublicLayout} from '@/components/layout/PublicLayout';
import {IsolatedHtmlContent} from '@/features/home/IsolatedHtmlContent';
import {classifyHomeContentMode} from '@/features/home/contentFormat';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {fetchRevalidatedPublicContent} from '@/utilities/http';

const HOME_CONTENT_CACHE_KEY = 'home_page_content';

const PROTOCOL_DEMOS = [
  {
    id: 'chat',
    label: 'Chat',
    endpoint: 'POST /v1/chat/completions',
    snippet: `curl https://gateway.example.com/v1/chat/completions \\
  -H "Authorization: Bearer sk-..." \\
  -d '{"model":"gpt-5","messages":[{"role":"user","content":"Hello!"}]}'`,
  },
  {
    id: 'responses',
    label: 'Responses',
    endpoint: 'POST /v1/responses',
    snippet: `curl https://gateway.example.com/v1/responses \\
  -H "Authorization: Bearer sk-..." \\
  -d '{"model":"gpt-5","input":"Summarize unified AI routing."}'`,
  },
  {
    id: 'claude',
    label: 'Claude',
    endpoint: 'POST /v1/messages',
    snippet: `curl https://gateway.example.com/v1/messages \\
  -H "x-api-key: sk-..." \\
  -H "anthropic-version: 2023-06-01" \\
  -d '{"model":"claude-sonnet-4-5-20250929","max_tokens":1024,"messages":[{"role":"user","content":"Hi"}]}'`,
  },
  {
    id: 'gemini',
    label: 'Gemini',
    endpoint: 'POST /v1beta/models/gemini-2.5-pro:generateContent',
    snippet: `curl "https://gateway.example.com/v1beta/models/gemini-2.5-pro:generateContent" \\
  -H "x-goog-api-key: sk-..." \\
  -d '{"contents":[{"parts":[{"text":"Explain protocol conversion"}]}]}'`,
  },
] as const;

function readInitialCachedHomeContent(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  try {
    return localStorage.getItem(HOME_CONTENT_CACHE_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * Public home page (`/`) supporting 4 rendering modes:
 * 1. Default marketing page (when `HomePageContent` is empty)
 * 2. Markdown content (`@gamecrafters/base-ui` `<Markdown>`)
 * 3. Isolated Shadow DOM HTML (`IsolatedHtmlContent`)
 * 4. External URL `<iframe>` synchronized via `themeMode` & `lang` `postMessage`
 */
export function Home(props: {overrideContent?: string} = {}) {
  const {language, t} = useTranslation();
  const {colorScheme} = useTheme();
  const resolvedTheme = colorScheme === 'dark' ? 'dark' : 'light';

  const systemName = useSystemConfigStore((state) => state.systemName);
  const footerHtml = useSystemConfigStore((state) => state.footerHtml);
  const userAgreementEnabled = useSystemConfigStore(
    (state) => state.userAgreementEnabled,
  );
  const privacyPolicyEnabled = useSystemConfigStore(
    (state) => state.privacyPolicyEnabled,
  );
  const isAuthenticated = useAuthStore((state) => Boolean(state.user));

  const [fetchedContent, setFetchedContent] = useState<string>(() =>
    props.overrideContent !== undefined
      ? props.overrideContent
      : readInitialCachedHomeContent(),
  );
  const [activeTab, setActiveTab] = useState<string>('chat');
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const effectiveContent =
    props.overrideContent !== undefined
      ? props.overrideContent
      : fetchedContent;
  const mode = classifyHomeContentMode(effectiveContent);

  useEffect(() => {
    if (props.overrideContent !== undefined) {
      return;
    }
    let cancelled = false;
    void fetchRevalidatedPublicContent('/api/home_page_content')
      .then((nextContent) => {
        if (cancelled) {
          return;
        }
        setFetchedContent(nextContent);
        try {
          if (nextContent) {
            localStorage.setItem(HOME_CONTENT_CACHE_KEY, nextContent);
          } else {
            localStorage.removeItem(HOME_CONTENT_CACHE_KEY);
          }
        } catch {
          // Ignore storage quota errors.
        }
      })
      .catch(() => {
        // Keep cached or default marketing view when offline or standalone.
      });
    return () => {
      cancelled = true;
    };
  }, [props.overrideContent]);

  const syncIframePreferences = useCallback(() => {
    try {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow) {
        return;
      }
      targetWindow.postMessage({themeMode: resolvedTheme}, '*');
      targetWindow.postMessage({lang: language}, '*');
    } catch {
      // Cross-origin frames may reject postMessage while navigating.
    }
  }, [language, resolvedTheme]);

  useEffect(() => {
    if (mode === 'iframe') {
      syncIframePreferences();
    }
  }, [mode, syncIframePreferences]);

  if (mode === 'iframe') {
    return (
      <PublicLayout showMainContainer={false}>
        <iframe
          ref={iframeRef}
          src={effectiveContent.trim()}
          title={t('Custom Home Page')}
          className="h-dvh w-full border-none"
          sandbox="allow-forms allow-popups allow-popups-to-escape-sandbox allow-scripts allow-top-navigation-by-user-activation"
          onLoad={syncIframePreferences}
        />
      </PublicLayout>
    );
  }

  if (mode === 'html') {
    return (
      <PublicLayout showMainContainer={false}>
        <IsolatedHtmlContent
          content={effectiveContent}
          className="custom-home-content"
        />
      </PublicLayout>
    );
  }

  if (mode === 'markdown') {
    return (
      <PublicLayout>
        <div className="mx-auto max-w-5xl py-6" data-testid="markdown-home">
          <Markdown>{effectiveContent}</Markdown>
        </div>
      </PublicLayout>
    );
  }

  const currentDemo =
    PROTOCOL_DEMOS.find((item) => item.id === activeTab) ?? PROTOCOL_DEMOS[0];

  return (
    <PublicLayout showMainContainer={false}>
      <main>
        {/* Hero */}
        <section className="border-b border-line py-16 sm:py-24">
          <div className="mx-auto grid max-w-7xl items-center gap-12 px-4 sm:px-6 lg:grid-cols-2">
            <div className="space-y-6">
              <Badge variant="accent" leadingVisual={SparkleRegular}>
                {t('AI Application Infrastructure Foundation')}
              </Badge>
              <Heading as="h1" size="large" className="tracking-tight">
                {systemName}
              </Heading>
              <Heading as="h2" size="medium" className="text-ink-muted">
                {t('Unified API Gateway for')} {t('Vast Range of AI Models')}
              </Heading>
              <Text as="p" size="large" className="block text-ink-muted">
                {t(
                  'Access a vast selection of models via a standard, unified API protocol. Power AI applications, manage digital assets, and connect the Future.',
                )}
              </Text>
              <div className="flex flex-wrap items-center gap-3 pt-2">
                <Button
                  as={AppLink}
                  to={isAuthenticated ? '/dashboard' : '/sign-up'}
                  variant="primary"
                  size="large"
                  trailingVisual={ArrowRightRegular}
                >
                  {isAuthenticated ? t('Go to Dashboard') : t('Get Started')}
                </Button>
                <Button
                  as={AppLink}
                  to="/pricing"
                  variant="default"
                  size="large"
                >
                  {t('View Pricing')}
                </Button>
              </div>
            </div>

            <Card padding="normal" className="overflow-hidden">
              <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-line pb-3">
                {PROTOCOL_DEMOS.map((demo) => (
                  <Button
                    key={demo.id}
                    size="small"
                    variant={demo.id === activeTab ? 'primary' : 'invisible'}
                    onClick={() => setActiveTab(demo.id)}
                  >
                    {demo.label}
                  </Button>
                ))}
              </div>
              <Text
                as="p"
                size="small"
                weight="semibold"
                className="mb-2 block font-mono text-accent"
              >
                {currentDemo.endpoint}
              </Text>
              <pre className="overflow-x-auto rounded-md bg-canvas p-4 font-mono text-xs leading-relaxed text-ink">
                <code>{currentDemo.snippet}</code>
              </pre>
            </Card>
          </div>
        </section>

        {/* Stats */}
        <section className="border-b border-line bg-canvas/50 py-12">
          <div className="mx-auto grid max-w-7xl grid-cols-2 gap-6 px-4 sm:px-6 md:grid-cols-4">
            {[
              {stat: '50+', label: t('upstream services integrated')},
              {stat: '100+', label: t('model billing support')},
              {stat: '50+', label: t('compatible API routes')},
              {stat: '10+', label: t('scheduling controls')},
            ].map((item) => (
              <div key={item.label} className="text-center">
                <Heading as="h2" size="large">
                  {item.stat}
                </Heading>
                <Text as="p" size="small" className="mt-1 block text-ink-muted">
                  {item.label}
                </Text>
              </div>
            ))}
          </div>
        </section>

        {/* Core Features */}
        <section className="py-16 sm:py-20">
          <div className="mx-auto max-w-7xl px-4 sm:px-6">
            <div className="mb-12 max-w-2xl space-y-2">
              <Badge variant="outline">{t('Core Features')}</Badge>
              <Heading as="h2" size="medium">
                {t('Built for developers, designed for scale')}
              </Heading>
            </div>

            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
              {[
                {
                  icon: SparkleRegular,
                  title: t('Lightning Fast'),
                  desc: t(
                    'Optimized network architecture ensures millisecond response times',
                  ),
                },
                {
                  icon: ShieldLockRegular,
                  title: t('Secure & Reliable'),
                  desc: t(
                    'Enterprise-grade security with comprehensive permission management',
                  ),
                },
                {
                  icon: GlobeRegular,
                  title: t('Global Coverage'),
                  desc: t('Multi-region deployment for stable global access'),
                },
                {
                  icon: CodeRegular,
                  title: t('Developer Friendly'),
                  desc: t(
                    'Compatible API routes for common AI application workflows',
                  ),
                },
              ].map((feature) => {
                const Icon = feature.icon;
                return (
                  <Card key={feature.title} padding="normal">
                    <div className="space-y-3">
                      <span className="inline-flex size-10 items-center justify-center rounded-lg bg-accent-muted text-accent">
                        <Icon size={20} />
                      </span>
                      <Heading as="h3" size="small">
                        {feature.title}
                      </Heading>
                      <Text
                        as="p"
                        size="small"
                        className="block text-ink-muted"
                      >
                        {feature.desc}
                      </Text>
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>
        </section>

        {/* How It Works */}
        <section className="border-t border-line bg-canvas/40 py-16">
          <div className="mx-auto max-w-7xl px-4 sm:px-6">
            <Heading as="h2" size="medium" className="mb-8">
              {t('How It Works')} — {t('Three steps to get started')}
            </Heading>
            <div className="grid gap-6 md:grid-cols-3">
              {[
                {
                  step: '01',
                  title: t('Configure'),
                  desc: t(
                    'Add your API keys, set up channels and configure access permissions',
                  ),
                },
                {
                  step: '02',
                  title: t('Connect'),
                  desc: t(
                    'Connect through OpenAI, Claude, Gemini, and other compatible API routes',
                  ),
                },
                {
                  step: '03',
                  title: t('Monitor'),
                  desc: t(
                    'Track usage, costs and performance with real-time analytics',
                  ),
                },
              ].map((item) => (
                <Card key={item.step} padding="normal">
                  <Badge variant="primary" size="small">
                    {item.step}
                  </Badge>
                  <Heading as="h3" size="small" className="mt-3">
                    {item.title}
                  </Heading>
                  <Text
                    as="p"
                    size="small"
                    className="mt-2 block text-ink-muted"
                  >
                    {item.desc}
                  </Text>
                </Card>
              ))}
            </div>
          </div>
        </section>

        {/* CTA */}
        {!isAuthenticated && (
          <section className="border-t border-line py-16 text-center">
            <div className="mx-auto max-w-3xl space-y-4 px-4">
              <Heading as="h2" size="medium">
                {t('Ready to simplify your AI integration?')}
              </Heading>
              <Text as="p" className="block text-ink-muted">
                {t(
                  'Deploy your own gateway and start routing requests through your configured upstream services.',
                )}
              </Text>
              <div className="flex justify-center gap-3 pt-2">
                <Button as={AppLink} to="/sign-up" variant="primary">
                  {t('Get Started')}
                </Button>
                <Button as={AppLink} to="/pricing" variant="default">
                  {t('View Pricing')}
                </Button>
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-line py-8">
        <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-4 px-4 sm:flex-row sm:px-6">
          {footerHtml ? (
            <div
              className="text-sm text-ink-muted"
              dangerouslySetInnerHTML={{
                __html: IsolatedHtmlSafeInline(footerHtml),
              }}
            />
          ) : (
            <Text size="small" className="text-ink-muted">
              © {new Date().getFullYear()} {systemName} ·{' '}
              {t('Powerful API Management Platform')}
            </Text>
          )}
          <div className="flex items-center gap-4 text-sm">
            {userAgreementEnabled && (
              <AppLink
                to="/user-agreement"
                className="text-ink-muted hover:text-ink"
              >
                {t('User Agreement')}
              </AppLink>
            )}
            {privacyPolicyEnabled && (
              <AppLink
                to="/privacy-policy"
                className="text-ink-muted hover:text-ink"
              >
                {t('Privacy Policy')}
              </AppLink>
            )}
          </div>
        </div>
      </footer>
    </PublicLayout>
  );
}

function IsolatedHtmlSafeInline(raw: string): string {
  return raw.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '');
}
