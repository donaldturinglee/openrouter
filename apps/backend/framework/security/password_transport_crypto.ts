import * as crypto from 'node:crypto';

const STD_BASE64_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const RSA_MODULUS_BYTES = 256;
const AES_KEY_BYTES = 32;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MAX_V2_ENVELOPE_LENGTH = 4096;
const MAX_V2_CIPHERTEXT_WITH_TAG_BYTES = 128 * 4 + GCM_TAG_BYTES;
const V2_OAEP_LABEL = Buffer.from('password-v2', 'utf8');

/** Uniform error thrown whenever login password transport decryption fails. */
export class PasswordEncryptionError extends Error {
  constructor(message = 'Invalid encrypted password payload') {
    super(message);
    this.name = 'PasswordEncryptionError';
  }
}

/** Public key response shape returned by `GET /api/user/login/encryption-key`. */
export type LoginEncryptionKeyPublicInfo =
  | {readonly enabled: false}
  | {
      readonly enabled: true;
      readonly kid: string;
      readonly public_key: string;
    };

/** Generates a 2048-bit RSA private key in PKCS#8 PEM format (`BEGIN PRIVATE KEY`). */
export function generateLoginRsaPrivateKeyPem(): string {
  const {privateKey} = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem',
    },
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem',
    },
  });
  return privateKey;
}

/** Computes the 32-char lowercase hex `kid` (`first 16 bytes of SHA-256(SPKI DER)`). */
export function derivePublicKeyKid(publicKey: crypto.KeyObject): string {
  const spkiDer = publicKey.export({type: 'spki', format: 'der'});
  return crypto
    .createHash('sha256')
    .update(spkiDer)
    .digest()
    .subarray(0, 16)
    .toString('hex');
}

function decodeStrictStdBase64(encoded: string): Buffer | undefined {
  if (!encoded || encoded.length % 4 !== 0 || !STD_BASE64_REGEX.test(encoded)) {
    return undefined;
  }
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64') !== encoded) {
    return undefined;
  }
  return decoded;
}

/**
 * Encrypts a plaintext password using either legacy RSA-OAEP-SHA256 (`<= 190` UTF-8 bytes)
 * or the `v2.` hybrid envelope (RSA-OAEP-SHA256 label `"password-v2"` + AES-256-GCM AAD `"password-v2:<kid>"`).
 */
