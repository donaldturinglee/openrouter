import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';

/** Maximum JS plugin source size (`8 MiB`, `ROADMAP.md:376`). */
export const MAX_PLUGIN_SOURCE_BYTES = 8 * 1024 * 1024;

/** Maximum sidecar icon data URI length (`512 KiB`, ~384 KiB binary image, `ROADMAP.md:376`). */
export const MAX_PLUGIN_ICON_DATA_URI_BYTES = 512 * 1024;

/** Maximum extracted `mediaText` / `media.text` byte size (`1 MiB`, `ROADMAP.md:377, 381`). */
export const MAX_MEDIA_TEXT_BYTES = 1024 * 1024;

/** Exact 4 supported `requiredCapabilities` (`ROADMAP.md:377`). */
export const SUPPORTED_PLUGIN_CAPABILITIES = new Set<string>([
  'json-clone@1',
  'submit-sse-delta@1',
  'json-order@1',
  'duration-auto@1',
]);

/** Built-in factory plugin keys protected from third-party/community marketplace collisions (`ROADMAP.md:379, 383, 393`). */
export const BUILTIN_FACTORY_PLUGIN_KEYS = new Set<string>([
  // 6 built-in request-processing plugins
  'request-filter',
  'content-moderation',
  'request-redact',
  'auto-reasoning',
  'image-compress',
  'param-override',
  // 2 host protocol bridges
  'openai_responses',
  'openai_image',
  // 11 built-in async task drivers
  'sora',
  'kling',
  'vidu',
  'sunoapi',
  'alibaba',
  'doubao',
  'google',
  'hailuo',
  'jimeng',
  'vertex-ai',
  'xai',
]);

// ============================================================================
// 1. Natively Cached Aho-Corasick Multi-Pattern Automaton (`utils.keywords`)
// ============================================================================

interface AcNode {
  readonly next: Map<number, number>;
  fail: number;
  dictLink: number;
  outputs: number[];
}

export interface KeywordMatch {
  readonly keyword: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Deterministic UTF-16 code-unit Aho-Corasick multi-pattern matcher (`ROADMAP.md:377, 383`).
 */
export class AhoCorasickMatcher {
  private readonly keywords: readonly string[];
  private readonly caseInsensitive: boolean;
  private readonly nodes: AcNode[];
  /** Maximum UTF-16 length across all patterns (used for streaming hold-back window sizing!). */
  readonly maxKeywordLength: number;

  constructor(rawKeywords: readonly string[], caseInsensitive = true) {
    this.caseInsensitive = caseInsensitive;
    const deduped = [
      ...new Set(
        rawKeywords
          .map((k) => (caseInsensitive ? k.toLowerCase() : k))
          .filter((k) => k.length > 0),
      ),
    ];
    this.keywords = deduped;
    this.maxKeywordLength = deduped.reduce(
      (acc, k) => Math.max(acc, k.length),
      0,
    );

    this.nodes = [{next: new Map(), fail: 0, dictLink: 0, outputs: []}];

    // 1. Build trie
    for (let kwIdx = 0; kwIdx < deduped.length; kwIdx += 1) {
      const kw = deduped[kwIdx]!;
      let cur = 0;
      for (let i = 0; i < kw.length; i += 1) {
        const ch = kw.charCodeAt(i);
        let nxt = this.nodes[cur]!.next.get(ch);
        if (nxt === undefined) {
          nxt = this.nodes.length;
          this.nodes.push({next: new Map(), fail: 0, dictLink: 0, outputs: []});
          this.nodes[cur]!.next.set(ch, nxt);
        }
        cur = nxt;
      }
      this.nodes[cur]!.outputs.push(kwIdx);
    }

    // 2. BFS failure links & dictionary suffix links
    const queue: number[] = [];
    for (const child of this.nodes[0]!.next.values()) {
      this.nodes[child]!.fail = 0;
      this.nodes[child]!.dictLink = 0;
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      const uNode = this.nodes[u]!;
      for (const [ch, v] of uNode.next.entries()) {
        let f = uNode.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) {
          f = this.nodes[f]!.fail;
        }
        const failTarget = this.nodes[f]!.next.get(ch) ?? 0;
        const vNode = this.nodes[v]!;
        vNode.fail = failTarget;
        vNode.dictLink =
          this.nodes[failTarget]!.outputs.length > 0
            ? failTarget
            : this.nodes[failTarget]!.dictLink;
        queue.push(v);
      }
    }
  }

