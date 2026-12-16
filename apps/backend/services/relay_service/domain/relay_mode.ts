/**
 * Host-side `RelayMode` values (`new-api/relay/constant/relay_mode.go`).
 * Kept in the host (`apps/backend`) rather than `@openrouter/relaykit` per `ROADMAP.md:176`.
 */
export const RelayMode = {
  Unknown: 0,
  ChatCompletions: 1,
  Completions: 2,
  Embeddings: 3,
  Moderations: 4,
  ImagesGenerations: 5,
  ImagesEdits: 6,
  Edits: 7,
  MidjourneyImagine: 8,
  MidjourneyDescribe: 9,
  MidjourneyBlend: 10,
  MidjourneyChange: 11,
  MidjourneySimpleChange: 12,
  MidjourneyNotify: 13,
  MidjourneyTaskFetch: 14,
  MidjourneyTaskImageSeed: 15,
  MidjourneyTaskFetchByCondition: 16,
  MidjourneyAction: 17,
  MidjourneyModal: 18,
  MidjourneyShorten: 19,
  SwapFace: 20,
  MidjourneyUpload: 21,
  MidjourneyVideo: 22,
  MidjourneyEdits: 23,
  AudioSpeech: 24,
  AudioTranscription: 25,
  AudioTranslation: 26,
  VideoFetchByID: 27,
  VideoSubmit: 28,
  Rerank: 29,
  Responses: 30,
  Realtime: 31,
  Gemini: 32,
  ResponsesCompact: 33,
  AlphaSearch: 34,
  ToolsSearch: 35,
  ToolsFetch: 36,
  Decisions: 37,
} as const;

export type RelayModeValue = (typeof RelayMode)[keyof typeof RelayMode];

/** Resolves a Midjourney request path to its `RelayMode` (`Path2RelayModeMidjourney`). */
export function path2RelayModeMidjourney(path: string): RelayModeValue {
  if (path.endsWith('/mj/submit/action')) {
    return RelayMode.MidjourneyAction;
  }
  if (path.endsWith('/mj/submit/modal')) {
    return RelayMode.MidjourneyModal;
  }
  if (path.endsWith('/mj/submit/shorten')) {
    return RelayMode.MidjourneyShorten;
  }
  if (path.endsWith('/mj/insight-face/swap')) {
    return RelayMode.SwapFace;
  }
  if (path.endsWith('/submit/upload-discord-images')) {
    return RelayMode.MidjourneyUpload;
  }
  if (path.endsWith('/mj/submit/imagine')) {
    return RelayMode.MidjourneyImagine;
  }
  if (path.endsWith('/mj/submit/video')) {
    return RelayMode.MidjourneyVideo;
  }
  if (path.endsWith('/mj/submit/edits')) {
    return RelayMode.MidjourneyEdits;
  }
  if (path.endsWith('/mj/submit/blend')) {
    return RelayMode.MidjourneyBlend;
  }
  if (path.endsWith('/mj/submit/describe')) {
    return RelayMode.MidjourneyDescribe;
  }
  if (path.endsWith('/mj/notify')) {
    return RelayMode.MidjourneyNotify;
  }
  if (path.endsWith('/mj/submit/change')) {
    return RelayMode.MidjourneyChange;
  }
  if (path.endsWith('/mj/submit/simple-change')) {
    return RelayMode.MidjourneyChange;
  }
  if (path.endsWith('/fetch')) {
    return RelayMode.MidjourneyTaskFetch;
  }
  if (path.endsWith('/image-seed')) {
    return RelayMode.MidjourneyTaskImageSeed;
  }
  if (path.endsWith('/list-by-condition')) {
    return RelayMode.MidjourneyTaskFetchByCondition;
  }
  return RelayMode.Unknown;
}

export function isDecisionsPath(path: string): boolean {
  return /^\/v1\/decisions\/?$/i.test(path);
}

/** Resolves a relay request pathname to its `RelayMode` in `new-api`'s exact precedence order (`Path2RelayMode`). */
export function path2RelayMode(rawPath: string): RelayModeValue {
  const path = rawPath.split('?')[0] || rawPath;
  if (
    path.startsWith('/v1/chat/completions') ||
    path.startsWith('/pg/chat/completions')
  ) {
    return RelayMode.ChatCompletions;
  }
  if (path.startsWith('/v1/completions')) {
    return RelayMode.Completions;
  }
  if (path.startsWith('/v1/embeddings')) {
    return RelayMode.Embeddings;
  }
  if (path.endsWith('embeddings')) {
    return RelayMode.Embeddings;
  }
  if (isDecisionsPath(path)) return RelayMode.Decisions;
  if (path.startsWith('/v1/moderations')) {
    return RelayMode.Moderations;
  }
  if (path.startsWith('/v1/images/generations')) {
    return RelayMode.ImagesGenerations;
  }
  if (path.startsWith('/v1/images/edits')) {
    return RelayMode.ImagesEdits;
  }
  if (path.startsWith('/v1/edits')) {
    return RelayMode.Edits;
  }
  if (path.startsWith('/v1/responses/compact')) {
    return RelayMode.ResponsesCompact;
  }
  if (path.startsWith('/v1/responses')) {
    return RelayMode.Responses;
  }
  if (path.startsWith('/v1/alpha/search')) {
    return RelayMode.AlphaSearch;
  }
  if (path.startsWith('/v1/tools/search')) {
    return RelayMode.ToolsSearch;
  }
  if (path.startsWith('/v1/tools/fetch')) {
    return RelayMode.ToolsFetch;
  }
  if (path.startsWith('/v1/audio/speech')) {
    return RelayMode.AudioSpeech;
  }
  if (path.startsWith('/v1/audio/transcriptions')) {
    return RelayMode.AudioTranscription;
  }
  if (path.startsWith('/v1/audio/translations')) {
    return RelayMode.AudioTranslation;
  }
  if (path.startsWith('/v1/rerank')) {
    return RelayMode.Rerank;
  }
  if (path.startsWith('/v1/realtime')) {
    return RelayMode.Realtime;
  }
  if (path.startsWith('/v1beta/models') || path.startsWith('/v1/models')) {
    return RelayMode.Gemini;
  }
  if (path.startsWith('/mj')) {
    return path2RelayModeMidjourney(path);
  }
  return RelayMode.Unknown;
}
