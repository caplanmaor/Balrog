import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, TESTER, callTool, listTools, type Actor } from '../src/core/index.js';
import { plan, positions } from '../src/core/bulk.js';
import { judge } from '../src/core/accessTester.js';

const AGENT: Actor = { kind: 'agent', name: 'bot' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-bulk-'));
let engine: Engine;
let port = 0;
let hits: string[] = [];
const server = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  const url = new URL(req.url!, 'http://x');
  const pin = url.searchParams.get('pin');
  res.writeHead(pin === '0042' ? 200 : 403, { 'content-type': 'text/plain' });
  res.end(pin === '0042' ? 'welcome back, admin' : 'wrong pin');
});
const T = () => ({ scheme: 'http' as const, host: '127.0.0.1', port });
const raw = (target: string) => `GET ${target} HTTP/1.1\nHost: 127.0.0.1:${port}\nConnection: close\n\n`;

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  engine = new Engine(path.join(tmp, 'b.db'));
});
afterAll(async () => { engine.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });

describe('attack planning', () => {
  const t = 'GET /?a=\u00a71\u00a7&b=\u00a72\u00a7 HTTP/1.1\n\n';
  const urls = (type: any, sets: string[][]) => plan(t, type, sets).map((p) => p.raw.split(' ')[1]);
  it('finds positions and strips the marks', () => {
    expect(positions(t).map((p) => p.value)).toEqual(['1', '2']);
  });
  it('sniper: one position at a time, the others keep their value', () => {
    expect(urls('sniper', [['x', 'y']])).toEqual(['/?a=x&b=2', '/?a=y&b=2', '/?a=1&b=x', '/?a=1&b=y']);
  });
  it('battering ram: the same payload everywhere', () => {
    expect(urls('battering-ram', [['x', 'y']])).toEqual(['/?a=x&b=x', '/?a=y&b=y']);
  });
  it('pitchfork: lists walked in step, stopping at the shortest', () => {
    expect(urls('pitchfork', [['x', 'y', 'z'], ['7', '8']])).toEqual(['/?a=x&b=7', '/?a=y&b=8']);
  });
  it('cluster bomb: every combination', () => {
    expect(urls('cluster-bomb', [['x', 'y'], ['7', '8']])).toEqual(['/?a=x&b=7', '/?a=x&b=8', '/?a=y&b=7', '/?a=y&b=8']);
  });
  it('refuses a plan with no positions, no payloads, or too few lists', () => {
    expect(() => plan('GET / HTTP/1.1\n\n', 'sniper', [['x']])).toThrow(/position/);
    expect(() => plan(t, 'sniper', [[]])).toThrow(/payload/);
    expect(() => plan(t, 'cluster-bomb', [['x']])).toThrow(/one payload list per position/);
  });
});

