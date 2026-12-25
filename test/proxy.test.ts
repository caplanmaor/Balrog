import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import * as mockttp from 'mockttp';
import { WebSocket, WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, Proxy, TESTER } from '../src/core/index.js';
import { Redactor } from '../src/core/redact.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-proxy-'));
let engine: Engine;
let proxy: Proxy;
let proxyPort = 0;
let plain: http.Server;
let secure: https.Server;
let wss: WebSocketServer;
let plainPort = 0;
let securePort = 0;
let seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];

const handler: http.RequestListener = (req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"text":"Hel"}\n\n');
      setTimeout(() => res.end('data: {"text":"lo"}\n\n'), 600);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'session=server-issued-session-value; HttpOnly' });
    res.end(`hello from ${req.url}`);
  });
};

/** A GET through the proxy the way a browser does it: CONNECT, then TLS that must verify against the Balrog CA. */
function httpsViaProxy(pathname: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const connect = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `localhost:${securePort}` });
    connect.on('error', reject);
    connect.on('connect', (_res, socket) => {
      const s = tls.connect({ socket, servername: 'localhost', ca: fs.readFileSync(proxy.caCertPath()), ALPNProtocols: ['http/1.1'] }, () => {
        s.write(`GET ${pathname} HTTP/1.1\r\nHost: localhost:${securePort}\r\nConnection: close\r\n\r\n`);
      });
      const chunks: Buffer[] = [];
      s.on('data', (c: Buffer) => chunks.push(c));
      s.on('end', () => resolve(Buffer.concat(chunks).toString()));
      s.on('error', reject);
    });
    connect.end();
  });
}

function plainViaProxy(method: string, pathname: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method, path: `http://127.0.0.1:${plainPort}${pathname}`, headers: { host: `127.0.0.1:${plainPort}`, 'x-test': 'original' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out waiting');
};

beforeAll(async () => {
  engine = new Engine(path.join(tmp, 'p.db'));
  proxy = new Proxy(engine, path.join(tmp, 'data'));
  engine.services.proxy = proxy;
  await proxy.start(0);
  proxyPort = proxy.status().port!;
  plain = http.createServer(handler);
  wss = new WebSocketServer({ server: plain });
  wss.on('connection', (ws) => ws.on('message', (m, binary) => ws.send(binary ? m : `echo:${m.toString()}`, { binary })));
  await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
  plainPort = (plain.address() as net.AddressInfo).port;
  // A target with a certificate no client would trust, as staging servers often have.
  const selfSigned = await mockttp.generateCACertificate({ subject: { commonName: 'localhost' }, bits: 2048 });
  secure = https.createServer({ key: selfSigned.key, cert: selfSigned.cert }, handler);
  await new Promise<void>((r) => secure.listen(0, '127.0.0.1', r));
  securePort = (secure.address() as net.AddressInfo).port;
}, 60_000);

afterAll(async () => {
  await proxy.stop();
  wss.close();
  plain.closeAllConnections(); secure.closeAllConnections();
  plain.close(); secure.close();
  engine.close();
});

describe('HTTPS interception', () => {
  it('decrypts, records and forwards HTTPS, with a certificate that verifies against the local CA', async () => {
    const raw = await httpsViaProxy('/secret?x=1');
    expect(raw).toContain('200');
    expect(raw).toContain('hello from /secret?x=1');
    await until(async () => ((await engine.dispatch(TESTER, 'traffic.list', { search: '/secret' })).result as any[])[0]?.status === 200);
    const row = ((await engine.dispatch(TESTER, 'traffic.list', { search: '/secret' })).result as any[])[0];
    expect(row).toMatchObject({ scheme: 'https', host: 'localhost', port: securePort, path: '/secret?x=1', status: 200 });
  });
  it('the CA private key stays on this machine with a fresh key per install', async () => {
    const other = new Proxy(engine, path.join(tmp, 'data2'));
    await other.start(0);
    expect(other.status().caFingerprint).not.toBe(proxy.status().caFingerprint);
    await other.stop();
  });
});

describe('streamed replies', () => {
  it('passes a reply through as it arrives, and records it whole when it ends', async () => {
    const first = await new Promise<{ ms: number; whole: Promise<string> }>((resolve, reject) => {
      const t0 = Date.now();
      const req = http.get({ host: '127.0.0.1', port: proxyPort, path: `http://127.0.0.1:${plainPort}/stream`, headers: { host: `127.0.0.1:${plainPort}` } }, (res) => {
        let text = '';
        const whole = new Promise<string>((done) => res.on('end', () => done(text)));
        res.on('data', (c) => { text += c; resolve({ ms: Date.now() - t0, whole }); });
      });
      req.on('error', reject);
    });
    // The stream takes 600 ms to finish. Its first piece must not wait for that.
    expect(first.ms).toBeLessThan(400);
    expect(await first.whole).toContain('"lo"');
    await until(async () => ((await engine.dispatch(TESTER, 'traffic.list', { search: '/stream' })).result as any[])[0]?.status === 200);
    const row = ((await engine.dispatch(TESTER, 'traffic.list', { search: '/stream' })).result as any[])[0];
    expect(((await engine.dispatch(TESTER, 'traffic.get', { id: row.id })).result as any).reply).toBe('Hello');
  });
});

describe('WebSockets', () => {
  it('passes messages both ways and records them', async () => {
    const agent = new http.Agent();
    (agent as any).createConnection = () => net.connect(proxyPort, '127.0.0.1');
    const ws = new WebSocket(`ws://127.0.0.1:${plainPort}/socket`, { agent });
    const reply = await new Promise<string>((resolve, reject) => {
      ws.on('open', () => ws.send('ping-from-test'));
      ws.on('message', (m) => resolve(m.toString()));
      ws.on('error', reject);
    });
    expect(reply).toBe('echo:ping-from-test');
    ws.close();
    await until(async () => ((await engine.dispatch(TESTER, 'traffic.websockets')).result as any[]).length >= 2);
    const msgs = (await engine.dispatch(TESTER, 'traffic.websockets')).result as any[];
    expect(msgs.map((m) => m.data).sort()).toEqual(['echo:ping-from-test', 'ping-from-test']);
    expect(new Set(msgs.map((m) => m.direction)).size).toBe(2);
  });
});

describe('intercept', () => {
  it('holds a request, sends the edited version, and records what was actually sent', async () => {
    await engine.dispatch(TESTER, 'intercept.set', { enabled: true });
    seen = [];
    const pending = plainViaProxy('POST', '/pay', 'amount=10');
    await until(() => proxy.interceptQueue().length === 1);
    expect(seen).toEqual([]);
    const held = proxy.interceptQueue()[0] as any;
    expect(held.raw).toContain('POST /pay HTTP/1.1');
    const edited: string = held.raw.replace('amount=10', 'amount=-10').replace('x-test: original', 'x-test: edited');
    expect((await engine.dispatch(TESTER, 'intercept.resolve', { id: held.id, decision: 'forward', raw: edited })).status).toBe('ok');
    expect((await pending).status).toBe(200);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/pay', body: 'amount=-10' });
    expect(seen[0].headers['x-test']).toBe('edited');
    const row = ((await engine.dispatch(TESTER, 'traffic.list', { search: '/pay' })).result as any[])[0];
    expect(((await engine.dispatch(TESTER, 'traffic.get', { id: row.id })).result as any).request).toContain('amount=-10');
  });
  it('a dropped request never reaches the target', async () => {
    seen = [];
    const pending = plainViaProxy('GET', '/dropme').then(() => 'answered', () => 'closed');
    await until(() => proxy.interceptQueue().length === 1);
    await engine.dispatch(TESTER, 'intercept.resolve', { id: (proxy.interceptQueue()[0] as any).id, decision: 'drop' });
    expect(await pending).toBe('closed');
    expect(seen).toEqual([]);
  });
  it('turning intercept off releases everything held', async () => {
    const pending = plainViaProxy('GET', '/release');
    await until(() => proxy.interceptQueue().length === 1);
    await engine.dispatch(TESTER, 'intercept.set', { enabled: false });
    expect((await pending).status).toBe(200);
    expect(proxy.interceptQueue()).toEqual([]);
  });
});

describe('redaction', () => {
  it('hides secrets in headers, cookies, JWTs and JSON, and restores them exactly', () => {
    const r = new Redactor(engine.store);
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const text = [
      'GET /x HTTP/1.1', 'Host: a.test', 'Cookie: sid=abcdef123456; theme=dark-mode-1', 'Authorization: Bearer live_token_value_1',
      'X-Api-Key: key-0123456789', 'Accept: text/html', '', `{"access_token":"tok_live_abcdef","name":"alice","jwt":"${jwt}"}`,
    ].join('\r\n');
    const red = r.redactText(text);
    for (const secret of ['abcdef123456', 'live_token_value_1', 'key-0123456789', 'tok_live_abcdef', jwt]) expect(red).not.toContain(secret);
    expect(red).toContain('Accept: text/html');
    expect(red).toContain('"name":"alice"');
    expect(red).toContain('Authorization: Bearer {{secret:');
    expect(red).toMatch(/Cookie: sid=\{\{secret:[0-9a-f]{10}\}\}; theme=\{\{secret:/);
    expect(r.restoreText(red)).toBe(text);
    // Stable: the same secret always gets the same placeholder, across restarts too.
    expect(new Redactor(engine.store).redactText(text)).toBe(red);
  });
  it('a secret echoed in a response body is hidden there too', () => {
    const r = new Redactor(engine.store);
    r.redactText('Cookie: sid=reflected-session-9911');
    expect(r.redactText('<p>your session is reflected-session-9911</p>')).not.toContain('reflected-session-9911');
  });
  it('an unknown placeholder is left alone rather than guessed', () => {
    expect(new Redactor(engine.store).restoreText('x {{secret:0000000000}} y')).toBe('x {{secret:0000000000}} y');
  });
});
