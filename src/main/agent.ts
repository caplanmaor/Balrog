import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { safeStorage } from 'electron';
import { callTool, INSTRUCTIONS, listTools, type Engine } from '../core/index.js';
import { graphOf } from '../core/leads.js';

export interface ChatItem {
  id: number;
  ts: number;
  role: 'tester' | 'agent' | 'action' | 'note';
  text: string;
  action?: { name: string; status: string; reason: string | null; tool: string; leadId?: number; ref?: { kind: 'request' | 'tab' | 'finding' | 'approval'; id: number } };
}

export type Provider = 'openrouter' | 'anthropic';
const AGENT_NAME = 'built-in';
const DEFAULT_MODEL: Record<Provider, string> = { openrouter: 'qwen/qwen3-coder', anthropic: 'claude-opus-5-6' };
/** A backstop against a loop that never ends. The request and spend limits are what normally stop a run. */
const MAX_STEPS = 250;
const MAX_TOOL_TEXT = 30_000;
/** USD per million tokens, input and output. Used for the spend limit when the provider does not report a cost. */
const ANTHROPIC_PRICES: Record<string, [number, number]> = {
  'claude-fable-5-2': [8, 40], 'claude-opus-5-6': [4, 20], 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-6': [2, 10], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
};
const STYLE = 'When you mention a request, tab, finding or lead, give its id like "request 12", "tab 3", "finding 2", "lead 5" or "attack 1" so the tester can open it. Be brief. Write plain text: the chat does not render markdown. Start every message with a headline of at most ten words on a line of its own, saying what you found or did ("Orders: evidence found", not "Let me check"). The headline of your last message in a turn is shown to the tester as the conclusion so far, so make it the one-sentence answer. Name tools as the tester sees them (Bulk Sender, Request Sender, Access Tester), never by action name. When you have prepared something for the tester to send, say it is waiting in the approval card under this chat. Write for the tester, not about the machinery: never mention leadId, action or parameter names, "tagged" requests or placeholders. Do not end with a question about whether to continue; say what you did and what is left, if anything, and why.';

/**
 * The built-in agent. It has no abilities of its own: it calls the same actions as the interface and outside
 * agents, as `agent:built-in`, so scope, approval, limits and pins apply to it exactly as they do to any other.
 * It talks to models with the tester's own key, through OpenRouter or the Claude API.
 */
export class BuiltInAgent {
  private abort: AbortController | null = null;
  /** Conversation in each provider's own wire format. They are kept apart: one cannot replay the other's history. */
  private api: any[] = [];
  private claude: Anthropic.Beta.BetaMessageParam[] = [];
  /** Tester messages that arrived while a step was running. They join the conversation at the next safe point. */
  private pending: string[] = [];

  constructor(private engine: Engine, private dataDir: string) {
    this.reload();
  }

