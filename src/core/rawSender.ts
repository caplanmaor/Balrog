import net from 'node:net';
import tls from 'node:tls';
import type { HeaderPairs, Target } from './types.js';
import { dechunk, decodeBody, findHeadEnd, header, parseHeaderLines } from './httpText.js';

export interface RawResponse {
  status: number | null;
  statusLine: string;
  headers: HeaderPairs;
  /** Body with transfer and content encodings removed, for reading. */
  body: Buffer;
  /** Every byte the server sent. */
  raw: Buffer;
  durationMs: number;
  /** Why the server's certificate is not trusted, when it is not. The request is sent all the same. */
  tlsError?: string;
  error: string | null;
}

const MAX_RESPONSE = 50 * 1024 * 1024;

/**
 * Writes the given bytes to the socket unchanged and reads one HTTP/1 response.
 * No HTTP library sits in between, so malformed requests reach the server as typed.
 */
export function sendRaw(target: Target, bytes: Buffer, opts: { timeoutMs?: number; sni?: string } = {}): Promise<RawResponse> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const started = performance.now();
  const isHead = /^HEAD /i.test(bytes.subarray(0, 5).toString('latin1'));
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    let tlsError: string | undefined;
    const socket: net.Socket = target.scheme === 'https'
      ? tls.connect({
          host: target.host, port: target.port, servername: opts.sni ?? (net.isIP(target.host) ? undefined : target.host),
          ALPNProtocols: ['http/1.1'], rejectUnauthorized: false,
        })
      : net.connect({ host: target.host, port: target.port });

    const finish = (error: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const raw = Buffer.concat(chunks);
      resolve({ ...parseResponse(raw), raw, durationMs: performance.now() - started, error: raw.length ? null : error, tlsError });
    };
    const timer = setTimeout(() => finish(`No complete response within ${timeoutMs} ms`), timeoutMs);

    socket.once(target.scheme === 'https' ? 'secureConnect' : 'connect', () => {
      if (target.scheme === 'https' && !(socket as tls.TLSSocket).authorized) tlsError = String((socket as tls.TLSSocket).authorizationError ?? 'not trusted');
      socket.write(bytes);
    });
    // Completion is tracked incrementally: re-scanning the whole response on every chunk would make
    // large downloads quadratic and stall the process.
    let plan: Plan | null = null;
    let tail = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      chunks.push(d);
      size += d.length;
      if (size > MAX_RESPONSE) return finish(null);
      if (!plan) {
        if (chunks.length > 1) { const all = Buffer.concat(chunks); chunks.length = 0; chunks.push(all); }
        plan = planFor(chunks[0], isHead);
        if (!plan) return;
      }
      if (plan.kind === 'done') return finish(null);
      if (plan.kind === 'length') { if (size >= plan.total) finish(null); return; }
      if (plan.kind === 'chunked') {
        tail = Buffer.concat([tail, d]).subarray(-8);
        if (tail.toString('latin1').endsWith('\r\n\r\n') && isComplete(Buffer.concat(chunks), isHead)) finish(null);
      }
      // kind 'close': the body runs until the server closes the connection
    });
    socket.on('end', () => finish('Connection closed with no response'));
    socket.on('close', () => finish('Connection closed with no response'));
    socket.on('error', (e) => finish(e.message));
  });
}

function parseHead(raw: Buffer) {
  const end = findHeadEnd(raw);
  if (!end) return null;
  const lines = raw.subarray(0, end.headEnd).toString('latin1').split(/\r?\n/);
  const statusLine = lines.shift() ?? '';
  const status = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)?.[1] ?? NaN);
  return { statusLine, status: Number.isNaN(status) ? null : status, headers: parseHeaderLines(lines), bodyStart: end.bodyStart };
}

type Plan = { kind: 'done' } | { kind: 'length'; total: number } | { kind: 'chunked' } | { kind: 'close' };

/** Reads the final response head once it has arrived and decides how the end of the body will be recognised. */
function planFor(raw: Buffer, isHead: boolean): Plan | null {
  let offset = 0;
  for (;;) {
    const h = parseHead(raw.subarray(offset));
    if (!h) return null;
    if (h.status !== null && h.status >= 100 && h.status < 200 && h.status !== 101) { offset += h.bodyStart; continue; }
    if (isHead || h.status === 204 || h.status === 304 || h.status === 101) return { kind: 'done' };
    if (/chunked/i.test(header(h.headers, 'transfer-encoding') ?? '')) return { kind: 'chunked' };
    const cl = header(h.headers, 'content-length');
    if (cl !== undefined && /^\d+$/.test(cl.trim())) return Number(cl) === 0 ? { kind: 'done' } : { kind: 'length', total: offset + h.bodyStart + Number(cl) };
    return { kind: 'close' };
  }
}

function isComplete(raw: Buffer, isHead: boolean): boolean {
  let offset = 0;
  // Skip interim 1xx responses.
  for (;;) {
    const h = parseHead(raw.subarray(offset));
    if (!h) return false;
    if (h.status !== null && h.status >= 100 && h.status < 200 && h.status !== 101) { offset += h.bodyStart; continue; }
    const rest = raw.subarray(offset + h.bodyStart);
    if (isHead || h.status === 204 || h.status === 304 || h.status === 101) return true;
    if (/chunked/i.test(header(h.headers, 'transfer-encoding') ?? '')) return dechunk(rest).complete;
    const cl = header(h.headers, 'content-length');
    if (cl !== undefined && /^\d+$/.test(cl.trim())) return rest.length >= Number(cl);
    return false; // body runs until the server closes
  }
}

export function parseResponse(raw: Buffer): Omit<RawResponse, 'raw' | 'durationMs' | 'error'> {
  let offset = 0;
  for (;;) {
    const h = parseHead(raw.subarray(offset));
    if (!h) return { status: null, statusLine: '', headers: [], body: raw.subarray(offset) };
    if (h.status !== null && h.status >= 100 && h.status < 200 && h.status !== 101 && raw.length > offset + h.bodyStart) {
      offset += h.bodyStart;
      continue;
    }
    let body = raw.subarray(offset + h.bodyStart);
    if (/chunked/i.test(header(h.headers, 'transfer-encoding') ?? '')) body = dechunk(body).body;
    else {
      const cl = header(h.headers, 'content-length');
      if (cl !== undefined && /^\d+$/.test(cl.trim())) body = body.subarray(0, Number(cl));
    }
    return { status: h.status, statusLine: h.statusLine, headers: h.headers, body: decodeBody(body, h.headers) };
  }
}
