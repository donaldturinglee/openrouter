import {ArrowDownRegular, ArrowUpRegular} from '@gamecrafters/base-ui-icons';
import {IconButton} from '@gamecrafters/base-ui/react';

export function ReorderButton({
  direction,
  label,
  disabled,
  onClick,
}: {
  direction: 'up' | 'down';
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <IconButton
      type="button"
      size="small"
      variant="invisible"
      icon={direction === 'up' ? ArrowUpRegular : ArrowDownRegular}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    />
  );
}
