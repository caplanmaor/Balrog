import { z } from 'zod';
import WebSocket from 'ws';
import type { Engine } from './engine.js';
import { actorLabel, BlockedError, type Actor, type HeaderPairs, type Identity, type RequestRecord } from './types.js';
import { parseRequest, prepareRaw, urlOf } from './httpText.js';
import { buildReplay, isAuthHeader } from './accessTester.js';
import type { RawResponse } from './rawSender.js';
import { viewRequest } from './actions.js';

const targetSchema = z.object({ scheme: z.enum(['http', 'https']), host: z.string().min(1), port: z.number().int().min(1).max(65535) });
const hostKey = (r: { host: string; port: number }) => `${r.host}:${r.port}`;
const where = (r: RequestRecord) => `${r.method} ${r.host}${(r.scheme === 'https' ? 443 : 80) === r.port ? '' : `:${r.port}`}`;
const header = (h: HeaderPairs, name: string) => h.find(([k]) => k.toLowerCase() === name)?.[1] ?? '';

/** The raw request with a test user's session in place of whatever authentication it carried. */
function asUser(e: Engine, raw: string, target: { host: string; port: number }, name: string): string {
  const id = e.identities[name];
  if (!id) throw new Error(`No test user "${name}". Known: ${Object.keys(e.identities).join(', ') || 'none'}.`);
  const auth = id.auth[hostKey(target)] ?? id.auth[target.host];
  if (!auth) throw new BlockedError(`${name} has no session on ${hostKey(target)}. Sign them in there first.`);
  const [head, ...rest] = raw.split(/\r?\n\r?\n/);
  const lines = head.split(/\r?\n/).filter((l, i) => i === 0 || !isAuthHeader(l.slice(0, l.indexOf(':')).trim().toLowerCase()));
  for (const [k, v] of Object.entries(auth)) lines.push(`${k}: ${v}`);
  return `${lines.join('\n')}\n\n${rest.join('\n\n')}`;
}

/** Signs a test user in again by replaying the requests saved for it, and stores the fresh session. */
export async function signInUser(e: Engine, actor: Actor, name: string, reason: string | null, leadId?: number | null): Promise<{ hosts: string[]; requestIds: number[] }> {
  const id = e.identities[name];
  if (!id) throw new Error(`No test user "${name}"`);
  const plan = id.signIn;
  if (!plan?.steps.length) throw new BlockedError(`No saved sign-in for ${name}. Save one with access.saveSignIn, from the request that signed them in.`);
  const fresh: Record<string, Record<string, string>> = {};
  const jars: Record<string, Map<string, string>> = {};
  const sent: number[] = [];
  let last: RawResponse | null = null;
  for (const stepId of plan.steps) {
    const rec = e.store.getRequest(stepId);
    if (!rec) throw new Error(`The saved sign-in for ${name} uses request ${stepId}, which no longer exists. Save it again.`);
    const key = hostKey(rec);
    const out = await e.send(actor, {
      target: { scheme: rec.scheme as 'http' | 'https', host: rec.host, port: rec.port }, bytes: buildReplay(rec, fresh[key] ?? null),
      source: 'access', reason: reason ?? `Sign ${name} in again`, identity: name, leadId,
    });
    sent.push(out.id);
    last = out.response;
    if (out.response.status === 429) throw new BlockedError(`${hostKey(rec)} is rate limiting sign-ins (429). Wait before trying again.`);
    const jar = (jars[key] ??= new Map());
    for (const [k, v] of out.response.headers) {
      if (k.toLowerCase() !== 'set-cookie') continue;
      const pair = v.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    if (jar.size) fresh[key] = { ...(fresh[key] ?? {}), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
  }
  if (plan.tokenField && last) {
    let value: unknown;
    try { value = plan.tokenField.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | null)?.[k], JSON.parse(last.body.toString('utf8'))); } catch { value = undefined; }
    if (typeof value !== 'string' || !value) throw new BlockedError(`Signing ${name} in again did not return "${plan.tokenField}" (the last step answered ${last.status ?? last.error}). The saved sign-in may no longer work.`);
    const last0 = e.store.getRequest(plan.steps[plan.steps.length - 1])!;
    fresh[plan.tokenHost ?? hostKey(last0)] = { ...(fresh[plan.tokenHost ?? hostKey(last0)] ?? {}), authorization: `${plan.scheme ?? 'Bearer'} ${value}` };
  }
  if (!Object.keys(fresh).length) throw new BlockedError(`Signing ${name} in again returned no session (the last step answered ${last?.status ?? last?.error}). The saved sign-in may no longer work.`);
  const ids = { ...e.identities } as Record<string, Identity>;
  const now = Date.now();
  ids[name] = { ...ids[name], auth: { ...ids[name].auth, ...fresh }, at: { ...(ids[name].at ?? {}), ...Object.fromEntries(Object.keys(fresh).map((h) => [h, now])) } };
  e.store.kvSet('identities', ids);
  e.changed('access');
  return { hosts: Object.keys(fresh), requestIds: sent };
}

