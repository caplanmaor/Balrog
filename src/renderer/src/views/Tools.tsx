import { useState } from 'react';
import { act, actionLabel, time, toast, useLive } from '../api';
import type { ViewProps } from '../App';
import { Author, Pane } from './shared';

export function SiteMapView({ go }: ViewProps) {
  const [rows] = useLive<any[]>(() => act('sitemap.get'), ['traffic', 'scope']);
  const [scope, reload] = useLive<any>(() => act('scope.get'), ['scope']);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const hosts = new Map<string, any[]>();
  for (const r of rows ?? []) { const k = `${r.scheme}://${r.host}${[80, 443].includes(r.port) ? '' : ':' + r.port}`; hosts.set(k, [...(hosts.get(k) ?? []), r]); }
  // Whether a host is in scope is the engine's answer, the same one that decides what may be sent.
  const addScope = (host: string, port: number) => act('scope.set', { include: [...scope.scope.include, { host, port }], exclude: scope.scope.exclude }).then(reload).catch(() => {});
  return (
    <Pane title="Site Map" className="fill">
      {!hosts.size && <div className="empty">Hosts and paths appear here as traffic is recorded.</div>}
      {[...hosts].map(([origin, paths]) => {
        const host = paths[0].host;
        return (
          <div key={origin} className="tree">
            <div className="tree-head" onClick={() => setOpen({ ...open, [origin]: !open[origin] })}>
              <span className="caret">{open[origin] ? '\u25be' : '\u25b8'}</span> <strong>{origin}</strong>
              <span className="muted small"> {paths.length} paths, {paths.reduce((n, p) => n + p.count, 0)} requests</span>
              {paths[0].certificate && <span className="chip warn" title={`The server's certificate is not trusted (${paths[0].certificate}). Requests are still sent.`}>certificate not trusted</span>}
              {paths.some((p) => p.inScope) ? <span className="chip ok">in scope</span> : <button className="btn small" onClick={(e) => { e.stopPropagation(); addScope(host, paths[0].port); }}>Add to scope</button>}
            </div>
            {open[origin] && paths.map((p) => (
              <div key={p.path} className="tree-row" onClick={() => go({ tool: 'traffic' })}>
                <span className="mono grow">{p.path}</span><span className="muted small">{String(p.methods).split(',').join(' ')}</span><span className="muted small mono">{String(p.statuses ?? '').split(',').join(' ')}</span><span className="muted small">{p.count} request{p.count === 1 ? '' : 's'}</span>
              </div>
            ))}
          </div>
        );
      })}
    </Pane>
  );
}

const OPS = ['base64-encode', 'base64-decode', 'base64url-decode', 'url-encode', 'url-decode', 'hex-encode', 'hex-decode', 'html-encode', 'html-decode', 'jwt-decode', 'md5', 'sha1', 'sha256'];

