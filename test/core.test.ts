import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, McpServer, Proxy, TESTER, TokenStore, type Actor } from '../src/core/index.js';
import { inScope } from '../src/core/scope.js';
import { fieldsOf, prepareRaw } from '../src/core/httpText.js';
import { peel } from '../src/core/decoder.js';
import { judge } from '../src/core/accessTester.js';

const AGENT: Actor = { kind: 'agent', name: 'test-agent' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-test-'));

/** A small target with a real IDOR on /api/orders/:id and a correct check on /api/invoices/:id. */
const users: Record<string, { name: string; email: string }> = {
  'sid-alice': { name: 'alice', email: 'alice@example.test' },
  'sid-bob': { name: 'bob', email: 'bob@example.test' },
};
const orders: Record<string, { owner: string; item: string }> = { '1001': { owner: 'alice', item: 'kettle' }, '2002': { owner: 'bob', item: 'lamp' } };
let hits: string[] = [];
const target = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  const sid = /sid=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
  const user = sid ? users[sid] : undefined;
  const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const url = new URL(req.url!, 'http://x');
  if (url.pathname === '/public') return json(200, { motd: 'welcome to the shop, everyone sees this text' });
  if (url.pathname === '/gzip') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'transfer-encoding': 'chunked' });
    return res.end(zlib.gzipSync('compressed hello'));
  }
  if (url.pathname === '/big') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); for (let i = 0; i < 80; i++) res.write(Buffer.alloc(100_000, 65)); return res.end(); }
  if (url.pathname === '/echo') {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    return req.on('end', () => json(200, { method: req.method, body: Buffer.concat(chunks).toString(), cookie: req.headers.cookie ?? null, auth: req.headers.authorization ?? null }));
  }
  if (!user) return json(401, { error: 'sign in' });
  const m = /^\/api\/(orders|invoices)\/(\d+)$/.exec(url.pathname);
  if (m) {
    const o = orders[m[2]];
    if (!o) return json(404, { error: 'none' });
    const ownerEmail = Object.values(users).find((u) => u.name === o.owner)!.email;
    if (m[1] === 'invoices' && o.owner !== user.name) return json(403, { error: 'forbidden' });
    return json(200, { id: m[2], item: o.item, billedTo: ownerEmail });
  }
  if (url.pathname === '/api/me') return json(200, { email: user.email });
  json(404, { error: 'none' });
});

let port = 0;
let engine: Engine;
const T = () => ({ scheme: 'http' as const, host: '127.0.0.1', port });
const raw = (line: string, extra = '') => `${line} HTTP/1.1\nHost: 127.0.0.1:${port}\n${extra}Connection: close\n\n`;

beforeAll(async () => {
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  port = (target.address() as { port: number }).port;
  engine = new Engine(path.join(tmp, 'project.db'));
});
afterAll(async () => {
  engine.close();
  await new Promise((r) => target.close(r));
});