describe('Bulk Sender', () => {
  let id = 0;
  const pins = ['0001', '0042', '1234', '9999'];
  it('the tester runs an attack and the odd response stands out first', async () => {
    const saved = await engine.dispatch(TESTER, 'bulk.save', { title: 'PIN', target: T(), raw: raw('/login?pin=\u00a70000\u00a7'), payloadSets: [pins], ratePerSec: 200, match: ['welcome'] });
    id = (saved.result as any).id;
    expect((saved.result as any).positions).toEqual(['0000']);
    expect(((await engine.dispatch(TESTER, 'bulk.preview', { id })).result as any).total).toBe(4);
    const run = await engine.dispatch(TESTER, 'bulk.run', { id });
    expect(run.status).toBe('ok');
    const { rows, groups } = (await engine.dispatch(TESTER, 'bulk.results', { id })).result as any;
    expect(rows.map((r: any) => r.status)).toEqual([403, 200, 403, 403]);
    expect(rows[1]).toMatchObject({ payloads: ['0042'], matches: [1] });
    expect(groups[0]).toMatchObject({ status: 200, count: 1, examples: ['0042'] });
    expect(((await engine.dispatch(TESTER, 'bulk.list')).result as any[])[0]).toMatchObject({ status: 'done', total: 4, done: 4 });
    expect(((await engine.dispatch(TESTER, 'traffic.list', { source: 'bulk' })).result as any[]).length).toBe(4);
  });
  it('an agent in Assist may draft an attack but not run it', async () => {
    const draft = await engine.dispatch(AGENT, 'bulk.save', { title: 'agent try', target: T(), raw: raw('/login?pin=\u00a7x\u00a7'), payloadSets: [['1', '2']] }, { reason: 'try two pins' });
    expect(draft.status).toBe('ok');
    const run = await engine.dispatch(AGENT, 'bulk.run', { id: (draft.result as any).id }, { reason: 'go' });
    expect(run.status).toBe('blocked');
    expect((await engine.dispatch(AGENT, 'bulk.save', { id, payloadSets: [['x']] }, { reason: 'edit the tester attack' })).status).toBe('blocked');
  });
  it('in Auto, the whole attack is checked against the request limit before the first byte', async () => {
    await engine.dispatch(TESTER, 'scope.set', { include: [{ host: '127.0.0.1', port }] });
    await engine.dispatch(TESTER, 'task.setLimits', { maxRequests: 3, maxRatePerSec: 100, maxSpendUsd: 0 });
    await engine.dispatch(TESTER, 'task.setMode', { mode: 'auto' });
    const draft = await engine.dispatch(AGENT, 'bulk.save', { target: T(), raw: raw('/login?pin=\u00a7x\u00a7'), payloadSets: [pins] }, { reason: 'four pins' });
    hits = [];
    const run = await engine.dispatch(AGENT, 'bulk.run', { id: (draft.result as any).id }, { reason: 'go' });
    expect(run.status).toBe('blocked');
    expect(run.message).toMatch(/needs 4/);
    expect(hits).toEqual([]);
  });
  it('take over stops an agent attack mid-run and no further request goes out', async () => {
    await engine.dispatch(TESTER, 'task.setLimits', { maxRequests: 500, maxRatePerSec: 100, maxSpendUsd: 0, resetUsage: true });
    const many = Array.from({ length: 60 }, (_, i) => String(i).padStart(4, '0'));
    const draft = await engine.dispatch(AGENT, 'bulk.save', { target: T(), raw: raw('/login?pin=\u00a7x\u00a7'), payloadSets: [many], ratePerSec: 40 }, { reason: 'sixty pins' });
    const attackId = (draft.result as any).id;
    hits = [];
    const running = engine.dispatch(AGENT, 'bulk.run', { id: attackId }, { reason: 'go' });
    await new Promise((r) => setTimeout(r, 250));
    await engine.dispatch(TESTER, 'task.takeOver');
    const out = await running;
    const sentAtStop = hits.length;
    expect((out.result as any).stopped).toMatch(/taken over/);
    expect(sentAtStop).toBeGreaterThan(0);
    expect(sentAtStop).toBeLessThan(60);
    await new Promise((r) => setTimeout(r, 150));
    expect(hits.length).toBe(sentAtStop);
    expect(((await engine.dispatch(TESTER, 'bulk.list')).result as any[]).find((a) => a.id === attackId).status).toBe('stopped');
    await engine.dispatch(TESTER, 'task.handBack', {});
  });
});

