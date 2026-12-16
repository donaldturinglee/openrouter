export function ModelSparkline(props: {
  values: readonly number[];
  color?: string;
  label?: string;
}) {
  if (!props.values || props.values.length === 0) {
    return null;
  }
  const vals = props.values;
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const width = 96;
  const height = 24;
  const pts = vals
    .map((v, i) => {
      const x = vals.length === 1 ? width / 2 : (i / (vals.length - 1)) * width;
      const y = height - 2 - ((v - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-label={props.label ?? 'sparkline'}
      className="inline-block"
    >
      <polyline
        fill="none"
        stroke={props.color ?? 'currentColor'}
        strokeWidth="1.75"
        points={pts}
      />
    </svg>
  );
}
