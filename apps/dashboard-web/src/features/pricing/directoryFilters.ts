import {matchesModality, type DirectoryModel} from './directoryData';

export const defaults = {
  query: '',
  vendor: 'all',
  endpoint: 'all',
  capability: 'all',
  sort: 'Default',
  pinned: false,
  inputs: [] as string[],
  inputCost: '',
  outputCost: '',
};
export type Filters = typeof defaults;
export function filterModels(
  models: DirectoryModel[],
  type: string,
  filters: Filters,
  pins: string[],
) {
  const f = filters;
  const term = f.query.toLowerCase().trim();
  const getPrice = (m: DirectoryModel, kind: string) =>
    m.prices.find((p) => p.type === kind)?.amount ?? Infinity;
  const results = models.filter((m) => {
    if (type !== 'all' && !matchesModality(m, type)) return false;
    if (f.vendor !== 'all' && m.vendor !== f.vendor) return false;
    if (f.pinned && !pins.includes(m.id)) return false;
    if (f.endpoint !== 'all' && !m.endpoints.includes(f.endpoint)) return false;
    if (f.capability !== 'all' && !m.tags.includes(f.capability)) return false;
    if (f.inputs.some((input) => !m.inputs.includes(input))) return false;
    if (f.inputCost && getPrice(m, 'input') > Number(f.inputCost)) return false;
    if (f.outputCost && getPrice(m, 'output') > Number(f.outputCost))
      return false;
    return (
      !term ||
      [m.name, m.id, m.author, m.description, ...m.tags, ...m.endpoints]
        .join(' ')
        .toLowerCase()
        .includes(term)
    );
  });
  switch (f.sort) {
    case 'Name':
      return results.sort((a, b) => a.name.localeCompare(b.name));
    case 'Lowest input price':
      return results.sort(
        (a, b) => getPrice(a, 'input') - getPrice(b, 'input'),
      );
    case 'Lowest output price':
      return results.sort(
        (a, b) => getPrice(a, 'output') - getPrice(b, 'output'),
      );
    default:
      return results;
  }
}
