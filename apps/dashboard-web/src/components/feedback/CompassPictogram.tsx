import {useEffect, useState} from 'react';

import {
  COMPASS_ANIMATION_FPS,
  COMPASS_ANIMATION_SIZE,
  COMPASS_FRAMES,
  COMPASS_STILL,
} from '@/components/feedback/compassData';

function prefersReducedMotion(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 96x96 12fps hand-drawn animated archival compass pictogram for the 404 screen,
 * with automatic `prefers-reduced-motion` still-frame fallback.
 */
export function CompassPictogram(props: {className?: string}) {
  const className = props.className ?? '';
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [frameIndex, setFrameIndex] = useState(0);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (event: MediaQueryListEvent) =>
      setReducedMotion(event.matches);
    mediaQuery.addEventListener('change', onChange);
    return () => mediaQuery.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (reducedMotion || frameIndex >= COMPASS_FRAMES.length - 1) {
      return;
    }
    const timer = window.setTimeout(() => {
      setFrameIndex((current) =>
        Math.min(current + 1, COMPASS_FRAMES.length - 1),
      );
    }, 1000 / COMPASS_ANIMATION_FPS);
    return () => window.clearTimeout(timer);
  }, [frameIndex, reducedMotion]);

  if (reducedMotion) {
    return (
      <div
        aria-hidden="true"
        data-testid="not-found-pictogram"
        className={`relative flex h-24 w-24 shrink-0 text-ink ${className}`.trim()}
      >
        <svg
          width="96"
          height="96"
          viewBox="0 0 500 500"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="block shrink-0"
        >
          {COMPASS_STILL.highlight.map((path, index) => (
            <path
              key={`h-${index}`}
              d={path}
              className="fill-[var(--gc-pictogram-highlight)]"
            />
          ))}
          {COMPASS_STILL.line.map((path, index) => (
            <path key={`l-${index}`} d={path} fill="currentColor" />
          ))}
        </svg>
      </div>
    );
  }

  const frame = COMPASS_FRAMES[frameIndex] ?? COMPASS_FRAMES[0]!;

  return (
    <div
      aria-hidden="true"
      data-testid="not-found-pictogram"
      className={`relative flex h-24 w-24 shrink-0 overflow-hidden text-ink ${className}`.trim()}
    >
      <svg
        viewBox={`0 0 ${COMPASS_ANIMATION_SIZE} ${COMPASS_ANIMATION_SIZE}`}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="block h-full w-full overflow-visible"
        style={{transform: 'scale(1.2)', transformOrigin: 'center'}}
      >
        {frame.highlight.map((path, index) => (
          <path
            key={`h-${index}`}
            d={path}
            className="fill-[var(--gc-pictogram-highlight)]"
          />
        ))}
        {frame.line.map((path, index) => (
          <path key={`l-${index}`} d={path} fill="currentColor" />
        ))}
      </svg>
    </div>
  );
}