  containsAny(text: string): boolean {
    if (this.keywords.length === 0 || text.length === 0) {
      return false;
    }
    const hay = this.caseInsensitive ? text.toLowerCase() : text;
    let state = 0;
    for (let i = 0; i < hay.length; i += 1) {
      const ch = hay.charCodeAt(i);
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) {
        state = this.nodes[state]!.fail;
      }
      state = this.nodes[state]!.next.get(ch) ?? 0;
      if (
        this.nodes[state]!.outputs.length > 0 ||
        this.nodes[state]!.dictLink !== 0
      ) {
        return true;
      }
    }
    return false;
  }

  findAll(text: string): KeywordMatch[] {
    if (this.keywords.length === 0 || text.length === 0) {
      return [];
    }
    const hay = this.caseInsensitive ? text.toLowerCase() : text;
    const matches: KeywordMatch[] = [];
    let state = 0;
    for (let i = 0; i < hay.length; i += 1) {
      const ch = hay.charCodeAt(i);
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) {
        state = this.nodes[state]!.fail;
      }
      state = this.nodes[state]!.next.get(ch) ?? 0;

      let outState = state;
      while (outState !== 0) {
        const node = this.nodes[outState]!;
        for (const kwIdx of node.outputs) {
          const kw = this.keywords[kwIdx]!;
          const end = i + 1;
          const start = end - kw.length;
          matches.push({
            keyword: text.slice(start, end),
            start,
            end,
          });
        }
        outState = node.dictLink;
      }
    }
    matches.sort((a, b) => a.start - b.start || b.end - a.end);
    return matches;
  }

  replaceAll(text: string, mask = '***'): {text: string; count: number} {
    const matches = this.findAll(text);
    if (matches.length === 0) {
      return {text, count: 0};
    }
    // Merge/select non-overlapping leftmost-longest spans
    const spans: Array<{start: number; end: number}> = [];
    let cursor = 0;
    for (const m of matches) {
      if (m.start >= cursor) {
        spans.push({start: m.start, end: m.end});
        cursor = m.end;
      }
    }
    let out = '';
    let prev = 0;
    for (const sp of spans) {
      out += text.slice(prev, sp.start) + mask;
      prev = sp.end;
    }
    out += text.slice(prev);
    return {text: out, count: spans.length};
  }
}

const AC_CACHE = new Map<string, AhoCorasickMatcher>();
const MAX_AC_CACHE_ENTRIES = 128;

export function getCachedAhoCorasickMatcher(
  keywords: readonly string[],
  caseInsensitive = true,
): AhoCorasickMatcher {
  const sig = crypto
    .createHash('sha256')
    .update(
      `${caseInsensitive ? 'i' : 's'}:${JSON.stringify(keywords)}`,
      'utf8',
    )
    .digest('hex');
  const existing = AC_CACHE.get(sig);
  if (existing) {
    AC_CACHE.delete(sig);
    AC_CACHE.set(sig, existing);
    return existing;
  }
  const built = new AhoCorasickMatcher(keywords, caseInsensitive);
  if (AC_CACHE.size >= MAX_AC_CACHE_ENTRIES) {
    const oldest = AC_CACHE.keys().next().value;
    if (oldest !== undefined) {
      AC_CACHE.delete(oldest);
    }
  }
  AC_CACHE.set(sig, built);
  return built;
}

// ============================================================================
// 2. Host Utility Implementations (`utils.*`, `ROADMAP.md:377`)
// ============================================================================

