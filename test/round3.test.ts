import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, TESTER, listTools, type Actor } from '../src/core/index.js';
import { Redactor } from '../src/core/redact.js';
import { makeJwt, transform } from '../src/core/decoder.js';
import { graphOf, viewLeads } from '../src/core/leads.js';

const AGENT: Actor = { kind: 'agent', name: 'bot' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-r3-'));
let engine: Engine;
let port = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  const send = (code: number, type: string, body: string) => { res.writeHead(code, { 'content-type': type }); res.end(body); };
  if (u.pathname === '/.git/config') return send(200, 'text/plain', '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://example.test/app.git\n');
  if (u.pathname === '/download') return send(200, 'text/plain', u.searchParams.get('file')?.includes('passwd') ? 'root:x:0:0:root:/root:/bin/bash\n' : 'hello');
  if (u.pathname === '/search') return send(500, 'text/plain', u.searchParams.get('q')?.includes("'") ? 'SQLITE_ERROR: unrecognized token' : 'boom');
  if (u.pathname.startsWith('/admin/')) return send(403, 'text/plain', 'Admins only');
  send(200, 'text/html', '<p>home</p>');
});
const send = async (target: string, actor: Actor = TESTER, leadId?: number) => {
  const tab = (await engine.dispatch(actor, 'sender.createTab', { target: { scheme: 'http', host: '127.0.0.1', port }, raw: `GET ${target} HTTP/1.1\nHost: 127.0.0.1:${port}\nConnection: close\n\n` }, { reason: 'test', leadId })).result as any;
  return ((await engine.dispatch(actor, 'sender.send', { tabId: tab.id }, { reason: 'test', leadId })).result as any).id as number;
};

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  engine = new Engine(path.join(tmp, 'r3.db'));
  await engine.dispatch(TESTER, 'scope.set', { include: [{ host: '127.0.0.1', port }], exclude: [] });
});
afterAll(async () => { engine.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });

describe('what an agent sees of a token', () => {
  it('shows a signed token\'s claims and hides only its signature', () => {
    const r = new Redactor(engine.store);
    const jwt = makeJwt({ sub: 'gina', role: 'member' }, 'HS256', 'a-real-signing-key');
    const text = `GET /me HTTP/1.1\r\nAuthorization: Bearer ${jwt}\r\n\r\n`;
    const red = r.redactText(text);
    const [head, payload, signature] = jwt.split('.');
    expect(red).toContain(`Bearer ${head}.${payload}.{{secret:`);
    expect(red).not.toContain(signature);
    expect(JSON.parse(transform(red.match(/Bearer (\S+)/)![1], 'jwt-decode')).payload).toMatchObject({ sub: 'gina', role: 'member' });
    expect(r.restoreText(red)).toBe(text);
  });
  it('hides well-known token shapes found in a response body, and leaves a short typed value alone', () => {
    const r = new Redactor(engine.store);
    const red = r.redactText('url = https://deploy:ghp_abcdefghijklmnopqrstuvwxyz0123456789@git.test/app.git\nAWS=AKIAABCDEFGHIJKLMNOP');
    expect(red).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(red).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(r.redactText('GET / HTTP/1.1\r\nAuthorization: carol\r\n\r\n')).toContain('Authorization: carol');
  });
  it('builds unsigned and HMAC-signed tokens to test how a target checks them', async () => {
    expect(makeJwt({ role: 'owner' }, 'none')).toMatch(/^[\w-]+\.[\w-]+\.$/);
    const out = await engine.dispatch(AGENT, 'decoder.makeJwt', { payload: { role: 'owner' }, alg: 'HS256', key: 'secret' });
    const token = (out.result as any).token as string;
    expect(JSON.parse(transform(token, 'jwt-decode'))).toMatchObject({ header: { alg: 'HS256' }, payload: { role: 'owner' } });
    expect(token.split('.')[2].length).toBeGreaterThan(20);
  });
});