export function encryptPasswordForTransport(
  plaintext: string,
  publicKeyPem: string,
  kid: string,
  mode: 'auto' | 'legacy' | 'v2' = 'auto',
): string {
  const plainBytes = Buffer.from(plaintext, 'utf8');
  const pubKey = crypto.createPublicKey(publicKeyPem);
  const useV2 =
    mode === 'v2' || (mode === 'auto' && plainBytes.length > 256 - 66);

  if (!useV2) {
    const encrypted = crypto.publicEncrypt(
      {
        key: pubKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      plainBytes,
    );
    return encrypted.toString('base64');
  }

  const aesKey = crypto.randomBytes(AES_KEY_BYTES);
  const nonce = crypto.randomBytes(GCM_NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, nonce);
  cipher.setAAD(Buffer.from(`password-v2:${kid}`, 'utf8'));
  const encryptedBody = Buffer.concat([
    cipher.update(plainBytes),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const wrappedKey = crypto.publicEncrypt(
    {
      key: pubKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: V2_OAEP_LABEL,
    },
    aesKey,
  );

  return `v2.${wrappedKey.toString('base64')}.${nonce.toString('base64')}.${encryptedBody.toString('base64')}`;
}

/**
 * Manages the active RSA-2048 keypair for optional browser password transport encryption,
 * accepting both legacy direct RSA-OAEP-SHA256 and `v2.` hybrid AES-256-GCM envelopes.
 */
export class PasswordTransportCrypto {
  private enabled: boolean;
  private active?: {
    privateKey: crypto.KeyObject;
    publicKeyPem: string;
    kid: string;
  };

  constructor(enabled = false, privateKeyPem?: string) {
    this.enabled = enabled;
    if (privateKeyPem) {
      this.loadPrivateKeyPem(privateKeyPem);
    }
  }

  /** Loads an active PKCS#8 RSA-2048 private key PEM into memory. */
  loadPrivateKeyPem(privateKeyPem: string): void {
    const privateKey = crypto.createPrivateKey(privateKeyPem);
    const details = privateKey.asymmetricKeyDetails;
    if (
      privateKey.asymmetricKeyType !== 'rsa' ||
      !details?.modulusLength ||
      details.modulusLength < 2048
    ) {
      throw new Error('Login encryption key must be at least RSA-2048');
    }
    const publicKey = crypto.createPublicKey(privateKey);
    const publicKeyPem = publicKey
      .export({type: 'spki', format: 'pem'})
      .toString();
    const kid = derivePublicKeyKid(publicKey);
    this.active = {privateKey, publicKeyPem, kid};
  }

  /** Whether transport encryption is enabled on this node. */
  isEnabled(): boolean {
    return this.enabled;
  }

  /** Sets whether transport encryption is enabled. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** Returns the public key metadata for `GET /api/user/login/encryption-key`. */
  getPublicKeyInfo(): LoginEncryptionKeyPublicInfo {
    if (!this.enabled) {
      return {enabled: false};
    }
    if (!this.active) {
      throw new Error('Login encryption key is not initialized');
    }
    return {
      enabled: true,
      kid: this.active.kid,
      public_key: this.active.publicKeyPem,
    };
  }

  /**
   * Decrypts either a `v2.` hybrid envelope or a legacy direct RSA-OAEP-SHA256 ciphertext.
   * Throws `PasswordEncryptionError` on any structural, `kid`, padding, or GCM tag failure.
   */
  decryptPassword(ciphertextPayload: string, keyId: string): string {
    if (
      !this.active ||
      !keyId ||
      keyId !== this.active.kid ||
      !ciphertextPayload
    ) {
      throw new PasswordEncryptionError();
    }

    if (ciphertextPayload.startsWith('v2.')) {
      if (ciphertextPayload.length > MAX_V2_ENVELOPE_LENGTH) {
        throw new PasswordEncryptionError();
      }
      const parts = ciphertextPayload.split('.');
      if (parts.length !== 4 || parts[0] !== 'v2') {
        throw new PasswordEncryptionError();
      }

      const wrappedKey = decodeStrictStdBase64(parts[1]);
      const nonce = decodeStrictStdBase64(parts[2]);
      const ciphertextWithTag = decodeStrictStdBase64(parts[3]);
      if (
        !wrappedKey ||
        wrappedKey.length !== RSA_MODULUS_BYTES ||
        !nonce ||
        nonce.length !== GCM_NONCE_BYTES ||
        !ciphertextWithTag ||
        ciphertextWithTag.length <= GCM_TAG_BYTES ||
        ciphertextWithTag.length > MAX_V2_CIPHERTEXT_WITH_TAG_BYTES
      ) {
        throw new PasswordEncryptionError();
      }

      let aesKey: Buffer;
      try {
        aesKey = crypto.privateDecrypt(
          {
            key: this.active.privateKey,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256',
            oaepLabel: V2_OAEP_LABEL,
          },
          wrappedKey,
        );
      } catch {
        throw new PasswordEncryptionError();
      }
      if (aesKey.length !== AES_KEY_BYTES) {
        throw new PasswordEncryptionError();
      }

      const ciphertext = ciphertextWithTag.subarray(
        0,
        ciphertextWithTag.length - GCM_TAG_BYTES,
      );
      const authTag = ciphertextWithTag.subarray(
        ciphertextWithTag.length - GCM_TAG_BYTES,
      );

      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, nonce);
        decipher.setAAD(Buffer.from(`password-v2:${keyId}`, 'utf8'));
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]);
        if (decrypted.length === 0) {
          throw new PasswordEncryptionError();
        }
        return decrypted.toString('utf8');
      } catch {
        throw new PasswordEncryptionError();
      }
    }

    // Legacy direct RSA-OAEP-SHA256 format.
    const rawCiphertext = decodeStrictStdBase64(ciphertextPayload);
    if (!rawCiphertext || rawCiphertext.length !== RSA_MODULUS_BYTES) {
      throw new PasswordEncryptionError();
    }

    try {
      const decrypted = crypto.privateDecrypt(
        {
          key: this.active.privateKey,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
        },
        rawCiphertext,
      );
      if (decrypted.length === 0) {
        throw new PasswordEncryptionError();
      }
      return decrypted.toString('utf8');
    } catch {
      throw new PasswordEncryptionError();
    }
  }
}
