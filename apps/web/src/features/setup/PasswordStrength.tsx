import {Badge, Text} from '@gamecrafters/base-ui/react';

import {evaluatePasswordStrength} from '@/features/setup/passwordPolicy';
import {useTranslation} from '@/stores/locale';

/** 4-segment visual password strength indicator used in `/setup` and `/security`. */
export function PasswordStrength(props: {id?: string; value: string}) {
  const {t} = useTranslation();
  const {score, meetsLengthPolicy, labelKey} = evaluatePasswordStrength(
    props.value,
  );

  return (
    <div id={props.id} className="mt-2 space-y-1.5">
      <div className="grid grid-cols-4 gap-1.5" aria-hidden="true">
        {[1, 2, 3, 4].map((segment) => (
          <div
            key={segment}
            className={`h-1.5 rounded-full transition-colors ${
              score >= segment
                ? score <= 1
                  ? 'bg-danger'
                  : score === 2
                    ? 'bg-attention'
                    : 'bg-success'
                : 'bg-line'
            }`}
          />
        ))}
      </div>
      <div className="flex items-center justify-between text-xs">
        <Text size="small" className="text-ink-muted">
          {t('Password strength')}: {t(labelKey)}
        </Text>
        <Badge variant={meetsLengthPolicy ? 'success' : 'outline'} size="small">
          {t('8–128 characters')}
        </Badge>
      </div>
    </div>
  );
}
