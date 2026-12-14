import {
  Badge,
  Button,
  Card,
  FormControl,
  Heading,
  NativeSelect,
  Spinner,
  Text,
  TextInput,
  toast,
} from '@gamecrafters/base-ui/react';
import {useMemo, useState} from 'react';
import {Link} from 'react-router';
import useSWR from 'swr';

import {PublicLayout} from '@/components/layout/PublicLayout';
import {
  SparklineMiniSvg,
  type ModelSparklineDto,
} from '@/features/pricing/ModelRankingsAndDetailPages';
import {useAuthStore} from '@/stores/auth';
import {useTranslation} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {formatCurrencyFromUsd, formatNumber} from '@/utilities/format';
import {api} from '@/utilities/http';

/** Vendor entry returned by `GET /api/pricing`. */
export interface PricingVendorItem {
  id: number;
  name: string;
  description?: string;
  icon?: string;
}

/** Endpoint descriptor returned by `GET /api/pricing`. */
export interface PricingEndpointInfo {
  path: string;
  method: string;
}

/** Model pricing catalog entry returned by `GET /api/pricing`. */
export interface PricingModelItem {
  model_name: string;
  description?: string;
  icon?: string;
  tags?: string;
  vendor_id?: number;
  quota_type: number;
  model_ratio: number;
  model_price: number;
  owner_by: string;
  completion_ratio: number;
  cache_ratio?: number;
  create_cache_ratio?: number;
  image_ratio?: number;
  audio_ratio?: number;
  audio_completion_ratio?: number;
  enable_groups: string[];
  supported_endpoint_types: string[];
  billing_mode?: string;
  billing_expr?: string;
}

/** Envelope returned by `GET /api/pricing`. */
export interface PricingCatalogPayload {
  success: boolean;
  data: PricingModelItem[];
  vendors: PricingVendorItem[];
  group_ratio: Record<string, number>;
  usable_group: Record<string, string>;
  supported_endpoint: Record<string, PricingEndpointInfo>;
  auto_groups: string[];
  pricing_version?: string;
  sparklines?: Record<string, ModelSparklineDto>;
}

async function fetchPricingCatalog(): Promise<PricingCatalogPayload> {
  const response = await api.get<PricingCatalogPayload>('/api/pricing', {
    skipAuthRefresh: true,
    skipErrorHandler: true,
    disableDuplicate: true,
  });
  return response.data;
}

function splitTags(raw?: string): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * Public and console Model Square (`/pricing`) displaying searchable models,
 * vendor/endpoint/capability filters, group ratio selector, and multi-currency token/call prices.
 */
