import * as crypto from 'node:crypto';

import {
  ERROR_CODE_CHANNEL_AWS_CLIENT_ERROR,
  ERROR_CODE_CHANNEL_INVALID_KEY,
  NewApiError,
  isPlainRecord,
} from '@openrouter/relaykit';

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date: Date): {amzDate: string; dateStamp: string} {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const AWS_SIGV4_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Signs an outbound HTTP request in-place using AWS Signature Version 4 (`AWS4-HMAC-SHA256`),
 * supporting both `bedrock` (`InvokeModel`) and `bedrock-mantle` (`Mantle` `SignUpstreamRequest`).
 */
export function signAwsSigV4(params: {
  method: string;
  url: URL;
  headers: Headers;
  body: Uint8Array | string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  now?: Date;
}): void {
  const {
    method,
    url,
    headers,
    body,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    region,
    service,
  } = params;
  const now = params.now ?? new Date();
  const {amzDate, dateStamp} = formatAmzDate(now);

  // Strip Connection-nominated and hop-by-hop headers before signing
  const connNominated = (headers.get('connection') ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== '');
  for (const h of connNominated) {
    headers.delete(h);
  }
  for (const h of AWS_SIGV4_HOP_BY_HOP_HEADERS) {
    headers.delete(h);
  }

  const payloadHash = sha256Hex(body);
  headers.set('host', url.host);
  headers.set('x-amz-date', amzDate);
  headers.set('x-amz-content-sha256', payloadHash);
  if (sessionToken) {
    headers.set('x-amz-security-token', sessionToken);
  }

  const canonicalUri =
    url.pathname === ''
      ? '/'
      : url.pathname
          .split('/')
          .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
          .join('/');

  const queryPairs: Array<[string, string]> = [];
  url.searchParams.forEach((val, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(val)]);
  });
  queryPairs.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const headerEntries: Array<[string, string]> = [];
  headers.forEach((val, key) => {
    const lk = key.trim().toLowerCase();
    if (lk === 'authorization') {
      return;
    }
    headerEntries.push([lk, val.trim().replace(/\s+/g, ' ')]);
  });
  headerEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalHeaders = headerEntries
    .map(([k, v]) => `${k}:${v}\n`)
    .join('');
  const signedHeaders = headerEntries.map(([k]) => k).join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  headers.set(
    'authorization',
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
}

/**
 * Encodes a JSON chunk payload into a binary AWS EventStream frame (`application/vnd.amazon.eventstream`),
 * useful for unit/integration testing Bedrock `InvokeModelWithResponseStream`.
 */
export function encodeAwsEventStreamChunkFrame(
  innerJsonObject: Record<string, unknown>,
): Buffer {
  const wrapperBytes = Buffer.from(
    JSON.stringify({
      bytes: Buffer.from(JSON.stringify(innerJsonObject), 'utf8').toString(
        'base64',
      ),
    }),
    'utf8',
  );
  const headersBuf = Buffer.alloc(0);
  const totalLen = 12 + headersBuf.length + wrapperBytes.length + 4;
  const frame = Buffer.alloc(totalLen);
  frame.writeUInt32BE(totalLen, 0);
  frame.writeUInt32BE(headersBuf.length, 4);
  frame.writeUInt32BE(0, 8);
  wrapperBytes.copy(frame, 12);
  frame.writeUInt32BE(0, totalLen - 4);
  return frame;
}

/**
 * Decodes AWS Bedrock `InvokeModelWithResponseStream` payloads from binary `application/vnd.amazon.eventstream`
 * frames (or newline-delimited JSON in test mocks) into inner Anthropic event JSON strings.
 */
export function decodeAwsEventStreamPayloads(rawBuffer: Buffer): string[] {
  const events: string[] = [];
  if (rawBuffer.length === 0) {
    return events;
  }

  // Try binary AWS EventStream framing (`total_len >= 16` big-endian)
  let offset = 0;
  let parsedBinary = false;
  while (offset + 16 <= rawBuffer.length) {
    const totalLen = rawBuffer.readUInt32BE(offset);
    const headersLen = rawBuffer.readUInt32BE(offset + 4);
    if (
      totalLen < 16 ||
      offset + totalLen > rawBuffer.length ||
      12 + headersLen + 4 > totalLen
    ) {
      break;
    }
    const payloadStart = offset + 12 + headersLen;
    const payloadEnd = offset + totalLen - 4;
    const payloadStr = rawBuffer
      .subarray(payloadStart, payloadEnd)
      .toString('utf8');
    offset += totalLen;
    parsedBinary = true;

    try {
      const outer = JSON.parse(payloadStr) as unknown;
      if (isPlainRecord(outer) && typeof outer.bytes === 'string') {
        events.push(Buffer.from(outer.bytes, 'base64').toString('utf8'));
      } else if (payloadStr.trim() !== '') {
        events.push(payloadStr);
      }
    } catch {
      // Ignore non-JSON control frames
    }
  }

  if (parsedBinary && offset === rawBuffer.length) {
    return events;
  }

  // Fallback for NDJSON / SSE mocks in tests
  const text = rawBuffer.toString('utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const dataPart = trimmed.startsWith('data:')
      ? trimmed.slice(5).trim()
      : trimmed;
    if (dataPart === '' || dataPart === '[DONE]') {
      continue;
    }
    try {
      const parsed = JSON.parse(dataPart) as unknown;
      if (isPlainRecord(parsed) && typeof parsed.bytes === 'string') {
        events.push(Buffer.from(parsed.bytes, 'base64').toString('utf8'));
      } else {
        events.push(dataPart);
      }
    } catch {
      // Skip non-JSON lines
    }
  }
  return events;
}

