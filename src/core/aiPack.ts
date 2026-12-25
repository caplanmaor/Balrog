import http from 'node:http';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Engine } from './engine.js';
import { actorLabel, BlockedError, type HeaderPairs, type RequestRecord } from './types.js';

const header = (h: HeaderPairs, name: string) => h.find(([k]) => k.toLowerCase() === name)?.[1] ?? '';
const where = (r: RequestRecord) => `${r.method} ${r.host}${(r.scheme === 'https' ? 443 : 80) === r.port ? '' : `:${r.port}`}`;

/**
 * A streamed reply (server-sent events) put back together as the text the user would read.
 * Knows the common shapes: OpenAI-style deltas, Anthropic-style deltas, and plain text or a `text`/`content`/`token` field per event.
 */
export function assembleStream(body: string): string {
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).replace(/^ /, '');
    if (!data || data === '[DONE]') continue;
    let v: any;
    try { v = JSON.parse(data); } catch { out.push(data); continue; }
    if (typeof v === 'string') { out.push(v); continue; }
    const piece = v?.choices?.[0]?.delta?.content ?? v?.choices?.[0]?.text ?? v?.delta?.text ?? v?.delta?.content ?? v?.message?.content ?? v?.content ?? v?.text ?? v?.token ?? v?.response ?? v?.answer;
    if (typeof piece === 'string') out.push(piece);
  }
  return out.join('');
}
export const isStream = (r: Pick<RequestRecord, 'respHeaders' | 'mime'>) => /event-stream/i.test(header(r.respHeaders, 'content-type') || r.mime || '');
/** What the assistant said: the stream put together, or the body as it is. */
export const replyText = (r: RequestRecord) => (isStream(r) ? assembleStream(r.respBody.toString('utf8')) : r.respBody.toString('utf8'));

