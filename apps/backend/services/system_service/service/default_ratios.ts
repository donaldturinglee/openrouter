import {
  parseClaudeModelSuffix,
  parseDeepSeekV4ThinkingSuffix,
  parseGeminiModelSuffix,
  parseModelModifiers,
  parseOpenAIReasoningEffortFromModelSuffix,
} from '@openrouter/relaykit';

import type {CompletionRatioMetaEntry} from '../../../api/vo/option_response.js';

const USD_TO_RMB = 7.3;
const USD_QUOTA = 500;
const RMB_QUOTA = USD_QUOTA / USD_TO_RMB;

/** Default model input ratios (`ModelRatio`), matching `new-api/setting/ratio_setting/model_ratio.go`. */
export const DEFAULT_MODEL_RATIO: Readonly<Record<string, number>> = {
  'gpt-4-gizmo-*': 15,
  'gpt-4o-gizmo-*': 2.5,
  'gpt-4-all': 15,
  'gpt-4o-all': 15,
  'gpt-4': 15,
  'gpt-4-0613': 15,
  'gpt-4-32k': 30,
  'gpt-4-32k-0613': 30,
  'gpt-4-1106-preview': 5,
  'gpt-4-0125-preview': 5,
  'gpt-4-turbo-preview': 5,
  'gpt-4-vision-preview': 5,
  'gpt-4-1106-vision-preview': 5,
  'chatgpt-4o-latest': 2.5,
  'gpt-4o': 1.25,
  'gpt-4o-audio-preview': 1.25,
  'gpt-4o-audio-preview-2024-10-01': 1.25,
  'gpt-4o-2024-05-13': 2.5,
  'gpt-4o-2024-08-06': 1.25,
  'gpt-4o-2024-11-20': 1.25,
  'gpt-4o-realtime-preview': 2.5,
  'gpt-4o-realtime-preview-2024-10-01': 2.5,
  'gpt-4o-realtime-preview-2024-12-17': 2.5,
  'gpt-4o-mini-realtime-preview': 0.3,
  'gpt-4o-mini-realtime-preview-2024-12-17': 0.3,
  'gpt-4.1': 1.0,
  'gpt-4.1-2025-04-14': 1.0,
  'gpt-4.1-mini': 0.2,
  'gpt-4.1-mini-2025-04-14': 0.2,
  'gpt-4.1-nano': 0.05,
  'gpt-4.1-nano-2025-04-14': 0.05,
  'gpt-image-1': 2.5,
  o1: 7.5,
  'o1-2024-12-17': 7.5,
  'o1-preview': 7.5,
  'o1-preview-2024-09-12': 7.5,
  'o1-mini': 0.55,
  'o1-mini-2024-09-12': 0.55,
  'o1-pro': 75.0,
  'o1-pro-2025-03-19': 75.0,
  'o3-mini': 0.55,
  'o3-mini-2025-01-31': 0.55,
  'o3-mini-high': 0.55,
  'o3-mini-2025-01-31-high': 0.55,
  'o3-mini-low': 0.55,
  'o3-mini-2025-01-31-low': 0.55,
  'o3-mini-medium': 0.55,
  'o3-mini-2025-01-31-medium': 0.55,
  o3: 1.0,
  'o3-2025-04-16': 1.0,
  'o3-pro': 10.0,
  'o3-pro-2025-06-10': 10.0,
  'o3-deep-research': 5.0,
  'o3-deep-research-2025-06-26': 5.0,
  'o4-mini': 0.55,
  'o4-mini-2025-04-16': 0.55,
  'o4-mini-deep-research': 1.0,
  'o4-mini-deep-research-2025-06-26': 1.0,
  'gpt-4o-mini': 0.075,
  'gpt-4o-mini-2024-07-18': 0.075,
  'gpt-4-turbo': 5,
  'gpt-4-turbo-2024-04-09': 5,
  'gpt-4.5-preview': 37.5,
  'gpt-4.5-preview-2025-02-27': 37.5,
  'gpt-5': 0.625,
  'gpt-5-2025-08-07': 0.625,
  'gpt-5-chat-latest': 0.625,
  'gpt-5-mini': 0.125,
  'gpt-5-mini-2025-08-07': 0.125,
  'gpt-5-nano': 0.025,
  'gpt-5-nano-2025-08-07': 0.025,
  'gpt-5.5': 2.5,
  'gpt-5.6-sol': 2.5,
  'gpt-5.6-terra': 1.25,
  'gpt-5.6-luna': 0.5,
  'gpt-3.5-turbo': 0.25,
  'gpt-3.5-turbo-0613': 0.75,
  'gpt-3.5-turbo-16k': 1.5,
  'gpt-3.5-turbo-16k-0613': 1.5,
  'gpt-3.5-turbo-instruct': 0.75,
  'gpt-3.5-turbo-1106': 0.5,
  'gpt-3.5-turbo-0125': 0.25,
  'text-ada-001': 0.2,
  'text-babbage-001': 0.25,
  'text-curie-001': 1,
  'text-davinci-edit-001': 10,
  'code-davinci-edit-001': 10,
  'whisper-1': 15,
  'tts-1': 7.5,
  'tts-1-1106': 7.5,
  'tts-1-hd': 15,
  'tts-1-hd-1106': 15,
  davinci: 10,
  curie: 10,
  'text-embedding-3-small': 0.01,
  'text-embedding-3-large': 0.065,
  'text-embedding-ada-002': 0.05,
  'text-search-ada-doc-001': 10,
  'text-moderation-stable': 0.1,
  'text-moderation-latest': 0.1,
  'claude-3-haiku-20240307': 0.125,
  'claude-3-5-haiku-20241022': 0.5,
  'claude-haiku-4-5-20251001': 0.5,
  'claude-3-sonnet-20240229': 1.5,
  'claude-3-5-sonnet-20240620': 1.5,
  'claude-3-5-sonnet-20241022': 1.5,
  'claude-3-7-sonnet-20250219': 1.5,
  'claude-3-7-sonnet-20250219-thinking': 1.5,
  'claude-sonnet-4-20250514': 1.5,
  'claude-sonnet-4-5-20250929': 1.5,
  'claude-opus-4-5-20251101': 2.5,
  'claude-opus-4-6': 2.5,
  'claude-opus-4-6-max': 2.5,
  'claude-opus-4-6-high': 2.5,
  'claude-opus-4-6-medium': 2.5,
  'claude-opus-4-6-low': 2.5,
  'claude-opus-4-7': 2.5,
  'claude-opus-4-7-max': 2.5,
  'claude-opus-4-7-xhigh': 2.5,
  'claude-opus-4-7-high': 2.5,
  'claude-opus-4-7-medium': 2.5,
  'claude-opus-4-7-low': 2.5,
  'claude-opus-4-8': 2.5,
  'claude-opus-4-8-max': 2.5,
  'claude-opus-4-8-xhigh': 2.5,
  'claude-opus-4-8-high': 2.5,
  'claude-opus-4-8-medium': 2.5,
  'claude-opus-4-8-low': 2.5,
  'claude-3-opus-20240229': 7.5,
  'claude-opus-4-20250514': 7.5,
  'claude-opus-4-1-20250805': 7.5,
  'ERNIE-4.0-8K': 0.12 * RMB_QUOTA,
  'ERNIE-3.5-8K': 0.012 * RMB_QUOTA,
  'ERNIE-3.5-8K-0205': 0.024 * RMB_QUOTA,
  'ERNIE-3.5-8K-1222': 0.012 * RMB_QUOTA,
  'ERNIE-Bot-8K': 0.024 * RMB_QUOTA,
  'ERNIE-3.5-4K-0205': 0.012 * RMB_QUOTA,
  'ERNIE-Speed-8K': 0.004 * RMB_QUOTA,
  'ERNIE-Speed-128K': 0.004 * RMB_QUOTA,
  'ERNIE-Lite-8K-0922': 0.008 * RMB_QUOTA,
  'ERNIE-Lite-8K-0308': 0.003 * RMB_QUOTA,
  'ERNIE-Tiny-8K': 0.001 * RMB_QUOTA,
  'BLOOMZ-7B': 0.004 * RMB_QUOTA,
  'Embedding-V1': 0.002 * RMB_QUOTA,
  'bge-large-zh': 0.002 * RMB_QUOTA,
  'bge-large-en': 0.002 * RMB_QUOTA,
  'tao-8k': 0.002 * RMB_QUOTA,
  'PaLM-2': 1,
  'gemini-1.5-pro-latest': 1.25,
  'gemini-1.5-flash-latest': 0.075,
  'gemini-2.0-flash': 0.05,
  'gemini-2.5-pro-exp-03-25': 0.625,
  'gemini-2.5-pro-preview-03-25': 0.625,
  'gemini-2.5-pro': 0.625,
  'gemini-2.5-flash-preview-04-17': 0.075,
  'gemini-2.5-flash-preview-04-17-thinking': 0.075,
  'gemini-2.5-flash-preview-05-20': 0.075,
  'gemini-2.5-flash-preview-05-20-thinking': 0.075,
  'gemini-2.5-flash-thinking-*': 0.075,
  'gemini-2.5-pro-thinking-*': 0.625,
  'gemini-2.5-flash-lite-preview-thinking-*': 0.05,
  'gemini-2.5-flash-lite-preview-06-17': 0.05,
  'gemini-2.5-flash': 0.15,
  'gemini-robotics-er-1.5-preview': 0.15,
  'gemini-embedding-001': 0.075,
  'text-embedding-004': 0.001,
  chatglm_turbo: 0.3572,
  chatglm_pro: 0.7143,
  chatglm_std: 0.3572,
  chatglm_lite: 0.1429,
  'glm-4': 7.143,
  'glm-4v': 0.05 * RMB_QUOTA,
  'glm-4-alltools': 0.1 * RMB_QUOTA,
  'glm-3-turbo': 0.3572,
  'glm-4-plus': 0.05 * RMB_QUOTA,
  'glm-4-0520': 0.1 * RMB_QUOTA,
  'glm-4-air': 0.001 * RMB_QUOTA,
  'glm-4-airx': 0.01 * RMB_QUOTA,
  'glm-4-long': 0.001 * RMB_QUOTA,
  'glm-4-flash': 0,
  'glm-4v-plus': 0.01 * RMB_QUOTA,
  'qwen-turbo': 0.8572,
  'qwen-plus': 10,
  'text-embedding-v1': 0.05,
  'SparkDesk-v1.1': 1.2858,
  'SparkDesk-v2.1': 1.2858,
  'SparkDesk-v3.1': 1.2858,
  'SparkDesk-v3.5': 1.2858,
  'SparkDesk-v4.0': 1.2858,
  hunyuan: 7.143,
  'yi-34b-chat-0205': 0.18,
  'yi-34b-chat-200k': 0.864,
  'yi-vl-plus': 0.432,
  'yi-large': (20.0 / 1000) * RMB_QUOTA,
  'yi-medium': (2.5 / 1000) * RMB_QUOTA,
  'yi-vision': (6.0 / 1000) * RMB_QUOTA,
  'yi-medium-200k': (12.0 / 1000) * RMB_QUOTA,
  'yi-spark': (1.0 / 1000) * RMB_QUOTA,
  'yi-large-rag': (25.0 / 1000) * RMB_QUOTA,
  'yi-large-turbo': (12.0 / 1000) * RMB_QUOTA,
  'yi-large-preview': (20.0 / 1000) * RMB_QUOTA,
  'yi-large-rag-preview': (25.0 / 1000) * RMB_QUOTA,
  command: 0.5,
  'command-nightly': 0.5,
  'command-light': 0.5,
  'command-light-nightly': 0.5,
  'command-r': 0.25,
  'command-r-plus': 1.5,
  'command-r-08-2024': 0.075,
  'command-r-plus-08-2024': 1.25,
  'deepseek-chat': 0.27 / 2,
  'deepseek-coder': 0.27 / 2,
  'deepseek-reasoner': 0.55 / 2,
  'llama-3-sonar-small-32k-chat': (0.2 / 1000) * USD_QUOTA,
  'llama-3-sonar-small-32k-online': (0.2 / 1000) * USD_QUOTA,
  'llama-3-sonar-large-32k-chat': (1 / 1000) * USD_QUOTA,
  'llama-3-sonar-large-32k-online': (1 / 1000) * USD_QUOTA,
  'grok-3-beta': 1.5,
  'grok-3-mini-beta': 0.15,
  'grok-2': 1,
  'grok-2-vision': 1,
  'grok-beta': 2.5,
  'grok-vision-beta': 2.5,
  'grok-3-fast-beta': 2.5,
  'grok-3-mini-fast-beta': 0.3,
  'NousResearch/Hermes-4-405B-FP8': 0.8,
  'Qwen/Qwen3-235B-A22B-Thinking-2507': 0.6,
  'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8': 0.8,
  'Qwen/Qwen3-235B-A22B-Instruct-2507': 0.3,
  'zai-org/GLM-4.5-FP8': 0.8,
  'openai/gpt-oss-120b': 0.5,
  'deepseek-ai/DeepSeek-R1-0528': 0.8,
  'deepseek-ai/DeepSeek-R1': 0.8,
  'deepseek-ai/DeepSeek-V3-0324': 0.8,
  'deepseek-ai/DeepSeek-V3.1': 0.8,
};

