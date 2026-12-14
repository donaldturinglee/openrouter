import {
  Badge,
  Button,
  Card,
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

import {useAuthStore, type AuthUser} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';
import {
  formatCurrencyFromUsd,
  formatNumber,
  formatQuotaWithCurrency,
  formatTimestamp,
} from '@/utilities/format';
import {api} from '@/utilities/http';

interface CreemProductDto {
  productId: string;
  name: string;
  price: number;
  quota: number;
  currency?: string;
}

interface TopUpInfoDto {
  compliance_confirmed: boolean;
  enable_epay: boolean;
  enable_stripe: boolean;
  enable_creem: boolean;
  enable_waffo: boolean;
  enable_waffo_pancake: boolean;
  min_topup: number;
  stripe_min_topup: number;
  waffo_min_topup: number;
  waffo_pancake_min_topup: number;
  amount_options: number[];
  amount_discount: Record<string, number>;
  creem_products: CreemProductDto[];
}

interface SubscriptionPlanDto {
  id: number;
  title: string;
  subtitle: string;
  description: string;
  priceAmount: number;
  currency: string;
  durationUnit: string;
  durationValue: number;
  totalQuota: number;
  resetPeriod: string;
  allowWalletOverflow: boolean;
  upgradeGroup: string;
}

interface UserSubscriptionDto {
  id: number;
  planId: number;
  planTitleSnapshot: string;
  status: string;
  startTime: number;
  endTime: number;
  amountTotal: number;
  amountUsed: number;
  resetPeriod: string;
  nextResetTime: number;
  allowWalletOverflow: boolean;
}

interface SubscriptionOrderDto {
  id: number;
  planId: number;
  tradeNo: string;
  paymentMethod: string;
  priceAmount: number;
  quotaDeducted: number;
  status: string;
  createTime: number;
}

interface SelfSubscriptionsOverviewDto {
  billing_preference:
    'subscription_first' | 'wallet_first' | 'subscription_only' | 'wallet_only';
  subscriptions: UserSubscriptionDto[];
  orders: SubscriptionOrderDto[];
}

interface TopUpRecordDto {
  id: number;
  amount: number;
  money: number;
  currency: string;
  tradeNo: string;
  paymentMethod: string;
  createTime: number;
  completeTime: number;
  status: string;
}

interface TopUpListResponseDto {
  items: TopUpRecordDto[];
  total: number;
  page: number;
  page_size: number;
}

/**
 * Self-service monetization hub (`/wallet`, `ROADMAP.md:323`):
 * balance & subscription cards, billing preference selector, online top-up with discount tiers,
 * redemption code entry, subscription purchase, 30-day billing history, referral link, and reward transfer.
 */
export function WalletPage() {
  const {t, language} = useTranslation();
  const currency = useSystemConfigStore((state) => state.currency);
  const storeUser = useAuthStore((state) => state.user);
  const updateStoreUser = useAuthStore((state) => state.updateUser);

  const {
    data: selfUser,
    isLoading: userLoading,
    mutate: mutateUser,
  } = useSWR<AuthUser>('wallet-self-user', async () => {
    const res = await api.get<ApiEnvelope<AuthUser>>('/api/user/self', {
      disableDuplicate: true,
    });
    const checked = requireServerSuccess(res.data);
    if (checked.data) {
      updateStoreUser(checked.data);
      return checked.data;
    }
    throw new Error('Failed to load user');
  });

  const {data: topUpInfo} = useSWR<TopUpInfoDto>(
    'wallet-topup-info',
    async () => {
      const res = await api.get<ApiEnvelope<TopUpInfoDto>>(
        '/api/user/topup/info',
        {disableDuplicate: true},
      );
      return (
        requireServerSuccess(res.data).data ?? {
          compliance_confirmed: false,
          enable_epay: false,
          enable_stripe: false,
          enable_creem: false,
          enable_waffo: false,
          enable_waffo_pancake: false,
          min_topup: 1,
          stripe_min_topup: 1,
          waffo_min_topup: 1,
          waffo_pancake_min_topup: 1,
          amount_options: [10, 20, 50, 100],
          amount_discount: {},
          creem_products: [],
        }
      );
    },
  );

  const {data: plans = []} = useSWR<SubscriptionPlanDto[]>(
    'wallet-subscription-plans',
    async () => {
      const res = await api.get<ApiEnvelope<SubscriptionPlanDto[]>>(
        '/api/subscription/plans',
        {disableDuplicate: true},
      );
      return requireServerSuccess(res.data).data ?? [];
    },
  );

  const {data: subOverview, mutate: mutateSubOverview} =
    useSWR<SelfSubscriptionsOverviewDto>('wallet-sub-overview', async () => {
      const res = await api.get<ApiEnvelope<SelfSubscriptionsOverviewDto>>(
        '/api/subscription/self',
        {disableDuplicate: true},
      );
      return (
        requireServerSuccess(res.data).data ?? {
          billing_preference: 'subscription_first',
          subscriptions: [],
          orders: [],
        }
      );
    });

  const [historyKeyword, setHistoryKeyword] = useState('');
  const {data: topUpHistory, mutate: mutateHistory} =
    useSWR<TopUpListResponseDto>(
      ['wallet-topup-history', historyKeyword],
      async () => {
        const qs = historyKeyword.trim()
          ? `?p=1&size=20&keyword=${encodeURIComponent(historyKeyword.trim())}`
          : '?p=1&size=20';
        const res = await api.get<ApiEnvelope<TopUpListResponseDto>>(
          `/api/user/topup/self${qs}`,
          {disableDuplicate: true},
        );
        return (
          requireServerSuccess(res.data).data ?? {
            items: [],
            total: 0,
            page: 1,
            page_size: 20,
          }
        );
      },
    );

  const [topUpGateway, setTopUpGateway] = useState<
    'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo_pancake'
  >('stripe');
  const [topUpAmount, setTopUpAmount] = useState('10');
  const [selectedCreemProduct, setSelectedCreemProduct] = useState('');
  const [submittingTopUp, setSubmittingTopUp] = useState(false);
  const [latestCheckoutUrl, setLatestCheckoutUrl] = useState('');

  const [redemptionKey, setRedemptionKey] = useState('');
  const [redeeming, setRedeeming] = useState(false);

  const [planPayMethod, setPlanPayMethod] = useState<
    'balance' | 'epay' | 'stripe' | 'creem' | 'waffo_pancake'
  >('balance');
  const [purchasingPlanId, setPurchasingPlanId] = useState<number | null>(null);
  const [savingPref, setSavingPref] = useState(false);

  const [transferQuotaInput, setTransferQuotaInput] = useState('');
  const [transferring, setTransferring] = useState(false);

  const activeUser = selfUser ?? storeUser;

  if (userLoading && !activeUser) {
    return (
      <div className="flex flex-1 items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  const activeSubs = (subOverview?.subscriptions ?? []).filter(
    (s) => s.status === 'active',
  );

  const referralCode = activeUser?.aff_code ?? '';
  const referralUrl =
    typeof window !== 'undefined' && referralCode
      ? `${window.location.origin}/sign-up?aff=${encodeURIComponent(referralCode)}`
      : '';

  const handlePreferenceChange = async (nextPref: string) => {
    setSavingPref(true);
    try {
      const res = await api.post<ApiEnvelope<{billing_preference: string}>>(
        '/api/subscription/preference',
        {billing_preference: nextPref},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Billing preference updated'));
      await Promise.all([mutateSubOverview(), mutateUser()]);
    } catch (err) {
      handleServerError(err, t('Failed to update billing preference'));
    } finally {
      setSavingPref(false);
    }
  };

  const handleTopUpSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmittingTopUp(true);
    setLatestCheckoutUrl('');
    try {
      let endpoint = '/api/user/stripe/pay';
      let payload: Record<string, unknown> = {amount: Number(topUpAmount)};

      if (topUpGateway === 'epay') {
        endpoint = '/api/user/pay';
        payload = {amount: Number(topUpAmount), payment_method: 'alipay'};
      } else if (topUpGateway === 'creem') {
        endpoint = '/api/user/creem/pay';
        const prodId =
          selectedCreemProduct || topUpInfo?.creem_products[0]?.productId || '';
        payload = {product_id: prodId};
      } else if (topUpGateway === 'waffo') {
        endpoint = '/api/user/waffo/pay';
      } else if (topUpGateway === 'waffo_pancake') {
        endpoint = '/api/user/waffo-pancake/pay';
      }

      const res = await api.post<ApiEnvelope<Record<string, unknown>>>(
        endpoint,
        payload,
        {skipErrorHandler: true},
      );
      const out = requireServerSuccess(res.data).data ?? {};
      const link = String(
        out.pay_link ?? out.checkout_url ?? out.url ?? '',
      ).trim();
      setLatestCheckoutUrl(link);
      toast.success(t('Top-up order created'));
      await mutateHistory();
    } catch (err) {
      handleServerError(err, t('Failed to create top-up order'));
    } finally {
      setSubmittingTopUp(false);
    }
  };

  const handleRedeem = async (e: FormEvent) => {
    e.preventDefault();
    const key = redemptionKey.trim();
    if (!key) {
      toast.error(t('Enter a redemption code'));
      return;
    }
    setRedeeming(true);
    try {
      const res = await api.post<ApiEnvelope<number>>(
        '/api/user/topup',
        {key},
        {skipErrorHandler: true},
      );
      const awarded = requireServerSuccess(res.data).data ?? 0;
      toast.success(
        `${t('Redeemed successfully')}: ${formatQuotaWithCurrency(awarded, currency, language)}`,
      );
      setRedemptionKey('');
      await mutateUser();
    } catch (err) {
      handleServerError(err, t('Failed to redeem code'));
    } finally {
      setRedeeming(false);
    }
  };

  const handlePurchasePlan = async (planId: number) => {
    setPurchasingPlanId(planId);
    try {
      const res = await api.post<
        ApiEnvelope<{checkout?: Record<string, unknown>}>
      >(
        '/api/subscription/purchase',
        {plan_id: planId, payment_method: planPayMethod},
        {skipErrorHandler: true},
      );
      const data = requireServerSuccess(res.data).data;
      const checkoutUrl = String(
        data?.checkout?.checkout_url ?? data?.checkout?.url ?? '',
      ).trim();
      if (checkoutUrl) {
        setLatestCheckoutUrl(checkoutUrl);
      }
      toast.success(t('Subscription order processed'));
      await Promise.all([mutateSubOverview(), mutateUser()]);
    } catch (err) {
      handleServerError(err, t('Failed to purchase subscription'));
    } finally {
      setPurchasingPlanId(null);
    }
  };

  const handleAffiliateTransfer = async (e: FormEvent) => {
    e.preventDefault();
    const rawQuota = Math.trunc(Number(transferQuotaInput));
    if (!Number.isFinite(rawQuota) || rawQuota <= 0) {
      toast.error(t('Enter a valid transfer quota'));
      return;
    }
    setTransferring(true);
    try {
      const res = await api.post<ApiEnvelope<{transferred_quota: number}>>(
        '/api/user/aff_transfer',
        {quota: rawQuota},
        {skipErrorHandler: true},
      );
      requireServerSuccess(res.data);
      toast.success(t('Referral reward transferred to wallet'));
      setTransferQuotaInput('');
      await mutateUser();
    } catch (err) {
      handleServerError(err, t('Failed to transfer referral reward'));
    } finally {
      setTransferring(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div>
        <Heading as="h1" size="large">
          {t('Wallet & Subscriptions')}
        </Heading>
        <Text as="p" size="small" className="mt-1 block text-ink-muted">
          {t(
            'Manage wallet balance, subscriptions, redemption codes, and referral rewards',
          )}
        </Text>
      </div>

      {/* Balance & Active Subscriptions Summary */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card padding="normal">
          <Text size="small" className="block text-ink-muted">
            {t('Wallet Balance')}
          </Text>
          <Heading as="h2" size="large" className="mt-1">
            {formatQuotaWithCurrency(
              activeUser?.quota ?? 0,
              currency,
              language,
            )}
          </Heading>
          <Text size="small" className="mt-2 block text-ink-muted">
            {t('Historical Usage')}:{' '}
            {formatQuotaWithCurrency(
              activeUser?.used_quota ?? 0,
              currency,
              language,
            )}
          </Text>
        </Card>

        <Card padding="normal">
          <Text size="small" className="block text-ink-muted">
            {t('Active Subscriptions')}
          </Text>
          <Heading as="h2" size="large" className="mt-1">
            {formatNumber(activeSubs.length, language)}
          </Heading>
          <Text size="small" className="mt-2 block text-ink-muted">
            {activeSubs[0]
              ? `${activeSubs[0].planTitleSnapshot} (${
                  activeSubs[0].amountTotal === 0
                    ? t('Unlimited')
                    : `${formatQuotaWithCurrency(
                        Math.max(
                          0,
                          activeSubs[0].amountTotal - activeSubs[0].amountUsed,
                        ),
                        currency,
                        language,
                      )} ${t('left')}`
                })`
              : t('No active subscription')}
          </Text>
        </Card>

        <Card padding="normal">
          <FormControl id="wallet-billing-pref">
            <FormControl.Label>{t('Deduction Preference')}</FormControl.Label>
            <NativeSelect
              id="wallet-billing-pref"
              value={subOverview?.billing_preference ?? 'subscription_first'}
              disabled={savingPref}
              onChange={(e) => void handlePreferenceChange(e.target.value)}
              block
            >
              <NativeSelect.Option value="subscription_first">
                {t('Subscription first (fallback to wallet)')}
              </NativeSelect.Option>
              <NativeSelect.Option value="wallet_first">
                {t('Wallet first (fallback to subscription)')}
              </NativeSelect.Option>
              <NativeSelect.Option value="subscription_only">
                {t('Subscription only')}
              </NativeSelect.Option>
              <NativeSelect.Option value="wallet_only">
                {t('Wallet only')}
              </NativeSelect.Option>
            </NativeSelect>
          </FormControl>
        </Card>
      </div>

      {/* Online Top-Up & Redemption Code Entry */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card padding="normal">
          <form onSubmit={handleTopUpSubmit} className="space-y-4">
            <div className="flex items-center justify-between">
              <Heading as="h2" size="medium">
                {t('Online Top-Up')}
              </Heading>
              {topUpInfo && !topUpInfo.compliance_confirmed && (
                <Badge variant="outline" size="small">
                  {t('Pending admin compliance confirmation')}
                </Badge>
              )}
            </div>
            <Separator />

            <div className="flex flex-wrap gap-2">
              {(topUpInfo?.amount_options ?? [10, 20, 50, 100]).map((amt) => {
                const discount = topUpInfo?.amount_discount?.[String(amt)];
                return (
                  <Button
                    key={amt}
                    type="button"
                    size="small"
                    variant={
                      topUpAmount === String(amt) ? 'primary' : 'default'
                    }
                    onClick={() => setTopUpAmount(String(amt))}
                  >
                    {formatNumber(amt, language)}
                    {discount && discount < 1
                      ? ` (${Math.round(discount * 100)}%)`
                      : ''}
                  </Button>
                );
              })}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <FormControl id="wallet-topup-gateway">
                <FormControl.Label>{t('Payment Gateway')}</FormControl.Label>
                <NativeSelect
                  id="wallet-topup-gateway"
                  value={topUpGateway}
                  onChange={(e) =>
                    setTopUpGateway(
                      e.target.value as
                        'epay' | 'stripe' | 'creem' | 'waffo' | 'waffo_pancake',
                    )
                  }
                  block
                >
                  <NativeSelect.Option value="stripe">
                    Stripe
                  </NativeSelect.Option>
                  <NativeSelect.Option value="epay">Epay</NativeSelect.Option>
                  <NativeSelect.Option value="creem">Creem</NativeSelect.Option>
                  <NativeSelect.Option value="waffo">Waffo</NativeSelect.Option>
                  <NativeSelect.Option value="waffo_pancake">
                    Waffo Pancake
                  </NativeSelect.Option>
                </NativeSelect>
              </FormControl>

              {topUpGateway === 'creem' ? (
                <FormControl id="wallet-creem-product">
                  <FormControl.Label>{t('Creem Package')}</FormControl.Label>
                  <NativeSelect
                    id="wallet-creem-product"
                    value={selectedCreemProduct}
                    onChange={(e) => setSelectedCreemProduct(e.target.value)}
                    block
                  >
                    {(topUpInfo?.creem_products ?? []).map((prod) => (
                      <NativeSelect.Option
                        key={prod.productId}
                        value={prod.productId}
                      >
                        {prod.name} (
                        {formatQuotaWithCurrency(
                          prod.quota,
                          currency,
                          language,
                        )}
                        )
                      </NativeSelect.Option>
                    ))}
                  </NativeSelect>
                </FormControl>
              ) : (
                <FormControl id="wallet-topup-amount">
                  <FormControl.Label>{t('Top-Up Units')}</FormControl.Label>
                  <TextInput
                    id="wallet-topup-amount"
                    type="number"
                    min={1}
                    value={topUpAmount}
                    onChange={(e) => setTopUpAmount(e.target.value)}
                    block
                  />
                </FormControl>
              )}
            </div>

            {latestCheckoutUrl && (
              <Text size="small" className="block break-all text-ink-muted">
                {t('Checkout URL')}: {latestCheckoutUrl}
              </Text>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                variant="primary"
                disabled={submittingTopUp}
              >
                {submittingTopUp
                  ? t('Processing...')
                  : t('Create Top-Up Order')}
              </Button>
            </div>
          </form>
        </Card>

        <Card padding="normal">
          <form onSubmit={handleRedeem} className="space-y-4">
            <Heading as="h2" size="medium">
              {t('Redeem Code')}
            </Heading>
            <Separator />
            <FormControl id="wallet-redemption-key">
              <FormControl.Label>{t('Redemption Code')}</FormControl.Label>
              <TextInput
                id="wallet-redemption-key"
                placeholder="32-character hexadecimal key"
                value={redemptionKey}
                onChange={(e) => setRedemptionKey(e.target.value)}
                block
              />
            </FormControl>
            <div className="flex justify-end">
              <Button type="submit" variant="primary" disabled={redeeming}>
                {redeeming ? t('Redeeming...') : t('Redeem')}
              </Button>
            </div>
          </form>
        </Card>
      </div>

      {/* Self-Service Subscription Plans */}
      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading as="h2" size="medium">
              {t('Subscription Plans')}
            </Heading>
            <div className="w-52">
              <NativeSelect
                aria-label={t('Subscription payment method')}
                value={planPayMethod}
                onChange={(e) =>
                  setPlanPayMethod(
                    e.target.value as
                      'balance' | 'epay' | 'stripe' | 'creem' | 'waffo_pancake',
                  )
                }
                block
              >
                <NativeSelect.Option value="balance">
                  {t('Pay with Wallet Balance')}
                </NativeSelect.Option>
                <NativeSelect.Option value="stripe">Stripe</NativeSelect.Option>
                <NativeSelect.Option value="epay">Epay</NativeSelect.Option>
                <NativeSelect.Option value="creem">Creem</NativeSelect.Option>
                <NativeSelect.Option value="waffo_pancake">
                  Waffo Pancake
                </NativeSelect.Option>
              </NativeSelect>
            </div>
          </div>
          <Separator />

          {plans.length === 0 ? (
            <Text size="small" className="block text-ink-muted">
              {t('No subscription plans are currently published.')}
            </Text>
          ) : (
            <div className="grid gap-4 md:grid-cols-3">
              {plans.map((plan) => (
                <Card key={plan.id} padding="normal">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Heading as="h3" size="small">
                        {plan.title}
                      </Heading>
                      <Badge variant="primary" size="small">
                        {formatCurrencyFromUsd(
                          plan.priceAmount,
                          currency,
                          language,
                        )}
                      </Badge>
                    </div>
                    {plan.subtitle && (
                      <Text size="small" className="block text-ink-muted">
                        {plan.subtitle}
                      </Text>
                    )}
                    <Text size="small" className="block">
                      {t('Quota')}:{' '}
                      {plan.totalQuota === 0
                        ? t('Unlimited')
                        : formatQuotaWithCurrency(
                            plan.totalQuota,
                            currency,
                            language,
                          )}
                    </Text>
                    <Text size="small" className="block text-ink-muted">
                      {t('Duration')}: {plan.durationValue} {plan.durationUnit}{' '}
                      · {t('Reset')}: {plan.resetPeriod}
                    </Text>
                    <Button
                      type="button"
                      variant="primary"
                      size="small"
                      disabled={purchasingPlanId === plan.id}
                      onClick={() => void handlePurchasePlan(plan.id)}
                    >
                      {purchasingPlanId === plan.id
                        ? t('Purchasing...')
                        : t('Subscribe')}
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* Referral Rewards & Transfer */}
      <Card padding="normal">
        <div className="space-y-4">
          <Heading as="h2" size="medium">
            {t('Referral Program')}
          </Heading>
          <Separator />

          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <Text size="small" className="block text-ink-muted">
                {t('Invited Users')}
              </Text>
              <Text weight="semibold">
                {formatNumber(activeUser?.aff_count ?? 0, language)}
              </Text>
            </div>
            <div>
              <Text size="small" className="block text-ink-muted">
                {t('Transferable Reward')}
              </Text>
              <Text weight="semibold">
                {formatQuotaWithCurrency(
                  activeUser?.aff_quota ?? 0,
                  currency,
                  language,
                )}
              </Text>
            </div>
            <div>
              <Text size="small" className="block text-ink-muted">
                {t('Total Historical Reward')}
              </Text>
              <Text weight="semibold">
                {formatQuotaWithCurrency(
                  activeUser?.aff_history_quota ?? 0,
                  currency,
                  language,
                )}
              </Text>
            </div>
          </div>

          {referralUrl && (
            <FormControl id="wallet-referral-link">
              <FormControl.Label>{t('Your Referral Link')}</FormControl.Label>
              <TextInput
                id="wallet-referral-link"
                readOnly
                value={referralUrl}
                block
              />
            </FormControl>
          )}

          <form
            onSubmit={handleAffiliateTransfer}
            className="flex flex-wrap items-end gap-3"
          >
            <div className="min-w-56 flex-1">
              <FormControl id="wallet-aff-transfer">
                <FormControl.Label>
                  {t('Transfer Reward Quota to Wallet')}
                </FormControl.Label>
                <TextInput
                  id="wallet-aff-transfer"
                  type="number"
                  min={1}
                  placeholder={String(currency.quotaPerUnit)}
                  value={transferQuotaInput}
                  onChange={(e) => setTransferQuotaInput(e.target.value)}
                  block
                />
              </FormControl>
            </div>
            <Button type="submit" variant="primary" disabled={transferring}>
              {transferring ? t('Transferring...') : t('Transfer')}
            </Button>
          </form>
        </div>
      </Card>

      {/* 30-Day Billing History */}
      <Card padding="normal">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Heading as="h2" size="medium">
              {t('Recent Top-Up History (Last 30 Days)')}
            </Heading>
            <div className="w-64">
              <TextInput
                aria-label={t('Search top-up orders')}
                placeholder={t('Search trade number or gateway')}
                value={historyKeyword}
                onChange={(e) => setHistoryKeyword(e.target.value)}
                block
              />
            </div>
          </div>
          <Separator />

          {(topUpHistory?.items ?? []).length === 0 ? (
            <Text size="small" className="block text-ink-muted">
              {t('No top-up records in the last 30 days.')}
            </Text>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2 pr-3">{t('Trade No')}</th>
                    <th className="py-2 pr-3">{t('Gateway')}</th>
                    <th className="py-2 pr-3">{t('Amount')}</th>
                    <th className="py-2 pr-3">{t('Status')}</th>
                    <th className="py-2">{t('Created')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(topUpHistory?.items ?? []).map((item) => (
                    <tr key={item.id} className="border-b border-line/60">
                      <td className="py-2 pr-3 font-mono text-xs">
                        {item.tradeNo}
                      </td>
                      <td className="py-2 pr-3">{item.paymentMethod}</td>
                      <td className="py-2 pr-3">
                        {item.paymentMethod === 'creem'
                          ? formatQuotaWithCurrency(
                              item.amount,
                              currency,
                              language,
                            )
                          : `${formatNumber(item.amount, language)} (${item.money} ${item.currency})`}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge
                          variant={
                            item.status === 'success' ? 'primary' : 'outline'
                          }
                          size="small"
                        >
                          {item.status}
                        </Badge>
                      </td>
                      <td className="py-2 text-xs text-ink-muted">
                        {formatTimestamp(item.createTime, language)}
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