  /** Stops and picks up the conversation of the project that is now open. */
  /** What the agent is looking at right now, shown while it works: reads leave no step of their own. */
  private activity = '';
  private note(text: string) { if (text && text !== this.activity) { this.activity = text; this.engine.changed('chat'); } }
  /** Steps the model declined in this run. */
  private refusals = 0;
  /** Times this run was told to keep going because the map still had gaps. */
  private nudges = 0;
  /**
   * On thorough depth the agent is not done while endpoints it found have never been looked at.
   * Returns what to tell it, or null when there is nothing left, it was told enough times, or it may not send.
   */
  private unfinished(): string | null {
    const e = this.engine;
    if (e.depth !== 'thorough' || e.task.mode !== 'auto' || e.task.takenOver || !e.scope.include.length || this.nudges >= 3) return null;
    const lim = e.task.limits;
    if (lim && e.task.used.requests >= lim.maxRequests) return null;
    const g = graphOf(e.store, e.scope);
    const untested = g.endpoints.filter((x) => !x.leadIds.length && !x.requests).map((x) => x.path);
    const idle = g.leads.filter((l) => l.kind === 'lead' && l.status === 'idea').map((l) => `lead ${l.id} (${l.title})`);
    if (!untested.length && !idle.length) return null;
    this.nudges++;
    this.push({ role: 'note', text: `Not finished: ${[untested.length ? `${untested.length} endpoint${untested.length === 1 ? '' : 's'} not looked at` : '', idle.length ? `${idle.length} lead${idle.length === 1 ? '' : 's'} not tested` : ''].filter(Boolean).join(', ')}. Continuing.` });
    return `[Balrog, not the tester] Depth is thorough and the map still has gaps.${untested.length ? ` Endpoints with no lead: ${untested.slice(0, 40).join(', ')}.` : ''}${idle.length ? ` Leads with nothing sent: ${idle.slice(0, 20).join(', ')}.` : ''} Carry on without asking. Test each one (every parameter and form). Requests you already sent count once you pass them to leads_credit on the lead they served; one lead can cover many paths that behaved the same, so never add a lead per path just to close the list. Then give your final report.`;
  }
  private gen = 0;
  private run: Promise<void> = Promise.resolve();
  /** Stops the agent and waits, briefly, for the run to finish saving into the project it belongs to. */
  async quiesce() {
    this.stop();
    await Promise.race([this.run, new Promise((r) => setTimeout(r, 3000))]);
  }
  reload() {
    this.gen++;
    this.abort?.abort(); this.abort = null; this.pending = [];
    this.api = this.engine.store.kvGet<any[]>('chat.api', []);
    this.claude = this.engine.store.kvGet<Anthropic.Beta.BetaMessageParam[]>('chat.claude', []);
  }
  private prefFile() { return path.join(this.dataDir, 'agent.json'); }
  private pref<T>(key: string, def: T): T {
    try { const v = JSON.parse(fs.readFileSync(this.prefFile(), 'utf8'))[key]; if (v !== undefined && v !== null) return v as T; } catch { /* none saved */ }
    return this.engine.store.kvGet<T>(key, def); // where earlier versions kept it
  }
  private setPref(key: string, value: unknown) {
    let all: Record<string, unknown> = {};
    try { all = JSON.parse(fs.readFileSync(this.prefFile(), 'utf8')); } catch { /* none saved */ }
    fs.writeFileSync(this.prefFile(), JSON.stringify({ ...all, [key]: value }, null, 2));
  }
  private keyFile(p: Provider) { return path.join(this.dataDir, `${p}.key`); }
  private key(p: Provider): string | null {
    try { return safeStorage.decryptString(fs.readFileSync(this.keyFile(p))); } catch { /* none saved */ }
    return (p === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENROUTER_API_KEY) || null;
  }
  provider(): Provider {
    const set = this.pref<Provider | null>('agent.provider', null);
    if (set) return set;
    return !this.key('openrouter') && this.key('anthropic') ? 'anthropic' : 'openrouter';
  }
  setProvider(p: Provider) { this.setPref('agent.provider', p === 'anthropic' ? 'anthropic' : 'openrouter'); this.engine.changed('chat'); }
  setKey(key: string) {
    const file = this.keyFile(this.provider());
    if (!key.trim()) { fs.rmSync(file, { force: true }); return; }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('The operating system credential store is not available, so the key was not saved.');
    fs.writeFileSync(file, safeStorage.encryptString(key.trim()), { mode: 0o600 });
  }
  private model(): string { const p = this.provider(); return this.pref(`agent.model.${p}`, DEFAULT_MODEL[p]); }
  settings() {
    const provider = this.provider();
    return { provider, hasKey: !!this.key(provider), keySaved: fs.existsSync(this.keyFile(provider)), model: this.model(), running: !!this.abort, activity: this.abort ? this.activity : '' };
  }
  setModel(model: string) { const p = this.provider(); this.setPref(`agent.model.${p}`, model.trim() || DEFAULT_MODEL[p]); }

  async models(): Promise<{ id: string; name: string }[]> {
    if (this.provider() === 'anthropic') {
      const out: { id: string; name: string }[] = [];
      for await (const m of this.client().models.list()) out.push({ id: m.id, name: m.display_name });
      return out;
    }
    const res = await fetch('https://openrouter.ai/api/v1/models');
    if (!res.ok) throw new Error(`OpenRouter returned ${res.status}`);
    const data = (await res.json()) as { data: { id: string; name: string; supported_parameters?: string[] }[] };
    return data.data.filter((m) => !m.supported_parameters || m.supported_parameters.includes('tools')).map((m) => ({ id: m.id, name: m.name }));
  }
  private client(): Anthropic { return new Anthropic({ apiKey: this.key('anthropic') }); }