/** Default fixed per-call model prices (`ModelPrice` in USD). */
export const DEFAULT_MODEL_PRICE: Readonly<Record<string, number>> = {
  suno_music: 0.1,
  suno_lyrics: 0.01,
  'dall-e-3': 0.04,
  'imagen-3.0-generate-002': 0.03,
  'black-forest-labs/flux-1.1-pro': 0.04,
  'gpt-4-gizmo-*': 0.1,
  mj_video: 0.8,
  mj_imagine: 0.1,
  mj_edits: 0.1,
  mj_variation: 0.1,
  mj_reroll: 0.1,
  mj_blend: 0.1,
  mj_modal: 0.1,
  mj_zoom: 0.1,
  mj_shorten: 0.1,
  mj_high_variation: 0.1,
  mj_low_variation: 0.1,
  mj_pan: 0.1,
  mj_inpaint: 0,
  mj_custom_zoom: 0,
  mj_describe: 0.05,
  mj_upscale: 0.05,
  swap_face: 0.05,
  mj_upload: 0.05,
  'sora-2': 0.3,
  'sora-2-pro': 0.5,
  'gpt-4o-mini-tts': 0.3,
  'veo-3.0-generate-001': 0.4,
  'veo-3.0-fast-generate-001': 0.15,
  'veo-3.1-generate-preview': 0.4,
  'veo-3.1-fast-generate-preview': 0.15,
};

