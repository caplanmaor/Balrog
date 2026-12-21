import zlib from 'node:zlib';
import type { HeaderPairs, Target } from './types.js';

/** Finds the end of an HTTP head. Accepts CRLF or bare LF so hand-typed text parses. */
export function findHeadEnd(buf: Buffer): { headEnd: number; bodyStart: number } | null {
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  if (crlf === -1 && lf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { headEnd: crlf, bodyStart: crlf + 4 };
  return { headEnd: lf, bodyStart: lf + 2 };
}

export function parseHeaderLines(lines: string[]): HeaderPairs {
  const out: HeaderPairs = [];
  for (const line of lines) {
    if (!line) continue;
    const i = line.indexOf(':');
    if (i === -1) out.push([line, '']);
    else out.push([line.slice(0, i), line.slice(i + 1).trim()]);
  }
  return out;
}

export interface ParsedRequest {
  method: string;
  target: string;
  version: string;
  headers: HeaderPairs;
  body: Buffer;
}

/** Lenient parse for display, scope checks and pins. Never used to rebuild what is sent. */
export function parseRequest(raw: Buffer | string): ParsedRequest {
  const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
  const end = findHeadEnd(buf);
  const head = (end ? buf.subarray(0, end.headEnd) : buf).toString('latin1');
  const body = end ? buf.subarray(end.bodyStart) : Buffer.alloc(0);
  const lines = head.split(/\r?\n/);
  const [method = '', target = '', version = ''] = (lines.shift() ?? '').split(' ');
  return { method, target, version, headers: parseHeaderLines(lines), body };
}

export const header = (h: HeaderPairs, name: string): string | undefined => {
  const n = name.toLowerCase();
  return h.find(([k]) => k.toLowerCase() === n)?.[1];
};

export function urlOf(target: Target, requestTarget: string): string {
  if (/^https?:\/\//i.test(requestTarget)) return requestTarget;
  const def = target.scheme === 'https' ? 443 : 80;
  const port = target.port === def ? '' : `:${target.port}`;
  const path = requestTarget.startsWith('/') ? requestTarget : `/${requestTarget}`;
  return `${target.scheme}://${target.host}${port}${path}`;
}

/**
 * Prepares typed text for the wire. Both steps are optional so a tester can send
 * deliberately malformed requests byte for byte.
 */
export function prepareRaw(
  text: string,
  opts: { fixLineEndings?: boolean; updateContentLength?: boolean } = {},
): Buffer {
  const { fixLineEndings = true, updateContentLength = true } = opts;
  let buf = Buffer.from(text, 'utf8');
  if (!fixLineEndings && !updateContentLength) return buf;
  let end = findHeadEnd(buf);
  if (!end) {
    // No blank line yet: treat everything as the head.
    buf = Buffer.concat([Buffer.from(text.replace(/\r?\n*$/, ''), 'utf8'), Buffer.from('\n\n')]);
    end = findHeadEnd(buf)!;
  }
  let head = buf.subarray(0, end.headEnd).toString('utf8');
  const body = buf.subarray(end.bodyStart);
  if (updateContentLength) {
    const lines = head.split(/\r?\n/);
    const idx = lines.findIndex((l, i) => i > 0 && /^content-length\s*:/i.test(l));
    const chunked = lines.some((l) => /^transfer-encoding\s*:.*chunked/i.test(l));
    if (idx !== -1) lines[idx] = `${lines[idx].split(':')[0]}: ${body.length}`;
    else if (body.length > 0 && !chunked) lines.push(`Content-Length: ${body.length}`);
    head = lines.join(head.includes('\r\n') ? '\r\n' : '\n');
  }
  if (fixLineEndings) head = head.replace(/\r?\n/g, '\r\n');
  const sep = fixLineEndings || head.includes('\r\n') ? '\r\n\r\n' : '\n\n';
  return Buffer.concat([Buffer.from(head + sep, 'utf8'), body]);
}

export function decodeBody(body: Buffer, headers: HeaderPairs): Buffer {
  const enc = (header(headers, 'content-encoding') ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  let out = body;
  try {
    for (const e of enc.reverse()) {
      if (e === 'gzip' || e === 'x-gzip') out = zlib.gunzipSync(out);
      else if (e === 'deflate') {
        try { out = zlib.inflateSync(out); } catch { out = zlib.inflateRawSync(out); }
      } else if (e === 'br') out = zlib.brotliDecompressSync(out);
      else if (e === 'zstd' && (zlib as any).zstdDecompressSync) out = (zlib as any).zstdDecompressSync(out);
    }
  } catch {
    return body;
  }
  return out;
}

export function dechunk(buf: Buffer): { body: Buffer; complete: boolean } {
  const parts: Buffer[] = [];
  let pos = 0;
  for (;;) {
    const nl = buf.indexOf('\r\n', pos);
    if (nl === -1) return { body: Buffer.concat(parts), complete: false };
    const size = parseInt(buf.subarray(pos, nl).toString('latin1').split(';')[0].trim(), 16);
    if (Number.isNaN(size)) return { body: Buffer.concat(parts), complete: false };
    const start = nl + 2;
    if (size === 0) {
      // Trailers end with a blank line.
      const done = buf.indexOf('\r\n\r\n', nl) !== -1 || buf.subarray(start, start + 2).toString() === '\r\n';
      return { body: Buffer.concat(parts), complete: done };
    }
    if (buf.length < start + size + 2) {
      parts.push(buf.subarray(start, Math.min(buf.length, start + size)));
      return { body: Buffer.concat(parts), complete: false };
    }
    parts.push(buf.subarray(start, start + size));
    pos = start + size + 2;
  }
}

export function looksText(buf: Buffer, mime?: string | null): boolean {
  if (mime && /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql)|.*\+(json|xml))/i.test(mime)) return true;
  const sample = buf.subarray(0, 512);
  for (const b of sample) if (b === 0) return false;
  return true;
}

export function headText(startLine: string, headers: HeaderPairs): string {
  return [startLine, ...headers.map(([k, v]) => `${k}: ${v}`)].join('\r\n');
}

/**
 * Splits a request into named fields so one value can be pinned while the rest stays editable.
 * Keys: `method`, `path`, `query:<name>`, `header:<name>`, `body:<name>` (form or top-level JSON) or `body`.
 */
export function fieldsOf(raw: string): Record<string, string> {
  const req = parseRequest(raw);
  const out: Record<string, string> = { method: req.method };
  const q = req.target.indexOf('?');
  out.path = q === -1 ? req.target : req.target.slice(0, q);
  const add = (prefix: string, name: string, value: string) => {
    let key = `${prefix}:${name}`;
    for (let n = 2; key in out; n++) key = `${prefix}:${name}#${n}`;
    out[key] = value;
  };
  if (q !== -1) for (const part of req.target.slice(q + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    add('query', eq === -1 ? part : part.slice(0, eq), eq === -1 ? '' : part.slice(eq + 1));
  }
  for (const [k, v] of req.headers) {
    if (k.toLowerCase() === 'content-length') continue;
    add('header', k.toLowerCase(), v);
  }
  const body = req.body.toString('utf8');
  const ct = (header(req.headers, 'content-type') ?? '').toLowerCase();
  if (body) {
    let done = false;
    if (ct.includes('json') || /^\s*\{/.test(body)) {
      try {
        const obj = JSON.parse(body);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const [k, v] of Object.entries(obj)) add('body', k, JSON.stringify(v));
          done = true;
        }
      } catch { /* fall through */ }
    }
    if (!done && ct.includes('x-www-form-urlencoded')) {
      for (const part of body.split('&')) {
        const eq = part.indexOf('=');
        add('body', eq === -1 ? part : part.slice(0, eq), eq === -1 ? '' : part.slice(eq + 1));
      }
      done = true;
    }
    if (!done) out.body = body;
  }
  return out;
}

export function changedFields(before: string, after: string): string[] {
  const a = fieldsOf(before), b = fieldsOf(after);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]);
}