describe('research graph', () => {
  let area = 0, lead = 0;
  const view = async (id: number) => ((await engine.dispatch(TESTER, 'leads.list')).result as any).leads.find((l: any) => l.id === id);
  it('a lead is an idea until something actually runs for it', async () => {
    area = ((await engine.dispatch(AGENT, 'leads.add', { title: 'Login', kind: 'area' }, { reason: 'map the target' })).result as any).id;
    lead = ((await engine.dispatch(AGENT, 'leads.add', { title: 'PIN can be guessed', parentId: area }, { reason: 'no lockout seen' })).result as any).id;
    expect((await view(lead)).status).toBe('idea');
    // Saying it was tested changes nothing: only the log does.
    await engine.dispatch(AGENT, 'leads.update', { id: lead, note: 'Tested thoroughly, it is vulnerable.' }, { reason: 'note' });
    expect((await view(lead))).toMatchObject({ status: 'idea', requests: 0 });
  });
  it('drafting makes it prepared; sending makes it active, then tested', async () => {
    const tab = await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: raw('/login?pin=0001') }, { reason: 'one guess', leadId: lead });
    const { viewLeads } = await import('../src/core/leads.js');
    const later = () => viewLeads(engine.store, Date.now() + 10 * 60_000).find((l) => l.id === lead)!;
    expect(await view(lead)).toMatchObject({ status: 'active', requests: 0 });
    expect(later().status).toBe('prepared');
    await engine.dispatch(AGENT, 'sender.send', { tabId: (tab.result as any).id }, { reason: 'send the guess', leadId: lead });
    expect(await view(lead)).toMatchObject({ status: 'active', requests: 1 });
    const detail = (await engine.dispatch(TESTER, 'leads.detail', { id: lead })).result as any;
    expect(detail.requests.length).toBe(1);
    expect(detail.attempts.map((a: any) => a.action)).toContain('sender.send');
    expect(later().status).toBe('tested');
  });
  it('stopping keeps the lead and its reason; untested stops are "dropped", not dead ends', async () => {
    const untested = ((await engine.dispatch(AGENT, 'leads.add', { title: 'Timing attack', parentId: area }, { reason: 'idea' })).result as any).id;
    await engine.dispatch(AGENT, 'leads.stop', { id: untested, why: 'out of budget' }, { reason: 'stop' });
    expect(await view(untested)).toMatchObject({ status: 'dropped', stopReason: 'out of budget' });
    await engine.dispatch(AGENT, 'leads.stop', { id: lead, why: 'lockout after 5 tries' }, { reason: 'stop' });
    expect((await view(lead)).status).toBe('dead_end');
    await engine.dispatch(TESTER, 'leads.reopen', { id: lead });
  });
  it('agents leave alone what the tester placed by hand', async () => {
    await engine.dispatch(TESTER, 'leads.update', { id: lead, title: 'PIN brute force' });
    const rename = await engine.dispatch(AGENT, 'leads.update', { id: lead, title: 'something else' }, { reason: 'tidy' });
    expect(rename.status).toBe('blocked');
    expect((await engine.dispatch(AGENT, 'leads.update', { id: lead, note: 'still allowed' }, { reason: 'note' })).status).toBe('ok');
    expect((await engine.dispatch(AGENT, 'leads.remove', { id: lead }, { reason: 'x' })).status).toBe('blocked');
    expect((await engine.dispatch(TESTER, 'leads.update', { id: area, parentId: lead })).status).toBe('error');
  });
  it('a finding lights its lead; MCP tools carry leadId', async () => {
    const findingId = engine.store.addFinding({ author: 'tester', kind: 'idor', title: 't', status: 'confirmed', proof: 'p', evidence: {}, requestIds: [], leadId: null });
    await engine.dispatch(TESTER, 'leads.attachFinding', { findingId, leadId: lead });
    expect((await view(lead)).status).toBe('confirmed');
    const send = listTools(engine).find((t) => t.name === 'sender_send')!;
    expect(Object.keys(send.inputSchema.properties)).toContain('leadId');
    const added = await callTool(engine, 'bot', 'leads_add', { title: 'via mcp', parentId: area, reason: 'r' });
    expect(added.status).toBe('ok');
    // The same call an outside agent makes: the action's own field must not collide with the per-action reason.
    const stop = await callTool(engine, 'bot', 'leads_stop', { id: (added.result as any).id, why: 'nothing there', reason: 'giving up' });
    expect(stop.status).toBe('ok');
    expect((await view((added.result as any).id)).stopReason).toBe('nothing there');
    // `leadId` as a real filter reaches the action instead of being swallowed as a label.
    const filtered = await callTool(engine, 'bot', 'traffic_list', { leadId: lead });
    expect((filtered.result as any[]).length).toBe(1);
    const attach = await callTool(engine, 'bot', 'leads_attachFinding', { findingId, leadId: (added.result as any).id, reason: 'r' });
    expect(attach.status).toBe('ok');
  });
});

