import { z } from 'zod';
import type { Engine } from './engine.js';
import { actorLabel, BlockedError, type BulkAttack, type BulkResult } from './types.js';
import { looksText, parseRequest, prepareRaw, urlOf } from './httpText.js';
import { groupResults, MARK, plan, positions } from './bulk.js';
import { graphOf, isWithin, normalizeEndpoint, viewLeads } from './leads.js';
import { inScope } from './scope.js';
import fs from 'node:fs';
import path from 'node:path';
import { countFiles, readFile, search, sourceName, tree, type SourceRoot } from './source.js';

const targetSchema = z.object({ scheme: z.enum(['http', 'https']), host: z.string().min(1), port: z.number().int().min(1).max(65535) });
const none = z.object({});

export function registerMoreActions(e: Engine) {
  // ---------------------------------------------------------------- Source code
  const roots = () => e.store.kvGet<SourceRoot[]>('sources', []);
  const rootOf = (name?: string) => {
    const all = roots();
    if (!all.length) throw new BlockedError('No source code has been added. Only the tester can add a folder or a GitHub link.');
    const r = name ? all.find((x) => x.name === name) : all.length === 1 ? all[0] : null;
    if (!r) throw new Error(`Say which source: ${all.map((x) => x.name).join(', ')}`);
    return r;
  };
  e.define({
    name: 'source.add', tool: 'source', effect: 'setting', testerOnly: true,
    schema: z.object({ path: z.string().min(1), origin: z.string().nullable().default(null) }),
    description: 'Add a folder of source code for agents to read. Tester only. Agents can list, read and search it; they cannot change it or run anything in it.',
    run: (e, p) => {
      const abs = path.resolve(p.path);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new BlockedError(`${abs} is not a folder.`);
      const all = roots().filter((r) => path.resolve(r.path) !== abs);
      let name = sourceName(p.origin ?? abs);
      for (let i = 2; all.some((r) => r.name === name); i++) name = `${sourceName(p.origin ?? abs)}-${i}`;
      e.store.kvSet('sources', [...all, { name, path: abs, origin: p.origin }]);
      e.changed('source', 'settings');
      return { result: { name, path: abs }, detail: `source ${name}` };
    },
  });
  e.define({
    name: 'source.remove', tool: 'source', effect: 'setting', testerOnly: true, schema: z.object({ name: z.string() }),
    description: 'Stop agents reading a source folder. The folder itself is not touched. Tester only.',
    run: (e, p) => { e.store.kvSet('sources', roots().filter((r) => r.name !== p.name)); e.changed('source', 'settings'); return {}; },
  });
  e.define({
    name: 'source.list', tool: 'source', effect: 'read', schema: z.object({}),
    description: 'The source code the tester added for this target, if any, with a file count for each. Check this at the start of a task: with source you can read the routes and the authorization checks instead of guessing.',
    run: () => ({ result: roots().map((r) => ({ name: r.name, origin: r.origin, files: fs.existsSync(r.path) ? countFiles(r) : 0, missing: !fs.existsSync(r.path) })) }),
  });
  e.define({
    name: 'source.tree', tool: 'source', effect: 'read',
    schema: z.object({ source: z.string().optional(), dir: z.string().default(''), depth: z.number().int().min(1).max(6).default(2) }),
    description: 'List files and folders in the source code, a few levels at a time. Dependency and build folders are skipped.',
    run: (_e, p) => ({ result: tree(rootOf(p.source), p.dir, p.depth) }),
  });
  e.define({
    name: 'source.read', tool: 'source', effect: 'read',
    schema: z.object({ source: z.string().optional(), file: z.string().min(1), from: z.number().int().min(1).default(1), lines: z.number().int().min(1).max(800).default(300) }),
    description: 'Read a source file, with line numbers. Files that hold secrets (.env, keys, credentials) are not shown. What the code says is a lead, not a result: test it against the running target before you claim anything.',
    run: (_e, p) => ({ result: readFile(rootOf(p.source), p.file, p.from, p.lines) }),
  });
  e.define({
    name: 'source.search', tool: 'source', effect: 'read',
    schema: z.object({
      source: z.string().optional(), query: z.string().min(1).max(300), regex: z.boolean().default(false),
      dir: z.string().optional(), ext: z.string().optional().describe('Only these file types, such as "js,ts".'), max: z.number().int().min(1).max(300).default(80),
    }),
    description: 'Search the source code for text or a regular expression, ignoring case. Returns file:line: text. Good first searches: route definitions (app.get, router., @app.route, @GetMapping), and how the code checks who owns an object.',
    run: (_e, p) => ({ result: search(rootOf(p.source), p.query, p) }),
  });

  // ---------------------------------------------------------------- Bulk Sender
  const attackView = (a: BulkAttack) => ({ ...a, positions: positions(a.raw).map((p) => p.value) });
  e.define({
    name: 'bulk.list', tool: 'bulk', effect: 'read', schema: none,
    description: 'List Bulk Sender attacks with their positions, payload lists, status and progress.',
    run: (e) => ({ result: e.store.listAttacks().map(attackView) }),
  });
  e.define({
    name: 'bulk.save', tool: 'bulk', effect: 'draft',
    schema: z.object({
      id: z.number().int().optional(), title: z.string().optional(), fromRequestId: z.number().int().optional(), target: targetSchema.optional(),
      raw: z.string().optional().describe(`Request text with payload positions marked like id=${MARK}1001${MARK}`),
      type: z.enum(['sniper', 'battering-ram', 'pitchfork', 'cluster-bomb']).optional(),
      payloadSets: z.array(z.array(z.string()).max(20_000)).max(20).optional().describe('One list for sniper and battering-ram; one list per position for pitchfork and cluster-bomb'),
      ratePerSec: z.number().min(0.1).max(200).optional(), match: z.array(z.string()).max(20).optional().describe('Regular expressions to count in each response'),
    }),
    description: 'Create or edit a Bulk Sender attack: positions, attack type, payload lists, rate and match rules. Nothing is sent.',
    run: (e, p, actor) => {
      const existing = p.id ? e.store.getAttack(p.id) : null;
      if (p.id && !existing) throw new Error(`No attack ${p.id}`);
      if (existing?.status === 'running') throw new BlockedError('This attack is running. Stop it before editing.');
      if (existing && actor.kind === 'agent' && !existing.author.startsWith('agent:')) throw new BlockedError('Agents can only edit attacks an agent drafted. Create a new one instead.');
      let raw = p.raw ?? existing?.raw;
      let target = p.target ?? existing?.target;
      if (p.fromRequestId !== undefined) {
        const r = e.store.getRequest(p.fromRequestId);
        if (!r) throw new Error(`No request ${p.fromRequestId}`);
        const text = r.rawRequest && looksText(r.rawRequest) ? r.rawRequest.toString('utf8')
          : [`${r.method} ${r.path} HTTP/1.1`, ...r.reqHeaders.filter(([k]) => !k.startsWith(':') && !/^content-length$/i.test(k)).map(([k, v]) => `${k}: ${v}`), '', r.reqBody.toString('utf8')].join('\n');
        raw ??= text;
        target ??= { scheme: r.scheme as 'http' | 'https', host: r.host, port: r.port };
      }
      if (!raw || !target) throw new Error('Give `fromRequestId`, or both `target` and `raw`.');
      for (const m of p.match ?? []) { try { new RegExp(m); } catch (err) { throw new Error(`Invalid match rule ${m}: ${(err as Error).message}`); } }
      const saved = e.store.saveAttack({
        id: existing?.id, title: p.title ?? existing?.title ?? 'Attack', target, raw, type: p.type ?? existing?.type ?? 'sniper',
        payloadSets: p.payloadSets ?? existing?.payloadSets ?? [[]], ratePerSec: p.ratePerSec ?? existing?.ratePerSec ?? 5, match: p.match ?? existing?.match ?? [],
        author: existing?.author ?? actorLabel(actor), status: existing?.status === 'done' || existing?.status === 'stopped' ? existing.status : 'draft', total: existing?.total ?? 0,
      });
      return { result: attackView(saved), detail: `attack ${saved.id}` };
    },
  });
  e.define({
    name: 'bulk.remove', tool: 'bulk', effect: 'draft', schema: z.object({ id: z.number().int() }),
    description: 'Delete an attack and its results table. The requests it sent stay in Traffic.',
    run: (e, p, actor) => {
      const a = e.store.getAttack(p.id);
      if (!a) throw new Error(`No attack ${p.id}`);
      if (a.status === 'running') throw new BlockedError('Stop the attack first.');
      if (actor.kind === 'agent' && !a.author.startsWith('agent:')) throw new BlockedError('Agents can only delete attacks an agent drafted.');
      e.store.deleteAttack(p.id);
      return {};
    },
  });
  const planned = (e: Engine, id: number) => {
    const a = e.store.getAttack(id);
    if (!a) throw new Error(`No attack ${id}`);
    return { attack: a, requests: plan(a.raw, a.type, a.payloadSets) };
  };
  e.define({
    name: 'bulk.preview', tool: 'bulk', effect: 'read', schema: z.object({ id: z.number().int() }),
    description: 'How many requests an attack will send, with the first few written out.',
    run: (e, p) => {
      const { requests } = planned(e, p.id);
      return { result: { total: requests.length, first: requests.slice(0, 5) } };
    },
  });
  e.define({
    name: 'bulk.run', tool: 'bulk', effect: 'network', schema: z.object({ id: z.number().int() }),
    description: 'Run an attack: send every planned request at the attack\'s rate and record status, length, time and match counts. If the target rate limits (429), the run waits as long as it asks and sends that row again, up to three times, then stops and says which rows were not tested. Sent requests cannot be undone.',
    targets: (e, p) => {
      const { attack, requests } = planned(e, p.id);
      return requests.map((r) => { const req = parseRequest(r.raw); return { url: urlOf(attack.target, req.target), method: req.method, text: req.body.toString('utf8').slice(0, 20_000) }; });
    },
    run: async (e, p, actor, reason, ctx) => {
      const { attack, requests } = planned(e, p.id);
      if (e.running.has(attack.id)) throw new BlockedError('This attack is already running.');
      const flag = { cancelled: false };
      e.running.set(attack.id, flag);
      e.store.clearResults(attack.id);
      e.store.saveAttack({ ...attack, status: 'running', total: requests.length });
      e.changed('bulk');
      const rules = attack.match.map((m) => new RegExp(m, 'g'));
      const gap = 1000 / attack.ratePerSec;
      let stopped: string | null = null;
      let sent = 0;
      let waits = 0, waited = 0;
      const leadId = ctx.leadId ?? e.draftLead('attack', attack.id);
      try {
        for (let idx = 0; idx < requests.length; idx++) {
          if (flag.cancelled) { stopped = 'Stopped'; break; }
          const started = Date.now();
          const row: BulkResult = { idx, payloads: requests[idx].payloads, requestId: null, status: null, length: null, ms: null, matches: rules.map(() => 0), error: null };
          try {
            const { id, response } = await e.send(actor, { target: attack.target, bytes: prepareRaw(requests[idx].raw), source: 'bulk', reason: reason ?? `Bulk Sender: ${attack.title}`, leadId });
            // A rate-limited answer says nothing about the payload. Wait as long as the target asks, then send that row again.
            const retryAfter = Number(response.headers.find(([k]) => k.toLowerCase() === 'retry-after')?.[1]);
            if (response.status === 429 || (response.status === 503 && retryAfter > 0)) {
              sent++;
              if (waits >= 3) { stopped = `The target is rate limiting (${response.status}). Stopped at row ${idx + 1} of ${requests.length} so no answer is missed; the rows from there on were not tested.`; break; }
              const pause = Math.min(Math.max(retryAfter || 10, 1), 60);
              waits++; waited += pause;
              e.store.saveAttack({ ...e.store.getAttack(attack.id)!, status: 'running' });
              e.changed('bulk');
              for (let s = 0; s < pause * 4 && !flag.cancelled; s++) await new Promise((r) => setTimeout(r, 250));
              idx--;
              continue;
            }
            const text = response.body.toString('utf8');
            Object.assign(row, { requestId: id, status: response.status, length: response.body.length, ms: Math.round(response.durationMs), error: response.error, matches: rules.map((re) => text.match(re)?.length ?? 0) });
            sent++;
          } catch (err) {
            // Scope, limits or take over ended the run. Nothing after this point is sent.
            if (err instanceof BlockedError) { stopped = err.message; break; }
            row.error = err instanceof Error ? err.message : String(err);
          }
          e.store.addResult(attack.id, row);
          e.changed('bulk');
          const wait = gap - (Date.now() - started);
          if (wait > 0 && idx < requests.length - 1) await new Promise((r) => setTimeout(r, wait));
        }
      } finally {
        e.running.delete(attack.id);
        const now = e.store.getAttack(attack.id);
        if (now) e.store.saveAttack({ ...now, status: stopped ? 'stopped' : 'done' });
        e.changed('bulk');
      }
      const results = e.store.listResults(attack.id);
      return {
        result: { sent, planned: requests.length, stopped, ...(waits ? { rateLimited: `The target rate limited ${waits} time${waits === 1 ? '' : 's'}; waited ${waited} s in all and sent those rows again.` } : {}), groups: groupResults(results).slice(0, 20) },
        detail: `${sent} of ${requests.length} sent${stopped ? `, stopped: ${stopped}` : ''}`,
      };
    },
  });
  e.define({
    name: 'bulk.stop', tool: 'bulk', effect: 'draft', schema: z.object({ id: z.number().int() }),
    description: 'Stop a running attack after the request in flight.',
    run: (e, p) => {
      const flag = e.running.get(p.id);
      if (!flag) throw new Error('That attack is not running.');
      flag.cancelled = true;
      return {};
    },
  });
  e.define({
    name: 'bulk.results', tool: 'bulk', effect: 'read',
    schema: z.object({ id: z.number().int(), limit: z.number().int().min(1).max(20_000).default(2000) }),
    description: 'Results of an attack: one row per request, and the same rows grouped by status, length and match counts with the rarest group first.',
    run: (e, p) => {
      const rows = e.store.listResults(p.id);
      return { result: { rows: rows.slice(0, p.limit), groups: groupResults(rows) } };
    },
  });

  // ---------------------------------------------------------------- leads and the research graph
  e.define({
    name: 'leads.list', tool: 'agent', effect: 'read', schema: none,
    description: 'The research graph: areas of the target, the leads under them, and each lead\'s status. Status comes from what actually ran, so a lead with no requests is never "tested".',
    run: (e) => ({ result: { leads: viewLeads(e.store), links: e.store.kvGet('leads.links', []) } }),
  });
  e.define({
    name: 'scope.check', tool: 'scope', effect: 'read', schema: z.object({ urls: z.array(z.string()).max(200) }),
    description: 'Say whether each URL is in scope.',
    run: (e, p) => ({ result: p.urls.map((u) => inScope(e.scope, u)) }),
  });
  e.define({
    name: 'leads.graph', tool: 'agent', effect: 'read', schema: none,
    description: 'The research map by endpoint: every in-scope endpoint seen in traffic, the leads on each, and which endpoints nobody has tested.',
    run: (e) => ({ result: { ...graphOf(e.store, e.scope), links: e.store.kvGet('leads.links', []) } }),
  });
  e.define({
    name: 'leads.add', tool: 'agent', effect: 'draft',
    schema: z.object({
      title: z.string().min(1).max(120), kind: z.enum(['area', 'lead', 'group']).default('lead'),
      parentId: z.number().int().nullable().default(null), note: z.string().max(2000).default(''),
      endpoint: z.string().max(300).nullable().default(null).describe('The path this lead concerns, with ids written as {id}, like /api/orders/{id}. It places the lead on the map before anything is sent.'),
      requestIds: z.array(z.number().int()).max(200).default([]).describe('Requests already sent that led to this lead. They count as its testing.'),
    }),
    description: 'Add a lead to the research map: one idea to test, on one endpoint. Pass the returned id as `leadId` on the actions that test it. The map groups leads by endpoint, so do not add areas or groups to organise them.',
    run: (e, p, actor) => {
      if (p.parentId !== null && !e.store.getLead(p.parentId)) throw new Error(`No lead ${p.parentId}`);
      // Endpoints do the grouping now. An agent's node is always a lead, so nothing it works on can end up off the map.
      if (actor.kind === 'agent') p.kind = 'lead';
      const { requestIds, ...fields } = p;
      const lead = e.store.addLead({ ...fields, endpoint: p.endpoint ? normalizeEndpoint(p.endpoint) : null, author: actorLabel(actor), placedByTester: actor.kind === 'tester' });
      if (requestIds.length) e.store.creditRequests(lead.id, requestIds);
      e.changed('leads');
      return { result: lead, detail: `lead ${lead.id}: ${lead.title}` };
    },
  });
  e.define({
    name: 'leads.credit', tool: 'agent', effect: 'draft',
    schema: z.object({ leadId: z.number().int(), requestIds: z.array(z.number().int()).min(1).max(500) }),
    description: 'Count requests that were already sent, such as rows of a Bulk Sender run or pages read before the lead existed, as testing of a lead. A request already counted for another lead stays there.',
    run: (e, p) => {
      if (!e.store.getLead(p.leadId)) throw new Error(`No lead ${p.leadId}`);
      const n = e.store.creditRequests(p.leadId, p.requestIds);
      e.changed('leads');
      return { result: { counted: n }, detail: `${n} request${n === 1 ? '' : 's'} counted for lead ${p.leadId}` };
    },
  });
  e.define({
    name: 'leads.update', tool: 'agent', effect: 'draft',
    schema: z.object({
      id: z.number().int(), title: z.string().min(1).max(120).optional(), note: z.string().max(2000).optional(), parentId: z.number().int().nullable().optional(),
      endpoint: z.string().max(300).nullable().optional(),
      claim: z.string().max(600).nullable().optional().describe('One sentence on the problem the requests sent for this lead showed, such as another user\'s data in the response. Only for a problem: when the requests showed the control works, stop the lead with leads.stop instead. Refused until a request has been sent for it. It is shown as evidence, never as proof.'),
    }),
    description: 'Rename a lead, change its note, endpoint or claim, or move it under another node. Agents cannot move or rename anything the tester placed by hand.',
    run: (e, p, actor) => {
      const lead = e.store.getLead(p.id);
      if (!lead) throw new Error(`No lead ${p.id}`);
      const moving = p.parentId !== undefined && p.parentId !== lead.parentId;
      const renaming = p.title !== undefined && p.title !== lead.title;
      if (actor.kind === 'agent' && lead.placedByTester && (moving || renaming)) throw new BlockedError('The tester placed this by hand. Leave its name and position alone; you can still update its note.');
      if (moving) {
        if (p.parentId !== null && !e.store.getLead(p.parentId!)) throw new Error(`No lead ${p.parentId}`);
        if (isWithin(e.store.listLeads(), p.parentId!, lead.id)) throw new Error('A node cannot be moved under itself.');
        lead.parentId = p.parentId!;
      }
      if (p.title !== undefined) lead.title = p.title;
      if (p.note !== undefined) lead.note = p.note;
      if (p.endpoint !== undefined) lead.endpoint = p.endpoint ? normalizeEndpoint(p.endpoint) : null;
      if (p.claim !== undefined) {
        // A claim is about what ran. With nothing sent there is nothing to make a claim about.
        if (p.claim && !(e.store.leadActivity().get(lead.id)?.requests)) throw new BlockedError('No request has been sent for this lead, so there is no evidence to describe yet. Send one with this leadId, or count requests already sent with leads_credit.');
        lead.claim = p.claim || null;
      }
      if (actor.kind === 'tester' && (moving || renaming)) lead.placedByTester = true;
      e.store.saveLead(lead);
      e.changed('leads');
      return { result: lead };
    },
  });
  e.define({
    name: 'leads.stop', tool: 'agent', effect: 'draft',
    // Named `why`, not `reason`: every agent action already carries a `reason` of its own.
    schema: z.object({ id: z.number().int(), why: z.string().min(1).max(1000).describe('Why work on this lead is ending. Shown when the node is opened.') }),
    description: 'Stop working on a lead and record why. It stays in the graph, dimmed. Stopping never means the target is safe there.',
    run: (e, p) => {
      const lead = e.store.getLead(p.id);
      if (!lead) throw new Error(`No lead ${p.id}`);
      lead.stopReason = p.why;
      e.store.saveLead(lead);
      e.changed('leads');
      return {};
    },
  });
  e.define({
    name: 'leads.reopen', tool: 'agent', effect: 'draft', schema: z.object({ id: z.number().int() }),
    description: 'Reopen a stopped lead.',
    run: (e, p) => {
      const lead = e.store.getLead(p.id);
      if (!lead) throw new Error(`No lead ${p.id}`);
      lead.stopReason = null;
      e.store.saveLead(lead);
      e.changed('leads');
      return {};
    },
  });
  e.define({
    name: 'leads.moveUp', tool: 'agent', effect: 'control', schema: z.object({ id: z.number().int() }),
    description: 'Move a lead to the top of its siblings, so it is worked on first.',
    run: (e, p) => {
      const lead = e.store.getLead(p.id);
      if (!lead) throw new Error(`No lead ${p.id}`);
      const first = Math.min(...e.store.listLeads().filter((l) => l.parentId === lead.parentId).map((l) => l.pos));
      lead.pos = first - 1;
      lead.placedByTester = true;
      e.store.saveLead(lead);
      e.changed('leads');
      return {};
    },
  });
  e.define({
    name: 'leads.remove', tool: 'agent', effect: 'control', schema: z.object({ id: z.number().int() }),
    description: 'Remove a node from the graph. Its children move up one level, and requests already sent stay in Traffic.',
    run: (e, p) => {
      const lead = e.store.getLead(p.id);
      if (!lead) throw new Error(`No lead ${p.id}`);
      for (const child of e.store.listLeads().filter((l) => l.parentId === lead.id)) e.store.saveLead({ ...child, parentId: lead.parentId });
      e.store.deleteLead(p.id);
      e.changed('leads');
      return {};
    },
  });
  e.define({
    name: 'leads.link', tool: 'agent', effect: 'draft',
    schema: z.object({ a: z.number().int(), b: z.number().int(), note: z.string().max(300).default('') }),
    description: 'Draw a line between two leads that combine into one attack.',
    run: (e, p, actor) => {
      if (!e.store.getLead(p.a) || !e.store.getLead(p.b) || p.a === p.b) throw new Error('Give two different existing leads.');
      const links = e.store.kvGet<{ a: number; b: number; note: string; author: string }[]>('leads.links', []);
      if (!links.some((l) => (l.a === p.a && l.b === p.b) || (l.a === p.b && l.b === p.a))) links.push({ ...p, author: actorLabel(actor) });
      e.store.kvSet('leads.links', links);
      e.changed('leads');
      return {};
    },
  });
  e.define({
    name: 'leads.attachFinding', tool: 'agent', effect: 'draft', schema: z.object({ findingId: z.number().int(), leadId: z.number().int() }),
    description: 'Place an existing finding on a lead, so the lead lights up. The finding\'s status is unchanged.',
    run: (e, p) => {
      if (!e.store.getFinding(p.findingId)) throw new Error(`No finding ${p.findingId}`);
      if (!e.store.getLead(p.leadId)) throw new Error(`No lead ${p.leadId}`);
      e.store.setFindingLead(p.findingId, p.leadId);
      e.changed('leads', 'findings');
      return {};
    },
  });
  e.define({
    name: 'leads.detail', tool: 'agent', effect: 'read', schema: z.object({ id: z.number().int() }),
    description: 'Everything behind one lead: what was tried, the requests sent, and any findings.',
    run: (e, p) => {
      const lead = viewLeads(e.store).find((l) => l.id === p.id);
      if (!lead) throw new Error(`No lead ${p.id}`);
      return {
        result: {
          lead,
          requests: e.store.listRequests({ leadId: p.id, limit: 200 }).reverse(),
          findings: e.store.listFindings().filter((f) => f.leadId === p.id),
          attempts: e.store.listLog({ limit: 1000 }).filter((l) => l.leadId === p.id).slice(0, 100),
        },
      };
    },
  });
}