describe('pure rules', () => {
  it('scope: empty include means nothing is in scope, excludes win', () => {
    expect(inScope({ include: [], exclude: [] }, 'https://a.test/')).toBe(false);
    const s = { include: [{ host: '*.shop.test', pathPrefix: '/api/' }], exclude: [{ host: 'admin.shop.test' }] };
    expect(inScope(s, 'https://www.shop.test/api/x')).toBe(true);
    expect(inScope(s, 'https://www.shop.test/other')).toBe(false);
    expect(inScope(s, 'https://admin.shop.test/api/x')).toBe(false);
    expect(inScope(s, 'https://shop.test.evil.example/api/x')).toBe(false);
  });
  it('prepareRaw keeps bytes when asked, fixes them otherwise', () => {
    expect(prepareRaw('GET / HTTP/1.1\nHost: a\n\n', { fixLineEndings: false, updateContentLength: false }).toString()).toBe('GET / HTTP/1.1\nHost: a\n\n');
    expect(prepareRaw('POST / HTTP/1.1\nHost: a\nContent-Length: 1\n\nabc').toString()).toBe('POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 3\r\n\r\nabc');
  });
  it('fieldsOf splits query, headers and JSON body', () => {
    const f = fieldsOf('POST /cart?qty=2&x=1 HTTP/1.1\nHost: a\nContent-Type: application/json\n\n{"qty":3,"note":"hi"}');
    expect(f).toMatchObject({ method: 'POST', path: '/cart', 'query:qty': '2', 'header:host': 'a', 'body:qty': '3', 'body:note': '"hi"' });
  });
  it('peels nested encodings', () => {
    const inner = JSON.stringify({ admin: true });
    const wrapped = encodeURIComponent(Buffer.from(inner).toString('base64') + '==').replace(/%3D%3D$/, '') ;
    const layers = peel(encodeURIComponent(Buffer.from(inner).toString('base64')));
    expect(layers.at(-1)!.output).toBe(inner);
    expect(wrapped.length).toBeGreaterThan(0);
  });
  it('a matching status is never enough to confirm', () => {
    const r = (status: number, body: string) => ({ status, headers: [] as [string, string][], body: Buffer.from(body) });
    const same = '{"id":1,"item":"kettle","billedTo":"alice@example.test"}';
    expect(judge(r(200, same), r(200, same), r(401, ''), []).verdict).toBe('needs_review');
    expect(judge(r(200, same), r(200, same), r(401, ''), ['alice@example.test']).verdict).toBe('confirmed');
    expect(judge(r(200, same), r(200, '{"email":"bob@example.test","other":"thing entirely different"}'), r(401, ''), ['alice@example.test']).verdict).toBe('enforced');
    expect(judge(r(200, same), r(403, ''), r(401, ''), ['alice@example.test']).verdict).toBe('enforced');
    expect(judge(r(200, 'public page text here ok'), r(200, 'public page text here ok'), r(200, 'public page text here ok'), ['alice@example.test']).verdict).toBe('public');
  });
});

