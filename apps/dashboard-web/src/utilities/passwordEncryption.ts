import {requireServerSuccess, type ApiEnvelope} from '@/utilities/error';
import {api} from '@/utilities/http';

interface LoginEncryptionKeyInfo {
  enabled: boolean;
  kid?: string;
  public_key?: string;
}

const KEY_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedKeyEntry:
  {info: LoginEncryptionKeyInfo; expiresAtMs: number} | undefined;

/** Clears the cached login public key (called on decryption/login failure or in tests). */
export function clearLoginEncryptionKeyCache(): void {
  cachedKeyEntry = undefined;
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const stripped = pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function fetchLoginEncryptionKey(): Promise<LoginEncryptionKeyInfo> {
  if (cachedKeyEntry && cachedKeyEntry.expiresAtMs > Date.now()) {
    return cachedKeyEntry.info;
  }
  const res = await api.get<ApiEnvelope<LoginEncryptionKeyInfo>>(
    '/api/user/login/encryption-key',
    {
      skipAuthRefresh: true,
      skipErrorHandler: true,
      disableDuplicate: true,
    },
  );
  const checked = requireServerSuccess(res.data);
  const info = checked.data ?? {enabled: false};
  cachedKeyEntry = {
    info,
    expiresAtMs: Date.now() + KEY_CACHE_TTL_MS,
  };
  return info;
}

/**
 * Encrypts a plaintext login password via WebCrypto (`v2.` hybrid RSA-OAEP-SHA256 + AES-256-GCM
 * when `> 190` UTF-8 bytes, or direct RSA-OAEP-SHA256 for shorter passwords).
 */
export async function encryptPasswordForLogin(plaintext: string): Promise<{
  encrypted: boolean;
  password?: string;
  password_encrypted?: string;
  encryption_key_id?: string;
}> {
  const info = await fetchLoginEncryptionKey();
  if (!info.enabled || !info.kid || !info.public_key) {
    return {encrypted: false, password: plaintext};
  }

  const encoder = new TextEncoder();
  const plainBytes = encoder.encode(plaintext);
  const spkiBuffer = pemToArrayBuffer(info.public_key);

  const rsaKey = await crypto.subtle.importKey(
    'spki',
    spkiBuffer,
    {name: 'RSA-OAEP', hash: 'SHA-256'},
    false,
    ['encrypt'],
  );

  if (plainBytes.byteLength <= 190) {
    const encryptedBuf = await crypto.subtle.encrypt(
      {name: 'RSA-OAEP'},
      rsaKey,
      plainBytes,
    );
    return {
      encrypted: true,
      password_encrypted: toBase64(new Uint8Array(encryptedBuf)),
      encryption_key_id: info.kid,
    };
  }

  const rawAesKey = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await crypto.subtle.importKey(
    'raw',
    rawAesKey,
    {name: 'AES-GCM'},
    false,
    ['encrypt'],
  );
  const ciphertextWithTag = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: encoder.encode(`password-v2:${info.kid}`),
      tagLength: 128,
    },
    aesKey,
    plainBytes,
  );
  const wrappedAesKey = await crypto.subtle.encrypt(
    {
      name: 'RSA-OAEP',
      label: encoder.encode('password-v2'),
    },
    rsaKey,
    rawAesKey,
  );

  const envelope = `v2.${toBase64(new Uint8Array(wrappedAesKey))}.${toBase64(nonce)}.${toBase64(new Uint8Array(ciphertextWithTag))}`;
  return {
    encrypted: true,
    password_encrypted: envelope,
    encryption_key_id: info.kid,
  };
}
