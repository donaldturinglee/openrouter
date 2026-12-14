import type {CSSProperties, HTMLAttributes, ReactNode} from 'react';

export interface ShimmerTextProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode;
  active?: boolean;
  delay?: number;
  paused?: boolean;
}

/** Editorial directional light-sweep shimmer text for loading status copy. */
export function ShimmerText({
  children,
  active = true,
  delay,
  paused,
  className = '',
  style,
  ...rest
}: ShimmerTextProps) {
  const timingStyle: CSSProperties = active
    ? {
        ...(delay !== undefined ? {animationDelay: `${delay}ms`} : undefined),
        ...(paused ? {animationPlayState: 'paused'} : undefined),
      }
    : {};

  const mergedStyle =
    style || Object.keys(timingStyle).length > 0
      ? {...style, ...timingStyle}
      : undefined;

  const resolvedClassName = active
    ? `gc-shimmer-text ${className}`.trim()
    : `text-ink ${className}`.trim();

  return (
    <span
      {...rest}
      data-shimmering={active ? 'true' : 'false'}
      className={resolvedClassName || undefined}
      style={mergedStyle}
    >
      {children}
    </span>
  );
}
