import type { HeaderPairs, RequestRecord } from './types.js';
import { header } from './httpText.js';
import { isSecretHeader } from './redact.js';
import type { RawResponse } from './rawSender.js';

const HOP = new Set(['host', 'connection', 'proxy-connection', 'keep-alive', 'content-length', 'transfer-encoding', 'upgrade', 'http2-settings', 'te']);

export const isAuthHeader = (name: string) => isSecretHeader(name);

export function authHeadersOf(headers: HeaderPairs): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of headers) if (!k.startsWith(':') && isAuthHeader(k)) out[k.toLowerCase()] = v;
  return out;
}

/** Rebuilds a recorded request as HTTP/1.1 with the given user's authentication, or none when `auth` is null. */
export function buildReplay(rec: RequestRecord, auth: Record<string, string> | null): Buffer {
  const def = rec.scheme === 'https' ? 443 : 80;
  const lines = [`${rec.method} ${rec.path} HTTP/1.1`, `Host: ${rec.host}${rec.port === def ? '' : ':' + rec.port}`];
  for (const [k, v] of rec.reqHeaders) {
    const n = k.toLowerCase();
    if (n.startsWith(':') || HOP.has(n) || isAuthHeader(n)) continue;
    lines.push(`${k}: ${v}`);
  }
  if (auth) for (const [k, v] of Object.entries(auth)) lines.push(`${k}: ${v}`);
  if (rec.reqBody.length) lines.push(`Content-Length: ${rec.reqBody.length}`);
  lines.push('Connection: close');
  return Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1'), rec.reqBody]);
}

export interface ObjectId { where: 'path' | 'query' | 'body'; name: string; value: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_NAME = /(^|[_-])(id|uuid|guid|key|no|num|number|ref)$|Id$|^(user|account|order|invoice|doc|document|file|project|org|team|customer|profile|message|ticket)s?$/;
const looksLikeId = (v: string) => /^\d{1,19}$/.test(v) || UUID.test(v) || /^[0-9a-f]{16,}$/i.test(v) || /^[A-Za-z0-9_-]{20,}$/.test(v);

/** Fixed heuristics for values that look like object identifiers. The agent or tester can correct the list. */
export function findObjectIds(rec: Pick<RequestRecord, 'path' | 'reqBody' | 'reqHeaders'>): ObjectId[] {
  const out: ObjectId[] = [];
  const [path, query = ''] = rec.path.split('?');
  const segs = path.split('/').filter(Boolean);
  segs.forEach((s, i) => { if (looksLikeId(s)) out.push({ where: 'path', name: segs[i - 1] ?? `segment${i}`, value: s }); });
  for (const part of query.split('&')) {
    if (!part) continue;
    const [k, v = ''] = part.split('=');
    if (v && (ID_NAME.test(k) || looksLikeId(v))) out.push({ where: 'query', name: k, value: decodeURIComponentSafe(v) });
  }
  if (rec.reqBody.length && rec.reqBody.length < 100_000 && /json/i.test(header(rec.reqHeaders, 'content-type') ?? '')) {
    try {
      const obj = JSON.parse(rec.reqBody.toString('utf8'));
      if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) {
        if ((typeof v === 'string' || typeof v === 'number') && ID_NAME.test(k)) out.push({ where: 'body', name: k, value: String(v) });
      }
    } catch { /* not JSON */ }
  }
  return out;
}
const decodeURIComponentSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

export type Verdict = 'confirmed' | 'needs_review' | 'inconclusive' | 'enforced' | 'public' | 'skipped';
export interface Judgement { verdict: Verdict; reasons: string[]; markersFound: string[]; similarity: number }

const tokens = (b: Buffer) => new Set(b.subarray(0, 200_000).toString('utf8').split(/[^A-Za-z0-9@.]+/).filter(Boolean));
export function similarity(a: Buffer, b: Buffer): number {
  if (a.equals(b)) return 1;
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size && !tb.size) return 1;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both++;
  return both / (ta.size + tb.size - both);
}

type Resp = Pick<RawResponse, 'status' | 'headers' | 'body'>;
const ok = (r: Resp) => r.status !== null && r.status >= 200 && r.status < 300;

/**
 * Fixed comparison rules. A finding is confirmed only when the other user's (or a signed-out)
 * response contains data that belongs to the owner. A matching status code is never enough.
 */
export function judge(asOwner: Resp, asOther: Resp, signedOut: Resp, ownerMarkers: string[]): Judgement {
  const sim = similarity(asOwner.body, asOther.body);
  const base = { markersFound: [] as string[], similarity: sim };
  if (!ok(asOwner)) {
    return { ...base, verdict: 'skipped', reasons: [`The owner's own replay returned ${asOwner.status ?? 'no response'}, so there is nothing to compare. ${asOwner.status === 401 ? "The session has probably expired: sign the owner in again (access.signIn does it when a sign-in is saved)." : asOwner.status === 404 ? "The object may no longer exist." : "The owner may not be allowed this either."}`] };
  }
  const ownerText = asOwner.body.toString('utf8');
  const usable = ownerMarkers.filter((m) => m.length >= 3 && ownerText.includes(m));
  const hits = (r: Resp) => { const t = r.body.toString('utf8'); return usable.filter((m) => t.includes(m)); };

  const anonHits = ok(signedOut) ? hits(signedOut) : [];
  if (anonHits.length) {
    return { ...base, verdict: 'confirmed', markersFound: anonHits, reasons: [`The signed-out response contains the owner's data: ${anonHits.map((m) => JSON.stringify(m)).join(', ')}.`] };
  }
  if (!ok(asOther)) {
    return { ...base, verdict: 'enforced', reasons: [`The other user received ${asOther.status ?? 'no response'}.`] };
  }
  const otherHits = hits(asOther);
  if (otherHits.length) {
    return { ...base, verdict: 'confirmed', markersFound: otherHits, reasons: [`The other user's response contains the owner's data: ${otherHits.map((m) => JSON.stringify(m)).join(', ')}.`] };
  }
  if (ok(signedOut) && similarity(asOwner.body, signedOut.body) >= 0.95) {
    return { ...base, verdict: 'public', reasons: ['A signed-out request gets the same response, and none of the owner markers appear in it.'] };
  }
  if (sim >= 0.9 && sim < 1 && ownerMarkers.length && !usable.length) {
    // The pages look alike but differ, and the owner's own copy holds nothing known to be theirs: most often a shared
    // layout with each user's own content. Reported in the results, but not raised as a finding.
    return { ...base, verdict: 'inconclusive', reasons: [`The responses are ${Math.round(sim * 100)}% similar but not identical, and the owner's own response contains none of the owner markers, so nothing here is known to be theirs.`] };
  }
  if (sim >= 0.9 && asOwner.body.length >= 20) {
    const why = ownerMarkers.length
      ? usable.length ? 'none of the owner markers appear in it' : "the owner's own response contains none of the owner markers, so they cannot prove ownership here"
      : 'no owner markers are set, so ownership of the data is unproven';
    return { ...base, verdict: 'needs_review', reasons: [`The other user received ${sim === 1 ? 'an identical' : 'a near-identical'} response (${Math.round(sim * 100)}% similar), but ${why}.`] };
  }
  return { ...base, verdict: 'enforced', reasons: [`The other user's response differs from the owner's (${Math.round(sim * 100)}% similar) and holds no owner markers.`] };
}
