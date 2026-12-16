import {
  parseClaudeModelSuffix,
  parseDeepSeekV4ThinkingSuffix,
  parseGeminiModelSuffix,
  parseModelModifiers,
  parseOpenAIReasoningEffortFromModelSuffix,
} from '@openrouter/relaykit';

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

/** USD per million tokens. Each field is an independent price. */
export const TOKEN_PRICE_KEYS = [
  'InputPrice',
  'OutputPrice',
  'CachedInputPrice',
  'CacheWritePrice',
  'CacheWrite1hPrice',
  'CacheWrite12hPrice',
  'ImageInputPrice',
  'AudioInputPrice',
  'AudioOutputPrice',
] as const;
export type TokenPriceKey = (typeof TOKEN_PRICE_KEYS)[number];
export type TokenPrices = Partial<Record<TokenPriceKey, number>>;

const TOKEN_PRICES: Readonly<Record<string, TokenPrices>> = {
  'gpt-4o-gizmo-*': {InputPrice: 5, OutputPrice: 15},
  'gpt-4-all': {InputPrice: 30, OutputPrice: 60},
  'gpt-4o-all': {InputPrice: 30, OutputPrice: 60},
  'gpt-4': {InputPrice: 30, OutputPrice: 60, CachedInputPrice: 15},
  'gpt-4-0613': {InputPrice: 30, OutputPrice: 60},
  'gpt-4-32k': {InputPrice: 60, OutputPrice: 120},
  'gpt-4-32k-0613': {InputPrice: 60, OutputPrice: 120},
  'gpt-4-1106-preview': {InputPrice: 10, OutputPrice: 20},
  'gpt-4-0125-preview': {InputPrice: 10, OutputPrice: 20},
  'gpt-4-turbo-preview': {InputPrice: 10, OutputPrice: 30},
  'gpt-4-vision-preview': {InputPrice: 10, OutputPrice: 20},
  'gpt-4-1106-vision-preview': {InputPrice: 10, OutputPrice: 20},
  'chatgpt-4o-latest': {InputPrice: 5, OutputPrice: 15},
  'gpt-4o': {InputPrice: 2.5, OutputPrice: 10, CachedInputPrice: 1.25},
  'gpt-4o-audio-preview': {
    InputPrice: 2.5,
    OutputPrice: 10,
    AudioInputPrice: 40,
    AudioOutputPrice: 40,
  },
  'gpt-4o-audio-preview-2024-10-01': {InputPrice: 2.5, OutputPrice: 10},
  'gpt-4o-2024-05-13': {InputPrice: 5, OutputPrice: 15},
  'gpt-4o-2024-08-06': {
    InputPrice: 2.5,
    OutputPrice: 10,
    CachedInputPrice: 1.25,
  },
  'gpt-4o-2024-11-20': {
    InputPrice: 2.5,
    OutputPrice: 10,
    CachedInputPrice: 1.25,
  },
  'gpt-4o-realtime-preview': {
    InputPrice: 5,
    OutputPrice: 20,
    CachedInputPrice: 2.5,
    AudioInputPrice: 40,
    AudioOutputPrice: 40,
  },
  'gpt-4o-realtime-preview-2024-10-01': {InputPrice: 5, OutputPrice: 20},
  'gpt-4o-realtime-preview-2024-12-17': {InputPrice: 5, OutputPrice: 20},
  'gpt-4o-mini-realtime-preview': {
    InputPrice: 0.6,
    OutputPrice: 2.4,
    CachedInputPrice: 0.3,
    AudioInputPrice: 10.002,
    AudioOutputPrice: 10.002,
  },
  'gpt-4o-mini-realtime-preview-2024-12-17': {
    InputPrice: 0.6,
    OutputPrice: 2.4,
  },
  'gpt-4.1': {InputPrice: 2, OutputPrice: 4, CachedInputPrice: 0.5},
  'gpt-4.1-2025-04-14': {InputPrice: 2, OutputPrice: 4},
  'gpt-4.1-mini': {InputPrice: 0.4, OutputPrice: 0.8, CachedInputPrice: 0.1},
  'gpt-4.1-mini-2025-04-14': {InputPrice: 0.4, OutputPrice: 0.8},
  'gpt-4.1-nano': {InputPrice: 0.1, OutputPrice: 0.2, CachedInputPrice: 0.025},
  'gpt-4.1-nano-2025-04-14': {InputPrice: 0.1, OutputPrice: 0.2},
  'gpt-image-1': {InputPrice: 5, OutputPrice: 40, ImageInputPrice: 10},
  o1: {InputPrice: 15, OutputPrice: 60, CachedInputPrice: 7.5},
  'o1-2024-12-17': {InputPrice: 15, OutputPrice: 60, CachedInputPrice: 7.5},
  'o1-preview': {InputPrice: 15, OutputPrice: 60, CachedInputPrice: 7.5},
  'o1-preview-2024-09-12': {
    InputPrice: 15,
    OutputPrice: 60,
    CachedInputPrice: 7.5,
  },
  'o1-mini': {InputPrice: 1.1, OutputPrice: 4.4, CachedInputPrice: 0.55},
  'o1-mini-2024-09-12': {
    InputPrice: 1.1,
    OutputPrice: 4.4,
    CachedInputPrice: 0.55,
  },
  'o1-pro': {InputPrice: 150, OutputPrice: 600},
  'o1-pro-2025-03-19': {InputPrice: 150, OutputPrice: 600},
  'o3-mini': {InputPrice: 1.1, OutputPrice: 4.4, CachedInputPrice: 0.55},
  'o3-mini-2025-01-31': {
    InputPrice: 1.1,
    OutputPrice: 4.4,
    CachedInputPrice: 0.55,
  },
  'o3-mini-high': {InputPrice: 1.1, OutputPrice: 4.4},
  'o3-mini-2025-01-31-high': {InputPrice: 1.1, OutputPrice: 4.4},
  'o3-mini-low': {InputPrice: 1.1, OutputPrice: 4.4},
  'o3-mini-2025-01-31-low': {InputPrice: 1.1, OutputPrice: 4.4},
  'o3-mini-medium': {InputPrice: 1.1, OutputPrice: 4.4},
  'o3-mini-2025-01-31-medium': {InputPrice: 1.1, OutputPrice: 4.4},
  o3: {InputPrice: 2, OutputPrice: 8},
  'o3-2025-04-16': {InputPrice: 2, OutputPrice: 8},
  'o3-pro': {InputPrice: 20, OutputPrice: 80},
  'o3-pro-2025-06-10': {InputPrice: 20, OutputPrice: 80},
  'o3-deep-research': {InputPrice: 10, OutputPrice: 40},
  'o3-deep-research-2025-06-26': {InputPrice: 10, OutputPrice: 40},
  'o4-mini': {InputPrice: 1.1, OutputPrice: 1.1},
  'o4-mini-2025-04-16': {InputPrice: 1.1, OutputPrice: 1.1},
  'o4-mini-deep-research': {InputPrice: 2, OutputPrice: 2},
  'o4-mini-deep-research-2025-06-26': {InputPrice: 2, OutputPrice: 2},
  'gpt-4o-mini': {InputPrice: 0.15, OutputPrice: 0.6, CachedInputPrice: 0.075},
  'gpt-4o-mini-2024-07-18': {
    InputPrice: 0.15,
    OutputPrice: 0.6,
    CachedInputPrice: 0.075,
  },
  'gpt-4-turbo': {InputPrice: 10, OutputPrice: 30},
  'gpt-4-turbo-2024-04-09': {InputPrice: 10, OutputPrice: 30},
  'gpt-4.5-preview': {InputPrice: 75, OutputPrice: 150, CachedInputPrice: 37.5},
  'gpt-4.5-preview-2025-02-27': {
    InputPrice: 75,
    OutputPrice: 150,
    CachedInputPrice: 37.5,
  },
  'gpt-5': {InputPrice: 1.25, OutputPrice: 10, CachedInputPrice: 0.125},
  'gpt-5-2025-08-07': {
    InputPrice: 1.25,
    OutputPrice: 10,
    CachedInputPrice: 0.125,
  },
  'gpt-5-chat-latest': {
    InputPrice: 1.25,
    OutputPrice: 10,
    CachedInputPrice: 0.125,
  },
  'gpt-5-mini': {InputPrice: 0.25, OutputPrice: 2, CachedInputPrice: 0.025},
  'gpt-5-mini-2025-08-07': {
    InputPrice: 0.25,
    OutputPrice: 2,
    CachedInputPrice: 0.025,
  },
  'gpt-5-nano': {InputPrice: 0.05, OutputPrice: 0.4, CachedInputPrice: 0.005},
  'gpt-5-nano-2025-08-07': {
    InputPrice: 0.05,
    OutputPrice: 0.4,
    CachedInputPrice: 0.005,
  },
  'gpt-5.5': {InputPrice: 5, OutputPrice: 30},
  'gpt-5.6-sol': {
    InputPrice: 5,
    OutputPrice: 30,
    CacheWritePrice: 6.25,
    CacheWrite12hPrice: 12.5,
  },
  'gpt-5.6-terra': {
    InputPrice: 2.5,
    OutputPrice: 15,
    CacheWritePrice: 3.125,
    CacheWrite12hPrice: 6.25,
  },
  'gpt-5.6-luna': {
    InputPrice: 1,
    OutputPrice: 6,
    CacheWritePrice: 1.25,
    CacheWrite12hPrice: 2.5,
  },
  'gpt-3.5-turbo': {InputPrice: 0.5, OutputPrice: 1.5},
  'gpt-3.5-turbo-0613': {InputPrice: 1.5, OutputPrice: 2},
  'gpt-3.5-turbo-16k': {InputPrice: 3, OutputPrice: 4},
  'gpt-3.5-turbo-16k-0613': {InputPrice: 3, OutputPrice: 4},
  'gpt-3.5-turbo-instruct': {InputPrice: 1.5, OutputPrice: 2},
  'gpt-3.5-turbo-1106': {InputPrice: 1, OutputPrice: 2},
  'gpt-3.5-turbo-0125': {InputPrice: 0.5, OutputPrice: 1.5},
  'text-ada-001': {InputPrice: 0.4, OutputPrice: 0.4},
  'text-babbage-001': {InputPrice: 0.5, OutputPrice: 0.5},
  'text-curie-001': {InputPrice: 2, OutputPrice: 2},
  'text-davinci-edit-001': {InputPrice: 20, OutputPrice: 20},
  'code-davinci-edit-001': {InputPrice: 20, OutputPrice: 20},
  'whisper-1': {InputPrice: 30, OutputPrice: 30},
  'tts-1': {InputPrice: 15, OutputPrice: 15, AudioOutputPrice: 0},
  'tts-1-1106': {InputPrice: 15, OutputPrice: 15, AudioOutputPrice: 0},
  'tts-1-hd': {InputPrice: 30, OutputPrice: 30, AudioOutputPrice: 0},
  'tts-1-hd-1106': {InputPrice: 30, OutputPrice: 30, AudioOutputPrice: 0},
  davinci: {InputPrice: 20, OutputPrice: 20},
  curie: {InputPrice: 20, OutputPrice: 20},
  'text-embedding-3-small': {InputPrice: 0.02, OutputPrice: 0.02},
  'text-embedding-3-large': {InputPrice: 0.13, OutputPrice: 0.13},
  'text-embedding-ada-002': {InputPrice: 0.1, OutputPrice: 0.1},
  'text-search-ada-doc-001': {InputPrice: 20, OutputPrice: 20},
  'text-moderation-stable': {InputPrice: 0.2, OutputPrice: 0.2},
  'text-moderation-latest': {InputPrice: 0.2, OutputPrice: 0.2},
  'claude-3-haiku-20240307': {
    InputPrice: 0.25,
    OutputPrice: 1.25,
    CachedInputPrice: 0.025,
    CacheWritePrice: 0.3125,
    CacheWrite1hPrice: 0.5,
  },
  'claude-3-5-haiku-20241022': {
    InputPrice: 1,
    OutputPrice: 5,
    CachedInputPrice: 0.1,
    CacheWritePrice: 1.25,
    CacheWrite1hPrice: 2,
  },
  'claude-haiku-4-5-20251001': {
    InputPrice: 1,
    OutputPrice: 5,
    CachedInputPrice: 0.1,
    CacheWritePrice: 1.25,
    CacheWrite1hPrice: 2,
  },
  'claude-3-sonnet-20240229': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-3-5-sonnet-20240620': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-3-5-sonnet-20241022': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-3-7-sonnet-20250219': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-3-7-sonnet-20250219-thinking': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-sonnet-4-20250514': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-sonnet-4-5-20250929': {
    InputPrice: 3,
    OutputPrice: 15,
    CachedInputPrice: 0.3,
    CacheWritePrice: 3.75,
    CacheWrite1hPrice: 6,
  },
  'claude-opus-4-5-20251101': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-6': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-6-max': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-6-high': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-6-medium': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-6-low': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-7': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-7-max': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-7-xhigh': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-7-high': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-7-medium': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-7-low': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-8': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-8-max': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-8-xhigh': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-8-high': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-8-medium': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-opus-4-8-low': {
    InputPrice: 5,
    OutputPrice: 25,
    CachedInputPrice: 0.5,
    CacheWritePrice: 6.25,
    CacheWrite1hPrice: 10,
  },
  'claude-3-opus-20240229': {
    InputPrice: 15,
    OutputPrice: 75,
    CachedInputPrice: 1.5,
    CacheWritePrice: 18.75,
    CacheWrite1hPrice: 30,
  },
  'claude-opus-4-20250514': {
    InputPrice: 15,
    OutputPrice: 75,
    CachedInputPrice: 1.5,
    CacheWritePrice: 18.75,
    CacheWrite1hPrice: 30,
  },
  'claude-opus-4-1-20250805': {
    InputPrice: 15,
    OutputPrice: 75,
    CachedInputPrice: 1.5,
    CacheWritePrice: 18.75,
    CacheWrite1hPrice: 30,
  },
  'ERNIE-4.0-8K': {InputPrice: 16.4383561643836, OutputPrice: 16.4383561643836},
  'ERNIE-3.5-8K': {InputPrice: 1.64383561643836, OutputPrice: 1.64383561643836},
  'ERNIE-3.5-8K-0205': {
    InputPrice: 3.28767123287671,
    OutputPrice: 3.28767123287671,
  },
  'ERNIE-3.5-8K-1222': {
    InputPrice: 1.64383561643836,
    OutputPrice: 1.64383561643836,
  },
  'ERNIE-Bot-8K': {InputPrice: 3.28767123287671, OutputPrice: 3.28767123287671},
  'ERNIE-3.5-4K-0205': {
    InputPrice: 1.64383561643836,
    OutputPrice: 1.64383561643836,
  },
  'ERNIE-Speed-8K': {
    InputPrice: 0.547945205479452,
    OutputPrice: 1.0958904109589,
  },
  'ERNIE-Speed-128K': {
    InputPrice: 0.547945205479452,
    OutputPrice: 1.0958904109589,
  },
  'ERNIE-Lite-8K-0922': {
    InputPrice: 1.0958904109589,
    OutputPrice: 2.19178082191781,
  },
  'ERNIE-Lite-8K-0308': {
    InputPrice: 0.410958904109589,
    OutputPrice: 0.821917808219178,
  },
  'ERNIE-Tiny-8K': {
    InputPrice: 0.136986301369863,
    OutputPrice: 0.136986301369863,
  },
  'BLOOMZ-7B': {InputPrice: 0.547945205479452, OutputPrice: 0.547945205479452},
  'Embedding-V1': {
    InputPrice: 0.273972602739726,
    OutputPrice: 0.273972602739726,
  },
  'bge-large-zh': {
    InputPrice: 0.273972602739726,
    OutputPrice: 0.273972602739726,
  },
  'bge-large-en': {
    InputPrice: 0.273972602739726,
    OutputPrice: 0.273972602739726,
  },
  'tao-8k': {InputPrice: 0.273972602739726, OutputPrice: 0.273972602739726},
  'PaLM-2': {InputPrice: 2, OutputPrice: 2},
  'gemini-1.5-pro-latest': {InputPrice: 2.5, OutputPrice: 10},
  'gemini-1.5-flash-latest': {InputPrice: 0.15, OutputPrice: 0.6},
  'gemini-2.0-flash': {AudioInputPrice: 0.7, InputPrice: 0.1, OutputPrice: 0.4},
  'gemini-2.5-pro-exp-03-25': {InputPrice: 1.25, OutputPrice: 10},
  'gemini-2.5-pro-preview-03-25': {InputPrice: 1.25, OutputPrice: 10},
  'gemini-2.5-pro': {InputPrice: 1.25, OutputPrice: 10},
  'gemini-2.5-flash-preview-04-17': {
    AudioInputPrice: 1,
    InputPrice: 0.15,
    OutputPrice: 3.5,
  },
  'gemini-2.5-flash-preview-04-17-thinking': {
    AudioInputPrice: 1,
    InputPrice: 0.15,
    OutputPrice: 3.5,
  },
  'gemini-2.5-flash-preview-05-20': {
    AudioInputPrice: 1,
    InputPrice: 0.15,
    OutputPrice: 3.5,
  },
  'gemini-2.5-flash-preview-05-20-thinking': {
    AudioInputPrice: 1,
    InputPrice: 0.15,
    OutputPrice: 3.5,
  },
  'gemini-2.5-flash-thinking-*': {
    AudioInputPrice: 1,
    InputPrice: 0.15,
    OutputPrice: 1.25,
  },
  'gemini-2.5-pro-thinking-*': {InputPrice: 1.25, OutputPrice: 10},
  'gemini-2.5-flash-lite-preview-thinking-*': {
    AudioInputPrice: 1,
    InputPrice: 0.1,
    OutputPrice: 0.4,
  },
  'gemini-2.5-flash-lite-preview-06-17': {
    AudioInputPrice: 1,
    InputPrice: 0.1,
    OutputPrice: 0.4,
  },
  'gemini-2.5-flash': {AudioInputPrice: 1, InputPrice: 0.3, OutputPrice: 2.5},
  'gemini-robotics-er-1.5-preview': {
    AudioInputPrice: 1,
    InputPrice: 0.3,
    OutputPrice: 2.5,
  },
  'gemini-embedding-001': {InputPrice: 0.15, OutputPrice: 0.6},
  'text-embedding-004': {InputPrice: 0.002, OutputPrice: 0.002},
  chatglm_turbo: {InputPrice: 0.7144, OutputPrice: 0.7144},
  chatglm_pro: {InputPrice: 1.4286, OutputPrice: 1.4286},
  chatglm_std: {InputPrice: 0.7144, OutputPrice: 0.7144},
  chatglm_lite: {InputPrice: 0.2858, OutputPrice: 0.2858},
  'glm-4': {InputPrice: 14.286, OutputPrice: 14.286},
  'glm-4v': {InputPrice: 6.84931506849315, OutputPrice: 6.84931506849315},
  'glm-4-alltools': {
    InputPrice: 13.6986301369863,
    OutputPrice: 13.6986301369863,
  },
  'glm-3-turbo': {InputPrice: 0.7144, OutputPrice: 0.7144},
  'glm-4-plus': {InputPrice: 6.84931506849315, OutputPrice: 6.84931506849315},
  'glm-4-0520': {InputPrice: 13.6986301369863, OutputPrice: 13.6986301369863},
  'glm-4-air': {InputPrice: 0.136986301369863, OutputPrice: 0.136986301369863},
  'glm-4-airx': {InputPrice: 1.36986301369863, OutputPrice: 1.36986301369863},
  'glm-4-long': {InputPrice: 0.136986301369863, OutputPrice: 0.136986301369863},
  'glm-4-flash': {InputPrice: 0, OutputPrice: 0},
  'glm-4v-plus': {InputPrice: 1.36986301369863, OutputPrice: 1.36986301369863},
  'qwen-turbo': {InputPrice: 1.7144, OutputPrice: 1.7144},
  'qwen-plus': {InputPrice: 20, OutputPrice: 20},
  'text-embedding-v1': {InputPrice: 0.1, OutputPrice: 0.1},
  'SparkDesk-v1.1': {InputPrice: 2.5716, OutputPrice: 2.5716},
  'SparkDesk-v2.1': {InputPrice: 2.5716, OutputPrice: 2.5716},
  'SparkDesk-v3.1': {InputPrice: 2.5716, OutputPrice: 2.5716},
  'SparkDesk-v3.5': {InputPrice: 2.5716, OutputPrice: 2.5716},
  'SparkDesk-v4.0': {InputPrice: 2.5716, OutputPrice: 2.5716},
  hunyuan: {InputPrice: 14.286, OutputPrice: 14.286},
  'yi-34b-chat-0205': {InputPrice: 0.36, OutputPrice: 0.36},
  'yi-34b-chat-200k': {InputPrice: 1.728, OutputPrice: 1.728},
  'yi-vl-plus': {InputPrice: 0.864, OutputPrice: 0.864},
  'yi-large': {InputPrice: 2.73972602739726, OutputPrice: 2.73972602739726},
  'yi-medium': {InputPrice: 0.342465753424658, OutputPrice: 0.342465753424658},
  'yi-vision': {InputPrice: 0.821917808219178, OutputPrice: 0.821917808219178},
  'yi-medium-200k': {
    InputPrice: 1.64383561643836,
    OutputPrice: 1.64383561643836,
  },
  'yi-spark': {InputPrice: 0.136986301369863, OutputPrice: 0.136986301369863},
  'yi-large-rag': {InputPrice: 3.42465753424658, OutputPrice: 3.42465753424658},
  'yi-large-turbo': {
    InputPrice: 1.64383561643836,
    OutputPrice: 1.64383561643836,
  },
  'yi-large-preview': {
    InputPrice: 2.73972602739726,
    OutputPrice: 2.73972602739726,
  },
  'yi-large-rag-preview': {
    InputPrice: 3.42465753424658,
    OutputPrice: 3.42465753424658,
  },
  command: {InputPrice: 1, OutputPrice: 4},
  'command-nightly': {InputPrice: 1, OutputPrice: 4},
  'command-light': {InputPrice: 1, OutputPrice: 4},
  'command-light-nightly': {InputPrice: 1, OutputPrice: 4},
  'command-r': {InputPrice: 0.5, OutputPrice: 1.5},
  'command-r-plus': {InputPrice: 3, OutputPrice: 15},
  'command-r-08-2024': {InputPrice: 0.15, OutputPrice: 0.6},
  'command-r-plus-08-2024': {InputPrice: 2.5, OutputPrice: 10},
  'deepseek-chat': {
    InputPrice: 0.27,
    OutputPrice: 0.27,
    CachedInputPrice: 0.0675,
  },
  'deepseek-coder': {
    InputPrice: 0.27,
    OutputPrice: 0.27,
    CachedInputPrice: 0.0675,
  },
  'deepseek-reasoner': {
    InputPrice: 0.55,
    OutputPrice: 0.55,
    CachedInputPrice: 0.1375,
  },
  'llama-3-sonar-small-32k-chat': {InputPrice: 0.2, OutputPrice: 0.2},
  'llama-3-sonar-small-32k-online': {InputPrice: 0.2, OutputPrice: 0.2},
  'llama-3-sonar-large-32k-chat': {InputPrice: 1, OutputPrice: 1},
  'llama-3-sonar-large-32k-online': {InputPrice: 1, OutputPrice: 1},
  'grok-3-beta': {InputPrice: 3, OutputPrice: 3},
  'grok-3-mini-beta': {InputPrice: 0.3, OutputPrice: 0.3},
  'grok-2': {InputPrice: 2, OutputPrice: 2},
  'grok-2-vision': {InputPrice: 2, OutputPrice: 2},
  'grok-beta': {InputPrice: 5, OutputPrice: 5},
  'grok-vision-beta': {InputPrice: 5, OutputPrice: 5},
  'grok-3-fast-beta': {InputPrice: 5, OutputPrice: 5},
  'grok-3-mini-fast-beta': {InputPrice: 0.6, OutputPrice: 0.6},
  'NousResearch/Hermes-4-405B-FP8': {InputPrice: 1.6, OutputPrice: 1.6},
  'Qwen/Qwen3-235B-A22B-Thinking-2507': {InputPrice: 1.2, OutputPrice: 1.2},
  'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8': {
    InputPrice: 1.6,
    OutputPrice: 1.6,
  },
  'Qwen/Qwen3-235B-A22B-Instruct-2507': {InputPrice: 0.6, OutputPrice: 0.6},
  'zai-org/GLM-4.5-FP8': {InputPrice: 1.6, OutputPrice: 1.6},
  'openai/gpt-oss-120b': {InputPrice: 1, OutputPrice: 1},
  'deepseek-ai/DeepSeek-R1-0528': {InputPrice: 1.6, OutputPrice: 1.6},
  'deepseek-ai/DeepSeek-R1': {InputPrice: 1.6, OutputPrice: 1.6},
  'deepseek-ai/DeepSeek-V3-0324': {InputPrice: 1.6, OutputPrice: 1.6},
  'deepseek-ai/DeepSeek-V3.1': {InputPrice: 1.6, OutputPrice: 1.6},
};

