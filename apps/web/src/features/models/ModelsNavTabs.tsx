import {Button} from '@gamecrafters/base-ui/react';
import {Link, useLocation} from 'react-router';

import {useTranslation} from '@/stores/locale';

/** Sub-navigation bar switching between `/models/metadata` and `/models/vendors`. */
export function ModelsNavTabs() {
  const {t} = useTranslation();
  const location = useLocation();
  const onVendors = location.pathname.startsWith('/models/vendors');

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
      <Button
        as={Link}
        to="/models/metadata"
        variant={!onVendors ? 'primary' : 'default'}
        size="small"
      >
        {t('Model Metadata')}
      </Button>
      <Button
        as={Link}
        to="/models/vendors"
        variant={onVendors ? 'primary' : 'default'}
        size="small"
      >
        {t('Vendors')}
      </Button>
    </div>
  );
}
