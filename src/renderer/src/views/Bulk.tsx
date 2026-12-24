import { useEffect, useRef, useState } from 'react';
import { act, isAgent, toast, useLive } from '../api';
import type { ViewProps } from '../App';
import { Author, Pane, Status } from './shared';

const MARK = '\u00a7';
const TYPES: [string, string][] = [
  ['sniper', 'Sniper: one position at a time'], ['battering-ram', 'Battering ram: same payload everywhere'],
  ['pitchfork', 'Pitchfork: lists in step'], ['cluster-bomb', 'Cluster bomb: every combination'],
];
const BLANK = `GET /item?id=${MARK}1${MARK} HTTP/1.1\nHost: example.com\nConnection: close\n\n`;

export function BulkView({ nav, go }: ViewProps) {
  const [attacks] = useLive<any[]>(() => act('bulk.list'), ['bulk']);
  const [active, setActive] = useState<number | null>(nav.tabId ?? null);
  useEffect(() => { if (nav.tabId) setActive(nav.tabId); }, [nav.tabId]);
  useEffect(() => { if (attacks?.length && !attacks.some((a) => a.id === active)) setActive(attacks[attacks.length - 1].id); }, [attacks, active]);
  const attack = attacks?.find((a) => a.id === active);
  const add = async () => {
    const a = await act('bulk.save', { title: 'New attack', target: { scheme: 'https', host: 'example.com', port: 443 }, raw: BLANK, payloadSets: [[]] });
    setActive(a.id);
  };
  return (
    <div className="stack">
      <div className="subtabs">
        {attacks?.map((a) => (
          <button key={a.id} className={a.id === active ? 'subtab active' : 'subtab'} onClick={() => setActive(a.id)}>
            {isAgent(a.author) && <span className="spark" title={`Drafted by ${a.author.slice(6)}`} />}
            {a.title}{a.status === 'running' ? ` (${a.done}/${a.total})` : ''}
            <span className="x" onClick={(e) => { e.stopPropagation(); act('bulk.remove', { id: a.id }).catch(() => {}); }}>x</span>
          </button>
        ))}
        <button className="subtab add" onClick={add}>+</button>
      </div>
      {attack ? <Attack key={attack.id} attack={attack} go={go} /> : <div className="empty">Open an attack, or send a request here from Traffic.</div>}
    </div>
  );
}

