import {Button, ButtonGroup} from '@gamecrafters/base-ui/react';

import {useTranslation} from '@/stores/locale';

type LogScope = 'all' | 'self';

export function LogScopeSwitch({
  scope,
  onChange,
  allLabel,
  selfLabel,
}: {
  scope: LogScope;
  onChange: (scope: LogScope) => void;
  allLabel: string;
  selfLabel: string;
}) {
  const {t} = useTranslation();
  return (
    <ButtonGroup role="group" aria-label={t('Log scope')}>
      {(['all', 'self'] as const).map((value) => (
        <Button
          key={value}
          type="button"
          size="small"
          variant={scope === value ? 'primary' : 'default'}
          aria-pressed={scope === value}
          onClick={() => onChange(value)}
        >
          {value === 'all' ? allLabel : selfLabel}
        </Button>
      ))}
    </ButtonGroup>
  );
}
