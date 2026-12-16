import useSWR from 'swr';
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
  model_price: number;
  owner_by: string;
  input_price?: number;
  output_price?: number;
  cached_input_price?: number;
  cache_write_price?: number;
  cache_write_1h_price?: number;
  cache_write_12h_price?: number;
  image_input_price?: number;
  audio_input_price?: number;
  audio_output_price?: number;
  supported_endpoint_types: string[];
  billing_mode?: string;
  billing_expr?: string;
}

/** Envelope returned by `GET /api/pricing`. */
export interface PricingCatalogPayload {
  success: boolean;
  data: PricingModelItem[];
  vendors: PricingVendorItem[];
  supported_endpoint: Record<string, PricingEndpointInfo>;
  pricing_version?: string;
  sparklines?: Record<string, ModelSparklineDto>;
}

async function fetchPricingCatalog(): Promise<PricingCatalogPayload> {
  const response = await api.get<PricingCatalogPayload>('/api/pricing', {
    skipErrorHandler: true,
    disableDuplicate: true,
  });
  if (response.data?.success === false || !Array.isArray(response.data?.data)) {
    throw new Error('Invalid pricing catalog');
  }
  return response.data;
}

export interface ModelSparklineDto {
  model_name: string;
  bucket_timestamps: number[];
  ttft_ms: number[];
  tps: number[];
  latency_ms: number[];
  availability_pct: number[];
  success_rate_pct: number[];
}

export function usePricingCatalog() {
  return useSWR<PricingCatalogPayload>('/api/pricing', fetchPricingCatalog);
}
