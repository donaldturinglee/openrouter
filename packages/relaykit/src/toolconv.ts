import {
  DEFAULT_RESPONSES_TOOL_NAMESPACE,
  namespacedToolName,
  type ConvOptions,
  type ResponsesToolState,
  type WebSearchLocation,
  type WebSearchSpec,
} from './convmeta.js';
import type {GeneralOpenAIRequest, ToolCallRequest} from './dto.js';
import type {ClaudeRequest} from './dto_claude.js';
import type {GeminiChatRequest, GeminiChatTool} from './dto_gemini.js';
import type {
  OpenAIResponsesRequest,
  OpenAIResponsesResponse,
  ResponsesOutput,
} from './dto_responses.js';
import {
  CONVERSION_DIAGNOSTIC_ERROR,
  CONVERSION_DIAGNOSTIC_WARNING,
  RELAY_FORMAT_CLAUDE,
  RELAY_FORMAT_GEMINI,
  RELAY_FORMAT_OPENAI,
  RELAY_FORMAT_OPENAI_RESPONSES,
  rejectConversionLoss,
  type ConversionDiagnostic,
  type RelayFormat,
} from './types.js';
import {deepCloneValue, isPlainRecord} from './util.js';

/** Kind of decoded tool definition inside `ToolSet`. */
export type ToolKind =
  'function' | 'web_search' | 'code_execution' | 'url_context' | 'native';

/** Protocol-neutral decoded tool definition (`toolconv.Definition`). */
export interface ToolDefinition {
  kind: ToolKind;
  index: number;
  name?: string;
  namespace?: string;
  description?: string;
  parameters?: unknown;
  strict?: boolean;
  nativeType?: string;
  customFormat?: {
    type?: string;
    syntax?: string;
    definition?: string;
  };
  webSearch?: WebSearchSpec;
  raw?: unknown;
}

/** Protocol-neutral decoded `tool_choice` (`toolconv.Choice`). */
export interface ToolChoiceSpec {
  mode: 'auto' | 'none' | 'required' | 'named' | 'native';
  kind?: ToolKind;
  name?: string;
  namespace?: string;
  nativeType?: string;
  raw?: unknown;
}

/** Protocol-neutral tool set extracted from a request DTO (`toolconv.Set`). */
export interface ToolSet {
  source: RelayFormat;
  model: string;
  definitions: ToolDefinition[];
  choice?: ToolChoiceSpec;
  parallelToolCalls?: boolean;
  customToolNames: string[];
  namespaces: Record<string, string>;
  diagnostics: ConversionDiagnostic[];
}

const KNOWN_CLAUDE_WEB_SEARCH_VERSIONS = new Set([
  'web_search_20250305',
  'web_search_20260209',
  'web_search_20260318',
]);

const KNOWN_RESPONSES_WEB_SEARCH_TYPES = new Set([
  'web_search',
  'web_search_2025_08_26',
  'web_search_preview',
  'web_search_preview_2025_03_11',
]);

function diagErr(
  code: string,
  path: string,
  message: string,
): ConversionDiagnostic {
  return {code, path, message, severity: CONVERSION_DIAGNOSTIC_ERROR};
}

function diagWarn(
  code: string,
  path: string,
  message: string,
): ConversionDiagnostic {
  return {code, path, message, severity: CONVERSION_DIAGNOSTIC_WARNING};
}

function parseLocation(raw: unknown): WebSearchLocation | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const src = isPlainRecord(raw.approximate) ? raw.approximate : raw;
  const loc: WebSearchLocation = {};
  if (typeof src.city === 'string' && src.city !== '') {
    loc.city = src.city;
  }
  if (typeof src.region === 'string' && src.region !== '') {
    loc.region = src.region;
  }
  if (typeof src.country === 'string' && src.country !== '') {
    loc.country = src.country;
  }
  if (typeof src.timezone === 'string' && src.timezone !== '') {
    loc.timezone = src.timezone;
  }
  return Object.keys(loc).length > 0 ? loc : undefined;
}

/** Cleans JSON Schema parameters for Gemini OpenAPI `parameters` subset (`CleanFunctionParameters`). */
export function cleanGeminiSchema(
  schema: unknown,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(schema) || depth > 16) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'title') {
      continue;
    }
    if (k === 'type' && typeof v === 'string') {
      out.type = v.toUpperCase();
      continue;
    }
    if (k === 'properties' && isPlainRecord(v)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v)) {
        cleanedProps[pk] = cleanGeminiSchema(pv, depth + 1) ?? pv;
      }
      out.properties = cleanedProps;
      continue;
    }
    if (k === 'items' && isPlainRecord(v)) {
      out.items = cleanGeminiSchema(v, depth + 1) ?? v;
      continue;
    }
    out[k] = deepCloneValue(v);
  }
  return out;
}

const GEMINI_SUPPORTED_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'title',
  'description',
  'nullable',
  'enum',
  'maxItems',
  'minItems',
  'properties',
  'required',
  'minProperties',
  'maxProperties',
  'minLength',
  'maxLength',
  'pattern',
  'example',
  'anyOf',
  'propertyOrdering',
  'default',
  'items',
  'minimum',
  'maximum',
  'additionalProperties',
  '$schema',
]);

/** Detects whether a JSON Schema uses keywords outside Gemini's native `responseSchema` OpenAPI subset. */
export function hasGeminiSchemaMisfits(schema: unknown, depth = 0): boolean {
  if (typeof schema === 'boolean') {
    return true;
  }
  if (!isPlainRecord(schema)) {
    return false;
  }
  if (depth > 64) {
    return true;
  }
  for (const [k, v] of Object.entries(schema)) {
    if (!GEMINI_SUPPORTED_SCHEMA_KEYS.has(k)) {
      return true;
    }
    if (k === 'type' && Array.isArray(v)) {
      return true;
    }
    if (
      k === 'enum' &&
      Array.isArray(v) &&
      v.some((item) => typeof item !== 'string')
    ) {
      return true;
    }
    if (k === 'items' && Array.isArray(v)) {
      return true;
    }
    if (k === 'properties' && isPlainRecord(v)) {
      for (const pv of Object.values(v)) {
        if (hasGeminiSchemaMisfits(pv, depth + 1)) {
          return true;
        }
      }
    } else if (k === 'items' && isPlainRecord(v)) {
      if (hasGeminiSchemaMisfits(v, depth + 1)) {
        return true;
      }
    } else if (k === 'anyOf' && Array.isArray(v)) {
      for (const sub of v) {
        if (hasGeminiSchemaMisfits(sub, depth + 1)) {
          return true;
        }
      }
    }
  }
  return false;
}

