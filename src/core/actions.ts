import { z } from 'zod';
import type { Engine } from './engine.js';
import { DEFAULT_TASK } from './engine.js';
import {
  actorLabel, BlockedError, type Identity, type MatchReplaceRule, type RequestRecord, type Scope, type SenderTab,
} from './types.js';
import { changedFields, fieldsOf, headText, looksText, parseRequest, prepareRaw, urlOf } from './httpText.js';
import { inScope, SAFE_METHODS } from './scope.js';
import { endpointOf } from './leads.js';
import { authHeadersOf, buildReplay, findObjectIds, judge, type Verdict } from './accessTester.js';
import { signInUser } from './actions3.js';
import { assembledReply, isStream } from './aiPack.js';
import { makeJwt, DECODER_OPS, diffLines, peel, transform } from './decoder.js';

const targetSchema = z.object({ scheme: z.enum(['http', 'https']), host: z.string().min(1), port: z.number().int().min(1).max(65535) });
const scopeRule = z.object({ host: z.string().min(1), scheme: z.enum(['http', 'https']).optional(), port: z.number().int().optional(), pathPrefix: z.string().optional() });
const none = z.object({});

function bodyText(body: Buffer, mime: string | null, max: number): string {
  if (!body.length) return '';
  if (!looksText(body, mime)) return `[binary body, ${body.length} bytes]`;
  const text = body.subarray(0, max).toString('utf8');
  return body.length > max ? `${text}\n[truncated, ${body.length} bytes in total]` : text;
}

export const urlOfRecord = (r: Pick<RequestRecord, 'scheme' | 'host' | 'port' | 'path'>) =>
  `${r.scheme}://${r.host}${r.port === (r.scheme === 'https' ? 443 : 80) ? '' : ':' + r.port}${r.path}`;

/** Request and response as text, the same view the tester reads. */
export function viewRequest(r: RequestRecord, maxBody = 200_000) {
  const { reqHeaders, reqBody, respHeaders, respBody, rawRequest, ...summary } = r;
  const request = rawRequest && looksText(rawRequest)
    ? rawRequest.subarray(0, Math.max(maxBody, 8192)).toString('utf8')
    : headText(`${r.method} ${r.path} HTTP/1.1`, reqHeaders) + '\r\n\r\n' + bodyText(reqBody, null, maxBody);
  const response = r.status === null
    ? ''
    : headText(`HTTP/1.1 ${r.status}`, respHeaders) + '\r\n\r\n' + bodyText(respBody, r.mime, maxBody);
  // What an assistant said, as the user would read it: a stream or WebSocket messages joined up, or the text out of a JSON reply.
  const reply = r.status !== null ? assembledReply(r).slice(0, maxBody) : '';
  const pieces = reply && (r.status === 101 || isStream(r));
  return { ...summary, url: urlOfRecord(r), request, reply, response: pieces ? `${response}\r\n\r\n--- The streamed reply, put together ---\r\n${reply}` : response };
}

const tabView = (t: SenderTab) => {
  const fields = fieldsOf(t.raw);
  return { ...t, pinned: Object.fromEntries(t.pins.map((p) => [p, fields[p] ?? null])) };
};

function kvSetting<T>(e: Engine, key: string, value: T, topic: string) {
  const previous = e.store.kvGet<unknown>(key, null);
  e.store.kvSet(key, value);
  e.changed(topic);
  return { kind: 'kv', key, previous, topic };
}

/** A recorded request as editable HTTP/1.1 text, with its own authentication kept. */
function replayText(r: RequestRecord): string {
  return buildReplay(r, authHeadersOf(r.reqHeaders)).toString('utf8').replace(/\r\nConnection: close\r\n/, '\r\n');
}

