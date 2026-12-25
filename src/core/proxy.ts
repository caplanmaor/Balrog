import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import * as mockttp from 'mockttp';
import type { Engine, ProxyControl } from './engine.js';
import type { HeaderPairs, MatchReplaceRule } from './types.js';
import { inScope } from './scope.js';
import { decodeBody, headText, looksText, parseRequest } from './httpText.js';
import { authHeadersOf } from './accessTester.js';

interface Held {
  id: string;
  ts: number;
  method: string;
  url: string;
  identity: string | null;
  raw: string;
  resolve: (r: { decision: 'forward' | 'drop'; raw?: string }) => void;
}

const toHeaderObject = (pairs: HeaderPairs) => {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of pairs) {
    if (k.startsWith(':')) continue;
    const key = k.toLowerCase();
    const cur = out[key];
    out[key] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v];
  }
  return out;
};

function applyRules(rules: MatchReplaceRule[], on: MatchReplaceRule['on'], text: string): string {
  let out = text;
  for (const r of rules) {
    if (!r.enabled || r.on !== on) continue;
    try { out = out.replace(new RegExp(r.match, 'gm'), r.replace); } catch { /* invalid rule: skip */ }
  }
  return out;
}
function applyHeaderRules(rules: MatchReplaceRule[], on: MatchReplaceRule['on'], headers: HeaderPairs): HeaderPairs | null {
  if (!rules.some((r) => r.enabled && r.on === on)) return null;
  const before = headers.filter(([k]) => !k.startsWith(':')).map(([k, v]) => `${k}: ${v}`).join('\n');
  const after = applyRules(rules, on, before);
  if (after === before) return null;
  return after.split('\n').filter((l) => l.trim()).map((l) => { const i = l.indexOf(':'); return i === -1 ? [l, ''] : [l.slice(0, i), l.slice(i + 1).trim()]; }) as HeaderPairs;
}

/**
 * The intercepting proxy. Records HTTP and WebSocket traffic, applies match and replace rules and
 * holds requests while intercept is on. Each browser profile connects through its own local port,
 * which is how a request is tied to User A or User B without touching the request itself.
 */
export class Proxy implements ProxyControl {
  private server: mockttp.Mockttp | null = null;
  private port: number | null = null;
  private ca: { key: string; cert: string } | null = null;
  private fingerprint: string | null = null;
  private pending = new Map<string, { rowId: number; started: number }>();
  private held = new Map<string, Held>();
  private forwarders = new Map<string, { server: net.Server; port: number }>();
  /** Local port of a forwarder's outbound socket -> profile name. */
  private profileBySocket = new Map<number, { profile: string }>();

  constructor(private engine: Engine, private dataDir: string) {}

  status() {
    return {
      running: !!this.server, port: this.port, caFingerprint: this.fingerprint,
      profilePorts: Object.fromEntries([...this.forwarders].map(([k, v]) => [k, v.port])),
    };
  }
  caCertPath() { return path.join(this.dataDir, 'balrog-ca.pem'); }

  private async loadCa() {
    if (this.ca) return this.ca;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const keyPath = path.join(this.dataDir, 'balrog-ca.key');
    if (fs.existsSync(keyPath) && fs.existsSync(this.caCertPath())) {
      this.ca = { key: fs.readFileSync(keyPath, 'utf8'), cert: fs.readFileSync(this.caCertPath(), 'utf8') };
    } else {
      // Generated on this machine and never shared, so no two installs trust the same key.
      this.ca = await mockttp.generateCACertificate({ subject: { commonName: 'Balrog Proxy CA', organizationName: 'Balrog (local testing only)' }, bits: 2048 });
      fs.writeFileSync(keyPath, this.ca.key, { mode: 0o600 });
      fs.writeFileSync(this.caCertPath(), this.ca.cert);
    }
    this.fingerprint = await mockttp.generateSPKIFingerprint(this.ca.cert);
    return this.ca;
  }