describe('action definitions', () => {
  it('no action uses a parameter name the agent interface reserves', () => {
    for (const def of engine.actions.values()) {
      const keys = Object.keys((def.schema as any).shape ?? {});
      expect(keys, def.name).not.toContain('reason');
      expect(keys, def.name).not.toContain('approvalId');
    }
  });
});

describe('Access Tester verdicts', () => {
  const r = (status: number, body: string) => ({ status, headers: [] as [string, string][], body: Buffer.from(body) });
  it('similar but not identical pages with no owner data are inconclusive, not a finding', () => {
    const page = (name: string) => `<html><body><h1>Hello ${name}</h1><ul><li>orders</li><li>invoices</li><li>settings</li><li>help</li><li>sign out</li><li>catalog</li><li>basket</li><li>wishlist</li><li>returns</li><li>contact</li><li>terms</li><li>privacy</li></ul></body></html>`;
    expect(judge(r(200, page('alice')), r(200, page('bob')), r(401, ''), ['alice@shop.test']).verdict).toBe('inconclusive');
    // Identical responses still deserve a look, and so does anything when no markers were given.
    expect(judge(r(200, page('alice')), r(200, page('alice')), r(401, ''), ['alice@shop.test']).verdict).toBe('needs_review');
    expect(judge(r(200, page('alice')), r(200, page('bob')), r(401, ''), []).verdict).toBe('needs_review');
  });
});

describe('research map by endpoint', () => {
  it('folds ids into one endpoint', async () => {
    const { endpointOf, normalizeEndpoint } = await import('../src/core/leads.js');
    expect(endpointOf('/api/orders/1001?x=1')).toBe('/api/orders/{id}');
    expect(endpointOf('/api/users/3f2b8c1e-1a2b-4c3d-9e8f-001122334455/files/')).toBe('/api/users/{id}/files');
    expect(endpointOf('/')).toBe('/');
    expect(normalizeEndpoint('GET https://shop.test/api/orders/:id')).toBe('/api/orders/{id}');
    expect(normalizeEndpoint('api/orders/{orderId}')).toBe('/api/orders/{id}');
  });
  it('puts a lead on the endpoint its requests went to, and lists what nobody tested', async () => {
    const graph = async () => (await engine.dispatch(TESTER, 'leads.graph')).result as any;
    const g = await graph();
    const pin = g.leads.find((l: any) => l.title === 'PIN brute force');
    expect(pin.endpoint).toBe('/login');
    expect(g.endpoints.find((e: any) => e.path === '/login').leadIds).toContain(pin.id);
    // A lead placed by hand sits where its author said, before anything is sent.
    const placed = (await engine.dispatch(AGENT, 'leads.add', { title: 'Orders by id', endpoint: 'GET /api/orders/:id' }, { reason: 'idea' })).result as any;
    const after = await graph();
    expect(after.endpoints.find((e: any) => e.path === '/api/orders/{id}')).toMatchObject({ seen: 0, requests: 0, leadIds: [placed.id] });
    // Traffic nobody attached to a lead still shows, as an untested endpoint. Static files do not.
    for (const p of ['/api/me', '/static/app.js']) {
      const tab = await engine.dispatch(TESTER, 'sender.createTab', { target: T(), raw: raw(p) });
      await engine.dispatch(TESTER, 'sender.send', { tabId: (tab.result as any).id });
    }
    const last = await graph();
    expect(last.endpoints.find((e: any) => e.path === '/api/me')).toMatchObject({ leadIds: [], requests: 0 });
    expect(last.endpoints.some((e: any) => e.path === '/static/app.js')).toBe(false);
  });
  it('accepts a claim only for a lead that had requests sent', async () => {
    const leads = ((await engine.dispatch(TESTER, 'leads.list')).result as any).leads;
    const untested = leads.find((l: any) => l.title === 'Orders by id');
    const tested = leads.find((l: any) => l.title === 'PIN brute force');
    const early = await engine.dispatch(AGENT, 'leads.update', { id: untested.id, claim: 'It is vulnerable.' }, { reason: 'claim' });
    expect(early.status).toBe('blocked');
    const ok = await engine.dispatch(AGENT, 'leads.update', { id: tested.id, claim: 'Pin 0001 returned 403.' }, { reason: 'claim' });
    expect(ok.status).toBe('ok');
    expect(((await engine.dispatch(TESTER, 'leads.list')).result as any).leads.find((l: any) => l.id === tested.id).claim).toBe('Pin 0001 returned 403.');
    expect((await engine.dispatch(TESTER, 'scope.check', { urls: [`http://127.0.0.1:${port}/x`, 'https://example.com/'] })).result).toEqual([true, false]);
  });
});