/**
 * Signs a native Tencent Cloud Hunyuan API request using `TC3-HMAC-SHA256` (`relay/channel/tencent`).
 */
export function signTencentTc3(params: {
  headers: Headers;
  host: string;
  body: Uint8Array | string;
  secretId: string;
  secretKey: string;
  timestampSeconds?: number;
}): void {
  const ts = params.timestampSeconds ?? Math.floor(Date.now() / 1000);
  const dateStr = new Date(ts * 1000).toISOString().slice(0, 10);
  const hostLower = params.host.toLowerCase();

  const canonicalHeaders = `content-type:application/json\nhost:${hostLower}\nx-tc-action:chatcompletions\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const payloadHash = sha256Hex(params.body);
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;

  const credentialScope = `${dateStr}/hunyuan/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${ts}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

  const kDate = hmacSha256(`TC3${params.secretKey}`, dateStr);
  const kService = hmacSha256(kDate, 'hunyuan');
  const kSigning = hmacSha256(kService, 'tc3_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  params.headers.set('Content-Type', 'application/json');
  params.headers.set('Host', params.host);
  params.headers.set('X-TC-Action', 'ChatCompletions');
  params.headers.set('X-TC-Version', '2023-09-01');
  params.headers.set('X-TC-Timestamp', String(ts));
  params.headers.set(
    'Authorization',
    `TC3-HMAC-SHA256 Credential=${params.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
}

/** Parsed GCP Service Account JSON credential for Vertex AI. */
export interface VertexServiceAccountCredentials {
  project_id: string;
  private_key_id?: string;
  private_key: string;
  client_email: string;
}

const vertexTokenCache = new Map<
  string,
  {token: string; expiresAtMs: number}
>();

/** Parses a GCP Service Account JSON string into `VertexServiceAccountCredentials`. */
export function parseVertexServiceAccountKey(
  rawKey: string,
): VertexServiceAccountCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawKey);
  } catch {
    throw new NewApiError('invalid Vertex AI service account JSON key', {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
    });
  }
  if (
    !isPlainRecord(parsed) ||
    typeof parsed.project_id !== 'string' ||
    typeof parsed.private_key !== 'string' ||
    typeof parsed.client_email !== 'string'
  ) {
    throw new NewApiError(
      'Vertex AI service account JSON is missing project_id, private_key, or client_email',
      {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      },
    );
  }
  return {
    project_id: parsed.project_id,
    private_key_id:
      typeof parsed.private_key_id === 'string'
        ? parsed.private_key_id
        : undefined,
    private_key: parsed.private_key,
    client_email: parsed.client_email,
  };
}

function base64UrlEncodeJson(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

/** Signs a GCP OAuth2 JWT assertion with RS256 and exchanges/caches the Vertex AI access token. */
export async function getVertexAccessToken(
  creds: VertexServiceAccountCredentials,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const cacheKey = `${creds.client_email}|${creds.private_key_id ?? ''}`;
  const nowMs = Date.now();
  const cached = vertexTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - nowMs > 5 * 60 * 1000) {
    return cached.token;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const headerB64 = base64UrlEncodeJson({
    alg: 'RS256',
    typ: 'JWT',
    ...(creds.private_key_id ? {kid: creds.private_key_id} : {}),
  });
  const claimsB64 = base64UrlEncodeJson({
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://www.googleapis.com/oauth2/v4/token',
    iat: nowSec,
    exp: nowSec + 35 * 60,
  });
  const unsigned = `${headerB64}.${claimsB64}`;

  let sigB64: string;
  try {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned, 'utf8');
    sigB64 = signer.sign(creds.private_key, 'base64url');
  } catch (err) {
    throw new NewApiError(
      `failed to sign Vertex AI RS256 JWT: ${err instanceof Error ? err.message : String(err)}`,
      {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
      },
    );
  }

  const assertion = `${unsigned}.${sigB64}`;
  const resp = await fetchFn('https://www.googleapis.com/oauth2/v4/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new NewApiError(
      `Vertex AI OAuth2 token exchange failed (${resp.status}): ${errText}`,
      {
        statusCode: 500,
        errorCode: ERROR_CODE_CHANNEL_AWS_CLIENT_ERROR,
      },
    );
  }

  const data = (await resp.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new NewApiError('Vertex AI OAuth2 response missing access_token', {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_AWS_CLIENT_ERROR,
    });
  }

  const ttlSec = typeof data.expires_in === 'number' ? data.expires_in : 3600;
  vertexTokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAtMs: nowMs + ttlSec * 1000,
  });
  return data.access_token;
}

const zhipuJwtCache = new Map<string, {jwt: string; expiresAtMs: number}>();

/** Signs a legacy Zhipu v3 `<id>.<secret>` API key into an HS256 JWT (`sign_type: "SIGN"`). */
export function signZhipuV3Jwt(rawApiKey: string): string {
  const dotIdx = rawApiKey.indexOf('.');
  if (dotIdx <= 0 || dotIdx === rawApiKey.length - 1) {
    throw new NewApiError('Zhipu v3 key must be in "<id>.<secret>" format', {
      statusCode: 500,
      errorCode: ERROR_CODE_CHANNEL_INVALID_KEY,
    });
  }
  const nowMs = Date.now();
  const cached = zhipuJwtCache.get(rawApiKey);
  if (cached && cached.expiresAtMs - nowMs > 60_000) {
    return cached.jwt;
  }

  const id = rawApiKey.slice(0, dotIdx);
  const secret = rawApiKey.slice(dotIdx + 1);
  const expMs = nowMs + 24 * 3600 * 1000;

  const headerB64 = base64UrlEncodeJson({alg: 'HS256', sign_type: 'SIGN'});
  const payloadB64 = base64UrlEncodeJson({
    api_key: id,
    exp: expMs,
    timestamp: nowMs,
  });
  const unsigned = `${headerB64}.${payloadB64}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(unsigned, 'utf8')
    .digest('base64url');
  const jwt = `${unsigned}.${sig}`;
  zhipuJwtCache.set(rawApiKey, {jwt, expiresAtMs: expMs});
  return jwt;
}

/** Signs a Volcengine Visual / Jimeng `CVProcess` request (`HMAC-SHA256`, `cn-north-1/cv/request`). */
export function signJimengRequest(params: {
  headers: Headers;
  host: string;
  body: Uint8Array | string;
  accessKey: string;
  secretKey: string;
  now?: Date;
}): void {
  const now = params.now ?? new Date();
  const {amzDate, dateStamp} = formatAmzDate(now);
  const payloadHash = sha256Hex(params.body);

  params.headers.set('Content-Type', 'application/json');
  params.headers.set('Host', params.host);
  params.headers.set('X-Date', amzDate);
  params.headers.set('X-Content-Sha256', payloadHash);

  const canonicalHeaders = `content-type:application/json\nhost:${params.host}\nx-content-sha256:${payloadHash}\nx-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-content-sha256;x-date';
  const canonicalQuery = 'Action=CVProcess&Version=2022-08-31';
  const canonicalReq = `POST\n/\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/cn-north-1/cv/request`;
  const stringToSign = `HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalReq)}`;

  const kDate = hmacSha256(params.secretKey, dateStamp);
  const kRegion = hmacSha256(kDate, 'cn-north-1');
  const kService = hmacSha256(kRegion, 'cv');
  const kSigning = hmacSha256(kService, 'request');
  const sig = hmacSha256(kSigning, stringToSign).toString('hex');

  params.headers.set(
    'Authorization',
    `HMAC-SHA256 Credential=${params.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
  );
}

/** Builds an authenticated Xunfei Spark URL (`HMAC-SHA256` over `host`, `date`, `request-line`). */
export function buildXunfeiSignedUrl(params: {
  baseUrl?: string;
  apiVersion: string;
  apiKey: string;
  apiSecret: string;
  now?: Date;
}): string {
  const dateRfc1123 = (params.now ?? new Date()).toUTCString();
  const rawBase = params.baseUrl?.trim() || 'https://spark-api.xf-yun.com';
  const parsed = new URL(rawBase);
  const host = parsed.host;
  const path = `/${params.apiVersion.replace(/^\/+/, '')}/chat`;

  const sigOrigin = `host: ${host}\ndate: ${dateRfc1123}\nGET ${path} HTTP/1.1`;
  const sigB64 = crypto
    .createHmac('sha256', params.apiSecret)
    .update(sigOrigin, 'utf8')
    .digest('base64');
  const authOrigin = `hmac username="${params.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${sigB64}"`;
  const authB64 = Buffer.from(authOrigin, 'utf8').toString('base64');

  parsed.pathname = path;
  parsed.searchParams.set('authorization', authB64);
  parsed.searchParams.set('date', dateRfc1123);
  parsed.searchParams.set('host', host);
  return parsed.toString();
}
