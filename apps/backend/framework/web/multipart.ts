/**
 * Pure TypeScript RFC 7578 `multipart/form-data` parser and serializer for
 * `/v1/images/edits`, `/v1/audio/transcriptions`, and `/v1/audio/translations`.
 */

export interface MultipartFilePart {
  readonly fieldName: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly data: Buffer;
}

export interface MultipartRawPart {
  readonly kind: 'field' | 'file';
  readonly fieldName: string;
  readonly fileName?: string;
  readonly contentType?: string;
  readonly value?: string;
  readonly data: Buffer;
}

export interface ParsedMultipartForm {
  readonly boundary: string;
  readonly fields: Record<string, string[]>;
  readonly files: MultipartFilePart[];
  readonly parts: MultipartRawPart[];
}

/** Extracts the `boundary` parameter from a `multipart/form-data` Content-Type header. */
export function extractMultipartBoundary(contentType: string): string | null {
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return null;
  }
  const match = /;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
  return boundary !== '' ? boundary : null;
}

function parseContentDisposition(headerValue: string): {
  name: string;
  filename?: string;
} {
  let name = '';
  let filename: string | undefined;

  const nameMatch = /;\s*name=(?:"((?:\\.|[^"\\])*)"|([^\s;]+))/i.exec(
    headerValue,
  );
  if (nameMatch) {
    name = (nameMatch[1] ?? nameMatch[2] ?? '').replace(/\\(.)/g, '$1');
  }

  const filenameStarMatch = /;\s*filename\*=UTF-8''([^;\s]+)/i.exec(
    headerValue,
  );
  const filenameMatch = /;\s*filename=(?:"((?:\\.|[^"\\])*)"|([^\s;]+))/i.exec(
    headerValue,
  );
  if (filenameStarMatch?.[1]) {
    try {
      filename = decodeURIComponent(filenameStarMatch[1]);
    } catch {
      filename = filenameStarMatch[1];
    }
  } else if (filenameMatch) {
    filename = (filenameMatch[1] ?? filenameMatch[2] ?? '').replace(
      /\\(.)/g,
      '$1',
    );
  }

  return {name, filename};
}

function indexOfSubarray(
  haystack: Buffer,
  needle: Buffer,
  fromIndex = 0,
): number {
  if (needle.length === 0) {
    return fromIndex;
  }
  return haystack.indexOf(needle, fromIndex);
}