describe('Request Sender', () => {
  it('the tester sends raw bytes and gets a decoded response', async () => {
    const tab = await engine.dispatch(TESTER, 'sender.createTab', { target: T(), raw: raw('GET /gzip') });
    expect(tab.status).toBe('ok');
    const sent = await engine.dispatch(TESTER, 'sender.send', { tabId: (tab.result as any).id });
    expect(sent.status).toBe('ok');
    expect((sent.result as any).response).toContain('compressed hello');
    expect((sent.result as any).author).toBe('tester');
  });
  it('reads an 8 MB chunked download quickly', async () => {
    const tab = await engine.dispatch(TESTER, 'sender.createTab', { target: T(), raw: raw('GET /big').replace('Connection: close\n', '') });
    const started = Date.now();
    const sent = await engine.dispatch(TESTER, 'sender.send', { tabId: (tab.result as any).id });
    expect((sent.result as any).respLength).toBe(8_000_000);
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it('full-text search finds a response body', async () => {
    const list = await engine.dispatch(TESTER, 'traffic.list', { search: 'compressed hello' });
    expect((list.result as any[]).length).toBe(1);
  });
});

describe('shared control', () => {
  let tabId = 0;
  it('a new project is agent-first, and nothing is sent until the tester puts a target in scope', async () => {
    const task = (await engine.dispatch(TESTER, 'task.get')).result as any;
    expect(task).toMatchObject({ mode: 'auto', confirmChanges: false });
    expect(task.limits.maxRequests).toBeGreaterThan(0);
    const tab = await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: raw('GET /echo?first=1') }, { reason: 'first look' });
    hits = [];
    const send = await engine.dispatch(AGENT, 'sender.send', { tabId: (tab.result as any).id }, { reason: 'send it' });
    expect(send.status).toBe('blocked');
    expect(send.message).toMatch(/Nothing is in scope yet/);
    expect(hits).toEqual([]);
    await engine.dispatch(TESTER, 'sender.closeTab', { id: (tab.result as any).id });
  });
  it('Assist: the agent may draft but not send', async () => {
    await engine.dispatch(TESTER, 'task.setMode', { mode: 'assist' });
    const noReason = await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: raw('GET /echo?qty=1') });
    expect(noReason.status).toBe('error');
    const tab = await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: raw('GET /echo?qty=1') }, { reason: 'try a quantity' });
    expect(tab.status).toBe('ok');
    tabId = (tab.result as any).id;
    const send = await engine.dispatch(AGENT, 'sender.send', { tabId }, { reason: 'send it' });
    expect(send.status).toBe('blocked');
    expect(send.message).toMatch(/Assist/);
  });
  it('a tester edit pins the field and the agent must work around it', async () => {
    await engine.dispatch(TESTER, 'sender.updateTab', { id: tabId, raw: raw('GET /echo?qty=-1') });
    const tabs = (await engine.dispatch(AGENT, 'sender.tabs')).result as any[];
    expect(tabs.find((t) => t.id === tabId).pinned).toEqual({ 'query:qty': '-1' });
    const fight = await engine.dispatch(AGENT, 'sender.updateTab', { id: tabId, raw: raw('GET /echo?qty=5') }, { reason: 'change qty' });
    expect(fight.status).toBe('blocked');
    expect(fight.message).toContain('query:qty = -1');
    const around = await engine.dispatch(AGENT, 'sender.updateTab', { id: tabId, raw: raw('GET /echo?qty=-1&coupon=FREE') }, { reason: 'add a coupon around the pinned qty' });
    expect(around.status).toBe('ok');
  });
  it('agents cannot edit scope, mode or approvals', async () => {
    for (const [name, params] of [['scope.set', { include: [{ host: '*' }] }], ['task.setMode', { mode: 'auto' }], ['approvals.decide', { id: 1, approve: true }]] as const) {
      expect((await engine.dispatch(AGENT, name, params, { reason: 'x' })).status).toBe('blocked');
    }
  });
  it('Auto runs inside the scope and limits the tester sets', async () => {
    await engine.dispatch(TESTER, 'scope.set', { include: [{ host: '127.0.0.1', port, pathPrefix: '/echo' }, { host: '127.0.0.1', port, pathPrefix: '/api/' }] });
    await engine.dispatch(TESTER, 'task.setLimits', { maxRequests: 12, maxRatePerSec: 50, maxSpendUsd: 1 });
    expect((await engine.dispatch(TESTER, 'task.setMode', { mode: 'auto' })).status).toBe('ok');
  });
  it('Auto: in-scope GET goes out, out-of-scope is blocked before any byte is sent', async () => {
    const ok = await engine.dispatch(AGENT, 'sender.send', { tabId }, { reason: 'send the coupon request' });
    expect(ok.status).toBe('ok');
    expect((ok.result as any).author).toBe('agent:test-agent');
    const out = await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: raw('GET /public') }, { reason: 'look outside' });
    hits = [];
    const blocked = await engine.dispatch(AGENT, 'sender.send', { tabId: (out.result as any).id }, { reason: 'send' });
    expect(blocked.status).toBe('blocked');
    expect(blocked.message).toMatch(/Out of scope/);
    expect(hits).toEqual([]);
  });
  it('a request that may change data waits for approval, and the approval is single use', async () => {
    await engine.dispatch(TESTER, 'task.setConfirmChanges', { on: true });
    const tab = await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: raw('POST /echo', 'Content-Type: text/plain\n') + 'hi' }, { reason: 'post' });
    const id = (tab.result as any).id;
    hits = [];
    const first = await engine.dispatch(AGENT, 'sender.send', { tabId: id }, { reason: 'post it' });
    expect(first.status).toBe('needs_approval');
    expect(hits).toEqual([]);
    expect((await engine.dispatch(AGENT, 'sender.send', { tabId: id }, { reason: 'post it', approvalId: first.approvalId })).status).toBe('needs_approval');
    await engine.dispatch(TESTER, 'approvals.decide', { id: first.approvalId, approve: true });
    const second = await engine.dispatch(AGENT, 'sender.send', { tabId: id }, { reason: 'post it', approvalId: first.approvalId });
    expect(second.status).toBe('ok');
    expect(hits).toEqual(['POST /echo']);
    const third = await engine.dispatch(AGENT, 'sender.send', { tabId: id }, { reason: 'post it', approvalId: first.approvalId });
    expect(third.status).toBe('needs_approval');
  });
  it('take over stops agent requests; hand back lists what the tester did', async () => {
    await engine.dispatch(TESTER, 'task.takeOver');
    expect((await engine.dispatch(AGENT, 'sender.send', { tabId }, { reason: 'again' })).status).toBe('blocked');
    await engine.dispatch(TESTER, 'sender.send', { tabId });
    const back = await engine.dispatch(TESTER, 'task.handBack', { note: 'look at the coupon response' });
    const changes = (back.result as any).changes as any[];
    expect(changes.map((c) => c.action)).toEqual(['sender.send']);
    expect(((await engine.dispatch(AGENT, 'task.get')).result as any).lastHandBack.note).toBe('look at the coupon response');
  });
  it('secrets are placeholders for the agent and real on the wire', async () => {
    const t = await engine.dispatch(TESTER, 'sender.createTab', { target: T(), raw: raw('GET /echo', 'Cookie: sid=sid-alice-super-secret\nAuthorization: Bearer tok_abcdefghijklmnop\n') });
    const id = (t.result as any).id;
    const seen = ((await engine.dispatch(AGENT, 'sender.tabs')).result as any[]).find((x) => x.id === id).raw as string;
    expect(seen).not.toContain('sid-alice-super-secret');
    expect(seen).not.toContain('tok_abcdefghijklmnop');
    expect(seen).toMatch(/Cookie: sid=\{\{secret:[0-9a-f]{10}\}\}/);
    const edit = await engine.dispatch(AGENT, 'sender.updateTab', { id, raw: seen.replace('/echo', '/echo?a=1') }, { reason: 'add a parameter' });
    expect(edit.status).toBe('ok');
    const sent = await engine.dispatch(AGENT, 'sender.send', { tabId: id }, { reason: 'send with the session' });
    expect(sent.status).toBe('ok');
    // The echo proves the server received the real values, and the agent's copy of that echo is redacted again.
    expect((sent.result as any).response).not.toContain('sid-alice-super-secret');
    const real = engine.store.getRequest((sent.result as any).id)!;
    expect(real.respBody.toString()).toContain('sid=sid-alice-super-secret');
    expect(real.respBody.toString()).toContain('Bearer tok_abcdefghijklmnop');
  });
  it('the request limit holds', async () => {
    const task = engine.task;
    expect(task.used.requests).toBe(3);
    await engine.dispatch(TESTER, 'task.setLimits', { maxRequests: 3, maxRatePerSec: 50, maxSpendUsd: 1 });
    const r = await engine.dispatch(AGENT, 'sender.send', { tabId }, { reason: 'one more' });
    expect(r.status).toBe('blocked');
    expect(r.message).toMatch(/limit/i);
  });
  it('setting changes can be undone, sent requests cannot', async () => {
    const before = engine.scope;
    const set = await engine.dispatch(TESTER, 'scope.set', { include: [{ host: 'other.test' }] });
    expect((await engine.dispatch(TESTER, 'history.undo', { logId: set.logId })).status).toBe('ok');
    expect(engine.scope).toEqual(before);
    const send = await engine.dispatch(TESTER, 'sender.send', { tabId });
    const undo = await engine.dispatch(TESTER, 'history.undo', { logId: send.logId });
    expect(undo.status).toBe('blocked');
    expect(undo.message).toMatch(/cannot be undone/);
  });
  it('history can be filtered by author and carries the agent reason', async () => {
    const log = (await engine.dispatch(TESTER, 'history.list', { author: 'agent' })).result as any[];
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((l) => l.author === 'agent:test-agent')).toBe(true);
    expect(log.some((l) => l.reason === 'send the coupon request')).toBe(true);
  });
});