describe('a draft the agent prepared', () => {
  it('counts for its lead when the tester is the one who sends it', async () => {
    const lead = (await engine.dispatch(AGENT, 'leads.add', { title: 'Profile leak', endpoint: '/api/profile' }, { reason: 'idea' })).result as any;
    const tab = (await engine.dispatch(AGENT, 'sender.createTab', { title: 'profile', target: T(), raw: raw('/api/profile') }, { reason: 'prepare', leadId: lead.id })).result as any;
    const before = ((await engine.dispatch(TESTER, 'leads.list')).result as any).leads.find((l: any) => l.id === lead.id);
    expect(before.requests).toBe(0);
    await engine.dispatch(TESTER, 'sender.send', { tabId: tab.id });
    const after = ((await engine.dispatch(TESTER, 'leads.list')).result as any).leads.find((l: any) => l.id === lead.id);
    expect(after.requests).toBe(1);
  });
});

describe('agent-first defaults', () => {
  it('sends a request that may change data without stopping, unless the tester asked to be asked or marked the endpoint sensitive', async () => {
    await engine.dispatch(TESTER, 'task.setLimits', { maxRequests: 500, maxRatePerSec: 100, maxSpendUsd: 0, resetUsage: true });
    await engine.dispatch(TESTER, 'task.setMode', { mode: 'auto' });
    const post = `POST /login?pin=1 HTTP/1.1\nHost: 127.0.0.1:${port}\nConnection: close\n\n`;
    const tab = (await engine.dispatch(AGENT, 'sender.createTab', { target: T(), raw: post }, { reason: 'post' })).result as any;
    expect((await engine.dispatch(AGENT, 'sender.send', { tabId: tab.id }, { reason: 'post it' })).status).toBe('ok');
    await engine.dispatch(TESTER, 'scope.setSensitive', { patterns: ['/login'] });
    expect((await engine.dispatch(AGENT, 'sender.send', { tabId: tab.id }, { reason: 'post it again' })).status).toBe('needs_approval');
    await engine.dispatch(TESTER, 'scope.setSensitive', { patterns: [] });
    await engine.dispatch(TESTER, 'task.setConfirmChanges', { on: true });
    expect((await engine.dispatch(AGENT, 'sender.send', { tabId: tab.id }, { reason: 'post it a third time' })).status).toBe('needs_approval');
    await engine.dispatch(TESTER, 'task.setConfirmChanges', { on: false });
    expect((await engine.dispatch(AGENT, 'task.setConfirmChanges', { on: false }, { reason: 'x' })).status).toBe('blocked');
  });
  it('lets the agent make a test user from a recorded request without seeing the session', async () => {
    const asAlice = `GET /login?pin=2 HTTP/1.1\nHost: 127.0.0.1:${port}\nCookie: sid=alice-secret-value\nConnection: close\n\n`;
    const tab = (await engine.dispatch(TESTER, 'sender.createTab', { target: T(), raw: asAlice })).result as any;
    const sent = (await engine.dispatch(TESTER, 'sender.send', { tabId: tab.id })).result as any;
    const made = await engine.dispatch(AGENT, 'access.adoptSession', { name: 'User A', requestId: sent.id, markers: ['alice@example.test'] }, { reason: 'owner session' });
    expect(made.status).toBe('ok');
    expect(JSON.stringify(made.result)).not.toContain('alice-secret-value');
    expect(Object.entries(engine.identities['User A'].auth).find(([k]) => /^127\.0\.0\.1:\d+$/.test(k))![1].cookie).toBe('sid=alice-secret-value');
    expect(engine.identities['User A'].markers).toEqual(['alice@example.test']);
    const none = await engine.dispatch(AGENT, 'access.adoptSession', { name: 'User B', requestId: 1 }, { reason: 'no session here' });
    expect(none.status).toBe('blocked');
  });
});

