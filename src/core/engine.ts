import { EventEmitter } from 'node:events';
import type { z } from 'zod';
import { Store } from './store.js';
import { Redactor } from './redact.js';
import { inScope, SAFE_METHODS } from './scope.js';
import { parseRequest, urlOf } from './httpText.js';
import { sendRaw, type RawResponse } from './rawSender.js';
import { authHeadersOf } from './accessTester.js';
import {
  actorLabel, BlockedError, type ActionResult, type Actor, type Identity, type Scope, type Source, type Target, type TaskState,
} from './types.js';
import { registerActions } from './actions.js';
import { registerMoreActions } from './actions2.js';
import { registerAgentTools } from './actions3.js';
import { registerReportActions } from './report.js';
import { registerAiPack } from './aiPack.js';

export type Effect = 'read' | 'draft' | 'setting' | 'network' | 'control';

export interface RunOutput { result?: unknown; detail?: string; undo?: unknown }
export interface ActionDef<S extends z.ZodType = z.ZodType> {
  name: string;
  /** Which tool tab the action belongs to, for "New" badges and filtering. */
  tool: string;
  description: string;
  schema: S;
  /** read: no change. draft: prepares work. setting: undoable configuration. network: sends to a target. control: tester-only switches. */
  effect: Effect;
  testerOnly?: boolean;
  /** Network actions list every request they will send so scope, limits and approval are checked first. */
  targets?: (e: Engine, params: z.infer<S>, agent?: boolean) => { url: string; method: string; text?: string }[];
  run: (e: Engine, params: z.infer<S>, actor: Actor, reason: string | null, ctx: { leadId: number | null }) => Promise<RunOutput> | RunOutput;
}

export interface ProxyControl {
  status(): { running: boolean; port: number | null; caFingerprint: string | null; profilePorts: Record<string, number> };
  start(port?: number): Promise<void>;
  stop(): Promise<void>;
  interceptQueue(): unknown[];
  resolveIntercept(id: string, decision: 'forward' | 'drop', raw?: string): boolean;
  profilePort(profile: string): Promise<number>;
}
export interface BrowserControl {
  open(profile: string, url?: string): Promise<{ profile: string; browser: string; pid: number | undefined }>;
}

/** A new project is agent-first: the agent may send, inside limits, as soon as the tester has put a target in scope. */
export const DEFAULT_LIMITS = { maxRequests: 500, maxRatePerSec: 10, maxSpendUsd: 5 };
export const DEFAULT_TASK: TaskState = { mode: 'auto', limits: DEFAULT_LIMITS, used: { requests: 0, spendUsd: 0 }, takenOver: false, takeoverLogId: null };

/**
 * The action layer. The interface, the built-in agent and outside agents all call `dispatch`,
 * and every safety rule is enforced here, in code, outside any model.
 */
export class Engine extends EventEmitter {
  store: Store;
  redactor: Redactor;
  readonly actions = new Map<string, ActionDef>();
  services: { proxy?: ProxyControl; browser?: BrowserControl } = {};
  private nextSendAt = 0;
  /** Bulk attacks in flight, so they can be stopped. */
  readonly running = new Map<number, { cancelled: boolean }>();

  constructor(dbPath: string) {
    super();
    this.store = new Store(dbPath);
    this.redactor = new Redactor(this.store);
    registerActions(this);
    registerMoreActions(this);
    registerAgentTools(this);
    registerReportActions(this);
    registerAiPack(this);
  }

  /** Closes the open project and opens another. Work in flight is stopped first; nothing carries over. */
  open(dbPath: string) {
    for (const r of this.running.values()) r.cancelled = true;
    this.running.clear();
    this.store.close();
    this.store = new Store(dbPath);
    this.redactor = new Redactor(this.store);
    this.nextSendAt = 0;
    this.emit('event', { type: 'project' });
  }

  define<S extends z.ZodType>(def: ActionDef<S>) { this.actions.set(def.name, def as unknown as ActionDef); }