/** Values in a request that hold an HTML tag: what a stored-input check looks for on a later page. */
function taggedValues(r: RequestRecord): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => { if (typeof v === 'string' && v.length >= 6 && /<[a-zA-Z][^<>]*>/.test(v)) out.add(v); };
  const query = r.path.includes('?') ? r.path.slice(r.path.indexOf('?') + 1) : '';
  try { for (const [, v] of new URLSearchParams(query)) add(v); } catch { /* not a query string */ }
  const type = header(r.reqHeaders, 'content-type');
  const body = r.reqBody.toString('utf8');
  if (/x-www-form-urlencoded/i.test(type)) { try { for (const [, v] of new URLSearchParams(body)) add(v); } catch { /* not a form */ } }
  else if (/json/i.test(type)) {
    const walk = (v: unknown) => { if (typeof v === 'string') add(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
    try { walk(JSON.parse(body)); } catch { /* not JSON */ }
  } else if (/multipart/i.test(type)) {
    // Each part's content, without its own headers.
    for (const part of body.split(/\r?\n?--[^\r\n]+(?:\r?\n|$)/)) add(part.split(/\r?\n\r?\n/).slice(1).join('\n\n').trim());
  }
  // A whole tag is enough when the value around it was changed on the way in.
  for (const v of [...out]) for (const m of v.matchAll(/<([a-zA-Z][\w-]*)[^<>]*>[^<]{0,200}<\/\1>/g)) if (m[0].length >= 12) out.add(m[0]);
  return [...out].sort((a, b) => b.length - a.length);
}

export function registerAgentTools(e: Engine) {
  e.define({
    name: 'sender.request', tool: 'sender', effect: 'network',
    schema: z.object({
      target: targetSchema, raw: z.string().min(1).describe('Full raw HTTP/1.1 request text.'), title: z.string().default('Request'),
      as: z.string().optional().describe('A test user. Their saved session replaces any cookie or authorization header in the request, so you can send as them without seeing their session.'),
      timeoutMs: z.number().int().min(100).max(300_000).default(30_000),
    }),
    description: 'Send one request in a single step: opens a Request Sender tab with it, sends it exactly as written and returns the response. Use `as` to send it as a test user. For a request you want to edit and resend, use sender.createTab and sender.send. A sent request cannot be undone.',
    targets: (_e, p) => { const req = parseRequest(p.raw); return [{ url: urlOf(p.target, req.target), method: req.method, text: req.body.toString('utf8').slice(0, 100_000) }]; },
    run: async (e, p, actor, reason, ctx) => {
      const raw = p.as ? asUser(e, p.raw, p.target, p.as) : p.raw;
      const tab = e.store.createTab({ title: p.title, group: null, target: p.target, raw, author: actorLabel(actor), changed: [] });
      const { id, response } = await e.send(actor, {
        target: p.target, bytes: prepareRaw(raw, { fixLineEndings: true, updateContentLength: true }), source: 'sender', reason, timeoutMs: p.timeoutMs,
        identity: p.as, leadId: ctx.leadId ?? e.draftLead('tab', tab.id),
      });
      const fresh = e.store.getTab(tab.id);
      if (fresh) { fresh.lastRequestId = id; e.store.saveTab(fresh); }
      e.changed('sender');
      return { result: { tabId: tab.id, ...viewRequest(e.store.getRequest(id)!, 100_000) }, detail: `request ${id}: ${response.status ?? response.error}` };
    },
  });

  e.define({
    name: 'websocket.exchange', tool: 'traffic', effect: 'network',
    schema: z.object({
      target: targetSchema, path: z.string().startsWith('/').default('/'),
      headers: z.record(z.string(), z.string()).default({}).describe('Extra handshake headers, such as Origin or Cookie.'),
      as: z.string().optional().describe('A test user whose saved session is sent with the handshake.'),
      send: z.array(z.string().max(100_000)).max(20).default([]).describe('Text messages to send, in order, once connected.'),
      listenMs: z.number().int().min(200).max(20_000).default(3000).describe('How long to keep listening after connecting.'),
      maxMessages: z.number().int().min(1).max(200).default(50),
    }),
    description: 'Open a WebSocket to the target, send the given messages and return every message received while listening. The connection is closed afterwards. It is recorded as one request (the handshake) with the messages as its response, and counts as one request against the limit.',
    targets: (_e, p) => [{ url: urlOf(p.target, p.path), method: 'GET', text: p.send.join('\n').slice(0, 20_000) }],
    run: async (e, p, actor, reason, ctx) => {
      const headers: Record<string, string> = { ...p.headers };
      if (p.as) {
        const id = e.identities[p.as];
        const auth = id?.auth[hostKey(p.target)] ?? id?.auth[p.target.host];
        if (!auth) throw new BlockedError(`${p.as} has no session on ${hostKey(p.target)}.`);
        for (const k of Object.keys(headers)) if (isAuthHeader(k.toLowerCase())) delete headers[k];
        Object.assign(headers, auth);
      }
      const def = p.target.scheme === 'https' ? 443 : 80;
      const hostHeader = `${p.target.host}${p.target.port === def ? '' : `:${p.target.port}`}`;
      const handshake = [`GET ${p.path} HTTP/1.1`, `Host: ${hostHeader}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)].join('\r\n') + '\r\n\r\n';
      const stream = `agent-${Date.now().toString(36)}`;
      const messages: { direction: 'sent' | 'received'; text: string; binary: boolean }[] = [];
      const exchange = () => new Promise<RawResponse>((resolve) => {
        const started = Date.now();
        let status: number | null = null, respHeaders: HeaderPairs = [], error: string | null = null, done = false;
        const ws = new WebSocket(`${p.target.scheme === 'https' ? 'wss' : 'ws'}://${hostHeader}${p.path}`, { headers, rejectUnauthorized: false, handshakeTimeout: 10_000 });
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try { ws.terminate(); } catch { /* already closed */ }
          const body = Buffer.from(messages.map((m) => `${m.direction === 'sent' ? '>' : '<'} ${m.text}`).join('\n'), 'utf8');
          resolve({ status, statusLine: status ? `HTTP/1.1 ${status}` : '', headers: respHeaders, body, raw: body, durationMs: Date.now() - started, error });
        };
        const timer = setTimeout(finish, p.listenMs + 10_000);
        const note = (direction: 'sent' | 'received', data: Buffer, binary: boolean) => {
          messages.push({ direction, binary, text: binary ? `[binary, ${data.length} bytes] ${data.subarray(0, 64).toString('base64')}` : data.toString('utf8').slice(0, 20_000) });
          e.store.addWsMessage(stream, direction, binary, data);
        };
        ws.on('upgrade', (res) => { status = res.statusCode ?? 101; respHeaders = Object.entries(res.headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v ?? '']).map((x) => [k, x] as [string, string])); });
        ws.on('unexpected-response', (_req, res) => { status = res.statusCode ?? null; error = `The server answered ${res.statusCode} instead of switching to WebSocket.`; finish(); });
        ws.on('open', () => {
          for (const m of p.send) { ws.send(m); note('sent', Buffer.from(m, 'utf8'), false); }
          setTimeout(finish, p.listenMs);
        });
        ws.on('message', (data, binary) => {
          note('received', Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]), binary);
          if (messages.filter((m) => m.direction === 'received').length >= p.maxMessages) finish();
        });
        ws.on('error', (err) => { error ??= err.message; finish(); });
        ws.on('close', finish);
      });
      const { id, response } = await e.send(actor, { target: p.target, bytes: Buffer.from(handshake, 'latin1'), source: 'sender', reason, identity: p.as, leadId: ctx.leadId, exchange });
      e.changed('websockets');
      const received = messages.filter((m) => m.direction === 'received');
      return {
        result: { requestId: id, connected: response.status === 101, status: response.status, error: response.error, sent: p.send.length, received: received.length, messages: messages.map((m) => ({ direction: m.direction, text: m.text })) },
        detail: `request ${id}: ${response.status === 101 ? `${received.length} message${received.length === 1 ? '' : 's'} received` : response.error ?? response.status}`,
      };
    },
  });

  e.define({
    name: 'access.saveSignIn', tool: 'access', effect: 'draft',
    schema: z.object({
      name: z.string().min(1).describe('The test user.'),
      requestIds: z.array(z.number().int()).min(1).max(4).describe('The recorded requests that signed this user in, in order. Usually one: the login request. Add a second when a later request hands out the token.'),
      tokenField: z.string().max(80).optional().describe('When the session is a token in the JSON reply of the last request, the field that holds it, such as "token" or "data.accessToken". Leave out when the session is a cookie.'),
      tokenFor: targetSchema.optional().describe('Where that token is used, when it is a different host or port from the one that issued it.'),
      scheme: z.string().max(20).default('Bearer').describe('The word before the token in the Authorization header.'),
    }),
    description: 'Remember how a test user signs in, from requests already recorded. Balrog can then sign them in again on its own when the session expires (access.signIn, and the Access Tester does it when the owner\'s replay is refused). The password stays inside the app.',
    run: (e, p) => {
      const ids = { ...e.identities } as Record<string, Identity>;
      if (!ids[p.name]) throw new Error(`No test user "${p.name}". Adopt a session first.`);
      for (const id of p.requestIds) if (!e.store.getRequest(id)) throw new Error(`No request ${id}`);
      ids[p.name] = { ...ids[p.name], signIn: { steps: p.requestIds, tokenField: p.tokenField, tokenHost: p.tokenFor ? hostKey(p.tokenFor) : undefined, scheme: p.scheme } };
      e.store.kvSet('identities', ids);
      e.changed('access');
      return { result: { name: p.name, steps: p.requestIds.length }, detail: `${p.name}: ${p.requestIds.length} step${p.requestIds.length === 1 ? '' : 's'}` };
    },
  });
  e.define({
    name: 'access.signIn', tool: 'access', effect: 'network', schema: z.object({ name: z.string().min(1) }),
    description: 'Sign a test user in again by replaying their saved sign-in, and store the fresh session. Use it when their requests start coming back 401. Needs access.saveSignIn first.',
    targets: (e, p) => (e.identities[p.name]?.signIn?.steps ?? []).map((id) => e.store.getRequest(id)).filter((r): r is RequestRecord => !!r)
      .map((r) => ({ url: `${r.scheme}://${r.host}:${r.port}${r.path}`, method: 'GET' })),
    run: async (e, p, actor, reason, ctx) => {
      const out = await signInUser(e, actor, p.name, reason, ctx.leadId);
      return { result: { name: p.name, signedInTo: out.hosts, requestIds: out.requestIds }, detail: `${p.name} signed in to ${out.hosts.join(', ')}` };
    },
  });

  e.define({
    name: 'findings.proveStored', tool: 'findings', effect: 'draft',
    schema: z.object({ storeRequestId: z.number().int().describe('The request that saved the input: a post, a comment, a profile field, an uploaded file.'), showRequestId: z.number().int().describe('A later request for the page or file that shows it.') }),
    description: 'Prove stored input (the basis of stored XSS) from two requests already sent. A fixed rule checks that the second response is an HTML page containing, unchanged, a value with an HTML tag that the first request saved, and that the second request did not send that value itself. Covers a comment shown in a thread and an uploaded file served as HTML.',
    run: (e, p, actor, _reason, ctx) => {
      const a = e.store.getRequest(p.storeRequestId), b = e.store.getRequest(p.showRequestId);
      if (!a) throw new Error(`No request ${p.storeRequestId}`);
      if (!b) throw new Error(`No request ${p.showRequestId}`);
      if (b.id <= a.id) throw new BlockedError('The page must be requested after the input was saved. Request it again, then try with that request.');
      const type = (header(b.respHeaders, 'content-type') || b.mime || '').toLowerCase();
      if (!type.includes('html')) throw new BlockedError(`Request ${b.id} did not return an HTML page (content type: ${type || 'none'}), so a tag in it would not run in a browser.`);
      const page = b.respBody.toString('utf8');
      const own = `${decodeSafe(b.path)}\n${b.reqBody.toString('utf8')}`;
      const values = taggedValues(a);
      if (!values.length) throw new BlockedError(`Request ${a.id} did not send a value containing an HTML tag. Save one such as <script>alert(1)</script>, then request the page that shows it.`);
      const hit = values.find((v) => page.includes(v) && !own.includes(v));
      if (!hit) throw new BlockedError(values.some((v) => own.includes(v)) ? `Request ${b.id} sent the value itself, so this is reflected input: use findings.proveReflection.` : `The page from request ${b.id} does not contain the tag saved by request ${a.id} unchanged. It may be escaped, or shown on another page.`);
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'stored', title: `Stored input: saved by ${where(a)}${a.path.split('?')[0]}, shown at ${b.path.split('?')[0]}`, status: 'confirmed',
        proof: `Request ${a.id} saved a value with an HTML tag, and the page from request ${b.id} returned it unchanged to whoever opens it: ${hit.slice(0, 120)}`,
        evidence: { labels: ['The request that saved it', 'The page that shows it'], markersFound: [hit] },
        requestIds: [a.id, b.id], leadId: ctx.leadId,
      });
      if (ctx.leadId) e.store.creditRequests(ctx.leadId, [a.id, b.id], true);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
  e.define({
    name: 'findings.proveRedirect', tool: 'findings', effect: 'draft', schema: z.object({ requestId: z.number().int() }),
    description: 'Prove an open redirect from a request already sent. A fixed rule checks that the response is a redirect whose Location points at another host, and that this host came from a parameter of the request.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      const location = header(r.respHeaders, 'location');
      if (!r.status || r.status < 300 || r.status > 399 || !location) throw new BlockedError(`Request ${r.id} was not answered with a redirect (status ${r.status ?? 'none'}).`);
      let to: URL;
      try { to = new URL(location.startsWith('//') ? `${r.scheme}:${location}` : location); } catch { throw new BlockedError(`The redirect from request ${r.id} stays on the same site (Location: ${location.slice(0, 120)}).`); }
      if (to.hostname === r.host) throw new BlockedError(`The redirect from request ${r.id} stays on ${r.host}.`);
      const sent = `${decodeSafe(r.path)}\n${decodeSafe(r.reqBody.toString('utf8'))}`;
      if (!sent.includes(to.hostname)) throw new BlockedError(`The redirect goes to ${to.hostname}, but the request did not name that host, so the request did not choose where it goes.`);
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'redirect', title: `Open redirect: ${where(r)}${r.path.split('?')[0]}`, status: 'confirmed',
        proof: `The request named ${to.hostname} and the target answered ${r.status} with Location: ${location.slice(0, 160)}`,
        evidence: { labels: ['The request and the redirect it got'], markersFound: [location] },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      if (ctx.leadId) e.store.creditRequests(ctx.leadId, [r.id], true);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
}

function decodeSafe(s: string): string { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } }
