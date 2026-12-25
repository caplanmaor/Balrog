import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, TESTER, callTool, type Actor } from '../src/core/index.js';
import { Redactor } from '../src/core/redact.js';
import { Store } from '../src/core/store.js';

const AGENT: Actor = { kind: 'agent', name: 'bot' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-r4-'));
let engine: Engine;
let port = 0;
let limited = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  const send = (code: number, body: string, headers: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'text/plain', ...headers }); res.end(body); };
  if (u.pathname === '/limited') { limited++; return limited === 2 ? send(429, 'slow down', { 'retry-after': '1' }) : send(200, `ok ${u.searchParams.get('n')}`); }
  if (u.pathname === '/always-limited') return send(429, 'slow down', { 'retry-after': '1' });
  if (u.pathname === '/me') return send(req.headers.authorization === 'Bearer token-of-nora-0001' ? 200 : 401, 'nora private note');
  send(200, 'home');
});
const T = () => ({ scheme: 'http' as const, host: '127.0.0.1', port });
const raw = (line: string, headers = '') => `${line} HTTP/1.1\nHost: 127.0.0.1:${port}\n${headers}Connection: close\n\n`;
const send = async (line: string, actor: Actor = TESTER, headers = '') => {
  const tab = (await engine.dispatch(actor, 'sender.createTab', { target: T(), raw: raw(line, headers) }, { reason: 'test' })).result as any;
  return engine.dispatch(actor, 'sender.send', { tabId: tab.id }, { reason: 'test' });
};

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  engine = new Engine(path.join(tmp, 'r4.db'));
  await engine.dispatch(TESTER, 'scope.set', { include: [{ host: '127.0.0.1', port }], exclude: [] });
  await engine.dispatch(TESTER, 'task.setLimits', { maxRequests: 500, maxRatePerSec: 50, maxSpendUsd: 1 });
});
afterAll(async () => { engine.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });

describe('Bulk Sender and rate limiting', () => {
  it('waits when the target says to and sends the row again, so no answer is lost', async () => {
    const a = (await engine.dispatch(TESTER, 'bulk.save', { title: 'ids', target: T(), raw: raw('GET /limited?n=§1§'), type: 'sniper', payloadSets: [['1', '2', '3']], ratePerSec: 50 })).result as any;
    const out = (await engine.dispatch(TESTER, 'bulk.run', { id: a.id })).result as any;
    expect(out.stopped).toBeNull();
    expect(out.rateLimited).toMatch(/1 time/);
    const rows = engine.store.listResults(a.id);
    expect(rows.map((r) => r.status)).toEqual([200, 200, 200]);
  });
  it('stops and says so when the target keeps limiting', async () => {
    const a = (await engine.dispatch(TESTER, 'bulk.save', { title: 'blocked', target: T(), raw: raw('GET /always-limited?n=§1§'), type: 'sniper', payloadSets: [['1', '2']], ratePerSec: 50 })).result as any;
    const out = (await engine.dispatch(TESTER, 'bulk.run', { id: a.id })).result as any;
    expect(out.stopped).toMatch(/rate limiting/);
    expect(engine.store.listResults(a.id)).toHaveLength(0);
  }, 15000);
  it('a run the app was closed on is stopped when the project opens again', () => {
    const file = path.join(tmp, 'stuck.db');
    const s = new Store(file);
    const a = s.saveAttack({ title: 'x', target: T(), raw: 'GET / HTTP/1.1\n\n', type: 'sniper', payloadSets: [[]], ratePerSec: 1, match: [], author: 'tester', status: 'running', total: 3 } as any);
    s.close();
    const again = new Store(file);
    expect(again.getAttack(a.id)!.status).toBe('stopped');
    again.close();
  });
});

describe('guards', () => {
  it('a request that sends the target to a host outside scope waits for the tester', async () => {
    const out = await send('GET /fetch?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data', AGENT);
    expect(out.status).toBe('needs_approval');
    const [ask] = (await engine.dispatch(TESTER, 'approvals.list', { status: 'pending' })).result as any[];
    expect(ask.why).toMatch(/169\.254\.169\.254.*out of scope/);
    expect(ask.ask.what).toMatch(/^send GET \/fetch/);
    expect((await send(`GET /fetch?url=http://127.0.0.1:${port}/me`, AGENT)).status).toBe('ok');
  });
  it('a misspelled parameter is an error', async () => {
    const out = await callTool(engine, 'bot', 'bulk_save', { title: 'x', target: T(), raw: raw('GET /'), payloads: [['a']], reason: 'x' });
    expect(out.status).toBe('error');
    expect(out.message).toMatch(/"payloads" \(did you mean "payloadSets"\?\)/);
  });
  it('hides KEY=value secrets in plain text and leaves placeholders alone', () => {
    const r = new Redactor(engine.store);
    const text = 'AccessKeyId=AKIAABCDEFGHIJKLMNOP\nSecretAccessKey=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\ndb_password: hunter2-very-long\nmode=fast';
    const red = r.redactText(text);
    expect(red).not.toContain('wJalrXUtnFEMI');
    expect(red).not.toContain('hunter2-very-long');
    expect(red).toContain('mode=fast');
    expect(r.redactText(red)).toBe(red);
    expect(r.restoreText(red)).toBe(text);
  });
});