/** Parses a `multipart/form-data` request body into text fields and binary file parts. */
export function parseMultipartFormData(
  rawBytes: Uint8Array,
  contentType: string,
): ParsedMultipartForm {
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) {
    throw new Error('missing multipart/form-data boundary');
  }

  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const dashBoundary = Buffer.from(`--${boundary}`, 'utf8');
  const crlfSep = Buffer.from('\r\n\r\n', 'utf8');
  const lfSep = Buffer.from('\n\n', 'utf8');

  const fields: Record<string, string[]> = {};
  const files: MultipartFilePart[] = [];
  const parts: MultipartRawPart[] = [];

  let pos = indexOfSubarray(buf, dashBoundary, 0);
  if (pos === -1) {
    throw new Error(
      'malformed multipart/form-data payload: boundary not found',
    );
  }

  while (pos !== -1) {
    const afterBoundary = pos + dashBoundary.length;
    if (afterBoundary >= buf.length) {
      break;
    }

    // Check closing `--boundary--`
    if (
      afterBoundary + 2 <= buf.length &&
      buf[afterBoundary] === 0x2d &&
      buf[afterBoundary + 1] === 0x2d
    ) {
      break;
    }

    // Advance past `\r\n` or `\n` after boundary line
    let partStart = afterBoundary;
    if (
      partStart + 2 <= buf.length &&
      buf[partStart] === 0x0d &&
      buf[partStart + 1] === 0x0a
    ) {
      partStart += 2;
    } else if (partStart < buf.length && buf[partStart] === 0x0a) {
      partStart += 1;
    }

    const nextBoundaryPos = indexOfSubarray(buf, dashBoundary, partStart);
    if (nextBoundaryPos === -1) {
      break;
    }

    // Trim trailing `\r\n` or `\n` right before the next `--boundary`
    let partEnd = nextBoundaryPos;
    if (
      partEnd >= 2 &&
      buf[partEnd - 2] === 0x0d &&
      buf[partEnd - 1] === 0x0a
    ) {
      partEnd -= 2;
    } else if (partEnd >= 1 && buf[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const partSlice = buf.subarray(partStart, partEnd);
    let headerEnd = indexOfSubarray(partSlice, crlfSep, 0);
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = indexOfSubarray(partSlice, lfSep, 0);
      sepLen = 2;
    }
    if (headerEnd === -1) {
      pos = nextBoundaryPos;
      continue;
    }

    const headerText = partSlice.subarray(0, headerEnd).toString('utf8');
    const bodySlice = Buffer.from(partSlice.subarray(headerEnd + sepLen));

    let disposition = '';
    let partContentType = 'application/octet-stream';
    for (const rawLine of headerText.split(/\r?\n/)) {
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx === -1) {
        continue;
      }
      const hName = rawLine.slice(0, colonIdx).trim().toLowerCase();
      const hVal = rawLine.slice(colonIdx + 1).trim();
      if (hName === 'content-disposition') {
        disposition = hVal;
      } else if (hName === 'content-type') {
        partContentType = hVal;
      }
    }

    const {name, filename} = parseContentDisposition(disposition);
    if (name !== '') {
      if (filename !== undefined) {
        const filePart: MultipartFilePart = {
          fieldName: name,
          fileName: filename,
          contentType: partContentType,
          data: bodySlice,
        };
        files.push(filePart);
        parts.push({
          kind: 'file',
          fieldName: name,
          fileName: filename,
          contentType: partContentType,
          data: bodySlice,
        });
      } else {
        const strVal = bodySlice.toString('utf8');
        const existing = fields[name] ?? [];
        existing.push(strVal);
        fields[name] = existing;
        parts.push({
          kind: 'field',
          fieldName: name,
          value: strVal,
          data: bodySlice,
        });
      }
    }

    pos = nextBoundaryPos;
  }

  return {boundary, fields, files, parts};
}

/** Reads the first scalar string value for `fieldName`, or `undefined` if absent. */
export function getFirstMultipartField(
  form: ParsedMultipartForm,
  fieldName: string,
): string | undefined {
  const values = form.fields[fieldName];
  return values && values.length > 0 ? values[0] : undefined;
}

/**
 * Re-serializes a parsed `multipart/form-data` form while overriding or deleting specific text fields
 * (for example replacing `model` with the mapped upstream model or removing `group`).
 */
export function rebuildMultipartWithFieldOverrides(
  form: ParsedMultipartForm,
  overrides: Readonly<Record<string, string | null | undefined>>,
): {body: Buffer; contentType: string} {
  const boundary = form.boundary;
  const chunks: Buffer[] = [];
  const emittedOverrides = new Set<string>();

  for (const part of form.parts) {
    if (
      part.kind === 'field' &&
      Object.prototype.hasOwnProperty.call(overrides, part.fieldName)
    ) {
      const replacement = overrides[part.fieldName];
      if (
        replacement === null ||
        replacement === undefined ||
        emittedOverrides.has(part.fieldName)
      ) {
        continue;
      }
      emittedOverrides.add(part.fieldName);
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${part.fieldName.replace(/"/g, '\\"')}"\r\n\r\n${replacement}\r\n`,
          'utf8',
        ),
      );
      continue;
    }

    if (part.kind === 'file') {
      const safeName = part.fieldName.replace(/"/g, '\\"');
      const safeFile = (part.fileName ?? 'blob').replace(/"/g, '\\"');
      const ct = part.contentType || 'application/octet-stream';
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFile}"\r\nContent-Type: ${ct}\r\n\r\n`,
          'utf8',
        ),
      );
      chunks.push(part.data);
      chunks.push(Buffer.from('\r\n', 'utf8'));
    } else {
      const safeName = part.fieldName.replace(/"/g, '\\"');
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n`,
          'utf8',
        ),
      );
      chunks.push(part.data);
      chunks.push(Buffer.from('\r\n', 'utf8'));
    }
  }

  for (const [key, val] of Object.entries(overrides)) {
    if (val !== null && val !== undefined && !emittedOverrides.has(key)) {
      const safeName = key.replace(/"/g, '\\"');
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${val}\r\n`,
          'utf8',
        ),
      );
    }
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