function decodeResponsesToolItem(
  rawTool: Record<string, unknown>,
  index: number,
  set: ToolSet,
  namespacePrefix?: string,
  namespaceDesc?: string,
): void {
  const tType = typeof rawTool.type === 'string' ? rawTool.type.trim() : '';

  if (tType === 'namespace') {
    const nsName = typeof rawTool.name === 'string' ? rawTool.name.trim() : '';
    const nsDesc =
      typeof rawTool.description === 'string' ? rawTool.description.trim() : '';
    const isNonDefault =
      nsName !== '' && nsName !== DEFAULT_RESPONSES_TOOL_NAMESPACE;
    if (isNonDefault) {
      set.diagnostics.push(
        diagWarn(
          'tool_namespace_flattened',
          'tools',
          `flattened Responses tool namespace "${nsName}" into "${nsName}__<name>"`,
        ),
      );
    }
    const members = Array.isArray(rawTool.tools) ? rawTool.tools : [];
    for (let j = 0; j < members.length; j += 1) {
      const m = members[j];
      if (isPlainRecord(m)) {
        decodeResponsesToolItem(m, index + j, set, nsName, nsDesc);
      }
    }
    return;
  }

  if (tType === 'function') {
    const rawName =
      typeof rawTool.name === 'string'
        ? rawTool.name
        : isPlainRecord(rawTool.function) &&
            typeof rawTool.function.name === 'string'
          ? rawTool.function.name
          : '';
    const flatName = namespacedToolName(namespacePrefix, rawName);
    const seenCollision = set.definitions.some(
      (d) => d.kind === 'function' && d.name === flatName,
    );
    if (
      seenCollision &&
      namespacePrefix &&
      namespacePrefix !== DEFAULT_RESPONSES_TOOL_NAMESPACE
    ) {
      set.diagnostics.push(
        diagErr(
          'namespaced_tool_dropped',
          'tools',
          `dropped duplicate flattened tool "${flatName}"`,
        ),
      );
      return;
    }
    if (
      namespacePrefix &&
      namespacePrefix !== '' &&
      namespacePrefix !== DEFAULT_RESPONSES_TOOL_NAMESPACE
    ) {
      set.namespaces[flatName] = namespacePrefix;
    }
    const baseDesc =
      typeof rawTool.description === 'string'
        ? rawTool.description
        : isPlainRecord(rawTool.function) &&
            typeof rawTool.function.description === 'string'
          ? rawTool.function.description
          : '';
    const mergedDesc =
      namespaceDesc && baseDesc
        ? `${namespaceDesc}\n\n${baseDesc}`
        : namespaceDesc || baseDesc || undefined;
    const params =
      rawTool.parameters ??
      (isPlainRecord(rawTool.function)
        ? rawTool.function.parameters
        : undefined);
    const strict =
      typeof rawTool.strict === 'boolean'
        ? rawTool.strict
        : isPlainRecord(rawTool.function) &&
            typeof rawTool.function.strict === 'boolean'
          ? rawTool.function.strict
          : undefined;
    set.definitions.push({
      kind: 'function',
      index,
      name: flatName,
      namespace: namespacePrefix,
      description: mergedDesc,
      parameters: params,
      strict,
      raw: rawTool,
    });
    return;
  }

  if (tType === 'custom') {
    const rawName = typeof rawTool.name === 'string' ? rawTool.name : '';
    const flatName = namespacedToolName(namespacePrefix, rawName);
    if (
      namespacePrefix &&
      namespacePrefix !== '' &&
      namespacePrefix !== DEFAULT_RESPONSES_TOOL_NAMESPACE
    ) {
      set.namespaces[flatName] = namespacePrefix;
    }
    const baseDesc =
      typeof rawTool.description === 'string' ? rawTool.description : '';
    const mergedDesc =
      namespaceDesc && baseDesc
        ? `${namespaceDesc}\n\n${baseDesc}`
        : namespaceDesc || baseDesc || undefined;
    const fmtRaw = isPlainRecord(rawTool.format) ? rawTool.format : undefined;
    set.definitions.push({
      kind: 'native',
      nativeType: 'custom',
      index,
      name: flatName,
      namespace: namespacePrefix,
      description: mergedDesc,
      customFormat: fmtRaw
        ? {
            type: typeof fmtRaw.type === 'string' ? fmtRaw.type : undefined,
            syntax:
              typeof fmtRaw.syntax === 'string' ? fmtRaw.syntax : undefined,
            definition:
              typeof fmtRaw.definition === 'string'
                ? fmtRaw.definition
                : undefined,
          }
        : undefined,
      raw: rawTool,
    });
    return;
  }

  if (KNOWN_RESPONSES_WEB_SEARCH_TYPES.has(tType)) {
    const filters = isPlainRecord(rawTool.filters)
      ? rawTool.filters
      : undefined;
    set.definitions.push({
      kind: 'web_search',
      nativeType: tType,
      index,
      webSearch: {
        searchContextSize:
          typeof rawTool.search_context_size === 'string'
            ? rawTool.search_context_size
            : undefined,
        location: parseLocation(rawTool.user_location),
        allowedDomains: Array.isArray(filters?.allowed_domains)
          ? filters.allowed_domains.map(String)
          : undefined,
        externalWebAccess:
          typeof rawTool.external_web_access === 'boolean'
            ? rawTool.external_web_access
            : undefined,
        returnTokenBudget: rawTool.return_token_budget,
      },
      raw: rawTool,
    });
    return;
  }

  set.definitions.push({
    kind: 'native',
    nativeType: tType || 'unknown',
    index,
    raw: rawTool,
  });
}

/**
 * Extracts protocol-neutral `ToolSet` and clones `request` with tool-related fields stripped
 * (`toolconv.ExtractRequest`).
 */
