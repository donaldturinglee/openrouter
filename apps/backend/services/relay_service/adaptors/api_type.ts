import {ChannelType} from '../../channel_service/domain/channel.js';
import type {ChannelAdaptor} from '../service/relay_info.js';
import {AwsBedrockAdaptor} from './aws_adaptor.js';
import type {AdaptorRuntimeDeps} from './base_adaptor.js';
import {ClaudeAdaptor} from './claude_adaptor.js';
import {CodexAdaptor, DeepSeekAdaptor} from './deepseek_and_codex_adaptors.js';
import {GeminiAdaptor} from './gemini_adaptor.js';
import {AdvancedCustomAdaptor, NewApiAdaptor} from './meta_adaptors.js';
import {
  AliAdaptor,
  BaiduAdaptor,
  BaiduV2Adaptor,
  CloudflareAdaptor,
  CohereAdaptor,
  CozeAdaptor,
  DifyAdaptor,
  FullOpenAIAdaptor,
  JimengAdaptor,
  JinaAdaptor,
  MiniMaxAdaptor,
  MistralAdaptor,
  MokaAIAdaptor,
  MoonshotAdaptor,
  OllamaAdaptor,
  PaLMAdaptor,
  PerplexityAdaptor,
  ReplicateAdaptor,
  SiliconFlowAdaptor,
  SubmodelAdaptor,
  TencentDispatchAdaptor,
  VolcEngineAdaptor,
  XaiAdaptor,
  XunfeiAdaptor,
  ZhipuV3Adaptor,
  ZhipuV4Adaptor,
} from './providers_adaptor.js';
import {VertexAiAdaptor} from './vertex_adaptor.js';

/**
 * All 39 `APIType` constants (`0..38`) + `Dummy = 39`, aligned 1-to-1 with `new-api/constant/api_type.go`.
 */
export const ApiType = {
  OpenAI: 0,
  Anthropic: 1,
  PaLM: 2,
  Baidu: 3,
  Zhipu: 4,
  Ali: 5,
  Xunfei: 6,
  AIProxyLibrary: 7,
  Tencent: 8,
  Gemini: 9,
  ZhipuV4: 10,
  Ollama: 11,
  Perplexity: 12,
  Aws: 13,
  Cohere: 14,
  Dify: 15,
  Jina: 16,
  Cloudflare: 17,
  SiliconFlow: 18,
  VertexAi: 19,
  Mistral: 20,
  DeepSeek: 21,
  MokaAI: 22,
  VolcEngine: 23,
  BaiduV2: 24,
  OpenRouter: 25,
  Xinference: 26,
  Xai: 27,
  Coze: 28,
  Jimeng: 29,
  Moonshot: 30,
  Submodel: 31,
  MiniMax: 32,
  Replicate: 33,
  Codex: 34,
  AdvancedCustom: 35,
  Sub2API: 36,
  NewAPI: 37,
  ProviderPlugin: 38,
  Dummy: 39,
} as const;

export type ApiTypeValue = (typeof ApiType)[keyof typeof ApiType];

/**
 * Exact 51 sync/text channel types among `new-api`'s 59 defined channel type IDs
 * (the remaining 8 IDs — `2, 5, 36, 50, 52, 54, 55, 61` — are pure MJ/async task-plugin channels).
 */
export const TEXT_CHANNEL_TYPE_IDS = [
  1, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
  24, 25, 26, 27, 31, 33, 34, 35, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
  48, 49, 51, 53, 56, 57, 58, 59, 60, 62, 63,
] as const;

/**
 * Maps a `ChannelType` ID to `{ apiType, found }` (`new-api/relay/common/relay_utils.go:ChannelType2APIType`).
 */