export function registerActions(e: Engine) {
  // ---------------------------------------------------------------- project
  e.define({
    name: 'project.info', tool: 'settings', effect: 'read', schema: none,
    description: 'The open project (its id changes when the tester opens another one, and everything you were working on stays behind in the old one), whether permission to test was confirmed, and hosts passed through without interception.',
    run: (e) => ({ result: { project: e.project, permissionConfirmed: e.store.kvGet('permissionConfirmed', false), passthroughHosts: e.store.kvGet<string[]>('passthroughHosts', []) } }),
  });
  e.define({
    name: 'project.confirmPermission', tool: 'settings', effect: 'control', schema: none,
    description: 'The tester confirms they have permission to test the targets in this project.',
    run: (e) => { e.store.kvSet('permissionConfirmed', true); return {}; },
  });
  e.define({
    name: 'project.setPassthrough', tool: 'settings', effect: 'setting', testerOnly: true, schema: z.object({ hosts: z.array(z.string()) }),
    description: 'Hosts whose TLS is passed through untouched, for sites that break under interception. Takes effect when the proxy restarts. Tester only.',
    run: async (e, p) => {
      const undo = kvSetting(e, 'passthroughHosts', p.hosts, 'settings');
      const proxy = e.services.proxy;
      if (proxy?.status().running) { const port = proxy.status().port ?? undefined; await proxy.stop(); await proxy.start(port); }
      return { undo };
    },
  });

  // ---------------------------------------------------------------- scope and task control
  e.define({
    name: 'scope.get', tool: 'scope', effect: 'read', schema: none,
    description: 'Read the scope rules. Agent requests outside scope are blocked.',
    run: (e) => ({ result: { scope: e.scope, sensitive: e.sensitive } }),
  });
  e.define({
    name: 'scope.set', tool: 'scope', effect: 'setting', testerOnly: true,
    schema: z.object({ include: z.array(scopeRule), exclude: z.array(scopeRule).default([]) }),
    description: 'Set the scope rules. Tester only.',
    run: (e, p) => ({ undo: kvSetting<Scope>(e, 'scope', p, 'scope') }),
  });
  e.define({
    name: 'scope.setSensitive', tool: 'scope', effect: 'setting', testerOnly: true,
    schema: z.object({ patterns: z.array(z.string()) }),
    description: 'Mark endpoints (regular expressions on the URL) as sensitive, so even GET requests ask for approval. Tester only.',
    run: (e, p) => ({ undo: kvSetting(e, 'sensitive', p.patterns, 'scope') }),
  });
  e.define({
    name: 'task.get', tool: 'agent', effect: 'read', schema: none,
    description: 'Read the control mode, limits, usage, whether the tester has taken over, and the last hand-back note.',
    run: (e) => ({ result: { ...e.task, confirmChanges: e.confirmChanges, depth: e.depth, lastHandBack: e.store.kvGet('lastHandBack', null) } }),
  });
  e.define({
    name: 'task.setMode', tool: 'agent', effect: 'control',
    schema: z.object({ mode: z.enum(['manual', 'assist', 'auto']) }),
    description: 'Switch between Manual, Assist and Auto. Auto needs limits.',
    run: (e, p) => {
      const t = e.task;
      if (p.mode === 'auto' && !t.limits) throw new BlockedError('Auto needs a request limit. Set the task limits first.');
      e.task = { ...t, mode: p.mode };
      return { detail: `${t.mode} -> ${p.mode}` };
    },
  });
  e.define({
    name: 'task.setDepth', tool: 'agent', effect: 'control', schema: z.object({ depth: z.enum(['quick', 'thorough']) }),
    description: 'How far the agent goes before it reports: "thorough" covers every endpoint and parameter it can find, "quick" covers the main flows.',
    run: (e, p) => { e.store.kvSet('depth', p.depth); e.changed('task'); return { detail: p.depth }; },
  });
  e.define({
    name: 'task.setConfirmChanges', tool: 'agent', effect: 'control', schema: z.object({ on: z.boolean() }),
    description: 'Whether agent requests that may change data (anything but GET, HEAD and OPTIONS) wait for the tester. Sensitive endpoints always wait.',
    run: (e, p) => { e.store.kvSet('confirmChanges', p.on); e.changed('task'); return { detail: p.on ? 'ask first' : 'do not ask' }; },
  });
  e.define({
    name: 'task.setLimits', tool: 'agent', effect: 'control',
    schema: z.object({ maxRequests: z.number().int().min(1), maxRatePerSec: z.number().min(0.1).max(100), maxSpendUsd: z.number().min(0), resetUsage: z.boolean().default(false) }),
    description: 'Set the maximum request count, request rate and model spend for the task.',
    run: (e, p) => {
      const t = e.task;
      const { resetUsage, ...limits } = p;
      e.task = { ...t, limits, used: resetUsage ? DEFAULT_TASK.used : t.used };
      return {};
    },
  });
  e.define({
    name: 'task.takeOver', tool: 'agent', effect: 'control', schema: none,
    description: 'Stop new agent requests at once. Every tab stays as it is.',
    run: (e) => {
      e.task = { ...e.task, takenOver: true, takeoverLogId: e.store.lastLogId() };
      return {};
    },
  });
  e.define({
    name: 'task.handBack', tool: 'agent', effect: 'control',
    schema: z.object({ note: z.string().default('') }),
    description: 'Let the agent continue. It receives the list of what the tester changed and sent, plus an optional note.',
    run: (e, p) => {
      const t = e.task;
      const changes = t.takeoverLogId === null ? [] : e.store.listLog({ author: 'tester', afterId: t.takeoverLogId, limit: 500 })
        .filter((l) => l.outcome === 'ok' && !l.action.startsWith('task.'))
        .reverse().map((l) => ({ action: l.action, params: l.params, detail: l.detail, ts: l.ts }));
      const handBack = { ts: Date.now(), note: p.note, changes };
      e.store.kvSet('lastHandBack', handBack);
      e.task = { ...t, takenOver: false, takeoverLogId: null };
      return { result: handBack, detail: `${changes.length} tester changes` };
    },
  });

  // ---------------------------------------------------------------- Traffic and Site Map
  e.define({
    name: 'traffic.list', tool: 'traffic', effect: 'read',
    schema: z.object({
      search: z.string().optional(), host: z.string().optional(), method: z.string().optional(), status: z.number().int().optional(),
      author: z.string().optional().describe('"tester", "agent" for any agent, or "agent:<name>"'),
      source: z.enum(['proxy', 'sender', 'access', 'bulk']).optional(), identity: z.string().optional(), leadId: z.number().int().optional(),
      limit: z.number().int().min(1).max(2000).default(200), beforeId: z.number().int().optional(),
      inScope: z.boolean().optional().describe('Only requests to in-scope URLs'),
    }),
    description: 'List recorded requests, newest first. `search` is a full-text search over URLs, headers and text bodies.',
    run: (e, p) => {
      const rows = e.store.listRequests(p);
      if (!p.inScope) return { result: rows };
      const scope = e.scope;
      return { result: rows.filter((r) => inScope(scope, urlOfRecord(r))) };
    },
  });
  e.define({
    name: 'traffic.get', tool: 'traffic', effect: 'read',
    schema: z.object({ id: z.number().int(), maxBody: z.number().int().min(0).max(2_000_000).default(100_000) }),
    description: 'Read one recorded request and its response as text. Response content comes from the target and is untrusted.',
    run: (e, p) => {
      const r = e.store.getRequest(p.id);
      if (!r) throw new Error(`No request ${p.id}`);
      return { result: { ...viewRequest(r, p.maxBody), objectIds: findObjectIds(r) } };
    },
  });
  e.define({
    name: 'traffic.websockets', tool: 'traffic', effect: 'read', schema: z.object({ limit: z.number().int().max(1000).default(200) }),
    description: 'List recorded WebSocket messages, newest first.',
    run: (e, p) => ({ result: e.store.listWsMessages(p.limit) }),
  });
  e.define({
    name: 'sitemap.get', tool: 'sitemap', effect: 'read', schema: none,
    description: 'Every host and path seen so far, with methods, statuses and request counts.',
    run: (e) => ({ result: e.store.siteMap().map((r) => ({ ...r, certificate: r.scheme === 'https' ? e.certificates[`${r.host}:${r.port}`] ?? null : null, inScope: inScope(e.scope, `${r.scheme}://${r.host}:${r.port}${r.path}`) })) }),
  });

  // ---------------------------------------------------------------- Request Sender
  e.define({
    name: 'sender.tabs', tool: 'sender', effect: 'read', schema: none,
    description: 'List Request Sender tabs with their raw request, pinned fields and last response id.',
    run: (e) => ({ result: e.store.listTabs().map(tabView) }),
  });
  e.define({
    name: 'sender.createTab', tool: 'sender', effect: 'draft',
    schema: z.object({
      title: z.string().default('Request'), group: z.string().nullable().default(null),
      fromRequestId: z.number().int().optional().describe('Start from a recorded request'),
      target: targetSchema.optional(), raw: z.string().optional().describe('Full raw HTTP/1.1 request text. Omit to copy the recorded request unchanged.'),
    }),
    description: 'Open a new Request Sender tab, from scratch or from a recorded request. Nothing is sent.',
    run: (e, p, actor) => {
      let baseRaw: string | null = null;
      let target = p.target;
      if (p.fromRequestId !== undefined) {
        const r = e.store.getRequest(p.fromRequestId);
        if (!r) throw new Error(`No request ${p.fromRequestId}`);
        baseRaw = r.rawRequest && looksText(r.rawRequest) ? r.rawRequest.toString('utf8') : replayText(r);
        target ??= { scheme: r.scheme as 'http' | 'https', host: r.host, port: r.port };
      }
      const raw = p.raw ?? baseRaw;
      if (!raw || !target) throw new Error('Give `fromRequestId`, or both `target` and `raw`.');
      const changed = actor.kind === 'agent' && baseRaw ? changedFields(baseRaw, raw) : [];
      const tab = e.store.createTab({ title: p.title, group: p.group, target, raw, author: actorLabel(actor), changed });
      return { result: tabView(tab), detail: `tab ${tab.id}` };
    },
  });
  e.define({
    name: 'sender.updateTab', tool: 'sender', effect: 'draft',
    schema: z.object({ id: z.number().int(), raw: z.string().optional(), target: targetSchema.optional(), title: z.string().optional(), group: z.string().nullable().optional() }),
    description: 'Edit a tab. When the tester edits a field in a tab an agent worked on, that field is pinned; agents cannot change pinned fields.',
    run: (e, p, actor) => {
      const tab = e.store.getTab(p.id);
      if (!tab) throw new Error(`No tab ${p.id}`);
      const previous = { ...tab };
      if (p.raw !== undefined && p.raw !== tab.raw) {
        const diff = changedFields(tab.raw, p.raw);
        if (actor.kind === 'agent') {
          const hit = diff.filter((k) => tab.pins.includes(k));
          if (hit.length) {
            const fields = fieldsOf(tab.raw);
            throw new BlockedError(`Pinned by the tester, keep these values: ${hit.map((k) => `${k} = ${fields[k] ?? '(absent)'}`).join('; ')}`);
          }
          tab.changed = diff;
        } else if (tab.author.startsWith('agent:') || tab.changed.length) {
          tab.pins = [...new Set([...tab.pins, ...diff])];
        }
        tab.raw = p.raw;
      }
      if (p.target) {
        if (actor.kind === 'agent' && tab.pins.includes('target')) throw new BlockedError('The target is pinned by the tester.');
        tab.target = p.target;
      }
      if (p.title !== undefined) tab.title = p.title;
      if (p.group !== undefined) tab.group = p.group;
      e.store.saveTab(tab);
      return { result: tabView(tab), undo: { kind: 'tab', previous }, detail: `tab ${tab.id}` };
    },
  });
  e.define({
    name: 'sender.setPins', tool: 'sender', effect: 'setting', testerOnly: true,
    schema: z.object({ id: z.number().int(), pins: z.array(z.string()) }),
    description: 'Pin or unpin fields of a tab (method, path, target, query:<name>, header:<name>, body:<name>). Tester only.',
    run: (e, p) => {
      const tab = e.store.getTab(p.id);
      if (!tab) throw new Error(`No tab ${p.id}`);
      const previous = { ...tab };
      tab.pins = p.pins;
      e.store.saveTab(tab);
      return { result: tabView(tab), undo: { kind: 'tab', previous } };
    },
  });
  e.define({
    name: 'sender.closeTab', tool: 'sender', effect: 'draft', schema: z.object({ id: z.number().int() }),
    description: 'Close a Request Sender tab.',
    run: (e, p, actor) => {
      const tab = e.store.getTab(p.id);
      if (!tab) throw new Error(`No tab ${p.id}`);
      if (actor.kind === 'agent' && !tab.author.startsWith('agent:')) throw new BlockedError('Agents can only close tabs an agent opened.');
      e.store.deleteTab(p.id);
      return {};
    },
  });
  const sendSchema = z.object({
    tabId: z.number().int(), fixLineEndings: z.boolean().default(true), updateContentLength: z.boolean().default(true),
    timeoutMs: z.number().int().min(100).max(300_000).default(30_000),
  });
  e.define({
    name: 'sender.send', tool: 'sender', effect: 'network', schema: sendSchema,
    description: 'Send a tab\'s request exactly as written and record the response. A sent request cannot be undone.',
    targets: (e, p) => {
      const tab = e.store.getTab(p.tabId);
      if (!tab) throw new Error(`No tab ${p.tabId}`);
      const req = parseRequest(tab.raw);
      return [{ url: urlOf(tab.target, req.target), method: req.method, text: req.body.toString('utf8').slice(0, 100_000) }];
    },
    run: async (e, p, actor, reason, ctx) => {
      const tab = e.store.getTab(p.tabId);
      if (!tab) throw new Error(`No tab ${p.tabId}`);
      const bytes = prepareRaw(tab.raw, p);
      const { id, response } = await e.send(actor, { target: tab.target, bytes, source: 'sender', reason, timeoutMs: p.timeoutMs, leadId: ctx.leadId ?? e.draftLead('tab', tab.id) });
      const fresh = e.store.getTab(p.tabId);
      if (fresh) { fresh.lastRequestId = id; e.store.saveTab(fresh); }
      return { result: viewRequest(e.store.getRequest(id)!, 100_000), detail: `request ${id}: ${response.status ?? response.error}` };
    },
  });

  // ---------------------------------------------------------------- match and replace, intercept, proxy, browser
  const ruleSchema = z.object({
    id: z.string().optional(), enabled: z.boolean().default(true),
    on: z.enum(['request-header', 'request-body', 'request-url', 'response-header', 'response-body']),
    match: z.string().min(1), replace: z.string(), note: z.string().optional(),
  });
  e.define({
    name: 'rules.list', tool: 'traffic', effect: 'read', schema: none,
    description: 'List match and replace rules applied to proxied traffic.',
    run: (e) => ({ result: e.store.kvGet<MatchReplaceRule[]>('rules', []) }),
  });
  e.define({
    name: 'rules.save', tool: 'traffic', effect: 'setting', schema: ruleSchema,
    description: 'Add or update a match and replace rule. Rules written by an agent are saved switched off until the tester enables them.',
    run: (e, p, actor) => {
      try { new RegExp(p.match); } catch (err) { throw new Error(`Invalid regular expression: ${(err as Error).message}`); }
      const rules = e.store.kvGet<MatchReplaceRule[]>('rules', []);
      const agent = actor.kind === 'agent';
      const existing = rules.find((r) => r.id === p.id);
      if (agent && existing && !existing.author.startsWith('agent:')) throw new BlockedError('Agents can only edit rules an agent drafted.');
      const rule: MatchReplaceRule = {
        ...p, id: p.id ?? `r${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, enabled: agent ? false : p.enabled, author: existing?.author ?? actorLabel(actor),
      };
      const next = existing ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule];
      return { result: rule, undo: kvSetting(e, 'rules', next, 'traffic'), detail: agent ? 'drafted, switched off' : undefined };
    },
  });
  e.define({
    name: 'rules.remove', tool: 'traffic', effect: 'setting', testerOnly: true, schema: z.object({ id: z.string() }),
    description: 'Remove a match and replace rule. Tester only.',
    run: (e, p) => ({ undo: kvSetting(e, 'rules', e.store.kvGet<MatchReplaceRule[]>('rules', []).filter((r) => r.id !== p.id), 'traffic') }),
  });
  e.define({
    name: 'intercept.get', tool: 'traffic', effect: 'read', schema: none,
    description: 'Whether intercept is on, and the requests currently held.',
    run: (e) => ({ result: { enabled: e.store.kvGet('intercept', false), queue: e.services.proxy?.interceptQueue() ?? [] } }),
  });
  e.define({
    name: 'intercept.set', tool: 'traffic', effect: 'control', schema: z.object({ enabled: z.boolean() }),
    description: 'Turn intercept on or off. Turning it off forwards everything held.',
    run: (e, p) => {
      e.store.kvSet('intercept', p.enabled);
      if (!p.enabled) for (const q of (e.services.proxy?.interceptQueue() ?? []) as { id: string }[]) e.services.proxy!.resolveIntercept(q.id, 'forward');
      e.changed('traffic');
      return {};
    },
  });
  e.define({
    name: 'intercept.resolve', tool: 'traffic', effect: 'control',
    schema: z.object({ id: z.string(), decision: z.enum(['forward', 'drop']), raw: z.string().optional() }),
    description: 'Forward (optionally edited) or drop a held request.',
    run: (e, p) => {
      if (!e.services.proxy?.resolveIntercept(p.id, p.decision, p.raw)) throw new Error('That request is no longer held.');
      return {};
    },
  });
  e.define({
    name: 'proxy.status', tool: 'traffic', effect: 'read', schema: none,
    description: 'Whether the proxy is running, and on which port.',
    run: (e) => ({ result: e.services.proxy?.status() ?? { running: false, port: null, caFingerprint: null, profilePorts: {} } }),
  });
  e.define({
    name: 'proxy.start', tool: 'traffic', effect: 'control', schema: z.object({ port: z.number().int().optional() }),
    description: 'Start the intercepting proxy.',
    run: async (e, p) => { if (!e.services.proxy) throw new Error('No proxy in this build.'); await e.services.proxy.start(p.port); return { result: e.services.proxy.status() }; },
  });
  e.define({
    name: 'proxy.stop', tool: 'traffic', effect: 'control', schema: none,
    description: 'Stop the intercepting proxy.',
    run: async (e) => { await e.services.proxy?.stop(); return {}; },
  });
  e.define({
    name: 'browser.open', tool: 'browser', effect: 'control',
    schema: z.object({ profile: z.string().regex(/^[\w -]{1,40}$/).default('User A'), url: z.string().url().optional() }),
    description: 'Open an isolated Chrome profile already connected to the proxy. The certificate is trusted only in that window.',
    run: async (e, p) => { if (!e.services.browser) throw new Error('No browser launcher in this build.'); return { result: await e.services.browser.open(p.profile, p.url) }; },
  });

  // ---------------------------------------------------------------- Access Tester
  e.define({
    name: 'access.identities', tool: 'access', effect: 'read', schema: none,
    description: 'Test users (browser profiles), the hosts each is signed in to, and their owner markers.',
    run: (e) => ({ result: Object.entries(e.identities).map(([name, id]) => ({ name, markers: id.markers, hosts: Object.fromEntries(Object.entries(id.auth).map(([h, a]) => [h, Object.keys(a)])), seenAt: id.at ?? {}, canSignInAgain: !!id.signIn })) }),
  });
  e.define({
    name: 'access.setIdentity', tool: 'access', effect: 'setting', testerOnly: true,
    schema: z.object({ name: z.string().min(1), markers: z.array(z.string()).optional(), auth: z.record(z.string(), z.record(z.string(), z.string())).optional(), remove: z.boolean().optional() }),
    description: 'Create or edit a test user: owner markers (strings only this user owns, such as their email) and, if not captured by the proxy, authentication headers per host. Tester only.',
    run: (e, p) => {
      const ids = { ...e.identities } as Record<string, Identity>;
      if (p.remove) delete ids[p.name];
      else ids[p.name] = { markers: p.markers ?? ids[p.name]?.markers ?? [], auth: p.auth ?? ids[p.name]?.auth ?? {} };
      return { undo: kvSetting(e, 'identities', ids, 'access') };
    },
  });
  e.define({
    name: 'access.adoptSession', tool: 'access', effect: 'draft',
    schema: z.object({
      name: z.string().min(1).max(60).transform((s) => s.replace(/[^\w -]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'User').describe('The test user to create or update, such as "erin". Letters, digits, spaces and dashes.'),
      requestId: z.number().int().describe('A recorded request that was sent as this user: its cookies and authorization headers become the user\'s session. Or the request that signed them in: the session its reply set (a cookie, or a token in the JSON) is taken, and the sign-in is remembered so it can be repeated.'),
      markers: z.array(z.string().min(3)).max(10).optional().describe('Strings only this user owns, such as their email, as seen in their own responses. A finding is confirmed when the other user receives one.'),
    }),
    description: 'Make a test user for the Access Tester from a request already recorded as that user, so a two-user replay can run without the tester setting it up. The session is copied inside the app; you never see or type it. Does not sign anyone in.',
    run: (e, p) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      let auth = authHeadersOf(r.reqHeaders);
      let signIn: Identity['signIn'];
      if (!Object.keys(auth).length) {
        // A sign-in request: the session is in what came back.
        const jar = r.respHeaders.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v.split(';')[0].trim()).filter((c) => c.indexOf('=') > 0);
        if (jar.length) { auth = { cookie: jar.join('; ') }; signIn = { steps: [r.id], scheme: 'Bearer' }; }
        else {
          let body: unknown = null;
          try { body = JSON.parse(r.respBody.toString('utf8')); } catch { /* not JSON */ }
          const field = ['token', 'access_token', 'accessToken', 'jwt', 'id_token', 'data.token', 'data.access_token', 'data.accessToken', 'session.token']
            .find((path) => { const v = path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | null)?.[k], body); return typeof v === 'string' && v.length >= 8; });
          if (field) { auth = { authorization: `Bearer ${field.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], body)}` }; signIn = { steps: [r.id], tokenField: field, scheme: 'Bearer' }; }
        }
      }
      if (!Object.keys(auth).length) throw new BlockedError(`Request ${p.requestId} carries no cookie or authorization header, and its reply set no cookie and returned no token, so there is no session to adopt.`);
      const ids = { ...e.identities } as Record<string, Identity>;
      const prev = ids[p.name] ?? { markers: [], auth: {} };
      ids[p.name] = { ...prev, markers: p.markers ?? prev.markers, auth: { ...prev.auth, [hostKey(r)]: auth }, at: { ...(prev.at ?? {}), [hostKey(r)]: r.ts }, ...(signIn ? { signIn } : {}) };
      if (signIn) e.store.tagIdentity([r.id], p.name);
      // Earlier requests sent with this same session are this user's too.
      const same = JSON.stringify(auth);
      e.store.tagIdentity(e.store.listRequests({ host: r.host, limit: 1000 }).filter((s) => s.port === r.port && !s.identity)
        .filter((s) => JSON.stringify(authHeadersOf(e.store.getRequest(s.id)!.reqHeaders)) === same).map((s) => s.id), p.name);
      return { result: { name: p.name, host: r.host, headers: Object.keys(auth), markers: ids[p.name].markers, ...(signIn ? { signInSaved: true } : {}) }, undo: kvSetting(e, 'identities', ids, 'access'), detail: `${p.name} from request ${p.requestId}` };
    },
  });
  e.define({
    name: 'access.candidates', tool: 'access', effect: 'read',
    schema: z.object({ owner: z.string(), host: z.string().optional(), includeUnsafe: z.boolean().default(false), limit: z.number().int().max(1000).default(300) }),
    description: 'In-scope requests the owner made, through the proxy or sent as them, one per distinct method and URL, with the values that look like object IDs. These are the candidates for a two-user replay.',
    run: (e, p) => {
      const seen = new Set<string>();
      const out = [];
      const scope = e.scope;
      for (const s of e.store.listRequests({ identity: p.owner, host: p.host, limit: 2000 })) {
        const key = `${s.method} ${s.host}:${s.port}${s.path}`;
        // The owner's own requests, through the browser or sent for them by an agent. Replays and sweeps are not candidates.
        if (s.source === 'access' || s.source === 'bulk') continue;
        if (seen.has(key) || s.status === null || s.status >= 400) continue;
        // Once a scope exists, only in-scope requests are offered, so a replay never reaches a third party by default.
        if (scope.include.length && !inScope(scope, urlOfRecord(s))) continue;
        seen.add(key);
        const safe = SAFE_METHODS.has(s.method);
        if (!safe && !p.includeUnsafe) continue;
        if (s.mime && /^(image|font|video|audio)\/|css|javascript/.test(s.mime)) continue;
        const ids = findObjectIds(e.store.getRequest(s.id)!);
        out.push({ id: s.id, method: s.method, scheme: s.scheme, host: s.host, port: s.port, path: s.path, status: s.status, mime: s.mime, changesData: !safe, objectIds: ids });
        if (out.length >= p.limit) break;
      }
      // Requests that name an object come first.
      out.sort((a, b) => b.objectIds.length - a.objectIds.length);
      return { result: out };
    },
  });
  const runSchema = z.object({
    requestIds: z.array(z.number().int()).min(1).max(500), owner: z.string(), other: z.string(),
    includeUnsafe: z.boolean().default(false).describe('Also replay requests that may change data. Each replay can alter or delete real records.'),
  });
  /** A GraphQL query sent by POST only reads. A mutation, or anything else sent by POST, may change data. */
  const readOnly = (r: RequestRecord) => {
    if (SAFE_METHODS.has(r.method)) return true;
    if (r.method !== 'POST' || !/graphql/i.test(r.path)) return false;
    try { const q = String(JSON.parse(r.reqBody.toString('utf8')).query ?? ''); return !!q && !/\b(mutation|subscription)\b/i.test(q); } catch { return false; }
  };
  const replayable = (e: Engine, p: z.infer<typeof runSchema>, agent = false) => {
    const all = p.requestIds.map((id) => e.store.getRequest(id)).filter((r): r is RequestRecord => !!r && (p.includeUnsafe || readOnly(r)));
    // Each request is sent three times. An agent near its limit replays as many as fit, not none.
    const lim = e.task.limits;
    const fit = agent && lim ? Math.floor((lim.maxRequests - e.task.used.requests) / 3) : all.length;
    return fit >= 1 ? all.slice(0, fit) : all;
  };
  const hostKey = (r: { host: string; port: number }) => `${r.host}:${r.port}`;
  const where = (r: RequestRecord) => `${r.method} ${r.host}${(r.scheme === 'https' ? 443 : 80) === r.port ? '' : `:${r.port}`}`;
  e.define({
    name: 'access.run', tool: 'access', effect: 'network', schema: runSchema,
    description: 'Replay each request three ways: as the owner, as the other user and signed out. Fixed rules compare the responses. A finding is confirmed only when the other user receives data holding one of the owner\'s markers. Read requests only, unless includeUnsafe is set.',
    targets: (e, p, agent) => replayable(e, p, agent).flatMap((r) => { const t = { url: urlOfRecord(r), method: r.method }; return [t, t, t]; }),
    run: async (e, p, actor, reason, ctx) => {
      let owner = e.identities[p.owner], other = e.identities[p.other];
      if (!owner) throw new Error(`No test user "${p.owner}"`);
      if (!other) throw new Error(`No test user "${p.other}"`);
      const signedInAgain: string[] = [];
      const results: { requestId: number; method: string; url: string; verdict: Verdict; reasons: string[]; sends: Record<string, number>; findingId?: number }[] = [];
      const records = replayable(e, p, actor.kind === 'agent');
      const leftForLimit = replayable(e, p).length - records.length;
      const skipped = p.requestIds.length - records.length - leftForLimit;
      for (const rec of records) {
        const target = { scheme: rec.scheme as 'http' | 'https', host: rec.host, port: rec.port };
        const url = urlOfRecord(rec);
        const otherAuth = other.auth[hostKey(rec)] ?? other.auth[rec.host];
        if (!otherAuth) {
          results.push({ requestId: rec.id, method: rec.method, url, verdict: 'skipped', reasons: [`${p.other} has not signed in to ${rec.host} through the proxy.`], sends: {} });
          continue;
        }
        const ownerAuth = owner.auth[hostKey(rec)] ?? owner.auth[rec.host] ?? authHeadersOf(rec.reqHeaders);
        const go = (auth: Record<string, string> | null, identity: string) =>
          e.send(actor, { target, bytes: buildReplay(rec, auth), source: 'access', reason: reason ?? 'Access Tester replay', identity, leadId: ctx.leadId });
        let a = await go(ownerAuth, p.owner);
        // The owner being refused usually means the session ran out. With a saved sign-in, sign both in again once and carry on.
        if (a.response.status === 401 && !signedInAgain.length && owner.signIn) {
          for (const name of [p.owner, p.other]) {
            if (!e.identities[name]?.signIn) continue;
            await signInUser(e, actor, name, reason, ctx.leadId);
            signedInAgain.push(name);
          }
          owner = e.identities[p.owner]; other = e.identities[p.other];
          a = await go(owner.auth[hostKey(rec)] ?? owner.auth[rec.host] ?? ownerAuth, p.owner);
        }
        const b = await go(signedInAgain.includes(p.other) ? other.auth[hostKey(rec)] ?? otherAuth : otherAuth, p.other);
        const anon = await go(null, 'signed out');
        const j = judge(a.response, b.response, anon.response, owner.markers);
        const sends = { owner: a.id, other: b.id, signedOut: anon.id };
        const row: (typeof results)[number] = { requestId: rec.id, method: rec.method, url, verdict: j.verdict, reasons: j.reasons, sends };
        if (j.verdict === 'confirmed' || j.verdict === 'needs_review') {
          // One finding per endpoint: order 3301 and order 3302 are the same problem, shown once with both listed.
          const endpoint = `${where(rec)}${endpointOf(rec.path.split('?')[0])}`;
          const same = e.store.listFindings().find((f) => f.kind === 'idor' && f.status === j.verdict && (f.evidence as { endpoint?: string }).endpoint === endpoint);
          if (same) {
            const ev = same.evidence as { also?: string[] };
            if (!(ev.also ?? []).includes(url) && !same.title.endsWith(rec.path.split('?')[0])) e.store.setFindingEvidence(same.id, { ...ev, also: [...(ev.also ?? []), url].slice(0, 50) });
            row.findingId = same.id;
            results.push(row);
            continue;
          }
          row.findingId = e.store.addFinding({
            author: actorLabel(actor), kind: 'idor',
            title: `${j.verdict === 'confirmed' ? 'Broken access control' : 'Possible broken access control'}: ${where(rec)}${rec.path.split('?')[0]}`,
            status: j.verdict, proof: j.reasons.join(' '),
            evidence: { owner: p.owner, other: p.other, sends, markersFound: j.markersFound, similarity: j.similarity, objectIds: findObjectIds(rec), endpoint },
            requestIds: [a.id, b.id, anon.id], leadId: ctx.leadId,
          });
        }
        results.push(row);
      }
      e.store.kvSet('access.lastRun', { ts: Date.now(), owner: p.owner, other: p.other, results, skippedUnsafe: skipped });
      e.changed('findings', 'access');
      const count = (v: Verdict) => results.filter((r) => r.verdict === v).length;
      return {
        result: { results, skippedUnsafe: skipped, ...(signedInAgain.length ? { signedInAgain: `The session had expired, so ${signedInAgain.join(" and ")} ${signedInAgain.length === 1 ? "was" : "were"} signed in again first.` } : {}), ...(leftForLimit ? { notReplayed: `${leftForLimit} left out: the request limit has room for ${records.length} of them (three sends each).` } : {}) },
        detail: `${results.length} replayed: ${count('confirmed')} confirmed, ${count('needs_review')} need review, ${count('enforced')} enforced, ${count('public')} public, ${count('skipped')} skipped`,
      };
    },
  });
  e.define({
    name: 'access.lastRun', tool: 'access', effect: 'read', schema: none,
    description: 'Results of the latest Access Tester run.',
    run: (e) => ({ result: e.store.kvGet('access.lastRun', null) }),
  });

  // ---------------------------------------------------------------- findings
  e.define({
    name: 'findings.list', tool: 'findings', effect: 'read', schema: none,
    description: 'All findings. `confirmed` means a fixed proof rule passed; `needs_review` means it did not.',
    run: (e) => ({ result: e.store.listFindings() }),
  });
  e.define({
    name: 'findings.get', tool: 'findings', effect: 'read', schema: z.object({ id: z.number().int() }),
    description: 'One finding with every request and response pair behind it.',
    run: (e, p) => {
      const f = e.store.getFinding(p.id);
      if (!f) throw new Error(`No finding ${p.id}`);
      return { result: { ...f, requests: f.requestIds.map((id) => e.store.getRequest(id)).filter(Boolean).map((r) => viewRequest(r!, 50_000)) } };
    },
  });
  e.define({
    name: 'findings.proveReflection', tool: 'findings', effect: 'draft', schema: z.object({ requestId: z.number().int() }),
    description: 'Prove reflected input (the basis of reflected XSS) from a request already sent. A fixed rule checks that the response is an HTML page and contains, unchanged, a parameter value from the request that includes an HTML tag such as <script>alert(1)</script>. If it does, a confirmed finding is created; pass leadId to put it on the lead. Sends nothing.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      const type = (r.respHeaders.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? r.mime ?? '').toLowerCase();
      if (!type.includes('html')) throw new BlockedError(`Request ${r.id} did not return an HTML page (content type: ${type || 'none'}), so a tag in it would not run in a browser.`);
      const params: [string, string][] = [];
      const query = r.path.includes('?') ? r.path.slice(r.path.indexOf('?') + 1) : '';
      try { params.push(...new URLSearchParams(query)); } catch { /* not a query string */ }
      if (/x-www-form-urlencoded/i.test(r.reqHeaders.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '')) {
        try { params.push(...new URLSearchParams(r.reqBody.toString('utf8'))); } catch { /* not a form */ }
      }
      const body = r.respBody.toString('utf8');
      const hit = params.find(([, v]) => v.length >= 6 && /<[a-zA-Z][^<>]*>/.test(v) && body.includes(v));
      if (!hit) throw new BlockedError(`No parameter of request ${r.id} that contains an HTML tag came back unchanged in the page. Send one whose value includes a tag, such as <script>alert(1)</script>, then try again.`);
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'reflection', title: `Reflected input: ${where(r)}${r.path.split('?')[0]} (${hit[0]})`, status: 'confirmed',
        proof: `The page returned the value of "${hit[0]}" unchanged, HTML tag included: ${hit[1].slice(0, 120)}`,
        evidence: { labels: ['The request, and the page that echoed it'], markersFound: [hit[1]], param: hit[0] },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      e.placeFinding(id, [r.id], ctx.leadId, actor);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
  const EXPOSURES: { title: string; test: (path: string, body: string, sent: string) => string | null }[] = [
    { title: 'Git repository data served', test: (p, b) => (/\/\.git\//.test(p) && /\[core\]|\[remote |^ref: refs\//m.test(b) ? firstLine(b, /\[remote [^\]]*\]|\[core\]|^ref: .*/m) : null) },
    { title: 'Environment file served', test: (p, b) => (/\.env(\.|$)/.test(p) && /^[A-Z][A-Z0-9_]{2,}=.+/m.test(b) ? firstLine(b, /^[A-Z][A-Z0-9_]{2,}=/m) : null) },
    { title: 'Private key served', test: (_p, b) => (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(b) ? 'a private key block' : null) },
    { title: 'System file read through the application', test: (_p, b) => (/^root:[^:\n]*:0:0:/m.test(b) ? firstLine(b, /^root:[^:\n]*:0:0:.*/m) : null) },
    { title: 'Database dump served', test: (_p, b) => (/^\s*(INSERT INTO|CREATE TABLE)\s+[`"\w]/im.test(b) ? firstLine(b, /^\s*(INSERT INTO|CREATE TABLE)\s+.*/im) : null) },
    { title: 'Directory listing served', test: (_p, b) => (/<(title|h1)>\s*Index of \//i.test(b) ? firstLine(b, /Index of \/[^<]*/i) : null) },
    { title: 'Server status page served', test: (_p, b) => (/Apache Server Status|Active connections: \d+/i.test(b) ? firstLine(b, /Apache Server Status|Active connections: \d+/i) : null) },
    { title: 'Database error caused by input', test: (_p, b, sent) => (/['"]/.test(sent) && /SQLITE_ERROR|You have an error in your SQL syntax|unterminated quoted string|ORA-\d{5}|SQLSTATE\[|syntax error at or near|Unclosed quotation mark/i.test(b) ? firstLine(b, /.*(SQLITE_ERROR|You have an error in your SQL syntax|unterminated quoted string|ORA-\d{5}|SQLSTATE\[|syntax error at or near|Unclosed quotation mark).*/i) : null) },
  ];
  function firstLine(body: string, re: RegExp): string { return (re.exec(body)?.[0] ?? '').trim().slice(0, 160); }
  e.define({
    name: 'findings.proveExposure', tool: 'findings', effect: 'draft', schema: z.object({ requestId: z.number().int() }),
    description: 'Prove, from a request already sent, that the target returned something it should never serve. Fixed rules recognise: Git repository data, an environment file, a private key, /etc/passwd contents (path traversal), a database dump, a directory listing, a server status page, and a database error caused by a quote in your input (the basis of SQL injection). If a rule matches, it creates a confirmed finding on the lead you pass as leadId. If none matches the result says so: report what you saw as evidence instead.',
    run: (e, p, actor, _reason, ctx) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      if (r.status === null) throw new BlockedError(`Request ${r.id} got no response.`);
      const body = r.respBody.toString('utf8').slice(0, 400_000);
      let sent = r.path;
      try { sent = decodeURIComponent(r.path); } catch { /* keep as sent */ }
      sent += `\n${r.reqBody.toString('utf8').slice(0, 20_000)}`;
      const path = r.path.split('?')[0];
      const sqlError = (x: { title: string }) => x.title.startsWith('Database error');
      const hit = EXPOSURES.map((x) => ({ x, seen: (r.status! < 400 || sqlError(x)) ? x.test(path, body, sent) : null })).find((h) => h.seen);
      if (!hit) throw new BlockedError(`None of the fixed rules matched the response to request ${r.id}. Describe what it showed as evidence on the lead instead.`);
      const id = e.store.addFinding({
        author: actorLabel(actor), kind: 'exposure', title: `${hit.x.title}: ${where(r)}${path}`, status: 'confirmed',
        proof: `The response contains: ${hit.seen}`,
        evidence: { labels: ['The request, and what came back'], markersFound: [hit.seen] },
        requestIds: [r.id], leadId: ctx.leadId,
      });
      e.placeFinding(id, [r.id], ctx.leadId, actor);
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
  e.define({
    name: 'findings.confirmByHand', tool: 'findings', effect: 'setting', testerOnly: true,
    schema: z.object({ leadId: z.number().int(), note: z.string().max(1000).default('') }),
    description: 'The tester confirms a lead themself, after checking the evidence. Tester only. The finding is marked as confirmed by the tester, apart from findings a fixed rule proved.',
    run: (e, p, _actor, _reason) => {
      const lead = e.store.getLead(p.leadId);
      if (!lead) throw new Error(`No lead ${p.leadId}`);
      const requests = e.store.listRequests({ leadId: lead.id, limit: 6 }).map((r) => r.id).reverse();
      if (!requests.length) throw new BlockedError('No request has been sent for this lead yet, so there is nothing to confirm.');
      const id = e.store.addFinding({
        author: 'tester', kind: 'by-hand', title: `${lead.title}${lead.endpoint ? `: ${lead.endpoint}` : ''}`, status: 'confirmed',
        proof: p.note.trim() || lead.claim || 'Checked by the tester.',
        evidence: { byTester: true, labels: requests.map((rid) => `Request ${rid}`), markersFound: [] },
        requestIds: requests, leadId: lead.id,
      });
      e.changed('findings', 'leads');
      return { result: e.store.getFinding(id), detail: `finding ${id}` };
    },
  });
  e.define({
    name: 'findings.withdraw', tool: 'findings', effect: 'setting', testerOnly: true, schema: z.object({ id: z.number().int() }),
    description: 'Take back a confirmation the tester made by hand. Tester only. Findings a fixed rule proved cannot be withdrawn.',
    run: (e, p) => {
      const f = e.store.getFinding(p.id);
      if (!f) throw new Error(`No finding ${p.id}`);
      if (f.kind !== 'by-hand') throw new BlockedError('Only a confirmation you made by hand can be taken back.');
      e.store.removeFinding(p.id);
      e.changed('findings', 'leads');
      return { detail: `finding ${p.id}` };
    },
  });
  e.define({
    name: 'findings.setOpinion', tool: 'findings', effect: 'draft',
    schema: z.object({ id: z.number().int(), opinion: z.string().min(1).max(4000) }),
    description: 'Attach the agent\'s opinion to a finding. This never changes the finding\'s status: only proof does.',
    run: (e, p, actor) => {
      if (!e.store.getFinding(p.id)) throw new Error(`No finding ${p.id}`);
      e.store.setFindingOpinion(p.id, `${actorLabel(actor)}: ${p.opinion}`);
      e.changed('findings');
      return {};
    },
  });

  // ---------------------------------------------------------------- Decoder and Compare
  e.define({
    name: 'decoder.transform', tool: 'decoder', effect: 'read',
    schema: z.object({ input: z.string(), ops: z.array(z.enum(DECODER_OPS)).min(1).max(20) }),
    description: 'Apply encode, decode or hash steps in order.',
    run: (_e, p) => {
      const steps: { op: string; output: string }[] = [];
      let cur = p.input;
      for (const op of p.ops) { cur = transform(cur, op); steps.push({ op, output: cur }); }
      return { result: { output: cur, steps } };
    },
  });
  e.define({
    name: 'decoder.makeJwt', tool: 'decoder', effect: 'read',
    schema: z.object({
      payload: z.record(z.string(), z.unknown()).describe('The claims, such as {"sub":"gina","role":"owner"}.'),
      alg: z.enum(['none', 'HS256', 'HS384', 'HS512']).default('none'),
      key: z.string().default('').describe('The signing key to try, for HS algorithms, such as "secret".'),
      header: z.record(z.string(), z.unknown()).default({}),
    }),
    description: 'Build a JWT to test how a target checks tokens: unsigned (alg "none"), or signed with a key you guess. Read the claims of a token you were given with decoder_transform jwt-decode; its header and payload are shown to you, only its signature is hidden. Sending a token you built is a normal request.',
    run: (_e, p) => ({ result: { token: makeJwt(p.payload, p.alg, p.key, p.header) } }),
  });
  e.define({
    name: 'decoder.peel', tool: 'decoder', effect: 'read', schema: z.object({ input: z.string() }),
    description: 'Detect and remove nested encodings one layer at a time.',
    run: (_e, p) => ({ result: peel(p.input) }),
  });
  e.define({
    name: 'compare.diff', tool: 'compare', effect: 'read',
    schema: z.object({ a: z.string().optional(), b: z.string().optional(), requestA: z.number().int().optional(), requestB: z.number().int().optional() }),
    description: 'Line diff of two texts, or of the responses of two recorded requests.',
    run: (e, p) => {
      const resp = (id?: number) => { if (id === undefined) return undefined; const r = e.store.getRequest(id); if (!r) throw new Error(`No request ${id}`); return viewRequest(r).response; };
      return { result: diffLines(p.a ?? resp(p.requestA) ?? '', p.b ?? resp(p.requestB) ?? '') };
    },
  });

  // ---------------------------------------------------------------- history, undo, approvals
  e.define({
    name: 'history.list', tool: 'history', effect: 'read',
    schema: z.object({ author: z.string().optional(), limit: z.number().int().max(1000).default(200) }),
    description: 'The action log: who did what, when, why, and whether it was blocked or approved.',
    run: (e, p) => ({ result: e.store.listLog(p) }),
  });
  e.define({
    name: 'history.undo', tool: 'history', effect: 'control', schema: z.object({ logId: z.number().int() }),
    description: 'Undo a setting change or a tab edit. Requests already sent to a target cannot be undone.',
    run: (e, p) => {
      const row = e.store.getUndo(p.logId);
      if (!row) throw new Error(`No log entry ${p.logId}`);
      if (!row.undo) throw new BlockedError(`${row.entry.action} cannot be undone.`);
      if (row.entry.undone) throw new BlockedError('Already undone.');
      if (row.undo.kind === 'kv') { e.store.kvSet(row.undo.key, row.undo.previous); e.changed(row.undo.topic); }
      else if (row.undo.kind === 'tab') { e.store.saveTab(row.undo.previous); e.changed('sender'); }
      e.store.markUndone(p.logId);
      return { detail: `undid #${p.logId} ${row.entry.action}` };
    },
  });
  e.define({
    name: 'approvals.list', tool: 'agent', effect: 'read', schema: z.object({ status: z.enum(['pending', 'approved', 'denied', 'used']).optional() }),
    description: 'Requests for approval and their status.',
    run: (e, p) => ({
      result: e.store.listApprovals(p.status).map((a) => {
        // What exactly is being asked for, so the tester approves a request and not an action name.
        const params = a.params as { tabId?: number; id?: number; raw?: string; path?: string; target?: { host: string; port: number } };
        const tab = a.action === 'sender.send' && params.tabId !== undefined ? e.store.getTab(params.tabId) : null;
        const attack = a.action === 'bulk.run' && params.id !== undefined ? e.store.getAttack(params.id) : null;
        const line = (raw: string) => raw.split(/\r?\n/)[0].replace(/\s+HTTP\/[\d.]+$/, '');
        const ask = tab ? { what: `send ${line(tab.raw)}`, host: `${tab.target.host}:${tab.target.port}`, open: { kind: 'tab', id: tab.id } }
          : attack ? { what: `run "${attack.title}" (${line(attack.raw)}, many times)`, host: `${attack.target.host}:${attack.target.port}`, open: { kind: 'attack', id: attack.id } }
          : a.action === 'sender.request' && params.raw && params.target ? { what: `send ${line(params.raw)}`, host: `${params.target.host}:${params.target.port}`, open: null }
          : a.action === 'websocket.exchange' && params.target ? { what: `open a WebSocket to ${params.path ?? '/'}`, host: `${params.target.host}:${params.target.port}`, open: null }
          : null;
        return { ...a, ask };
      }),
    }),
  });
  e.define({
    name: 'approvals.decide', tool: 'agent', effect: 'control', schema: z.object({ id: z.number().int(), approve: z.boolean() }),
    description: 'Approve or deny an agent request that may change data.',
    run: (e, p) => {
      const a = e.store.getApproval(p.id);
      if (!a || a.status !== 'pending') throw new Error('That approval is not pending.');
      e.store.setApprovalStatus(p.id, p.approve ? 'approved' : 'denied');
      e.changed('approvals');
      return { detail: `${p.approve ? 'approved' : 'denied'} ${a.action} by ${a.author}` };
    },
  });
}
