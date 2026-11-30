/** Credential-free hint cookie name (`HttpOnly=false; Path=/; SameSite=Strict`). */
export const SESSION_HINT_COOKIE_NAME = 'openrouter_has_session';

const AUTH_SYNC_CHANNEL_NAME = 'openrouter:auth-session';
const AUTH_SYNC_STORAGE_KEY = 'openrouter:auth-session:event';
const MAX_EVENT_AGE_MS = 60_000;

/** Cross-tab authentication synchronization event (never carries tokens or credentials). */
export interface AuthSessionSyncEvent {
  readonly kind: 'authenticated' | 'signed_out';
  readonly sid: string;
  readonly source: string;
  readonly nonce: string;
  readonly timestamp: number;
}

const localSourceId =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`;

/** Checks whether `openrouter_has_session` is set in `document.cookie`. */
export function hasSessionHintCookie(): boolean {
  if (typeof document === 'undefined') {
    return true;
  }
  const cookies = document.cookie ? document.cookie.split(';') : [];
  for (const raw of cookies) {
    const eqIndex = raw.indexOf('=');
    const name = (eqIndex >= 0 ? raw.slice(0, eqIndex) : raw).trim();
    const val = eqIndex >= 0 ? raw.slice(eqIndex + 1).trim() : '';
    if (name === SESSION_HINT_COOKIE_NAME && val !== '') {
      return true;
    }
  }
  return false;
}

function isValidSyncEvent(raw: unknown): raw is AuthSessionSyncEvent {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  return (
    (obj.kind === 'authenticated' || obj.kind === 'signed_out') &&
    typeof obj.sid === 'string' &&
    typeof obj.source === 'string' &&
    typeof obj.nonce === 'string' &&
    typeof obj.timestamp === 'number'
  );
}

/** Publishes a session state transition to sibling tabs via `BroadcastChannel` or `localStorage`. */
export function publishAuthSessionEvent(
  kind: 'authenticated' | 'signed_out',
  sid: string,
): void {
  if (typeof window === 'undefined') {
    return;
  }
  const event: AuthSessionSyncEvent = {
    kind,
    sid,
    source: localSourceId,
    nonce:
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : String(Date.now()),
    timestamp: Date.now(),
  };

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
      channel.postMessage(event);
      channel.close();
      return;
    } catch {
      // Fall through to storage event fallback.
    }
  }

  try {
    window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(event));
    window.localStorage.removeItem(AUTH_SYNC_STORAGE_KEY);
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

/** Subscribes to cross-tab login/logout notifications, ignoring local events and stale replays. */
export function subscribeAuthSessionEvents(
  listener: (event: AuthSessionSyncEvent) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  const dispatch = (candidate: unknown) => {
    if (!isValidSyncEvent(candidate)) {
      return;
    }
    if (candidate.source === localSourceId) {
      return;
    }
    if (Math.abs(Date.now() - candidate.timestamp) >= MAX_EVENT_AGE_MS) {
      return;
    }
    listener(candidate);
  };

  let channel: BroadcastChannel | undefined;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
      channel.onmessage = (msg: MessageEvent<unknown>) => {
        dispatch(msg.data);
      };
    } catch {
      channel = undefined;
    }
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) {
      return;
    }
    try {
      dispatch(JSON.parse(event.newValue) as unknown);
    } catch {
      // Ignore malformed JSON.
    }
  };
  window.addEventListener('storage', onStorage);

  return () => {
    window.removeEventListener('storage', onStorage);
    channel?.close();
  };
}