export function PricingPage() {
  const {t, language} = useTranslation();
  const userGroup = useAuthStore((state) => state.user?.group ?? '');
  const currency = useSystemConfigStore((state) => state.currency);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedVendorId, setSelectedVendorId] = useState<string>('all');
  const [selectedEndpoint, setSelectedEndpoint] = useState<string>('all');
  const [selectedCapability, setSelectedCapability] = useState<string>('all');
  const [selectedGroupOverride, setSelectedGroupOverride] =
    useState<string>('');
  const [copiedModel, setCopiedModel] = useState<string | null>(null);

  const {data, error, isLoading, mutate} = useSWR<PricingCatalogPayload>(
    '/api/pricing',
    fetchPricingCatalog,
  );

  const usableGroups = useMemo(
    () => data?.usable_group ?? {},
    [data?.usable_group],
  );
  const groupRatios = useMemo(
    () => data?.group_ratio ?? {},
    [data?.group_ratio],
  );

  const groupKeys = useMemo(
    () => Object.keys(usableGroups).filter((g) => g !== 'auto'),
    [usableGroups],
  );

  const activeGroup = useMemo(() => {
    if (
      selectedGroupOverride !== '' &&
      (selectedGroupOverride === 'all' ||
        Object.prototype.hasOwnProperty.call(
          usableGroups,
          selectedGroupOverride,
        ))
    ) {
      return selectedGroupOverride;
    }
    if (
      userGroup &&
      Object.prototype.hasOwnProperty.call(usableGroups, userGroup)
    ) {
      return userGroup;
    }
    if (Object.prototype.hasOwnProperty.call(usableGroups, 'default')) {
      return 'default';
    }
    return groupKeys[0] ?? 'all';
  }, [groupKeys, selectedGroupOverride, usableGroups, userGroup]);

  const effectiveGroupRatio = useMemo(() => {
    if (activeGroup === 'all') {
      return 1;
    }
    const ratio = groupRatios[activeGroup];
    return typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : 1;
  }, [activeGroup, groupRatios]);

  const vendorNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const vendor of data?.vendors ?? []) {
      map.set(vendor.id, vendor.name);
    }
    return map;
  }, [data?.vendors]);

  const capabilityOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of data?.data ?? []) {
      for (const tag of splitTags(item.tags)) {
        set.add(tag);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [data?.data]);

  const endpointOptions = useMemo(
    () => Object.keys(data?.supported_endpoint ?? {}).sort(),
    [data?.supported_endpoint],
  );

  const filteredModels = useMemo(() => {
    const models = data?.data ?? [];
    const q = searchQuery.trim().toLowerCase();
    return models.filter((item) => {
      if (
        activeGroup !== 'all' &&
        !item.enable_groups.includes(activeGroup) &&
        !item.enable_groups.includes('all')
      ) {
        return false;
      }
      if (selectedVendorId !== 'all') {
        if (String(item.vendor_id ?? 0) !== selectedVendorId) {
          return false;
        }
      }
      if (selectedEndpoint !== 'all') {
        if (!item.supported_endpoint_types.includes(selectedEndpoint)) {
          return false;
        }
      }
      if (selectedCapability !== 'all') {
        if (!splitTags(item.tags).includes(selectedCapability)) {
          return false;
        }
      }
      if (q !== '') {
        const vendorName = item.vendor_id
          ? (vendorNameById.get(item.vendor_id) ?? '')
          : '';
        const haystack = [
          item.model_name,
          item.description ?? '',
          item.tags ?? '',
          item.owner_by ?? '',
          vendorName,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [
    activeGroup,
    data?.data,
    searchQuery,
    selectedCapability,
    selectedEndpoint,
    selectedVendorId,
    vendorNameById,
  ]);

  const quotaPerUnit =
    currency.quotaPerUnit > 0 ? currency.quotaPerUnit : 500_000;

  const formatPriceAmount = (usdAmount: number): string => {
    if (!currency.displayInCurrency || currency.quotaDisplayType === 'TOKENS') {
      const tokensAmount = Math.trunc(usdAmount * quotaPerUnit);
      return `${formatNumber(tokensAmount, language, {maximumFractionDigits: 0})} ${t('quota')}`;
    }
    return formatCurrencyFromUsd(usdAmount, currency, language);
  };

  const handleCopyModelName = async (modelName: string): Promise<void> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(modelName);
      }
      setCopiedModel(modelName);
      toast.success(`${t('Copied')}: ${modelName}`);
    } catch {
      setCopiedModel(modelName);
    }
  };

  return (
    <PublicLayout>
      <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <Heading as="h1" size="large">
              {t('Model Square')}
            </Heading>
            <Text className="text-ink-muted">
              {t(
                'Explore available models, supported endpoints, and effective billing rates across groups.',
              )}
            </Text>
          </div>
          <div className="flex items-center gap-2">
            <Badge
              variant="outline"
              size="medium"
              data-testid="effective-group-badge"
            >
              {t('Effective Group Ratio')}:{' '}
              {formatNumber(effectiveGroupRatio, language, {
                maximumFractionDigits: 4,
              })}
              x
            </Badge>
          </div>
        </div>

        <Card className="p-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-5">
            <FormControl>
              <FormControl.Label>{t('Search')}</FormControl.Label>
              <TextInput
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('Search model name or capability...')}
                aria-label={t('Search models')}
              />
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Group')}</FormControl.Label>
              <NativeSelect
                aria-label={t('Select billing group')}
                value={activeGroup}
                onChange={(e) => setSelectedGroupOverride(e.target.value)}
              >
                <option value="all">{t('All Groups')}</option>
                {groupKeys.map((gKey) => {
                  const ratio = groupRatios[gKey] ?? 1;
                  return (
                    <option key={gKey} value={gKey}>
                      {usableGroups[gKey] || gKey} ({gKey} ·{' '}
                      {formatNumber(ratio, language, {
                        maximumFractionDigits: 4,
                      })}
                      x)
                    </option>
                  );
                })}
              </NativeSelect>
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Vendor')}</FormControl.Label>
              <NativeSelect
                aria-label={t('Filter by vendor')}
                value={selectedVendorId}
                onChange={(e) => setSelectedVendorId(e.target.value)}
              >
                <option value="all">{t('All Vendors')}</option>
                {(data?.vendors ?? []).map((vendor) => (
                  <option key={vendor.id} value={String(vendor.id)}>
                    {vendor.name}
                  </option>
                ))}
              </NativeSelect>
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Endpoint')}</FormControl.Label>
              <NativeSelect
                aria-label={t('Filter by endpoint')}
                value={selectedEndpoint}
                onChange={(e) => setSelectedEndpoint(e.target.value)}
              >
                <option value="all">{t('All Endpoints')}</option>
                {endpointOptions.map((ep) => (
                  <option key={ep} value={ep}>
                    {ep}
                  </option>
                ))}
              </NativeSelect>
            </FormControl>

            <FormControl>
              <FormControl.Label>{t('Capability')}</FormControl.Label>
              <NativeSelect
                aria-label={t('Filter by capability')}
                value={selectedCapability}
                onChange={(e) => setSelectedCapability(e.target.value)}
              >
                <option value="all">{t('All Capabilities')}</option>
                {capabilityOptions.map((cap) => (
                  <option key={cap} value={cap}>
                    {cap}
                  </option>
                ))}
              </NativeSelect>
            </FormControl>
          </div>
        </Card>

        {isLoading ? (
          <div className="flex items-center justify-center py-16">
            <Spinner />
          </div>
        ) : error ? (
          <Card className="flex flex-col items-center gap-3 p-8 text-center">
            <Text className="text-danger">
              {t('Failed to load model pricing catalog.')}
            </Text>
            <Button variant="default" onClick={() => void mutate()}>
              {t('Retry')}
            </Button>
          </Card>
        ) : filteredModels.length === 0 ? (
          <Card className="p-8 text-center">
            <Text className="text-ink-muted">
              {t('No models match your current filters.')}
            </Text>
          </Card>
        ) : (
          <div
            className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
            data-testid="pricing-model-grid"
          >
            {filteredModels.map((item) => {
              const vendorLabel =
                (item.vendor_id
                  ? vendorNameById.get(item.vendor_id)
                  : undefined) ||
                item.owner_by ||
                t('Custom');
              const tags = splitTags(item.tags);
              const isTiered = item.billing_mode === 'tiered_expr';
              const isPerCall = !isTiered && item.quota_type === 1;

              const inputUsdPerMillion =
                ((item.model_ratio * 1_000_000) / quotaPerUnit) *
                effectiveGroupRatio;
              const completionUsdPerMillion =
                inputUsdPerMillion * item.completion_ratio;
              const perCallUsd = item.model_price * effectiveGroupRatio;

              return (
                <Card
                  key={item.model_name}
                  className="flex flex-col justify-between gap-4 p-4"
                  data-testid={`pricing-card-${item.model_name}`}
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Link
                            to={`/pricing/${encodeURIComponent(item.model_name)}`}
                            className="truncate font-mono text-sm font-semibold text-ink hover:underline"
                          >
                            {item.model_name}
                          </Link>
                        </div>
                        <Text size="small" className="text-ink-muted">
                          {vendorLabel}
                        </Text>
                      </div>
                      <Button
                        size="small"
                        variant="invisible"
                        aria-label={`${t('Copy')} ${item.model_name}`}
                        onClick={() =>
                          void handleCopyModelName(item.model_name)
                        }
                      >
                        {copiedModel === item.model_name
                          ? t('Copied')
                          : t('Copy')}
                      </Button>
                    </div>

                    {item.description && (
                      <Text size="small" className="text-ink-muted">
                        {item.description}
                      </Text>
                    )}

                    <div className="flex flex-wrap gap-1.5">
                      <Badge
                        variant={
                          isTiered
                            ? 'attention'
                            : isPerCall
                              ? 'accent'
                              : 'success'
                        }
                        size="small"
                      >
                        {isTiered
                          ? t('Tiered Expression')
                          : isPerCall
                            ? t('Per Call')
                            : t('Pay-as-you-go')}
                      </Badge>
                      {item.supported_endpoint_types.map((ep) => (
                        <Badge key={ep} variant="outline" size="small">
                          {ep}
                        </Badge>
                      ))}
                      {tags.map((tag) => (
                        <Badge key={tag} variant="outline" size="small">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5 border-t border-line pt-3 text-sm">
                    {isTiered ? (
                      <div className="space-y-1">
                        <Text size="small" className="text-ink-muted">
                          {t('Expression Pricing')}:
                        </Text>
                        <code className="block truncate rounded bg-canvas px-2 py-1 font-mono text-xs text-ink">
                          {item.billing_expr}
                        </code>
                      </div>
                    ) : isPerCall ? (
                      <div className="flex items-center justify-between">
                        <span className="text-ink-muted">
                          {t('Per Request')}:
                        </span>
                        <span
                          className="font-semibold text-ink"
                          data-testid={`price-per-call-${item.model_name}`}
                        >
                          {formatPriceAmount(perCallUsd)}
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="text-ink-muted">
                            {t('Input / 1M tokens')}:
                          </span>
                          <span
                            className="font-semibold text-ink"
                            data-testid={`price-input-${item.model_name}`}
                          >
                            {formatPriceAmount(inputUsdPerMillion)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span className="text-ink-muted">
                            {t('Output / 1M tokens')}:
                          </span>
                          <span
                            className="font-semibold text-ink"
                            data-testid={`price-output-${item.model_name}`}
                          >
                            {formatPriceAmount(completionUsdPerMillion)}
                          </span>
                        </div>
                      </>
                    )}
                    <div className="flex flex-wrap gap-1 pt-1">
                      {item.enable_groups.map((grp) => (
                        <span
                          key={grp}
                          className="rounded bg-canvas px-1.5 py-0.5 text-xs text-ink-muted"
                        >
                          {grp}
                        </span>
                      ))}
                    </div>
                    {data?.sparklines?.[item.model_name] && (
                      <div
                        className="flex items-center justify-between border-t border-line pt-2 text-xs text-ink-muted"
                        data-testid={`sparkline-${item.model_name}`}
                      >
                        <span>
                          {data.sparklines[
                            item.model_name
                          ]!.availability_pct.at(-1) ?? 100}
                          % ·{' '}
                          {data.sparklines[item.model_name]!.tps.at(-1) ?? 0}{' '}
                          TPS
                        </span>
                        <SparklineMiniSvg
                          values={
                            data.sparklines[item.model_name]!.availability_pct
                          }
                          label={`${item.model_name} availability`}
                        />
                      </div>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </PublicLayout>
  );
}
