/** A public or root-visible option key/value entry returned by GET /api/option/. */
export interface OptionItemVo {
  key: string;
  value: string;
}

/** Metadata describing a model's effective completion ratio and lock state. */
export interface CompletionRatioMetaEntry {
  ratio: number;
  locked: boolean;
}