export function hostSha256Hex(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hostHmacSha256Hex(
  key: string | Uint8Array,
  data: string | Uint8Array,
): string {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

export function hostSignRs256Base64Url(
  privateKeyPem: string,
  data: string | Uint8Array,
): string {
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  signer.end();
  return signer.sign(privateKeyPem).toString('base64url');
}

export function hostJwtSignHs256(
  secret: string,
  claims: Record<string, unknown>,
  headerExtra?: Record<string, unknown>,
): string {
  const header = {alg: 'HS256', typ: 'JWT', ...(headerExtra ?? {})};
  const h64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signingInput = `${h64}.${p64}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return `${signingInput}.${sig}`;
}

/**
 * VolcEngine / AWS SigV4 request signer (`utils.volcSignV4`, `ROADMAP.md:377`).
 */
export function hostVolcSignV4(params: {
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  service: string;
  method: string;
  path?: string;
  query?: Record<string, string> | string;
  headers?: Record<string, string>;
  body?: string;
  timestampIso?: string;
}): {
  authorization: string;
  xDate: string;
  xContentSha256: string;
  signedHeaders: string;
} {
  const region = params.region?.trim() || 'cn-north-1';
  const method = params.method.trim().toUpperCase();
  const uriPath = params.path?.trim() || '/';
  const iso =
    params.timestampIso?.trim() ||
    new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const shortDate = iso.slice(0, 8);
  const bodyHash = hostSha256Hex(params.body ?? '');

  let canonicalQuery = '';
  if (typeof params.query === 'string') {
    const sp = new URLSearchParams(params.query);
    canonicalQuery = [...sp.entries()]
      .sort(([a, av], [b, bv]) =>
        a === b ? av.localeCompare(bv) : a.localeCompare(b),
      )
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
  } else if (params.query) {
    canonicalQuery = Object.entries(params.query)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
  }

  const lowerHeaders: Record<string, string> = {
    'x-date': iso,
    'x-content-sha256': bodyHash,
  };
  for (const [hk, hv] of Object.entries(params.headers ?? {})) {
    lowerHeaders[hk.trim().toLowerCase()] = String(hv).trim();
  }
  const sortedHeaderKeys = Object.keys(lowerHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${lowerHeaders[k]}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method,
    uriPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join('\n');

  const credentialScope = `${shortDate}/${region}/${params.service}/request`;
  const stringToSign = [
    'HMAC-SHA256',
    iso,
    credentialScope,
    hostSha256Hex(canonicalRequest),
  ].join('\n');

  const hmacRaw = (key: Buffer | string, msg: string): Buffer =>
    crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
  const kDate = hmacRaw(params.secretAccessKey, shortDate);
  const kRegion = hmacRaw(kDate, region);
  const kService = hmacRaw(kRegion, params.service);
  const kSigning = hmacRaw(kService, 'request');
  const signature = hmacRaw(kSigning, stringToSign).toString('hex');

  return {
    authorization: `HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    xDate: iso,
    xContentSha256: bodyHash,
    signedHeaders,
  };
}

function unescapeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractTextFromPdfBuffer(buf: Buffer): string {
  const chunks: string[] = [];
  const collectLiterals = (raw: string) => {
    const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = tjRegex.exec(raw)) !== null) {
      chunks.push(
        m[1]!
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\\(/g, '(')
          .replace(/\\\)/g, ')')
          .replace(/\\\\/g, '\\'),
      );
    }
    const tjArrRegex = /\[([^\]]+)\]\s*TJ/g;
    while ((m = tjArrRegex.exec(raw)) !== null) {
      const inner = m[1]!;
      const litRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
      let lm: RegExpExecArray | null;
      const lineParts: string[] = [];
      while ((lm = litRegex.exec(inner)) !== null) {
        lineParts.push(lm[1]!);
      }
      if (lineParts.length > 0) {
        chunks.push(lineParts.join(''));
      }
    }
  };

  const latin1 = buf.toString('latin1');
  collectLiterals(latin1);

  // Also decompress FlateDecode streams if present
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm: RegExpExecArray | null;
  while ((sm = streamRegex.exec(latin1)) !== null) {
    try {
      const inflated = zlib
        .inflateSync(Buffer.from(sm[1]!, 'latin1'), {
          maxOutputLength: MAX_MEDIA_TEXT_BYTES,
        })
        .toString('latin1');
      collectLiterals(inflated);
    } catch {
      // Ignore non-flate or image streams
    }
  }
  return chunks.join('\n').trim();
}

