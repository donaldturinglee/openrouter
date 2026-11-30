import {Badge, Button, NativeSelect, Text} from '@gamecrafters/base-ui/react';
import {useState} from 'react';

import {useTranslation} from '@/stores/locale';

export interface AutoGroupOrderEditorProps {
  readonly availableGroups: readonly string[];
  readonly value: readonly string[];
  readonly maxCount: number;
  readonly onChange: (nextGroups: string[]) => void;
}

/**
 * Visual ordered editor (`AutoGroupOrderEditor`) for a token's `"auto"` fallback group cascade.
 * Supports adding selectable groups up to `maxCount` (default 5), reordering (`Up` / `Down`), and removal.
 */
export function AutoGroupOrderEditor(props: AutoGroupOrderEditorProps) {
  const {t} = useTranslation();
  const {availableGroups, value, maxCount, onChange} = props;
  const [pendingCandidate, setPendingCandidate] = useState('');

  const remainingChoices = availableGroups.filter((g) => !value.includes(g));
  const selectedCandidate =
    pendingCandidate && remainingChoices.includes(pendingCandidate)
      ? pendingCandidate
      : (remainingChoices[0] ?? '');

  const handleAdd = () => {
    if (!selectedCandidate || value.length >= maxCount) {
      return;
    }
    if (value.includes(selectedCandidate)) {
      return;
    }
    onChange([...value, selectedCandidate]);
    setPendingCandidate('');
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= value.length) {
      return;
    }
    const copy = [...value];
    const [picked] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, picked);
    onChange(copy);
  };

  const handleRemove = (groupName: string) => {
    onChange(value.filter((g) => g !== groupName));
  };

  return (
    <div
      data-testid="auto-group-order-editor"
      className="bg-surface-subtle space-y-2.5 rounded-md border border-line p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Text size="small" weight="medium">
          {t('Auto Group Priority Order')} ({value.length}/{maxCount})
        </Text>
        <Text size="small" className="text-ink-muted">
          {value.length === 0
            ? t('Using system default auto-group sequence')
            : value.join(' → ')}
        </Text>
      </div>

      {value.length > 0 && (
        <ul className="space-y-1.5">
          {value.map((groupName, idx) => (
            <li
              key={groupName}
              className="flex items-center justify-between gap-2 rounded border border-line bg-surface px-3 py-1.5"
            >
              <div className="flex items-center gap-2">
                <Badge variant="primary" size="small">
                  #{idx + 1}
                </Badge>
                <span className="font-mono text-sm">{groupName}</span>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="small"
                  variant="invisible"
                  disabled={idx === 0}
                  aria-label={`${t('Move up')} ${groupName}`}
                  onClick={() => handleMove(idx, -1)}
                >
                  ↑
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="invisible"
                  disabled={idx === value.length - 1}
                  aria-label={`${t('Move down')} ${groupName}`}
                  onClick={() => handleMove(idx, 1)}
                >
                  ↓
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="danger"
                  aria-label={`${t('Remove')} ${groupName}`}
                  onClick={() => handleRemove(groupName)}
                >
                  {t('Remove')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {remainingChoices.length > 0 && value.length < maxCount && (
        <div className="flex items-center gap-2 pt-1">
          <NativeSelect
            aria-label={t('Select auto group')}
            value={selectedCandidate}
            onChange={(e) => setPendingCandidate(e.target.value)}
            className="flex-1"
          >
            {remainingChoices.map((g) => (
              <NativeSelect.Option key={g} value={g}>
                {g}
              </NativeSelect.Option>
            ))}
          </NativeSelect>
          <Button
            type="button"
            size="small"
            variant="default"
            onClick={handleAdd}
          >
            {t('Add Group')}
          </Button>
        </div>
      )}
    </div>
  );
}
