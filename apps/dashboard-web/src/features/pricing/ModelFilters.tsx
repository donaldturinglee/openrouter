import {type ReactNode, useMemo} from 'react';
import {
  ArrowRoutingRegular,
  ChevronDownRegular,
  CoinMultipleRegular,
  DocumentRegular,
  BuildingRegular,
  FlashRegular,
} from '@gamecrafters/base-ui-icons';
import {useTranslation} from '@/stores/locale';
import {prettyName, type DirectoryModel} from './directoryData';
import {type Filters} from './directoryFilters';

function Group({
  title,
  icon: Icon,
  children,
  open,
}: {
  title: string;
  icon: typeof DocumentRegular;
  children: ReactNode;
  open?: boolean;
}) {
  return (
    <details open={open}>
      <summary>
        <Icon size={16} />
        {title}
        <ChevronDownRegular size={16} />
      </summary>
      <div className="dir-choices">{children}</div>
    </details>
  );
}

function unique(values: string[]) {
  return [...new Set(values)].sort();
}

export function ModelFilters({
  models,
  filters: f,
  update,
}: {
  models: DirectoryModel[];
  filters: Filters;
  update: (next: Partial<Filters>) => void;
}) {
  const {t} = useTranslation();
  const options = useMemo(
    () => ({
      vendors: [
        ...new Map(models.map((m) => [m.vendor, m.author])).entries(),
      ].sort((a, b) => a[1].localeCompare(b[1])),
      endpoints: unique(models.flatMap((m) => m.endpoints)),
      capabilities: unique(models.flatMap((m) => m.tags)),
      inputs: unique(models.flatMap((m) => m.inputs)),
    }),
    [models],
  );
  const prices = ['', '0', '0.1', '0.5', '1', '5', '10', '20'];
  return (
    <>
      {options.inputs.length > 0 && (
        <Group title={t('Input modalities')} icon={DocumentRegular} open>
          {['text', 'image', 'file', 'audio', 'video']
            .filter((i) => options.inputs.includes(i))
            .map((i) => (
              <label key={i}>
                <input
                  type="checkbox"
                  checked={f.inputs.includes(i)}
                  onChange={(e) =>
                    update({
                      inputs: e.target.checked
                        ? [...f.inputs, i]
                        : f.inputs.filter((x) => x !== i),
                    })
                  }
                />
                {t(prettyName(i))}
              </label>
            ))}
        </Group>
      )}
      <Group title={t('Prompt pricing')} icon={CoinMultipleRegular}>
        <select
          aria-label={t('Prompt pricing')}
          value={f.inputCost}
          onChange={(e) => update({inputCost: e.target.value})}
        >
          {prices.map((v) => (
            <option key={v} value={v}>
              {v ? '≤ $' + v + ' / 1M' : t('All')}
            </option>
          ))}
        </select>
      </Group>
      <Group title={t('Vendor')} icon={BuildingRegular} open>
        <select
          aria-label={t('Filter by vendor')}
          value={f.vendor}
          onChange={(e) => update({vendor: e.target.value})}
        >
          <option value="all">{t('All Vendors')}</option>
          {options.vendors.map(([v, name]) => (
            <option key={v} value={v}>
              {name}
            </option>
          ))}
        </select>
      </Group>
      <Group title={t('Output pricing')} icon={CoinMultipleRegular}>
        <select
          aria-label={t('Output pricing')}
          value={f.outputCost}
          onChange={(e) => update({outputCost: e.target.value})}
        >
          {prices.map((v) => (
            <option key={v} value={v}>
              {v ? '≤ $' + v + ' / 1M' : t('All')}
            </option>
          ))}
        </select>
      </Group>
      <Group title={t('Endpoint')} icon={ArrowRoutingRegular} open>
        <select
          aria-label={t('Filter by endpoint')}
          value={f.endpoint}
          onChange={(e) => update({endpoint: e.target.value})}
        >
          <option value="all">{t('All Endpoints')}</option>
          {options.endpoints.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </Group>
      <Group title={t('Capability')} icon={FlashRegular} open>
        <select
          aria-label={t('Filter by capability')}
          value={f.capability}
          onChange={(e) => update({capability: e.target.value})}
        >
          <option value="all">{t('All Capabilities')}</option>
          {options.capabilities.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </Group>
    </>
  );
}
