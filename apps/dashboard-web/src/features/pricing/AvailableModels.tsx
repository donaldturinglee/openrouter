import {useMemo, useState, useRef} from 'react';
import {Link, useSearchParams} from 'react-router';
import {
  ArrowSortRegular,
  CheckmarkRegular,
  ChevronDownRegular,
  CopyRegular,
  DismissRegular,
  FilterRegular,
  ListRegular,
  ScalesRegular,
  SearchRegular,
  StarRegular,
  TableRegular,
} from '@gamecrafters/base-ui-icons';
import {
  Button,
  ButtonGroup,
  Heading,
  IconButton,
} from '@gamecrafters/base-ui/react';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {formatCurrencyFromUsd, formatNumber} from '@/utilities/format';
import {ModelSparkline} from './ModelSparkline';
import {usePricingCatalog} from './pricingCatalog';
import {
  DirectoryNotice,
  ModelLink,
  ModelIcon,
  ModalityIcon,
  ModalityTabs,
} from './Directory';
import {
  modalities,
  matchesModality,
  prettyName,
  useDirectory,
  type DirectoryModel,
} from './directoryData';
import {defaults, filterModels, type Filters} from './directoryFilters';
import {ModelFilters} from './ModelFilters';

function ModelPrices({model}: {model: DirectoryModel}) {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((s) => s.currency);
  const price = (amount: number) => {
    if (!currency.displayInCurrency || currency.quotaDisplayType === 'TOKENS') {
      return `${formatNumber(Math.trunc(amount * (currency.quotaPerUnit || 500000)), language)} ${t('quota')}`;
    }
    return formatCurrencyFromUsd(amount, currency, language);
  };
  if (model.expression)
    return (
      <code title={model.expression}>
        {t('Tiered Expression')} · {model.expression}
      </code>
    );
  return (
    <>
      {model.prices.map(({label, amount, type}, i) => (
        <span key={i} data-testid={`price-${type}-${model.id}`}>
          {price(amount)}
          {type === 'per-call' ? ' ' : ''}
          {t(label)}
        </span>
      ))}
    </>
  );
}

function CompareModels({models}: {models: DirectoryModel[]}) {
  const {t} = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [choices, setChoices] = useState<string[]>([]);
  return (
    <>
      <Button
        type="button"
        leadingVisual={ScalesRegular}
        disabled={models.length < 2}
        onClick={() => {
          setChoices(models.slice(0, 2).map((m) => m.id));
          dialog.current?.showModal();
        }}
      >
        {t('Compare')}
      </Button>
      <dialog
        className="dir-comparison"
        ref={dialog}
        aria-label={t('Compare models')}
      >
        <div className="dir-row">
          <h2>{t('Compare models')}</h2>
          <IconButton
            icon={DismissRegular}
            variant="invisible"
            onClick={() => dialog.current?.close()}
            aria-label={t('Close')}
          />
        </div>
        <div className="dir-pair">
          {choices.map((id, i) => {
            const item = models.find((m) => m.id === id);
            if (!item) return null;
            return (
              <div key={i}>
                <select
                  aria-label={`${t('Model')} ${i + 1}`}
                  value={id}
                  onChange={(e) =>
                    setChoices(
                      choices.map((v, k) => (k === i ? e.target.value : v)),
                    )
                  }
                >
                  {models.map((m) => (
                    <option
                      value={m.id}
                      key={m.id}
                      disabled={choices[1 - i] === m.id}
                    >
                      {m.name}
                    </option>
                  ))}
                </select>
                <h3>
                  <ModelIcon author={item.author} />
                  <ModelLink id={id}>{item.name}</ModelLink>
                </h3>
                <dl>
                  <dt>{t('Input modalities')}</dt>
                  <dd>
                    {item.inputs.map((x) => t(prettyName(x))).join(' · ')}
                  </dd>
                  <dt>{t('Output modalities')}</dt>
                  <dd>
                    {item.outputs.map((x) => t(prettyName(x))).join(' · ')}
                  </dd>
                  <dt>{t('Pricing')}</dt>
                  <dd>
                    <ModelPrices model={item} />
                  </dd>
                  <dt>{t('Endpoint')}</dt>
                  <dd>{item.endpoints.join(', ') || '—'}</dd>
                </dl>
              </div>
            );
          })}
        </div>
      </dialog>
    </>
  );
}

function loadPins(key: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(stored)
      ? stored.filter((v) => typeof v === 'string')
      : [];
  } catch {
    return [];
  }
}

