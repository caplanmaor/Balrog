import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { act, actionLabel, addSource, allowTargets, app, isAgent, reposIn, targetsIn, time, toast, useLive, type Nav } from '../api';
import type { ViewProps } from '../App';
import { Author, RefChip } from './shared';
import { ResearchMap, countsOf, type Filter } from './Graph';
import { Icon, IconButton } from '../icons';

const stored = (k: string, d: number) => { const v = Number(localStorage.getItem(k)); return Number.isFinite(v) && v > 0 ? v : d; };

const REF = /\b(request|req|tab|finding|lead|attack)\s+#?(\d+)\b/gi;
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

interface ChatItem { id: number; ts: number; role: 'tester' | 'agent' | 'action' | 'note'; text: string; action?: any }
interface Step { key: number; who: string; ts: number; text: string; actions: ChatItem[] }

/** What agents connected from outside did, from the action log, as steps like the built-in agent's. Reads are left out. */
function outsideSteps(log: any[], builtIn: string): Step[] {
  const steps: Step[] = [];
  let cur: Step | null = null;
  for (const l of [...log].reverse()) {
    if (l.author === `agent:${builtIn}` || !l.reason) continue;
    const who = l.author.replace('agent:', '');
    const m = /^(request|finding|tab) (\d+)/.exec(l.detail ?? '');
    const item: ChatItem = { id: -l.id, ts: l.ts, role: 'action', text: l.outcome === 'ok' ? '' : l.detail ?? '', action: { name: l.action, reason: l.reason, status: l.outcome, leadId: l.leadId ?? undefined, ref: m ? { kind: m[1], id: Number(m[2]) } : undefined } };
    if (!cur || cur.who !== who || l.ts - cur.actions[cur.actions.length - 1].ts > 90_000 || cur.actions.length >= 12) steps.push((cur = { key: -l.id, who, ts: l.ts, text: '', actions: [] }));
    cur.actions.push(item);
  }
  return steps;
}

