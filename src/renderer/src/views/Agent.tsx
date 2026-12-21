import { useEffect, useRef, useState, type ReactNode } from 'react';
import { act, app, time, useLive } from '../api';
import type { ViewProps } from '../App';
import { Author, Pane, Verdict } from './shared';

const REF = /\b(request|tab|finding)\s+#?(\d+)\b/gi;

/** Turns "request 12", "tab 3" and "finding 2" into links to that exact item. */
function linked(text: string, go: ViewProps['go']): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(REF)) {
    out.push(text.slice(last, m.index));
    const id = Number(m[2]);
    const kind = m[1].toLowerCase();
    const nav = kind === 'request' ? { tool: 'traffic', requestId: id } : kind === 'tab' ? { tool: 'sender', tabId: id } : { tool: 'access', findingId: id };
    out.push(<a key={m.index} className="ref" onClick={() => go(nav)}>{m[0]}</a>);
    last = m.index! + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

export function AgentView({ go }: ViewProps) {
  const [chat] = useLive<any[]>(() => app('agent.chat'), ['chat']);
  const [settings] = useLive<any>(() => app('agent.settings'), ['chat', 'settings']);
  const [approvals] = useLive<any[]>(() => act('approvals.list', { status: 'pending' }), ['approvals']);
  const [findings] = useLive<any[]>(() => act('findings.list'), ['findings']);
  const [log] = useLive<any[]>(() => act('history.list', { author: 'agent', limit: 40 }), ['log']);
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [chat?.length]);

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

  return (
    <div className="split">
      <Pane className="grow" title="Agent"
        actions={<>
          <span className="muted small">{settings?.model}</span>
          {settings?.running && <button className="btn small" onClick={() => app('agent.stop')}>Stop</button>}
          <button className="btn small ghost" onClick={() => app('agent.clear')}>Clear</button>
        </>}>
        <div className="chat">
          {!chat?.length && (
            <div className="empty">
              <p>Describe a goal, ask about recorded traffic, or correct the agent while it works.</p>
              <p className="muted">It uses the same tools you do. In Assist it prepares requests and waits for you to send them.</p>
              {settings && !settings.hasKey && <p><a className="ref" onClick={() => go({ tool: 'settings' })}>Add an OpenRouter key</a> to use it. Every tool works without one.</p>}
            </div>
          )}
          {chat?.map((m) => m.role === 'action' ? (
            <div key={m.id} className={`msg action ${m.action.status}`}>
              <span className="mono">{m.action.name}</span>
              {m.action.reason && <span className="muted"> {m.action.reason}</span>}
              {m.action.status !== 'ok' && <span className="outcome"> {m.action.status.replace('_', ' ')}{m.text ? `: ${m.text}` : ''}</span>}
              {m.action.ref && m.action.ref.kind !== 'approval' && <a className="ref" onClick={() => openRef(m.action.ref)}> open {m.action.ref.kind} {m.action.ref.id}</a>}
            </div>
          ) : (
            <div key={m.id} className={`msg ${m.role}`}>
              <div className="who">{m.role === 'tester' ? 'You' : m.role === 'agent' ? 'Agent' : 'Balrog'} <span className="muted">{time(m.ts)}</span></div>
              <div className="body">{linked(m.text, go)}</div>
            </div>
          ))}
          {settings?.running && <div className="msg note"><div className="body muted">Working...</div></div>}
          <div ref={end} />
        </div>
        <div className="composer">
          <textarea value={text} placeholder="Goal, question or correction" onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
          <button className="btn primary" onClick={send}>Send</button>
        </div>
      </Pane>
      <div className="side">
        <Pane title={`Approvals${approvals?.length ? ` (${approvals.length})` : ''}`}>
          {!approvals?.length && <div className="empty">Nothing is waiting for you.</div>}
          {approvals?.map((a) => (
            <div key={a.id} className="card">
              <div><Author author={a.author} /> wants to run <span className="mono">{a.action}</span></div>
              <div className="warn-text">{a.why}</div>
              {a.reason && <div className="muted">Reason: {a.reason}</div>}
              <div className="row">
                <button className="btn primary small" onClick={() => act('approvals.decide', { id: a.id, approve: true }).catch(() => {})}>Approve</button>
                <button className="btn small" onClick={() => act('approvals.decide', { id: a.id, approve: false }).catch(() => {})}>Deny</button>
              </div>
            </div>
          ))}
        </Pane>
        <Pane title="Findings">
          {!findings?.length && <div className="empty">No findings. That is not the same as safe.</div>}
          {findings?.map((f) => (
            <div key={f.id} className="card click" onClick={() => go({ tool: 'access', findingId: f.id })}>
              <div><Verdict v={f.status} /> {f.title}</div>
              <div className="muted small">{f.proof}</div>
            </div>
          ))}
        </Pane>
        <Pane title="Agent activity" className="grow">
          {!log?.length && <div className="empty">No agent has acted yet.</div>}
          {log?.map((l) => (
            <div key={l.id} className={`logline ${l.outcome}`} onClick={() => go({ tool: l.tool === 'findings' ? 'access' : l.tool === 'scope' ? 'settings' : l.tool })}>
              <span className="muted">{time(l.ts)}</span> <Author author={l.author} /> <span className="mono">{l.action}</span>
              {l.outcome !== 'ok' && <span className="outcome"> {l.outcome.replace('_', ' ')}</span>}
              <div className="muted small">{l.reason}{l.detail ? ` \u2192 ${l.detail}` : ''}</div>
            </div>
          ))}
        </Pane>
      </div>
    </div>
  );
}