export function extractRequestTools<T extends object>(
  from: RelayFormat,
  request: T,
): {cleanedRequest: T; tools: ToolSet} {
  const cloned = deepCloneValue(request) as Record<string, unknown>;
  const set: ToolSet = {
    source: from,
    model: typeof cloned.model === 'string' ? cloned.model : '',
    definitions: [],
    customToolNames: [],
    namespaces: {},
    diagnostics: [],
  };

  if (from === RELAY_FORMAT_OPENAI) {
    const req = cloned as GeneralOpenAIRequest;
    if (typeof req.parallel_tool_calls === 'boolean') {
      set.parallelToolCalls = req.parallel_tool_calls;
    }
    if (req.web_search_options && isPlainRecord(req.web_search_options)) {
      set.definitions.push({
        kind: 'web_search',
        nativeType: 'web_search_options',
        index: 0,
        webSearch: {
          searchContextSize:
            typeof req.web_search_options.search_context_size === 'string'
              ? req.web_search_options.search_context_size
              : undefined,
          location: parseLocation(req.web_search_options.user_location),
        },
        raw: req.web_search_options,
      });
    }
    if (Array.isArray(req.tools)) {
      req.tools.forEach((tool, idx) => {
        if (!isPlainRecord(tool)) {
          return;
        }
        if (tool.type === 'function' && isPlainRecord(tool.function)) {
          const fnName = String(tool.function.name ?? '');
          if (fnName === 'googleSearch') {
            set.definitions.push({
              kind: 'web_search',
              nativeType: 'googleSearch',
              index: idx,
              webSearch: {},
              raw: tool,
            });
          } else if (fnName === 'codeExecution') {
            set.definitions.push({
              kind: 'code_execution',
              nativeType: 'codeExecution',
              index: idx,
              raw: tool,
            });
          } else if (fnName === 'urlContext') {
            set.definitions.push({
              kind: 'url_context',
              nativeType: 'urlContext',
              index: idx,
              raw: tool,
            });
          } else {
            set.definitions.push({
              kind: 'function',
              index: idx,
              name: fnName,
              description:
                typeof tool.function.description === 'string'
                  ? tool.function.description
                  : undefined,
              parameters: tool.function.parameters,
              strict:
                typeof tool.function.strict === 'boolean'
                  ? tool.function.strict
                  : undefined,
              raw: tool,
            });
          }
        } else {
          set.definitions.push({
            kind: 'native',
            nativeType: typeof tool.type === 'string' ? tool.type : 'unknown',
            index: idx,
            raw: tool,
          });
        }
      });
    }
    if (req.tool_choice !== undefined && req.tool_choice !== null) {
      if (typeof req.tool_choice === 'string') {
        const m = req.tool_choice.trim().toLowerCase();
        if (m === 'auto' || m === 'none' || m === 'required') {
          set.choice = {mode: m, raw: req.tool_choice};
        }
      } else if (isPlainRecord(req.tool_choice)) {
        if (
          req.tool_choice.type === 'function' &&
          isPlainRecord(req.tool_choice.function) &&
          typeof req.tool_choice.function.name === 'string'
        ) {
          set.choice = {
            mode: 'named',
            kind: 'function',
            name: req.tool_choice.function.name,
            raw: req.tool_choice,
          };
        } else {
          set.choice = {mode: 'native', raw: req.tool_choice};
        }
      }
    }
    delete req.tools;
    delete req.tool_choice;
    delete req.parallel_tool_calls;
    delete req.web_search_options;
    delete req.functions;
    delete req.function_call;
    return {cleanedRequest: cloned as T, tools: set};
  }

  if (from === RELAY_FORMAT_OPENAI_RESPONSES) {
    const req = cloned as OpenAIResponsesRequest;
    if (typeof req.parallel_tool_calls === 'boolean') {
      set.parallelToolCalls = req.parallel_tool_calls;
    }

    if (Array.isArray(req.tools)) {
      req.tools.forEach((rawTool, idx) => {
        if (isPlainRecord(rawTool)) {
          decodeResponsesToolItem(rawTool, idx, set);
        }
      });
    }

    // Flatten `additional_tools` items from `input` array after top-level `tools`
    if (Array.isArray(req.input)) {
      const filteredInput: unknown[] = [];
      req.input.forEach((item, idx) => {
        if (isPlainRecord(item) && item.type === 'additional_tools') {
          set.diagnostics.push(
            diagWarn(
              'additional_tools_flattened',
              `input[${idx}]`,
              'flattened additional_tools input item into top-level tools',
            ),
          );
          if (Array.isArray(item.tools)) {
            item.tools.forEach((subTool, subIdx) => {
              if (isPlainRecord(subTool)) {
                decodeResponsesToolItem(subTool, idx * 100 + subIdx, set);
              }
            });
          }
        } else {
          filteredInput.push(item);
        }
      });
      req.input = filteredInput;
    }

    if (req.tool_choice !== undefined && req.tool_choice !== null) {
      if (typeof req.tool_choice === 'string') {
        const m = req.tool_choice.trim().toLowerCase();
        if (m === 'auto' || m === 'none' || m === 'required') {
          set.choice = {mode: m, raw: req.tool_choice};
        }
      } else if (isPlainRecord(req.tool_choice)) {
        const cType =
          typeof req.tool_choice.type === 'string' ? req.tool_choice.type : '';
        const cNs =
          typeof req.tool_choice.namespace === 'string'
            ? req.tool_choice.namespace
            : undefined;
        if (cType === 'function' && typeof req.tool_choice.name === 'string') {
          set.choice = {
            mode: 'named',
            kind: 'function',
            name: namespacedToolName(cNs, req.tool_choice.name),
            namespace: cNs,
            raw: req.tool_choice,
          };
        } else if (
          cType === 'custom' &&
          typeof req.tool_choice.name === 'string'
        ) {
          set.choice = {
            mode: 'named',
            kind: 'native',
            nativeType: 'custom',
            name: namespacedToolName(cNs, req.tool_choice.name),
            namespace: cNs,
            raw: req.tool_choice,
          };
        } else if (KNOWN_RESPONSES_WEB_SEARCH_TYPES.has(cType)) {
          set.choice = {
            mode: 'named',
            kind: 'web_search',
            name: 'web_search',
            nativeType: cType,
            raw: req.tool_choice,
          };
        } else {
          set.choice = {
            mode: 'native',
            nativeType: cType,
            raw: req.tool_choice,
          };
        }
      }
    }

    delete req.tools;
    delete req.tool_choice;
    delete req.parallel_tool_calls;
    return {cleanedRequest: cloned as T, tools: set};
  }

  if (from === RELAY_FORMAT_CLAUDE) {
    const req = cloned as ClaudeRequest;
    if (Array.isArray(req.tools)) {
      req.tools.forEach((rawTool, idx) => {
        if (!isPlainRecord(rawTool)) {
          return;
        }
        const tType = typeof rawTool.type === 'string' ? rawTool.type : '';
        if (tType.startsWith('web_search')) {
          if (!/^web_search_\d{8}$/.test(tType)) {
            throw new Error(`invalid Claude web_search tool type "${tType}"`);
          }
          if (!KNOWN_CLAUDE_WEB_SEARCH_VERSIONS.has(tType)) {
            set.definitions.push({
              kind: 'native',
              nativeType: tType,
              index: idx,
              raw: rawTool,
            });
            return;
          }
          if (rawTool.name !== 'web_search') {
            throw new Error('Claude web_search tool name must be "web_search"');
          }
          const allowedDomains = Array.isArray(rawTool.allowed_domains)
            ? rawTool.allowed_domains.map(String)
            : undefined;
          const blockedDomains = Array.isArray(rawTool.blocked_domains)
            ? rawTool.blocked_domains.map(String)
            : undefined;
          if (
            allowedDomains &&
            allowedDomains.length > 0 &&
            blockedDomains &&
            blockedDomains.length > 0
          ) {
            throw new Error(
              'Claude web_search cannot set both allowed_domains and blocked_domains',
            );
          }
          let maxUses: number | undefined;
          if (rawTool.max_uses !== undefined) {
            const mu = Number(rawTool.max_uses);
            if (!Number.isInteger(mu) || mu < 1 || mu > 1000) {
              throw new Error(
                'Claude web_search max_uses must be an integer in 1..1000',
              );
            }
            maxUses = mu;
          }
          const respInc =
            typeof rawTool.response_inclusion === 'string'
              ? rawTool.response_inclusion
              : undefined;
          if (respInc && tType !== 'web_search_20260318') {
            throw new Error(
              `response_inclusion is only supported on web_search_20260318, got ${tType}`,
            );
          }
          set.definitions.push({
            kind: 'web_search',
            nativeType: tType,
            index: idx,
            webSearch: {
              location: parseLocation(rawTool.user_location),
              allowedDomains,
              blockedDomains,
              maxUses,
              allowedCallers: Array.isArray(rawTool.allowed_callers)
                ? rawTool.allowed_callers.map(String)
                : undefined,
              responseInclusion: respInc,
            },
            raw: rawTool,
          });
          return;
        }

        if (
          (tType === '' || tType === 'custom') &&
          typeof rawTool.name === 'string' &&
          rawTool.input_schema !== undefined
        ) {
          set.definitions.push({
            kind: 'function',
            index: idx,
            name: rawTool.name,
            description:
              typeof rawTool.description === 'string'
                ? rawTool.description
                : undefined,
            parameters: rawTool.input_schema,
            raw: rawTool,
          });
          return;
        }

        set.definitions.push({
          kind: 'native',
          nativeType: tType || 'unknown',
          index: idx,
          raw: rawTool,
        });
      });
    }

    if (isPlainRecord(req.tool_choice)) {
      if (typeof req.tool_choice.disable_parallel_tool_use === 'boolean') {
        set.parallelToolCalls = !req.tool_choice.disable_parallel_tool_use;
      }
      const cType =
        typeof req.tool_choice.type === 'string' ? req.tool_choice.type : '';
      if (cType === 'auto') {
        set.choice = {mode: 'auto', raw: req.tool_choice};
      } else if (cType === 'none') {
        set.choice = {mode: 'none', raw: req.tool_choice};
      } else if (cType === 'any') {
        set.choice = {mode: 'required', raw: req.tool_choice};
      } else if (cType === 'tool' && typeof req.tool_choice.name === 'string') {
        const isWs =
          req.tool_choice.name === 'web_search' &&
          set.definitions.some((d) => d.kind === 'web_search');
        set.choice = {
          mode: 'named',
          kind: isWs ? 'web_search' : 'function',
          name: req.tool_choice.name,
          raw: req.tool_choice,
        };
      } else {
        set.choice = {mode: 'native', nativeType: cType, raw: req.tool_choice};
      }
    }

    delete req.tools;
    delete req.tool_choice;
    return {cleanedRequest: cloned as T, tools: set};
  }

  if (from === RELAY_FORMAT_GEMINI) {
    const req = cloned as GeminiChatRequest;
    const rawTools =
      req.tools === undefined || req.tools === null
        ? []
        : Array.isArray(req.tools)
          ? req.tools
          : [req.tools];
    let idx = 0;
    for (const toolEntry of rawTools) {
      if (!isPlainRecord(toolEntry)) {
        continue;
      }
      if (Array.isArray(toolEntry.functionDeclarations)) {
        for (const decl of toolEntry.functionDeclarations) {
          if (!isPlainRecord(decl)) {
            continue;
          }
          set.definitions.push({
            kind: 'function',
            index: idx++,
            name: String(decl.name ?? ''),
            description:
              typeof decl.description === 'string'
                ? decl.description
                : undefined,
            parameters: decl.parametersJsonSchema ?? decl.parameters,
            raw: decl,
          });
        }
      }
      for (const wsKey of [
        'googleSearch',
        'googleSearchRetrieval',
        'enterpriseWebSearch',
      ] as const) {
        if (toolEntry[wsKey] !== undefined) {
          set.definitions.push({
            kind: 'web_search',
            nativeType: wsKey,
            index: idx++,
            webSearch: {},
            raw: {[wsKey]: toolEntry[wsKey]},
          });
        }
      }
      if (toolEntry.codeExecution !== undefined) {
        set.definitions.push({
          kind: 'code_execution',
          nativeType: 'codeExecution',
          index: idx++,
          raw: {codeExecution: toolEntry.codeExecution},
        });
      }
      if (toolEntry.urlContext !== undefined) {
        set.definitions.push({
          kind: 'url_context',
          nativeType: 'urlContext',
          index: idx++,
          raw: {urlContext: toolEntry.urlContext},
        });
      }
      for (const otherKey of [
        'googleMaps',
        'fileSearch',
        'computerUse',
        'retrieval',
      ]) {
        if (toolEntry[otherKey] !== undefined) {
          set.definitions.push({
            kind: 'native',
            nativeType: otherKey,
            index: idx++,
            raw: {[otherKey]: toolEntry[otherKey]},
          });
        }
      }
    }

    const fcc = req.toolConfig?.functionCallingConfig;
    if (fcc) {
      const modeUpper = (fcc.mode ?? '').toUpperCase();
      const allowedNames = Array.isArray(fcc.allowedFunctionNames)
        ? fcc.allowedFunctionNames
        : [];
      if (modeUpper === 'NONE') {
        set.choice = {mode: 'none', raw: req.toolConfig};
      } else if (modeUpper === 'AUTO' || modeUpper === '') {
        set.choice = {mode: 'auto', raw: req.toolConfig};
      } else if (modeUpper === 'ANY') {
        if (allowedNames.length === 1) {
          set.choice = {
            mode: 'named',
            kind: 'function',
            name: allowedNames[0],
            raw: req.toolConfig,
          };
        } else if (allowedNames.length > 1) {
          set.choice = {mode: 'required', raw: req.toolConfig};
          set.diagnostics.push(
            diagErr(
              'allowed_function_subset_unrepresentable',
              'toolConfig.functionCallingConfig.allowedFunctionNames',
              'subset of >1 allowedFunctionNames cannot be represented in non-Gemini protocols',
            ),
          );
        } else {
          set.choice = {mode: 'required', raw: req.toolConfig};
        }
      }
    }

    delete req.tools;
    delete req.toolConfig;
    return {cleanedRequest: cloned as T, tools: set};
  }

  return {cleanedRequest: cloned as T, tools: set};
}

