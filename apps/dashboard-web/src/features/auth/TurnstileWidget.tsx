import {useEffect, useRef} from 'react';

import {useSystemConfigStore} from '@/stores/system';

interface TurnstileWindow {
  turnstile?: {
    render: (
      container: HTMLElement,
      options: {
        sitekey: string;
        callback: (token: string) => void;
        'expired-callback'?: () => void;
        'error-callback'?: () => void;
      },
    ) => string;
    remove?: (widgetId: string) => void;
  };
}

const TURNSTILE_SCRIPT_ID = 'cf-turnstile-script';

/**
 * Renders Cloudflare Turnstile when `turnstileCheck` and `turnstileSiteKey` are active.
 */
export function TurnstileWidget(props: {
  onTokenChange: (token: string) => void;
}) {
  const turnstileCheck = useSystemConfigStore((state) => state.turnstileCheck);
  const siteKey = useSystemConfigStore((state) => state.turnstileSiteKey);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onTokenChangeRef = useRef(props.onTokenChange);

  useEffect(() => {
    onTokenChangeRef.current = props.onTokenChange;
  }, [props.onTokenChange]);

  useEffect(() => {
    if (!turnstileCheck || !siteKey) {
      onTokenChangeRef.current('');
      return;
    }

    let widgetId: string | undefined;
    let cancelled = false;

    const mountWidget = () => {
      if (cancelled || !containerRef.current) {
        return;
      }
      const win = window as unknown as TurnstileWindow;
      if (!win.turnstile) {
        return;
      }
      widgetId = win.turnstile.render(containerRef.current, {
        sitekey: siteKey,
        callback: (token) => onTokenChangeRef.current(token),
        'expired-callback': () => onTokenChangeRef.current(''),
        'error-callback': () => onTokenChangeRef.current(''),
      });
    };

    const win = window as unknown as TurnstileWindow;
    if (win.turnstile) {
      mountWidget();
    } else if (typeof document !== 'undefined') {
      let script = document.getElementById(
        TURNSTILE_SCRIPT_ID,
      ) as HTMLScriptElement | null;
      if (!script) {
        script = document.createElement('script');
        script.id = TURNSTILE_SCRIPT_ID;
        script.src =
          'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        document.head.appendChild(script);
      }
      script.addEventListener('load', mountWidget);
      return () => {
        cancelled = true;
        script?.removeEventListener('load', mountWidget);
        if (widgetId && win.turnstile?.remove) {
          win.turnstile.remove(widgetId);
        }
      };
    }

    return () => {
      cancelled = true;
      if (widgetId && win.turnstile?.remove) {
        win.turnstile.remove(widgetId);
      }
    };
  }, [siteKey, turnstileCheck]);

  if (!turnstileCheck) {
    return null;
  }

  return (
    <div className="flex justify-center py-1" data-testid="turnstile-container">
      <div ref={containerRef} />
    </div>
  );
}
