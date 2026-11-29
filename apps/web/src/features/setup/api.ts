import type {
  SetupFormValues,
  SetupStatusData,
  SetupSubmitPayload,
} from '@/features/setup/types';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {api} from '@/utilities/http';

let setupVerifiedComplete = false;

/** Returns true if setup has already been verified complete in this browser session. */
export function isSetupVerifiedComplete(): boolean {
  return setupVerifiedComplete;
}

/** Marks setup verified complete in memory so client-side navigations skip redundant `/api/setup` calls. */
export function markSetupVerifiedComplete(value = true): void {
  setupVerifiedComplete = value;
}

/** Resets the in-memory setup pre-check flag (used by tests). */
export function resetSetupPrecheckForTests(): void {
  setupVerifiedComplete = false;
}

/** Maps the 3-mode radio group + optional admin credentials into the `POST /api/setup` payload. */
export function buildSetupPayload(
  values: SetupFormValues,
  rootInitialized: boolean,
): SetupSubmitPayload {
  const modeFlags = {
    SelfUseModeEnabled: values.usageMode === 'self',
    DemoSiteEnabled: values.usageMode === 'demo',
  };
  if (rootInitialized) {
    return modeFlags;
  }
  return {
    username: values.username,
    password: values.password,
    confirmPassword: values.confirmPassword,
    ...modeFlags,
  };
}

/** Queries `GET /api/setup?t=<now>` bypassing intermediate caches. */
export async function fetchSetupStatus(): Promise<
  ApiEnvelope<SetupStatusData>
> {
  const res = await api.get<ApiEnvelope<SetupStatusData>>('/api/setup', {
    params: {t: Date.now()},
    disableDuplicate: true,
    skipErrorHandler: true,
  });
  if (res.data?.success && res.data.data?.status === true) {
    setupVerifiedComplete = true;
  }
  return res.data;
}

/** Submits `POST /api/setup` and returns the raw console API envelope. */
export async function postSetupInitialization(
  payload: SetupSubmitPayload,
): Promise<ApiEnvelope<null>> {
  const res = await api.post<ApiEnvelope<null>>('/api/setup', payload, {
    skipErrorHandler: true,
  });
  return requireServerSuccess(res.data);
}