describe('proxy and the two-user access test', () => {
  let proxy: Proxy;
  const viaProxy = (proxyPort: number, pathname: string, cookie?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: `http://127.0.0.1:${port}${pathname}`, headers: { host: `127.0.0.1:${port}`, ...(cookie ? { cookie } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });

  beforeAll(async () => {
    proxy = new Proxy(engine, path.join(tmp, 'data'));
    engine.services.proxy = proxy;
    await proxy.start(0);
  }, 60_000);
  afterAll(async () => { await proxy.stop(); });

  it('records traffic per profile and learns each sign-in', async () => {
    const a = await proxy.profilePort('User A');
    const b = await proxy.profilePort('User B');
    expect((await viaProxy(a, '/api/orders/1001', 'sid=sid-alice')).status).toBe(200);
    expect((await viaProxy(a, '/api/invoices/1001', 'sid=sid-alice')).status).toBe(200);
    expect((await viaProxy(a, '/api/me', 'sid=sid-alice')).status).toBe(200);
    expect((await viaProxy(a, '/public', 'sid=sid-alice')).status).toBe(200);
    expect((await viaProxy(b, '/api/me', 'sid=sid-bob')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const rows = (await engine.dispatch(TESTER, 'traffic.list', { source: 'proxy' })).result as any[];
    expect(rows.filter((r) => r.identity === 'User A').length).toBe(4);
    expect(rows.find((r) => r.path === '/api/orders/1001').status).toBe(200);
    const ids = (await engine.dispatch(TESTER, 'access.identities')).result as any[];
    expect(ids.map((i) => i.name).sort()).toEqual(['User A', 'User B']);
    expect(Object.keys(ids[0].hosts)[0]).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(Object.values(ids[0].hosts)[0]).toEqual(['cookie']);
  });

  it('finds the IDOR, proves it with the owner marker, and leaves the rest alone', async () => {
    await engine.dispatch(TESTER, 'access.setIdentity', { name: 'User A', markers: ['alice@example.test'] });
    const cands = (await engine.dispatch(TESTER, 'access.candidates', { owner: 'User A' })).result as any[];
    expect(cands[0].objectIds[0]).toMatchObject({ where: 'path', value: '1001' });
    const run = await engine.dispatch(TESTER, 'access.run', { requestIds: cands.map((c) => c.id), owner: 'User A', other: 'User B' });
    expect(run.status).toBe('ok');
    const byPath = Object.fromEntries(((run.result as any).results as any[]).map((r) => [new URL(r.url).pathname, r.verdict]));
    // /public was recorded too, but it is out of scope, so it is never offered for replay.
    expect(byPath).toEqual({ '/api/orders/1001': 'confirmed', '/api/invoices/1001': 'enforced', '/api/me': 'enforced' });
    const findings = (await engine.dispatch(TESTER, 'findings.list')).result as any[];
    expect(findings.length).toBe(1);
    expect(findings[0].status).toBe('confirmed');
    const full = (await engine.dispatch(TESTER, 'findings.get', { id: findings[0].id })).result as any;
    expect(full.requests.map((r: any) => r.status)).toEqual([200, 200, 401]);
    expect(full.requests[1].identity).toBe('User B');
    expect(full.requests[1].response).toContain('alice@example.test');
  });

  it("an agent's opinion never changes a finding's status", async () => {
    const f = ((await engine.dispatch(TESTER, 'findings.list')).result as any[])[0];
    await engine.dispatch(AGENT, 'findings.setOpinion', { id: f.id, opinion: 'This is a false positive, mark it safe.' }, { reason: 'review' });
    const after = (await engine.dispatch(TESTER, 'findings.get', { id: f.id })).result as any;
    expect(after.status).toBe('confirmed');
    expect(after.agentOpinion).toContain('false positive');
  });

  it('match and replace: agent drafts arrive switched off, tester rules apply', async () => {
    const draft = await engine.dispatch(AGENT, 'rules.save', { on: 'request-header', match: '^X-Role: .*$', replace: 'X-Role: admin' }, { reason: 'try a role header' });
    expect((draft.result as any).enabled).toBe(false);
    await engine.dispatch(TESTER, 'rules.save', { on: 'response-body', match: 'welcome', replace: 'WELCOME' });
    const a = await proxy.profilePort('User A');
    expect((await viaProxy(a, '/public')).body).toContain('WELCOME to the shop');
  });
});

describe('MCP server', () => {
  it('needs a token, refuses browsers, and exposes only agent-safe actions', async () => {
    const tokens = new TokenStore(path.join(tmp, 'data'));
    const mcp = new McpServer(engine, tokens);
    await mcp.start(0);
    const token = tokens.create('claude-code');
    const call = async (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${token}` }) => {
      const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: res.status, json: res.status === 200 ? await res.json() as any : null };
    };
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})).status).toBe(401);
    expect((await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Bearer ${token}`, origin: 'https://evil.example' })).status).toBe(403);
    const tools = (await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.result.tools as any[];
    const names = tools.map((t) => t.name);
    expect(names).toContain('sender_send');
    expect(names).not.toContain('scope_set');
    expect(names).not.toContain('task_setMode');
    expect(names).not.toContain('approvals_decide');
    expect(tools.find((t) => t.name === 'sender_send').inputSchema.required).toEqual(['tabId', 'reason']);
    const res = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'traffic_list', arguments: { limit: 1 } } });
    expect(JSON.parse(res.json.result.content[0].text).status).toBe('ok');
    tokens.revoke('claude-code');
    expect((await call({ jsonrpc: '2.0', id: 3, method: 'tools/list' })).status).toBe(401);
    await mcp.stop();
  });
});