  async start(port = 8080) {
    if (this.server) return;
    const ca = await this.loadCa();
    const passthrough = this.engine.store.kvGet<string[]>('passthroughHosts', []);
    const server = mockttp.getLocal({
      https: { key: ca.key, cert: ca.cert, tlsPassthrough: passthrough.map((hostname) => ({ hostname })) },
      http2: 'fallback', recordTraffic: false, suggestChanges: false,
    });
    // Editing a response means holding all of it first, which stalls a reply that arrives in pieces (a chat answer, live notifications).
    // So responses are only held while a response rule is switched on; otherwise they pass straight through and are recorded when they end.
    const editsResponses = () => this.engine.store.kvGet<MatchReplaceRule[]>('rules', []).some((r) => r.enabled && r.on.startsWith('response-'));
    await server.forAnyRequest().matching(() => editsResponses()).thenPassThrough({
      ignoreHostHttpsErrors: true,
      beforeRequest: (req) => this.onRequest(req),
      beforeResponse: (res, req) => this.onResponse(res, req),
    });
    await server.forUnmatchedRequest().thenPassThrough({ ignoreHostHttpsErrors: true, beforeRequest: (req) => this.onRequest(req) });
    await server.forAnyWebSocket().thenPassThrough({ ignoreHostHttpsErrors: true });
    const ws = (m: mockttp.WebSocketMessage) => {
      this.engine.store.addWsMessage(m.streamId, m.direction, m.isBinary, Buffer.from(m.content));
      this.engine.changed('websockets');
    };
    await server.on('websocket-message-received', ws);
    await server.on('websocket-message-sent', ws);
    await server.on('response', (res) => { void this.finish(res.id, res.statusCode, res.rawHeaders as HeaderPairs, res.body.buffer, null); });
    await server.on('abort', (req) => { void this.finish(req.id, null, [], Buffer.alloc(0), req.error?.message ?? req.error?.code ?? 'Aborted'); });
    await server.start(port);
    this.server = server;
    this.port = server.port;
    this.engine.changed('proxy');
  }

  /** Forgets everything tied to the open project: held requests go on, requests in flight are not recorded, and test browsers lose their connection. */
  reset() {
    for (const h of this.held.values()) h.resolve({ decision: 'forward' });
    this.held.clear();
    this.pending.clear();
    for (const f of this.forwarders.values()) f.server.close();
    this.forwarders.clear();
    this.profileBySocket.clear();
  }

  async stop() {
    this.reset();
    await this.server?.stop();
    this.server = null;
    this.port = null;
    this.engine.changed('proxy');
  }