  chat(): ChatItem[] { return this.engine.store.kvGet<ChatItem[]>('chat', []); }
  private push(item: Omit<ChatItem, 'id' | 'ts'>) {
    const chat = this.chat();
    chat.push({ ...item, id: (chat.at(-1)?.id ?? 0) + 1, ts: Date.now() });
    this.engine.store.kvSet('chat', chat.slice(-500));
    this.engine.changed('chat');
  }
  clear() {
    this.stop();
    this.api = []; this.claude = []; this.pending = [];
    this.engine.store.kvSet('chat', []);
    this.engine.store.kvSet('chat.api', []);
    this.engine.store.kvSet('chat.claude', []);
    this.engine.changed('chat');
  }
  stop() { this.abort?.abort(); this.abort = null; this.engine.changed('chat'); }

  /** A goal, a question or a mid-task correction from the tester. */
  async say(text: string) {
    this.push({ role: 'tester', text });
    if (this.abort) { this.pending.push(text); return; } // already working: the correction is picked up on the next step
    const provider = this.provider();
    if (!this.key(provider)) {
      this.push({ role: 'note', text: `Add ${provider === 'anthropic' ? 'a Claude' : 'an OpenRouter'} API key in Settings to use the built-in agent. Every tool works without it.` });
      return;
    }
    const abort = (this.abort = new AbortController());
    const gen = this.gen;
    this.nudges = 0; this.refusals = 0; this.activity = '';
    const mark = this.claude.length;
    let done!: () => void;
    this.run = new Promise<void>((r) => { done = r; });
    this.engine.changed('chat');
    try {
      if (provider === 'anthropic') { this.claude.push({ role: 'user', content: this.withState(text) }); await this.loopClaude(abort.signal, mark); }
      else { this.api.push({ role: 'user', content: text }); await this.loopOpenRouter(this.key(provider)!, abort.signal); }
    } catch (err) {
      if (!abort.signal.aborted) this.push({ role: 'note', text: `Agent stopped: ${describe(err)}` });
    } finally {
      done();
      // The project was switched while this run was unwinding: nothing of it belongs in the project now open.
      if (gen !== this.gen) { this.reload(); return; }
      if (this.abort === abort) this.abort = null;
      this.engine.store.kvSet('chat.api', this.api.slice(-80));
      this.engine.store.kvSet('chat.claude', this.claude);
      this.engine.changed('chat');
    }
  }

  /** False when the tester has taken over or the spend limit is used up; says why in the chat. */
  private mayContinue(): boolean {
    const task = this.engine.task;
    if (task.takenOver) { this.push({ role: 'note', text: 'Paused: you have taken over. Hand back to let the agent continue.' }); return false; }
    if (task.limits && task.limits.maxSpendUsd > 0 && task.used.spendUsd >= task.limits.maxSpendUsd) {
      this.push({ role: 'note', text: `Stopped: the model spend limit of $${task.limits.maxSpendUsd} is used up.` });
      return false;
    }
    return true;
  }
  private spend(cost: number) {
    if (!(cost > 0)) return;
    const t = this.engine.task;
    this.engine.task = { ...t, used: { ...t.used, spendUsd: t.used.spendUsd + cost } };
  }
  private state(): string {
    const task = this.engine.task;
    const scope = this.engine.scope.include.map((r) => `${r.host}${r.port ? `:${r.port}` : ''}${r.pathPrefix ?? ''}`).join(', ');
    const code = this.engine.store.kvGet<{ name: string }[]>('sources', []).map((s) => s.name).join(', ');
    const certs = Object.entries(this.engine.certificates).map(([h, w]) => `${h} (${w})`).join(', ');
    return `Current mode: ${task.mode}. Depth: ${this.engine.depth}.${certs ? ` Certificate not trusted on ${certs}: requests are sent anyway, and it is worth a line in the report.` : ''}`
      + ` ${code ? ` Source code you can read: ${code}.` : ''} In scope: ${scope || 'nothing yet, so no request can be sent; ask the tester which target they may test'}.${task.limits ? ` Requests used: ${task.used.requests} of ${task.limits.maxRequests}.` : ''}`;
  }
  /** The mode travels with the tester's message, so the system prompt stays byte-stable and cached. */
  private withState(text: string): string { return `${text}\n\n[${this.state()}]`; }

