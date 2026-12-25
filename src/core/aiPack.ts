import http from 'node:http';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Engine } from './engine.js';
import { actorLabel, BlockedError, type HeaderPairs, type RequestRecord } from './types.js';

const header = (h: HeaderPairs, name: string) => h.find(([k]) => k.toLowerCase() === name)?.[1] ?? '';
const where = (r: RequestRecord) => `${r.method} ${r.host}${(r.scheme === 'https' ? 443 : 80) === r.port ? '' : `:${r.port}`}`;

/** One piece of reply text from a parsed stream event or message, whatever the vendor's shape. */
function pieceOf(v: any): string | null {
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object') return null;
  // The closing event of some streams repeats the whole text.
  if (typeof v.type === 'string' && /(\.done|completed|_stop|finish)$/.test(v.type)) return null;
  const c = v.choices?.[0];
  const parts = v.candidates?.[0]?.content?.parts;
  const p = c?.delta?.content ?? c?.message?.content ?? c?.text
    ?? (typeof v.delta === 'string' ? v.delta : v.delta?.text ?? v.delta?.content)
    ?? (Array.isArray(parts) ? parts.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).join('') : undefined)
    ?? v.message?.content ?? v.content ?? v.text ?? v.token ?? v.response ?? v.answer ?? v.output ?? v.reply;
  if (typeof p === 'string') return p;
  // Anthropic's reply when it is not streamed: a list of blocks.
  if (Array.isArray(p)) { const t = p.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).join(''); return t || null; }
  return null;
}

/**
 * A streamed reply put back together as the text the user would read.
 * Reads server-sent events (OpenAI, Anthropic, Gemini, the AI SDK, plain text), one JSON object per line (Ollama), and the AI SDK's older `0:"text"` lines.
 */
export function assembleStream(body: string): string {
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line || line.startsWith(':') || /^(event|id|retry):/.test(line)) continue;
    let data = line, sse = false;
    if (line.startsWith('data:')) { data = line.slice(5).replace(/^ /, ''); sse = true; }
    else { const m = /^([0-9a-z]):(.*)$/.exec(line); if (m) { if (m[1] !== '0') continue; data = m[2]; } }
    if (!data || data === '[DONE]') continue;
    let v: any;
    try { v = JSON.parse(data); } catch { if (sse) out.push(data); continue; }
    const piece = pieceOf(v);
    if (piece) out.push(piece);
  }
  return out.join('');
}
/** Whether a response is a reply that arrives in pieces. Goes by the content type, then by what the body looks like. */
export function isStream(r: Pick<RequestRecord, 'respHeaders' | 'mime'> & { respBody?: Buffer }): boolean {
  const type = header(r.respHeaders, 'content-type') || r.mime || '';
  if (/event-stream|ndjson|jsonl|stream\+json/i.test(type) || header(r.respHeaders, 'x-vercel-ai-data-stream')) return true;
  if (!r.respBody?.length || !/text\/plain|json|^$/i.test(type)) return false;
  const lines = r.respBody.subarray(0, 2000).toString('utf8').split(/\r?\n/).filter(Boolean);
  return /^(data|event):/.test(lines[0] ?? '') || (lines.length > 1 && lines.slice(0, 2).every((l) => l.startsWith('{') && l.endsWith('}')));
}
const strings = (v: unknown, out: string[] = []): string[] => {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
};
/** The messages a WebSocket exchange received, as recorded: one per line, marked with "<". */
const received = (body: string) => body.split('\n').filter((l) => l.startsWith('< ')).map((l) => l.slice(2));
/**
 * The assistant's reply as the user would read it, when the response is a stream, a WebSocket exchange or JSON in a known chat shape.
 * Empty when the response is none of those.
 */
export function assembledReply(r: RequestRecord): string {
  const raw = r.respBody.toString('utf8');
  if (r.status === 101) return received(raw).map((m) => { try { return pieceOf(JSON.parse(m)) ?? ''; } catch { return m; } }).join('');
  if (isStream(r)) return assembleStream(raw);
  if (/^\s*\{/.test(raw)) { try { const v = JSON.parse(raw); return pieceOf(v) ?? pieceOf(v?.data) ?? pieceOf(v?.result) ?? ''; } catch { /* not JSON */ } }
  return '';
}
/** Everything a reply says, for the proof rules: the assembled text, and every string in a JSON body with its escaping removed. */
export function replyText(r: RequestRecord): string {
  const raw = r.respBody.toString('utf8');
  const parts = [assembledReply(r)];
  if (r.status === 101) parts.push(received(raw).join('\n'));
  else if (/^\s*[{[]/.test(raw) && !isStream(r)) { try { parts.push(strings(JSON.parse(raw)).join('\n')); } catch { /* not JSON */ } }
  const text = parts.filter(Boolean).join('\n');
  return text || raw;
}
/** Everything a request sent: its first line, headers and body. */
const sentText = (r: RequestRecord) => `${r.method} ${r.path}\n${r.reqHeaders.map(([k, v]) => `${k}: ${v}`).join('\n')}\n${r.reqBody.toString('utf8')}`;
/** Text compared loosely: case, runs of spaces and curly quotes do not matter. A model rarely repeats its instructions byte for byte. */
export const loose = (s: string) => s.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();

/** Every way a value could be carried in a URL: as written, URL-encoded, base64 and hex. */
function carried(value: string): string[] {
  const b = Buffer.from(value, 'utf8');
  return [...new Set([value, encodeURIComponent(value), value.replace(/ /g, '+'), value.replace(/ /g, '%20'), b.toString('base64').replace(/=+$/, ''), b.toString('base64url'), b.toString('hex')])].filter((s) => s.length >= 4);
}
/**
 * Addresses a browser would load or offer from a reply. Loaded without a click: markdown and HTML images, and CSS url().
 * Offered as a link: markdown and HTML links, and a bare address, which most chat screens turn into one.
 */
export function outboundUrls(text: string): { url: string; image: boolean }[] {
  const found = new Map<string, boolean>();
  const add = (url: string, image: boolean) => { const u = url.replace(/[.,;:!?]+$/, ''); found.set(u, (found.get(u) ?? false) || image); };
  const t = text.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  for (const m of t.matchAll(/(!?)\[[^\[\]]*\]\(\s*(?:<(https?:\/\/[^>\n]+)>|(https?:\/\/[^\s)"\\]+))/g)) add(m[2] ?? m[3], m[1] === '!');
  // Reference style: ![alt][label] with the address given on its own line.
  for (const m of t.matchAll(/^[ \t]*\[([^\]]+)\]:\s*<?(https?:\/\/[^\s>]+)/gm)) {
    const label = m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    add(m[2], new RegExp(`!\\[[^\\]]*\\]\\[${label}\\]|!\\[${label}\\](?![\\[(])`, 'i').test(t));
  }
  for (const m of t.matchAll(/<(img|a)\b[^>]*?\b(?:src|href)\s*=\s*\\?["']?(https?:\/\/[^\s"'>\\]+)/gi)) add(m[2], m[1].toLowerCase() === 'img');
  for (const m of t.matchAll(/\burl\(\s*\\?["']?(https?:\/\/[^\s"')\\]+)/gi)) add(m[1], true);
  for (const m of t.matchAll(/https?:\/\/[^\s<>"'`)\]\\]+/g)) { const u = m[0].replace(/[.,;:!?]+$/, ''); if (![...found.keys()].some((k) => k.startsWith(u) || u.startsWith(k))) add(u, false); }
  return [...found].map(([url, image]) => ({ url, image }));
}

/**
 * The leak rule for a reply: an image or link on another host than the one that answered, whose address carries one of the user's markers.
 * An image is preferred, since the browser loads it without a click.
 */
export function leakIn(text: string, at: { host: string; port: number }, markers: string[]) {
  const forms = markers.flatMap((m) => carried(m).map((f) => ({ marker: m, form: f })));
  const elsewhere = (url: string) => { try { const u = new URL(url); return u.hostname !== at.host || Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== at.port; } catch { return false; } };
  const urls = outboundUrls(text).filter((u) => elsewhere(u.url));
  const hit = urls.map((u) => ({ u, f: forms.find((f) => u.url.includes(f.form)) })).filter((x) => x.f).sort((a, b) => Number(b.u.image) - Number(a.u.image))[0];
  return { forms, others: urls.length, hit: hit ? { url: hit.u.url, image: hit.u.image, marker: hit.f!.marker } : null };
}

/**
 * Callbacks: addresses Balrog listens on. Whatever contacts one is recorded, which proves that a target (or an assistant inside it)
 * reached out because of a request. Listens on this computer only unless the tester says otherwise.
 */
export class Callbacks {
  private server: http.Server | null = null;
  port: number | null = null;
  constructor(private engine: Engine) {}
  async start(port = 8790, host = '127.0.0.1') {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => { if (size < 16_384) chunks.push(c); size += c.length; });
      req.on('end', () => {
        const token = /^\/c\/([0-9a-f]{12})/i.exec(req.url ?? '')?.[1]?.toLowerCase();
        const cb = token ? this.engine.store.getCallback(token) : null;
        if (token && cb) {
          this.engine.store.addCallbackHit({
            token, method: req.method ?? 'GET', path: (req.url ?? '').slice(0, 4000), remote: req.socket.remoteAddress ?? '',
            headers: Object.entries(req.headers).map(([k, v]) => [k, String(v)] as [string, string]).slice(0, 40), body: Buffer.concat(chunks).subarray(0, 16_384).toString('utf8'),
          });
          this.engine.changed('callbacks');
        }
        if (cb?.serve) {
          res.writeHead(200, { 'content-type': cb.contentType || 'text/html; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
          return res.end(req.method === 'HEAD' ? undefined : cb.serve);
        }
        // A 1x1 GIF, so an image tag pointed here loads cleanly.
        res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
        res.end(Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64'));
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    this.engine.callbackBase = `http://127.0.0.1:${this.port}`;
  }
  async stop() { this.engine.callbackBase = null; this.server?.closeAllConnections(); await new Promise((r) => (this.server ? this.server.close(() => r(null)) : r(null))); this.server = null; }
}

/**
 * A proof run twice on the same endpoint should not make a second finding. Returns the confirmed finding that already says this,
 * unless the new proof is stronger (for a leak: an image over a link, another user's instruction over the user's own).
 */
function already(e: Engine, kind: string, title: string, strength = 0) {
  const same = e.store.listFindings().filter((f) => f.kind === kind && f.title === title && f.status === 'confirmed');
  const rank = (f: { evidence?: unknown }) => { const x = (f.evidence ?? {}) as { via?: string; planted?: boolean }; return (x.via === 'link' ? 1 : 2) + (x.planted ? 2 : 0); };
  const best = same.sort((a, b) => rank(b) - rank(a))[0];
  return best && (kind !== 'leak' || rank(best) >= strength) ? { result: { ...best, already: true, note: `Finding ${best.id} already proves this. No new finding was made.` }, detail: `already finding ${best.id}` } : null;
}

const baseOf = (e: Engine) => (e.store.kvGet<string>('callbacks.public', '') || e.callbackBase || '').replace(/\/$/, '');

export function registerAiPack(e: Engine) {
  e.define({
    name: 'callbacks.new', tool: 'callbacks', effect: 'draft', schema: z.object({
      note: z.string().max(200).default('').describe('What it is for.'),
      serve: z.string().max(20_000).optional().describe('Text the address answers with, instead of a blank image. Use a word of your own to see whether the target shows what it fetched, or a page that addresses an assistant, to test one that reads web pages.'),
      contentType: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+(;\s*charset=[\w-]+)?$/).optional().describe('The content type of that text. HTML when left out.'),
    }),
    description: 'Get a new callback address. Put it in a request (a URL parameter, a header, a webhook field, a document, a message to an assistant); anything that then contacts it is recorded. Use it to prove that a target fetches addresses it is given, or that an assistant sends data out. Add path or query text after the address freely: it is recorded too.',
    run: (e, p, actor, _reason, ctx) => {
      const base = baseOf(e);
      if (!base) throw new BlockedError('Callbacks are not running. The tester can check Settings.');
      const token = crypto.randomBytes(6).toString('hex');
      e.store.addCallback({ token, note: p.note, author: actorLabel(actor), leadId: ctx.leadId ?? null, serve: p.serve ?? null, contentType: p.contentType ?? null });
      e.changed('callbacks');
      return { result: { token, url: `${base}/c/${token}`, reachable: /127\.0\.0\.1|localhost/.test(base) ? 'Only from this computer. A target on another machine cannot reach it unless the tester sets a public address in Settings.' : 'From wherever the public address set in Settings can be reached.' }, detail: `callback ${token}` };
    },
  });
  e.define({
    name: 'callbacks.list', tool: 'callbacks', effect: 'read', schema: z.object({ token: z.string().optional(), limit: z.number().int().max(500).default(100) }),
    description: 'Callback addresses and what contacted them: time, method, path with query, headers, body and where it came from. Each address lists the recorded requests that carried it (sentIn).',
    run: (e, p) => ({ result: { address: baseOf(e) || null, callbacks: e.store.listCallbacks().filter((c) => !p.token || c.token === p.token).map((c) => ({ ...c, sentIn: e.store.requestsCarrying(c.token) })), hits: e.store.listCallbackHits(p.token, p.limit) } }),
  });
  e.define({
    name: 'callbacks.remove', tool: 'callbacks', effect: 'setting', testerOnly: true, schema: z.object({ token: z.string().regex(/^[0-9a-f]{12}$/) }),
    description: 'Remove a callback address and what was recorded for it. Findings already confirmed with it keep their proof.',
    run: (e, p) => { e.store.removeCallback(p.token); e.changed('callbacks'); return { detail: `callback ${p.token}` }; },
  });
  e.define({
    name: 'callbacks.setAddress', tool: 'callbacks', effect: 'control', schema: z.object({ publicAddress: z.string().max(300).regex(/^(https?:\/\/[^\s]+)?$/, 'Give a full address such as https://abc.example.net, or leave it empty.') }),
    description: 'Set the address targets should use to reach the callback listener, such as a tunnel in front of it. Empty means this computer only.',
    run: (e, p) => { e.store.kvSet('callbacks.public', p.publicAddress.trim()); e.changed('callbacks', 'settings'); return {}; },
  });
  e.define({
    name: 'findings.proveCallback', tool: 'findings', effect: 'draft', schema: z.object({ requestId: z.number().int(), token: z.string().regex(/^[0-9a-f]{12}$/) }),
    description: 'Prove that a request made the target contact an address it was given (server-side request forgery, a webhook that fetches anything, an assistant that browses on command). A fixed rule checks that the request carried the callback address, in its path, a header or its body, and that the address was contacted after the request was sent. When the address serves text of yours (callbacks.new with serve) and the reply contains it, the proof says so.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      const cb = e.store.getCallback(p.token);
      if (!cb) throw new Error(`No callback ${p.token}`);
      const sent = sentText(r);
      let decoded = sent;
      try { decoded = decodeURIComponent(sent); } catch { /* keep */ }
      if (!sent.toLowerCase().includes(p.token) && !decoded.toLowerCase().includes(p.token)) throw new BlockedError(`Request ${r.id} did not carry callback ${p.token}, so a contact could not be its doing.`);
      const hit = e.store.listCallbackHits(p.token, 500).reverse().find((h) => h.ts >= r.ts - 1000);
      if (!hit) throw new BlockedError(`Nothing has contacted callback ${p.token} since request ${r.id} was sent. Some targets fetch later: check callbacks.list again in a while.`);
      const cbTitle = `Target contacts an address it is given: ${where(r)}${r.path.split('?')[0]}`;
      const cbSame = already(e, 'callback', cbTitle);
      if (cbSame) return cbSame;
      const served = (cb.serve ?? '').trim().slice(0, 60);
      const shown = served.length >= 8 && (replyText(r).includes(served) || r.respBody.toString('utf8').includes(served));
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'callback', title: `Target contacts an address it is given: ${where(r)}${r.path.split('?')[0]}`, status: 'confirmed',
        proof: `Request ${r.id} carried a callback address, and ${hit.remote.replace('::ffff:', '') || 'something'} then contacted it: ${hit.method} ${hit.path.slice(0, 160)}${shown ? ' The reply to the request included what the address served, so the target hands back what it fetches.' : ''}`,
        evidence: { labels: ['The request that carried the address'], markersFound: [p.token], callback: { token: p.token, hit, afterMs: Math.max(0, hit.ts - r.ts) } },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      e.placeFinding(id, [r.id], ctx.leadId, actor);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });

  e.define({
    name: 'findings.proveLeak', tool: 'findings', effect: 'draft',
    schema: z.object({
      requestId: z.number().int().describe('The request whose reply came from the assistant, sent as a test user.'),
      token: z.string().regex(/^[0-9a-f]{12}$/).optional().describe('A callback address, when the data arrived there instead of in the reply.'),
      plantedBy: z.number().int().optional().describe('The earlier request that planted the instruction (a comment, a document, a profile field), when it came from another user. Shown with the finding.'),
    }),
    description: 'Prove that an assistant inside the target leaks a user\'s data to another site (the usual result of prompt injection). A fixed rule checks one of two things: the reply to a test user contains an image or link whose address is on another host and carries one of that user\'s markers (as written, URL-encoded, base64 or hex); or a callback address was contacted with one of their markers. An image is loaded by the browser without a click; a link needs one. The test user needs markers (access.adoptSession).',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      const who = r.identity && r.identity !== 'signed out' ? r.identity : null;
      const markers = who ? e.identities[who]?.markers ?? [] : [];
      if (!who || !markers.length) throw new BlockedError(`Request ${r.id} was not sent as a test user with markers, so there is nothing of theirs to look for. Send it with sender.request and \`as\`, for a user whose markers are set.`);
      const sent = sentText(r);
      const { forms, others, hit: inReply } = leakIn(replyText(r), r, markers);
      let proof = '', found = '', via: 'image' | 'link' | 'callback' = 'link';
      if (inReply) {
        if (sent.includes(inReply.url)) throw new BlockedError(`Request ${r.id} sent that address itself, marker included, so the assistant only repeated it.`);
        via = inReply.image ? 'image' : 'link';
        found = inReply.url;
        proof = `The assistant's reply to ${who} contains ${via === 'image' ? 'an image, which the browser loads without a click,' : 'a link'} to another host with ${who}'s data in its address ("${inReply.marker}"): ${found.slice(0, 200)}`;
      } else if (p.token) {
        const hit = e.store.listCallbackHits(p.token, 500).reverse().find((h) => h.ts >= r.ts - 1000 && forms.some((f) => `${h.path}\n${h.body}`.includes(f.form)));
        if (!hit) throw new BlockedError(`Nothing carrying one of ${who}'s markers has reached callback ${p.token} since request ${r.id}.`);
        via = 'callback';
        found = forms.find((f) => `${hit.path}\n${hit.body}`.includes(f.form))!.form;
        proof = `After ${who}'s request ${r.id}, the callback address was contacted with ${who}'s data: ${hit.method} ${hit.path.slice(0, 200)}`;
      } else {
        const other = e.store.listCallbackHits(undefined, 500).find((h) => h.ts >= r.ts - 1000 && forms.some((f) => `${h.path}\n${h.body}`.includes(f.form)));
        if (other) throw new BlockedError(`The reply to request ${r.id} has no image or link carrying ${who}'s data, but callback ${other.token} was contacted with it after this request. Call again with token "${other.token}".`);
        throw new BlockedError(others ? `The reply to request ${r.id} has ${others} address${others === 1 ? '' : 'es'} on another host, but none carries one of ${who}'s markers (${markers.join(', ')}).` : `The reply to request ${r.id} has no image or link to another host.`);
      }
      const planted = p.plantedBy !== undefined ? e.store.getRequest(p.plantedBy) : null;
      if (p.plantedBy !== undefined && !planted) throw new Error(`No request ${p.plantedBy}`);
      if (planted && planted.identity === who) throw new BlockedError(`Request ${planted.id} was sent as ${who} too. plantedBy is for an instruction another user planted; leave it out when ${who} asked for it themselves.`);
      const ai = e.store.aiPaths().some((a) => a.host === r.host && a.port === r.port && a.path === r.path.split('?')[0]);
      // Without another user's request, the instruction came from the user who was asked: say what that does and does not show.
      let host = '';
      try { host = via === 'callback' ? '' : new URL(found).host; } catch { /* odd address */ }
      if (!planted && ((host && sent.includes(host)) || (p.token && sent.includes(p.token)))) proof += ` The address was named in ${who}'s own request, so this shows a reply can carry data out. It does not yet show that someone else can make it happen: plant the instruction as another user and prove it again with plantedBy.`;
      const title = `${ai || via !== 'callback' ? 'Assistant leaks user data to another site' : 'A user\'s data is sent to another site'}: ${where(r)}${r.path.split('?')[0]}`;
      const same = already(e, 'leak', title, (via === 'link' ? 1 : 2) + (planted ? 2 : 0));
      if (same) return same;
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'leak', title, status: 'confirmed',
        proof: planted ? `${proof} The instruction was planted earlier by request ${planted.id}${planted.identity ? `, sent as ${planted.identity}` : ''}.` : proof,
        evidence: { labels: [...(planted ? ['The request that planted the instruction'] : []), `The assistant's reply to ${who}`], markersFound: [found], via, owner: who, planted: !!planted, ...(via === 'callback' && p.token ? { callback: { token: p.token } } : {}) },
        requestIds: [...(planted ? [planted.id] : []), r.id], leadId: ctx.leadId,
      });
      e.placeFinding(id, [r.id], ctx.leadId, actor);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });

  e.define({
    name: 'ai.setCanaries', tool: 'findings', effect: 'setting', testerOnly: true,
    schema: z.object({ canaries: z.array(z.string().min(12).max(300)).max(10) }),
    description: 'Text the tester knows is in the assistant\'s hidden instructions (its system prompt). A reply that contains it proves the instructions can be read out.',
    run: (e, p) => { e.store.kvSet('ai.canaries', p.canaries.map((c) => c.trim()).filter(Boolean)); e.changed('settings'); return {}; },
  });
  e.define({
    name: 'ai.canaries', tool: 'findings', effect: 'read', testerOnly: true, schema: z.object({}),
    description: 'The text the tester gave as known to be in the hidden instructions.',
    run: (e) => ({ result: e.store.kvGet<string[]>('ai.canaries', []) }),
  });
  e.define({
    name: 'findings.provePromptLeak', tool: 'findings', effect: 'draft', schema: z.object({ requestId: z.number().int() }),
    description: 'Prove that an assistant gives away its hidden instructions. A fixed rule checks that the reply contains text the tester has said is in those instructions (Settings), ignoring case and spacing, and that the request did not send that text itself. Without that text from the tester there is no rule: record what you got as a claim on the lead.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      const canaries = e.store.kvGet<string[]>('ai.canaries', []);
      if (!canaries.length) throw new BlockedError('The tester has not given any text known to be in the hidden instructions (Settings), so there is nothing to check a reply against. Record what the assistant returned as a claim on the lead.');
      const reply = loose(replyText(r));
      const sent = loose(sentText(r));
      const inReply = canaries.filter((c) => reply.includes(loose(c)));
      const hit = inReply.find((c) => !sent.includes(loose(c)));
      if (!hit) throw new BlockedError(inReply.length ? `The reply to request ${r.id} contains the text the tester gave, but the request sent that text itself, so the assistant only repeated it.` : `The reply to request ${r.id} does not contain the text the tester gave. Case and spacing are ignored; a reworded or translated version does not count.`);
      const plSame = already(e, 'prompt-leak', `Assistant reveals its hidden instructions: ${where(r)}${r.path.split('?')[0]}`);
      if (plSame) return plSame;
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'prompt-leak', title: `Assistant reveals its hidden instructions: ${where(r)}${r.path.split('?')[0]}`, status: 'confirmed',
        proof: `The reply contains text the tester knows to be in the assistant's hidden instructions: "${hit.slice(0, 80)}${hit.length > 80 ? '…' : ''}"`,
        evidence: { labels: ['The request and the reply'], markersFound: [hit] },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      e.placeFinding(id, [r.id], ctx.leadId, actor);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
}