  get task(): TaskState { return this.store.kvGet('task', DEFAULT_TASK); }
  set task(t: TaskState) { this.store.kvSet('task', t); this.changed('task'); }
  get scope(): Scope { return this.store.kvGet<Scope>('scope', { include: [], exclude: [] }); }
  get sensitive(): string[] { return this.store.kvGet<string[]>('sensitive', []); }
  get identities(): Record<string, Identity> { return this.store.kvGet('identities', {}); }

/**
   * A finding made by a proof rule always sits on the map: on the lead it was proved for, else on the lead its request was sent for,
   * else on a new lead of its own. An agent that proves something without first adding a lead does not leave it off the map.
   */
  placeFinding(findingId: number, requestIds: number[], leadId: number | null | undefined, actor: Actor) {
    let id = leadId ?? requestIds.map((r) => (this.store.getRequest(r) as { leadId?: number | null } | null)?.leadId).find((l): l is number => !!l) ?? null;
    const given = !!leadId;
    if (!id) {
      const f = this.store.getFinding(findingId);
      if (!f) return;
      id = this.store.addLead({ parentId: null, kind: 'lead', title: f.title.split(': ')[0].slice(0, 120), note: '', author: actorLabel(actor), placedByTester: false }).id;
    }
    if (!given) this.store.setFindingLead(findingId, id);
    this.store.creditRequests(id, requestIds, true);
  }

    changed(...topics: string[]) { this.emit('event', { type: 'changed', topics }); }

  isSensitive(url: string): boolean {
    return this.sensitive.some((p) => {
      try { return new RegExp(p, 'i').test(url); } catch { return url.includes(p); }
    });
  }

  /** Why a request needs the tester's approval before an agent may send it, or null. */
  get confirmChanges(): boolean { return this.store.kvGet('confirmChanges', false); }
  /** How far the agent goes on its own: every endpoint and parameter, or the main flows only. */
  get depth(): 'quick' | 'thorough' { return this.store.kvGet<'quick' | 'thorough'>('depth', 'thorough'); }

