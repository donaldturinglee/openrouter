import axios, {type AxiosRequestConfig, type AxiosResponse} from 'axios';
import type {SWRConfiguration} from 'swr';

import {useAuthStore, type AuthSessionMeta} from '@/stores/auth';
import {t, useLocaleStore} from '@/stores/locale';
import {useSystemConfigStore} from '@/stores/system';
import {
  clearAuthentication,
  refreshAuthentication,
} from '@/utilities/authSession';
import {
  SAFE_SERVER_ERROR_MESSAGE,
  getServerErrorMessage,
  getServerErrorStatus,
  handleServerError,
  requireServerSuccess,
  type ApiEnvelope,
} from '@/utilities/error';

declare module 'axios' {
  export interface AxiosRequestConfig {
    skipErrorHandler?: boolean;
    disableDuplicate?: boolean;
    skipAuthRefresh?: boolean;
    acceptAuthRotation?: boolean;
    authRetry?: boolean;
  }
}

/** Shared session-aware Axios instance for console API calls. */
export const api = axios.create({
  baseURL: (import.meta.env.VITE_BASE_URL ?? '').replace(/\/+$/, ''),
  withCredentials: true,
  headers: {
    'Cache-Control': 'no-cache, no-store',
  },
});

const inFlightGetMap = new Map<string, Promise<AxiosResponse<unknown>>>();
const rawGet = api.get.bind(api);

api.get = (<T = unknown, R = AxiosResponse<T>, D = unknown>(
  url: string,
  config?: AxiosRequestConfig<D>,
): Promise<R> => {
  if (config?.disableDuplicate) {
    return rawGet<T, R, D>(url, config) as unknown as Promise<R>;
  }
  const sid = useAuthStore.getState().session?.sid ?? 'anonymous';
  const serializedParams = config?.params
    ? JSON.stringify(config.params)
    : '{}';
  const language = useLocaleStore.getState().language;
  const dedupeKey = `${sid}:${language}:${url}?${serializedParams}`;
  const existing = inFlightGetMap.get(dedupeKey);
  if (existing) {
    return existing as Promise<R>;
  }
  const requestPromise = rawGet<T, AxiosResponse<T>, D>(url, config).finally(
    () => {
      inFlightGetMap.delete(dedupeKey);
    },
  );
  inFlightGetMap.set(
    dedupeKey,
    requestPromise as Promise<AxiosResponse<unknown>>,
  );
  return requestPromise as unknown as Promise<R>;
}) as typeof api.get;

api.interceptors.request.use((config) => {
  config.headers.set(
    'Accept-Language',
    useLocaleStore.getState().language,
    false,
  );
  const accessToken = useAuthStore.getState().accessToken;
  if (accessToken && !config.headers.has('Authorization')) {
    config.headers.set('Authorization', `Bearer ${accessToken}`);
  }
  return config;
});

api.interceptors.response.use(
  (response) => {
    if (response.config.acceptAuthRotation) {
      const envelope = response.data as
        | ApiEnvelope<{
            access_token?: string;
            access_expires_at?: number;
            session?: AuthSessionMeta;
            has_password?: boolean;
          }>
        | undefined;
      if (envelope?.success && envelope.data?.access_token) {
        useAuthStore.getState().applySessionRotation({
          accessToken: envelope.data.access_token,
          accessExpiresAt: envelope.data.access_expires_at ?? null,
          session: envelope.data.session ?? null,
          hasPassword: envelope.data.has_password,
        });
      }
    }
    return response;
  },
  async (error: unknown) => {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const originalConfig = error.config;

      if (
        status === 401 &&
        originalConfig &&
        !originalConfig.skipAuthRefresh &&
        !originalConfig.authRetry
      ) {
        originalConfig.authRetry = true;
        const refreshOutcome = await refreshAuthentication();
        if (refreshOutcome.kind === 'authenticated') {
          originalConfig.headers = originalConfig.headers ?? {};
          originalConfig.headers.Authorization = `Bearer ${refreshOutcome.bundle.access_token}`;
          return api.request(originalConfig);
        }

        if (
          refreshOutcome.kind === 'anonymous' ||
          refreshOutcome.kind === 'out_of_sync'
        ) {
          if (!originalConfig.skipErrorHandler) {
            handleServerError({
              message: t('Session expired!'),
              [SAFE_SERVER_ERROR_MESSAGE]: true,
              cause: error,
            });
          }
        }
      } else if (status === 401 && !originalConfig?.skipErrorHandler) {
        clearAuthentication(false);
        handleServerError({
          message: t('Session expired!'),
          [SAFE_SERVER_ERROR_MESSAGE]: true,
          cause: error,
        });
      }

      error.message = getServerErrorMessage(error);
    }
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  },
);

/** Builds the global SWR configuration with cause-chain toast deduplication and HTTP 500 routing. */
export function createAppSwrConfig(
  onInternalServerError?: () => void,
): SWRConfiguration {
  return {
    revalidateOnFocus: false,
    dedupingInterval: 10_000,
    errorRetryCount: 2,
    shouldRetryOnError: (error: unknown) => {
      const status = getServerErrorStatus(error);
      return status !== 401 && status !== 403 && !import.meta.env.DEV;
    },
    onError: (error: unknown) => {
      handleServerError(error);
      if (getServerErrorStatus(error) === 500) {
        onInternalServerError?.();
      }
    },
  };
}

/** Fetches `GET /api/status` and synchronizes branding/currency into `useSystemConfigStore`. */
export async function fetchPublicStatus(): Promise<Record<string, unknown>> {
  const res = await api.get<ApiEnvelope<Record<string, unknown>>>(
    '/api/status',
    {
      skipErrorHandler: true,
      skipAuthRefresh: true,
    },
  );
  const checked = requireServerSuccess(res.data);
  const payload = checked.data ?? {};
  useSystemConfigStore.getState().applyStatusPayload(payload);
  if (
    typeof document !== 'undefined' &&
    typeof payload.system_name === 'string' &&
    payload.system_name
  ) {
    document.title = payload.system_name;
  }
  return payload;
}

/** Fetches a weak-ETag revalidated public content endpoint (`Notice`, `About`, `HomePageContent`, legal docs). */
export async function fetchRevalidatedPublicContent(
  endpoint:
    | '/api/home_page_content'
    | '/api/notice'
    | '/api/about'
    | '/api/user-agreement'
    | '/api/privacy-policy',
): Promise<string> {
  const res = await api.get<ApiEnvelope<string>>(endpoint, {
    headers: {'Cache-Control': null},
    disableDuplicate: false,
  });
  const checked = requireServerSuccess(res.data);
  return typeof checked.data === 'string' ? checked.data : '';
}