  /** Runs one tool call as the agent, shows it in the chat, and returns the text the model gets back. */
  private async runTool(name: string, args: Record<string, unknown>): Promise<string> {
    const out = await callTool(this.engine, AGENT_NAME, name, args);
    const def = [...this.engine.actions.values()].find((d) => d.name.replace(/\./g, '_') === name);
    if (def?.effect === 'read') this.note(activityOf(def.name, args));
    if (def && def.effect !== 'read') {
      this.push({
        role: 'action', text: out.status === 'ok' ? '' : out.message ?? '',
        action: { name: def.name, status: out.status, reason: typeof args.reason === 'string' ? args.reason : null, tool: def.tool, ref: refOf(def.name, out), leadId: leadOf(def.name, args, out) },
      });
    }
    const text = JSON.stringify(out);
    return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}\n[truncated: ask for less, or use a smaller maxBody]` : text;
  }

  private async loopClaude(signal: AbortSignal, mark: number) {
    const client = this.client();
    const tools: Anthropic.Beta.BetaTool[] = listTools(this.engine).map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema }));
    for (let step = 0; step < MAX_STEPS; step++) {
      if (!this.mayContinue()) return;
      const model = this.model();
      const res = await client.beta.messages.create({
        model, max_tokens: 16000,
        // A security tool's prompts can trip a safety classifier; a declined request is re-run on a fallback model.
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
        system: `${INSTRUCTIONS}\n\n${STYLE}`,
        tools, messages: this.claude,
      }, { signal });
      const [inPrice, outPrice] = ANTHROPIC_PRICES[res.model] ?? ANTHROPIC_PRICES[model] ?? [0, 0];
      const u = res.usage;
      this.spend(((u.input_tokens + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1) * inPrice + u.output_tokens * outPrice) / 1e6);
      // The whole content goes back unchanged: thinking blocks are only valid in the conversation that produced them.
      if (res.stop_reason === 'refusal') {
        // A declined turn left in the conversation gets every later message declined too. Take this run back out,
        // so the next message starts from the last point that worked. The map, leads and findings are untouched.
        const why = res.stop_details?.type === 'refusal' && res.stop_details.category ? ` (${res.stop_details.category})` : '';
        // Part-way through a run, one declined step should not throw the rest away: say so and let it carry on without that step.
        const lastTurn = this.claude[this.claude.length - 1];
        if (step > 0 && this.refusals++ < 2 && lastTurn?.role === 'user' && Array.isArray(lastTurn.content)) {
          lastTurn.content.push({ type: 'text', text: '[Balrog, not the tester] Your last step was declined by the model provider\'s safety filter. Do not attempt that step or technique again. Record it on its lead as something for the tester to check by hand, then carry on with the rest of the testing.' });
          this.push({ role: 'note', text: `The model declined one step${why}. The agent is carrying on without it.` });
          continue;
        }
        this.claude.length = mark;
        this.push({ role: 'note', text: `The model declined that${why}. That run was taken back out of the conversation, so your next message starts clean; the map, leads and findings are kept. Try saying what you want checked rather than how to attack it, or send that request yourself from Request Sender.` });
        return;
      }
      this.claude.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      const said = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (said) this.push({ role: 'agent', text: said });
      if (res.stop_reason === 'max_tokens') this.push({ role: 'note', text: 'The model ran out of room mid-reply. Say "continue" to go on.' });
      if (res.stop_reason !== 'tool_use') {
        const more = this.pending.length ? this.pending.splice(0).join('\n\n') : res.stop_reason === 'end_turn' ? this.unfinished() : null;
        if (!more) return;
        this.claude.push({ role: 'user', content: this.withState(more) });
        continue;
      }
      // Every call gets a result, in one message, even when stopped part-way: the API rejects a call left unanswered.
      const results: Anthropic.Beta.BetaContentBlockParam[] = [];
      for (const block of res.content) {
        if (block.type !== 'tool_use') continue;
        if (signal.aborted) results.push({ type: 'tool_result', tool_use_id: block.id, content: 'Not run: the tester stopped the agent.', is_error: true });
        else results.push({ type: 'tool_result', tool_use_id: block.id, content: await this.runTool(block.name, (block.input ?? {}) as Record<string, unknown>) });
      }
      for (const text of this.pending.splice(0)) results.push({ type: 'text', text: this.withState(`The tester says: ${text}`) });
      this.claude.push({ role: 'user', content: results });
      if (signal.aborted) return;
    }
    this.push({ role: 'note', text: `Paused after ${MAX_STEPS} steps. Say "continue" to go on.` });
  }

  private async loopOpenRouter(key: string, signal: AbortSignal) {
    const tools = listTools(this.engine).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    for (let step = 0; step < MAX_STEPS; step++) {
      if (!this.mayContinue()) return;
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', signal,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-title': 'Balrog' },
        body: JSON.stringify({ model: this.model(), messages: [{ role: 'system', content: `${INSTRUCTIONS}\n\n${this.state()}\n${STYLE}` }, ...this.trimmed()], tools, usage: { include: true } }),
      });
      if (!res.ok) throw new Error(`OpenRouter returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as any;
      if (data.error) throw new Error(data.error.message ?? 'Model error');
      this.spend(Number(data.usage?.cost ?? 0));
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('The model returned nothing.');
      this.api.push({ role: 'assistant', content: msg.content ?? '', ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) });
      if (msg.content) this.push({ role: 'agent', text: msg.content });
      for (const call of msg.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* the engine reports the bad arguments */ }
        this.api.push({ role: 'tool', tool_call_id: call.id, content: signal.aborted ? 'Not run: the tester stopped the agent.' : await this.runTool(call.function.name, args) });
      }
      const waiting = this.pending.splice(0);
      for (const text of waiting) this.api.push({ role: 'user', content: text });
      if (signal.aborted || (!msg.tool_calls?.length && !waiting.length)) return;
    }
    this.push({ role: 'note', text: `Paused after ${MAX_STEPS} steps. Say "continue" to go on.` });
  }

  /** Keeps the conversation inside the context window without splitting a tool call from its result. */
  private trimmed(): any[] {
    let start = Math.max(0, this.api.length - 60);
    while (start < this.api.length && this.api[start].role !== 'user') start++;
    return this.api.slice(start);
  }
}

