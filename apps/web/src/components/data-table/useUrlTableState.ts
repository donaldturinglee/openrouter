import {useCallback, useMemo} from 'react';
import {useSearchParams} from 'react-router';

const EMPTY_FILTER_KEYS: readonly never[] = [];

/** URL-synchronized pagination, search, sorting, and filter state returned by `useUrlTableState`. */
export interface UrlTableState<FilterKey extends string = string> {
  readonly page: number;
  readonly pageSize: number;
  readonly keyword: string;
  readonly sortBy: string;
  readonly sortOrder: 'asc' | 'desc';
  readonly filters: Readonly<Record<FilterKey, string>>;
  setPage: (nextPage: number) => void;
  setPageSize: (nextSize: number) => void;
  setKeyword: (nextKeyword: string) => void;
  setFilter: (key: FilterKey, value: string) => void;
  toggleSort: (sortKey: string) => void;
  updateParams: (updates: Record<string, string | null | undefined>) => void;
  resetAll: () => void;
}

/**
 * Binds pagination (`p`, `page_size`), search (`q`), sorting (`sort_by`, `sort_order`),
 * and arbitrary filter keys directly to React Router URL query parameters.
 */
export function useUrlTableState<FilterKey extends string = string>(
  options: {
    defaultPageSize?: number;
    filterKeys?: readonly FilterKey[];
    defaultSortBy?: string;
    defaultSortOrder?: 'asc' | 'desc';
  } = {},
): UrlTableState<FilterKey> {
  const defaultPageSize = options.defaultPageSize ?? 20;
  const filterKeys: readonly FilterKey[] =
    options.filterKeys ?? EMPTY_FILTER_KEYS;
  const defaultSortBy = options.defaultSortBy ?? '';
  const defaultSortOrder = options.defaultSortOrder ?? 'desc';

  const [searchParams, setSearchParams] = useSearchParams();

  const page = useMemo(() => {
    const raw = Number(searchParams.get('p') ?? '1');
    return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 1;
  }, [searchParams]);

  const pageSize = useMemo(() => {
    const raw = Number(
      searchParams.get('page_size') ?? String(defaultPageSize),
    );
    return Number.isFinite(raw) && raw >= 1 && raw <= 200
      ? Math.trunc(raw)
      : defaultPageSize;
  }, [defaultPageSize, searchParams]);

  const keyword = searchParams.get('q') ?? '';
  const sortBy = searchParams.get('sort_by') ?? defaultSortBy;
  const rawOrder = searchParams.get('sort_order');
  const sortOrder: 'asc' | 'desc' =
    rawOrder === 'asc' || rawOrder === 'desc' ? rawOrder : defaultSortOrder;

  const filters = useMemo(() => {
    const out = {} as Record<FilterKey, string>;
    for (const key of filterKeys) {
      out[key] = searchParams.get(key) ?? '';
    }
    return out;
  }, [filterKeys, searchParams]);

  const updateParams = useCallback(
    (updates: Record<string, string | null | undefined>) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(updates)) {
            if (v === undefined || v === null || v === '') {
              next.delete(k);
            } else {
              next.set(k, v);
            }
          }
          return next;
        },
        {replace: true},
      );
    },
    [setSearchParams],
  );

  const setPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.max(1, Math.trunc(nextPage));
      updateParams({p: clamped === 1 ? null : String(clamped)});
    },
    [updateParams],
  );

  const setPageSize = useCallback(
    (nextSize: number) => {
      const clamped = Math.max(1, Math.trunc(nextSize));
      updateParams({
        p: null,
        page_size: clamped === defaultPageSize ? null : String(clamped),
      });
    },
    [defaultPageSize, updateParams],
  );

  const setKeyword = useCallback(
    (nextKeyword: string) => {
      const trimmed = nextKeyword.trim();
      updateParams({p: null, q: trimmed || null});
    },
    [updateParams],
  );

  const setFilter = useCallback(
    (key: FilterKey, value: string) => {
      updateParams({p: null, [key]: value || null});
    },
    [updateParams],
  );

  const toggleSort = useCallback(
    (sortKey: string) => {
      if (sortBy === sortKey) {
        const nextOrder = sortOrder === 'desc' ? 'asc' : 'desc';
        updateParams({p: null, sort_by: sortKey, sort_order: nextOrder});
      } else {
        updateParams({p: null, sort_by: sortKey, sort_order: 'desc'});
      }
    },
    [sortBy, sortOrder, updateParams],
  );

  const resetAll = useCallback(() => {
    setSearchParams(new URLSearchParams(), {replace: true});
  }, [setSearchParams]);

  return {
    page,
    pageSize,
    keyword,
    sortBy,
    sortOrder,
    filters,
    setPage,
    setPageSize,
    setKeyword,
    setFilter,
    toggleSort,
    updateParams,
    resetAll,
  };
}