// A database may still contain billing modes that the editor no longer supports.
export function supportedBillingModes(
  values: Record<string, unknown>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [model, mode] of Object.entries(values)) {
    if (mode === 'unit_price' || mode === 'tiered_expr') result[model] = mode;
  }
  return result;
}

export const PRICE_KEYS = ['ModelPrice', ...TOKEN_PRICE_KEYS] as const;
export const DEFAULT_PRICES: Readonly<
  Record<(typeof PRICE_KEYS)[number], Readonly<Record<string, number>>>
> = {
  ModelPrice: DEFAULT_MODEL_PRICE,
  InputPrice: priceMap('InputPrice'),
  OutputPrice: priceMap('OutputPrice'),
  CachedInputPrice: priceMap('CachedInputPrice'),
  CacheWritePrice: priceMap('CacheWritePrice'),
  CacheWrite1hPrice: priceMap('CacheWrite1hPrice'),
  CacheWrite12hPrice: priceMap('CacheWrite12hPrice'),
  ImageInputPrice: priceMap('ImageInputPrice'),
  AudioInputPrice: priceMap('AudioInputPrice'),
  AudioOutputPrice: priceMap('AudioOutputPrice'),
};

function priceMap(key: TokenPriceKey): Record<string, number> {
  const prices: Record<string, number> = {};
  for (const [model, values] of Object.entries(TOKEN_PRICES)) {
    const price = values[key];
    if (price !== undefined) prices[model] = price;
  }
  return prices;
}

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
  'gpt-6-luna':
    'len <= 272000 ? tier("standard", p * 0.1 + c * 0.5 + cr * 0.01 + cc * 0.125 + cc12h * 0.25) : tier("long_context", p * 0.2 + c * 0.75 + cr * 0.02 + cc * 0.25 + cc12h * 0.5)',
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