function extractTextFromDocxZipBuffer(buf: Buffer): string {
  // Scan ZIP local file headers (`PK\x03\x04`) for `word/document.xml`
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (
      buf[offset] !== 0x50 ||
      buf[offset + 1] !== 0x4b ||
      buf[offset + 2] !== 0x03 ||
      buf[offset + 3] !== 0x04
    ) {
      offset += 1;
      continue;
    }
    const compressionMethod = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLen + extraLen;
    if (dataStart > buf.length) {
      break;
    }
    const entryName = buf
      .subarray(nameStart, nameStart + fileNameLen)
      .toString('utf8');
    const dataEnd = Math.min(buf.length, dataStart + compressedSize);
    if (entryName === 'word/document.xml') {
      const slice = buf.subarray(dataStart, dataEnd);
      const xmlBuf =
        compressionMethod === 8
          ? zlib.inflateRawSync(slice, {maxOutputLength: MAX_MEDIA_TEXT_BYTES})
          : slice;
      const xml = xmlBuf.toString('utf8');
      const paragraphs = xml.split(/<\/w:p>/i);
      const lines: string[] = [];
      for (const p of paragraphs) {
        const runs: string[] = [];
        const wtRegex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/gi;
        let wm: RegExpExecArray | null;
        while ((wm = wtRegex.exec(p)) !== null) {
          runs.push(unescapeXmlEntities(wm[1]!));
        }
        if (runs.length > 0) {
          lines.push(runs.join(''));
        }
      }
      return lines.join('\n').trim();
    }
    offset = Math.max(offset + 4, dataEnd);
  }
  return '';
}

/**
 * Extracts UTF-8, PDF, or DOCX text from media bytes (`utils.mediaText`, capped at `1 MiB`, `ROADMAP.md:377, 381`).
 */
export function extractMediaText(
  input: Uint8Array | Buffer | string,
  mimeOrName = 'text/plain',
): string {
  const buf =
    typeof input === 'string'
      ? Buffer.from(input, 'utf8')
      : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const hint = mimeOrName.trim().toLowerCase();

  let extracted: string;
  if (
    hint.includes('pdf') ||
    (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-')
  ) {
    extracted = extractTextFromPdfBuffer(buf);
  } else if (
    hint.includes('wordprocessingml') ||
    hint.endsWith('.docx') ||
    (buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      buf[2] === 0x03 &&
      buf[3] === 0x04)
  ) {
    extracted = extractTextFromDocxZipBuffer(buf);
  } else {
    extracted = buf.toString('utf8');
  }

  const outBuf = Buffer.from(extracted, 'utf8');
  if (outBuf.byteLength > MAX_MEDIA_TEXT_BYTES) {
    return outBuf.subarray(0, MAX_MEDIA_TEXT_BYTES).toString('utf8');
  }
  return extracted;
}

/** Opaque file reference helpers (`request_file:<field>[#<index>]`, `__fileRef`, `$file`, `[media:N]`, `ROADMAP.md:377`). */
export function formatOpaqueFileRef(field: string, index?: number): string {
  return index !== undefined
    ? `request_file:${field}#${index}`
    : `request_file:${field}`;
}

export function parseOpaqueFileRef(
  raw: string,
): {field: string; index?: number} | null {
  const m = /^request_file:([A-Za-z0-9_.-]+)(?:#(\d+))?$/.exec(raw.trim());
  if (!m) {
    return null;
  }
  return m[2] !== undefined
    ? {field: m[1]!, index: Number(m[2])}
    : {field: m[1]!};
}

// ============================================================================
// 3. Static JS Plugin Source, Icon, Marketplace Key, & Docs Validation (`ROADMAP.md:376-379, 393`)
// ============================================================================

export class PluginValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PluginValidationError';
    this.code = code;
  }
}

interface JsLexToken {
  readonly type: 'ident' | 'punct';
  readonly value: string;
  readonly line: number;
}

const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '/',
  '%',
  '~',
  '^',
  '<',
  '>',
]);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'yield',
]);