/** Default completion token multipliers (`CompletionRatio`). */
export const DEFAULT_COMPLETION_RATIO: Readonly<Record<string, number>> = {
  'gpt-4-gizmo-*': 2,
  'gpt-4o-gizmo-*': 3,
  'gpt-4-all': 2,
  'gpt-image-1': 8,
};

/** Default prompt cache read multipliers (`CacheRatio`). */
export const DEFAULT_CACHE_RATIO: Readonly<Record<string, number>> = {
  'gemini-3-flash-preview': 0.1,
  'gemini-3-pro-preview': 0.1,
  'gemini-3.1-pro-preview': 0.1,
  'gpt-4': 0.5,
  o1: 0.5,
  'o1-2024-12-17': 0.5,
  'o1-preview-2024-09-12': 0.5,
  'o1-preview': 0.5,
  'o1-mini-2024-09-12': 0.5,
  'o1-mini': 0.5,
  'o3-mini': 0.5,
  'o3-mini-2025-01-31': 0.5,
  'gpt-4o-2024-11-20': 0.5,
  'gpt-4o-2024-08-06': 0.5,
  'gpt-4o': 0.5,
  'gpt-4o-mini-2024-07-18': 0.5,
  'gpt-4o-mini': 0.5,
  'gpt-4o-realtime-preview': 0.5,
  'gpt-4o-mini-realtime-preview': 0.5,
  'gpt-4.5-preview': 0.5,
  'gpt-4.5-preview-2025-02-27': 0.5,
  'gpt-4.1': 0.25,
  'gpt-4.1-mini': 0.25,
  'gpt-4.1-nano': 0.25,
  'gpt-5': 0.1,
  'gpt-5-2025-08-07': 0.1,
  'gpt-5-chat-latest': 0.1,
  'gpt-5-mini': 0.1,
  'gpt-5-mini-2025-08-07': 0.1,
  'gpt-5-nano': 0.1,
  'gpt-5-nano-2025-08-07': 0.1,
  'deepseek-chat': 0.25,
  'deepseek-reasoner': 0.25,
  'deepseek-coder': 0.25,
  'claude-3-sonnet-20240229': 0.1,
  'claude-3-opus-20240229': 0.1,
  'claude-3-haiku-20240307': 0.1,
  'claude-3-5-haiku-20241022': 0.1,
  'claude-haiku-4-5-20251001': 0.1,
  'claude-3-5-sonnet-20240620': 0.1,
  'claude-3-5-sonnet-20241022': 0.1,
  'claude-3-7-sonnet-20250219': 0.1,
  'claude-3-7-sonnet-20250219-thinking': 0.1,
  'claude-sonnet-4-20250514': 0.1,
  'claude-sonnet-4-20250514-thinking': 0.1,
  'claude-opus-4-20250514': 0.1,
  'claude-opus-4-20250514-thinking': 0.1,
  'claude-opus-4-1-20250805': 0.1,
  'claude-opus-4-1-20250805-thinking': 0.1,
  'claude-sonnet-4-5-20250929': 0.1,
  'claude-sonnet-4-5-20250929-thinking': 0.1,
  'claude-opus-4-5-20251101': 0.1,
  'claude-opus-4-5-20251101-thinking': 0.1,
  'claude-opus-4-6': 0.1,
  'claude-opus-4-6-thinking': 0.1,
  'claude-opus-4-6-max': 0.1,
  'claude-opus-4-6-high': 0.1,
  'claude-opus-4-6-medium': 0.1,
  'claude-opus-4-6-low': 0.1,
  'claude-opus-4-7': 0.1,
  'claude-opus-4-7-thinking': 0.1,
  'claude-opus-4-7-max': 0.1,
  'claude-opus-4-7-xhigh': 0.1,
  'claude-opus-4-7-high': 0.1,
  'claude-opus-4-7-medium': 0.1,
  'claude-opus-4-7-low': 0.1,
  'claude-opus-4-8': 0.1,
  'claude-opus-4-8-thinking': 0.1,
  'claude-opus-4-8-max': 0.1,
  'claude-opus-4-8-xhigh': 0.1,
  'claude-opus-4-8-high': 0.1,
  'claude-opus-4-8-medium': 0.1,
  'claude-opus-4-8-low': 0.1,
};

