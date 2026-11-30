import * as crypto from 'node:crypto';
import bcrypt from 'bcrypt';

/** Supported account password hashing algorithms. */
export type PasswordHashAlgorithm = 'argon2id' | 'bcrypt';

/** Argon2id tuning parameters (defaults match OWASP / new-api: m=19456, t=2, p=1). */
export interface Argon2Params {
  memory?: number;
  passes?: number;
  parallelism?: number;
}

const DEFAULT_ARGON2_MEMORY = 19_456;
const DEFAULT_ARGON2_PASSES = 2;
const DEFAULT_ARGON2_PARALLELISM = 1;
const MAX_ARGON2_PASSWORD_BYTES = 128 * 4;
const MAX_ENCODED_HASH_LENGTH = 256;
const RAW_STD_BASE64_REGEX = /^[A-Za-z0-9+/]+$/;

function hasLoneSurrogates(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a new account password without trimming: must be valid UTF-8 and 8..128 Unicode code points.
 */
export function validateNewAccountPassword(
  password: string,
): string | undefined {
  if (hasLoneSurrogates(password)) {
    return 'Password must contain between 8 and 128 characters.';
  }
  const codePointCount = Array.from(password).length;
  if (codePointCount < 8 || codePointCount > 128) {
    return 'Password must contain between 8 and 128 characters.';
  }
  return undefined;
}

function deriveArgon2id(
  password: string,
  salt: Buffer,
  memory: number,
  passes: number,
  parallelism: number,
  tagLength = 32,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    crypto.argon2(
      'argon2id',
      {
        message: Buffer.from(password, 'utf8'),
        nonce: salt,
        parallelism,
        tagLength,
        memory,
        passes,
      },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

function toRawStdBase64(buffer: Buffer): string {
  return buffer.toString('base64').replace(/=+$/, '');
}

function decodeStrictRawStdBase64(encoded: string): Buffer | undefined {
  if (!encoded || !RAW_STD_BASE64_REGEX.test(encoded)) {
    return undefined;
  }
  const decoded = Buffer.from(encoded, 'base64');
  if (toRawStdBase64(decoded) !== encoded) {
    return undefined;
  }
  return decoded;
}

/**
 * Hashes an account password with Argon2id (default) or bcrypt (`<= 72` UTF-8 bytes).
 */
export async function hashAccountPassword(
  password: string,
  algorithm: PasswordHashAlgorithm = 'argon2id',
  argon2Overrides?: Argon2Params,
): Promise<string> {
  if (algorithm === 'bcrypt') {
    if (Buffer.byteLength(password, 'utf8') > 72) {
      throw new Error(
        'Long passwords are unavailable until the password storage upgrade is complete.',
      );
    }
    return bcrypt.hash(password, 10);
  }

  const memory = argon2Overrides?.memory ?? DEFAULT_ARGON2_MEMORY;
  const passes = argon2Overrides?.passes ?? DEFAULT_ARGON2_PASSES;
  const parallelism =
    argon2Overrides?.parallelism ?? DEFAULT_ARGON2_PARALLELISM;
  const salt = crypto.randomBytes(16);
  const derived = await deriveArgon2id(
    password,
    salt,
    memory,
    passes,
    parallelism,
    32,
  );
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${toRawStdBase64(salt)}$${toRawStdBase64(derived)}`;
}

/**
 * Verifies a plaintext password against either an Argon2id PHC string or a bcrypt hash,
 * enforcing strict pre-KDF DoS bounds on password byte length and PHC parameters.
 */
export async function verifyAccountPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (
    hasLoneSurrogates(password) ||
    !storedHash ||
    storedHash.length > MAX_ENCODED_HASH_LENGTH
  ) {
    return false;
  }

  if (storedHash.startsWith('$argon2id$')) {
    if (Buffer.byteLength(password, 'utf8') > MAX_ARGON2_PASSWORD_BYTES) {
      return false;
    }
    const parts = storedHash.split('$');
    // Format: ['', 'argon2id', 'v=19', 'm=19456,t=2,p=1', '<salt>', '<hash>']
    if (parts.length !== 6 || parts[1] !== 'argon2id' || parts[2] !== 'v=19') {
      return false;
    }
    const paramsMatch = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(parts[3] ?? '');
    if (!paramsMatch) {
      return false;
    }
    const memory = Number(paramsMatch[1]);
    const passes = Number(paramsMatch[2]);
    const parallelism = Number(paramsMatch[3]);
    // Cap untrusted parameter bounds at OWASP defaults so tampered hashes cannot cause RAM/CPU DoS.
    if (
      memory < 8 ||
      memory > DEFAULT_ARGON2_MEMORY ||
      passes < 1 ||
      passes > DEFAULT_ARGON2_PASSES ||
      parallelism < 1 ||
      parallelism > DEFAULT_ARGON2_PARALLELISM
    ) {
      return false;
    }
    const salt = decodeStrictRawStdBase64(parts[4] ?? '');
    const expected = decodeStrictRawStdBase64(parts[5] ?? '');
    if (!salt || salt.length !== 16 || !expected || expected.length !== 32) {
      return false;
    }
    const actual = await deriveArgon2id(
      password,
      salt,
      memory,
      passes,
      parallelism,
      expected.length,
    );
    return (
      actual.length === expected.length &&
      crypto.timingSafeEqual(actual, expected)
    );
  }

  if (
    storedHash.startsWith('$2a$') ||
    storedHash.startsWith('$2b$') ||
    storedHash.startsWith('$2y$')
  ) {
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return false;
    }
    return bcrypt.compare(password, storedHash);
  }

  return false;
}
