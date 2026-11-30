import type {FileSource} from './types.js';

/**
 * Host-injected media resolution contract (`new-api/relaykit/relayconvert/media.go`).
 * Preserves `new-api`'s exact return-field semantics:
 * - `getBase64Data`: resolves a `FileSource` into `{ base64Data, mimeType }`
 * - `decodeBase64FileData`: parses a `data:` URI or bare base64 payload into `{ mimeType, base64Data }`
 */
export interface MediaResolver {
  getBase64Data?: (
    source: FileSource,
    ...reason: string[]
  ) => Promise<{base64Data: string; mimeType: string}>;
  decodeBase64FileData?: (
    base64String: string,
  ) => Promise<{mimeType: string; base64Data: string}>;
}

let activeMediaResolver: MediaResolver = {};

export function setMediaResolver(resolver: MediaResolver): void {
  activeMediaResolver = resolver;
}

export function getMediaResolver(): MediaResolver {
  return activeMediaResolver;
}

export async function resolveBase64Data(
  source: FileSource,
  ...reason: string[]
): Promise<{base64Data: string; mimeType: string}> {
  if (!activeMediaResolver.getBase64Data) {
    throw new Error('relayconvert media resolver is not configured');
  }
  return activeMediaResolver.getBase64Data(source, ...reason);
}

export async function decodeBase64FileData(
  base64String: string,
): Promise<{mimeType: string; base64Data: string}> {
  if (!activeMediaResolver.decodeBase64FileData) {
    throw new Error('relayconvert media resolver is not configured');
  }
  return activeMediaResolver.decodeBase64FileData(base64String);
}