/** Default prompt cache creation multipliers (`CreateCacheRatio`). */
export const DEFAULT_CREATE_CACHE_RATIO: Readonly<Record<string, number>> = {
  'gpt-5.6-sol': 1.25,
  'gpt-5.6-terra': 1.25,
  'gpt-5.6-luna': 1.25,
  'claude-3-sonnet-20240229': 1.25,
  'claude-3-opus-20240229': 1.25,
  'claude-3-haiku-20240307': 1.25,
  'claude-3-5-haiku-20241022': 1.25,
  'claude-haiku-4-5-20251001': 1.25,
  'claude-3-5-sonnet-20240620': 1.25,
  'claude-3-5-sonnet-20241022': 1.25,
  'claude-3-7-sonnet-20250219': 1.25,
  'claude-3-7-sonnet-20250219-thinking': 1.25,
  'claude-sonnet-4-20250514': 1.25,
  'claude-sonnet-4-20250514-thinking': 1.25,
  'claude-opus-4-20250514': 1.25,
  'claude-opus-4-20250514-thinking': 1.25,
  'claude-opus-4-1-20250805': 1.25,
  'claude-opus-4-1-20250805-thinking': 1.25,
  'claude-sonnet-4-5-20250929': 1.25,
  'claude-sonnet-4-5-20250929-thinking': 1.25,
  'claude-opus-4-5-20251101': 1.25,
  'claude-opus-4-5-20251101-thinking': 1.25,
  'claude-opus-4-6': 1.25,
  'claude-opus-4-6-thinking': 1.25,
  'claude-opus-4-6-max': 1.25,
  'claude-opus-4-6-high': 1.25,
  'claude-opus-4-6-medium': 1.25,
  'claude-opus-4-6-low': 1.25,
  'claude-opus-4-7': 1.25,
  'claude-opus-4-7-thinking': 1.25,
  'claude-opus-4-7-max': 1.25,
  'claude-opus-4-7-xhigh': 1.25,
  'claude-opus-4-7-high': 1.25,
  'claude-opus-4-7-medium': 1.25,
  'claude-opus-4-7-low': 1.25,
  'claude-opus-4-8': 1.25,
  'claude-opus-4-8-thinking': 1.25,
  'claude-opus-4-8-max': 1.25,
  'claude-opus-4-8-xhigh': 1.25,
  'claude-opus-4-8-high': 1.25,
  'claude-opus-4-8-medium': 1.25,
  'claude-opus-4-8-low': 1.25,
};

