import { useEffect, useState } from 'react';
import { act, hostOf, time, useLive } from '../api';
import type { ViewProps } from '../App';
import { Author, HttpText, Pane, Status } from './shared';

export function TrafficView({ nav, go }: ViewProps) {
  const [search, setSearch] = useState('');
  const [author, setAuthor] = useState('');
  const [source, setSource] = useState('');
  const [scoped, setScoped] = useState(false);
  const [selected, setSelected] = useState<number | null>(nav.requestId ?? null);
  const [raw, setRaw] = useState(false);
  const [showRules, setShowRules] = useState(false);
  useEffect(() => { if (nav.requestId) setSelected(nav.requestId); }, [nav.requestId]);

  const [rows] = useLive<any[]>(() => act('traffic.list', { search: search || undefined, author: author || undefined, source: source || undefined, inScope: scoped || undefined, limit: scoped ? 2000 : 400 }), ['traffic', 'scope'], [search, author, source, scoped]);
  const [detail] = useLive<any>(() => (selected ? act('traffic.get', { id: selected }) : Promise.resolve(null)), ['traffic'], [selected]);
  const [intercept] = useLive<any>(() => act('intercept.get'), ['traffic', 'intercept']);

  const toSender = async () => {
    const tab = await act('sender.createTab', { fromRequestId: selected, title: `${detail.method} ${detail.path.split('?')[0].slice(0, 30)}` });
    go({ tool: 'sender', tabId: tab.id });
  };

  return (
    <div className="stack">
      <div className="toolbar">
        <input className="grow" placeholder="Search URLs, headers and bodies" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={author} onChange={(e) => setAuthor(e.target.value)} title="Who made the request">
          <option value="">Anyone</option><option value="tester">You</option><option value="agent">Agents</option>
        </select>
        <select value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">All tools</option><option value="proxy">Browser</option><option value="sender">Request Sender</option><option value="access">Access Tester</option>
        </select>
        <label className="check"><input type="checkbox" checked={scoped} onChange={(e) => setScoped(e.target.checked)} />In scope only</label>
        <button className={intercept?.enabled ? 'btn primary' : 'btn'} onClick={() => act('intercept.set', { enabled: !intercept?.enabled }).catch(() => {})}>
          Intercept {intercept?.enabled ? 'on' : 'off'}
        </button>
        <button className="btn" onClick={() => setShowRules(!showRules)}>Match and replace</button>
      </div>
      {showRules && <Rules />}
      {intercept?.queue.map((q: any) => <Held key={q.id} q={q} />)}
      <div className="split grow">
        <div className="table-wrap grow">
          <table className="grid">
            <thead><tr><th>#</th><th>Time</th><th>By</th><th>User</th><th>Method</th><th>Host</th><th>Path</th><th>Status</th><th>Size</th><th>ms</th></tr></thead>
            <tbody>
              {rows?.map((r) => (
                <tr key={r.id} className={r.id === selected ? 'sel' : ''} onClick={() => setSelected(r.id)}>
                  <td className="muted">{r.id}</td><td className="muted">{time(r.ts)}</td>
                  <td><Author author={r.author} reason={r.reason} /></td><td className="muted">{r.identity ?? ''}</td>
                  <td>{r.method}</td><td>{hostOf(r)}</td><td className="path" title={r.path}>{r.path}</td>
                  <td><Status code={r.status} error={r.error} /></td><td className="muted">{r.respLength ?? ''}</td><td className="muted">{r.durationMs ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows && !rows.length && <div className="empty">No traffic yet. Open a browser from Access Tester, or point any client at the proxy.</div>}
        </div>
        {detail && (
          <div className="detail">
            <div className="toolbar">
              <span className="mono grow ellipsis">{detail.method} {detail.url}</span>
              {detail.reason && <span className="muted small">Reason: {detail.reason}</span>}
              <button className="btn small" onClick={toSender}>Open in Request Sender</button>
              <button className="btn small" onClick={() => act('bulk.save', { fromRequestId: selected, title: `${detail.method} ${detail.path.split('?')[0].slice(0, 30)}` }).then((a) => go({ tool: 'bulk', tabId: a.id })).catch(() => {})}>Open in Bulk Sender</button>
              <button className="btn small ghost" onClick={() => setSelected(null)}>Close</button>
            </div>
            <div className="split grow">
              <Pane className="grow" title="Request"><HttpText text={detail.request} /></Pane>
              <Pane className="grow" title="Response" actions={detail.reply ? (
                <span className="seg" title="The reply as the user reads it, or the response as it was sent">
                  <button className={raw ? '' : 'on'} onClick={() => setRaw(false)}>Reply</button><button className={raw ? 'on' : ''} onClick={() => setRaw(true)}>As sent</button>
                </span>
              ) : undefined}>
                {detail.reply && !raw ? <pre className="http reply">{detail.reply}</pre> : <HttpText text={detail.response.split('\r\n\r\n--- The streamed reply, put together ---')[0]} empty={detail.error ?? 'No response yet'} />}
              </Pane>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Held({ q }: { q: any }) {
  const [raw, setRaw] = useState<string>(q.raw);
  const resolve = (decision: string) => act('intercept.resolve', { id: q.id, decision, raw: decision === 'forward' ? raw : undefined }).catch(() => {});
  return (
    <div className="held">
      <div className="toolbar">
        <strong>Held</strong><span className="mono grow ellipsis">{q.method} {q.url}</span>{q.identity && <span className="chip tester">{q.identity}</span>}
        <button className="btn primary small" onClick={() => resolve('forward')}>Forward</button>
        <button className="btn danger small" onClick={() => resolve('drop')}>Drop</button>
      </div>
      <textarea className="mono" rows={Math.min(12, raw.split('\n').length + 1)} value={raw} onChange={(e) => setRaw(e.target.value)} spellCheck={false} />
    </div>
  );
}

const RULE_TYPES = ['request-header', 'request-body', 'request-url', 'response-header', 'response-body'];

function Rules() {
  const [rules] = useLive<any[]>(() => act('rules.list'), ['traffic']);
  const [draft, setDraft] = useState({ on: 'request-header', match: '', replace: '' });
  return (
    <div className="held">
      <table className="grid">
        <thead><tr><th>On</th><th>Applies to</th><th>Match (regular expression)</th><th>Replace with</th><th>By</th><th /></tr></thead>
        <tbody>
          {rules?.map((r) => (
            <tr key={r.id}>
              <td><input type="checkbox" checked={r.enabled} onChange={() => act('rules.save', { ...r, enabled: !r.enabled }).catch(() => {})} /></td>
              <td>{r.on}</td><td className="mono">{r.match}</td><td className="mono">{r.replace}</td><td><Author author={r.author} /></td>
              <td><button className="btn small ghost" onClick={() => act('rules.remove', { id: r.id }).catch(() => {})}>Remove</button></td>
            </tr>
          ))}
          <tr>
            <td />
            <td><select value={draft.on} onChange={(e) => setDraft({ ...draft, on: e.target.value })}>{RULE_TYPES.map((t) => <option key={t}>{t}</option>)}</select></td>
            <td><input className="mono wide" value={draft.match} onChange={(e) => setDraft({ ...draft, match: e.target.value })} placeholder="^User-Agent: .*$" /></td>
            <td><input className="mono wide" value={draft.replace} onChange={(e) => setDraft({ ...draft, replace: e.target.value })} placeholder="User-Agent: test" /></td>
            <td /><td><button className="btn small" disabled={!draft.match} onClick={() => act('rules.save', draft).then(() => setDraft({ ...draft, match: '', replace: '' })).catch(() => {})}>Add</button></td>
          </tr>
        </tbody>
      </table>
      <div className="muted small pad">Rules an agent drafts arrive switched off. Changes can be undone in History.</div>
    </div>
  );
}