/** The chat as a list of steps: what the tester asked, and each thing the agent said together with what it then did. */
function toSteps(chat: ChatItem[]): Step[] {
  const steps: Step[] = [];
  let cur: Step | null = null;
  for (const m of chat) {
    if (m.role === 'action') {
      if (!cur) steps.push((cur = { key: m.id, who: 'Agent', ts: m.ts, text: '', actions: [] }));
      cur.actions.push(m);
    } else if (m.role === 'agent') {
      steps.push((cur = { key: m.id, who: 'Agent', ts: m.ts, text: m.text, actions: [] }));
    } else {
      steps.push({ key: m.id, who: m.role === 'tester' ? 'You' : 'Balrog', ts: m.ts, text: m.text, actions: [] });
      cur = null;
    }
  }
  return steps;
}
const plain = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/^#+\s*/, '').trim();
/** The message without its headline line, which the row already shows. */
function rest(text: string): string {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.trim());
  return lines.slice(i + 1).join('\n').trim();
}
const firstLine = (text: string) => text.split('\n').find((l) => l.trim()) ?? '';
function headline(text: string): string {
  const first = plain(text.split('\n').find((l) => l.trim()) ?? '');
  if (first.length <= 96) return first.replace(/[:.]$/, '');
  const cut = first.slice(0, 96);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '), cut.lastIndexOf(', '));
  return `${cut.slice(0, stop > 40 ? stop : 93)}\u2026`;
}
function describe(s: Step) {
  const sent = s.actions.filter((a) => a.action.ref?.kind === 'request').map((a) => a.action.ref.id as number);
  const bad = s.actions.some((a) => a.action.status === 'blocked' || a.action.status === 'error');
  const asks = s.actions.some((a) => a.action.status === 'needs_approval');
  const title = s.text ? headline(s.text) : s.actions[0]?.action.reason ? headline(s.actions[0].action.reason) + (s.actions.length > 1 ? ` (+${s.actions.length - 1} more)` : '') : `${s.actions.length} action${s.actions.length === 1 ? '' : 's'}: ${[...new Set(s.actions.map((a) => actionLabel(a.action.name)))].slice(0, 3).join(', ')}`;
  const meta = sent.length ? `req ${Math.min(...sent)}${sent.length > 1 ? `\u2013${Math.max(...sent)}` : ''}` : time(s.ts).slice(0, 5);
  const dot = s.who === 'You' ? 'var(--you)' : s.who === 'Balrog' ? 'var(--faint)' : bad ? 'var(--err-dot)' : asks ? 'var(--warn-dot)' : sent.length ? 'var(--ok-dot)' : 'var(--agent)';
  const leadId: number | undefined = s.actions.find((a) => a.action.leadId)?.action.leadId ?? (s.text.match(/\blead\s+#?(\d+)/i) ? Number(s.text.match(/\blead\s+#?(\d+)/i)![1]) : undefined);
  return { title, meta, dot, leadId };
}

export function AgentView({ go, nav }: ViewProps) {
  const [chat] = useLive<ChatItem[]>(() => app('agent.chat'), ['chat']);
  const [settings] = useLive<any>(() => app('agent.settings'), ['chat', 'settings']);
  const [task] = useLive<any>(() => act('task.get'), ['task']);
  const [text, setText] = useState('');
  const [focus, setFocus] = useState<number | null>(nav.leadId ?? null);
  useEffect(() => { if (nav.leadId) setFocus(nav.leadId); }, [nav.leadId]);
  const [filter, setFilter] = useState<Filter>('all');
  // The agent column can be dragged wider or narrower, or folded away. Both are remembered.
  const [width, setWidth] = useState(() => stored('balrog.agentWidth', 420));
  const [shut, setShut] = useState(() => localStorage.getItem('balrog.agentShut') === '1');
  const fold = (v: boolean) => { setShut(v); localStorage.setItem('balrog.agentShut', v ? '1' : '0'); };
  const drag = (e: React.PointerEvent) => {
    e.preventDefault();
    const from = e.clientX, start = width;
    let w = start;
    const move = (m: PointerEvent) => { w = Math.max(320, Math.min(720, start + m.clientX - from)); setWidth(w); };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.body.classList.remove('dragging'); localStorage.setItem('balrog.agentWidth', String(w)); };
    document.body.classList.add('dragging');
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const [open, setOpen] = useState<Record<number, boolean>>({});
  const [waiting, setWaiting] = useState(0);
  const end = useRef<HTMLDivElement>(null);
  const [log] = useLive<any[]>(() => act('history.list', { author: 'agent', limit: 400 }), ['history', 'traffic', 'leads', 'findings', 'sender', 'bulk', 'access', 'approvals']);
  const steps = useMemo(() => [...toSteps(chat ?? []), ...outsideSteps(log ?? [], 'built-in')].sort((a, b) => a.ts - b.ts), [chat, log]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [steps.length, steps.at(-1)?.actions.length]);

  // The agent's latest closing message is its conclusion so far. Until it has finished a turn, there is none.
  // The headline of the panel is counted from the map, not taken from the agent's wording.
  const [graph] = useLive<any>(() => act('leads.graph'), ['leads', 'traffic', 'findings', 'scope']);
  const counts = countsOf(graph);
  const conclusion = [...steps].reverse().find((s) => s.who === 'Agent' && s.text && !s.actions.length);
  const lastKey = steps.at(-1)?.key;

  const linked = (text: string): ReactNode[] => text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((part, i) => (
    part.startsWith('**') && part.endsWith('**') && part.length > 4 ? <b key={i}>{refs(part.slice(2, -2), i)}</b>
      : part.startsWith('`') && part.endsWith('`') && part.length > 2 ? <code key={i}>{part.slice(1, -1)}</code>
        : <span key={i}>{refs(part, i)}</span>
  ));
  const refs = (body: string, salt: number): ReactNode[] => {
    const out: ReactNode[] = [];
    let last = 0;
    for (const m of body.matchAll(REF)) {
      out.push(body.slice(last, m.index));
      const id = Number(m[2]);
      const kind = m[1].toLowerCase();
      const openIt = () => {
        if (kind === 'lead') setFocus(id);
        else go(kind.startsWith('req') ? { tool: 'traffic', requestId: id } : kind === 'attack' ? { tool: 'bulk', tabId: id } : kind === 'tab' ? { tool: 'sender', tabId: id } : { tool: 'access', findingId: id });
      };
      out.push(<RefChip key={`${salt}-${m.index}`} kind={kind} label={`${kind.startsWith('req') ? 'Request' : kind[0].toUpperCase() + kind.slice(1)} ${id}`} onClick={openIt} />);
      last = m.index! + m[0].length;
    }
    out.push(body.slice(last));
    return out;
  };
  const [sources] = useLive<any[]>(() => act('source.list'), ['source']);
  const [scopeNow] = useLive<any>(() => act('scope.get'), ['scope']);
  const codeOnly = !!sources?.length && !scopeNow?.scope.include.length;
  const say = (t: string) => { if (t.trim()) void app('agent.say', t.trim()); };
  const [ask, setAsk] = useState<{ text: string; targets: ReturnType<typeof targetsIn>; repos: string[] } | null>(null);
  const [cloning, setCloning] = useState(false);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText('');
    const named = targetsIn(t);
    const inside: boolean[] = named.length ? await act('scope.check', { urls: named.map((n) => n.url) }).catch(() => []) : [];
    const outside = named.filter((_, i) => !inside[i]);
    const have: any[] = await act('source.list').catch(() => []);
    const repos = reposIn(t).filter((r) => !have.some((s) => s.origin === r));
    if (outside.length || repos.length) setAsk({ text: t, targets: outside, repos }); else say(t);
  };
  const allow = async () => {
    if (!ask) return;
    setCloning(true);
    try {
      for (const r of ask.repos) await addSource(r);
      if (ask.targets.length) await allowTargets(ask.targets.map((t) => t.rule));
      say(ask.text); setAsk(null);
    } catch { /* already shown */ } finally { setCloning(false); }
  };
  const openRef = (ref: any) => go(ref.kind === 'request' ? { tool: 'traffic', requestId: ref.id } : ref.kind === 'tab' ? { tool: 'sender', tabId: ref.id } : { tool: 'access', findingId: ref.id });

  const state = settings?.running ? ['working', 'Working'] : task?.takenOver ? ['waiting', 'Paused'] : waiting ? ['waiting', 'Waiting for you'] : ['idle', 'Idle'];
  const TILES: [Filter, string][] = [['confirmed', 'Confirmed'], ['active', 'Open'], ['dead', 'Dead ends'], ['untested', 'Untested']];
  const who = (w: string) => (w === 'You' ? 'user' : w === 'Balrog' ? 's-untested' : 'agent');

  return (
    <div className="research">
      {shut ? (
        <section className="agent-col shut" aria-label="Agent">
          <IconButton icon="panel" label="Show the agent" onClick={() => fold(false)} />
          <span className={`adot ${state[0]}${settings?.running ? ' pulse' : ''}`} title={`Agent: ${state[1]}`} />
        </section>
      ) : (
      <section className="agent-col" aria-label="Agent" style={{ width }}>
        <div className="agent-head">
          <div>
            <h2>Agent</h2>
            <span className={`pill ${state[0]}`}><span className={`pdot ${settings?.running ? 'pulse' : ''}`} aria-hidden="true" />{state[1]}</span>
          </div>
          <div>
            {settings?.running
              ? <button className="btn small" onClick={() => app('agent.stop')}><Icon name="stop" size={13} />Stop</button>
              : !!chat?.length && <IconButton icon="remove" label="Clear the conversation. Leads, requests and findings stay." onClick={() => { if (window.confirm('Clear the conversation with the agent? Leads, requests and findings stay.')) void app('agent.clear'); }} />}
            <IconButton icon="panel" label="Hide the agent" onClick={() => fold(true)} />
          </div>
        </div>

        {counts.all > 0 && (
          <div className="sofar">
            <div className="tiles" role="group" aria-label="Research summary">
              {TILES.map(([f, label]) => (
                <button key={f} className={`tile${filter === f ? ' on' : ''}${counts[f] ? '' : ' zero'}`} aria-pressed={filter === f} title={`Show ${label.toLowerCase()} on the map`} onClick={() => setFilter(filter === f ? 'all' : f)}>
                  <span className="tn">{counts[f]}</span>
                  <span className="tl">{label}</span>
                </button>
              ))}
            </div>
            {conclusion && <div className="sofar-line" title={headline(conclusion.text)}>{headline(conclusion.text)}</div>}
          </div>
        )}

        <div className="steplist">
          {!steps.length ? (
            <div className="empty">
              {codeOnly ? <>
                <p><b>Ask the agent to review the code.</b> It reads the source you added, finds where checks are missing or weak, and puts each one on the map as a lead with its file and line.</p>
                <p>It can read the code but cannot change or run it. Add a running copy as a target and it will test those leads for real. Anything you type here goes to the model.</p>
                <p><button className="btn primary" onClick={() => say('Review the source code for security problems and add each one to the map as a lead.')}>Review the code</button></p>
              </> : <>
                <p><b>Tell the agent what to test.</b> It maps the target, tests it and proves what it finds on its own, inside the scope and limits you set.</p>
                <p>If the app has a login, give it two test accounts so it can check what one user can reach of another's. Anything you type here goes to the model.</p>
              </>}
              <p>You can correct it at any time, or stop it with Take over (F9).</p>
              {settings && !settings.hasKey && <p><a className="ref" onClick={() => go({ tool: 'settings' })}>Add a model key</a> to use it. Every tool works without one.</p>}
            </div>
          ) : null}
          {steps.map((s) => {
            const d = describe(s);
            const isOpen = open[s.key] ?? (s.key === lastKey || s.key === conclusion?.key);
            const mine = focus !== null && (d.leadId === focus || s.actions.some((a) => a.action.leadId === focus));
            return (
              <div key={s.key} className="srow-wrap" data-lead={d.leadId}>
                <button className="srow" aria-expanded={isOpen} onClick={() => setOpen({ ...open, [s.key]: !isOpen })}>
                  <span className={`sico ${who(s.who)}`} aria-hidden="true" style={{ color: d.dot }}><Icon name={who(s.who)} size={13} /></span>
                  {isOpen && s.text
                    ? <span className="stitle open" onClick={(e) => { if ((e.target as HTMLElement).closest('a')) e.stopPropagation(); }}>{linked(firstLine(s.text).replace(/[:.]$/, ''))}</span>
                    : <span className="stitle">{d.title}</span>}
                  {s.who !== 'Agent' && <span className="who" title={s.who === 'You' || s.who === 'Balrog' ? undefined : `${s.who}, an agent connected from outside`}>{s.who}</span>}
                  <span className="meta mono">{d.meta}</span>
                </button>
                {isOpen && (
                  <div className={mine ? 'sdetail focus' : 'sdetail'}>
                    {s.text && rest(s.text) && <div className="body">{linked(rest(s.text))}</div>}
                    {s.actions.map((a) => (
                      <div key={a.id} className={`sact ${a.action.status}`}>
                        <span className="alabel" title={a.action.name}>{actionLabel(a.action.name)}</span>{a.action.reason ? ` ${a.action.reason}` : ''}
                        {a.action.status !== 'ok' && <span className="outcome"> {a.action.status.replace('_', ' ')}{a.text ? `: ${a.text}` : ''}</span>}
                        {a.action.ref && a.action.ref.kind !== 'approval' && <> <RefChip kind={a.action.ref.kind} label={`${a.action.ref.kind[0].toUpperCase()}${a.action.ref.kind.slice(1)} ${a.action.ref.id}`} onClick={() => openRef(a.action.ref)} /></>}
                      </div>
                    ))}
                    {d.leadId !== undefined && <button className="btn ghost small" onClick={() => { setFilter('all'); setFocus(d.leadId!); }}><Icon name="sitemap" size={13} />Show in graph</button>}
                  </div>
                )}
              </div>
            );
          })}
          {settings?.running && <div className="srow-wrap"><div className="srow"><span className="sico agent pulse"><Icon name="agent" size={13} /></span><span className="stitle muted">{settings.activity || 'Working'}...</span></div></div>}
          <div ref={end} />
        </div>

        <div className="agent-foot">
          {ask && (
            <div className="ask">
              <div className="ask-head"><b>{ask.targets.length ? `Are you allowed to test ${ask.targets.map((t) => t.label).join(' and ')}?` : `Clone ${ask.repos.map((r) => r.replace('https://github.com/', '')).join(' and ')} for the agent to read?`}</b></div>
              <div className="what">
                {ask.targets.length > 0 && <>It is not in scope yet. The agent sends real requests, only to targets in scope, and cannot add one itself. </>}
                {ask.repos.length > 0 && <>{ask.targets.length ? `${ask.repos.map((r) => r.replace('https://github.com/', '')).join(', ')} will be cloned too. ` : ''}The agent can read the code. It cannot change it or run it.</>}
              </div>
              <div className="btns">
                <button className="btn primary" disabled={cloning} onClick={() => void allow()}>{cloning ? 'Cloning\u2026' : ask.targets.length ? 'Yes, add to scope and start' : 'Clone and start'}</button>
                <button className="btn" onClick={() => { say(ask.text); setAsk(null); }}>Send without adding</button>
                <button className="btn ghost" onClick={() => { setText(ask.text); setAsk(null); }}>Cancel</button>
              </div>
            </div>
          )}
          <Waiting go={go} running={!!settings?.running} auto={(task?.mode ?? 'auto') === 'auto'} onCount={setWaiting} />
          <div className="composer">
            <label htmlFor="goal" className="sr">Message the agent</label>
            <textarea id="goal" rows={2} value={text} placeholder={chat?.length ? 'Goal, question or correction' : codeOnly ? 'What should it look for in the code?' : 'What should it test? Add the URL and test accounts'} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
            <div className="composer-foot">
              <button className="model" title="The model the agent uses. Change it in Settings." onClick={() => go({ tool: 'settings' })}><Icon name="agent" size={12} /><span>{settings?.model ?? 'No model'}</span><Icon name="down" size={12} /></button>
              <button className="btn primary small send" disabled={!text.trim()} onClick={() => void send()}>Send<Icon name="enter" size={13} /></button>
            </div>
          </div>
        </div>
        <div className="resizer" role="separator" aria-orientation="vertical" aria-label="Resize the agent panel" onPointerDown={drag} onDoubleClick={() => { setWidth(420); localStorage.setItem('balrog.agentWidth', '420'); }} />
      </section>
      )}
      <ResearchMap go={go} focus={focus} onFocus={setFocus} say={say} filter={filter} setFilter={setFilter} />
    </div>
  );
}

function attackTotal(a: any): number {
  const sets: string[][] = a.payloadSets ?? [];
  const p = a.positions?.length ?? 0;
  if (!p || !sets[0]?.length) return 0;
  if (a.type === 'sniper') return p * sets[0].length;
  if (a.type === 'battering-ram') return sets[0].length;
  if (a.type === 'pitchfork') return Math.min(...sets.slice(0, p).map((s) => s.length));
  return sets.slice(0, p).reduce((n, s) => n * s.length, 1);
}

/** What is waiting on the tester: approvals the engine asked for, and requests an agent prepared but may not send. */
function Waiting({ go, running, auto, onCount }: { go: (n: Nav) => void; running: boolean; auto: boolean; onCount: (n: number) => void }) {
  const [approvals] = useLive<any[]>(() => act('approvals.list', { status: 'pending' }), ['approvals']);
  const [tabs] = useLive<any[]>(() => act('sender.tabs'), ['sender', 'traffic', 'chat']);
  const [attacks] = useLive<any[]>(() => act('bulk.list'), ['bulk', 'chat']);
  const drafts = useMemo(() => [
    ...(attacks ?? []).filter((a) => isAgent(a.author) && a.status === 'draft').map((a) => ({ kind: 'attack' as const, id: a.id as number, item: a })),
    ...(tabs ?? []).filter((t) => isAgent(t.author) && t.lastRequestId === null).map((t) => ({ kind: 'tab' as const, id: t.id as number, item: t })),
  ].reverse(), [tabs, attacks]);
  const urls = drafts.map((d) => `${d.item.target.scheme}://${d.item.target.host}:${d.item.target.port}${(d.item.raw.split('\n')[0].split(' ')[1] ?? '/').replace(/\u00a7/g, '')}`);
  const [scoped] = useLive<boolean[]>(() => (urls.length ? act('scope.check', { urls }) : Promise.resolve([])), ['scope', 'settings'], [urls.join('|')]);
  // While the agent is still working, its drafts are work in progress, not a question for the tester.
  // In Auto the agent sends for itself, so a draft it left behind is not a question either: it stays in its tool.
  const shown = running || auto ? [] : drafts;
  const count = (approvals?.length ?? 0) + shown.length;
  useEffect(() => { onCount(count); }, [count, onCount]);
  if (!count) return null;

  return (
    <>
      {approvals?.map((a) => (
        <div key={`a${a.id}`} className="ask">
          <div className="ask-head">Needs your approval<div className="tags"><span className="chip warn">{/out of scope/.test(a.why) ? 'Reaches outside scope' : /sensitive/.test(a.why) ? 'Sensitive' : 'Changes data'}</span></div></div>
          <div className="what">
            <Author author={a.author} /> wants to {a.ask ? <><b className="mono">{a.ask.what}</b> on {a.ask.host}</> : <b>use {a.action}</b>}{a.reason ? <>. Its reason: {a.reason.replace(/[.]$/, '')}</> : ''}.
            {a.ask?.open && <> <a className="ref" onClick={() => go({ tool: a.ask.open.kind === 'tab' ? 'sender' : 'bulk', tabId: a.ask.open.id })}>See the full request</a></>}
            <br /><span className="warn-text">Why it asks: {a.why}.</span>
          </div>
          <div className="btns">
            <button className="btn primary" onClick={() => act('approvals.decide', { id: a.id, approve: true }).catch(() => {})}>Approve</button>
            <button className="btn ghost" onClick={() => act('approvals.decide', { id: a.id, approve: false }).catch(() => {})}>Deny</button>
          </div>
        </div>
      ))}
      {shown.slice(0, 2).map((d, i) => {
        const [method, rawPath] = d.item.raw.split('\n')[0].split(' ');
        const path = (rawPath ?? '/').replace(/\u00a7[^\u00a7]*\u00a7/g, '{\u2026}');
        const safe = SAFE.has((method ?? '').toUpperCase());
        const n = d.kind === 'attack' ? attackTotal(d.item) : 1;
        const inScope = scoped?.[drafts.indexOf(d)];
        const sendIt = () => {
          if (!safe && !window.confirm(`${method} may change data on ${d.item.target.host}, and a sent request cannot be undone. Send it?`)) return;
          const done = d.kind === 'attack' ? act('bulk.run', { id: d.id }) : act('sender.send', { tabId: d.id });
          toast(`Sending ${n} request${n === 1 ? '' : 's'}. Tell the agent to continue when you want it to read the result.`);
          done.catch(() => {});
          if (d.kind === 'attack') go({ tool: 'bulk', tabId: d.id });
        };
        return (
          <div key={`${d.kind}${d.id}`} className="ask">
            <div className="ask-head">{i === 0 ? 'Prepared for you to send' : 'Also prepared'}
              <div className="tags">
                <span className={safe ? 'chip' : 'chip warn'}>{safe ? `${method} only` : 'Changes data'}</span>
                {inScope !== undefined && <span className={inScope ? 'chip' : 'chip warn'}>{inScope ? 'In scope' : 'Out of scope'}</span>}
              </div>
            </div>
            <div className="what">{d.kind === 'attack' ? 'Bulk Sender' : 'Request Sender'}: {n} request{n === 1 ? '' : 's'} to <code>{path}</code> on {d.item.target.host}</div>
            <div className="btns">
              {inScope === false
                ? <button className="btn" onClick={() => go({ tool: 'settings' })}>Not in scope: open Targets and scope</button>
                : <button className="btn primary" disabled={!n} onClick={sendIt}>Send {n} request{n === 1 ? '' : 's'}</button>}
              <button className="btn" onClick={() => go({ tool: d.kind === 'attack' ? 'bulk' : 'sender', tabId: d.id })}>Edit</button>
              <button className="btn ghost" onClick={() => act(d.kind === 'attack' ? 'bulk.remove' : 'sender.closeTab', { id: d.id }).catch(() => {})}>Discard</button>
            </div>
          </div>
        );
      })}
      {shown.length > 2 && <div className="small muted">{shown.length - 2} more prepared in <a className="ref" onClick={() => go({ tool: 'sender' })}>Request Sender</a> and <a className="ref" onClick={() => go({ tool: 'bulk' })}>Bulk Sender</a>.</div>}
    </>
  );
}
