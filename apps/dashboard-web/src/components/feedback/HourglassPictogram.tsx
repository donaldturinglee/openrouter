import {useEffect, useState, type CSSProperties} from 'react';

import {
  HOURGLASS_ANIMATION_FPS,
  HOURGLASS_ANIMATION_SIZE,
  HOURGLASS_FRAMES,
  HOURGLASS_STILL,
  type HourglassFrame,
} from '@/components/feedback/hourglassData';

const PICTOGRAM_SIZES: Record<'sm' | 'md', number> = {
  sm: 64,
  md: 96,
};

const FLIPBOOK_STRIDE = 2;

function offsetPaths(
  paths: readonly string[],
  offsetX: number,
): readonly string[] {
  if (offsetX === 0) {
    return paths;
  }
  return paths.map((path) =>
    path.replace(/M(-?\d+)/g, (_, x: string) => `M${Number(x) + offsetX}`),
  );
}

let cachedShiftedFrames: readonly HourglassFrame[] | null = null;

function getShiftedFrames(): readonly HourglassFrame[] {
  cachedShiftedFrames ??= HOURGLASS_FRAMES.map((frame, index) => {
    const offsetX = index * FLIPBOOK_STRIDE * HOURGLASS_ANIMATION_SIZE;
    return {
      highlight: offsetPaths(frame.highlight, offsetX),
      line: offsetPaths(frame.line, offsetX),
    };
  });
  return cachedShiftedFrames;
}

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
 * 60-frame 12fps hand-drawn animated archival hourglass flipbook pictogram for Loading screens,
 * with automatic `prefers-reduced-motion` still-frame fallback.
 */
export function HourglassPictogram(props: {
  size?: 'sm' | 'md' | number;
  className?: string;
}) {
  const size = props.size ?? 'sm';
  const className = props.className ?? '';
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const pixelSize = typeof size === 'number' ? size : PICTOGRAM_SIZES[size];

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

  if (reducedMotion) {
    return (
      <div
        aria-hidden="true"
        data-testid="loading-pictogram"
        style={{width: pixelSize, height: pixelSize}}
        className={`relative flex shrink-0 text-ink ${className}`.trim()}
      >
        <svg
          width={pixelSize}
          height={pixelSize}
          viewBox="0 0 500 500"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="block shrink-0"
        >
          {HOURGLASS_STILL.highlight.map((path, index) => (
            <path
              key={`h-${index}`}
              d={path}
              className="fill-[var(--gc-pictogram-highlight)]"
            />
          ))}
          {HOURGLASS_STILL.line.map((path, index) => (
            <path key={`l-${index}`} d={path} fill="currentColor" />
          ))}
        </svg>
      </div>
    );
  }

  const frames = getShiftedFrames();
  const frameCount = frames.length;
  const flipbookStyle = {
    '--gc-flipbook-steps': frameCount,
    '--gc-flipbook-span': `${-(frameCount - 1) * FLIPBOOK_STRIDE * 100}%`,
    animationDuration: `${frameCount / HOURGLASS_ANIMATION_FPS}s`,
    height: '100%',
  } as CSSProperties;

  return (
    <div
      aria-hidden="true"
      data-testid="loading-pictogram"
      style={{width: pixelSize, height: pixelSize}}
      className={`relative flex shrink-0 text-ink ${className}`.trim()}
    >
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          transform: 'scale(1.2)',
          transformOrigin: 'center',
          overflow: 'clip',
        }}
      >
        <div
          className={frameCount > 1 ? 'gc-flipbook' : undefined}
          style={flipbookStyle}
        >
          <svg
            viewBox={`0 0 ${HOURGLASS_ANIMATION_SIZE} ${HOURGLASS_ANIMATION_SIZE}`}
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            className="block h-full w-full overflow-visible"
          >
            {frames.map((frame, frameIdx) => (
              <g key={frameIdx}>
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
              </g>
            ))}
          </svg>
        </div>
      </div>
    </div>
  );
}
