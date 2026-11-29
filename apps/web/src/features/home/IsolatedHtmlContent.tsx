import DOMPurify from 'dompurify';
import {useEffect, useRef} from 'react';

/** Sanitizes and hardens custom HTML before mounting inside an isolated Shadow DOM. */
function sanitizeIsolatedHtml(rawHtml: string): string {
  const sanitized = DOMPurify.sanitize(rawHtml, {
    ADD_TAGS: [
      'audio',
      'iframe',
      'picture',
      'source',
      'style',
      'track',
      'video',
    ],
    FORBID_TAGS: ['base', 'embed', 'link', 'meta', 'object', 'script'],
    FORBID_ATTR: ['srcdoc'],
    ADD_ATTR: [
      'allowfullscreen',
      'autoplay',
      'class',
      'controls',
      'default',
      'id',
      'kind',
      'label',
      'loading',
      'loop',
      'muted',
      'playsinline',
      'poster',
      'preload',
      'referrerpolicy',
      'rel',
      'srclang',
      'style',
      'target',
    ],
  });

  if (typeof DOMParser === 'undefined') {
    return sanitized;
  }

  const doc = new DOMParser().parseFromString(sanitized, 'text/html');
  for (const anchor of doc.querySelectorAll('a[target="_blank"]')) {
    anchor.setAttribute('rel', 'noopener noreferrer');
  }
  for (const frame of doc.querySelectorAll('iframe')) {
    frame.removeAttribute('srcdoc');
    frame.setAttribute(
      'sandbox',
      'allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation',
    );
    frame.setAttribute('referrerpolicy', 'no-referrer');
    if (!frame.getAttribute('loading')) {
      frame.setAttribute('loading', 'lazy');
    }
  }
  return doc.body.innerHTML;
}

/**
 * Renders sanitized HTML inside an open Shadow DOM root whose `.dark` theme class
 * stays synchronized with `document.documentElement`.
 */
export function IsolatedHtmlContent(props: {
  content: string;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const shadow = host.shadowRoot ?? host.attachShadow({mode: 'open'});
    const safeHtml = sanitizeIsolatedHtml(props.content);

    shadow.innerHTML = '';
    const resetStyle = document.createElement('style');
    resetStyle.textContent =
      ':host { display: block; width: 100%; } .isolated-root { min-height: 100%; }';
    shadow.appendChild(resetStyle);

    const wrapper = document.createElement('div');
    wrapper.className = 'isolated-root';
    if (document.documentElement.classList.contains('dark')) {
      wrapper.classList.add('dark');
    }
    wrapper.innerHTML = safeHtml;
    shadow.appendChild(wrapper);

    const observer = new MutationObserver(() => {
      const isDark = document.documentElement.classList.contains('dark');
      wrapper.classList.toggle('dark', isDark);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    return () => {
      observer.disconnect();
    };
  }, [props.content]);

  return (
    <div
      ref={hostRef}
      data-testid="isolated-html-home"
      className={props.className}
    />
  );
}