/**
 * Lexical JS scanner that accurately skips single-line/multi-line comments, single/double/template
 * string literals (recursively scanning `${...}` expressions!), and regex literals, then statically
 * rejects `async`, `await`, `import`, and `export ... from` (`ROADMAP.md:376`).
 */
export function validateJsPluginSourceStatic(source: string): void {
  const byteLen = Buffer.byteLength(source, 'utf8');
  if (byteLen === 0) {
    throw new PluginValidationError(
      'PLUGIN_SOURCE_EMPTY',
      'Plugin source code cannot be empty',
    );
  }
  if (byteLen > MAX_PLUGIN_SOURCE_BYTES) {
    throw new PluginValidationError(
      'PLUGIN_SOURCE_TOO_LARGE',
      `Plugin source exceeds 8 MiB limit (${byteLen} bytes)`,
    );
  }

  const tokens: JsLexToken[] = [];
  let i = 0;
  let line = 1;
  const templateBraceDepthStack: number[] = [];
  let braceDepth = 0;

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.type === 'punct') {
      return REGEX_PRECEDING_PUNCT.has(prev.value);
    }
    return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  };

  const skipTemplateLiteralTail = (): void => {
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === '\\') {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (ch === '`') {
        i += 1;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        templateBraceDepthStack.push(braceDepth);
        braceDepth += 1;
        tokens.push({type: 'punct', value: '{', line});
        return;
      }
      i += 1;
    }
  };

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    // Multi-line comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === '*' && source[i + 1] === '/')
      ) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        const c = source[i]!;
        if (c === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (c === '\n') line += 1;
        i += 1;
        if (c === quote) break;
      }
      tokens.push({type: 'punct', value: 'STR', line});
      continue;
    }

    // Template literal
    if (ch === '`') {
      i += 1;
      skipTemplateLiteralTail();
      tokens.push({type: 'punct', value: 'STR', line});
      continue;
    }

    // Template `${ ... }` closing brace
    if (
      ch === '}' &&
      templateBraceDepthStack.length > 0 &&
      braceDepth - 1 ===
        templateBraceDepthStack[templateBraceDepthStack.length - 1]
    ) {
      braceDepth -= 1;
      templateBraceDepthStack.pop();
      i += 1;
      skipTemplateLiteralTail();
      tokens.push({type: 'punct', value: 'STR', line});
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const c = source[i]!;
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i += 1;
          while (i < source.length && /[a-z]/i.test(source[i]!)) {
            i += 1;
          }
          break;
        } else if (c === '\n') {
          line += 1;
          break;
        }
        i += 1;
      }
      tokens.push({type: 'punct', value: 'REGEX', line});
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) {
        i += 1;
      }
      tokens.push({type: 'ident', value: source.slice(start, i), line});
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < source.length && /[0-9a-fA-FxXoObB._eE+-]/.test(source[i]!)) {
        i += 1;
      }
      tokens.push({type: 'punct', value: 'NUM', line});
      continue;
    }

    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    tokens.push({type: 'punct', value: ch, line});
    i += 1;
  }

  // Enforce static ban on `async`, `await`, `import`, and `export ... from` (`ROADMAP.md:376`)
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    if (tok.type !== 'ident') continue;

    // Ignore property accesses (`obj.async`, `obj.import`)
    const prev = tokens[idx - 1];
    if (prev && prev.type === 'punct' && prev.value === '.') {
      continue;
    }

    if (tok.value === 'async') {
      throw new PluginValidationError(
        'PLUGIN_FORBIDDEN_ASYNC',
        `Forbidden "async" keyword at line ${tok.line}: plugins execute synchronously in the sandbox`,
      );
    }
    if (tok.value === 'await') {
      throw new PluginValidationError(
        'PLUGIN_FORBIDDEN_AWAIT',
        `Forbidden "await" keyword at line ${tok.line}: plugins execute synchronously in the sandbox`,
      );
    }
    if (tok.value === 'import') {
      throw new PluginValidationError(
        'PLUGIN_FORBIDDEN_IMPORT',
        `Forbidden "import" syntax at line ${tok.line}: external module imports are disallowed`,
      );
    }
    if (tok.value === 'export') {
      // Scan ahead up to `;` or newline-equivalent statement boundary for `export ... from 'mod'`
      for (let j = idx + 1; j < Math.min(tokens.length, idx + 40); j += 1) {
        const look = tokens[j]!;
        if (look.type === 'punct' && look.value === ';') {
          break;
        }
        if (
          look.type === 'ident' &&
          look.value === 'from' &&
          tokens[j + 1]?.value === 'STR'
        ) {
          throw new PluginValidationError(
            'PLUGIN_FORBIDDEN_EXPORT_FROM',
            `Forbidden "export ... from" re-export at line ${look.line}`,
          );
        }
      }
    }
  }
}

