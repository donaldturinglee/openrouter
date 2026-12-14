import axios from 'axios';

import {useAuthStore, type AuthSessionMeta, type AuthUser} from '@/stores/auth';
import type {ApiEnvelope} from '@/utilities/error';

import {hasSessionHintCookie, publishAuthSessionEvent} from './authSessionSync';

/** Server payload returned by `/api/user/login` and `/api/user/auth/refresh`. */
export interface ServerAuthBundle {
  access_token: string;
  token_type?: string;
  access_expires_at: number;
  session: AuthSessionMeta;
  user: AuthUser;
}

/** Outcome of silent refresh or cold-start authentication resolution. */
export type AuthResolutionResult =
  | {readonly kind: 'authenticated'; readonly bundle: ServerAuthBundle}
  | {readonly kind: 'anonymous'}
  | {readonly kind: 'out_of_sync'; readonly code?: string}
  | {readonly kind: 'transient_error'; readonly error: unknown};

const RACE_BACKOFF_MS = [80, 200, 500] as const;

let authEpoch = 0;
let inFlightRefreshPromise: Promise<AuthResolutionResult> | null = null;
let refreshExecutorOverride:
  | ((expectedSid?: string) => Promise<{
      status: number;
      body: ApiEnvelope<ServerAuthBundle>;
    }>)
  | null = null;

/** Test hook allowing deterministic unit testing of single-flight refresh and race recovery. */
export function setRefreshExecutorForTests(
  fn: typeof refreshExecutorOverride,
): void {
  refreshExecutorOverride = fn;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function hasValidInMemoryBundle(): ServerAuthBundle | undefined {
  const state = useAuthStore.getState();
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    state.user &&
    state.accessToken &&
    state.session?.sid &&
    (!state.accessExpiresAt || state.accessExpiresAt > nowSeconds + 5)
  ) {
    return {
      access_token: state.accessToken,
      access_expires_at: state.accessExpiresAt ?? nowSeconds + 900,
      session: state.session,
      user: state.user,
    };
  }
  return undefined;
}

/** Applies a fresh `ServerAuthBundle` into `useAuthStore` and optionally notifies sibling tabs. */
export function applyAuthBundle(
  bundle: ServerAuthBundle,
  synchronizeTabs = true,
): void {
  authEpoch += 1;
  useAuthStore.getState().setSessionBundle({
    user: bundle.user,
    accessToken: bundle.access_token,
    accessExpiresAt: bundle.access_expires_at,
    session: bundle.session,
  });
  if (synchronizeTabs && bundle.session?.sid) {
    publishAuthSessionEvent('authenticated', bundle.session.sid);
  }
}

/** Clears local authentication state and optionally notifies sibling tabs of sign-out. */
export function clearAuthentication(
  synchronizeTabs = true,
  nextBootstrapState: 'idle' | 'complete' = 'complete',
): void {
  const previousSid = useAuthStore.getState().session?.sid ?? '';
  authEpoch += 1;
  useAuthStore.getState().clearSession(nextBootstrapState);
  if (synchronizeTabs && previousSid) {
    publishAuthSessionEvent('signed_out', previousSid);
  }
}

async function performRefreshHttpCall(expectedSid?: string): Promise<{
  status: number;
  body: ApiEnvelope<ServerAuthBundle>;
}> {
  if (refreshExecutorOverride) {
    return refreshExecutorOverride(expectedSid);
  }
  try {
    const baseUrl = (import.meta.env.VITE_BASE_URL ?? '').replace(/\/+$/, '');
    const response = await axios.post<ApiEnvelope<ServerAuthBundle>>(
      `${baseUrl}/api/user/auth/refresh`,
      {},
      {
        withCredentials: true,
        headers: expectedSid ? {'X-Auth-Session': expectedSid} : undefined,
      },
    );
    return {status: response.status, body: response.data};
  } catch (error) {
    if (axios.isAxiosError(error) && error.response) {
      return {
        status: error.response.status,
        body: (error.response.data ?? {
          success: false,
        }) as ApiEnvelope<ServerAuthBundle>,
      };
    }
    throw error;
  }
}

async function runWithOptionalWebLock<T>(fn: () => Promise<T>): Promise<T> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.locks &&
    typeof navigator.locks.request === 'function'
  ) {
    return navigator.locks.request(
      'openrouter:auth-refresh',
      {mode: 'exclusive'},
      fn,
    );
  }
  return fn();
}