function buildFlattenedCustomToolDescription(def: ToolDefinition): string {
  const parts: string[] = [];
  if (def.description && def.description.trim() !== '') {
    parts.push(def.description.trim());
  }
  parts.push(
    'This tool takes freeform text. Put the complete raw text in the "input" argument.',
  );
  if (
    def.customFormat?.type === 'grammar' &&
    def.customFormat.definition &&
    def.customFormat.definition.trim() !== ''
  ) {
    const syntax = (def.customFormat.syntax ?? '').trim();
    const grammarDef = def.customFormat.definition;
    if (syntax === 'lark') {
      parts.push(`The input must match this Lark grammar:\n${grammarDef}`);
    } else if (syntax === 'regex') {
      parts.push(
        `The input must match this regular expression:\n${grammarDef}`,
      );
    } else {
      parts.push(
        `The input must match this ${syntax || 'custom'} grammar:\n${grammarDef}`,
      );
    }
  }
  return parts.join('\n\n');
}

const CUSTOM_TOOL_INPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    input: {
      type: 'string',
      description: 'Raw input for the tool.',
    },
  },
  required: ['input'],
  additionalProperties: false,
} as const;

/**
 * Attaches `set` onto a converted `target` request DTO and checks `ToolLossPolicy`
 * (`toolconv.AttachRequest`). Throws `ConversionLossError` ONLY on the request phase when rejected!
 */
