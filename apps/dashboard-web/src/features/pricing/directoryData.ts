import {useMemo} from 'react';
import type {ModelSparklineDto, PricingCatalogPayload} from './pricingCatalog';

export const modalities = [
  'text',
  'image',
  'video',
  'speech',
  'decisions',
  'embeddings',
  'rerank',
  'transcription',
] as const;
export type Modality = (typeof modalities)[number];

export interface DirectoryModel {
  id: string;
  name: string;
  author: string;
  vendor: string;
  description: string;
  inputs: string[];
  outputs: string[];
  endpoints: string[];
  tags: string[];
  prices: Array<{amount: number; label: string; type: string}>;
  expression?: string;
  sparkline?: ModelSparklineDto;
}

export function localDirectory(data: PricingCatalogPayload): DirectoryModel[] {
  const vendors = new Map(data.vendors?.map((v) => [v.id, v.name]));
  return data.data.map((m) => {
    const tags = (m.tags ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    const endpoints = m.supported_endpoint_types ?? [];
    const kinds = new Set<string>();
    for (const endpoint of endpoints) {
      if (endpoint.includes('decision')) kinds.add('decisions');
      else if (endpoint.includes('embed')) kinds.add('embeddings');
      else if (endpoint.includes('rerank')) kinds.add('rerank');
      else if (endpoint.includes('image')) kinds.add('image');
      else if (endpoint.includes('video')) kinds.add('video');
      else if (endpoint.includes('transcri')) kinds.add('transcription');
      else if (/speech|audio/.test(endpoint)) kinds.add('speech');
      else kinds.add('text');
    }
    if (!kinds.size) kinds.add('text');
    const inputs = ['text'];
    if (tags.some((t) => /vision|multimodal|视觉/i.test(t)))
      inputs.push('image');
    if (kinds.has('transcription')) inputs.push('audio');
    const prices =
      m.billing_mode === 'tiered_expr'
        ? []
        : m.quota_type === 1
          ? [{type: 'per-call', amount: m.model_price, label: 'Per Request'}]
          : [
              ...(m.input_price !== undefined
                ? [
                    {
                      type: 'input',
                      amount: m.input_price,
                      label: '/M input tokens',
                    },
                  ]
                : []),
              ...(m.output_price !== undefined
                ? [
                    {
                      type: 'output',
                      amount: m.output_price,
                      label: '/M output tokens',
                    },
                  ]
                : []),
            ];
    return {
      id: m.model_name,
      name: m.model_name,
      vendor: String(m.vendor_id ?? 0),
      author: vendors.get(m.vendor_id ?? 0) || m.owner_by || 'Custom',
      description: m.description ?? '',
      inputs,
      outputs: [...kinds],
      endpoints,
      tags,
      prices,
      expression: m.billing_mode === 'tiered_expr' ? m.billing_expr : undefined,
      sparkline: data.sparklines?.[m.model_name],
    };
  });
}

export function useDirectory(data: PricingCatalogPayload | undefined) {
  return useMemo(() => (data ? localDirectory(data) : []), [data]);
}

export function matchesModality(model: DirectoryModel, type: string) {
  return model.outputs.includes(type);
}

export function prettyName(value: string) {
  return value.replaceAll('_', ' ').replace(/^\w/, (c) => c.toUpperCase());
}
