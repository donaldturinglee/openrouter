import * as crypto from 'node:crypto';

const NTLMSSP_SIGNATURE = Buffer.from('NTLMSSP\0', 'ascii');
const NTLMSSP_NEGOTIATE_UNICODE = 0x00000001;
const NTLMSSP_REQUEST_TARGET = 0x00000004;
const NTLMSSP_NEGOTIATE_NTLM = 0x00000200;
const NTLMSSP_NEGOTIATE_EXTENDED_SESSIONSECURITY = 0x00080000;
const NTLMSSP_NEGOTIATE_TARGET_INFO = 0x00800000;

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/**
 * Pure TypeScript RFC 1320 MD4 digest used exclusively to derive NT-Hash (`MD4(UTF-16LE(password))`)
 * for SMTP `AUTH NTLM` without requiring OpenSSL 3's disabled legacy provider.
 */
export function computeMd4(input: Buffer): Buffer {
  const bitLen = BigInt(input.length) * 8n;
  const padZeroBytes = (56 - ((input.length + 1) % 64) + 64) % 64;
  const padded = Buffer.alloc(input.length + 1 + padZeroBytes + 8);
  input.copy(padded, 0);
  padded[input.length] = 0x80;
  padded.writeBigUInt64LE(bitLen, padded.length - 8);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const x = Array.from({length: 16}, () => 0);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      x[i] = padded.readUInt32LE(offset + i * 4);
    }

    const aa = a;
    const bb = b;
    const cc = c;
    const dd = d;

    const round1 = (
      p1: number,
      p2: number,
      p3: number,
      p4: number,
      k: number,
      s: number,
    ) => rotl32((p1 + ((p2 & p3) | (~p2 & p4)) + x[k]) >>> 0, s);

    const round2 = (
      p1: number,
      p2: number,
      p3: number,
      p4: number,
      k: number,
      s: number,
    ) =>
      rotl32(
        (p1 + ((p2 & p3) | (p2 & p4) | (p3 & p4)) + x[k] + 0x5a827999) >>> 0,
        s,
      );

    const round3 = (
      p1: number,
      p2: number,
      p3: number,
      p4: number,
      k: number,
      s: number,
    ) => rotl32((p1 + (p2 ^ p3 ^ p4) + x[k] + 0x6ed9eba1) >>> 0, s);

    for (const kBase of [0, 4, 8, 12]) {
      a = round1(a, b, c, d, kBase, 3);
      d = round1(d, a, b, c, kBase + 1, 7);
      c = round1(c, d, a, b, kBase + 2, 11);
      b = round1(b, c, d, a, kBase + 3, 19);
    }

    for (const kBase of [0, 1, 2, 3]) {
      a = round2(a, b, c, d, kBase, 3);
      d = round2(d, a, b, c, kBase + 4, 5);
      c = round2(c, d, a, b, kBase + 8, 9);
      b = round2(b, c, d, a, kBase + 12, 13);
    }

    for (const [k0, k1, k2, k3] of [
      [0, 8, 4, 12],
      [2, 10, 6, 14],
      [1, 9, 5, 13],
      [3, 11, 7, 15],
    ]) {
      a = round3(a, b, c, d, k0, 3);
      d = round3(d, a, b, c, k1, 9);
      c = round3(c, d, a, b, k2, 11);
      b = round3(b, c, d, a, k3, 15);
    }

    a = (a + aa) >>> 0;
    b = (b + bb) >>> 0;
    c = (c + cc) >>> 0;
    d = (d + dd) >>> 0;
  }

  const out = Buffer.alloc(16);
  out.writeUInt32LE(a, 0);
  out.writeUInt32LE(b, 4);
  out.writeUInt32LE(c, 8);
  out.writeUInt32LE(d, 12);
  return out;
}

/** Builds an NTLMSSP Type 1 Negotiate message. */
export function buildNtlmNegotiateMessage(): Buffer {
  const flags =
    NTLMSSP_NEGOTIATE_UNICODE |
    NTLMSSP_REQUEST_TARGET |
    NTLMSSP_NEGOTIATE_NTLM |
    NTLMSSP_NEGOTIATE_EXTENDED_SESSIONSECURITY;

  const buf = Buffer.alloc(32);
  NTLMSSP_SIGNATURE.copy(buf, 0);
  buf.writeUInt32LE(1, 8);
  buf.writeUInt32LE(flags, 12);
  return buf;
}

function splitDomainAndUsername(account: string): {
  domain: string;
  user: string;
} {
  const backslashIdx = account.indexOf('\\');
  if (backslashIdx >= 0) {
    return {
      domain: account.slice(0, backslashIdx),
      user: account.slice(backslashIdx + 1),
    };
  }
  return {domain: '', user: account};
}

