import {
  Badge,
  Button,
  Card,
  Checkbox,
  FormControl,
  Heading,
  NativeSelect,
  Separator,
  Spinner,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useState, type FormEvent} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {
  formatCurrencyFromUsd,
  formatQuotaWithCurrency,
  formatTimestamp,
} from '@/utilities/format';
import {api} from '@/utilities/http';

interface AdminPlanDto {
  id: number;
  title: string;
  subtitle: string;
  priceAmount: number;
  currency: string;
  durationUnit: string;
  durationValue: number;
  totalQuota: number;
  resetPeriod: string;
  allowWalletOverflow: boolean;
  upgradeGroup: string;
  downgradeGroup: string;
  enabled: boolean;
}

interface AdminUserSubDto {
  id: number;
  userId: number;
  username?: string;
  planId: number;
  planTitleSnapshot: string;
  status: string;
  startTime: number;
  endTime: number;
  amountTotal: number;
  amountUsed: number;
  resetPeriod: string;
  nextResetTime: number;
  resetCount: number;
  allowWalletOverflow: boolean;
  upgradeGroup: string;
  downgradeGroup: string;
}

interface AdminSubListDto {
  items: AdminUserSubDto[];
  total: number;
  page: number;
  page_size: number;
}

/**
 * Admin subscription plans & user subscription bindings page (`/subscriptions`, `ROADMAP.md:324`):
 * plan CRUD + status toggle (`POST /api/subscription/admin/plans/:id/status`),
 * user binding, periodic quota reset (`advance_reset_time`), invalidation, and deletion.
 */
