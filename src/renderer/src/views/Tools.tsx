import { useState } from 'react';
import { act, actionLabel, time, useLive } from '../api';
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
