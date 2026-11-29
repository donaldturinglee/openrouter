import {create} from 'zustand';

/** Minimal authenticated user profile stored in memory. */
export interface AuthUser {
  id: number;
  username: string;
  display_name?: string;
  role: number;
  status: number;
  group?: string;
}

/** Active browser session metadata tracked alongside the short-lived access token. */
export interface AuthSessionMeta {
  sid: string;
}

/** In-memory authentication store (never persisted to localStorage). */
export interface AuthStoreState {
  user: AuthUser | null;
  accessToken: string | null;
  accessExpiresAt: number | null;
  session: AuthSessionMeta | null;
  bootstrapState: 'idle' | 'checking' | 'complete';
  setSessionBundle: (bundle: {
    user: AuthUser;
    accessToken: string;
    accessExpiresAt?: number | null;
    session?: AuthSessionMeta | null;
  }) => void;
  clearSession: () => void;
}

/** In-memory session store prepared for Phase 1 silent refresh and cross-tab sync. */
export const useAuthStore = create<AuthStoreState>()((set) => ({
  user: null,
  accessToken: null,
  accessExpiresAt: null,
  session: null,
  bootstrapState: 'complete',
  setSessionBundle: (bundle) =>
    set({
      user: bundle.user,
      accessToken: bundle.accessToken,
      accessExpiresAt: bundle.accessExpiresAt ?? null,
      session: bundle.session ?? null,
      bootstrapState: 'complete',
    }),
  clearSession: () =>
    set({
      user: null,
      accessToken: null,
      accessExpiresAt: null,
      session: null,
      bootstrapState: 'complete',
    }),
}));
