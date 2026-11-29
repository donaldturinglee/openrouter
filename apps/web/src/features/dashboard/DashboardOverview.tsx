import {Card, Heading, Text} from '@gamecrafters/base-ui/react';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';

/** Console overview shell view served at `/dashboard` in Phase 0. */
export function DashboardOverview() {
  const {t} = useTranslation();
  const systemName = useSystemConfigStore((state) => state.systemName);
  const version = useSystemConfigStore((state) => state.version);

  return (
    <div className="space-y-6">
      <div>
        <Heading as="h1" size="medium">
          {t('Dashboard')}
        </Heading>
        <Text as="p" size="small" className="mt-1 block text-ink-muted">
          {systemName} · {version}
        </Text>
      </div>
      <Card padding="normal">
        <Text as="p" size="medium">
          {t('Powerful API Management Platform')}
        </Text>
      </Card>
    </div>
  );
}