export function SubscriptionsAdminPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);

  const {
    data: plans = [],
    isLoading: plansLoading,
    mutate: mutatePlans,
  } = useSWR<AdminPlanDto[]>('admin-sub-plans', async () => {
    const res = await api.get<ApiEnvelope<AdminPlanDto[]>>(
      '/api/subscription/admin/plans',
      {disableDuplicate: true},
    );
    return requireServerSuccess(res.data).data ?? [];
  });

  const {
    data: subsData,
    isLoading: subsLoading,
    mutate: mutateSubs,
  } = useSWR<AdminSubListDto>('admin-user-subs', async () => {
    const res = await api.get<ApiEnvelope<AdminSubListDto>>(
      '/api/subscription/admin/subscriptions?p=1&size=50',
      {disableDuplicate: true},
    );
    return (
      requireServerSuccess(res.data).data ?? {
        items: [],
        total: 0,
        page: 1,
        page_size: 50,
      }
    );
  });

  const [title, setTitle] = useState('');
  const [priceUsd, setPriceUsd] = useState('19.9');
  const [durationUnit, setDurationUnit] = useState('month');
  const [durationValue, setDurationValue] = useState('1');
  const [totalQuota, setTotalQuota] = useState('5000000');
  const [resetPeriod, setResetPeriod] = useState('monthly');
  const [allowOverflow, setAllowOverflow] = useState(true);
  const [upgradeGroup, setUpgradeGroup] = useState('');
  const [downgradeGroup, setDowngradeGroup] = useState('');
  const [creatingPlan, setCreatingPlan] = useState(false);

  const [bindUserId, setBindUserId] = useState('');
  const [bindPlanId, setBindPlanId] = useState('');
  const [advanceResetOnManual, setAdvanceResetOnManual] = useState(false);
  const [binding, setBinding] = useState(false);

  const handleCreatePlan = async (e: FormEvent) => {
    e.preventDefault();
    setCreatingPlan(true);
    try {
      const res = await api.post<ApiEnvelope<AdminPlanDto>>(
        '/api/subscription/admin/plans',
        {
          title: title.trim(),
          currency: 'USD',
          price_amount: Number(priceUsd),
          duration_unit: durationUnit,
          duration_value: Math.trunc(Number(durationValue)),
          total_quota: Math.trunc(Number(totalQuota)),
          reset_period: resetPeriod,
          allow_wallet_overflow: allowOverflow,
          upgrade_group: upgradeGroup.trim(),
          downgrade_group: downgradeGroup.trim(),
        },
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setTitle('');
      toast.success(t('Subscription plan created'));
      await mutatePlans();
    } catch (err) {
      handleServerError(err, t('Failed to create subscription plan'));
    } finally {
      setCreatingPlan(false);
    }
  };

  const handleTogglePlanStatus = async (plan: AdminPlanDto) => {
    try {
      const res = await api.post<ApiEnvelope<AdminPlanDto>>(
        `/api/subscription/admin/plans/${plan.id}/status`,
        {enabled: !plan.enabled},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Plan status updated'));
      await mutatePlans();
    } catch (err) {
      handleServerError(err, t('Failed to update plan status'));
    }
  };

  const handleBind = async (e: FormEvent) => {
    e.preventDefault();
    const uid = Math.trunc(Number(bindUserId));
    const pid = Math.trunc(Number(bindPlanId || plans[0]?.id || 0));
    if (uid <= 0 || pid <= 0) {
      toast.error(t('Select a valid user ID and plan'));
      return;
    }
    setBinding(true);
    try {
      const res = await api.post<ApiEnvelope<AdminUserSubDto>>(
        '/api/subscription/admin/bind',
        {user_id: uid, plan_id: pid},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      setBindUserId('');
      toast.success(t('Subscription bound to user'));
      await mutateSubs();
    } catch (err) {
      handleServerError(err, t('Failed to bind subscription'));
    } finally {
      setBinding(false);
    }
  };

  const handleResetSub = async (subId: number) => {
    try {
      const res = await api.post<ApiEnvelope<{reset_count: number}>>(
        `/api/subscription/admin/subscriptions/${subId}/reset`,
        {advance_reset_time: advanceResetOnManual},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Subscription quota reset'));
      await mutateSubs();
    } catch (err) {
      handleServerError(err, t('Failed to reset subscription'));
    }
  };

  const handleInvalidateSub = async (subId: number) => {
    try {
      const res = await api.post<ApiEnvelope<AdminUserSubDto>>(
        `/api/subscription/admin/subscriptions/${subId}/invalidate`,
        {},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Subscription invalidated'));
      await mutateSubs();
    } catch (err) {
      handleServerError(err, t('Failed to invalidate subscription'));
    }
  };

  const handleDeleteSub = async (subId: number) => {
    try {
      const res = await api.delete<ApiEnvelope<null>>(
        `/api/subscription/admin/subscriptions/${subId}`,
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Subscription deleted'));
      await mutateSubs();
    } catch (err) {
      handleServerError(err, t('Failed to delete subscription'));
    }
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div>
        <Heading as="h1" size="large">
          {t('Subscriptions Management')}
        </Heading>
        <Text as="p" size="small" className="mt-1 block text-ink-muted">
          {t(
            'Configure USD subscription plans, periodic quota resets, group upgrades, and user bindings',
          )}
        </Text>
      </div>

      {/* Create Plan Form */}
      <Card padding="normal">
        <form onSubmit={handleCreatePlan} className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Create Subscription Plan')}
          </Heading>
          <Separator />
          <div className="grid gap-4 sm:grid-cols-4">
            <FormControl id="sub-plan-title" required>
              <FormControl.Label>{t('Title')}</FormControl.Label>
              <TextInput
                id="sub-plan-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Pro Monthly"
                block
              />
            </FormControl>

            <FormControl id="sub-plan-price" required>
              <FormControl.Label>{t('Price (USD <= 9999)')}</FormControl.Label>
              <TextInput
                id="sub-plan-price"
                type="number"
                step="0.01"
                min={0}
                max={9999}
                value={priceUsd}
                onChange={(e) => setPriceUsd(e.target.value)}
                block
              />
            </FormControl>

            <FormControl id="sub-plan-quota" required>
              <FormControl.Label>
                {t('Total Quota (0 = Unlimited)')}
              </FormControl.Label>
              <TextInput
                id="sub-plan-quota"
                type="number"
                min={0}
                value={totalQuota}
                onChange={(e) => setTotalQuota(e.target.value)}
                block
              />
            </FormControl>

            <FormControl id="sub-plan-reset">
              <FormControl.Label>{t('Reset Period')}</FormControl.Label>
              <NativeSelect
                id="sub-plan-reset"
                value={resetPeriod}
                onChange={(e) => setResetPeriod(e.target.value)}
                block
              >
                <NativeSelect.Option value="never">
                  {t('Never')}
                </NativeSelect.Option>
                <NativeSelect.Option value="daily">
                  {t('Daily (00:00 UTC)')}
                </NativeSelect.Option>
                <NativeSelect.Option value="weekly">
                  {t('Weekly (Mon 00:00 UTC)')}
                </NativeSelect.Option>
                <NativeSelect.Option value="monthly">
                  {t('Monthly (1st 00:00 UTC)')}
                </NativeSelect.Option>
              </NativeSelect>
            </FormControl>
          </div>

          <div className="grid gap-4 sm:grid-cols-4">
            <FormControl id="sub-plan-dur-unit">
              <FormControl.Label>{t('Duration Unit')}</FormControl.Label>
              <NativeSelect
                id="sub-plan-dur-unit"
                value={durationUnit}
                onChange={(e) => setDurationUnit(e.target.value)}
                block
              >
                <NativeSelect.Option value="hour">
                  {t('Hour')}
                </NativeSelect.Option>
                <NativeSelect.Option value="day">
                  {t('Day')}
                </NativeSelect.Option>
                <NativeSelect.Option value="month">
                  {t('Month')}
                </NativeSelect.Option>
                <NativeSelect.Option value="year">
                  {t('Year')}
                </NativeSelect.Option>
              </NativeSelect>
            </FormControl>

            <FormControl id="sub-plan-dur-val">
              <FormControl.Label>{t('Duration Value')}</FormControl.Label>
              <TextInput
                id="sub-plan-dur-val"
                type="number"
                min={1}
                value={durationValue}
                onChange={(e) => setDurationValue(e.target.value)}
                block
              />
            </FormControl>

            <FormControl id="sub-plan-upgrade-group">
              <FormControl.Label>{t('Upgrade Group')}</FormControl.Label>
              <TextInput
                id="sub-plan-upgrade-group"
                value={upgradeGroup}
                onChange={(e) => setUpgradeGroup(e.target.value)}
                placeholder="vip"
                block
              />
            </FormControl>

            <FormControl id="sub-plan-downgrade-group">
              <FormControl.Label>{t('Downgrade Group')}</FormControl.Label>
              <TextInput
                id="sub-plan-downgrade-group"
                value={downgradeGroup}
                onChange={(e) => setDowngradeGroup(e.target.value)}
                placeholder="default"
                block
              />
            </FormControl>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={allowOverflow}
                onChange={(e) => setAllowOverflow(e.target.checked)}
              />
              <span>{t('Allow fallback overflow to wallet balance')}</span>
            </label>

            <Button type="submit" variant="primary" disabled={creatingPlan}>
              {creatingPlan ? t('Creating...') : t('Create Plan')}
            </Button>
          </div>
        </form>
      </Card>

      {/* Plans Catalog */}
      <Card padding="normal">
        <div className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Subscription Plans')}
          </Heading>
          <Separator />
          {plansLoading ? (
            <Spinner />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2 pr-3">ID</th>
                    <th className="py-2 pr-3">{t('Title')}</th>
                    <th className="py-2 pr-3">{t('Price')}</th>
                    <th className="py-2 pr-3">{t('Quota')}</th>
                    <th className="py-2 pr-3">{t('Reset')}</th>
                    <th className="py-2 pr-3">{t('Overflow')}</th>
                    <th className="py-2 pr-3">{t('Status')}</th>
                    <th className="py-2">{t('Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {plans.map((plan) => (
                    <tr key={plan.id} className="border-b border-line/60">
                      <td className="py-2 pr-3">{plan.id}</td>
                      <td className="py-2 pr-3 font-medium">{plan.title}</td>
                      <td className="py-2 pr-3">
                        {formatCurrencyFromUsd(
                          plan.priceAmount,
                          currency,
                          language,
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {plan.totalQuota === 0
                          ? t('Unlimited')
                          : formatQuotaWithCurrency(
                              plan.totalQuota,
                              currency,
                              language,
                            )}
                      </td>
                      <td className="py-2 pr-3">{plan.resetPeriod}</td>
                      <td className="py-2 pr-3">
                        {plan.allowWalletOverflow ? t('Allowed') : t('Blocked')}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge
                          variant={plan.enabled ? 'primary' : 'outline'}
                          size="small"
                        >
                          {plan.enabled ? t('Enabled') : t('Disabled')}
                        </Badge>
                      </td>
                      <td className="py-2">
                        <Button
                          type="button"
                          size="small"
                          variant="default"
                          onClick={() => void handleTogglePlanStatus(plan)}
                        >
                          {plan.enabled ? t('Disable') : t('Enable')}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      {/* Bind & Manage User Subscriptions */}
      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading as="h2" size="medium">
              {t('User Subscriptions')}
            </Heading>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={advanceResetOnManual}
                onChange={(e) => setAdvanceResetOnManual(e.target.checked)}
              />
              <span>{t('Advance next_reset_time on manual reset')}</span>
            </label>
          </div>
          <Separator />

          <form
            onSubmit={handleBind}
            className="flex flex-wrap items-end gap-3"
          >
            <FormControl id="bind-user-id">
              <FormControl.Label>{t('User ID')}</FormControl.Label>
              <TextInput
                id="bind-user-id"
                type="number"
                min={1}
                value={bindUserId}
                onChange={(e) => setBindUserId(e.target.value)}
                block
              />
            </FormControl>

            <FormControl id="bind-plan-id">
              <FormControl.Label>{t('Plan')}</FormControl.Label>
              <NativeSelect
                id="bind-plan-id"
                value={bindPlanId || String(plans[0]?.id ?? '')}
                onChange={(e) => setBindPlanId(e.target.value)}
                block
              >
                {plans.map((p) => (
                  <NativeSelect.Option key={p.id} value={String(p.id)}>
                    #{p.id} {p.title}
                  </NativeSelect.Option>
                ))}
              </NativeSelect>
            </FormControl>

            <Button type="submit" variant="primary" disabled={binding}>
              {binding ? t('Binding...') : t('Bind Plan')}
            </Button>
          </form>

          {subsLoading ? (
            <Spinner />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2 pr-3">ID</th>
                    <th className="py-2 pr-3">{t('User')}</th>
                    <th className="py-2 pr-3">{t('Plan')}</th>
                    <th className="py-2 pr-3">{t('Used / Total')}</th>
                    <th className="py-2 pr-3">{t('Expires')}</th>
                    <th className="py-2 pr-3">{t('Status')}</th>
                    <th className="py-2">{t('Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(subsData?.items ?? []).map((sub) => (
                    <tr key={sub.id} className="border-b border-line/60">
                      <td className="py-2 pr-3">{sub.id}</td>
                      <td className="py-2 pr-3">
                        #{sub.userId} {sub.username ?? ''}
                      </td>
                      <td className="py-2 pr-3">{sub.planTitleSnapshot}</td>
                      <td className="py-2 pr-3">
                        {formatQuotaWithCurrency(
                          sub.amountUsed,
                          currency,
                          language,
                        )}{' '}
                        /{' '}
                        {sub.amountTotal === 0
                          ? t('Unlimited')
                          : formatQuotaWithCurrency(
                              sub.amountTotal,
                              currency,
                              language,
                            )}
                      </td>
                      <td className="py-2 pr-3 text-xs text-ink-muted">
                        {formatTimestamp(sub.endTime, language)}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge
                          variant={
                            sub.status === 'active' ? 'primary' : 'outline'
                          }
                          size="small"
                        >
                          {sub.status}
                        </Badge>
                      </td>
                      <td className="py-2">
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            type="button"
                            size="small"
                            variant="default"
                            onClick={() => void handleResetSub(sub.id)}
                          >
                            {t('Reset')}
                          </Button>
                          {sub.status === 'active' && (
                            <Button
                              type="button"
                              size="small"
                              variant="default"
                              onClick={() => void handleInvalidateSub(sub.id)}
                            >
                              {t('Invalidate')}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="small"
                            variant="danger"
                            onClick={() => void handleDeleteSub(sub.id)}
                          >
                            {t('Delete')}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
