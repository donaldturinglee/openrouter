import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {formatCurrencyFromUsd, formatNumber} from '@/utilities/format';

interface ModelRates {
  input?: number;
  output?: number;
  cached_input?: number;
  write?: number;
  extended_write?: number;
}

export type ModelTokenPricing =
  | {kind: 'unconfigured' | 'per_request' | 'dynamic'}
  | {
      kind: 'tokens';
      cache_write_mode: 'none' | 'standard' | 'claude_ttl' | 'openai_ttl';
      rates: ModelRates;
      long_context?: {above: number; rates: ModelRates};
    };

export function ModelPricing({pricing}: {pricing?: ModelTokenPricing}) {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((s) => s.currency);

  if (pricing?.kind !== 'tokens') {
    return (
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium">{t('Pricing')}</span>
        <span className="text-ink-muted">
          {pricing?.kind === 'per_request'
            ? t('Per Request')
            : pricing?.kind === 'dynamic'
              ? t('Dynamic pricing')
              : t('Unconfigured')}
        </span>
      </div>
    );
  }

  const {rates, long_context: long, cache_write_mode: mode} = pricing;
  const rows: [keyof ModelRates, string][] = [
    ['input', t('Input')],
    ['output', t('Output')],
    ['cached_input', t('Cached input')],
  ];
  if (
    mode !== 'none' ||
    rates.write !== undefined ||
    long?.rates.write !== undefined
  ) {
    rows.push([
      'write',
      mode === 'claude_ttl' ? t('5m write') : t('Standard write'),
    ]);
  }
  if (
    mode === 'claude_ttl' ||
    mode === 'openai_ttl' ||
    rates.extended_write !== undefined ||
    long?.rates.extended_write !== undefined
  ) {
    rows.push([
      'extended_write',
      mode === 'claude_ttl' ? t('1h write') : t('12h write'),
    ]);
  }

  const price = (rate?: number) => {
    if (rate === undefined) return <span className="text-ink-muted">—</span>;
    if (!currency.displayInCurrency || currency.quotaDisplayType === 'TOKENS') {
      return `${formatNumber(Math.trunc(rate * currency.quotaPerUnit), language)} ${t('quota')}`;
    }
    return formatCurrencyFromUsd(rate, currency, language);
  };

  return (
    <table
      aria-label={t('Pricing')}
      className="model-rates w-full table-fixed text-right tabular-nums"
    >
      <thead>
        <tr>
          <th scope="col" className="text-left">
            {t('Pricing')}
          </th>
          <th
            scope={long ? 'colgroup' : 'col'}
            colSpan={long ? 2 : 1}
            className="text-right whitespace-nowrap"
          >
            {t('Per 1M tokens')}
          </th>
        </tr>
        {long && (
          <tr>
            <td />
            <th scope="col">
              {t('Short context')}
              <span>≤ {formatNumber(long.above, language)}</span>
            </th>
            <th scope="col">
              {t('Long context')}
              <span>&gt; {formatNumber(long.above, language)}</span>
            </th>
          </tr>
        )}
      </thead>
      <tbody>
        {rows.map(([key, label]) => (
          <tr key={key}>
            <th scope="row" className="text-left font-normal text-ink-muted">
              {label}
            </th>
            <td>{price(rates[key])}</td>
            {long && <td>{price(long.rates[key])}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