describe('reflected input proof', () => {
  it('confirms only when an HTML page returns a tag from the request unchanged', async () => {
    const page = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      if (u.pathname === '/raw') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<p>${u.searchParams.get('q')}</p>`); }
      if (u.pathname === '/safe') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<p>${(u.searchParams.get('q') ?? '').replace(/</g, '&lt;')}</p>`); }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ q: u.searchParams.get('q') }));
    });
    await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
    const p2 = (page.address() as { port: number }).port;
    const send = async (path: string) => {
      const tab = (await engine.dispatch(TESTER, 'sender.createTab', { target: { scheme: 'http', host: '127.0.0.1', port: p2 }, raw: `GET ${path} HTTP/1.1\nHost: 127.0.0.1:${p2}\nConnection: close\n\n` })).result as any;
      return ((await engine.dispatch(TESTER, 'sender.send', { tabId: tab.id })).result as any).id as number;
    };
    const payload = '?q=%3Cscript%3Ealert(1)%3C/script%3E';
    const raw1 = await send(`/raw${payload}`), safe = await send(`/safe${payload}`), api = await send(`/json${payload}`), plain = await send('/raw?q=hello-world');
    for (const id of [safe, api, plain]) expect((await engine.dispatch(AGENT, 'findings.proveReflection', { requestId: id }, { reason: 'prove' })).status).toBe('blocked');
    const ok = await engine.dispatch(AGENT, 'findings.proveReflection', { requestId: raw1 }, { reason: 'prove' });
    expect(ok.status).toBe('ok');
    expect(ok.result).toMatchObject({ status: 'confirmed', kind: 'reflection', requestIds: [raw1] });
    await new Promise((r) => page.close(r));
  });
});

describe('what counts as an endpoint', () => {
  it('ignores guessed paths that do not exist, and folds odd ids into the endpoint a lead named', async () => {
    const { graphOf } = await import('../src/core/leads.js');
    const app = http.createServer((req, res) => {
      if (req.url!.startsWith('/v1/files/att-')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
      res.writeHead(404); res.end('no');
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    const p3 = (app.address() as { port: number }).port;
    const send = async (path: string) => {
      const tab = (await engine.dispatch(TESTER, 'sender.createTab', { target: { scheme: 'http', host: '127.0.0.1', port: p3 }, raw: `GET ${path} HTTP/1.1\nHost: 127.0.0.1:${p3}\nConnection: close\n\n` })).result as any;
      await engine.dispatch(TESTER, 'sender.send', { tabId: tab.id });
    };
    const lead = (await engine.dispatch(AGENT, 'leads.add', { title: 'Files by id', endpoint: '/v1/files/{id}' }, { reason: 'idea' })).result as any;
    await send('/v1/files/att-9001'); await send('/v1/guess-one'); await send('/v1/guess-two');
    const g = graphOf(engine.store, { include: [{ host: '127.0.0.1', port: p3 }], exclude: [] });
    expect(g.endpoints.find((e) => e.path === '/v1/files/{id}')).toMatchObject({ seen: 1, leadIds: [lead.id] });
    // With every host in view, the same path on two hosts is two endpoints, each named with its host.
    const all = graphOf(engine.store, { include: [], exclude: [] });
    expect(all.endpoints.find((e) => e.path === `127.0.0.1:${p3}/v1/files/{id}`)).toMatchObject({ seen: 1, leadIds: [lead.id] });
    expect(g.endpoints.some((e) => e.path.includes('att-9001') || e.path.includes('guess'))).toBe(false);
    await new Promise((r) => app.close(r));
  });
});
