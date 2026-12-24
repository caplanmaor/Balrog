import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { callTool, INSTRUCTIONS, listTools, type Engine } from '../core/index.js';

export interface ChatItem {
  id: number;
  ts: number;
  role: 'tester' | 'agent' | 'action' | 'note';
  text: string;
  action?: { name: string; status: string; reason: string | null; tool: string; leadId?: number; ref?: { kind: 'request' | 'tab' | 'finding' | 'approval'; id: number } };
}

const AGENT_NAME = 'built-in';
const DEFAULT_MODEL = 'qwen/qwen3-coder';
const MAX_STEPS = 30;
const MAX_TOOL_TEXT = 30_000;

/**
 * The built-in agent. It has no abilities of its own: it calls the same actions as the interface and outside
 * agents, as `agent:built-in`, so scope, approval, limits and pins apply to it exactly as they do to any other.
 * It talks to models through OpenRouter with the tester's own key.
 */
export class BuiltInAgent {
  private abort: AbortController | null = null;
  private api: any[] = [];

  constructor(private engine: Engine, private dataDir: string) {
    this.api = engine.store.kvGet<any[]>('chat.api', []);
  }

  private keyFile() { return path.join(this.dataDir, 'openrouter.key'); }
  private key(): string | null {
    try { return safeStorage.decryptString(fs.readFileSync(this.keyFile())); } catch { return null; }
  }
  setKey(key: string) {
    if (!key.trim()) { fs.rmSync(this.keyFile(), { force: true }); return; }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('The operating system credential store is not available, so the key was not saved.');
    fs.writeFileSync(this.keyFile(), safeStorage.encryptString(key.trim()), { mode: 0o600 });
  }
  settings() {
    return { hasKey: !!this.key(), model: this.engine.store.kvGet('agent.model', DEFAULT_MODEL), running: !!this.abort };
  }
  setModel(model: string) { this.engine.store.kvSet('agent.model', model.trim() || DEFAULT_MODEL); }

  async models(): Promise<{ id: string; name: string }[]> {
    const res = await fetch('https://openrouter.ai/api/v1/models');
    if (!res.ok) throw new Error(`OpenRouter returned ${res.status}`);
    const data = (await res.json()) as { data: { id: string; name: string; supported_parameters?: string[] }[] };
    return data.data.filter((m) => !m.supported_parameters || m.supported_parameters.includes('tools')).map((m) => ({ id: m.id, name: m.name }));
  }

  chat(): ChatItem[] { return this.engine.store.kvGet<ChatItem[]>('chat', []); }
  private push(item: Omit<ChatItem, 'id' | 'ts'>) {
    const chat = this.chat();
    chat.push({ ...item, id: (chat.at(-1)?.id ?? 0) + 1, ts: Date.now() });
    this.engine.store.kvSet('chat', chat.slice(-500));
    this.engine.changed('chat');
  }
  clear() {
    this.stop();
    this.api = [];
    this.engine.store.kvSet('chat', []);
    this.engine.store.kvSet('chat.api', []);
    this.engine.changed('chat');
  }
  stop() { this.abort?.abort(); this.abort = null; this.engine.changed('chat'); }

  /** A goal, a question or a mid-task correction from the tester. */
  async say(text: string) {
    this.push({ role: 'tester', text });
    this.api.push({ role: 'user', content: text });
    if (this.abort) return; // already working: the correction is picked up on the next step
    const key = this.key();
    if (!key) { this.push({ role: 'note', text: 'Add an OpenRouter API key in Settings to use the built-in agent. Every tool works without it.' }); return; }
    this.abort = new AbortController();
    this.engine.changed('chat');
    try {
      await this.loop(key, this.abort.signal);
    } catch (err) {
      if (!this.abort?.signal.aborted) this.push({ role: 'note', text: `Agent stopped: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      this.abort = null;
      this.engine.store.kvSet('chat.api', this.api.slice(-80));
      this.engine.changed('chat');
    }
  }

  private async loop(key: string, signal: AbortSignal) {
    const tools = listTools(this.engine).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    for (let step = 0; step < MAX_STEPS; step++) {
      const task = this.engine.task;
      if (task.takenOver) { this.push({ role: 'note', text: 'Paused: you have taken over. Hand back to let the agent continue.' }); return; }
      if (task.limits && task.limits.maxSpendUsd > 0 && task.used.spendUsd >= task.limits.maxSpendUsd) {
        this.push({ role: 'note', text: `Stopped: the model spend limit of $${task.limits.maxSpendUsd} is used up.` });
        return;
      }
      const system = `${INSTRUCTIONS}\n\nCurrent mode: ${task.mode}.${task.limits ? ` Requests used: ${task.used.requests} of ${task.limits.maxRequests}.` : ''}\nWhen you mention a request, tab, finding or lead, give its id like "request 12", "tab 3", "finding 2" or "lead 5" so the tester can open it. Be brief.`;
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', signal,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-title': 'Balrog' },
        body: JSON.stringify({ model: this.settings().model, messages: [{ role: 'system', content: system }, ...this.trimmed()], tools, usage: { include: true } }),
      });
      if (!res.ok) throw new Error(`OpenRouter returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as any;
      if (data.error) throw new Error(data.error.message ?? 'Model error');
      const cost = Number(data.usage?.cost ?? 0);
      if (cost > 0) { const t = this.engine.task; this.engine.task = { ...t, used: { ...t.used, spendUsd: t.used.spendUsd + cost } }; }
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('The model returned nothing.');
      this.api.push({ role: 'assistant', content: msg.content ?? '', ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) });
      if (msg.content) this.push({ role: 'agent', text: msg.content });
      if (!msg.tool_calls?.length) return;

      for (const call of msg.tool_calls) {
        if (signal.aborted) return;
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* the engine reports the bad arguments */ }
        const out = await callTool(this.engine, AGENT_NAME, call.function.name, args);
        const def = [...this.engine.actions.values()].find((d) => d.name.replace(/\./g, '_') === call.function.name);
        if (def && def.effect !== 'read') {
          this.push({
            role: 'action', text: out.status === 'ok' ? '' : out.message ?? '',
            action: { name: def.name, status: out.status, reason: typeof args.reason === 'string' ? args.reason : null, tool: def.tool, ref: refOf(def.name, out), leadId: leadOf(def.name, args, out) },
          });
        }
        const text = JSON.stringify(out);
        this.api.push({
          role: 'tool', tool_call_id: call.id,
          content: text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}\n[truncated: ask for less, or use a smaller maxBody]` : text,
        });
      }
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

function leadOf(action: string, args: Record<string, unknown>, out: { result?: any }): number | undefined {
  if (action === 'leads.add' && typeof out.result?.id === 'number') return out.result.id;
  if (action.startsWith('leads.') && typeof args.id === 'number') return args.id;
  return typeof args.leadId === 'number' ? args.leadId : undefined;
}

function refOf(action: string, out: { status: string; result?: any; approvalId?: number }): NonNullable<ChatItem['action']>['ref'] {
  if (out.status === 'needs_approval' && out.approvalId) return { kind: 'approval', id: out.approvalId };
  const r = out.result;
  if (!r || typeof r !== 'object') return undefined;
  if (action === 'sender.send' && typeof r.id === 'number') return { kind: 'request', id: r.id };
  if (action.startsWith('sender.') && typeof r.id === 'number') return { kind: 'tab', id: r.id };
  return undefined;
}
