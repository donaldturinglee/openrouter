import {Decimal} from 'decimal.js';

import type {OptionCenter} from '../../system_service/service/option_service.js';
import {boundBillableToolCallCount} from './request_validation.js';

/** Option key storing operator tool call price overrides (`$/1K calls`). */
export const TOOL_PRICE_OPTION_KEY = 'tool_price_setting.prices';

/** Built-in web search preview tool name added automatically on non-Responses `*-search-preview` models. */
export const BUILTIN_TOOL_WEB_SEARCH_PREVIEW = 'web_search_preview';

/** Built-in standard web search tool name. */
export const BUILTIN_TOOL_WEB_SEARCH = 'web_search';

/** Built-in file search tool name. */
export const BUILTIN_TOOL_FILE_SEARCH = 'file_search';

/** Built-in image generation tool name. */
export const BUILTIN_TOOL_IMAGE_GENERATION = 'image_generation';

/**
 * Reserved hosted server-tool names (`Anthropic usage.server_tool_use`).
 * Client `function` / `tool_use` calls bearing these names are NEVER billed as custom tools (`tool_usage.go:24`).
 */
export const RESERVED_HOSTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'web_fetch',
  'code_execution',
  'tool_search',
]);

/** Compile-time built-in tool prices (`$/1K calls`) matching `new-api/setting/operation_setting/tools.go`. */
export const DEFAULT_BUILTIN_TOOL_PRICES: Readonly<Record<string, number>> = {
  web_search: 10.0,
  web_search_preview: 10.0,
  file_search: 2.5,
  google_search: 14.0,
  image_generation: 150.0,
  'web_search_preview:gpt-4o*': 25.0,
  'web_search_preview:gpt-4.1*': 25.0,
  'web_search_preview:gpt-4o-mini*': 25.0,
  'web_search_preview:gpt-4.1-mini*': 25.0,
  'google_search:gemini-2.5*': 0,
  'google_search:gemini-2.0*': 0,
  'google_search:gemini-1.5*': 0,
  'google_search_grounded_prompt:gemini-2.5*': 35,
  'google_search_grounded_prompt:gemini-2.0*': 35,
  'google_search_grounded_prompt:gemini-1.5*': 35,
  search_std: 10,
  search_pro: 30,
  search_pro_sogou: 50,
  search_pro_quark: 50,
  search_strategy_turbo: 3,
  search_strategy_max: 4,
  search_strategy_agent: 4,
  search_strategy_agent_max: 4,
  bing_web_search: 14,
  'web_search:grok*': 5,
  x_search_posts: 5,
  x_search_profiles: 10,
  deepseek_search: 0.75,
  deepseek_fetch: 0.75,
};

const BUILTIN_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  Object.keys(DEFAULT_BUILTIN_TOOL_PRICES).map((key) => {
    const colonIdx = key.indexOf(':');
    return colonIdx === -1 ? key : key.slice(0, colonIdx);
  }),
);

/** Reports whether `name` is priced in the compile-time built-in tool seed (operator overrides excluded). */
export function isBuiltInToolPriceKey(name: string): boolean {
  return BUILTIN_TOOL_NAME_SET.has(name);
}

/** Reports whether a numeric tool price entry is finite and non-negative (`>= 0`, `0` disables the rule). */
export function isValidToolPrice(price: unknown): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price >= 0;
}

interface PrefixRule {
  readonly prefix: string;
  readonly price: number;
}

/** Precompiled immutable lookup table for `tool` and `tool:model_prefix*` rules. */
export interface ToolPriceIndex {
  readonly defaults: ReadonlyMap<string, number>;
  readonly prefixes: ReadonlyMap<string, readonly PrefixRule[]>;
  readonly mergedMap: Readonly<Record<string, number>>;
}

/** Builds a `ToolPriceIndex` from built-in defaults layered under valid operator overrides. */
export function buildToolPriceIndex(
  operatorPricesRaw?: string | Readonly<Record<string, unknown>>,
): ToolPriceIndex {
  const merged: Record<string, number> = {...DEFAULT_BUILTIN_TOOL_PRICES};

  let parsedOverrides: Record<string, unknown> = {};
  if (typeof operatorPricesRaw === 'string') {
    const trimmed = operatorPricesRaw.trim();
    if (trimmed !== '') {
      try {
        const candidate = JSON.parse(trimmed) as unknown;
        if (
          candidate &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate)
        ) {
          parsedOverrides = candidate as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed legacy JSON string; preserve built-in fallbacks.
      }
    }
  } else if (operatorPricesRaw && typeof operatorPricesRaw === 'object') {
    parsedOverrides = {...operatorPricesRaw};
  }

  for (const [key, val] of Object.entries(parsedOverrides)) {
    if (isValidToolPrice(val)) {
      merged[key] = val;
    }
  }

  const defaults = new Map<string, number>();
  const prefixLists = new Map<string, PrefixRule[]>();

  for (const [key, price] of Object.entries(merged)) {
    const colonIdx = key.indexOf(':');
    if (colonIdx === -1) {
      defaults.set(key, price);
      continue;
    }
    const toolName = key.slice(0, colonIdx);
    const modelPart = key.slice(colonIdx + 1);
    const prefix = modelPart.endsWith('*') ? modelPart.slice(0, -1) : modelPart;
    const list = prefixLists.get(toolName) ?? [];
    list.push({prefix, price});
    prefixLists.set(toolName, list);
  }

  for (const list of prefixLists.values()) {
    list.sort((a, b) => {
      if (a.prefix.length === b.prefix.length) {
        return a.prefix.localeCompare(b.prefix);
      }
      return b.prefix.length - a.prefix.length;
    });
  }

  return {
    defaults,
    prefixes: prefixLists,
    mergedMap: merged,
  };
}

