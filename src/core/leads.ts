import type { Lead, Scope } from './types.js';
import type { Store } from './store.js';
import { inScope } from './scope.js';

export type LeadStatus = 'confirmed' | 'needs_review' | 'active' | 'tested' | 'prepared' | 'idea' | 'dead_end' | 'dropped';

export interface LeadView extends Lead {
  status: LeadStatus;
  /** Requests actually sent for this lead. */
  requests: number;
  /** Other logged actions, such as drafted tabs. */
  actions: number;
  confirmed: number;
  /** How many of the confirmed findings the tester confirmed themself, with no fixed rule behind them. */
  byHand: number;
  needsReview: number;
  lastTs: number;
}

const ACTIVE_WINDOW_MS = 90_000;

/**
 * A lead's status comes from what the log shows ran, never from what an agent says about it.
 * "tested" needs at least one request sent. A stopped lead with no requests was dropped, not disproved.
 */
export function viewLeads(store: Store, now = Date.now()): LeadView[] {
  const activity = store.leadActivity();
  return store.listLeads().map((l) => {
    const a = activity.get(l.id) ?? { requests: 0, actions: 0, confirmed: 0, byHand: 0, needsReview: 0, lastTs: 0 };
    let status: LeadStatus;
    if (a.confirmed) status = 'confirmed';
    else if (a.needsReview) status = 'needs_review';
    else if (l.stopReason !== null) status = a.requests ? 'dead_end' : 'dropped';
    else if (a.lastTs && now - a.lastTs < ACTIVE_WINDOW_MS) status = 'active';
    else if (a.requests) status = 'tested';
    else if (a.actions) status = 'prepared';
    else status = 'idea';
    return { ...l, status, ...a };
  });
}

/** True when `id` is `ancestor` or sits anywhere beneath it. Used to refuse moves that would make a loop. */
export function isWithin(leads: Lead[], id: number | null, ancestor: number): boolean {
  const byId = new Map(leads.map((l) => [l.id, l]));
  for (let cur = id, hops = 0; cur !== null && hops < 1000; hops++) {
    if (cur === ancestor) return true;
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[A-Za-z0-9_-]{24,})$/i;
const STATIC = /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|otf|mp4|webm|mp3|wasm)$/i;

/** One endpoint for every record: `/api/orders/1001` and `/api/orders/2002` are both `/api/orders/{id}`. */
export function endpointOf(path: string): string {
  const clean = path.split(/[?#]/)[0] || '/';
  const parts = clean.split('/').map((seg) => (ID_SEGMENT.test(seg) ? '{id}' : seg));
  const out = parts.join('/');
  return out.length > 1 && out.endsWith('/') ? out.slice(0, -1) : out;
}
/** Tidies an endpoint someone typed, so it lines up with the ones worked out from traffic. */
export function normalizeEndpoint(text: string): string {
  let t = text.trim().replace(/^[A-Z]+\s+/, '');
  try { if (/^https?:\/\//i.test(t)) t = new URL(t).pathname; } catch { /* keep as typed */ }
  if (!t.startsWith('/')) t = `/${t}`;
  return endpointOf(t.replace(/\{[^}/]*\}|:[A-Za-z_]+/g, '{id}'));
}

export interface EndpointView {
  path: string;
  /** Requests recorded on this endpoint from any source, the browser included. */
  seen: number;
  /** Requests sent for a lead on this endpoint. */
  requests: number;
  firstRequestId: number | null;
  leadIds: number[];
  /** Looks like an AI feature (a chat or completion endpoint, or a streamed reply), so the assistant-specific tests apply. */
  ai?: boolean;
}
export interface GraphView {
  leads: (LeadView & { endpoint: string | null })[];
  endpoints: EndpointView[];
}

/**
 * The research map: in-scope endpoints seen in traffic and the leads on each.
 * An endpoint with no lead is listed too, so what nobody has looked at is as visible as what was tested.
 */
export function graphOf(store: Store, scope: Scope): GraphView {
  const scoped = scope.include.length > 0;
  const byPath = new Map<string, EndpointView>();
  const leadPaths = new Map<number, Map<string, number>>();
  /** Paths where something answered other than "not found". A guessed path that does not exist is not an endpoint. */
  const exists = new Set<string>();
  // An endpoint a lead names, such as /v1/files/{id}, also covers traffic whose id did not look like one to us (/v1/files/att-9001).
  const named = [...new Set(store.listLeads().map((l) => l.endpoint).filter((p): p is string => !!p && p.includes('{id}')).map((p) => p.slice(p.indexOf('/'))))].map((p) => p.split('/'));
  const fold = (path: string) => {
    const parts = path.split('/');
    const t = named.find((n) => n.length === parts.length && n.every((seg, i) => seg === parts[i] || (seg === '{id}' && /\d/.test(parts[i]))));
    return t ? t.join('/') : path;
  };
  const counts = store.pathCounts().filter((r) => !scoped || inScope(scope, `${r.scheme}://${r.host}:${r.port}${r.path}`));
  const many = new Set(counts.map((r) => `${r.host}:${r.port}`)).size > 1;
  const keyOf = (r: { host: string; port: number }, path: string) => (many ? `${r.host}:${r.port}${path}` : path);
  const pathOf = (key: string) => key.slice(key.indexOf('/'));
  const at = (path: string) => {
    let e = byPath.get(path);
    if (!e) byPath.set(path, (e = { path, seen: 0, requests: 0, firstRequestId: null, leadIds: [] }));
    return e;
  };
  for (const r of counts) {
    const bare = fold(endpointOf(r.path));
    if (r.leadId === null && STATIC.test(bare)) continue;
    const path = keyOf(r, bare);
    if (r.found) exists.add(path);
    const e = at(path);
    e.seen += r.n;
    if (e.firstRequestId === null || r.firstId < e.firstRequestId) e.firstRequestId = r.firstId;
    if (r.leadId !== null) {
      e.requests += r.n;
      const m = leadPaths.get(r.leadId) ?? new Map<string, number>();
      m.set(path, (m.get(path) ?? 0) + r.n);
      leadPaths.set(r.leadId, m);
    }
  }
  const leads = viewLeads(store).map((l) => {
    // Where the author put it wins; otherwise it sits on the endpoint most of its requests went to.
    const sent = [...(leadPaths.get(l.id) ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    // With more than one host, a lead that names only a path sits on the host its requests went to, or the first host that has that path.
    const named0 = l.endpoint && many && l.endpoint.startsWith('/')
      ? (sent && pathOf(sent) === l.endpoint ? sent : [...byPath.keys()].find((k) => pathOf(k) === l.endpoint) ?? l.endpoint)
      : l.endpoint;
    const endpoint = l.kind === 'lead' || named0 || sent ? named0 ?? sent : null;
    if (endpoint) at(endpoint).leadIds.push(l.id);
    return { ...l, endpoint };
  });
  for (const a of store.aiPaths()) { const e = byPath.get(keyOf(a, fold(endpointOf(a.path)))); if (e) e.ai = true; }
  const endpoints = [...byPath.values()].filter((e) => e.leadIds.length || exists.has(e.path)).sort((a, b) => Number(b.leadIds.length > 0) - Number(a.leadIds.length > 0) || b.seen - a.seen || a.path.localeCompare(b.path));
  return { leads, endpoints };
}