describe('proof beyond the two-user test', () => {
  it('confirms served Git data, a file read through a parameter and an injected database error, and nothing else', async () => {
    const lead = (await engine.dispatch(AGENT, 'leads.add', { title: 'Git data served', endpoint: '/.git/config' }, { reason: 'idea' })).result as any;
    const git = await send('/.git/config'), passwd = await send('/download?file=../../etc/passwd'), sql = await send("/search?q=a'"), home = await send('/'), boom = await send('/search?q=a');
    for (const id of [home, boom]) expect((await engine.dispatch(AGENT, 'findings.proveExposure', { requestId: id }, { reason: 'prove' })).status).toBe('blocked');
    const a = await engine.dispatch(AGENT, 'findings.proveExposure', { requestId: git }, { reason: 'prove', leadId: lead.id });
    expect(a.result).toMatchObject({ status: 'confirmed', kind: 'exposure', leadId: lead.id });
    expect((a.result as any).title).toContain(`127.0.0.1:${port}/.git/config`);
    expect(((await engine.dispatch(AGENT, 'findings.proveExposure', { requestId: passwd }, { reason: 'prove' })).result as any).title).toMatch(/^System file read/);
    expect(((await engine.dispatch(AGENT, 'findings.proveExposure', { requestId: sql }, { reason: 'prove' })).result as any).title).toMatch(/^Database error/);
    // The request that proved it now counts for the lead it proved, though the tester sent it before the lead had any.
    expect(viewLeads(engine.store).find((l) => l.id === lead.id)).toMatchObject({ status: 'confirmed', requests: 1, byHand: 0 });
  });
  it('lets only the tester confirm a lead by hand, keeps that apart from proof, and lets them take it back', async () => {
    const lead = (await engine.dispatch(AGENT, 'leads.add', { title: 'Odd download behaviour', endpoint: '/download' }, { reason: 'idea' })).result as any;
    expect((await engine.dispatch(TESTER, 'findings.confirmByHand', { leadId: lead.id })).status).toBe('blocked');
    await send('/download?file=a', AGENT, lead.id);
    expect((await engine.dispatch(AGENT, 'findings.confirmByHand', { leadId: lead.id }, { reason: 'sure' })).status).toBe('blocked');
    expect(listTools(engine).some((t) => /confirmByHand|withdraw|setDepth/.test(t.name))).toBe(false);
    const f = (await engine.dispatch(TESTER, 'findings.confirmByHand', { leadId: lead.id, note: 'Checked it myself.' })).result as any;
    expect(f).toMatchObject({ kind: 'by-hand', status: 'confirmed', author: 'tester' });
    expect(viewLeads(engine.store).find((l) => l.id === lead.id)).toMatchObject({ status: 'confirmed', confirmed: 1, byHand: 1 });
    const proven = engine.store.listFindings().find((x) => x.kind === 'exposure')!;
    expect((await engine.dispatch(TESTER, 'findings.withdraw', { id: proven.id })).status).toBe('blocked');
    expect((await engine.dispatch(TESTER, 'findings.withdraw', { id: f.id })).status).toBe('ok');
    expect(viewLeads(engine.store).find((l) => l.id === lead.id)!.status).not.toBe('confirmed');
  });
});

describe('requests sent before their lead existed', () => {
  it('count for a lead once credited, and a swept path is not left as untested', async () => {
    const sweep = (await engine.dispatch(AGENT, 'leads.add', { title: 'Sweep for hidden paths', endpoint: '/' }, { reason: 'idea' })).result as any;
    const a = await send('/admin/users', AGENT, sweep.id), b = await send('/admin/payroll', AGENT, sweep.id);
    const early = await send('/download?file=readme');
    const lead = (await engine.dispatch(AGENT, 'leads.add', { title: 'Admin area refuses staff', endpoint: '/admin/users', requestIds: [early] }, { reason: 'idea' })).result as any;
    expect((await engine.dispatch(AGENT, 'leads.update', { id: lead.id, claim: 'Refused as expected.' }, { reason: 'note' })).status).toBe('ok');
    // Already counted for the sweep: crediting does not take them away from it.
    expect(((await engine.dispatch(AGENT, 'leads.credit', { leadId: lead.id, requestIds: [a, b] }, { reason: 'count' })).result as any).counted).toBe(0);
    const g = graphOf(engine.store, engine.scope);
    expect(g.endpoints.find((e) => e.path === '/admin/payroll')).toMatchObject({ leadIds: [], requests: 1 });
  });
});

describe('depth', () => {
  it('is thorough by default and only the tester changes it', async () => {
    expect(((await engine.dispatch(AGENT, 'task.get')).result as any).depth).toBe('thorough');
    expect((await engine.dispatch(AGENT, 'task.setDepth', { depth: 'quick' }, { reason: 'faster' })).status).toBe('blocked');
    await engine.dispatch(TESTER, 'task.setDepth', { depth: 'quick' });
    expect(engine.depth).toBe('quick');
  });
});