/**
 * Resolves the effective price (`$/1K calls`) for `toolName` on `modelName`:
 * longest `tool:model_prefix*` match wins over `tool` default, and an explicit `0` is terminal!
 */
export function getToolPriceForModel(
  index: ToolPriceIndex,
  toolName: string,
  modelName: string,
): number {
  if (modelName !== '') {
    const rules = index.prefixes.get(toolName);
    if (rules) {
      for (const rule of rules) {
        if (modelName.startsWith(rule.prefix)) {
          return rule.price;
        }
      }
    }
  }
  return index.defaults.get(toolName) ?? 0;
}

/** Convenience wrapper loading `tool_price_setting.prices` from `OptionCenter`. */
export function resolveToolPriceFromOptions(
  optionCenter: OptionCenter,
  toolName: string,
  modelName: string,
): number {
  const idx = buildToolPriceIndex(optionCenter.get(TOOL_PRICE_OPTION_KEY));
  return getToolPriceForModel(idx, toolName, modelName);
}

/** Reports whether a client `function` or `tool_use` call qualifies for custom tool billing (`tool_usage.go:48-59`). */
export function isBillableCustomClientTool(
  index: ToolPriceIndex,
  functionName: string,
  billingModelName: string,
): boolean {
  if (!functionName) {
    return false;
  }
  if (
    RESERVED_HOSTED_TOOL_NAMES.has(functionName) ||
    isBuiltInToolPriceKey(functionName)
  ) {
    return false;
  }
  return getToolPriceForModel(index, functionName, billingModelName) > 0;
}

/** One billable tool-call line recorded on consume logs (`other.tool_surcharges`). */
export interface ToolSurchargeItem {
  readonly name: string;
  readonly count: number;
  readonly price: number;
}

/** Merges and deterministically sorts `ToolSurchargeItem` entries (`text_quota.go:mergeToolSurchargeItems`). */
export function mergeToolSurchargeItems(
  items: readonly ToolSurchargeItem[],
): ToolSurchargeItem[] {
  if (items.length === 0) {
    return [];
  }
  const sorted = [...items].sort((a, b) => {
    if (a.name === b.name) {
      return a.price - b.price;
    }
    return a.name.localeCompare(b.name);
  });

  const merged: ToolSurchargeItem[] = [];
  for (const item of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.name === item.name && prev.price === item.price) {
      const nextCount = Math.min(
        Number.MAX_SAFE_INTEGER,
        prev.count + item.count,
      );
      merged[merged.length - 1] = {
        name: prev.name,
        price: prev.price,
        count: nextCount,
      };
      continue;
    }
    merged.push({...item});
  }
  return merged;
}

/**
 * Computes total tool-call surcharge quota (in `Decimal` units) and merged log items,
 * capping per-tool counts at `MAX_BILLABLE_TOOL_CALL_COUNT` and auto-adding 1 `web_search_preview`
 * call on non-Responses `*-search-preview` models (`text_quota.go:152-187`).
 */
export function calculateToolCallSurcharge(params: {
  toolIndex: ToolPriceIndex;
  builtInToolCounts: Readonly<Record<string, number>>;
  isResponsesMode: boolean;
  billingModelName: string;
  groupRatio: number;
  quotaPerUnit: number;
  onWarn?: (msg: string) => void;
}): {items: ToolSurchargeItem[]; surchargeQuota: Decimal} {
  const rawItems: ToolSurchargeItem[] = [];

  const appendIfPriced = (name: string, count: number): void => {
    if (count <= 0) {
      return;
    }
    const price = getToolPriceForModel(
      params.toolIndex,
      name,
      params.billingModelName,
    );
    if (price <= 0 || !Number.isFinite(price)) {
      return;
    }
    rawItems.push({name, count, price});
  };

  for (const [name, rawCount] of Object.entries(params.builtInToolCounts)) {
    const capped = boundBillableToolCallCount(rawCount, (orig) => {
      params.onWarn?.(
        `tool surcharge call count clamped: tool=${name} count=${orig}`,
      );
    });
    appendIfPriced(name, capped);
  }

  if (
    !params.isResponsesMode &&
    params.billingModelName.endsWith('search-preview')
  ) {
    appendIfPriced(BUILTIN_TOOL_WEB_SEARCH_PREVIEW, 1);
  }

  const items = mergeToolSurchargeItems(rawItems);
  const dGroupRatio = new Decimal(params.groupRatio);
  const dQuotaPerUnit = new Decimal(params.quotaPerUnit);

  let surchargeQuota = new Decimal(0);
  for (const item of items) {
    surchargeQuota = surchargeQuota.add(
      new Decimal(item.price)
        .mul(new Decimal(item.count))
        .div(new Decimal(1000))
        .mul(dGroupRatio)
        .mul(dQuotaPerUnit),
    );
  }

  return {items, surchargeQuota};
}

/** Returns Gemini model-specific audio input pricing (`$/1M tokens`) when applicable (`tools.go:311`). */
export function getGeminiInputAudioPricePerMillionTokens(
  modelName: string,
): number {
  if (modelName.startsWith('gemini-2.5-flash-preview-native-audio')) {
    return 3.0;
  }
  if (modelName.startsWith('gemini-2.5-flash-preview-lite')) {
    return 0.5;
  }
  if (modelName.startsWith('gemini-2.5-flash-preview')) {
    return 1.0;
  }
  if (modelName.startsWith('gemini-2.5-flash')) {
    return 1.0;
  }
  if (modelName.startsWith('gemini-2.0-flash')) {
    return 0.7;
  }
  if (modelName.startsWith('gemini-robotics-er-1.5')) {
    return 1.0;
  }
  return 0;
}
