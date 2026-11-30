import {create} from 'zustand';

/** Role-scoped console permissions embedded in `/api/user/self`. */
export interface AuthUserPermissions {
  sidebar_settings: boolean;
  sidebar_modules: Record<string, unknown>;
  admin_permissions: Record<string, boolean>;
}

/** Authenticated user profile stored in memory (`SelfUserVo`). */
export interface AuthUser {
  id: number;
  username: string;
  display_name?: string;
  has_password?: boolean;
  role: number;
  status: number;
  email?: string;
  group?: string;
  quota?: number;
  used_quota?: number;
  request_count?: number;
  aff_code?: string;
  aff_count?: number;
  aff_quota?: number;
  aff_history_quota?: number;
  inviter_id?: number;
  setting?: string;
  sidebar_modules?: string;
  github_id?: string;
  discord_id?: string;
  oidc_id?: string;
  wechat_id?: string;
  telegram_id?: string;
  linux_do_id?: string;
  permissions?: AuthUserPermissions;
}

/** Active browser session metadata tracked alongside the short-lived access token. */
export interface AuthSessionMeta {
  sid: string;
  current?: boolean;
  login_method?: string;
  ip?: string;
  user_agent?: string;
  created_at?: number;
  last_active_at?: number;
  expires_at?: number;
}

/** In-memory authentication store (never persisted to localStorage). */
export interface AuthStoreState {
  user: AuthUser | null;
  accessToken: string | null;
  accessExpiresAt: number | null;
  session: AuthSessionMeta | null;
  bootstrapState: 'idle' | 'checking' | 'complete';
  setBootstrapState: (state: 'idle' | 'checking' | 'complete') => void;
  setSessionBundle: (bundle: {
    user: AuthUser;
    accessToken: string;
    accessExpiresAt?: number | null;
    session?: AuthSessionMeta | null;
  }) => void;
  updateUser: (patch: Partial<AuthUser>) => void;
  applySessionRotation: (rotation: {
    accessToken: string;
    accessExpiresAt?: number | null;
    session?: AuthSessionMeta | null;
    hasPassword?: boolean;
  }) => boolean;
  clearSession: (nextBootstrapState?: 'idle' | 'complete') => void;
}

/** In-memory session store backing silent refresh and cross-tab login sync. */
export const useAuthStore = create<AuthStoreState>()((set, get) => ({
  user: null,
  accessToken: null,
  accessExpiresAt: null,
  session: null,
  bootstrapState: 'idle',
  setBootstrapState: (bootstrapState) => set({bootstrapState}),
  setSessionBundle: (bundle) =>
    set({
      user: bundle.user,
      accessToken: bundle.accessToken,
      accessExpiresAt: bundle.accessExpiresAt ?? null,
      session: bundle.session ?? null,
      bootstrapState: 'complete',
    }),
  updateUser: (patch) =>
    set((prev) => ({
      user: prev.user ? {...prev.user, ...patch} : null,
    })),
  applySessionRotation: (rotation) => {
    const current = get();
    if (!current.user) {
      return false;
    }
    if (
      current.session?.sid &&
      rotation.session?.sid &&
      current.session.sid !== rotation.session.sid
    ) {
      return false;
    }
    set({
      accessToken: rotation.accessToken,
      accessExpiresAt:
        rotation.accessExpiresAt ?? current.accessExpiresAt ?? null,
      session: rotation.session ?? current.session,
      user:
        rotation.hasPassword !== undefined
          ? {...current.user, has_password: rotation.hasPassword}
          : current.user,
      bootstrapState: 'complete',
    });
    return true;
  },
  clearSession: (nextBootstrapState = 'complete') =>
    set({
      user: null,
      accessToken: null,
      accessExpiresAt: null,
      session: null,
      bootstrapState: nextBootstrapState,
    }),
}));