export function channelTypeToApiType(
  channelType: number,
  hasProviderPlugin = false,
): {apiType: number; found: boolean} {
  switch (channelType) {
    case ChannelType.OpenAI:
      return {apiType: ApiType.OpenAI, found: true};
    case ChannelType.Anthropic:
      return {apiType: ApiType.Anthropic, found: true};
    case ChannelType.Baidu:
      return {apiType: ApiType.Baidu, found: true};
    case ChannelType.PaLM:
      return {apiType: ApiType.PaLM, found: true};
    case ChannelType.Zhipu:
      return {apiType: ApiType.Zhipu, found: true};
    case ChannelType.Ali:
      return {apiType: ApiType.Ali, found: true};
    case ChannelType.Xunfei:
      return {apiType: ApiType.Xunfei, found: true};
    case ChannelType.AIProxyLibrary:
      return {apiType: ApiType.AIProxyLibrary, found: true};
    case ChannelType.Tencent:
      return {apiType: ApiType.Tencent, found: true};
    case ChannelType.Gemini:
      return {apiType: ApiType.Gemini, found: true};
    case ChannelType.ZhipuV4:
      return {apiType: ApiType.ZhipuV4, found: true};
    case ChannelType.Ollama:
      return {apiType: ApiType.Ollama, found: true};
    case ChannelType.Perplexity:
      return {apiType: ApiType.Perplexity, found: true};
    case ChannelType.Aws:
      return {apiType: ApiType.Aws, found: true};
    case ChannelType.Cohere:
      return {apiType: ApiType.Cohere, found: true};
    case ChannelType.Dify:
      return {apiType: ApiType.Dify, found: true};
    case ChannelType.Jina:
      return {apiType: ApiType.Jina, found: true};
    case ChannelType.Cloudflare:
      return {apiType: ApiType.Cloudflare, found: true};
    case ChannelType.SiliconFlow:
      return {apiType: ApiType.SiliconFlow, found: true};
    case ChannelType.VertexAi:
      return {apiType: ApiType.VertexAi, found: true};
    case ChannelType.Mistral:
      return {apiType: ApiType.Mistral, found: true};
    case ChannelType.DeepSeek:
      return {apiType: ApiType.DeepSeek, found: true};
    case ChannelType.MokaAI:
      return {apiType: ApiType.MokaAI, found: true};
    case ChannelType.VolcEngine:
      return {apiType: ApiType.VolcEngine, found: true};
    case ChannelType.BaiduV2:
      return {apiType: ApiType.BaiduV2, found: true};
    case ChannelType.OpenRouter:
      return {apiType: ApiType.OpenRouter, found: true};
    case ChannelType.Xinference:
      return {apiType: ApiType.Xinference, found: true};
    case ChannelType.Xai:
      return {apiType: ApiType.Xai, found: true};
    case ChannelType.Coze:
      return {apiType: ApiType.Coze, found: true};
    case ChannelType.Jimeng:
      return {apiType: ApiType.Jimeng, found: true};
    case ChannelType.Moonshot:
      return {apiType: ApiType.Moonshot, found: true};
    case ChannelType.Submodel:
      return {apiType: ApiType.Submodel, found: true};
    case ChannelType.MiniMax:
      return {apiType: ApiType.MiniMax, found: true};
    case ChannelType.Replicate:
      return {apiType: ApiType.Replicate, found: true};
    case ChannelType.Codex:
      return {apiType: ApiType.Codex, found: true};
    case ChannelType.AdvancedCustom:
    case ChannelType.VLLM:
    case ChannelType.SGLang:
      return {apiType: ApiType.AdvancedCustom, found: true};
    case ChannelType.Sub2API:
      return {apiType: ApiType.Sub2API, found: true};
    case ChannelType.NewAPI:
      return {apiType: ApiType.NewAPI, found: true};
    case ChannelType.TaskPlugin:
      return hasProviderPlugin
        ? {apiType: ApiType.ProviderPlugin, found: true}
        : {apiType: -1, found: false};
    default:
      // Azure (3), Custom (8), 360 (19), LingYiWanWu (31), and legacy OpenAI proxies (6, 7, 9, 10, 12, 13, 22)
      return {apiType: ApiType.OpenAI, found: false};
  }
}

/**
 * Instantiates the `ChannelAdaptor` for `apiType` (`new-api/relay/relay_adaptor.go:GetAdaptor`).
 * Returns `null` ONLY for `ApiType.AIProxyLibrary (7)` (or out-of-range IDs); all 38 active `ApiType`s return an adaptor.
 */