/**
 * Validates sidecar icon data URI (`<= 512 KiB`, strict SVG rejection — NOT cleaning — of scripts,
 * `foreignObject`, event handlers, directives, processing instructions, or external references, `ROADMAP.md:376`).
 */
export function validatePluginIconDataUri(icon: string | undefined): void {
  if (!icon || icon.trim() === '') {
    return;
  }
  const trimmed = icon.trim();
  const byteLen = Buffer.byteLength(trimmed, 'utf8');
  if (byteLen > MAX_PLUGIN_ICON_DATA_URI_BYTES) {
    throw new PluginValidationError(
      'PLUGIN_ICON_TOO_LARGE',
      `Plugin icon data URI exceeds 512 KiB limit (${byteLen} bytes)`,
    );
  }

  const m =
    /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml))(;charset=[^;,]+)?(;base64)?,([\s\S]+)$/i.exec(
      trimmed,
    );
  if (!m) {
    throw new PluginValidationError(
      'PLUGIN_ICON_INVALID_DATA_URI',
      'Plugin icon must be a valid image data URI (png, jpeg, webp, gif, or svg+xml)',
    );
  }

  const mime = m[1]!.toLowerCase();
  const isBase64 = Boolean(m[3]);
  const payload = m[4]!;

  if (mime === 'image/svg+xml') {
    const svgText = isBase64
      ? Buffer.from(payload, 'base64').toString('utf8')
      : decodeURIComponent(payload);

    // 1. Processing instructions (`<?xml...?>`, `<?xml-stylesheet...?>`, etc.)
    if (/<\?/.test(svgText)) {
      throw new PluginValidationError(
        'PLUGIN_SVG_PROCESSING_INSTRUCTION',
        'SVG icon rejected: processing instructions (<?...?>) are forbidden',
      );
    }
    // 2. Directives (`<!DOCTYPE`, `<!ENTITY`, `<![CDATA[`, etc. — everything starting with `<!` except `<!--` comments)
    const strippedComments = svgText.replace(/<!--[\s\S]*?-->/g, '');
    if (/<!/.test(strippedComments)) {
      throw new PluginValidationError(
        'PLUGIN_SVG_DIRECTIVE',
        'SVG icon rejected: XML/DTD directives (<!DOCTYPE / <!ENTITY) are forbidden',
      );
    }
    // 3. `<script>` or `<foreignObject>` elements
    if (/<\s*\/?\s*script\b/i.test(strippedComments)) {
      throw new PluginValidationError(
        'PLUGIN_SVG_SCRIPT',
        'SVG icon rejected: <script> tags are forbidden',
      );
    }
    if (/<\s*\/?\s*foreignObject\b/i.test(strippedComments)) {
      throw new PluginValidationError(
        'PLUGIN_SVG_FOREIGN_OBJECT',
        'SVG icon rejected: <foreignObject> elements are forbidden',
      );
    }
    // 4. Event-handler attributes (`onload=`, `onclick=`, `onerror=`, etc.)
    if (/\bon[a-z]+\s*=/i.test(strippedComments)) {
      throw new PluginValidationError(
        'PLUGIN_SVG_EVENT_HANDLER',
        'SVG icon rejected: inline event-handler attributes (on*=) are forbidden',
      );
    }
    // 5. External references (`href="http..."`, `xlink:href="//..."`, `javascript:`, `url(http...)`)
    if (
      /(?:xlink:href|href|src)\s*=\s*["']\s*(?:https?:|\/\/|javascript:|data:)/i.test(
        strippedComments,
      ) ||
      /url\(\s*["']?\s*(?:https?:|\/\/|javascript:|data:)/i.test(
        strippedComments,
      ) ||
      /@import\b/i.test(strippedComments)
    ) {
      throw new PluginValidationError(
        'PLUGIN_SVG_EXTERNAL_REF',
        'SVG icon rejected: external or non-fragment URI references are forbidden',
      );
    }
  }
}