/** A few words on what a read is looking at, for the line shown while the agent works. */
function activityOf(action: string, a: Record<string, unknown>): string {
  const s = (v: unknown) => String(v ?? '').slice(0, 60);
  switch (action) {
    case 'source.read': return `Reading ${s(a.file)}`;
    case 'source.search': return `Searching the code for "${s(a.query)}"`;
    case 'source.tree': return `Listing files${a.dir ? ` in ${s(a.dir)}` : ''}`;
    case 'source.list': return 'Checking for source code';
    case 'traffic.get': return `Reading request ${s(a.id)}`;
    case 'traffic.list': return 'Looking through the traffic';
    case 'sitemap.get': return 'Reading the site map';
    case 'leads.graph': case 'leads.list': case 'leads.detail': return 'Checking the map';
    case 'bulk.results': return 'Reading Bulk Sender results';
    case 'findings.list': case 'findings.get': return 'Reading findings';
    case 'access.candidates': case 'access.identities': case 'access.lastRun': return 'Checking the Access Tester';
    case 'decoder.transform': case 'decoder.peel': case 'decoder.makeJwt': return 'Working on a token';
    default: return '';
  }
}

function describe(err: unknown): string {
  if (err instanceof Anthropic.APIError && /credit balance/i.test(err.message)) return 'the Claude API account behind this key is out of credit. Add credit in the Claude Console (Plans and Billing), or pick another provider or key in Settings. Nothing on the map was lost.';
  if (err instanceof Anthropic.APIError && err.status === 529) return 'the Claude API is overloaded right now. Say "continue" in a minute.';
  if (err instanceof Anthropic.AuthenticationError) return 'the Claude API rejected the key. Check it in Settings.';
  if (err instanceof Anthropic.PermissionDeniedError) return `the key may not use this model or feature. ${err.message}`;
  if (err instanceof Anthropic.NotFoundError) return 'the Claude API does not know this model. Pick another in Settings.';
  if (err instanceof Anthropic.RateLimitError) return 'rate limited by the Claude API. Try again shortly.';
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ''}: ${err.message.replace(/^\d+\s+/, '').replace(/\s*\(request_id:[^)]*\)/, '')}`;
  return err instanceof Error ? err.message : String(err);
}

function leadOf(action: string, args: Record<string, unknown>, out: { result?: any }): number | undefined {
  if (action === 'leads.add' && typeof out.result?.id === 'number') return out.result.id;
  if (action.startsWith('leads.') && typeof args.id === 'number') return args.id;
  return typeof args.leadId === 'number' ? args.leadId : undefined;
}

function refOf(action: string, out: { status: string; result?: any; approvalId?: number }): NonNullable<ChatItem['action']>['ref'] {
  if (out.status === 'needs_approval' && out.approvalId) return { kind: 'approval', id: out.approvalId };
  const r = out.result;
  if (!r || typeof r !== 'object') return undefined;
  if ((action === 'sender.send' || action === 'sender.request') && typeof r.id === 'number') return { kind: 'request', id: r.id };
  if (action.startsWith('sender.') && typeof r.id === 'number') return { kind: 'tab', id: r.id };
  return undefined;
}