/** Default image token multipliers (`ImageRatio`). */
export const DEFAULT_IMAGE_RATIO: Readonly<Record<string, number>> = {
  'gpt-image-1': 2,
};

/** Default audio input token multipliers (`AudioRatio`). */
export const DEFAULT_AUDIO_RATIO: Readonly<Record<string, number>> = {
  'gpt-4o-audio-preview': 16,
  'gpt-4o-mini-audio-preview': 66.67,
  'gpt-4o-realtime-preview': 8,
  'gpt-4o-mini-realtime-preview': 16.67,
  'gpt-4o-mini-tts': 25,
};

/** Default audio output token multipliers (`AudioCompletionRatio`). */
export const DEFAULT_AUDIO_COMPLETION_RATIO: Readonly<Record<string, number>> =
  {
    'gpt-4o-realtime': 2,
    'gpt-4o-mini-realtime': 2,
    'gpt-4o-mini-tts': 1,
    'tts-1': 0,
    'tts-1-hd': 0,
    'tts-1-1106': 0,
    'tts-1-hd-1106': 0,
  };

const DEEPSEEK_PEAK_EXPR =
  'weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5 && ((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18))';

/** Built-in default tiered billing expressions (`builtinBillingExpr`). */
export const BUILTIN_BILLING_EXPR: Readonly<Record<string, string>> = {
  'gpt-image-2':
    'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
  'gpt-image-2.5-sunburst':
    'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
  'gpt-image-2.5-flare':
    'tier("standard", p * 5 + cr * 1.25 + img * 8 + img_cr * 2 + c * 30)',
  'gpt-6-astra':
    'len <= 272000 ? tier("standard", p * 10 + c * 50 + cr * 1 + cc * 12.5 + cc12h * 25) : tier("long_context", p * 20 + c * 75 + cr * 2 + cc * 25 + cc12h * 50)',
  'deepseek-flash': `${DEEPSEEK_PEAK_EXPR} ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)`,
  'deepseek-v4-flash': `${DEEPSEEK_PEAK_EXPR} ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)`,
  'deepseek-v4-flash-vision-exp': `${DEEPSEEK_PEAK_EXPR} ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)`,
  'deepseek-v4-pro': `${DEEPSEEK_PEAK_EXPR} ? tier("peak", p * 1.32 + cr * 0.044 + c * 3.96) : tier("off_peak", p * 0.66 + cr * 0.022 + c * 1.98)`,
  'deepseek-search': 'tier("request", fixed(0.00075))',
  'deepseek-fetch': 'tier("request", fixed(0.00075))',
};

