import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { act, app, isAgent, time, toast, useLive, type Nav } from '../api';
import type { ViewProps } from '../App';
import { Author } from './shared';
import { ResearchMap } from './Graph';

const REF = /\b(request|req|tab|finding|lead|attack)\s+#?(\d+)\b/gi;
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

interface ChatItem { id: number; ts: number; role: 'tester' | 'agent' | 'action' | 'note'; text: string; action?: any }
interface Step { key: number; who: 'You' | 'Agent' | 'Balrog'; ts: number; text: string; actions: ChatItem[] }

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
  return plain(lines[i] ?? '').length <= 96 ? lines.slice(i + 1).join('\n').trim() : text;
}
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
  const title = s.text ? headline(s.text) : s.actions[0]?.action.reason ? headline(s.actions[0].action.reason) : `${s.actions.length} action${s.actions.length === 1 ? '' : 's'}: ${[...new Set(s.actions.map((a) => a.action.name))].slice(0, 3).join(', ')}`;
  const meta = sent.length ? `req ${Math.min(...sent)}${sent.length > 1 ? `\u2013${Math.max(...sent)}` : ''}` : time(s.ts).slice(0, 5);
  const dot = s.who === 'You' ? 'var(--accent)' : s.who === 'Balrog' ? 'var(--faint)' : bad ? 'var(--err-dot)' : asks ? 'var(--warn-dot)' : sent.length ? 'var(--ok-dot)' : '#B9A6EA';
  const leadId: number | undefined = s.actions.find((a) => a.action.leadId)?.action.leadId ?? (s.text.match(/\blead\s+#?(\d+)/i) ? Number(s.text.match(/\blead\s+#?(\d+)/i)![1]) : undefined);
  return { title, meta, dot, leadId };
}

export function AgentView({ go }: ViewProps) {
  const [chat] = useLive<ChatItem[]>(() => app('agent.chat'), ['chat']);
  const [settings] = useLive<any>(() => app('agent.settings'), ['chat', 'settings']);
  const [task] = useLive<any>(() => act('task.get'), ['task']);
  const [text, setText] = useState('');
  const [focus, setFocus] = useState<number | null>(null);
  const [open, setOpen] = useState<Record<number, boolean>>({});
  const [waiting, setWaiting] = useState(0);
  const end = useRef<HTMLDivElement>(null);
  const steps = useMemo(() => toSteps(chat ?? []), [chat]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [steps.length, steps.at(-1)?.actions.length]);

  // The agent's latest closing message is its conclusion so far. Until it has finished a turn, there is none.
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
      out.push(<a key={`${salt}-${m.index}`} className="ref" onClick={openIt}>{m[0]}</a>);
      last = m.index! + m[0].length;
    }
    out.push(body.slice(last));
    return out;
  };
  const say = (t: string) => { if (t.trim()) void app('agent.say', t.trim()); };
  const send = () => { say(text); setText(''); };
  const openRef = (ref: any) => go(ref.kind === 'request' ? { tool: 'traffic', requestId: ref.id } : ref.kind === 'tab' ? { tool: 'sender', tabId: ref.id } : { tool: 'access', findingId: ref.id });

  const state = settings?.running ? ['working', 'Working'] : task?.takenOver ? ['waiting', 'Paused: you took over'] : waiting ? ['waiting', 'Waiting for you'] : ['', 'Idle'];

  return (
    <div className="research">
      <section className="agent-col" aria-label="Agent">
        <div className="agent-head">
          <div>
            <h2>Agent</h2>
            <span className={`pill ${state[0]}`}>{state[0] && <span className={`pdot ${settings?.running ? 'pulse' : ''}`} aria-hidden="true" />}{state[1]}</span>
          </div>
          <div>
            <a className="mono muted" title="Change the model in Settings" style={{ cursor: 'pointer', textDecoration: 'none' }} onClick={() => go({ tool: 'settings' })}>{settings?.model}</a>
            {settings?.running
              ? <button className="btn" onClick={() => app('agent.stop')}>Stop</button>
              : !!chat?.length && <button className="btn ghost" title="Forget this conversation. Leads, requests and findings stay." onClick={() => { if (window.confirm('Clear the conversation with the agent? Leads, requests and findings stay.')) void app('agent.clear'); }}>Clear</button>}
          </div>
        </div>

        {conclusion && (
          <div className="sofar">
            <div className="small muted">So far</div>
            <div className="lead">{headline(conclusion.text)}</div>
          </div>
        )}

        <div className="steplist">
          {!steps.length ? (
            <div className="empty">
              <p>Describe a goal, ask about recorded traffic, or correct the agent while it works.</p>
              <p>It uses the same tools you do. In Assist it prepares requests and waits for you to send them.</p>
              {settings && !settings.hasKey && <p><a className="ref" onClick={() => go({ tool: 'settings' })}>Add a model key</a> to use it. Every tool works without one.</p>}
            </div>
          ) : <div className="label">Steps</div>}
          {steps.map((s) => {
            const d = describe(s);
            const isOpen = open[s.key] ?? (s.key === lastKey || s.key === conclusion?.key);
            const mine = focus !== null && (d.leadId === focus || s.actions.some((a) => a.action.leadId === focus));
            return (
              <div key={s.key} className="srow-wrap" data-lead={d.leadId}>
                <button className="srow" aria-expanded={isOpen} onClick={() => setOpen({ ...open, [s.key]: !isOpen })}>
                  <span className="sdot" aria-hidden="true" style={{ background: d.dot }} />
                  <span className="stitle">{d.title}</span>
                  <span className="who" style={{ color: s.who === 'Agent' ? 'var(--agent)' : s.who === 'You' ? 'var(--you)' : 'var(--muted)' }}>{s.who}</span>
                  <span className="meta mono">{d.meta}</span>
                </button>
                {isOpen && (
                  <div className={mine ? 'sdetail focus' : 'sdetail'}>
                    {s.text && rest(s.text) && <div className="body">{linked(rest(s.text))}</div>}
                    {s.actions.map((a) => (
                      <div key={a.id} className={`sact ${a.action.status}`}>
                        <span className="mono">{a.action.name}</span>{a.action.reason ? ` ${a.action.reason}` : ''}
                        {a.action.status !== 'ok' && <span className="outcome"> {a.action.status.replace('_', ' ')}{a.text ? `: ${a.text}` : ''}</span>}
                        {a.action.ref && a.action.ref.kind !== 'approval' && <a className="ref" onClick={() => openRef(a.action.ref)}> open {a.action.ref.kind} {a.action.ref.id}</a>}
                      </div>
                    ))}
                    {d.leadId !== undefined && <button className="btn small" style={{ color: 'var(--accent-ink)' }} onClick={() => setFocus(d.leadId!)}>Show in graph</button>}
                  </div>
                )}
              </div>
            );
          })}
          {settings?.running && <div className="srow-wrap"><div className="srow"><span className="sdot pulse" style={{ background: 'var(--agent)' }} /><span className="stitle muted">Working...</span></div></div>}
          <div ref={end} />
        </div>

        <div className="agent-foot">
          <Waiting go={go} running={!!settings?.running} onCount={setWaiting} />
          <div className="composer">
            <label htmlFor="goal" className="sr">Message the agent</label>
            <textarea id="goal" rows={1} value={text} placeholder="Goal, question or correction" onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
            <button className="btn dark" disabled={!text.trim()} onClick={send}>Send</button>
          </div>
        </div>
      </section>
      <ResearchMap go={go} focus={focus} onFocus={setFocus} say={say} />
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
function Waiting({ go, running, onCount }: { go: (n: Nav) => void; running: boolean; onCount: (n: number) => void }) {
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
  const shown = running ? [] : drafts;
  const count = (approvals?.length ?? 0) + shown.length;
  useEffect(() => { onCount(count); }, [count, onCount]);
  if (!count) return null;

  return (
    <>
      {approvals?.map((a) => (
        <div key={`a${a.id}`} className="ask">
          <div className="ask-head">Needs your approval<div className="tags"><span className="chip warn">Changes data</span></div></div>
          <div className="what"><Author author={a.author} /> wants to run <span className="mono">{a.action}</span>{a.reason ? `: ${a.reason}` : ''}<br /><span className="warn-text">{a.why}</span></div>
          <div className="btns">
            <button className="btn primary big" onClick={() => act('approvals.decide', { id: a.id, approve: true }).catch(() => {})}>Approve</button>
            <button className="btn ghost big" onClick={() => act('approvals.decide', { id: a.id, approve: false }).catch(() => {})}>Deny</button>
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
              <button className="btn primary big" disabled={!n} onClick={sendIt}>Send {n} request{n === 1 ? '' : 's'}</button>
              <button className="btn big" onClick={() => go({ tool: d.kind === 'attack' ? 'bulk' : 'sender', tabId: d.id })}>Edit</button>
              <button className="btn ghost big" onClick={() => act(d.kind === 'attack' ? 'bulk.remove' : 'sender.closeTab', { id: d.id }).catch(() => {})}>Discard</button>
            </div>
          </div>
        );
      })}
      {shown.length > 2 && <div className="small muted">{shown.length - 2} more prepared in <a className="ref" onClick={() => go({ tool: 'sender' })}>Request Sender</a> and <a className="ref" onClick={() => go({ tool: 'bulk' })}>Bulk Sender</a>.</div>}
    </>
  );
}