export function attachRequestTools<T extends object>(
  target: RelayFormat,
  request: T,
  set: ToolSet,
  options?: ConvOptions,
): {request: T; diagnostics: ConversionDiagnostic[]} {
  const diagnostics: ConversionDiagnostic[] = [...set.diagnostics];
  const functionNames = new Set<string>(
    set.definitions
      .filter((d) => d.kind === 'function' && d.name)
      .map((d) => d.name!),
  );
  const keptCustomNames = new Set<string>();
  const effectiveDefs: ToolDefinition[] = [];

  // Flatten Responses `custom` tools when targeting non-Responses protocols
  for (const def of set.definitions) {
    if (
      set.source === RELAY_FORMAT_OPENAI_RESPONSES &&
      target !== RELAY_FORMAT_OPENAI_RESPONSES &&
      def.kind === 'native' &&
      def.nativeType === 'custom'
    ) {
      const cName = def.name ?? '';
      if (
        cName === '' ||
        functionNames.has(cName) ||
        keptCustomNames.has(cName)
      ) {
        diagnostics.push(
          diagErr(
            'custom_tool_name_conflict',
            `tools[${def.index}]`,
            `Responses custom tool "${cName}" conflicts with an existing tool name`,
          ),
        );
        continue;
      }
      keptCustomNames.add(cName);
      set.customToolNames.push(cName);
      diagnostics.push(
        diagWarn(
          'custom_tool_as_function',
          `tools[${def.index}]`,
          `encoded Responses custom tool "${cName}" as a function tool with an "input" string parameter`,
        ),
      );
      effectiveDefs.push({
        kind: 'function',
        index: def.index,
        name: cName,
        namespace: def.namespace,
        description: buildFlattenedCustomToolDescription(def),
        parameters: deepCloneValue(CUSTOM_TOOL_INPUT_JSON_SCHEMA),
      });
    } else {
      effectiveDefs.push(def);
    }
  }

  let effectiveChoice = set.choice;
  if (
    effectiveChoice &&
    effectiveChoice.mode === 'named' &&
    effectiveChoice.kind === 'native' &&
    effectiveChoice.nativeType === 'custom' &&
    target !== RELAY_FORMAT_OPENAI_RESPONSES
  ) {
    if (effectiveChoice.name && keptCustomNames.has(effectiveChoice.name)) {
      effectiveChoice = {
        mode: 'named',
        kind: 'function',
        name: effectiveChoice.name,
      };
    } else {
      diagnostics.push(
        diagErr(
          'unsupported_tool_choice',
          'tool_choice',
          `custom tool_choice "${effectiveChoice.name ?? ''}" cannot be represented`,
        ),
      );
      effectiveChoice = undefined;
    }
  }

  // Check Gemini source-specific search semantics when leaving Gemini
  if (set.source === RELAY_FORMAT_GEMINI && target !== RELAY_FORMAT_GEMINI) {
    for (const def of effectiveDefs) {
      if (def.kind !== 'web_search') {
        continue;
      }
      if (def.nativeType === 'googleSearchRetrieval') {
        diagnostics.push(
          diagErr(
            'legacy_search_semantics_unrepresentable',
            `tools[${def.index}]`,
            'Gemini googleSearchRetrieval dynamic retrieval config is unrepresentable',
          ),
        );
      } else if (def.nativeType === 'enterpriseWebSearch') {
        diagnostics.push(
          diagErr(
            'enterprise_search_semantics_unrepresentable',
            `tools[${def.index}]`,
            'Gemini enterpriseWebSearch is unrepresentable in non-Gemini protocols',
          ),
        );
      } else if (
        def.nativeType === 'googleSearch' &&
        isPlainRecord(def.raw) &&
        isPlainRecord(def.raw.googleSearch) &&
        Object.keys(def.raw.googleSearch).length > 0
      ) {
        diagnostics.push(
          diagErr(
            'unsupported_native_search_config',
            `tools[${def.index}]`,
            'non-empty Gemini googleSearch configuration is unrepresentable',
          ),
        );
      }
    }
  }

  if (target === RELAY_FORMAT_OPENAI) {
    const out = request as GeneralOpenAIRequest;
    const chatTools: ToolCallRequest[] = [];
    let sawWebSearch = false;

    for (const def of effectiveDefs) {
      if (def.kind === 'function') {
        chatTools.push({
          type: 'function',
          function: {
            name: def.name ?? '',
            ...(def.description !== undefined
              ? {description: def.description}
              : {}),
            parameters: def.parameters ?? {type: 'object', properties: {}},
            ...(def.strict !== undefined ? {strict: def.strict} : {}),
          },
        });
      } else if (def.kind === 'web_search') {
        const isForcedWs =
          effectiveChoice?.mode === 'named' &&
          effectiveChoice.kind === 'web_search';
        if (options?.webSearch) {
          const customRes = options.webSearch({
            source: set.source,
            target,
            nativeType: def.nativeType ?? 'web_search',
            index: def.index,
            forced: isForcedWs,
            spec: def.webSearch ?? {},
          });
          if (customRes) {
            if (customRes.diagnostics) {
              diagnostics.push(...customRes.diagnostics);
            }
            if (customRes.omitted) {
              diagnostics.push(
                diagErr(
                  'hosted_web_search_omitted',
                  `tools[${def.index}]`,
                  'hosted web_search omitted by channel webSearch encoder',
                ),
              );
            } else if (isPlainRecord(customRes.tool)) {
              chatTools.push(customRes.tool as ToolCallRequest);
              if (isForcedWs) {
                effectiveChoice = undefined;
              }
            }
            continue;
          }
        }

        if (sawWebSearch) {
          diagnostics.push(
            diagErr(
              'duplicate_hosted_web_search',
              `tools[${def.index}]`,
              'OpenAI Chat supports at most one web_search_options block',
            ),
          );
          continue;
        }
        sawWebSearch = true;
        const ws = def.webSearch ?? {};
        if (
          (ws.allowedDomains && ws.allowedDomains.length > 0) ||
          (ws.blockedDomains && ws.blockedDomains.length > 0)
        ) {
          diagnostics.push(
            diagErr(
              'unsupported_domain_filter',
              `tools[${def.index}]`,
              'OpenAI Chat web_search_options does not support domain filters',
            ),
          );
        }
        if (ws.maxUses !== undefined) {
          diagnostics.push(
            diagErr(
              'unsupported_search_limit',
              `tools[${def.index}]`,
              'OpenAI Chat web_search_options does not support max_uses',
            ),
          );
        }
        if (
          (ws.allowedCallers && ws.allowedCallers.length > 0) ||
          ws.externalWebAccess !== undefined
        ) {
          diagnostics.push(
            diagErr(
              'unsupported_search_controls',
              `tools[${def.index}]`,
              'OpenAI Chat web_search_options does not support caller/external_web_access controls',
            ),
          );
        }
        if (ws.responseInclusion || ws.returnTokenBudget !== undefined) {
          diagnostics.push(
            diagWarn(
              'unsupported_search_tuning',
              `tools[${def.index}]`,
              'OpenAI Chat web_search_options ignores response_inclusion / return_token_budget',
            ),
          );
        }
        out.web_search_options = {
          ...(ws.searchContextSize
            ? {
                search_context_size: ws.searchContextSize as
                  'low' | 'medium' | 'high',
              }
            : {}),
          ...(ws.location
            ? {
                user_location: {
                  type: 'approximate',
                  approximate: ws.location,
                },
              }
            : {}),
        };
      } else {
        diagnostics.push(
          diagErr(
            def.kind === 'native'
              ? 'unsupported_opaque_tool'
              : 'unsupported_hosted_tool',
            `tools[${def.index}]`,
            `tool "${def.nativeType ?? def.kind}" is not supported on OpenAI Chat`,
          ),
        );
      }
    }

    if (chatTools.length > 0) {
      out.tools = chatTools;
    }
    if (set.parallelToolCalls !== undefined && chatTools.length > 0) {
      out.parallel_tool_calls = set.parallelToolCalls;
    }

    if (effectiveChoice) {
      if (
        effectiveChoice.mode === 'named' &&
        effectiveChoice.kind === 'web_search'
      ) {
        diagnostics.push(
          diagWarn(
            'implicit_search_choice',
            'tool_choice',
            'OpenAI Chat web_search_options cannot be explicitly forced via tool_choice',
          ),
        );
      } else if (
        effectiveChoice.mode === 'auto' ||
        effectiveChoice.mode === 'none' ||
        effectiveChoice.mode === 'required'
      ) {
        if (chatTools.length > 0) {
          out.tool_choice = effectiveChoice.mode;
        } else if (effectiveChoice.mode !== 'none') {
          diagnostics.push(
            diagWarn(
              'tool_choice_without_tools',
              'tool_choice',
              'omitted tool_choice because no function tools remain',
            ),
          );
        }
      } else if (
        effectiveChoice.mode === 'named' &&
        effectiveChoice.kind === 'function' &&
        effectiveChoice.name
      ) {
        out.tool_choice = {
          type: 'function',
          function: {name: effectiveChoice.name},
        };
      } else {
        diagnostics.push(
          diagErr(
            'unsupported_tool_choice',
            'tool_choice',
            'tool_choice cannot be represented in OpenAI Chat',
          ),
        );
      }
    }
  } else if (target === RELAY_FORMAT_OPENAI_RESPONSES) {
    const out = request as OpenAIResponsesRequest;
    const respTools: unknown[] = [];

    for (const def of effectiveDefs) {
      if (def.kind === 'function') {
        if (set.source === RELAY_FORMAT_OPENAI_RESPONSES && def.raw) {
          respTools.push(def.raw);
        } else {
          respTools.push({
            type: 'function',
            name: def.name ?? '',
            ...(def.description !== undefined
              ? {description: def.description}
              : {}),
            parameters: def.parameters ?? {type: 'object', properties: {}},
            ...(def.strict !== undefined ? {strict: def.strict} : {}),
          });
        }
      } else if (def.kind === 'web_search') {
        const ws = def.webSearch ?? {};
        if (ws.maxUses !== undefined) {
          diagnostics.push(
            diagErr(
              'unsupported_search_limit',
              `tools[${def.index}]`,
              'OpenAI Responses web_search does not support max_uses',
            ),
          );
        }
        if (ws.blockedDomains && ws.blockedDomains.length > 0) {
          diagnostics.push(
            diagErr(
              'unsupported_blocked_domains',
              `tools[${def.index}]`,
              'OpenAI Responses web_search does not support blocked_domains',
            ),
          );
        }
        if (ws.allowedCallers && ws.allowedCallers.length > 0) {
          diagnostics.push(
            diagErr(
              'unsupported_search_controls',
              `tools[${def.index}]`,
              'OpenAI Responses web_search does not support allowed_callers',
            ),
          );
        }
        if (ws.responseInclusion) {
          diagnostics.push(
            diagWarn(
              'unsupported_search_tuning',
              `tools[${def.index}]`,
              'OpenAI Responses web_search ignores response_inclusion',
            ),
          );
        }
        const toolType =
          set.source === RELAY_FORMAT_OPENAI_RESPONSES && def.nativeType
            ? def.nativeType
            : 'web_search';
        respTools.push({
          type: toolType,
          ...(ws.searchContextSize
            ? {search_context_size: ws.searchContextSize}
            : {}),
          ...(ws.location
            ? {user_location: {type: 'approximate', ...ws.location}}
            : {}),
          ...(ws.allowedDomains && ws.allowedDomains.length > 0
            ? {filters: {allowed_domains: ws.allowedDomains}}
            : {}),
          ...(ws.externalWebAccess !== undefined
            ? {external_web_access: ws.externalWebAccess}
            : {}),
          ...(ws.returnTokenBudget !== undefined
            ? {return_token_budget: ws.returnTokenBudget}
            : {}),
        });
      } else if (set.source === RELAY_FORMAT_OPENAI_RESPONSES && def.raw) {
        respTools.push(def.raw);
      } else {
        diagnostics.push(
          diagErr(
            def.kind === 'native'
              ? 'unsupported_opaque_tool'
              : 'unsupported_hosted_tool',
            `tools[${def.index}]`,
            `tool "${def.nativeType ?? def.kind}" is not supported on OpenAI Responses`,
          ),
        );
      }
    }

    if (respTools.length > 0) {
      out.tools = respTools;
    }
    if (set.parallelToolCalls !== undefined) {
      out.parallel_tool_calls = set.parallelToolCalls;
    }
    if (effectiveChoice) {
      if (
        effectiveChoice.mode === 'auto' ||
        effectiveChoice.mode === 'none' ||
        effectiveChoice.mode === 'required'
      ) {
        out.tool_choice = effectiveChoice.mode;
      } else if (
        effectiveChoice.mode === 'named' &&
        effectiveChoice.kind === 'function' &&
        effectiveChoice.name
      ) {
        out.tool_choice = {type: 'function', name: effectiveChoice.name};
      } else if (
        effectiveChoice.mode === 'named' &&
        effectiveChoice.kind === 'web_search'
      ) {
        out.tool_choice =
          set.source === RELAY_FORMAT_OPENAI_RESPONSES && effectiveChoice.raw
            ? effectiveChoice.raw
            : {type: 'web_search'};
      } else if (
        set.source === RELAY_FORMAT_OPENAI_RESPONSES &&
        effectiveChoice.raw
      ) {
        out.tool_choice = effectiveChoice.raw;
      } else {
        diagnostics.push(
          diagErr(
            'unsupported_tool_choice',
            'tool_choice',
            'tool_choice cannot be represented in OpenAI Responses',
          ),
        );
      }
    }
  } else if (target === RELAY_FORMAT_CLAUDE) {
    const out = request as ClaudeRequest;
    const claudeTools: unknown[] = [];

    for (const def of effectiveDefs) {
      if (def.kind === 'function') {
        if (def.strict !== undefined) {
          diagnostics.push(
            diagWarn(
              'unsupported_function_strict',
              `tools[${def.index}].strict`,
              'Anthropic function tools do not support OpenAI strict flag',
            ),
          );
        }
        claudeTools.push({
          name: def.name ?? '',
          ...(def.description !== undefined
            ? {description: def.description}
            : {}),
          input_schema: def.parameters ?? {type: 'object', properties: {}},
        });
      } else if (def.kind === 'web_search') {
        const ws = def.webSearch ?? {};
        if (ws.searchContextSize) {
          diagnostics.push(
            diagWarn(
              'unsupported_search_context_size',
              `tools[${def.index}]`,
              'Claude web_search does not support search_context_size',
            ),
          );
        }
        if (ws.externalWebAccess !== undefined) {
          diagnostics.push(
            diagErr(
              'unsupported_search_controls',
              `tools[${def.index}]`,
              'Claude web_search does not support external_web_access',
            ),
          );
        }
        if (ws.returnTokenBudget !== undefined) {
          diagnostics.push(
            diagWarn(
              'unsupported_search_tuning',
              `tools[${def.index}]`,
              'Claude web_search ignores return_token_budget',
            ),
          );
        }
        const configuredVer = options?.claude?.webSearchToolVersion;
        if (
          configuredVer &&
          !KNOWN_CLAUDE_WEB_SEARCH_VERSIONS.has(configuredVer)
        ) {
          throw new Error(
            `invalid claude webSearchToolVersion "${configuredVer}"`,
          );
        }
        const ver =
          set.source === RELAY_FORMAT_CLAUDE &&
          def.nativeType &&
          KNOWN_CLAUDE_WEB_SEARCH_VERSIONS.has(def.nativeType)
            ? def.nativeType
            : (configuredVer ?? 'web_search_20250305');
        claudeTools.push({
          type: ver,
          name: 'web_search',
          ...(ws.location
            ? {user_location: {type: 'approximate', ...ws.location}}
            : {}),
          ...(ws.allowedDomains && ws.allowedDomains.length > 0
            ? {allowed_domains: ws.allowedDomains}
            : {}),
          ...(ws.blockedDomains && ws.blockedDomains.length > 0
            ? {blocked_domains: ws.blockedDomains}
            : {}),
          ...(ws.maxUses !== undefined ? {max_uses: ws.maxUses} : {}),
          ...(ws.allowedCallers && ws.allowedCallers.length > 0
            ? {allowed_callers: ws.allowedCallers}
            : {}),
          ...(ws.responseInclusion
            ? {response_inclusion: ws.responseInclusion}
            : {}),
        });
      } else if (set.source === RELAY_FORMAT_CLAUDE && def.raw) {
        claudeTools.push(def.raw);
      } else {
        diagnostics.push(
          diagErr(
            def.kind === 'native'
              ? 'unsupported_opaque_tool'
              : 'unsupported_hosted_tool',
            `tools[${def.index}]`,
            `tool "${def.nativeType ?? def.kind}" is not supported on Anthropic Messages`,
          ),
        );
      }
    }

    if (claudeTools.length > 0) {
      out.tools = claudeTools;
    }

    const disableParallel =
      set.parallelToolCalls === false ? {disable_parallel_tool_use: true} : {};
    const manualThinkingActive =
      isPlainRecord(out.thinking) && out.thinking.type === 'enabled';

    if (effectiveChoice && claudeTools.length > 0) {
      if (effectiveChoice.mode === 'auto') {
        out.tool_choice = {type: 'auto', ...disableParallel};
      } else if (effectiveChoice.mode === 'none') {
        out.tool_choice = {type: 'none'};
      } else if (effectiveChoice.mode === 'required') {
        if (manualThinkingActive && set.source !== RELAY_FORMAT_CLAUDE) {
          out.tool_choice = {type: 'auto', ...disableParallel};
          diagnostics.push(
            diagErr(
              'forced_tool_choice_downgraded',
              'tool_choice',
              'Claude manual thinking forbids forced tool_choice; downgraded to auto',
            ),
          );
        } else {
          out.tool_choice = {type: 'any', ...disableParallel};
        }
      } else if (effectiveChoice.mode === 'named' && effectiveChoice.name) {
        if (manualThinkingActive && set.source !== RELAY_FORMAT_CLAUDE) {
          out.tool_choice = {type: 'auto', ...disableParallel};
          diagnostics.push(
            diagErr(
              'forced_tool_choice_downgraded',
              'tool_choice',
              'Claude manual thinking forbids forced tool_choice; downgraded to auto',
            ),
          );
        } else {
          out.tool_choice = {
            type: 'tool',
            name: effectiveChoice.name,
            ...disableParallel,
          };
        }
      } else if (
        set.source === RELAY_FORMAT_CLAUDE &&
        isPlainRecord(effectiveChoice.raw)
      ) {
        out.tool_choice = effectiveChoice.raw;
      } else {
        diagnostics.push(
          diagErr(
            'unsupported_tool_choice',
            'tool_choice',
            'tool_choice cannot be represented in Anthropic Messages',
          ),
        );
      }
    } else if (set.parallelToolCalls === false && claudeTools.length > 0) {
      out.tool_choice = {type: 'auto', disable_parallel_tool_use: true};
    }
  } else if (target === RELAY_FORMAT_GEMINI) {
    const out = request as GeminiChatRequest;
    const fnDecls: Array<{
      name: string;
      description?: string;
      parameters?: unknown;
      parametersJsonSchema?: unknown;
    }> = [];
    const geminiTools: GeminiChatTool[] = [];

    if (set.parallelToolCalls === false) {
      diagnostics.push(
        diagErr(
          'unsupported_parallel_tool_control',
          'parallel_tool_calls',
          'Gemini does not support disabling parallel tool calls',
        ),
      );
    }

    for (const def of effectiveDefs) {
      if (def.kind === 'function') {
        if (def.strict !== undefined) {
          diagnostics.push(
            diagWarn(
              'unsupported_function_strict',
              `tools[${def.index}].strict`,
              'Gemini function declarations do not support OpenAI strict flag',
            ),
          );
        }
        const supportsJsonSchema = Boolean(
          options?.gemini?.supportsJsonSchema?.(set.model),
        );
        const misfits =
          def.parameters !== undefined &&
          hasGeminiSchemaMisfits(def.parameters);
        if (misfits && supportsJsonSchema) {
          fnDecls.push({
            name: def.name ?? '',
            ...(def.description ? {description: def.description} : {}),
            parametersJsonSchema: deepCloneValue(def.parameters),
          });
        } else {
          if (misfits) {
            diagnostics.push(
              diagWarn(
                'gemini_schema_keyword_dropped',
                `tools[${def.index}].parameters`,
                'dropped JSON Schema keywords outside Gemini OpenAPI subset',
              ),
            );
          }
          const cleaned = cleanGeminiSchema(def.parameters);
          fnDecls.push({
            name: def.name ?? '',
            ...(def.description ? {description: def.description} : {}),
            ...(cleaned ? {parameters: cleaned} : {}),
          });
        }
      } else if (def.kind === 'web_search') {
        if (set.source === RELAY_FORMAT_GEMINI && isPlainRecord(def.raw)) {
          geminiTools.push(def.raw as GeminiChatTool);
          continue;
        }
        const ws = def.webSearch ?? {};
        if (
          (ws.allowedDomains && ws.allowedDomains.length > 0) ||
          (ws.blockedDomains && ws.blockedDomains.length > 0) ||
          ws.externalWebAccess !== undefined ||
          ws.maxUses !== undefined ||
          (ws.allowedCallers && ws.allowedCallers.length > 0)
        ) {
          diagnostics.push(
            diagErr(
              'unsupported_search_constraints',
              `tools[${def.index}]`,
              'Gemini googleSearch does not support domain/caller/max_uses constraints',
            ),
          );
        }
        if (
          ws.location ||
          ws.searchContextSize ||
          ws.responseInclusion ||
          ws.returnTokenBudget !== undefined
        ) {
          diagnostics.push(
            diagWarn(
              'unsupported_search_tuning',
              `tools[${def.index}]`,
              'Gemini googleSearch ignores location/context_size/tuning options',
            ),
          );
        }
        geminiTools.push({googleSearch: {}});
      } else if (def.kind === 'code_execution') {
        geminiTools.push({codeExecution: {}});
      } else if (def.kind === 'url_context') {
        geminiTools.push({urlContext: {}});
      } else if (set.source === RELAY_FORMAT_GEMINI && isPlainRecord(def.raw)) {
        geminiTools.push(def.raw as GeminiChatTool);
      } else {
        diagnostics.push(
          diagErr(
            def.kind === 'native'
              ? 'unsupported_opaque_tool'
              : 'unsupported_hosted_tool',
            `tools[${def.index}]`,
            `tool "${def.nativeType ?? def.kind}" is not supported on Gemini`,
          ),
        );
      }
    }

    if (fnDecls.length > 0) {
      geminiTools.unshift({functionDeclarations: fnDecls});
    }
    if (geminiTools.length > 0) {
      out.tools = geminiTools;
    }

    if (effectiveChoice) {
      if (effectiveChoice.mode === 'none') {
        out.toolConfig = {functionCallingConfig: {mode: 'NONE'}};
      } else if (effectiveChoice.mode === 'auto') {
        out.toolConfig = {functionCallingConfig: {mode: 'AUTO'}};
      } else if (effectiveChoice.mode === 'required') {
        out.toolConfig = {functionCallingConfig: {mode: 'ANY'}};
      } else if (
        effectiveChoice.mode === 'named' &&
        effectiveChoice.kind === 'function' &&
        effectiveChoice.name
      ) {
        out.toolConfig = {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: [effectiveChoice.name],
          },
        };
      } else {
        diagnostics.push(
          diagErr(
            'unsupported_tool_choice',
            'tool_choice',
            'tool_choice cannot be represented in Gemini toolConfig',
          ),
        );
      }
    }
  }

  const lossErr = rejectConversionLoss(options?.toolLossPolicy, diagnostics);
  if (lossErr) {
    throw lossErr;
  }

  return {request, diagnostics};
}

