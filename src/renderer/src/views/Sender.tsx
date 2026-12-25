import { useEffect, useRef, useState } from 'react';
import { act, isAgent, useLive } from '../api';
import type { ViewProps } from '../App';
import { Author, HttpText, Pane } from './shared';

const BLANK = 'GET / HTTP/1.1\nHost: example.com\nUser-Agent: balrog\nAccept: */*\nConnection: close\n\n';

/** A tab nobody named is called after its request line, so ten of them can be told apart. */
const tabName = (t: any): string => {
  if (t.title && !/^(new )?request$/i.test(t.title)) return t.title;
  const [method, path = '/'] = String(t.raw ?? '').split('\n')[0].trim().split(' ');
  const short = path.split('?')[0];
  return method ? `${method} ${short.length > 26 ? `\u2026${short.slice(-24)}` : short}` : t.title;
};

export function SenderView({ nav }: ViewProps) {
  const [tabs] = useLive<any[]>(() => act('sender.tabs'), ['sender']);
  const [active, setActive] = useState<number | null>(nav.tabId ?? null);
  useEffect(() => { if (nav.tabId) setActive(nav.tabId); }, [nav.tabId]);
  useEffect(() => { if (tabs?.length && !tabs.some((t) => t.id === active)) setActive(tabs[tabs.length - 1].id); }, [tabs, active]);
  const tab = tabs?.find((t) => t.id === active);

  const add = async () => {
    const t = await act('sender.createTab', { title: 'New request', target: { scheme: 'https', host: 'example.com', port: 443 }, raw: BLANK });
    setActive(t.id);
  };

  return (
    <div className="stack">
      <div className="subtabs">
        {tabs?.map((t) => (
          <button key={t.id} className={t.id === active ? 'subtab active' : 'subtab'} onClick={() => setActive(t.id)} title={`tab ${t.id}`}>
            {isAgent(t.author) && <span className="spark" title={`Opened by ${t.author.slice(6)}`} />}
            {t.group ? `${t.group} / ` : ''}{tabName(t)}
            <span className="x" onClick={(e) => { e.stopPropagation(); act('sender.closeTab', { id: t.id }).catch(() => {}); }}>x</span>
          </button>
        ))}
        <button className="subtab add" onClick={add}>+</button>
      </div>
      {tab ? <Editor key={tab.id} tab={tab} /> : <div className="empty">Open a tab, or send a request here from Traffic.</div>}
    </div>
  );
}

function Editor({ tab }: { tab: any }) {
  const [raw, setRaw] = useState<string>(tab.raw);
  const [target, setTarget] = useState(tab.target);
  const [opts, setOpts] = useState({ fixLineEndings: true, updateContentLength: true });
  const [sending, setSending] = useState(false);
  const dirty = useRef(false);
  // Someone else (an agent, or an undo) changed the tab: show their version unless the tester is mid-edit.
  useEffect(() => { if (!dirty.current) { setRaw(tab.raw); setTarget(tab.target); } }, [tab.raw, tab.target]);
  const [resp] = useLive<any>(() => (tab.lastRequestId ? act('traffic.get', { id: tab.lastRequestId, maxBody: 500_000 }) : Promise.resolve(null)), ['traffic'], [tab.lastRequestId]);

  const save = async () => {
    if (!dirty.current) return;
    dirty.current = false;
    await act('sender.updateTab', { id: tab.id, raw, target });
  };
  const send = async () => {
    setSending(true);
    try { await save(); await act('sender.send', { tabId: tab.id, ...opts }); } catch { /* shown as a toast */ } finally { setSending(false); }
  };
  const unpin = (pin: string) => act('sender.setPins', { id: tab.id, pins: tab.pins.filter((p: string) => p !== pin) }).catch(() => {});
  const setT = (patch: any) => { dirty.current = true; setTarget({ ...target, ...patch }); };

  return (
    <div className="stack grow">
      <div className="toolbar">
        <select value={target.scheme} onChange={(e) => setT({ scheme: e.target.value, port: e.target.value === 'https' ? 443 : 80 })}><option>https</option><option>http</option></select>
        <input className="grow mono" value={target.host} onChange={(e) => setT({ host: e.target.value })} onBlur={save} placeholder="host" />
        <input className="mono port" type="number" value={target.port} onChange={(e) => setT({ port: Number(e.target.value) })} onBlur={save} />
        <label className="check" title="Turn off to send bare line feeds exactly as typed"><input type="checkbox" checked={opts.fixLineEndings} onChange={(e) => setOpts({ ...opts, fixLineEndings: e.target.checked })} />Fix line endings</label>
        <label className="check" title="Turn off to send a wrong or missing Content-Length"><input type="checkbox" checked={opts.updateContentLength} onChange={(e) => setOpts({ ...opts, updateContentLength: e.target.checked })} />Update Content-Length</label>
        <button className="btn primary" disabled={sending} onClick={send} title="Ctrl+Enter. A sent request cannot be undone.">{sending ? 'Sending...' : 'Send'}</button>
      </div>
      {(tab.pins.length > 0 || tab.changed.length > 0) && (
        <div className="pins">
          {tab.changed.length > 0 && <span className="muted small">Agent changed:</span>}
          {tab.changed.map((c: string) => <span key={c} className="chip agent" title="The last agent edit changed this field">{c}</span>)}
          {tab.pins.length > 0 && <span className="muted small">Pinned by you:</span>}
          {tab.pins.map((p: string) => (
            <span key={p} className="chip pin" title="The agent cannot change this value. Click to unpin." onClick={() => unpin(p)}>{p} = {String(tab.pinned[p] ?? '').slice(0, 40)} x</span>
          ))}
        </div>
      )}
      <div className="split grow">
        <Pane className="grow" title={<>Request <Author author={tab.author} /></>}>
          <textarea className="mono editor" spellCheck={false} value={raw}
            onChange={(e) => { dirty.current = true; setRaw(e.target.value); }} onBlur={save}
            onKeyDown={(e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); void send(); } }} />
        </Pane>
        <Pane className="grow" title={resp ? <>Response <span className="muted small">request {resp.id}, {resp.durationMs} ms, {resp.respLength} bytes</span></> : 'Response'}>
          <HttpText text={resp?.response ?? ''} empty={resp?.error ?? 'Not sent yet'} />
        </Pane>
      </div>
    </div>
  );
}
