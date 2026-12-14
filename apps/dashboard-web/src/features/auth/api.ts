import axios from 'axios';

import {useAuthStore} from '@/stores/auth';
import {useSystemConfigStore} from '@/stores/system';
import {
  applyAuthBundle,
  clearAuthentication,
  refreshAuthentication,
  type ServerAuthBundle,
} from '@/utilities/authSession';
import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {api} from '@/utilities/http';
import {
  clearLoginEncryptionKeyCache,
  encryptPasswordForLogin,
} from '@/utilities/passwordEncryption';

function buildTurnstileParams(
  turnstileToken?: string,
): Record<string, string> | undefined {
  const trimmed = turnstileToken?.trim() ?? '';
  return trimmed ? {turnstile: trimmed} : undefined;
}

export type LoginPasswordResult =
  | {kind: 'authenticated'; bundle: ServerAuthBundle}
  | {
      kind: 'mfa_required';
      flow_token: string;
      methods: string[];
      expires_in: number;
    };

/** Authenticates with username/email + password (applying optional RSA/AES-GCM transport encryption). */
export async function loginWithPassword(params: {
  username: string;
  password: string;
  turnstileToken?: string;
}): Promise<LoginPasswordResult> {
  const encryptionEnabled =
    useSystemConfigStore.getState().passwordLoginEncryptionEnabled;

  let body: Record<string, unknown>;
  if (encryptionEnabled) {
    const encrypted = await encryptPasswordForLogin(params.password);
    body = encrypted.encrypted
      ? {
          username: params.username.trim(),
          password_encrypted: encrypted.password_encrypted,
          encryption_key_id: encrypted.encryption_key_id,
        }
      : {
          username: params.username.trim(),
          password: params.password,
        };
  } else {
    body = {
      username: params.username.trim(),
      password: params.password,
    };
  }

  try {
    const res = await api.post<
      ApiEnvelope<
        | ServerAuthBundle
        | {
            mfa_required: true;
            flow_token: string;
            methods: string[];
            expires_in: number;
          }
      >
    >('/api/user/login', body, {
      params: buildTurnstileParams(params.turnstileToken),
      skipAuthRefresh: true,
      skipErrorHandler: true,
    });
    const checked = requireServerSuccess(res.data);
    if (!checked.data) {
      throw new Error('Missing login session payload');
    }
    if ('mfa_required' in checked.data && checked.data.mfa_required) {
      return {
        kind: 'mfa_required',
        flow_token: checked.data.flow_token,
        methods: checked.data.methods,
        expires_in: checked.data.expires_in,
      };
    }
    const bundle = checked.data as ServerAuthBundle;
    applyAuthBundle(bundle, true);
    return {kind: 'authenticated', bundle};
  } catch (error) {
    if (encryptionEnabled) {
      clearLoginEncryptionKeyCache();
    }
    throw error;
  }
}

/** Registers a new user account (`POST /api/user/register`). */
export async function registerWithPassword(params: {
  username: string;
  password: string;
  email?: string;
  verificationCode?: string;
  affCode?: string;
  turnstileToken?: string;
}): Promise<void> {
  const res = await api.post<ApiEnvelope<null>>(
    '/api/user/register',
    {
      username: params.username.trim(),
      password: params.password,
      email: params.email?.trim() || undefined,
      verification_code: params.verificationCode?.trim() || undefined,
      aff_code: params.affCode?.trim() || undefined,
    },
    {
      params: buildTurnstileParams(params.turnstileToken),
      skipAuthRefresh: true,
      skipErrorHandler: true,
    },
  );
  requireServerSuccess(res.data);
}

/** Requests a 6-character registration verification email (`GET /api/verification`). */
export async function sendEmailVerificationCode(params: {
  email: string;
  turnstileToken?: string;
}): Promise<void> {
  const res = await api.get<ApiEnvelope<null>>('/api/verification', {
    params: {
      email: params.email.trim(),
      ...buildTurnstileParams(params.turnstileToken),
    },
    disableDuplicate: true,
    skipAuthRefresh: true,
    skipErrorHandler: true,
  });
  requireServerSuccess(res.data);
}

/** Requests a password-reset email (`GET /api/reset_password`). */
export async function sendPasswordResetEmail(params: {
  email: string;
  turnstileToken?: string;
}): Promise<void> {
  const res = await api.get<ApiEnvelope<null>>('/api/reset_password', {
    params: {
      email: params.email.trim(),
      ...buildTurnstileParams(params.turnstileToken),
    },
    disableDuplicate: true,
    skipAuthRefresh: true,
    skipErrorHandler: true,
  });
  requireServerSuccess(res.data);
}