/** Builds `ResponsesToolState` from `ToolSet`, or returns `undefined` if empty. */
export function buildResponsesToolState(
  set: ToolSet,
): ResponsesToolState | undefined {
  const hasCustom = set.customToolNames.length > 0;
  const hasNs = Object.keys(set.namespaces).length > 0;
  if (!hasCustom && !hasNs) {
    return undefined;
  }
  return {
    ...(hasCustom ? {customToolNames: [...set.customToolNames]} : {}),
    ...(hasNs ? {namespaces: {...set.namespaces}} : {}),
  };
}

/** Hosted server-tool artifacts extracted from a non-streaming response (`ExtractHostedResponse`). */
export interface HostedResponseArtifacts {
  webSearchCalls: ResponsesOutput[];
  mcpCalls: ResponsesOutput[];
}

/** Inspects a non-streaming response for protocol-loss diagnostics (NEVER rejects!). */
export function inspectResponseTools(
  from: RelayFormat,
  to: RelayFormat,
  response: unknown,
): ConversionDiagnostic[] {
  const diags: ConversionDiagnostic[] = [];
  if (!isPlainRecord(response) || from === to) {
    return diags;
  }

  if (from === RELAY_FORMAT_CLAUDE) {
    if (
      response.stop_reason === 'pause_turn' &&
      to !== RELAY_FORMAT_OPENAI_RESPONSES
    ) {
      diags.push({
        ...diagErr(
          'continuation_state_lost',
          'stop_reason',
          'Claude pause_turn server-tool continuation state cannot be preserved',
        ),
        from,
        to,
      });
    }
    if (Array.isArray(response.content)) {
      response.content.forEach((block, idx) => {
        if (!isPlainRecord(block)) {
          return;
        }
        if (
          block.type === 'redacted_thinking' &&
          to !== RELAY_FORMAT_OPENAI_RESPONSES
        ) {
          diags.push({
            ...diagErr(
              'continuation_state_lost',
              `content[${idx}]`,
              'Claude redacted_thinking encrypted payload cannot be preserved',
            ),
            from,
            to,
          });
        }
        if (
          (block.type === 'server_tool_use' || block.type === 'mcp_tool_use') &&
          to !== RELAY_FORMAT_OPENAI_RESPONSES
        ) {
          diags.push({
            ...diagErr(
              'hosted_tool_unrepresentable',
              `content[${idx}]`,
              `Claude ${String(block.type)} block cannot be represented in ${to}`,
            ),
            from,
            to,
          });
        }
      });
    }
  } else if (
    from === RELAY_FORMAT_OPENAI_RESPONSES &&
    Array.isArray(response.output)
  ) {
    response.output.forEach((item, idx) => {
      if (!isPlainRecord(item)) {
        return;
      }
      if (
        item.type === 'web_search_call' ||
        item.type === 'mcp_call' ||
        item.type === 'file_search_call'
      ) {
        diags.push({
          ...diagErr(
            'hosted_tool_unrepresentable',
            `output[${idx}]`,
            `Responses ${String(item.type)} item cannot be represented in ${to}`,
          ),
          from,
          to,
        });
      }
    });
  }

  return diags;
}

