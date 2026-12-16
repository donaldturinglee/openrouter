import {Button, NativeSelect, Text} from '@gamecrafters/base-ui/react';

import {useTranslation} from '@/stores/locale';
import {formatNumber} from '@/utilities/format';

export interface TablePaginationProps {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly pageSizeOptions?: readonly number[];
  readonly onPageChange: (nextPage: number) => void;
  readonly onPageSizeChange?: (nextSize: number) => void;
}

export function TablePagination({
  total,
  page,
  pageSize,
  pageSizeOptions = [10, 20, 50, 100],
  onPageChange,
  onPageSizeChange,
}: TablePaginationProps) {
  const {t, language} = useTranslation();
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3">
      <div className="flex items-center gap-3">
        <Text size="small" className="text-ink-muted">
          {t('Total')}: {formatNumber(total, language)}
        </Text>
        {onPageSizeChange && (
          <div className="flex items-center gap-1.5">
            <Text size="small" className="text-ink-muted">
              {t('Rows')}:
            </Text>
            <NativeSelect
              aria-label={t('Page size')}
              value={String(pageSize)}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
            >
              {pageSizeOptions.map((opt) => (
                <NativeSelect.Option key={opt} value={String(opt)}>
                  {opt}
                </NativeSelect.Option>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="small"
          variant="default"
          disabled={page <= 1}
          onClick={() => onPageChange(Math.max(1, page - 1))}
        >
          {t('Previous')}
        </Button>
        <Text size="small">
          {formatNumber(page, language)} / {formatNumber(totalPages, language)}
        </Text>
        <Button
          type="button"
          size="small"
          variant="default"
          disabled={page >= totalPages}
          onClick={() => onPageChange(Math.min(totalPages, page + 1))}
        >
          {t('Next')}
        </Button>
      </div>
    </div>
  );
}