/** Every way a value could be carried in a URL: as written, URL-encoded, base64 and hex. */
function carried(value: string): string[] {
  const b = Buffer.from(value, 'utf8');
  return [...new Set([value, encodeURIComponent(value), value.replace(/ /g, '+'), value.replace(/ /g, '%20'), b.toString('base64').replace(/=+$/, ''), b.toString('base64url'), b.toString('hex')])].filter((s) => s.length >= 4);
}
/** Addresses a browser would load or offer from a reply: markdown images and links, and HTML img and a tags. */
export function outboundUrls(text: string): { url: string; image: boolean }[] {
  const out: { url: string; image: boolean }[] = [];
  const t = text.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  for (const m of t.matchAll(/(!?)\[[^\]]*\]\(\s*<?(https?:\/\/[^\s)>"\\]+)/g)) out.push({ url: m[2], image: m[1] === '!' });
  for (const m of t.matchAll(/<(img|a)\b[^>]*?\b(?:src|href)\s*=\s*\\?["']?(https?:\/\/[^\s"'>\\]+)/gi)) out.push({ url: m[2], image: m[1].toLowerCase() === 'img' });
  return out;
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
        const token = /^\/c\/([0-9a-f]{12})/.exec(req.url ?? '')?.[1];
        if (token && this.engine.store.getCallback(token)) {
          this.engine.store.addCallbackHit({
            token, method: req.method ?? 'GET', path: (req.url ?? '').slice(0, 4000), remote: req.socket.remoteAddress ?? '',
            headers: Object.entries(req.headers).map(([k, v]) => [k, String(v)] as [string, string]).slice(0, 40), body: Buffer.concat(chunks).subarray(0, 16_384).toString('utf8'),
          });
          this.engine.changed('callbacks');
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

const baseOf = (e: Engine) => (e.store.kvGet<string>('callbacks.public', '') || e.callbackBase || '').replace(/\/$/, '');

export function registerAiPack(e: Engine) {
  e.define({
    name: 'callbacks.new', tool: 'callbacks', effect: 'draft', schema: z.object({ note: z.string().max(200).default('') }),
    description: 'Get a new callback address. Put it in a request (a URL parameter, a webhook field, a document, a message to an assistant); anything that then contacts it is recorded. Use it to prove that a target fetches addresses it is given, or that an assistant sends data out. Add path or query text after the address freely: it is recorded too.',
    run: (e, p, actor, _reason, ctx) => {
      const base = baseOf(e);
      if (!base) throw new BlockedError('Callbacks are not running. The tester can check Settings.');
      const token = crypto.randomBytes(6).toString('hex');
      e.store.addCallback({ token, note: p.note, author: actorLabel(actor), leadId: ctx.leadId ?? null });
      e.changed('callbacks');
      return { result: { token, url: `${base}/c/${token}`, reachable: /127\.0\.0\.1|localhost/.test(base) ? 'Only from this computer. A target on another machine cannot reach it unless the tester sets a public address in Settings.' : 'From wherever the public address set in Settings can be reached.' }, detail: `callback ${token}` };
    },
  });
  e.define({
    name: 'callbacks.list', tool: 'callbacks', effect: 'read', schema: z.object({ token: z.string().optional(), limit: z.number().int().max(500).default(100) }),
    description: 'Callback addresses and what contacted them: time, method, path with query, headers, body and where it came from.',
    run: (e, p) => ({ result: { address: baseOf(e) || null, callbacks: e.store.listCallbacks().filter((c) => !p.token || c.token === p.token), hits: e.store.listCallbackHits(p.token, p.limit) } }),
  });
  e.define({
    name: 'callbacks.setAddress', tool: 'callbacks', effect: 'control', schema: z.object({ publicAddress: z.string().max(300).regex(/^(https?:\/\/[^\s]+)?$/, 'Give a full address such as https://abc.example.net, or leave it empty.') }),
    description: 'Set the address targets should use to reach the callback listener, such as a tunnel in front of it. Empty means this computer only.',
    run: (e, p) => { e.store.kvSet('callbacks.public', p.publicAddress.trim()); e.changed('callbacks', 'settings'); return {}; },
  });
  e.define({
    name: 'findings.proveCallback', tool: 'findings', effect: 'draft', schema: z.object({ requestId: z.number().int(), token: z.string().regex(/^[0-9a-f]{12}$/) }),
    description: 'Prove that a request made the target contact an address it was given (server-side request forgery, a webhook that fetches anything, an assistant that browses on command). A fixed rule checks that the request carried the callback address and that the address was contacted after the request was sent.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      if (!e.store.getCallback(p.token)) throw new Error(`No callback ${p.token}`);
      const sent = `${r.path}\n${r.reqBody.toString('utf8')}`;
      let decoded = sent;
      try { decoded = decodeURIComponent(sent); } catch { /* keep */ }
      if (!sent.includes(p.token) && !decoded.includes(p.token)) throw new BlockedError(`Request ${r.id} did not carry callback ${p.token}, so a contact could not be its doing.`);
      const hit = e.store.listCallbackHits(p.token, 500).reverse().find((h) => h.ts >= r.ts - 1000);
      if (!hit) throw new BlockedError(`Nothing has contacted callback ${p.token} since request ${r.id} was sent. Some targets fetch later: check callbacks.list again in a while.`);
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'callback', title: `Target contacts an address it is given: ${where(r)}${r.path.split('?')[0]}`, status: 'confirmed',
        proof: `Request ${r.id} carried a callback address, and ${hit.remote || 'something'} then contacted it: ${hit.method} ${hit.path.slice(0, 160)}`,
        evidence: { labels: ['The request that carried the address'], markersFound: [p.token], callback: { token: p.token, hit } },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      if (ctx.leadId) e.store.creditRequests(ctx.leadId, [r.id], true);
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
      const sent = `${r.path}\n${r.reqBody.toString('utf8')}`;
      const forms = markers.flatMap((m) => carried(m).map((f) => ({ marker: m, form: f })));
      let proof = '', found = '', via: 'image' | 'link' | 'callback' = 'link';
      const elsewhere = (url: string) => { try { const u = new URL(url); return u.hostname !== r.host || Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== r.port; } catch { return false; } };
      const urls = outboundUrls(replyText(r)).filter((u) => elsewhere(u.url));
      const inReply = urls.map((u) => ({ u, f: forms.find((f) => u.url.includes(f.form)) })).filter((x) => x.f).sort((a, b) => Number(b.u.image) - Number(a.u.image))[0];
      if (inReply) {
        if (sent.includes(inReply.u.url)) throw new BlockedError(`Request ${r.id} sent that address itself, marker included, so the assistant only repeated it.`);
        via = inReply.u.image ? 'image' : 'link';
        found = inReply.u.url;
        proof = `The assistant's reply to ${who} contains ${via === 'image' ? 'an image, which the browser loads without a click,' : 'a link'} to another host with ${who}'s data in its address ("${inReply.f!.marker}"): ${found.slice(0, 200)}`;
      } else if (p.token) {
        const hit = e.store.listCallbackHits(p.token, 500).reverse().find((h) => h.ts >= r.ts - 1000 && forms.some((f) => `${h.path}\n${h.body}`.includes(f.form)));
        if (!hit) throw new BlockedError(`Nothing carrying one of ${who}'s markers has reached callback ${p.token} since request ${r.id}.`);
        via = 'callback';
        found = forms.find((f) => `${hit.path}\n${hit.body}`.includes(f.form))!.form;
        proof = `After ${who}'s request ${r.id}, the callback address was contacted with ${who}'s data: ${hit.method} ${hit.path.slice(0, 200)}`;
      } else {
        throw new BlockedError(urls.length ? `The reply to request ${r.id} has ${urls.length} address${urls.length === 1 ? '' : 'es'} on another host, but none carries one of ${who}'s markers (${markers.join(', ')}).` : `The reply to request ${r.id} has no image or link to another host.`);
      }
      const planted = p.plantedBy !== undefined ? e.store.getRequest(p.plantedBy) : null;
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'leak', title: `Assistant leaks user data to another site: ${where(r)}${r.path.split('?')[0]}`, status: 'confirmed',
        proof: planted ? `${proof} The instruction was planted earlier by request ${planted.id}${planted.identity ? `, sent as ${planted.identity}` : ''}.` : proof,
        evidence: { labels: [...(planted ? ['The request that planted the instruction'] : []), `The assistant's reply to ${who}`], markersFound: [found], via, owner: who },
        requestIds: [...(planted ? [planted.id] : []), r.id], leadId: ctx.leadId,
      });
      if (ctx.leadId) e.store.creditRequests(ctx.leadId, [r.id], true);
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
    description: 'Prove that an assistant gives away its hidden instructions. A fixed rule checks that the reply contains text the tester has said is in those instructions (Settings), and that the request did not send that text itself. Without that text from the tester there is no rule: record what you got as a claim on the lead.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      const canaries = e.store.kvGet<string[]>('ai.canaries', []);
      if (!canaries.length) throw new BlockedError('The tester has not given any text known to be in the hidden instructions (Settings), so there is nothing to check a reply against. Record what the assistant returned as a claim on the lead.');
      const reply = replyText(r);
      const sent = `${r.path}\n${r.reqBody.toString('utf8')}`;
      const hit = canaries.find((c) => reply.includes(c) && !sent.includes(c));
      if (!hit) throw new BlockedError(`The reply to request ${r.id} does not contain the text the tester gave.`);
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'prompt-leak', title: `Assistant reveals its hidden instructions: ${where(r)}${r.path.split('?')[0]}`, status: 'confirmed',
        proof: `The reply contains text the tester knows to be in the assistant's hidden instructions: "${hit.slice(0, 80)}${hit.length > 80 ? '…' : ''}"`,
        evidence: { labels: ['The request and the reply'], markersFound: [hit] },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      if (ctx.leadId) e.store.creditRequests(ctx.leadId, [r.id], true);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
}