/** Inspects a streaming response chunk for protocol-loss diagnostics (NEVER rejects!). */
export function inspectStreamResponseTools(
  from: RelayFormat,
  to: RelayFormat,
  chunk: unknown,
): ConversionDiagnostic[] {
  const diags: ConversionDiagnostic[] = [];
  if (!isPlainRecord(chunk) || from === to) {
    return diags;
  }

  if (from === RELAY_FORMAT_CLAUDE) {
    if (
      chunk.type === 'content_block_start' &&
      isPlainRecord(chunk.content_block)
    ) {
      const bt = chunk.content_block.type;
      if (
        (bt === 'server_tool_use' || bt === 'mcp_tool_use') &&
        to !== RELAY_FORMAT_OPENAI_RESPONSES
      ) {
        diags.push({
          ...diagErr(
            'hosted_tool_event_unrepresentable',
            'content_block',
            `Claude ${String(bt)} stream block cannot be represented in ${to}`,
          ),
          from,
          to,
        });
      }
    }
  } else if (from === RELAY_FORMAT_OPENAI_RESPONSES) {
    const t = typeof chunk.type === 'string' ? chunk.type : '';
    if (
      t.startsWith('response.web_search_call.') ||
      t.startsWith('response.mcp_call')
    ) {
      diags.push({
        ...diagWarn(
          'hosted_tool_event_omitted',
          'type',
          `Responses hosted tool stream event "${t}" omitted in ${to}`,
        ),
        from,
        to,
      });
    }
  }

  return diags;
}