export function getAdaptor(
  apiType: number,
  deps: AdaptorRuntimeDeps,
): ChannelAdaptor | null {
  switch (apiType) {
    case ApiType.OpenAI:
      return new FullOpenAIAdaptor(deps, 'openai');
    case ApiType.Anthropic:
      return new ClaudeAdaptor(deps);
    case ApiType.PaLM:
      return new PaLMAdaptor(deps);
    case ApiType.Baidu:
      return new BaiduAdaptor(deps);
    case ApiType.Zhipu:
      return new ZhipuV3Adaptor(deps);
    case ApiType.Ali:
      return new AliAdaptor(deps);
    case ApiType.Xunfei:
      return new XunfeiAdaptor(deps);
    case ApiType.AIProxyLibrary:
      // Deprecated AIProxyLibrary (channel type 21 / APIType 7) intentionally has NO adaptor (`nil` in new-api)
      return null;
    case ApiType.Tencent:
      return new TencentDispatchAdaptor(deps);
    case ApiType.Gemini:
      return new GeminiAdaptor(deps);
    case ApiType.ZhipuV4:
      return new ZhipuV4Adaptor(deps);
    case ApiType.Ollama:
      return new OllamaAdaptor(deps);
    case ApiType.Perplexity:
      return new PerplexityAdaptor(deps);
    case ApiType.Aws:
      return new AwsBedrockAdaptor(deps);
    case ApiType.Cohere:
      return new CohereAdaptor(deps);
    case ApiType.Dify:
      return new DifyAdaptor(deps);
    case ApiType.Jina:
      return new JinaAdaptor(deps);
    case ApiType.Cloudflare:
      return new CloudflareAdaptor(deps);
    case ApiType.SiliconFlow:
      return new SiliconFlowAdaptor(deps);
    case ApiType.VertexAi:
      return new VertexAiAdaptor(deps);
    case ApiType.Mistral:
      return new MistralAdaptor(deps);
    case ApiType.DeepSeek:
      return new DeepSeekAdaptor(deps);
    case ApiType.MokaAI:
      return new MokaAIAdaptor(deps);
    case ApiType.VolcEngine:
      return new VolcEngineAdaptor(deps);
    case ApiType.BaiduV2:
      return new BaiduV2Adaptor(deps);
    case ApiType.OpenRouter:
      return new FullOpenAIAdaptor(deps, 'openrouter');
    case ApiType.Xinference:
      return new FullOpenAIAdaptor(deps, 'xinference');
    case ApiType.Xai:
      return new XaiAdaptor(deps);
    case ApiType.Coze:
      return new CozeAdaptor(deps);
    case ApiType.Jimeng:
      return new JimengAdaptor(deps);
    case ApiType.Moonshot:
      return new MoonshotAdaptor(deps);
    case ApiType.Submodel:
      return new SubmodelAdaptor(deps);
    case ApiType.MiniMax:
      return new MiniMaxAdaptor(deps);
    case ApiType.Replicate:
      return new ReplicateAdaptor(deps);
    case ApiType.Codex:
      return new CodexAdaptor(deps);
    case ApiType.AdvancedCustom:
      return new AdvancedCustomAdaptor(deps, 'advanced-custom');
    case ApiType.Sub2API:
      return new NewApiAdaptor(deps, 'sub2api');
    case ApiType.NewAPI:
      return new NewApiAdaptor(deps, 'newapi');
    case ApiType.ProviderPlugin:
      return new AdvancedCustomAdaptor(deps, 'provider-plugin');
    default:
      return null;
  }
}

/** Checks whether `(channelType, apiType)` supports `POST /v1/responses/compact` (`SupportsResponsesCompact`). */
export function supportsResponsesCompact(
  channelType: number,
  apiType: number,
): boolean {
  if (
    channelType === ChannelType.Codex ||
    channelType === ChannelType.AdvancedCustom ||
    channelType === ChannelType.VLLM ||
    channelType === ChannelType.SGLang ||
    channelType === ChannelType.Sub2API ||
    channelType === ChannelType.NewAPI
  ) {
    return true;
  }
  return (
    apiType === ApiType.OpenAI ||
    apiType === ApiType.Codex ||
    apiType === ApiType.AdvancedCustom ||
    apiType === ApiType.ProviderPlugin ||
    apiType === ApiType.Sub2API ||
    apiType === ApiType.NewAPI
  );
}