/**
 * Validates `requiredCapabilities` (`ROADMAP.md:377`).
 */
export function validatePluginCapabilities(params: {
  requiredCapabilities?: readonly string[];
  submitResponseTypes?: readonly string[];
}): void {
  for (const cap of params.requiredCapabilities ?? []) {
    if (!SUPPORTED_PLUGIN_CAPABILITIES.has(cap)) {
      throw new PluginValidationError(
        'PLUGIN_UNSUPPORTED_CAPABILITY',
        `Unsupported plugin capability "${cap}"`,
      );
    }
    if (cap === 'submit-sse-delta@1') {
      const types = params.submitResponseTypes ?? [];
      if (!types.includes('sse')) {
        throw new PluginValidationError(
          'PLUGIN_CAPABILITY_REQUIRES_SSE',
          'Capability "submit-sse-delta@1" requires "sse" in submitResponseTypes',
        );
      }
    }
  }
}

/**
 * Validates plugin key naming rules by install origin (`ROADMAP.md:379`):
 * - Installs from `community` or `third_party` marketplace sources MUST contain `_` (`<author>_<name>`)
 *   and MUST NOT match any built-in key.
 * - `manual`, `factory`, and `official` sources skip the underscore check.
 */
export function validatePluginKeyForOrigin(
  key: string,
  origin:
    'factory' | 'manual' | 'official' | 'github' | 'community' | 'third_party',
): void {
  const trimmed = key.trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,126}$/.test(trimmed)) {
    throw new PluginValidationError(
      'PLUGIN_INVALID_KEY',
      `Invalid plugin key "${key}": must match /^[a-z0-9][a-z0-9_-]{1,126}$/`,
    );
  }
  if (origin === 'community' || origin === 'third_party') {
    if (BUILTIN_FACTORY_PLUGIN_KEYS.has(trimmed)) {
      throw new PluginValidationError(
        'PLUGIN_KEY_BUILTIN_COLLISION',
        `Marketplace plugin key "${trimmed}" cannot collide with a built-in plugin key`,
      );
    }
    if (
      !trimmed.includes('_') ||
      !/^[a-z0-9][a-z0-9-]*_[a-z0-9][a-z0-9_-]*$/.test(trimmed)
    ) {
      throw new PluginValidationError(
        'PLUGIN_KEY_NAMESPACE_REQUIRED',
        `Community/third-party marketplace plugin key "${trimmed}" must contain "_" (<author>_<name>)`,
      );
    }
  }
}

/** Validates CommonMark `README.md` and structured `CHANGELOG.md` for marketplace packages (`ROADMAP.md:393`). */
export function validateMarketplaceDocs(params: {
  readme?: string;
  changelog?: string;
}): void {
  if (params.readme !== undefined && params.readme.trim() !== '') {
    if (/<\s*script\b/i.test(params.readme)) {
      throw new PluginValidationError(
        'PLUGIN_README_INVALID',
        'README.md must be safe CommonMark without <script> tags',
      );
    }
    if (!/^#\s+\S+/m.test(params.readme)) {
      throw new PluginValidationError(
        'PLUGIN_README_MISSING_HEADING',
        'README.md must contain a top-level CommonMark heading (# Title)',
      );
    }
  }
  if (params.changelog !== undefined && params.changelog.trim() !== '') {
    if (!/^##\s+\[?\d+\.\d+\.\d+\]?/m.test(params.changelog)) {
      throw new PluginValidationError(
        'PLUGIN_CHANGELOG_INVALID',
        'CHANGELOG.md must contain structured version headings (## [x.y.z] or ## x.y.z)',
      );
    }
  }
}