/**
 * Parses an NTLMSSP Type 2 Challenge message and builds an NTLMv2 Type 3 Authenticate message.
 */
export function buildNtlmAuthenticateMessage(
  challengeBuffer: Buffer,
  account: string,
  password: string,
  nowMs = Date.now(),
): Buffer {
  if (
    challengeBuffer.length < 32 ||
    !challengeBuffer.subarray(0, 8).equals(NTLMSSP_SIGNATURE) ||
    challengeBuffer.readUInt32LE(8) !== 2
  ) {
    throw new Error('Invalid NTLMSSP Type 2 challenge');
  }

  const flags = challengeBuffer.readUInt32LE(20);
  const serverChallenge = challengeBuffer.subarray(24, 32);

  let targetInfo: Buffer = Buffer.alloc(0);
  if (
    (flags & NTLMSSP_NEGOTIATE_TARGET_INFO) !== 0 &&
    challengeBuffer.length >= 48
  ) {
    const infoLen = challengeBuffer.readUInt16LE(40);
    const infoOffset = challengeBuffer.readUInt32LE(44);
    if (infoOffset + infoLen <= challengeBuffer.length) {
      targetInfo = challengeBuffer.subarray(infoOffset, infoOffset + infoLen);
    }
  }
  if (targetInfo.length === 0) {
    // Minimal MsvAvEOL terminator if server omitted targetInfo.
    targetInfo = Buffer.alloc(4);
  }

  const {domain, user} = splitDomainAndUsername(account);
  const ntHash = computeMd4(Buffer.from(password, 'utf16le'));
  const identity = Buffer.from(user.toUpperCase() + domain, 'utf16le');
  const ntlmv2Key = crypto.createHmac('md5', ntHash).update(identity).digest();

  const clientChallenge = crypto.randomBytes(8);
  // Windows FILETIME: 100-nanosecond intervals since 1601-01-01T00:00:00Z.
  const filetime = (BigInt(nowMs) + 11644473600000n) * 10000n;

  const blob = Buffer.alloc(28 + targetInfo.length + 4);
  blob[0] = 0x01;
  blob[1] = 0x01;
  blob.writeBigUInt64LE(filetime, 8);
  clientChallenge.copy(blob, 16);
  targetInfo.copy(blob, 28);

  const ntProofStr = crypto
    .createHmac('md5', ntlmv2Key)
    .update(Buffer.concat([serverChallenge, blob]))
    .digest();
  const ntChallengeResponse = Buffer.concat([ntProofStr, blob]);

  const lmChallengePayload = Buffer.concat([serverChallenge, clientChallenge]);
  const lmProof = crypto
    .createHmac('md5', ntlmv2Key)
    .update(lmChallengePayload)
    .digest();
  const lmChallengeResponse = Buffer.concat([lmProof, clientChallenge]);

  const domainBytes = Buffer.from(domain, 'utf16le');
  const userBytes = Buffer.from(user, 'utf16le');
  const workstationBytes = Buffer.alloc(0);
  const encryptedSessionKey = Buffer.alloc(0);

  const headerSize = 64;
  let offset = headerSize;

  const writeSecBuf = (
    target: Buffer,
    pos: number,
    payload: Buffer,
  ): number => {
    target.writeUInt16LE(payload.length, pos);
    target.writeUInt16LE(payload.length, pos + 2);
    target.writeUInt32LE(offset, pos + 4);
    payload.copy(target, offset);
    offset += payload.length;
    return offset;
  };

  const totalSize =
    headerSize +
    lmChallengeResponse.length +
    ntChallengeResponse.length +
    domainBytes.length +
    userBytes.length +
    workstationBytes.length +
    encryptedSessionKey.length;

  const out = Buffer.alloc(totalSize);
  NTLMSSP_SIGNATURE.copy(out, 0);
  out.writeUInt32LE(3, 8);

  writeSecBuf(out, 12, lmChallengeResponse);
  writeSecBuf(out, 20, ntChallengeResponse);
  writeSecBuf(out, 28, domainBytes);
  writeSecBuf(out, 36, userBytes);
  writeSecBuf(out, 44, workstationBytes);
  writeSecBuf(out, 52, encryptedSessionKey);

  const authFlags =
    NTLMSSP_NEGOTIATE_UNICODE |
    NTLMSSP_NEGOTIATE_NTLM |
    NTLMSSP_NEGOTIATE_EXTENDED_SESSIONSECURITY;
  out.writeUInt32LE(authFlags, 60);

  return out;
}