  /** Hosts outside scope that a request's path, query or body names as a URL: places the target might be made to contact. */
  foreignHosts(text: string): string[] {
    const scope = this.scope;
    let decoded = text;
    try { decoded = decodeURIComponent(text); } catch { /* keep as written */ }
    const out = new Set<string>();
    for (const m of `${text}\n${decoded}`.matchAll(/\bhttps?:\/\/(?:[^\s\/@"'<>]*@)?(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d+))?/gi)) {
      const url = m[0].replace(/^(https?:\/\/)[^\/]*@/i, '$1');
      // Names reserved for examples and tests lead nowhere real, so they are free to use as a stand-in for "another site".
      if (/(^|\.)(example\.(com|org|net)|example|test|invalid)$/i.test(m[1])) continue;
      const own = [this.callbackBase, this.store.kvGet<string>('callbacks.public', '')].filter(Boolean).some((b) => url.toLowerCase().startsWith(b!.toLowerCase()));
      if (own) continue;
      if (!inScope(scope, url)) out.add(`${m[1]}${m[2] ? `:${m[2]}` : ''}`);
    }
    return [...out];
  }

  approvalReason(t: { url: string; method: string; text?: string }): string | null {
    // The scope covers where requests go. This covers where a request sends the target.
    const foreign = this.foreignHosts(`${t.url.replace(/^https?:\/\/[^\/]+/i, '')}\n${t.text ?? ''}`);
    if (foreign.length) return `this asks the target to contact ${foreign.slice(0, 3).join(', ')}, which ${foreign.length === 1 ? 'is' : 'are'} out of scope`;
    // Off by default so the agent can work end to end; the tester can turn it on. Sensitive endpoints always ask.
    if (this.confirmChanges && !SAFE_METHODS.has(t.method.toUpperCase())) return `${t.method} ${t.url} may change data`;
    if (this.isSensitive(t.url)) return `${t.url} is marked sensitive`;
    return null;
  }

  async dispatch(actor: Actor, name: string, rawParams: unknown = {}, opts: { reason?: string; approvalId?: number; leadId?: number } = {}): Promise<ActionResult> {
    const def = this.actions.get(name);
    if (!def) return { status: 'error', message: `Unknown action: ${name}` };
    const agent = actor.kind === 'agent';
    const author = actorLabel(actor);
    const reason = opts.reason?.trim() || null;

    const parsed = def.schema.safeParse(agent ? this.redactor.restoreDeep(rawParams ?? {}) : rawParams ?? {});
    if (!parsed.success) return { status: 'error', message: parsed.error.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; ') };
    const params: any = parsed.data;

    const leadId = opts.leadId && this.store.getLead(opts.leadId) ? opts.leadId : null;
    const logBase = { author, action: name, tool: def.tool, params, reason, leadId };
    const block = (message: string): ActionResult => {
      const logId = this.store.log({ ...logBase, outcome: 'blocked', detail: message });
      this.changed('log');
      return { status: 'blocked', message, logId };
    };

    let approvalId: number | null = null;
    try {
      if (agent) {
        if (def.testerOnly || def.effect === 'control') return block(`${name} can only be used by the tester.`);
        if (def.effect !== 'read') {
          if (!reason) return { status: 'error', message: 'Give a one-line reason for this action.' };
          const task = this.task;
          if (task.mode === 'manual') return block('Manual mode: the agent may read but not act. The tester can switch to Assist or Auto.');
          if (def.effect === 'network') {
            if (task.takenOver) return block('The tester has taken over. No new agent requests until they hand back.');
            if (task.mode !== 'auto') return block('Assist mode: prepare the request and wait for the tester to send it.');
            if (!task.limits) return block('Auto needs a request limit.');
            const targets = def.targets?.(this, params, true) ?? [];
            const scope = this.scope;
            const out = targets.find((t) => !inScope(scope, t.url));
            if (out) return block(scope.include.length ? `Out of scope: ${out.url}` : `Out of scope: ${out.url}. Nothing is in scope yet. Only the tester can add a target: ask them which one they are allowed to test.`);
            if (task.used.requests + targets.length > task.limits.maxRequests) {
              return block(`Request limit reached: ${task.used.requests} of ${task.limits.maxRequests} used, this action needs ${targets.length}.`);
            }
            const why = [...new Set(targets.map((t) => this.approvalReason(t)).filter((x): x is string => !!x))];
            if (why.length) {
              const key = JSON.stringify(params);
              const given = opts.approvalId ? this.store.getApproval(opts.approvalId) : null;
              const mine = given && given.action === name && given.author === author && JSON.stringify(given.params) === key;
              if (mine && given.status === 'approved') {
                this.store.setApprovalStatus(given.id, 'used');
                approvalId = given.id;
              } else if (mine && given.status === 'denied') {
                return block('The tester denied this request.');
              } else if (mine && given.status === 'pending') {
                return { status: 'needs_approval', approvalId: given.id, message: 'Still waiting for the tester.' };
              } else {
                const summary = why.slice(0, 5).join('; ');
                const id = this.store.createApproval({ author, action: name, params, reason, why: summary });
                const logId = this.store.log({ ...logBase, outcome: 'needs_approval', detail: summary, approvalId: id });
                this.changed('approvals', 'log');
                return { status: 'needs_approval', approvalId: id, logId, message: `Waiting for the tester's approval: ${summary}. Call again with this approvalId once approved.` };
              }
            }
          }
        }
      }

      const out = await def.run(this, params, actor, reason, { leadId });
      let logId: number | undefined;
      if (def.effect !== 'read') {
        logId = this.store.log({ ...logBase, outcome: 'ok', detail: out.detail, undo: out.undo, approvalId });
        this.changed('log', def.tool, ...(leadId ? ['leads'] : []));
        if (agent) this.emit('event', { type: 'badge', tool: def.tool, text: reason ?? name, author });
      }
      return { status: 'ok', result: agent ? this.redactor.redactDeep(out.result) : out.result, logId };
    } catch (err) {
      if (err instanceof BlockedError) return block(err.message);
      const message = err instanceof Error ? err.message : String(err);
      const logId = this.store.log({ ...logBase, outcome: 'error', detail: message, approvalId });
      this.changed('log');
      return { status: 'error', message, logId };
    }
  }

  /**
   * The only path from an action to a target. Agent sends are re-checked here for mode, take over,
   * scope, request count and rate, whatever the calling action already verified.
   */
  /** The lead a draft was prepared for. Whoever presses send, the requests count for that lead. */
  draftLead(kind: 'tab' | 'attack', id: number): number | null {
    const made = this.store.listLog({ limit: 2000 }).find((l) => l.leadId !== null && l.outcome === 'ok' && l.detail === `${kind} ${id}`);
    return made?.leadId && this.store.getLead(made.leadId) ? made.leadId : null;
  }

  async send(actor: Actor, req: { target: Target; bytes: Buffer; source: Source; reason?: string | null; identity?: string | null; timeoutMs?: number; leadId?: number | null; exchange?: () => Promise<RawResponse> }):
    Promise<{ id: number; response: RawResponse }> {
    const parsed = parseRequest(req.bytes);
    const url = urlOf(req.target, parsed.target);
    if (actor.kind === 'agent') {
      const task = this.task;
      if (task.takenOver) throw new BlockedError('The tester has taken over. No new agent requests until they hand back.');
      if (task.mode !== 'auto' || !task.limits) throw new BlockedError('Agent requests need Auto mode with limits.');
      if (!inScope(this.scope, url)) throw new BlockedError(`Out of scope: ${url}`);
      if (task.used.requests >= task.limits.maxRequests) throw new BlockedError(`Request limit reached (${task.limits.maxRequests}).`);
      await this.pace(task.limits.maxRatePerSec);
      const fresh = this.task;
      if (fresh.takenOver) throw new BlockedError('The tester has taken over. No new agent requests until they hand back.');
      this.store.kvSet('task', { ...fresh, used: { ...fresh.used, requests: fresh.used.requests + 1 } });
    }
    const id = this.store.insertRequest({
      source: req.source, author: actorLabel(actor), reason: req.reason, identity: req.identity ?? this.identityOf(req.target, parsed.headers), leadId: req.leadId, method: parsed.method || '?', target: req.target,
      path: parsed.target, reqHeaders: parsed.headers, reqBody: parsed.body, rawRequest: req.bytes,
    });
    const response = req.exchange ? await req.exchange() : await sendRaw(req.target, req.bytes, { timeoutMs: req.timeoutMs });
    if (response.tlsError) this.noteCertificate(`${req.target.host}:${req.target.port}`, response.tlsError);
    this.store.setResponse(id, { status: response.status, respHeaders: response.headers, respBody: response.body, durationMs: response.durationMs, error: response.error });
    this.changed('traffic', 'task');
    return { id, response };
  }

  /** The test user whose saved session a request carries, if any. */
  identityOf(target: { host: string; port: number }, headers: [string, string][]): string | null {
    const auth = JSON.stringify(authHeadersOf(headers));
    if (auth === '{}') return null;
    const key = `${target.host}:${target.port}`;
    for (const [name, id] of Object.entries(this.identities)) if (JSON.stringify(id.auth[key] ?? null) === auth) return name;
    return null;
  }
  /** Where the callback listener answers on this computer, when it is running. */
  callbackBase: string | null = null;
  /** The open project, as the tester named it. Set by the app; an outside agent reads it to know where it is working. */
  project: { id: string; name: string } | null = null;

  /** Hosts whose certificate is not trusted (self-signed, expired, wrong name). Worth knowing, and worth reporting. */
  get certificates(): Record<string, string> { return this.store.kvGet<Record<string, string>>('certificates', {}); }
  private noteCertificate(host: string, why: string) {
    const all = this.certificates;
    if (all[host] === why) return;
    this.store.kvSet('certificates', { ...all, [host]: why });
    this.changed('traffic');
  }

  private async pace(maxPerSec: number) {
    const gap = 1000 / Math.max(maxPerSec, 0.1);
    const at = Math.max(Date.now(), this.nextSendAt);
    this.nextSendAt = at + gap;
    if (at > Date.now()) await new Promise((r) => setTimeout(r, at - Date.now()));
  }

  /** Called by the proxy for every recorded request, to keep each profile's latest sign-in per host and port, so two local targets never share a session. */
  observeAuth(profile: string, host: string, auth: Record<string, string>) {
    if (!Object.keys(auth).length) return;
    const ids = this.identities;
    const id = ids[profile] ?? { markers: [], auth: {} };
    const prev = JSON.stringify(id.auth[host] ?? {});
    id.auth[host] = { ...(id.auth[host] ?? {}), ...auth };
    if (JSON.stringify(id.auth[host]) === prev) return;
    id.at = { ...(id.at ?? {}), [host]: Date.now() };
    ids[profile] = id;
    this.store.kvSet('identities', ids);
    this.changed('access');
  }

  close() { this.store.close(); }
}