function Attack({ attack, go }: { attack: any; go: ViewProps['go'] }) {
  const [raw, setRaw] = useState<string>(attack.raw);
  const [target, setTarget] = useState(attack.target);
  const [type, setType] = useState<string>(attack.type);
  const [sets, setSets] = useState<string[]>(attack.payloadSets.map((s: string[]) => s.join('\n')));
  const [rate, setRate] = useState<number>(attack.ratePerSec);
  const [match, setMatch] = useState<string>(attack.match.join('\n'));
  const [title, setTitle] = useState<string>(attack.title);
  const [view, setView] = useState<'groups' | 'rows'>('groups');
  const editor = useRef<HTMLTextAreaElement>(null);
  const [results] = useLive<any>(() => act('bulk.results', { id: attack.id }), ['bulk'], [attack.id]);
  const running = attack.status === 'running';
  const positions = (raw.match(new RegExp(`${MARK}[^${MARK}]*${MARK}`, 'g')) ?? []).map((m) => m.slice(1, -1));
  const lists = type === 'sniper' || type === 'battering-ram' ? 1 : Math.max(1, positions.length);
  const lines = (t: string) => t.split('\n').filter((l) => l.length);

  const save = () => act('bulk.save', {
    id: attack.id, title, target, raw, type, ratePerSec: rate, match: lines(match),
    payloadSets: Array.from({ length: lists }, (_, i) => lines(sets[i] ?? '')),
  });
  const mark = () => {
    const el = editor.current!;
    const { selectionStart: a, selectionEnd: b } = el;
    if (a === b) { toast('Select the value to replace first.'); return; }
    setRaw(raw.slice(0, a) + MARK + raw.slice(a, b) + MARK + raw.slice(b));
  };
  const run = async () => {
    try {
      await save();
      const p = await act('bulk.preview', { id: attack.id });
      if (p.total > 200 && !window.confirm(`This sends ${p.total} requests to ${target.host} at ${rate} per second. Sent requests cannot be undone. Start?`)) return;
      setView('groups');
      await act('bulk.run', { id: attack.id });
    } catch { /* toasted */ }
  };
  const numbers = (i: number) => {
    const next = [...sets];
    next[i] = Array.from({ length: 100 }, (_, n) => String(n)).join('\n');
    setSets(next);
  };

  return (
    <div className="stack grow">
      <div className="toolbar">
        <input value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => save().catch(() => {})} disabled={running} />
        <select value={target.scheme} disabled={running} onChange={(e) => setTarget({ ...target, scheme: e.target.value, port: e.target.value === 'https' ? 443 : 80 })}><option>https</option><option>http</option></select>
        <input className="grow mono" value={target.host} disabled={running} onChange={(e) => setTarget({ ...target, host: e.target.value })} />
        <input className="mono port" type="number" value={target.port} disabled={running} onChange={(e) => setTarget({ ...target, port: Number(e.target.value) })} />
        <Author author={attack.author} />
        {running
          ? <><span className="muted small">{attack.done} of {attack.total}</span><button className="btn danger" onClick={() => act('bulk.stop', { id: attack.id }).catch(() => {})}>Stop</button></>
          : <button className="btn primary" onClick={run} title="A sent request cannot be undone">Start attack</button>}
      </div>
      <div className="split grow">
        <div className="stack bulk-config">
          <Pane className="grow" title={`Request (${positions.length} position${positions.length === 1 ? '' : 's'})`}
            actions={<>
              <button className="btn small" disabled={running} onClick={mark} title="Wrap the selected text in payload marks">Mark selection</button>
              <button className="btn small ghost" disabled={running} onClick={() => setRaw(raw.split(MARK).join(''))}>Clear marks</button>
            </>}>
            <textarea ref={editor} className="mono editor" spellCheck={false} disabled={running} value={raw} onChange={(e) => setRaw(e.target.value)} onBlur={() => save().catch(() => {})} />
          </Pane>
          <div className="row">
            <label className="grow">Attack type<select value={type} disabled={running} onChange={(e) => setType(e.target.value)}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
            <label>Requests per second<input type="number" step="1" min="0.1" value={rate} disabled={running} onChange={(e) => setRate(Number(e.target.value))} /></label>
          </div>
          <div className="split payloads">
            {Array.from({ length: lists }, (_, i) => (
              <label key={i} className="grow">
                <span>{lists === 1 ? 'Payloads' : `Position ${i + 1}: ${positions[i] ?? ''}`} ({lines(sets[i] ?? '').length}) <a className="ref" onClick={() => numbers(i)}>0 to 99</a></span>
                <textarea className="mono" rows={6} spellCheck={false} disabled={running} value={sets[i] ?? ''} placeholder="One payload per line"
                  onChange={(e) => { const next = [...sets]; next[i] = e.target.value; setSets(next); }} onBlur={() => save().catch(() => {})} />
              </label>
            ))}
            <label className="grow">
              <span>Match rules: regular expressions counted in each response</span>
              <textarea className="mono" rows={6} spellCheck={false} disabled={running} value={match} placeholder={'welcome\nerror|exception'} onChange={(e) => setMatch(e.target.value)} onBlur={() => save().catch(() => {})} />
            </label>
          </div>
        </div>
        <Pane className="grow" title={<>Results <span className="muted small">{attack.status === 'draft' ? 'not run yet' : `${attack.done} of ${attack.total}, ${attack.status}`}</span></>}
          actions={<div className="segmented">
            <button className={view === 'groups' ? 'on' : ''} onClick={() => setView('groups')} title="Responses that look alike, rarest first">Grouped</button>
            <button className={view === 'rows' ? 'on' : ''} onClick={() => setView('rows')}>Every request</button>
          </div>}>
          {!results?.rows.length && <div className="empty">Mark a position, add payloads and start. Scope and the task limits apply to agents; this attack runs at the rate set here.</div>}
          {view === 'groups' && !!results?.rows.length && (
            <table className="grid">
              <thead><tr><th>Count</th><th>Status</th><th>Length</th>{attack.match.map((m: string) => <th key={m} className="mono">{m}</th>)}<th>Example payloads</th></tr></thead>
              <tbody>
                {results.groups.map((g: any, i: number) => (
                  <tr key={i} className={`click ${g.count === 1 || i === 0 && results.groups.length > 1 ? 'odd-one' : ''}`} onClick={() => { const r = results.rows.find((x: any) => x.idx === g.firstIdx); if (r?.requestId) go({ tool: 'traffic', requestId: r.requestId }); }}>
                    <td>{g.count}</td><td><Status code={g.status} /></td><td>{g.length}</td>
                    {g.matches.map((n: number, j: number) => <td key={j}>{n}</td>)}
                    <td className="mono wrap">{g.examples.join('   ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {view === 'rows' && !!results?.rows.length && (
            <table className="grid">
              <thead><tr><th>#</th><th>Payload</th><th>Status</th><th>Length</th><th>ms</th>{attack.match.map((m: string) => <th key={m} className="mono">{m}</th>)}</tr></thead>
              <tbody>
                {results.rows.map((r: any) => (
                  <tr key={r.idx} className="click" onClick={() => r.requestId && go({ tool: 'traffic', requestId: r.requestId })}>
                    <td className="muted">{r.idx + 1}</td><td className="mono path">{r.payloads.join(' / ')}</td><td><Status code={r.status} error={r.error} /></td>
                    <td>{r.length}</td><td className="muted">{r.ms}</td>{r.matches.map((n: number, j: number) => <td key={j}>{n || ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Pane>
      </div>
    </div>
  );
}