async function executeRefreshSequence(): Promise<AuthResolutionResult> {
  const startEpoch = authEpoch;
  let expectedSid = useAuthStore.getState().session?.sid;
  let retriedMismatch = false;
  let raceAttempt = 0;

  while (true) {
    let result: {status: number; body: ApiEnvelope<ServerAuthBundle>};
    try {
      result = await performRefreshHttpCall(expectedSid);
    } catch (error) {
      if (authEpoch === startEpoch) {
        useAuthStore.getState().setBootstrapState('idle');
      }
      return {kind: 'transient_error', error};
    }

    // If login or logout superseded this in-flight refresh, adopt the newer state.
    if (authEpoch !== startEpoch) {
      const newer = hasValidInMemoryBundle();
      return newer
        ? {kind: 'authenticated', bundle: newer}
        : {kind: 'anonymous'};
    }

    const {status, body} = result;

    if (status === 200 && body.success && body.data?.access_token) {
      applyAuthBundle(body.data, false);
      return {kind: 'authenticated', bundle: body.data};
    }

    if (status === 409 && body.code === 'AUTH_SESSION_MISMATCH') {
      if (!retriedMismatch) {
        retriedMismatch = true;
        expectedSid = undefined;
        clearAuthentication(false, 'idle');
        continue;
      }
      clearAuthentication(false, 'complete');
      return {kind: 'out_of_sync', code: body.code};
    }

    if (status === 409 && body.code === 'AUTH_REFRESH_RACE') {
      if (raceAttempt < RACE_BACKOFF_MS.length) {
        await sleep(RACE_BACKOFF_MS[raceAttempt]);
        raceAttempt += 1;
        continue;
      }
      clearAuthentication(false, 'complete');
      return {kind: 'out_of_sync', code: body.code};
    }

    if (status === 401 || status === 403) {
      clearAuthentication(true, 'complete');
      return {kind: 'anonymous'};
    }

    useAuthStore.getState().setBootstrapState('idle');
    return {kind: 'transient_error', error: body};
  }
}

/**
 * Single-flight silent refresh serialized in-tab and across tabs (`navigator.locks`).
 */
export function refreshAuthentication(): Promise<AuthResolutionResult> {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }
  useAuthStore.getState().setBootstrapState('checking');
  const promise = runWithOptionalWebLock(executeRefreshSequence).finally(() => {
    if (inFlightRefreshPromise === promise) {
      inFlightRefreshPromise = null;
    }
  });
  inFlightRefreshPromise = promise;
  return promise;
}

/**
 * Cold-boot check for public pages: skips `/api/user/auth/refresh` when no `openrouter_has_session`
 * hint cookie is present and memory holds no session.
 */
export async function bootstrapAuthentication(): Promise<AuthResolutionResult> {
  const existing = hasValidInMemoryBundle();
  if (existing) {
    useAuthStore.getState().setBootstrapState('complete');
    return {kind: 'authenticated', bundle: existing};
  }

  const state = useAuthStore.getState();
  if (!hasSessionHintCookie() && !state.user && !state.session) {
    return {kind: 'anonymous'};
  }

  return refreshAuthentication();
}

/**
 * Authoritative session check for protected routes and `/signin`: always attempts a refresh
 * unless an unexpired bundle is in memory or `bootstrapState === 'complete'` with no session.
 */
export async function resolveAuthentication(): Promise<AuthResolutionResult> {
  const existing = hasValidInMemoryBundle();
  if (existing) {
    useAuthStore.getState().setBootstrapState('complete');
    return {kind: 'authenticated', bundle: existing};
  }

  const state = useAuthStore.getState();
  if (state.bootstrapState === 'complete' && !state.user && !state.session) {
    return {kind: 'anonymous'};
  }

  return refreshAuthentication();
}

/** Sanitizes a `?redirect=` target so external or protocol-relative URLs can never open-redirect. */
export function sanitizeRedirectPath(
  rawRedirect: string | null | undefined,
  fallback = '/dashboard',
): string {
  if (!rawRedirect) {
    return fallback;
  }
  const trimmed = rawRedirect.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('/signin')
  ) {
    return fallback;
  }
  return trimmed;
}