describe('test users an agent signed in', () => {
  it('their requests are offered in the Access Tester', async () => {
    const first = (await send('GET /me', AGENT, 'Authorization: Bearer token-of-nora-0001\n')).result as any;
    await engine.dispatch(AGENT, 'access.adoptSession', { name: 'nora', requestId: first.id, markers: ['nora private note'] }, { reason: 'nora' });
    await send('GET /limited?n=9', AGENT, 'Authorization: Bearer token-of-nora-0001\n');
    const found = (await engine.dispatch(TESTER, 'access.candidates', { owner: 'nora' })).result as any[];
    expect(found.map((c) => c.path).sort()).toEqual(['/limited?n=9', '/me']);
    const users = (await engine.dispatch(TESTER, 'access.identities')).result as any[];
    expect(Object.values(users.find((u) => u.name === 'nora').seenAt)[0]).toBeGreaterThan(0);
  });
  it('project.info names the open project', async () => {
    engine.project = { id: 'p1', name: 'Forum' };
    expect(((await engine.dispatch(AGENT, 'project.info')).result as any).project).toEqual({ id: 'p1', name: 'Forum' });
  });
});

describe('agent tools', () => {
  let app: http.Server, wss: any, aport = 0, logins = 0;
  const sessions = new Map<string, number>();
  const A = () => ({ scheme: 'http' as const, host: '127.0.0.1', port: aport });
  const araw = (line: string, headers = '', body = '') => `${line} HTTP/1.1\nHost: 127.0.0.1:${aport}\n${headers}Connection: close\n\n${body}`;
  const posts: string[] = [];
  beforeAll(async () => {
    const { WebSocketServer } = await import('ws');
    app = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const send = (code: number, text: string, headers: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'text/html', ...headers }); res.end(text); };
        const sid = /sid=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
        if (u.pathname === '/login') { const s = `s${++logins}`; sessions.set(s, Date.now()); return send(200, 'in', { 'set-cookie': `sid=${s}; Path=/` }); }
        if (u.pathname === '/expire') { sessions.clear(); return send(200, 'gone'); }
        if (u.pathname === '/note') return sid && sessions.has(sid) ? send(200, 'the note of dana: lighthouse-42') : send(401, 'sign in');
        if (u.pathname === '/post') { posts.push(new URLSearchParams(body).get('text') ?? ''); return send(200, 'saved'); }
        if (u.pathname === '/thread') return send(200, `<ul>${posts.map((p) => `<li>${p}</li>`).join('')}</ul>`);
        if (u.pathname === '/go') return send(302, '', { location: u.searchParams.get('u') ?? '/' });
        send(200, 'home');
      });
    });
    wss = new WebSocketServer({ server: app, path: '/ws' });
    wss.on('connection', (sock: any) => { sock.send('hello'); sock.on('message', (m: Buffer) => sock.send(`echo ${m.toString()}`)); });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    aport = (app.address() as { port: number }).port;
    await engine.dispatch(TESTER, 'scope.set', { include: [{ host: '127.0.0.1', port }, { host: '127.0.0.1', port: aport }], exclude: [] });
  });
  afterAll(async () => { wss.close(); app.closeAllConnections(); await new Promise((r) => app.close(r)); });
  const once = async (line: string, extra: Record<string, unknown> = {}, body = '', headers = '') =>
    engine.dispatch(AGENT, 'sender.request', { target: A(), raw: araw(line, headers, body), ...extra }, { reason: 'test' });

  it('sends in one call, and as a test user', async () => {
    const login = (await once('POST /login')).result as any;
    expect(login.status).toBe(200);
    const mine = (await once('GET /note', {}, '', `Cookie: sid=s${logins}\n`)).result as any;
    await engine.dispatch(AGENT, 'access.adoptSession', { name: 'dana', requestId: mine.id, markers: ['lighthouse-42'] }, { reason: 'dana' });
    const as = await once('GET /note', { as: 'dana' });
    expect((as.result as any).status).toBe(200);
    expect(engine.store.getRequest((as.result as any).id)!.identity).toBe('dana');
    await engine.dispatch(AGENT, 'access.saveSignIn', { name: 'dana', requestIds: [login.id] }, { reason: 'dana' });
  });
  it('signs a user in again when the session has run out', async () => {
    await once('GET /expire');
    expect(((await once('GET /note', { as: 'dana' })).result as any).status).toBe(401);
    const again = await engine.dispatch(AGENT, 'access.signIn', { name: 'dana' }, { reason: 'expired' });
    expect(again.status).toBe('ok');
    expect(JSON.stringify(again.result)).not.toMatch(/sid=s\d/);
    expect(((await once('GET /note', { as: 'dana' })).result as any).status).toBe(200);
  });
  it('the two-user check signs in again on its own', async () => {
    const note = (await once('GET /note', { as: 'dana' })).result as any;
    const other = (await once('GET /note', {}, '', 'Cookie: sid=nobody\n')).result as any;
    await engine.dispatch(AGENT, 'access.adoptSession', { name: 'eve', requestId: other.id }, { reason: 'eve' });
    await once('GET /expire');
    const out = (await engine.dispatch(AGENT, 'access.run', { requestIds: [note.id], owner: 'dana', other: 'eve' }, { reason: 'check' })).result as any;
    expect(out.signedInAgain).toMatch(/dana was signed in again/);
    expect(out.results[0].verdict).toBe('enforced');
  });
  it('talks over a WebSocket and records it', async () => {
    const out = await engine.dispatch(AGENT, 'websocket.exchange', { target: A(), path: '/ws', send: ['ping'], listenMs: 400 }, { reason: 'ws' });
    const r = out.result as any;
    expect(r.connected).toBe(true);
    expect(r.messages.map((m: any) => `${m.direction} ${m.text}`)).toEqual(['sent ping', 'received hello', 'received echo ping']);
    expect(engine.store.getRequest(r.requestId)!.status).toBe(101);
    const blocked = await engine.dispatch(AGENT, 'websocket.exchange', { target: { scheme: 'http', host: '127.0.0.1', port: 9 }, path: '/ws' }, { reason: 'ws' });
    expect(blocked.status).toBe('blocked');
  });
  it('proves stored input from the request that saved it and the page that shows it', async () => {
    const save = (await once('POST /post', {}, 'text=%3Cscript%3Ealert(7)%3C%2Fscript%3E', 'Content-Type: application/x-www-form-urlencoded\n')).result as any;
    const show = (await once('GET /thread')).result as any;
    const out = await engine.dispatch(AGENT, 'findings.proveStored', { storeRequestId: save.id, showRequestId: show.id }, { reason: 'prove' });
    expect(out.message).toBeUndefined();
    expect((out.result as any).kind).toBe('stored');
    expect((await engine.dispatch(AGENT, 'findings.proveStored', { storeRequestId: save.id, showRequestId: save.id }, { reason: 'prove' })).status).toBe('blocked');
  });
  it('proves an open redirect, and not a redirect that stays on the site', async () => {
    const away = (await once('GET /go?u=https://evil.example/x')).result as any;
    expect((await engine.dispatch(AGENT, 'findings.proveRedirect', { requestId: away.id }, { reason: 'prove' })).status).toBe('ok');
    const home = (await once('GET /go?u=/thread')).result as any;
    expect((await engine.dispatch(AGENT, 'findings.proveRedirect', { requestId: home.id }, { reason: 'prove' })).status).toBe('blocked');
  });
  it('retests a finding and says whether it is still there', async () => {
    const stored = engine.store.listFindings().find((x) => x.kind === 'stored')!;
    const before = posts.length;
    const still = (await engine.dispatch(TESTER, 'findings.retest', { id: stored.id })).result as any;
    expect(still.result).toBe('still there');
    expect(posts.length).toBe(before);
    posts.length = 0;
    const fixed = (await engine.dispatch(AGENT, 'findings.retest', { id: stored.id }, { reason: 'after the fix' })).result as any;
    expect(fixed.result).toBe('fixed');
    expect(engine.store.getFinding(stored.id)!.status).toBe('confirmed');
    expect((engine.store.getFinding(stored.id)!.evidence as any).retests).toHaveLength(2);
  });
  it('writes a report with commands to reproduce, without sessions', async () => {
    const note = (await once('GET /note', { as: 'dana' })).result as any;
    const byHand = await engine.dispatch(TESTER, 'findings.annotate', { id: engine.store.listFindings().find((x) => x.kind === 'redirect')!.id, severity: 'info', notes: 'Used in the password reset mail.' });
    expect(byHand.status).toBe('ok');
    expect((await engine.dispatch(AGENT, 'findings.annotate', { id: 1, severity: 'low' }, { reason: 'x' })).status).toBe('blocked');
    const md = ((await engine.dispatch(AGENT, 'findings.report', {})).result as any).markdown as string;
    expect(md).toMatch(/\| Info \| Open redirect/);
    expect(md).toContain('Used in the password reset mail.');
    expect(md).toContain('curl -i');
    expect(md).toContain('Retested');
    const { curlOf } = await import('../src/core/report.js');
    const rec = engine.store.getRequest(note.id)!;
    expect(curlOf(rec)).toContain('<session of dana>');
    expect(curlOf(rec)).not.toMatch(/sid=s\d/);
    expect(curlOf(rec, true)).toMatch(/sid=s\d/);
  });
});