/**
 * Strips `@key:value` model modifiers and legacy thinking/effort suffixes (`-thinking`, `-high`, `-medium`, `-low`, `-minimal`, `-none`, `-nothinking`),
 * matching `new-api/setting/reasoning/suffix.go:BaseModelName`.
 */
export function baseModelName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return '';
  }
  const withoutModifiers = parseModelModifiers(trimmed).base;

  // Preserve explicit family names whose `-thinking` or `-max` is part of the canonical model ID.
  if (
    withoutModifiers === 'kimi-k2-thinking' ||
    withoutModifiers === 'moonshotai/kimi-k2-thinking' ||
    withoutModifiers.endsWith('-codex-max') ||
    withoutModifiers === 'qwen-max' ||
    withoutModifiers === 'qwen3-max' ||
    withoutModifiers === 'qwen-image-edit-max' ||
    withoutModifiers === 'stable-diffusion-3-medium' ||
    withoutModifiers === 'yi-medium'
  ) {
    return withoutModifiers;
  }
  // Gemini `-thinking-<budget>` is handled by `formatMatchingModelName` -> `gemini-2.5-*-thinking-*`.
  if (
    withoutModifiers.startsWith('gemini-') &&
    /-thinking-\d+$/.test(withoutModifiers)
  ) {
    return withoutModifiers;
  }

  const claudeParsed = parseClaudeModelSuffix(withoutModifiers, true);
  if (claudeParsed.found) {
    return claudeParsed.base;
  }
  const geminiParsed = parseGeminiModelSuffix(withoutModifiers, true);
  if (geminiParsed.found) {
    return geminiParsed.base;
  }
  const oaiParsed = parseOpenAIReasoningEffortFromModelSuffix(
    withoutModifiers,
    (m) => m.endsWith('-codex-max'),
  );
  if (oaiParsed.effort !== '') {
    return oaiParsed.baseModel;
  }
  const dsParsed = parseDeepSeekV4ThinkingSuffix(withoutModifiers);
  if (dsParsed.found) {
    return dsParsed.baseModel;
  }
  if (withoutModifiers.endsWith('-nothinking')) {
    return withoutModifiers.slice(0, -'-nothinking'.length);
  }
  if (withoutModifiers.endsWith('-thinking')) {
    return withoutModifiers.slice(0, -'-thinking'.length);
  }
  return withoutModifiers;
}

