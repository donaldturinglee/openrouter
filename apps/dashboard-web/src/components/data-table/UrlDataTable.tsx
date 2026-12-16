import {
  Card,
  Checkbox,
  EmptyState,
  Spinner,
  Table,
  Text,
} from '@gamecrafters/base-ui/react';
import type {DragEvent, ReactNode} from 'react';

import {useTranslation} from '@/stores/locale';
import {formatNumber} from '@/utilities/format';

import {TablePagination, type TablePaginationProps} from './TablePagination';

/** Declarative column definition for `UrlDataTable`, supporting both desktop cells and mobile cards. */
export interface UrlDataTableColumn<Row> {
  readonly id: string;
  readonly header: ReactNode;
  readonly align?: 'start' | 'end';
  readonly width?: string;
  readonly sortableKey?: string;
  readonly hideOnMobileCard?: boolean;
  readonly renderCell: (row: Row, index: number) => ReactNode;
}

/** Props for `UrlDataTable`. */
export interface UrlDataTableProps<Row> extends TablePaginationProps {
  readonly ariaLabel: string;
  readonly items: readonly Row[];
  readonly isLoading?: boolean;
  readonly emptyTitle: string;
  readonly emptyDescription?: string;
  readonly emptyAction?: ReactNode;
  readonly getRowKey: (row: Row) => string | number;
  readonly columns: readonly UrlDataTableColumn<Row>[];
  readonly renderMobileTitle?: (row: Row) => ReactNode;
  readonly renderRowActions?: (row: Row) => ReactNode;
  readonly sortBy?: string;
  readonly sortOrder?: 'asc' | 'desc';
  readonly onToggleSort?: (sortKey: string) => void;
  readonly selectable?: boolean;
  readonly selectedKeys?: ReadonlySet<string | number>;
  readonly onSelectionChange?: (nextKeys: Set<string | number>) => void;
  readonly bulkToolbar?: ReactNode;
  readonly onRowDragStart?: (row: Row) => void;
  readonly onRowDragOver?: (event: DragEvent, row: Row) => void;
  readonly onRowDrop?: (row: Row) => void;
}

/**
 * Reusable URL-driven `DataTable` component:
 * - Renders semantic `@gamecrafters/base-ui` `Table` on desktop (`>= 640px`)
 * - Automatically switches to touch-friendly stacked `Card` rows on mobile (`< 640px`)
 * - Supports row selection checkboxes, bulk action bars, drag-and-drop rows, and URL-bound pagination.
 */