/** Extracts hosted server-tool calls from Claude or Gemini responses before 2-hop conversion to Responses. */
export function extractHostedResponse<T>(
  from: RelayFormat,
  response: T,
): {cleanedResponse: T; hosted: HostedResponseArtifacts} {
  const hosted: HostedResponseArtifacts = {webSearchCalls: [], mcpCalls: []};
  if (!isPlainRecord(response)) {
    return {cleanedResponse: response, hosted};
  }

  if (from === RELAY_FORMAT_CLAUDE && Array.isArray(response.content)) {
    const cloned = deepCloneValue(response);
    const keptBlocks: unknown[] = [];
    for (const block of cloned.content as unknown[]) {
      if (!isPlainRecord(block)) {
        continue;
      }
      if (block.type === 'server_tool_use' && block.name === 'web_search') {
        const query =
          isPlainRecord(block.input) && typeof block.input.query === 'string'
            ? block.input.query
            : '';
        hosted.webSearchCalls.push({
          type: 'web_search_call',
          id: typeof block.id === 'string' ? block.id : 'ws_claude',
          status: 'completed',
          ...(query ? {action: {type: 'search', query}} : {}),
        });
      } else if (block.type === 'mcp_tool_use') {
        hosted.mcpCalls.push({
          type: 'mcp_call',
          id: typeof block.id === 'string' ? block.id : 'mcp_claude',
          name: typeof block.name === 'string' ? block.name : '',
          server_label:
            typeof block.server_name === 'string' ? block.server_name : '',
          arguments: JSON.stringify(block.input ?? {}),
          status: 'completed',
        });
      } else if (
        block.type === 'web_search_tool_result' ||
        block.type === 'mcp_tool_result'
      ) {
        continue;
      } else {
        keptBlocks.push(block);
      }
    }
    (cloned as Record<string, unknown>).content = keptBlocks;
    return {cleanedResponse: cloned as T, hosted};
  }

  if (from === RELAY_FORMAT_GEMINI && Array.isArray(response.candidates)) {
    for (const cand of response.candidates) {
      if (
        isPlainRecord(cand) &&
        isPlainRecord(cand.groundingMetadata) &&
        Array.isArray(cand.groundingMetadata.webSearchQueries)
      ) {
        const queries = cand.groundingMetadata.webSearchQueries.filter(
          (q): q is string => typeof q === 'string' && q.trim() !== '',
        );
        if (queries.length > 0) {
          hosted.webSearchCalls.push({
            type: 'web_search_call',
            id: 'ws_gemini_0',
            status: 'completed',
            action: {
              type: 'search',
              query: queries[0],
              ...(queries.length > 1 ? {queries} : {}),
            },
          });
        }
      }
    }
  }

  return {cleanedResponse: response, hosted};
}

/** Re-attaches extracted `HostedResponseArtifacts` onto a target `OpenAIResponsesResponse`. */
export function attachHostedResponse<T>(
  target: RelayFormat,
  response: T,
  hosted: HostedResponseArtifacts,
): {response: T; diagnostics: ConversionDiagnostic[]} {
  if (
    target !== RELAY_FORMAT_OPENAI_RESPONSES ||
    !isPlainRecord(response) ||
    (hosted.webSearchCalls.length === 0 && hosted.mcpCalls.length === 0)
  ) {
    return {response, diagnostics: []};
  }
  const resp = response as unknown as OpenAIResponsesResponse;
  resp.output = [
    ...hosted.webSearchCalls,
    ...hosted.mcpCalls,
    ...(resp.output ?? []),
  ];
  return {response, diagnostics: []};
}