/** Rewrites Gemini thinking-budget and GPT-4 gizmo model names to wildcard patterns. */
export function formatMatchingModelName(rawName: string): string {
  let name = rawName;
  if (name.startsWith('gemini-2.5-flash-lite') && name.includes('-thinking-')) {
    name = 'gemini-2.5-flash-lite-thinking-*';
  } else if (
    name.startsWith('gemini-2.5-flash') &&
    name.includes('-thinking-')
  ) {
    name = 'gemini-2.5-flash-thinking-*';
  } else if (name.startsWith('gemini-2.5-pro') && name.includes('-thinking-')) {
    name = 'gemini-2.5-pro-thinking-*';
  }

  if (name.startsWith('gpt-4-gizmo')) {
    name = 'gpt-4-gizmo-*';
  }
  if (name.startsWith('gpt-4o-gizmo')) {
    name = 'gpt-4o-gizmo-*';
  }
  return name;
}

/**
 * Normalizes a requested model name for channel-ability and token-limit fallback matching
 * (`FormatMatchingModelName(BaseModelName(name))`).
 */
export function routingMatchModelName(rawName: string): string {
  return formatMatchingModelName(baseModelName(rawName));
}

function getHardcodedCompletionRatio(name: string): {
  ratio: number;
  locked: boolean;
} {
  if (name.endsWith('-all') || name.endsWith('-gizmo-*')) {
    return {ratio: 2, locked: false};
  }

  if (name.startsWith('gpt-')) {
    if (name.startsWith('gpt-4o')) {
      if (name === 'gpt-4o-2024-05-13') {
        return {ratio: 3, locked: true};
      }
      if (name.startsWith('gpt-4o-mini-tts')) {
        return {ratio: 20, locked: false};
      }
      return {ratio: 4, locked: false};
    }
    if (name.startsWith('gpt-5')) {
      if (!name.includes('.')) {
        return {ratio: 8, locked: true};
      }
      if (name.startsWith('gpt-5.4')) {
        if (name.startsWith('gpt-5.4-nano')) {
          return {ratio: 6.25, locked: true};
        }
        return {ratio: 6, locked: true};
      }
      return {ratio: 6, locked: false};
    }
    if (name.startsWith('gpt-4.5-preview')) {
      return {ratio: 2, locked: true};
    }
    if (
      name.startsWith('gpt-4-turbo') ||
      name.endsWith('gpt-4-1106') ||
      name.endsWith('gpt-4-1105')
    ) {
      return {ratio: 3, locked: true};
    }
    if (name.startsWith('gpt-3.5')) {
      if (name === 'gpt-3.5-turbo' || name.endsWith('0125')) {
        return {ratio: 3, locked: true};
      }
      if (name.endsWith('1106')) {
        return {ratio: 2, locked: true};
      }
      return {ratio: 4.0 / 3.0, locked: true};
    }
    return {ratio: 2, locked: false};
  }

  if (name.startsWith('o1') || name.startsWith('o3')) {
    return {ratio: 4, locked: true};
  }
  if (name === 'chatgpt-4o-latest') {
    return {ratio: 3, locked: true};
  }
  if (
    name.includes('claude-3') ||
    name.includes('claude-sonnet-4') ||
    name.includes('claude-opus-4') ||
    name.includes('claude-haiku-4')
  ) {
    return {ratio: 5, locked: true};
  }
  if (name.startsWith('mistral-')) {
    return {ratio: 3, locked: true};
  }
  if (name.startsWith('gemini-')) {
    if (name.startsWith('gemini-1.5') || name.startsWith('gemini-2.0')) {
      return {ratio: 4, locked: true};
    }
    if (name.startsWith('gemini-2.5-pro')) {
      return {ratio: 8, locked: false};
    }
    if (name.startsWith('gemini-2.5-flash')) {
      if (name.startsWith('gemini-2.5-flash-preview')) {
        return {ratio: 3.5 / 0.15, locked: false};
      }
      if (name.startsWith('gemini-2.5-flash-lite')) {
        return {ratio: 4, locked: false};
      }
      return {ratio: 2.5 / 0.3, locked: false};
    }
    if (name.startsWith('gemini-robotics-er-1.5')) {
      return {ratio: 2.5 / 0.3, locked: false};
    }
    if (name.startsWith('gemini-3-pro')) {
      if (name.startsWith('gemini-3-pro-image')) {
        return {ratio: 60, locked: false};
      }
      return {ratio: 6, locked: false};
    }
    return {ratio: 4, locked: false};
  }
  if (name.startsWith('command')) {
    switch (name) {
      case 'command-r':
        return {ratio: 3, locked: true};
      case 'command-r-plus':
        return {ratio: 5, locked: true};
      case 'command-r-08-2024':
      case 'command-r-plus-08-2024':
        return {ratio: 4, locked: true};
      default:
        return {ratio: 4, locked: false};
    }
  }
  if (
    name.startsWith('ERNIE-Speed-') ||
    name.startsWith('ERNIE-Lite-') ||
    name.startsWith('ERNIE-Character') ||
    name.startsWith('ERNIE-Functions')
  ) {
    return {ratio: 2, locked: true};
  }
  switch (name) {
    case 'llama2-70b-4096':
      return {ratio: 0.8 / 0.64, locked: true};
    case 'llama3-8b-8192':
      return {ratio: 2, locked: true};
    case 'llama3-70b-8192':
      return {ratio: 0.79 / 0.59, locked: true};
    default:
      return {ratio: 1, locked: false};
  }
}

/** Resolves a model's effective completion ratio and whether official family locking applies. */
export function resolveCompletionRatioInfo(
  rawName: string,
  configured: number | undefined,
): CompletionRatioMetaEntry {
  const name = formatMatchingModelName(rawName);
  if (name.includes('/') && configured !== undefined) {
    return {ratio: configured, locked: false};
  }
  const hardcoded = getHardcodedCompletionRatio(name);
  if (hardcoded.locked) {
    return {ratio: hardcoded.ratio, locked: true};
  }
  if (configured !== undefined) {
    return {ratio: configured, locked: false};
  }
  return {ratio: hardcoded.ratio, locked: false};
}
