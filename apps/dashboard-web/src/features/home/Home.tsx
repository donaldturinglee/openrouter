import {Markdown, useTheme} from '@gamecrafters/base-ui/react';
import {useCallback, useEffect, useRef, useState, type FormEvent} from 'react';

import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  EditorialPlate,
  PlusIcon,
  SparkIcon,
} from '@/components/editorial/EditorialVisuals';
import {AppLink} from '@/components/layout/AppLink';
import {PublicLayout} from '@/components/layout/PublicLayout';
import {IsolatedHtmlContent} from '@/features/home/IsolatedHtmlContent';
import {classifyHomeContentMode} from '@/features/home/contentFormat';
import {
  DEFAULT_ANNOUNCEMENTS,
  FEATURED_MODELS,
  HERO_PROMPT_SUGGESTIONS,
  HOME_FAQS,
  OPENROUTER_PILLARS,
} from '@/features/home/homeEditorialData';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {fetchRevalidatedPublicContent} from '@/utilities/http';

const HOME_CONTENT_CACHE_KEY = 'home_page_content';
type CodeLang = 'curl' | 'ts' | 'py';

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
 * Preserves all 4 custom home rendering modes (`marketing`, `markdown`, `html`, `iframe`).
 */
export function Home(props: {overrideContent?: string} = {}) {
  const {language, t} = useTranslation();
  const {colorScheme} = useTheme();
  const resolvedTheme = colorScheme === 'dark' ? 'dark' : 'light';

  const systemName = useSystemConfigStore((state) => state.systemName);
  const docsLink = useSystemConfigStore((state) => state.docsLink);
  const serverAddress = useSystemConfigStore((state) => state.serverAddress);
  const isAuthenticated = useAuthStore((state) => Boolean(state.user));

  const [fetchedContent, setFetchedContent] = useState<string>(() =>
    props.overrideContent !== undefined
      ? props.overrideContent
      : readInitialCachedHomeContent(),
  );
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  // OpenRouter.ai Hero Prompt Router & Featured Model state
  const [selectedFeaturedIndex, setSelectedFeaturedIndex] = useState<number>(0);
  const [heroPrompt, setHeroPrompt] = useState<string>('');

  // Section 3: 3-Step Drop-In SDK Quickstart state
  const codeExampleRef = useRef<HTMLDivElement>(null);
  const [codeLang, setCodeLang] = useState<CodeLang>('ts');
  const [copiedCode, setCopiedCode] = useState<boolean>(false);

  const [openFaqId, setOpenFaqId] = useState<string | null>(HOME_FAQS[0]!.id);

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
      <PublicLayout showMainContainer={false} showFooter={false}>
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
      <PublicLayout showMainContainer={false} showFooter={false}>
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

  const gatewayBaseUrl =
    serverAddress?.trim() ||
    (typeof window !== 'undefined' && window.location.origin !== 'null'
      ? window.location.origin
      : 'https://gateway.openrouter.local');

  const activeFeatured =
    FEATURED_MODELS[selectedFeaturedIndex] ?? FEATURED_MODELS[0]!;
  const effectivePromptForSnippet =
    heroPrompt.trim() || t(HERO_PROMPT_SUGGESTIONS[0]!);

  const activeCodeSnippet =
    codeLang === 'curl'
      ? activeFeatured.buildCurl(
          gatewayBaseUrl,
          activeFeatured.id,
          effectivePromptForSnippet,
        )
      : codeLang === 'ts'
        ? activeFeatured.buildTs(
            gatewayBaseUrl,
            activeFeatured.id,
            effectivePromptForSnippet,
          )
        : activeFeatured.buildPy(
            gatewayBaseUrl,
            activeFeatured.id,
            effectivePromptForSnippet,
          );

  const handleHeroPromptSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    codeExampleRef.current?.focus();
  };

  const handleCopySnippet = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(activeCodeSnippet);
      }
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    }
  };

  const docsHref = docsLink || '/#quickstart';
  const docsExternal = /^https?:\/\//i.test(docsHref);

  // Routing curve Y target matching the selected Featured Model card (0, 1, 2)
  const curveTargetY =
    selectedFeaturedIndex === 0 ? 54 : selectedFeaturedIndex === 1 ? 168 : 282;

  return (
    <PublicLayout showMainContainer={false}>
      <main>
        {/* Section 1: OpenRouter.ai Split Hero — "The Unified Interface For LLMs" + Prompt Box & Featured Models */}
        <section className="pt-8 pb-12 sm:pt-14 sm:pb-18">
          <div className="gc-container">
            <div className="grid grid-cols-1 items-center gap-10 lg:grid-cols-12 lg:gap-8">
              {/* Left Column: Headline, Subheadline, Interactive Prompt Bar & Quick Actions */}
              <div className="lg:col-span-7">
                <div className="inline-flex items-center gap-2 rounded-full border border-line bg-canvas px-3 py-1 font-mono text-[11.5px] tracking-[0.03em] text-ink-muted">
                  <SparkIcon className="h-3 w-3 text-gc-clay" />
                  <span>
                    {systemName} · {t('LLM Router')}
                  </span>
                </div>

                <h1
                  aria-label={systemName}
                  className="mt-5 font-serif text-[clamp(2.35rem,4.5vw,3.95rem)] leading-[1.06] font-normal tracking-[-0.02em] text-ink"
                >
                  <span className="block">
                    {t('The Unified Interface For LLMs')}
                  </span>
                  <span className="sr-only"> {systemName}</span>
                </h1>

                <p className="mt-4 max-w-xl font-sans text-[clamp(1.05rem,1.5vw,1.225rem)] leading-[1.52] text-ink-muted">
                  {t('Better prices')},{' '}
                  <AppLink
                    to="/dashboard/flow"
                    className="text-ink underline decoration-line-strong underline-offset-4 transition-colors hover:text-accent"
                  >
                    {t('better uptime')}
                  </AppLink>
                  .
                </p>

                {/* OpenRouter.ai Signature Interactive Message / Routing Input Card */}
                <form
                  onSubmit={handleHeroPromptSubmit}
                  className="gc-editorial-card mt-7 rounded-2xl p-2.5 shadow-xs transition-colors focus-within:border-line-strong sm:p-3"
                >
                  <div className="flex items-center justify-between gap-2 px-2 pb-2 text-[12px] text-ink-muted">
                    <span className="inline-flex items-center gap-1.5 font-mono">
                      <span className="inline-block size-2 rounded-full bg-gc-clay" />
                      <span>{t('Model')}:</span>
                      <strong
                        data-testid="hero-routed-model"
                        className="font-semibold text-ink"
                      >
                        {activeFeatured.displayName}
                      </strong>
                    </span>
                    <span className="hidden font-mono text-[11px] sm:inline">
                      {activeFeatured.provider}
                    </span>
                  </div>

                  <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-2 sm:flex-row sm:items-center">
                    <label htmlFor="openrouter-hero-prompt" className="sr-only">
                      {t('Enter a prompt for the code example')}
                    </label>
                    <input
                      id="openrouter-hero-prompt"
                      type="text"
                      value={heroPrompt}
                      onChange={(event) => setHeroPrompt(event.target.value)}
                      placeholder={t('Enter a prompt for the code example')}
                      className="h-9 w-full flex-1 border-0 bg-transparent px-2.5 text-[14.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                    />
                    <button
                      type="submit"
                      aria-controls="sdk-example"
                      className="gc-btn-primary min-h-[2.25rem] shrink-0 px-4 py-1.5 text-[13.5px]"
                    >
                      <span>{t('View code')}</span>
                      <ArrowRightIcon className="h-4 w-4" />
                    </button>
                  </div>

                  {/* Quick prompt suggestion pills */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 px-1">
                    {HERO_PROMPT_SUGGESTIONS.map((suggestion) => (
                      <button
                        key={suggestion}
                        type="button"
                        onClick={() => setHeroPrompt(t(suggestion))}
                        className="cursor-pointer rounded-full border border-line bg-surface px-2.5 py-1 text-left text-[11.5px] text-ink-muted transition-colors hover:border-line-strong hover:text-ink"
                      >
                        {t(suggestion)}
                      </button>
                    ))}
                  </div>
                </form>

                {/* Primary Hero CTAs */}
                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <AppLink
                    to={isAuthenticated ? '/keys' : '/signin'}
                    className="gc-btn-primary"
                  >
                    <span>
                      {isAuthenticated ? t('Get API Key') : t('Get Started')}
                    </span>
                    <ArrowRightIcon className="h-4 w-4" />
                  </AppLink>

                  <AppLink to="/#quickstart" className="gc-btn-secondary">
                    <span>{t('Quickstart')}</span>
                  </AppLink>
                </div>
              </div>

              {/* Right Column: OpenRouter.ai "Featured Models" Stack with Routing Curves */}
              <div className="relative lg:col-span-5">
                <div className="flex items-center justify-between pb-3">
                  <span className="font-sans text-[13.5px] font-semibold text-ink">
                    {t('SDK examples')}
                  </span>
                </div>

                <div className="relative flex items-center">
                  {/* Decorative OpenRouter-style routing bezier curves (desktop lg+) */}
                  <svg
                    viewBox="0 0 56 336"
                    fill="none"
                    aria-hidden="true"
                    className="hidden h-[336px] w-12 shrink-0 text-line-strong lg:block"
                  >
                    {[54, 168, 282].map((targetY) => (
                      <path
                        key={targetY}
                        d={`M 0 168 C 28 168, 28 ${targetY}, 54 ${targetY}`}
                        stroke="currentColor"
                        strokeWidth="1.25"
                        strokeDasharray="3 3"
                        opacity="0.65"
                      />
                    ))}
                    <path
                      d={`M 0 168 C 28 168, 28 ${curveTargetY}, 54 ${curveTargetY}`}
                      stroke="#d97757"
                      strokeWidth="2"
                    />
                    <circle cx="3" cy="168" r="3" fill="#d97757" />
                    <circle cx="53" cy={curveTargetY} r="3.5" fill="#d97757" />
                  </svg>

                  <div className="flex w-full flex-col gap-3">
                    {FEATURED_MODELS.map((model, idx) => {
                      const selected = idx === selectedFeaturedIndex;
                      return (
                        <div
                          key={model.id}
                          onClick={() => setSelectedFeaturedIndex(idx)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedFeaturedIndex(idx);
                            }
                          }}
                          role="button"
                          tabIndex={0}
                          aria-pressed={selected}
                          data-testid={`featured-model-${model.id}`}
                          className={`gc-editorial-card cursor-pointer p-4 transition-all ${
                            selected
                              ? 'border-gc-clay ring-1 ring-gc-clay/40'
                              : 'hover:border-line-strong'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-sans text-[15.5px] font-bold text-ink">
                                  {model.displayName}
                                </span>
                              </div>
                              <p className="mt-0.5 text-[12px] text-ink-muted">
                                {t('by')}{' '}
                                <span className="font-medium text-ink">
                                  {model.provider}
                                </span>
                              </p>
                            </div>
                            {selected && (
                              <CheckIcon className="h-5 w-5 text-accent" />
                            )}
                          </div>
                          <p className="mt-2 truncate font-mono text-xs text-ink-muted">
                            {model.id}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 3: OpenRouter.ai 3-Step Onboarding Strip + Drop-In SDK Code Preview */}
        <section
          id="quickstart"
          aria-labelledby="quickstart-heading"
          className="py-14 sm:py-20"
        >
          <div className="gc-container">
            <div className="gc-eyebrow-bar">
              <span id="quickstart-heading">{t('Get Started in 3 Steps')}</span>
              <span className="font-mono text-[11.5px] font-normal text-ink-muted">
                {t('Fully OpenAI, Anthropic & Gemini SDK compatible')}
              </span>
            </div>

            {/* 3 Horizontal Steps matching openrouter.ai */}
            <div className="mt-8 grid grid-cols-1 gap-5 lg:grid-cols-3">
              <article className="gc-editorial-card flex flex-col justify-between p-6 sm:p-7">
                <div>
                  <div className="flex items-center gap-3">
                    <span className="inline-flex size-7 items-center justify-center rounded-full bg-gc-slate font-mono text-xs font-semibold text-gc-ivory">
                      1
                    </span>
                    <h3 className="font-sans text-[18.5px] font-bold text-ink">
                      {t('Sign in')}
                    </h3>
                  </div>
                  <p className="mt-3 text-[14.5px] leading-relaxed text-ink-muted">
                    {t(
                      'Sign in with your email and password, a passkey, or a linked account. Contact your administrator if you need access.',
                    )}
                  </p>
                </div>

                <div className="mt-6 flex flex-wrap gap-2 rounded-xl border border-line bg-surface p-3 font-mono text-[11.5px] text-ink-muted">
                  <span className="rounded-md bg-canvas px-2 py-1 text-ink">
                    OAuth / SSO
                  </span>
                  <span className="rounded-md bg-canvas px-2 py-1 text-ink">
                    {t('Passkey')}
                  </span>
                  <span className="rounded-md bg-canvas px-2 py-1 text-ink">
                    {t('Email')}
                  </span>
                </div>
              </article>

              <article className="gc-editorial-card flex flex-col justify-between p-6 sm:p-7">
                <div>
                  <div className="flex items-center gap-3">
                    <span className="inline-flex size-7 items-center justify-center rounded-full bg-gc-slate font-mono text-xs font-semibold text-gc-ivory">
                      2
                    </span>
                    <h3 className="font-sans text-[18.5px] font-bold text-ink">
                      {t('Track model usage')}
                    </h3>
                  </div>
                  <p className="mt-3 text-[14.5px] leading-relaxed text-ink-muted">
                    {t(
                      'Track requests and estimated costs by model and provider.',
                    )}
                  </p>
                </div>

                <div className="mt-6 flex items-center justify-between rounded-xl border border-line bg-surface px-3.5 py-3 text-[12.5px]">
                  <span className="text-ink-muted">{t('Usage display')}</span>
                  <span className="font-mono font-semibold text-ink">
                    USD · CNY · {t('Quota')}
                  </span>
                </div>
              </article>

              <article className="gc-editorial-card flex flex-col justify-between p-6 sm:p-7">
                <div>
                  <div className="flex items-center gap-3">
                    <span className="inline-flex size-7 items-center justify-center rounded-full bg-gc-clay font-mono text-xs font-semibold text-gc-slate">
                      3
                    </span>
                    <h3 className="font-sans text-[18.5px] font-bold text-ink">
                      {t('Get your API key')}
                    </h3>
                  </div>
                  <p className="mt-3 text-[14.5px] leading-relaxed text-ink-muted">
                    {t(
                      'Create a scoped API key with CIDR & model guardrails, point baseURL at your gateway, and route to any model immediately.',
                    )}
                  </p>
                </div>

                <div className="mt-6 flex items-center justify-between rounded-xl border border-line bg-surface px-3.5 py-3 font-mono text-[12px]">
                  <span className="truncate text-ink">
                    OPENROUTER_API_KEY=sk-••••••••••••
                  </span>
                  <AppLink
                    to="/keys"
                    className="shrink-0 text-accent no-underline hover:underline"
                  >
                    {t('Create')} →
                  </AppLink>
                </div>
              </article>
            </div>

            {/* Deep Slate Drop-In SDK Switcher reacting to selected Featured Model & Hero Prompt */}
            <div
              id="sdk-example"
              ref={codeExampleRef}
              tabIndex={-1}
              role="region"
              aria-label={t('Code example')}
              className="mt-6 scroll-mt-24 overflow-hidden rounded-2xl border border-gc-stone-750 bg-gc-slate text-gc-ivory"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gc-stone-700/80 bg-gc-slate-900 px-4 py-3 sm:px-6">
                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      ['ts', 'TypeScript'],
                      ['py', 'Python'],
                      ['curl', 'cURL'],
                    ] as const
                  ).map(([langKey, label]) => (
                    <button
                      key={langKey}
                      type="button"
                      onClick={() => setCodeLang(langKey)}
                      className={`cursor-pointer rounded-md px-3 py-1 font-mono text-[12px] transition-colors ${
                        codeLang === langKey
                          ? 'bg-gc-ivory font-semibold text-gc-slate'
                          : 'bg-gc-slate-800 text-gc-stone-400 hover:text-gc-ivory'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                  <span className="hidden pl-2 font-mono text-[12px] text-gc-oat sm:inline">
                    {activeFeatured.endpoint}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => void handleCopySnippet()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-gc-stone-700 bg-gc-slate-800 px-3 py-1 text-[12px] text-gc-ivory transition-colors hover:border-gc-stone-500"
                >
                  {copiedCode ? (
                    <>
                      <CheckIcon className="h-3.5 w-3.5 text-gc-cactus" />
                      <span>{t('Copied')}</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon className="h-3.5 w-3.5" />
                      <span>{t('Copy snippet')}</span>
                    </>
                  )}
                </button>
              </div>

              <pre
                data-testid="home-quickstart-code"
                className="overflow-x-auto p-4 font-mono text-[12.5px] leading-relaxed text-gc-stone-200 sm:p-6"
              >
                <code>{activeCodeSnippet}</code>
              </pre>
            </div>
          </div>
        </section>

        {/* Section 4: OpenRouter.ai 4 Core Architectural Pillars (2×2 Grid with Editorial Mineral Plates) */}
        <section
          id="pillars"
          aria-labelledby="pillars-heading"
          className="py-12 sm:py-18"
        >
          <div className="gc-container">
            <div className="gc-eyebrow-bar">
              <span id="pillars-heading">{t('Why Route Through One API')}</span>
              <span className="font-mono text-[11.5px] font-normal text-ink-muted">
                {t('Availability · Economics · Governance')}
              </span>
            </div>

            <div className="mt-8 grid grid-cols-1 gap-6 md:grid-cols-2">
              {OPENROUTER_PILLARS.map((pillar) => (
                <article
                  key={pillar.id}
                  className="gc-editorial-card flex flex-col justify-between p-6 sm:p-8"
                >
                  <div>
                    <div className="mb-4 flex items-center justify-between text-[12.5px] text-ink-muted">
                      <span className="font-mono tracking-[0.05em] uppercase">
                        {t(pillar.eyebrow)}
                      </span>
                    </div>

                    <EditorialPlate
                      tone={pillar.tone}
                      motif={pillar.motif}
                      aspect="landscape"
                    />

                    <h3 className="mt-6 font-serif text-[clamp(1.5rem,2.2vw,1.9rem)] leading-snug font-normal text-ink">
                      {t(pillar.title)}
                    </h3>
                    <p className="mt-2.5 text-[14.75px] leading-[1.58] text-ink-muted">
                      {t(pillar.description)}
                    </p>
                  </div>

                  <div className="mt-6 border-t border-line pt-4">
                    <AppLink
                      to={pillar.ctaTo}
                      className="inline-flex items-center gap-1.5 font-sans text-[14px] font-semibold text-ink no-underline transition-colors hover:text-accent"
                    >
                      <span>{t(pillar.ctaLabel)}</span>
                      <ArrowRightIcon className="h-4 w-4" />
                    </AppLink>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section
          id="announcements"
          aria-labelledby="announcements-heading"
          className="py-14 sm:py-20"
        >
          <div className="gc-container">
            <div className="gc-eyebrow-bar">
              <span id="announcements-heading">
                {t('Recent Announcements')}
              </span>
              {docsExternal ? (
                <a
                  href={docsHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-sans text-[12.5px] font-medium text-ink-muted no-underline hover:text-ink"
                >
                  <span>{t('Explore Docs')}</span>
                  <ArrowUpRightIcon className="h-3.5 w-3.5" />
                </a>
              ) : (
                <AppLink
                  to={docsHref}
                  className="inline-flex items-center gap-1 font-sans text-[12.5px] font-medium text-ink-muted no-underline hover:text-ink"
                >
                  <span>{t('Explore Docs')}</span>
                  <ArrowRightIcon className="h-3.5 w-3.5" />
                </AppLink>
              )}
            </div>

            <div className="mt-5 grid gap-4 md:grid-cols-2">
              {DEFAULT_ANNOUNCEMENTS.map((item) => (
                <AppLink
                  key={item.id}
                  to={item.to}
                  className="gc-editorial-card group block p-5 no-underline transition-colors hover:border-line-strong sm:p-6"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-ink-muted">
                    <span>{item.date}</span>
                    <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-ink">
                      {item.tag}
                    </span>
                  </div>
                  <h3 className="mt-2.5 font-sans text-[16.5px] leading-snug font-bold text-ink transition-colors group-hover:text-accent">
                    {t(item.title)}
                  </h3>
                  <p className="mt-2 text-[13.5px] leading-relaxed text-ink-muted">
                    {t(item.summary)}
                  </p>
                </AppLink>
              ))}
            </div>
          </div>
        </section>

        {/* Section 6: FAQ Accordion + Pre-Footer CTA */}
        <section
          id="faq"
          aria-labelledby="faq-heading"
          className="border-t border-line py-14 sm:py-20"
        >
          <div className="gc-container">
            <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
              <div className="lg:col-span-4">
                <h2
                  id="faq-heading"
                  className="font-serif text-[clamp(1.8rem,2.7vw,2.4rem)] leading-tight font-normal text-ink"
                >
                  {t('Frequently asked questions')}
                </h2>
                <p className="mt-3 text-[14.5px] leading-relaxed text-ink-muted">
                  {t(
                    'Answers on drop-in SDK migration, multi-provider failover, BYOK channels, and privacy policies.',
                  )}
                </p>
              </div>

              <div className="border-b border-line lg:col-span-8">
                {HOME_FAQS.map((faq) => {
                  const open = openFaqId === faq.id;
                  return (
                    <div key={faq.id} className="border-t border-line">
                      <h3>
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={() =>
                            setOpenFaqId((prev) =>
                              prev === faq.id ? null : faq.id,
                            )
                          }
                          className="flex w-full cursor-pointer items-center justify-between gap-4 py-5 text-left font-sans text-[16.5px] font-semibold text-ink transition-opacity hover:opacity-80"
                        >
                          <span>{t(faq.question)}</span>
                          <PlusIcon
                            className={`h-4 w-4 shrink-0 text-ink-muted transition-transform duration-150 ${
                              open ? 'rotate-45 text-ink' : ''
                            }`}
                          />
                        </button>
                      </h3>
                      {open && (
                        <p className="pb-5 text-[14.75px] leading-relaxed text-ink-muted">
                          {t(faq.answer)}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="gc-editorial-card mt-18 rounded-3xl px-6 py-12 text-center sm:px-12 sm:py-16">
              <p className="font-mono text-[11.5px] tracking-[0.08em] text-ink-muted uppercase">
                {t('The Unified Interface For LLMs')}
              </p>
              <h2 className="mt-3 font-serif text-[clamp(1.75rem,3.5vw,3rem)] leading-[1.12] font-normal text-ink">
                {t('Start routing with')} {systemName}
              </h2>
              <p className="mx-auto mt-3 max-w-xl text-[15px] leading-relaxed text-ink-muted">
                {t(
                  'One API key for hundreds of models, automatic multi-provider failover, and real-time cost & latency telemetry.',
                )}
              </p>
              <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
                <AppLink
                  to={isAuthenticated ? '/keys' : '/signin'}
                  className="gc-btn-primary"
                >
                  <span>
                    {isAuthenticated ? t('Get API Key') : t('Sign in')}
                  </span>
                  <ArrowRightIcon className="h-4 w-4" />
                </AppLink>
                <AppLink to="/#quickstart" className="gc-btn-secondary">
                  <span>{t('Quickstart')}</span>
                </AppLink>
              </div>
            </div>
          </div>
        </section>
      </main>
    </PublicLayout>
  );
}
