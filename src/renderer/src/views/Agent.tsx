import { useEffect, useRef, useState, type ReactNode } from 'react';
import { act, app, time, useLive } from '../api';
import type { ViewProps } from '../App';
import { Author, Pane, Verdict } from './shared';
import { ResearchGraph } from './Graph';

const REF = /\b(request|tab|finding|lead)\s+#?(\d+)\b/gi;

export function AgentView({ go }: ViewProps) {
  const [chat] = useLive<any[]>(() => app('agent.chat'), ['chat']);
  const [settings] = useLive<any>(() => app('agent.settings'), ['chat', 'settings']);
  const [approvals] = useLive<any[]>(() => act('approvals.list', { status: 'pending' }), ['approvals']);
  const [findings] = useLive<any[]>(() => act('findings.list'), ['findings']);
  const [log] = useLive<any[]>(() => act('history.list', { author: 'agent', limit: 40 }), ['log']);
  const [leads] = useLive<any>(() => act('leads.list'), ['leads']);
  const [text, setText] = useState('');
  const [focus, setFocus] = useState<number | null>(null);
  const [side, setSide] = useState<'graph' | 'findings' | 'activity'>('graph');
  const [chatWidth, setChatWidth] = useState(46); // percent
  const [fill, setFill] = useState<'' | 'chat' | 'side'>('');
  const end = useRef<HTMLDivElement>(null);
  const chatBox = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [chat?.length]);

  const hasLeads = (leads?.leads.length ?? 0) > 0;
  const tab = side === 'graph' && !hasLeads ? 'findings' : side;

  // Linked both ways: a node scrolls the chat to that work, and a lead named in the chat highlights its node.
  const focusLead = (id: number | null) => {
    setFocus(id);
    if (id !== null) { setSide('graph'); chatBox.current?.querySelector(`[data-lead="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  };
  const linked = (body: string): ReactNode[] => {
    const out: ReactNode[] = [];
    let last = 0;
    for (const m of body.matchAll(REF)) {
      out.push(body.slice(last, m.index));
      const id = Number(m[2]);
      const kind = m[1].toLowerCase();
      const open = () => {
        if (kind === 'lead') focusLead(id);
        else go(kind === 'request' ? { tool: 'traffic', requestId: id } : kind === 'tab' ? { tool: 'sender', tabId: id } : { tool: 'access', findingId: id });
      };
      out.push(<a key={m.index} className="ref" onClick={open}>{m[0]}</a>);
      last = m.index! + m[0].length;
    }
    out.push(body.slice(last));
    return out;
  };

  const send = () => {
    if (!text.trim()) return;
    void app('agent.say', text.trim());
    setText('');
  };
  const openRef = (ref: any) => {
    if (ref.kind === 'request') go({ tool: 'traffic', requestId: ref.id });
    else if (ref.kind === 'tab') go({ tool: 'sender', tabId: ref.id });
    else if (ref.kind === 'finding') go({ tool: 'access', findingId: ref.id });
  };
  const drag = (e: React.MouseEvent) => {
    e.preventDefault();
    const box = wrap.current!.getBoundingClientRect();
    const move = (ev: MouseEvent) => setChatWidth(Math.min(80, Math.max(22, ((ev.clientX - box.left) / box.width) * 100)));
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  return (
    <div className={`agent-split ${fill ? 'fill-' + fill : ''}`} ref={wrap}>
      <Pane className="agent-chat" title="Agent"
        actions={<>
          <span className="muted small">{settings?.model}</span>
          {settings?.running && <button className="btn small" onClick={() => app('agent.stop')}>Stop</button>}
          <button className="btn small ghost" onClick={() => app('agent.clear')}>Clear</button>
          <button className="btn small ghost" title="Fill the screen with the chat" onClick={() => setFill(fill === 'chat' ? '' : 'chat')}>{fill === 'chat' ? 'Split' : 'Fill'}</button>
        </>}>
        <div className="chat" ref={chatBox}>
          {!chat?.length && (
            <div className="empty">
              <p>Describe a goal, ask about recorded traffic, or correct the agent while it works.</p>
              <p className="muted">It uses the same tools you do. In Assist it prepares requests and waits for you to send them.</p>
              {settings && !settings.hasKey && <p><a className="ref" onClick={() => go({ tool: 'settings' })}>Add an OpenRouter key</a> to use it. Every tool works without one.</p>}
            </div>
          )}
          {chat?.map((m) => m.role === 'action' ? (
            <div key={m.id} className={`msg action ${m.action.status} ${m.action.leadId && m.action.leadId === focus ? 'focus' : ''}`} data-lead={m.action.leadId ?? undefined}>
              <span className="mono">{m.action.name}</span>
              {m.action.reason && <span className="muted"> {m.action.reason}</span>}
              {m.action.status !== 'ok' && <span className="outcome"> {m.action.status.replace('_', ' ')}{m.text ? `: ${m.text}` : ''}</span>}
              {m.action.ref && m.action.ref.kind !== 'approval' && <a className="ref" onClick={() => openRef(m.action.ref)}> open {m.action.ref.kind} {m.action.ref.id}</a>}
              {m.action.leadId && <a className="ref" onClick={() => focusLead(m.action.leadId)}> lead {m.action.leadId}</a>}
            </div>
          ) : (
            <div key={m.id} className={`msg ${m.role}`}>
              <div className="who">{m.role === 'tester' ? 'You' : m.role === 'agent' ? 'Agent' : 'Balrog'} <span className="muted">{time(m.ts)}</span></div>
              <div className="body">{linked(m.text)}</div>
            </div>
          ))}
          {settings?.running && <div className="msg note"><div className="body muted">Working...</div></div>}
          <div ref={end} />
        </div>
        {approvals?.map((a) => (
          <div key={a.id} className="approval">
            <div className="grow">
              <div><Author author={a.author} /> wants to run <span className="mono">{a.action}</span>{a.reason ? <span className="muted"> ({a.reason})</span> : null}</div>
              <div className="warn-text small">{a.why}</div>
            </div>
            <button className="btn primary small" onClick={() => act('approvals.decide', { id: a.id, approve: true }).catch(() => {})}>Approve</button>
            <button className="btn small" onClick={() => act('approvals.decide', { id: a.id, approve: false }).catch(() => {})}>Deny</button>
          </div>
        ))}
        <div className="composer">
          <textarea value={text} placeholder="Goal, question or correction" onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
          <button className="btn primary" onClick={send}>Send</button>
        </div>
      </Pane>
      <div className="divider-x" onMouseDown={drag} title="Drag to resize" />
      <Pane className="agent-side" title={
        <div className="segmented">
          {hasLeads && <button className={tab === 'graph' ? 'on' : ''} onClick={() => setSide('graph')}>Research graph</button>}
          <button className={tab === 'findings' ? 'on' : ''} onClick={() => setSide('findings')}>Findings{findings?.length ? ` (${findings.length})` : ''}</button>
          <button className={tab === 'activity' ? 'on' : ''} onClick={() => setSide('activity')}>Activity</button>
        </div>}
        actions={<button className="btn small ghost" title="Fill the screen with this side" onClick={() => setFill(fill === 'side' ? '' : 'side')}>{fill === 'side' ? 'Split' : 'Fill'}</button>}>
        {tab === 'graph' && <ResearchGraph go={go} focus={focus} onFocus={focusLead} />}
        {tab === 'findings' && <>
          {!findings?.length && <div className="empty">No findings. That is not the same as safe.</div>}
          {findings?.map((f) => (
            <div key={f.id} className="card click" onClick={() => (f.leadId && hasLeads ? focusLead(f.leadId) : go({ tool: 'access', findingId: f.id }))}>
              <div><Verdict v={f.status} /> {f.title}</div>
              <div className="muted small">{f.proof}</div>
              <a className="ref small" onClick={(e) => { e.stopPropagation(); go({ tool: 'access', findingId: f.id }); }}>Open the proof</a>
            </div>
          ))}
          {!hasLeads && <div className="muted small pad">The research graph appears here once the first lead exists. The agent adds leads as it works, or you can ask it to map the target.</div>}
        </>}
        {tab === 'activity' && <>
          {!log?.length && <div className="empty">No agent has acted yet.</div>}
          {log?.map((l) => (
            <div key={l.id} className={`logline ${l.outcome}`} onClick={() => (l.leadId ? focusLead(l.leadId) : go({ tool: l.tool === 'findings' ? 'access' : l.tool === 'scope' ? 'settings' : l.tool }))}>
              <span className="muted">{time(l.ts)}</span> <Author author={l.author} /> <span className="mono">{l.action}</span>
              {l.outcome !== 'ok' && <span className="outcome"> {l.outcome.replace('_', ' ')}</span>}
              <div className="muted small">{l.reason}{l.detail ? ` \u2192 ${l.detail}` : ''}</div>
            </div>
          ))}
        </>}
      </Pane>
      <style>{`.agent-split:not(.fill-chat):not(.fill-side) .agent-chat { flex: 0 0 ${chatWidth}%; }`}</style>
    </div>
  );
}
