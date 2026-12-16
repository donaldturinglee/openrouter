import {Button} from '@gamecrafters/base-ui/react';
import {Link} from 'react-router';

import {useTranslation} from '@/stores/locale';

export function ModelsNavTabs({
  active,
}: {
  active: 'manage' | 'available' | 'vendors';
}) {
  const {t} = useTranslation();
  const tabs = [
    {key: 'manage', to: '/models', label: t('Model Management')},
    {
      key: 'available',
      to: '/models?view=available',
      label: t('Available models'),
    },
    {key: 'vendors', to: '/models/vendors', label: t('Vendors')},
  ];
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
      {tabs.map(({key, to, label}) => (
        <Button
          key={key}
          as={Link}
          to={to}
          aria-current={active === key ? 'page' : undefined}
          variant={active === key ? 'primary' : 'default'}
          size="small"
        >
          {label}
        </Button>
      ))}
    </div>
  );
}