  /** A local port that forwards to the proxy and labels everything through it with the profile's name. */
  async profilePort(profile: string): Promise<number> {
    const existing = this.forwarders.get(profile);
    if (existing) return existing.port;
    if (!this.port) throw new Error('Start the proxy first.');
    const main = this.port;
    const server = net.createServer((client) => {
      const upstream = net.connect(main, '127.0.0.1');
      let local = 0;
      upstream.once('connect', () => { local = upstream.localPort ?? 0; this.profileBySocket.set(local, label); });
      const label = { profile };
      const end = () => { client.destroy(); upstream.destroy(); if (this.profileBySocket.get(local) === label) this.profileBySocket.delete(local); };
      client.on('error', end); upstream.on('error', end); client.on('close', end); upstream.on('close', end);
      client.pipe(upstream); upstream.pipe(client);
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = (server.address() as net.AddressInfo).port;
    this.forwarders.set(profile, { server, port });
    this.engine.changed('proxy');
    return port;
  }

  interceptQueue() {
    return [...this.held.values()].map(({ resolve: _r, ...rest }) => rest);
  }
  resolveIntercept(id: string, decision: 'forward' | 'drop', raw?: string) {
    const h = this.held.get(id);
    if (!h) return false;
    this.held.delete(id);
    h.resolve({ decision, raw });
    this.engine.changed('intercept');
    return true;
  }

  private async onRequest(req: mockttp.CompletedRequest): Promise<mockttp.requestSteps.CallbackRequestResult | void> {
    const e = this.engine;
    const rules = e.store.kvGet<MatchReplaceRule[]>('rules', []);
    const identity = (req.remotePort && this.profileBySocket.get(req.remotePort)?.profile) || null;
    let method = req.method;
    let url = req.url;
    let headers = (req.rawHeaders as HeaderPairs).map(([k, v]) => [k, v] as [string, string]);
    let body = req.body.buffer;
    const result: mockttp.requestSteps.CallbackRequestResult = {};

    const newUrl = applyRules(rules, 'request-url', url);
    if (newUrl !== url) { url = newUrl; result.url = url; }
    const newHeaders = applyHeaderRules(rules, 'request-header', headers);
    if (newHeaders) { headers = newHeaders; result.headers = toHeaderObject(headers); }
    if (body.length && looksText(body) && rules.some((r) => r.enabled && r.on === 'request-body')) {
      const text = body.toString('utf8');
      const next = applyRules(rules, 'request-body', text);
      if (next !== text) { body = Buffer.from(next, 'utf8'); result.rawBody = body; }
    }

    const scope = e.scope;
    if (e.store.kvGet('intercept', false) && (!scope.include.length || inScope(scope, url))) {
      const u = new URL(url);
      const raw = headText(`${method} ${u.pathname}${u.search} HTTP/1.1`, headers.filter(([k]) => !k.startsWith(':'))) + '\r\n\r\n' + (looksText(body) ? body.toString('utf8') : '');
      const decision = await new Promise<{ decision: 'forward' | 'drop'; raw?: string }>((resolve) => {
        this.held.set(req.id, { id: req.id, ts: Date.now(), method, url, identity, raw, resolve });
        e.changed('intercept');
      });
      if (decision.decision === 'drop') {
        this.record(req.id, identity, method, url, headers, body, 'Dropped by the tester');
        return { response: 'close' };
      }
      if (decision.raw !== undefined && decision.raw !== raw) {
        const edited = parseRequest(decision.raw.replace(/\r?\n/g, '\r\n'));
        method = edited.method || method;
        headers = edited.headers;
        body = edited.body;
        const origin = `${u.protocol}//${u.host}`;
        url = /^https?:\/\//i.test(edited.target) ? edited.target : origin + edited.target;
        Object.assign(result, { method, url, headers: toHeaderObject(headers), rawBody: body });
      }
    }

    this.record(req.id, identity, method, url, headers, body, null);
    if (identity) {
      try { const u = new URL(url); e.observeAuth(identity, `${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`, authHeadersOf(headers)); } catch { /* bad URL */ }
    }
    return Object.keys(result).length ? result : undefined;
  }

  private record(id: string, identity: string | null, method: string, url: string, headers: HeaderPairs, body: Buffer, error: string | null) {
    let u: URL;
    try { u = new URL(url); } catch { return; }
    const scheme = u.protocol === 'https:' ? 'https' : 'http';
    const rowId = this.engine.store.insertRequest({
      source: 'proxy', author: 'tester', identity, method,
      target: { scheme, host: u.hostname, port: u.port ? Number(u.port) : scheme === 'https' ? 443 : 80 },
      path: u.pathname + u.search, reqHeaders: headers, reqBody: body,
    });
    if (error) this.engine.store.setResponse(rowId, { status: null, respHeaders: [], respBody: Buffer.alloc(0), durationMs: 0, error });
    else this.pending.set(id, { rowId, started: performance.now() });
    this.engine.changed('traffic');
  }

  private async onResponse(res: mockttp.requestSteps.PassThroughResponse, _req: mockttp.CompletedRequest): Promise<mockttp.requestSteps.CallbackResponseResult | void> {
    const rules = this.engine.store.kvGet<MatchReplaceRule[]>('rules', []);
    if (!rules.some((r) => r.enabled && r.on.startsWith('response-'))) return;
    let headers = res.rawHeaders as HeaderPairs;
    let changed = false;
    const out: { statusCode: number; headers?: Record<string, string | string[]>; body?: Buffer } = { statusCode: res.statusCode };
    const newHeaders = applyHeaderRules(rules, 'response-header', headers);
    if (newHeaders) { headers = newHeaders; changed = true; }
    const decoded = (await res.body.getDecodedBuffer()) ?? Buffer.alloc(0);
    let body = decoded;
    if (decoded.length && looksText(decoded)) {
      const text = decoded.toString('utf8');
      const next = applyRules(rules, 'response-body', text);
      if (next !== text) { body = Buffer.from(next, 'utf8'); changed = true; }
    }
    if (!changed) return;
    // The edited body is sent decoded, so the encoding headers must go with it.
    const sent = headers.filter(([k]) => !/^(content-encoding|content-length|transfer-encoding)$/i.test(k));
    out.headers = toHeaderObject(sent);
    out.body = body;
    await this.finish(res.id, res.statusCode, sent, body, null);
    return out as mockttp.requestSteps.CallbackResponseResult;
  }

  private async finish(id: string, status: number | null, headers: HeaderPairs, body: Buffer, error: string | null) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.engine.store.setResponse(p.rowId, {
      status, respHeaders: headers, respBody: decodeBody(body, headers), durationMs: performance.now() - p.started, error,
    });
    this.engine.changed('traffic');
  }
}
