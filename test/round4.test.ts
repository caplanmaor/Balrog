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