function Catalog({
  models,
  loading,
  error,
  retry,
}: {
  models: DirectoryModel[];
  loading: boolean;
  error: unknown;
  retry: () => void;
}) {
  const {t} = useTranslation();
  const [params, setParams] = useSearchParams();
  const type = modalities.find((m) => m === params.get('type')) ?? 'all';
  const storageKey = 'openrouter.pins.local';
  const [pins, setPins] = useState(() => loadPins(storageKey));
  const [filters, setFilters] = useState({
    ...defaults,
    query: params.get('q') ?? '',
  });
  const [view, setView] = useState<'list' | 'table'>('list');
  const [copied, setCopied] = useState('');
  const [copyError, setCopyError] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [limit, setLimit] = useState(36);
  const sorts = [
    'Default',
    'Lowest input price',
    'Lowest output price',
    'Name',
  ];
  const update = (next: Partial<Filters>) => {
    setFilters((old) => ({...old, ...next}));
    setLimit(36);
  };
  const switchType = (next: string) => {
    setParams(
      (old) => {
        if (next !== 'all') old.set('type', next);
        else old.delete('type');
        return old;
      },
      {replace: true},
    );
    setLimit(36);
  };
  const reset = () => {
    update(defaults);
    switchType('all');
  };
  const activeFilters = Object.entries(filters).some(([k, v]) =>
    Array.isArray(v) ? v.length : v !== defaults[k as keyof Filters],
  );
  const pin = (id: string) => {
    const next = pins.includes(id)
      ? pins.filter((v) => v !== id)
      : [...pins, id];
    setPins(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* Keep pins available in memory. */
    }
  };
  const copy = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopyError('');
      setCopied(id);
      window.setTimeout(() => setCopied(''), 1600);
    } catch {
      setCopied('');
      setCopyError(id);
    }
  };
  const results = useMemo(
    () => filterModels(models, type, filters, pins),
    [models, type, filters, pins],
  );
  const counts = useMemo(
    () =>
      Object.fromEntries(
        modalities.map((kind) => [
          kind,
          models.filter((m) => matchesModality(m, kind)).length,
        ]),
      ),
    [models],
  );
  return (
    <section className="dir-catalog">
      <div className="dir-row dir-heading">
        <Heading as="h1" size="large">
          {t('Available models')}
        </Heading>
        <div className="dir-actions">
          <CompareModels models={results} />
        </div>
      </div>

      <aside className="dir-filters" data-open={showFilters} id="model-filters">
        <div className="dir-mobile dir-row">
          <strong>{t('Filters')}</strong>
          <IconButton
            icon={DismissRegular}
            variant="invisible"
            aria-label={t('Close')}
            onClick={() => setShowFilters(false)}
          />
        </div>
        <ModelFilters models={models} filters={filters} update={update} />
        <Button
          className="dir-mobile dir-results"
          variant="primary"
          block
          onClick={() => setShowFilters(false)}
        >
          {t('Show results')} ({results.length})
        </Button>
      </aside>
      {showFilters && (
        <button
          className="dir-mask dir-mobile"
          aria-label={t('Close filters')}
          onClick={() => setShowFilters(false)}
        />
      )}
      <div className="dir-browser">
        <span role="status" className="sr-only">
          {copied && t('Copied')}
        </span>
        <div className="dir-toolbar">
          <Button
            className="dir-mobile"
            leadingVisual={FilterRegular}
            aria-controls="model-filters"
            aria-expanded={showFilters}
            onClick={() => setShowFilters(true)}
          >
            {t('Filters')}
          </Button>
          <label className="dir-search">
            <SearchRegular size={16} />
            <input
              value={filters.query}
              type="search"
              placeholder={t('Search models...')}
              aria-label={t('Search models')}
              onChange={(e) => update({query: e.target.value})}
            />
          </label>
          <label className="dir-select dir-sort">
            <ArrowSortRegular size={16} />
            <select
              aria-label={t('Sort models')}
              value={filters.sort}
              onChange={(e) => update({sort: e.target.value})}
            >
              {sorts.map((v) => (
                <option key={v} value={v}>
                  {t(v)}
                </option>
              ))}
            </select>
            <ChevronDownRegular size={16} />
          </label>
          <Button
            className="dir-pinned"
            variant={filters.pinned ? 'primary' : 'default'}
            aria-pressed={filters.pinned}
            aria-label={t('Pinned')}
            title={t('Pinned')}
            leadingVisual={StarRegular}
            onClick={() => update({pinned: !filters.pinned})}
          >
            {t('Pinned')}
          </Button>
          <ButtonGroup
            className="dir-switch"
            role="group"
            aria-label={t('Model view')}
          >
            <Button
              aria-label={t('List')}
              title={t('List')}
              variant={view === 'list' ? 'primary' : 'default'}
              aria-pressed={view === 'list'}
              leadingVisual={ListRegular}
              onClick={() => setView('list')}
            >
              {t('List')}
            </Button>
            <Button
              aria-label={t('Table')}
              title={t('Table')}
              variant={view === 'table' ? 'primary' : 'default'}
              aria-pressed={view === 'table'}
              leadingVisual={TableRegular}
              onClick={() => setView('table')}
            >
              {t('Table')}
            </Button>
          </ButtonGroup>
        </div>
        <ModalityTabs selected={type} change={switchType} counts={counts} />
        {activeFilters && (
          <div className="dir-status">
            <span>
              {results.length} {t('results')}
            </span>
            <Button variant="invisible" onClick={reset}>
              {t('Reset filters')}
            </Button>
          </div>
        )}
        {loading || error || !results.length ? (
          <DirectoryNotice loading={loading} error={error} retry={retry}>
            {models.length ? (
              t('No models match your current filters.')
            ) : (
              <>
                <strong>{t('No active models on this site.')}</strong>
                <p>
                  {t(
                    'Models appear here when an available channel supports them.',
                  )}
                </p>
                <Button as={Link} to="/channels">
                  {t('Manage channels')}
                </Button>
              </>
            )}
          </DirectoryNotice>
        ) : (
          <div
            className={view === 'list' ? 'dir-cards' : 'dir-table'}
            data-testid="pricing-model-grid"
          >
            {view === 'table' && (
              <div className="dir-colnames">
                <span>{t('Model')}</span>
                <span>{t('Vendor')}</span>
                <span>{t('Endpoint')}</span>
                <span>{t('Pricing')}</span>
                <span>{t('Actions')}</span>
              </div>
            )}
            {results.slice(0, limit).map((m) => {
              const pinned = pins.includes(m.id);
              return (
                <article
                  className="gc-editorial-card dir-card"
                  key={m.id}
                  data-testid={`pricing-card-${m.id}`}
                >
                  <div className="dir-title">
                    <ModelIcon author={m.author} />
                    <h2>
                      <ModelLink id={m.id}>{m.name}</ModelLink>
                    </h2>
                    <span
                      className="dir-type"
                      data-kind={m.outputs[0]}
                      title={t(prettyName(m.outputs[0] ?? 'text'))}
                    >
                      <ModalityIcon type={m.outputs[0] ?? 'text'} />
                    </span>
                  </div>
                  <div className="dir-card-actions">
                    <IconButton
                      variant="invisible"
                      icon={copied === m.id ? CheckmarkRegular : CopyRegular}
                      title={copied === m.id ? t('Copied') : t('Copy')}
                      aria-label={`${t('Copy')} ${m.id}`}
                      onClick={() => void copy(m.id)}
                    />
                    <IconButton
                      variant={pinned ? 'primary' : 'invisible'}
                      icon={StarRegular}
                      title={t('Pinned')}
                      aria-label={`${t('Pinned')} ${m.id}`}
                      aria-pressed={pinned}
                      onClick={() => pin(m.id)}
                    />
                  </div>
                  {copyError === m.id && (
                    <input
                      className="dir-copy-fallback"
                      aria-label={t('Model Name')}
                      value={m.id}
                      readOnly
                      onFocus={(e) => e.target.select()}
                    />
                  )}
                  {view === 'list' && (
                    <>
                      {m.tags.length > 0 && (
                        <div className="dir-tags">
                          {m.tags.map((tag) => (
                            <button
                              key={tag}
                              onClick={() => update({capability: tag})}
                            >
                              <i />
                              {tag}
                            </button>
                          ))}
                        </div>
                      )}
                      {m.description && (
                        <p title={m.description}>{m.description}</p>
                      )}
                    </>
                  )}
                  <div className="dir-meta">
                    <button onClick={() => update({vendor: m.vendor})}>
                      {t('by')} <u>{m.author}</u>
                    </button>
                    {view === 'table' && (
                      <span>{m.endpoints.join(', ') || '—'}</span>
                    )}
                    <div className="dir-rates">
                      <ModelPrices model={m} />
                    </div>
                  </div>
                  {view === 'list' &&
                    m.sparkline &&
                    m.sparkline.bucket_timestamps.length > 0 && (
                      <div
                        className="dir-spark"
                        data-testid={`sparkline-${m.id}`}
                      >
                        {m.sparkline.availability_pct.at(-1)}% ·{' '}
                        {m.sparkline.tps.at(-1)} TPS
                        <ModelSparkline
                          values={m.sparkline.availability_pct}
                          color="var(--foreground-color-accent)"
                        />
                      </div>
                    )}
                </article>
              );
            })}
          </div>
        )}
        {results.length > limit && (
          <div className="mt-6 flex justify-center">
            <Button
              trailingVisual={ChevronDownRegular}
              onClick={() => setLimit((v) => v + 36)}
            >
              {t('Show more')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

export function AvailableModels() {
  const {data, isLoading, error, mutate} = usePricingCatalog();
  const models = useDirectory(data);
  return (
    <div data-directory>
      <Catalog
        models={models}
        loading={isLoading}
        error={error}
        retry={() => void mutate()}
      />
    </div>
  );
}