/** Confirms a password reset token (`POST /api/user/reset`), returning the generated 12-char password. */
export async function confirmPasswordReset(params: {
  email: string;
  token: string;
}): Promise<string> {
  const res = await api.post<ApiEnvelope<string>>(
    '/api/user/reset',
    {
      email: params.email.trim(),
      token: params.token.trim(),
    },
    {
      skipAuthRefresh: true,
      skipErrorHandler: true,
    },
  );
  const checked = requireServerSuccess(res.data);
  if (typeof checked.data !== 'string' || !checked.data) {
    throw new Error('Missing generated password');
  }
  return checked.data;
}

function decodeBase64UrlToBytes(raw: string): Uint8Array<ArrayBuffer> {
  const padded = raw
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(raw.length / 4) * 4, '=');
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function encodeBufferToBase64Url(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Initiates a federated OAuth/OIDC sign-in ceremony (`POST /api/oauth/state`) and returns `authorization_url`. */
export async function startOAuthLogin(params: {
  provider: string;
  redirectPath?: string;
}): Promise<string> {
  const res = await api.post<
    ApiEnvelope<{
      state: string;
      authorization_url: string;
      intent: string;
      expires_in: number;
    }>
  >(
    '/api/oauth/state',
    {
      provider: params.provider.trim(),
      intent: 'login',
      ...(params.redirectPath ? {redirect: params.redirectPath} : {}),
    },
    {
      skipAuthRefresh: true,
      skipErrorHandler: true,
    },
  );
  const checked = requireServerSuccess(res.data);
  const url = checked.data?.authorization_url;
  if (!url) {
    throw new Error('Missing OAuth authorization URL');
  }
  return url;
}

/** Authenticates passwordlessly via discoverable WebAuthn Passkey (`POST /api/user/login/passkey/begin` -> `finish`). */
export async function loginWithPasskey(): Promise<ServerAuthBundle> {
  if (typeof window === 'undefined' || !navigator.credentials?.get) {
    throw new Error('WebAuthn Passkey is not supported in this browser');
  }
  const beginRes = await api.post<
    ApiEnvelope<{flow_token: string; publicKey: Record<string, unknown>}>
  >(
    '/api/user/login/passkey/begin',
    {},
    {skipAuthRefresh: true, skipErrorHandler: true},
  );
  const beginChecked = requireServerSuccess(beginRes.data);
  if (!beginChecked.data) {
    throw new Error('Missing Passkey challenge payload');
  }
  const pk = beginChecked.data.publicKey;
  const challenge = decodeBase64UrlToBytes(String(pk.challenge ?? ''));

  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge,
      ...(typeof pk.rpId === 'string' && pk.rpId ? {rpId: pk.rpId} : {}),
      ...(typeof pk.timeout === 'number' ? {timeout: pk.timeout} : {}),
      userVerification:
        pk.userVerification === 'discouraged' ||
        pk.userVerification === 'required' ||
        pk.userVerification === 'preferred'
          ? pk.userVerification
          : 'preferred',
    },
  })) as PublicKeyCredential | null;

  if (!cred) {
    throw new Error('Passkey sign-in was cancelled');
  }

  const assertion = cred.response as AuthenticatorAssertionResponse;
  const finishRes = await api.post<ApiEnvelope<ServerAuthBundle>>(
    '/api/user/login/passkey/finish',
    {
      flow_token: beginChecked.data.flow_token,
      assertion: {
        id: cred.id,
        rawId: encodeBufferToBase64Url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: encodeBufferToBase64Url(assertion.clientDataJSON),
          authenticatorData: encodeBufferToBase64Url(
            assertion.authenticatorData,
          ),
          signature: encodeBufferToBase64Url(assertion.signature),
          ...(assertion.userHandle
            ? {userHandle: encodeBufferToBase64Url(assertion.userHandle)}
            : {}),
        },
      },
    },
    {skipAuthRefresh: true, skipErrorHandler: true},
  );
  const checked = requireServerSuccess(finishRes.data);
  if (!checked.data) {
    throw new Error('Missing login session payload');
  }
  applyAuthBundle(checked.data, true);
  return checked.data;
}

/**
 * Signs out of the current browser session (`POST /api/user/auth/logout`), recovering once
 * via `refreshAuthentication()` if `409 AUTH_SESSION_MISMATCH` occurs.
 */
export async function executeLogout(): Promise<void> {
  const sendLogout = async (sid?: string) => {
    await api.post(
      '/api/user/auth/logout',
      {},
      {
        headers: sid ? {'X-Auth-Session': sid} : undefined,
        skipAuthRefresh: true,
        skipErrorHandler: true,
      },
    );
  };

  const currentSid = useAuthStore.getState().session?.sid;
  try {
    await sendLogout(currentSid);
  } catch (error) {
    if (
      axios.isAxiosError(error) &&
      error.response?.status === 409 &&
      (error.response.data as {code?: string} | undefined)?.code ===
        'AUTH_SESSION_MISMATCH'
    ) {
      const recovered = await refreshAuthentication();
      if (recovered.kind === 'authenticated') {
        await sendLogout(recovered.bundle.session.sid);
      }
    }
  } finally {
    clearAuthentication(true, 'complete');
  }
}
