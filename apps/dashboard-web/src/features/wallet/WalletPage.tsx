import {Card, Heading, Spinner, Text} from '@gamecrafters/base-ui/react';
import {Link} from 'react-router';
import useSWR from 'swr';

import {useAuthStore, type AuthUser} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {formatNumber, formatQuotaWithCurrency} from '@/utilities/format';
import {api} from '@/utilities/http';

export function WalletPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);
  const storeUser = useAuthStore((state) => state.user);
  const updateStoreUser = useAuthStore((state) => state.updateUser);

  const {data: selfUser, isLoading: userLoading} = useSWR<AuthUser>(
    'wallet-self-user',
    async () => {
      const res = await api.get<ApiEnvelope<AuthUser>>('/api/user/self', {
        disableDuplicate: true,
      });
      const checked = requireServerSuccess(res.data);
      if (checked.data) {
        updateStoreUser(checked.data);
        return checked.data;
      }
      throw new Error('Failed to load user');
    },
    {dedupingInterval: 0},
  );

  const activeUser = selfUser ?? storeUser;

  if (userLoading && !activeUser) {
    return (
      <div className="flex flex-1 items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  const metrics = [
    {
      label: t('Wallet Balance'),
      value: formatQuotaWithCurrency(
        activeUser?.quota ?? 0,
        currency,
        language,
      ),
    },
    {
      label: t('Historical Usage'),
      value: formatQuotaWithCurrency(
        activeUser?.used_quota ?? 0,
        currency,
        language,
      ),
    },
    {
      label: t('Total Requests'),
      value: formatNumber(activeUser?.request_count ?? 0, language),
    },
  ];

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Heading as="h1" size="large">
          {t('Wallet')}
        </Heading>
        <Link
          to="/usage-logs/common"
          className="gc-btn-primary min-h-[2.125rem] px-3.5 py-1.5 text-[13px]"
        >
          {t('API Usage Logs')}
        </Link>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {metrics.map(({label, value}) => (
          <Card key={label} padding="normal">
            <Text size="small" className="block text-ink-muted">
              {label}
            </Text>
            <Heading as="h2" size="large" className="mt-1">
              {value}
            </Heading>
          </Card>
        ))}
      </div>
    </div>
  );
}