export function UrlDataTable<Row>(props: UrlDataTableProps<Row>) {
  const {t, language} = useTranslation();
  const {
    ariaLabel,
    items,
    total,
    page,
    pageSize,
    pageSizeOptions,
    isLoading = false,
    emptyTitle,
    emptyDescription,
    emptyAction,
    getRowKey,
    columns,
    renderMobileTitle,
    renderRowActions,
    sortBy,
    sortOrder = 'desc',
    onToggleSort,
    onPageChange,
    onPageSizeChange,
    selectable = false,
    selectedKeys,
    onSelectionChange,
    bulkToolbar,
    onRowDragStart,
    onRowDragOver,
    onRowDrop,
  } = props;

  const allCurrentSelected =
    selectable &&
    items.length > 0 &&
    items.every((row) => selectedKeys?.has(getRowKey(row)));
  const someCurrentSelected =
    selectable &&
    !allCurrentSelected &&
    items.some((row) => selectedKeys?.has(getRowKey(row)));

  const handleToggleAll = () => {
    if (!onSelectionChange) {
      return;
    }
    const next = new Set(selectedKeys);
    if (allCurrentSelected) {
      for (const row of items) {
        next.delete(getRowKey(row));
      }
    } else {
      for (const row of items) {
        next.add(getRowKey(row));
      }
    }
    onSelectionChange(next);
  };

  const handleToggleOne = (key: string | number) => {
    if (!onSelectionChange) {
      return;
    }
    const next = new Set(selectedKeys);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    onSelectionChange(next);
  };

  // Base UI uses CSS grid for the table, including selection and action cells.
  const gridTemplateColumns = [
    ...(selectable ? ['2.5rem'] : []),
    ...columns.map((column) => column.width ?? 'minmax(7rem, 1fr)'),
    ...(renderRowActions ? ['max-content'] : []),
  ].join(' ');

  return (
    <Card padding="none" className="overflow-hidden">
      {bulkToolbar && selectable && selectedKeys && selectedKeys.size > 0 && (
        <div className="bg-surface-subtle flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <Text size="small" weight="medium">
            {t('Selected')}: {formatNumber(selectedKeys.size, language)}
          </Text>
          <div className="flex flex-wrap items-center gap-2">{bulkToolbar}</div>
        </div>
      )}

      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : items.length === 0 ? (
        <div className="p-8">
          <EmptyState
            title={emptyTitle}
            description={emptyDescription}
            actions={emptyAction}
          />
        </div>
      ) : (
        <>
          {/* Desktop Table (`>= 640px`) */}
          <div className="hidden overflow-x-auto sm:block">
            <Table
              aria-label={ariaLabel}
              gridTemplateColumns={gridTemplateColumns}
              className="w-full text-sm"
            >
              <Table.Head>
                <Table.Row>
                  {selectable && (
                    <Table.Header className="w-10">
                      <Checkbox
                        aria-label={t('Select all rows')}
                        checked={allCurrentSelected}
                        indeterminate={someCurrentSelected}
                        onChange={handleToggleAll}
                      />
                    </Table.Header>
                  )}
                  {columns.map((col) =>
                    col.sortableKey && onToggleSort ? (
                      <Table.SortHeader
                        key={col.id}
                        align={col.align}
                        direction={
                          sortBy === col.sortableKey
                            ? sortOrder === 'asc'
                              ? 'ASC'
                              : 'DESC'
                            : 'NONE'
                        }
                        onToggleSort={() => onToggleSort(col.sortableKey!)}
                      >
                        {col.header}
                      </Table.SortHeader>
                    ) : (
                      <Table.Header key={col.id} align={col.align}>
                        {col.header}
                      </Table.Header>
                    ),
                  )}
                  {renderRowActions && (
                    <Table.Header align="end">{t('Actions')}</Table.Header>
                  )}
                </Table.Row>
              </Table.Head>
              <Table.Body>
                {items.map((row, rowIndex) => {
                  const rowKey = getRowKey(row);
                  const isSelected = Boolean(selectedKeys?.has(rowKey));
                  const draggable = Boolean(onRowDragStart && onRowDrop);
                  return (
                    <Table.Row
                      key={rowKey}
                      draggable={draggable}
                      onDragStart={
                        onRowDragStart ? () => onRowDragStart(row) : undefined
                      }
                      onDragOver={
                        onRowDragOver
                          ? (e) => {
                              e.preventDefault();
                              onRowDragOver(e, row);
                            }
                          : undefined
                      }
                      onDrop={onRowDrop ? () => onRowDrop(row) : undefined}
                      className={
                        isSelected ? 'bg-surface-subtle/60' : undefined
                      }
                    >
                      {selectable && (
                        <Table.Cell>
                          <Checkbox
                            aria-label={`${t('Select row')} ${String(rowKey)}`}
                            checked={isSelected}
                            onChange={() => handleToggleOne(rowKey)}
                          />
                        </Table.Cell>
                      )}
                      {columns.map((col) => (
                        <Table.Cell key={col.id} align={col.align}>
                          {col.renderCell(row, rowIndex)}
                        </Table.Cell>
                      ))}
                      {renderRowActions && (
                        <Table.Cell align="end">
                          <div className="flex flex-wrap justify-end gap-1.5">
                            {renderRowActions(row)}
                          </div>
                        </Table.Cell>
                      )}
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>

          {/* Mobile Cards (`< 640px`) */}
          <div
            data-testid="url-datatable-mobile-cards"
            className="divide-y divide-line sm:hidden"
          >
            {items.map((row, rowIndex) => {
              const rowKey = getRowKey(row);
              const isSelected = Boolean(selectedKeys?.has(rowKey));
              return (
                <div key={rowKey} className="space-y-2.5 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      {selectable && (
                        <Checkbox
                          aria-label={`${t('Select card')} ${String(rowKey)}`}
                          checked={isSelected}
                          onChange={() => handleToggleOne(rowKey)}
                        />
                      )}
                      <div className="font-medium text-ink">
                        {renderMobileTitle
                          ? renderMobileTitle(row)
                          : columns[0]?.renderCell(row, rowIndex)}
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 text-xs">
                    {columns
                      .filter(
                        (col, idx) =>
                          !col.hideOnMobileCard &&
                          (renderMobileTitle ? true : idx > 0),
                      )
                      .map((col) => (
                        <div
                          key={col.id}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="text-ink-muted">{col.header}</span>
                          <span className="text-right text-ink">
                            {col.renderCell(row, rowIndex)}
                          </span>
                        </div>
                      ))}
                  </div>
                  {renderRowActions && (
                    <div className="flex flex-wrap justify-end gap-1.5 pt-1">
                      {renderRowActions(row)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      <TablePagination
        total={total}
        page={page}
        pageSize={pageSize}
        pageSizeOptions={pageSizeOptions}
        onPageChange={onPageChange}
        onPageSizeChange={onPageSizeChange}
      />
    </Card>
  );
}
