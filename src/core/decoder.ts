import { createHash, createHmac } from 'node:crypto';

export const DECODER_OPS = ['base64-encode', 'base64-decode', 'base64url-decode', 'url-encode', 'url-decode', 'hex-encode', 'hex-decode',
  'html-encode', 'html-decode', 'jwt-decode', 'md5', 'sha1', 'sha256'] as const;
export type DecoderOp = (typeof DECODER_OPS)[number];

const HTML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function transform(input: string, op: DecoderOp): string {
  switch (op) {
    case 'base64-encode': return Buffer.from(input, 'utf8').toString('base64');
    case 'base64-decode': return Buffer.from(input, 'base64').toString('utf8');
    case 'base64url-decode': return Buffer.from(input, 'base64url').toString('utf8');
    case 'url-encode': return encodeURIComponent(input);
    case 'url-decode': return decodeURIComponent(input.replace(/\+/g, ' '));
    case 'hex-encode': return Buffer.from(input, 'utf8').toString('hex');
    case 'hex-decode': return Buffer.from(input.replace(/\s+/g, ''), 'hex').toString('utf8');
    case 'html-encode': return input.replace(/[&<>"']/g, (c) => HTML[c]);
    case 'html-decode': return input.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()];
    });
    case 'jwt-decode': {
      const [h, p] = input.trim().split('.');
      const part = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
      return JSON.stringify({ header: part(h), payload: part(p) }, null, 2);
    }
    case 'md5': case 'sha1': case 'sha256': return createHash(op).update(input, 'utf8').digest('hex');
  }
}

const printable = (s: string) => s.length > 0 && !/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(s);

/** Peels nested encodings one layer at a time, for example URL-encoded Base64 of JSON. */
export function peel(input: string, maxLayers = 8): { op: DecoderOp; output: string }[] {
  const layers: { op: DecoderOp; output: string }[] = [];
  let cur = input.trim();
  for (let i = 0; i < maxLayers; i++) {
    let next: { op: DecoderOp; output: string } | null = null;
    const attempt = (op: DecoderOp, when: boolean) => {
      if (next || !when) return;
      try { const out = transform(cur, op); if (out !== cur && printable(out)) next = { op, output: out }; } catch { /* not this encoding */ }
    };
    attempt('jwt-decode', /^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]*$/.test(cur));
    attempt('url-decode', /%[0-9a-f]{2}/i.test(cur));
    attempt('html-decode', /&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/i.test(cur));
    attempt('hex-decode', /^([0-9a-f]{2})+$/i.test(cur) && cur.length >= 8);
    attempt('base64-decode', /^[A-Za-z0-9+/]+={0,2}$/.test(cur) && cur.length % 4 === 0 && cur.length >= 8);
    attempt('base64url-decode', /^[A-Za-z0-9_-]+$/.test(cur) && /[-_]/.test(cur) && cur.length >= 8);
    if (!next) break;
    layers.push(next);
    cur = (next as { output: string }).output;
  }
  return layers;
}

/** Builds a JWT from a payload, unsigned ("none") or signed with a key the caller supplies, to test how a target checks tokens. */
export function makeJwt(payload: unknown, alg: 'none' | 'HS256' | 'HS384' | 'HS512', key = '', header: Record<string, unknown> = {}): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg, typ: 'JWT', ...header })}.${part(payload)}`;
  if (alg === 'none') return `${body}.`;
  return `${body}.${createHmac(`sha${alg.slice(2)}`, key).update(body).digest('base64url')}`;
}

export interface DiffLine { type: 'same' | 'add' | 'del'; text: string }

/** Line diff by longest common subsequence. Inputs are capped so the table stays small. */
export function diffLines(a: string, b: string, cap = 2000): DiffLine[] {
  const x = a.split(/\r?\n/).slice(0, cap), y = b.split(/\r?\n/).slice(0, cap);
  const n = x.length, m = y.length;
  const t: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ type: 'same', text: x[i] }); i++; j++; }
    else if (t[i + 1][j] >= t[i][j + 1]) out.push({ type: 'del', text: x[i++] });
    else out.push({ type: 'add', text: y[j++] });
  }
  while (i < n) out.push({ type: 'del', text: x[i++] });
  while (j < m) out.push({ type: 'add', text: y[j++] });
  return out;
}