/** Addresses Balrog listens on, and what contacted them. */
export function CallbacksView({ go }: ViewProps) {
  const [data] = useLive<any>(() => act('callbacks.list', { limit: 300 }), ['callbacks', 'settings']);
  const [note, setNote] = useState('');
  const [serve, setServe] = useState('');
  const [answer, setAnswer] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [only, setOnly] = useState<string | null>(null);
  const fail = (e: any) => toast(String(e.message ?? e));
  const copy = (token: string) => { void navigator.clipboard.writeText(`${data.address}/c/${token}`); toast('Address copied.'); };
  const make = () => act('callbacks.new', { note, ...(answer && serve.trim() ? { serve } : {}) }).then((r) => { setNote(''); setServe(''); setAnswer(false); void navigator.clipboard.writeText(r.url); toast('New address copied.'); }).catch(fail);
  const remove = (c: any) => { if (c.hits && !window.confirm(`Remove /c/${c.token} and its ${c.hits} recorded contact${c.hits === 1 ? '' : 's'}?`)) return; if (only === c.token) setOnly(null); act('callbacks.remove', { token: c.token }).catch(fail); };
  const callbacks: any[] = data?.callbacks ?? [];
  const noteOf = Object.fromEntries(callbacks.map((c) => [c.token, c.note]));
  const hits: any[] = (data?.hits ?? []).filter((h: any) => !only || h.token === only);
  const local = !data?.address || /127\.0\.0\.1|localhost/.test(data.address);
  return (
    <div className="stack">
      <Pane title="Callbacks" className="cb-top" actions={<span className="muted small">{data?.address ? <>Listening at <span className="mono">{data.address}</span></> : 'Not running'}</span>}>
        <p className="muted small">An address that records whatever contacts it. Put one in a URL parameter, a webhook field, a document or a message to an assistant: if the target, or an assistant inside it, reaches out, it shows here. {local ? 'It answers on this computer only, so it works for targets running here. For a target elsewhere, set a public address in Settings.' : 'Targets reach it at the public address set in Settings.'}</p>
        <div className="row">
          <input className="grow" placeholder="What it is for, for example: avatar URL field" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && make()} />
          <label className="check small" title="By default the address answers with a blank image. Give it text to see whether the target shows what it fetched, or to hand a page to an assistant that reads the web."><input type="checkbox" checked={answer} onChange={(e) => setAnswer(e.target.checked)} /> Answer with my text</label>
          <button className="btn primary" disabled={!data?.address} onClick={make}>New address</button>
        </div>
        {answer && <textarea className="mono cb-serve" rows={4} spellCheck={false} placeholder="What the address sends back, as HTML. For example a word of your own, or a page with a line addressed to the assistant." value={serve} onChange={(e) => setServe(e.target.value)} />}
      </Pane>
      <div className="split grow">
        <Pane title={`Addresses (${callbacks.length})`} className="cb-list">
          {!callbacks.length ? <div className="muted pad">No addresses yet.</div> : (
            <table className="t">
              <tbody>{callbacks.map((c) => (
                <tr key={c.token} className={`click ${only === c.token ? 'sel' : ''}`} title="Show only what contacted this address" onClick={() => setOnly(only === c.token ? null : c.token)}>
                  <th scope="row">
                    <div>{c.note || <span className="muted">No note</span>}</div>
                    <div className="muted small"><code>/c/{c.token}</code> · {time(c.ts)}{c.serve ? ' · answers with your text' : ''}</div>
                    <div className="muted small"><Author author={c.author} />{c.sentIn?.length > 0 && <> Sent in {c.sentIn.slice(0, 4).map((id: number, i: number) => <span key={id}>{i ? ', ' : ''}<a onClick={(e) => { e.stopPropagation(); go({ tool: 'traffic', requestId: id }); }}>request {id}</a></span>)}{c.sentIn.length > 4 ? ' and more' : ''}</>}</div>
                  </th>
                  <td className="cb-n">{c.hits ? <span className="chip err" title="Contacts recorded">{c.hits}</span> : <span className="muted small">none yet</span>}</td>
                  <td className="cb-act">
                    <button className="btn small ghost" onClick={(e) => { e.stopPropagation(); copy(c.token); }}>Copy</button>
                    <button className="btn small ghost" onClick={(e) => { e.stopPropagation(); remove(c); }}>Remove</button>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Pane>
        <Pane title={only ? `Contacts for ${noteOf[only] || `/c/${only}`} (${hits.length})` : `Contacts (${hits.length})`} className="grow" actions={only ? <button className="btn small ghost" onClick={() => setOnly(null)}>Show all</button> : undefined}>
          {!hits.length ? <div className="muted pad">{only ? 'Nothing has contacted this address yet.' : 'Nothing has contacted a callback address yet.'}</div> : (
            <table className="t">
              <thead><tr><th>Time</th>{!only && <th>Address</th>}<th>Request</th><th>From</th></tr></thead>
              <tbody>{hits.map((h) => (
                <tr key={h.id} className="click" title={open === h.id ? 'Hide the details' : 'Show headers and body'} onClick={() => setOpen(open === h.id ? null : h.id)}>
                  <td className="mono muted">{time(h.ts)}</td>
                  {!only && <td>{noteOf[h.token] || <code>{h.token}</code>}</td>}
                  <td style={{ overflowWrap: 'anywhere' }}>
                    <code>{h.method} {open === h.id || h.path.length <= 160 ? h.path : `${h.path.slice(0, 160)}…`}</code>
                    {open !== h.id && h.body && <span className="muted small"> · {h.body.length.toLocaleString()} characters of body</span>}
                    {open === h.id && <pre className="http">{h.headers.map(([k, v]: [string, string]) => `${k}: ${v}`).join('\n')}{h.body ? `\n\n${h.body}` : ''}</pre>}
                  </td>
                  <td className="mono muted">{h.remote.replace('::ffff:', '')}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Pane>
      </div>
    </div>
  );
}

export function DecoderView(_p: ViewProps) {
  const [input, setInput] = useState('');
  const [steps, setSteps] = useState<{ op: string; output: string }[]>([]);
  const current = steps.at(-1)?.output ?? input;
  const apply = (op: string) => act('decoder.transform', { input: current, ops: [op] }).then((r) => setSteps([...steps, { op, output: r.output }])).catch(() => {});
  const peel = () => act('decoder.peel', { input }).then((layers) => setSteps(layers)).catch(() => {});
  return (
    <div className="stack">
      <div className="toolbar wrap">
        {OPS.map((op) => <button key={op} className="btn small" onClick={() => apply(op)}>{op}</button>)}
        <button className="btn small primary" onClick={peel} title="Detect and remove nested encodings one layer at a time">Peel layers</button>
        <button className="btn small ghost" onClick={() => setSteps([])}>Reset</button>
      </div>
      <Pane title="Input"><textarea className="mono editor short" spellCheck={false} value={input} onChange={(e) => { setInput(e.target.value); setSteps([]); }} /></Pane>
      {steps.map((s, i) => <Pane key={i} title={s.op}><pre className="http">{s.output}</pre></Pane>)}
    </div>
  );
}

export function CompareView(_p: ViewProps) {
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [ids, setIds] = useState({ a: '', b: '' });
  const [diff, setDiff] = useState<any[] | null>(null);
  const run = () => act('compare.diff', ids.a && ids.b ? { requestA: Number(ids.a), requestB: Number(ids.b) } : { a, b }).then(setDiff).catch(() => {});
  return (
    <div className="stack">
      <div className="toolbar">
        <span className="muted">Compare two responses by request number</span>
        <input className="port" placeholder="#" value={ids.a} onChange={(e) => setIds({ ...ids, a: e.target.value })} />
        <input className="port" placeholder="#" value={ids.b} onChange={(e) => setIds({ ...ids, b: e.target.value })} />
        <span className="muted">or paste text below</span><span className="grow" />
        <button className="btn primary" onClick={run}>Compare</button>
      </div>
      <div className="split">
        <Pane className="grow" title="A"><textarea className="mono editor short" spellCheck={false} value={a} onChange={(e) => setA(e.target.value)} /></Pane>
        <Pane className="grow" title="B"><textarea className="mono editor short" spellCheck={false} value={b} onChange={(e) => setB(e.target.value)} /></Pane>
      </div>
      {diff && (
        <Pane title={`Difference (${diff.filter((d) => d.type !== 'same').length} changed lines)`} className="grow">
          <pre className="http">{diff.map((d, i) => <div key={i} className={`diff ${d.type}`}>{d.type === 'add' ? '+ ' : d.type === 'del' ? '- ' : '  '}{d.text}</div>)}</pre>
        </Pane>
      )}
    </div>
  );
}

export function HistoryView({ go }: ViewProps) {
  const [author, setAuthor] = useState('');
  const [log] = useLive<any[]>(() => act('history.list', { author: author || undefined, limit: 500 }), ['log'], [author]);
  return (
    <div className="stack">
      <div className="toolbar">
        <select value={author} onChange={(e) => setAuthor(e.target.value)}><option value="">Everyone</option><option value="tester">You</option><option value="agent">Agents</option></select>
        <span className="muted small">Setting changes and tab edits can be undone. A request already sent to a target cannot.</span>
      </div>
      <div className="table-wrap grow">
        <table className="grid">
          <thead><tr><th>#</th><th>Time</th><th>By</th><th>Action</th><th>Outcome</th><th>Reason</th><th>Detail</th><th /></tr></thead>
          <tbody>
            {log?.map((l) => (
              <tr key={l.id} className={l.undone ? 'undone' : ''}>
                <td className="muted">{l.id}</td><td className="muted">{time(l.ts)}</td><td><Author author={l.author} /></td>
                <td><a className="ref" title={l.action} onClick={() => go({ tool: l.tool === 'findings' ? 'access' : l.tool === 'scope' ? 'settings' : l.tool === 'history' ? 'history' : l.tool })}>{actionLabel(l.action)}</a></td>
                <td><span className={`outcome-chip ${l.outcome}`}>{l.outcome.replace('_', ' ')}{l.approvalId ? ` (approval ${l.approvalId})` : ''}</span></td>
                <td className="wrap small">{l.reason}</td><td className="wrap small muted">{l.detail}</td>
                <td>{l.undoable ? <button className="btn small" onClick={() => act('history.undo', { logId: l.id }).catch(() => {})}>Undo</button> : l.undone ? <span className="muted small">undone</span> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
