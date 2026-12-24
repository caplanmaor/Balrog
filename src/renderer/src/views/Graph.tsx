import { useMemo, useState } from 'react';
import { act, app, time, useLive, type Nav } from '../api';
import { Author, Status, Verdict } from './shared';

interface LeadView {
  id: number; parentId: number | null; kind: 'area' | 'lead' | 'group'; title: string; note: string; author: string; stopReason: string | null;
  placedByTester: boolean; pos: number; status: string; requests: number; actions: number; confirmed: number; needsReview: number; lastTs: number;
}
interface TreeNode {
  key: string;
  lead: LeadView | null;          // null for the root and for groups the app made to keep a node to five branches
  title: string;
  children: TreeNode[];
  // Rolled up over everything beneath, so a closed group still shows what it holds.
  leads: number; confirmed: number; review: number; active: number; requests: number;
}

const MAX_BRANCHES = 5;
const BUCKETS: [string, (s: string) => boolean][] = [
  ['Hits', (s) => s === 'confirmed' || s === 'needs_review'],
  ['Being tested', (s) => s === 'active'],
  ['Tested', (s) => s === 'tested' || s === 'prepared'],
  ['Not tested yet', (s) => s === 'idea'],
  ['Stopped', (s) => s === 'dead_end' || s === 'dropped'],
];

function rollup(n: TreeNode): TreeNode {
  n.children.forEach(rollup);
  const own = n.lead && n.lead.kind === 'lead' ? 1 : 0;
  n.leads = own + n.children.reduce((a, c) => a + c.leads, 0);
  n.confirmed = (n.lead?.confirmed ? 1 : 0) + n.children.reduce((a, c) => a + c.confirmed, 0);
  n.review = (n.lead?.status === 'needs_review' ? 1 : 0) + n.children.reduce((a, c) => a + c.review, 0);
  n.active = (n.lead?.status === 'active' ? 1 : 0) + n.children.reduce((a, c) => a + c.active, 0);
  n.requests = (n.lead?.requests ?? 0) + n.children.reduce((a, c) => a + c.requests, 0);
  return n;
}
const blank = (key: string, title: string, lead: LeadView | null, children: TreeNode[]): TreeNode => ({ key, lead, title, children, leads: 0, confirmed: 0, review: 0, active: 0, requests: 0 });

/** No node shows more than five branches. Past five, children are bundled by what happened to them. */
function limit(parentKey: string, children: TreeNode[]): TreeNode[] {
  if (children.length <= MAX_BRANCHES) return children;
  const groups: TreeNode[] = [];
  for (const [name, test] of BUCKETS) {
    const members = children.filter((c) => test(c.lead?.status ?? (c.confirmed || c.review ? 'confirmed' : c.active ? 'active' : c.requests ? 'tested' : 'idea')));
    if (!members.length) continue;
    const key = `${parentKey}/${name}`;
    groups.push(blank(key, name, null, chunk(key, members)));
  }
  return groups;
}
function chunk(parentKey: string, members: TreeNode[]): TreeNode[] {
  if (members.length <= MAX_BRANCHES) return members;
  const size = Math.ceil(members.length / MAX_BRANCHES);
  return Array.from({ length: Math.ceil(members.length / size) }, (_, i) => {
    const part = members.slice(i * size, (i + 1) * size);
    const key = `${parentKey}/${i}`;
    return blank(key, `${part[0].title.slice(0, 14)} \u2026 ${part[part.length - 1].title.slice(0, 14)}`, null, chunk(key, part));
  });
}

function buildTree(leads: LeadView[]): TreeNode {
  const kids = new Map<number | null, LeadView[]>();
  for (const l of leads) kids.set(l.parentId, [...(kids.get(l.parentId) ?? []), l]);
  const make = (l: LeadView): TreeNode => blank(`l${l.id}`, l.title, l, limit(`l${l.id}`, (kids.get(l.id) ?? []).map(make)));
  return rollup(blank('root', 'Project', null, limit('root', (kids.get(null) ?? []).map(make))));
}

const W = 190, H = 44, GAP_X = 46, GAP_Y = 12;
interface Placed { node: TreeNode; x: number; y: number; depth: number; parent: Placed | null }

export function ResearchGraph({ go, focus, onFocus }: { go: (n: Nav) => void; focus: number | null; onFocus: (id: number | null) => void }) {
  const [data] = useLive<{ leads: LeadView[]; links: { a: number; b: number; note: string }[] }>(() => act('leads.list'), ['leads', 'traffic', 'findings']);
  const [filter, setFilter] = useState<'all' | 'hits' | 'active'>('all');
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState('');

  const tree = useMemo(() => buildTree(data?.leads ?? []), [data]);
  const placed = useMemo(() => {
    const out: Placed[] = [];
    let row = 0;
    const visible = (n: TreeNode) => filter === 'all' || (filter === 'hits' ? n.confirmed + n.review > 0 : n.active > 0);
    // Groups with hits or work in progress open by themselves; finished ones stay closed.
    const isOpen = (n: TreeNode, depth: number) => toggled[n.key] ?? (depth < 1 || n.confirmed + n.review + n.active > 0 || (n.lead?.kind === 'area' && depth < 2));
    const walk = (node: TreeNode, depth: number, parent: Placed | null): Placed => {
      const me: Placed = { node, x: depth * (W + GAP_X), y: 0, depth, parent };
      const kids = isOpen(node, depth) ? node.children.filter(visible).map((c) => walk(c, depth + 1, me)) : [];
      me.y = kids.length ? (kids[0].y + kids[kids.length - 1].y) / 2 : row++ * (H + GAP_Y);
      out.push(me);
      return me;
    };
    walk(tree, 0, null);
    return out;
  }, [tree, filter, toggled]);

  const byLead = new Map(placed.filter((p) => p.node.lead).map((p) => [p.node.lead!.id, p]));
  const width = Math.max(...placed.map((p) => p.x)) + W + 24;
  const height = Math.max(...placed.map((p) => p.y)) + H + 24;
  const addLead = (parentId: number | null) => {
    if (!adding.trim()) return;
    act('leads.add', { title: adding.trim(), parentId, kind: parentId === null ? 'area' : 'lead' }).then(() => setAdding('')).catch(() => {});
  };

  return (
    <div className="graph">
      <div className="toolbar pad">
        <div className="segmented">
          {(['all', 'hits', 'active'] as const).map((f) => <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{f === 'all' ? 'All' : f === 'hits' ? 'Hits' : 'Active'}</button>)}
        </div>
        <span className="muted small grow">{tree.leads} leads, {tree.confirmed} confirmed, {tree.review} need review, {tree.requests} requests sent</span>
        <input placeholder="Add an area" value={adding} onChange={(e) => setAdding(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addLead(null)} />
        <button className="btn small" disabled={!adding.trim()} onClick={() => addLead(null)}>Add</button>
      </div>
      <div className="graph-canvas">
        <svg width={width} height={height}>
          <g transform="translate(12,12)">
            {placed.filter((p) => p.parent).map((p) => {
              const a = p.parent!;
              const lit = p.node.confirmed > 0;
              const x1 = a.x + W, y1 = a.y + H / 2, x2 = p.x, y2 = p.y + H / 2, mid = (x1 + x2) / 2;
              return <path key={p.node.key} className={lit ? 'edge lit' : 'edge'} d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} />;
            })}
            {(data?.links ?? []).map((l, i) => {
              const a = byLead.get(l.a), b = byLead.get(l.b);
              if (!a || !b) return null;
              const x = Math.max(a.x, b.x) + W + 14;
              return <path key={i} className="edge link" d={`M${a.x + W},${a.y + H / 2} C${x},${a.y + H / 2} ${x},${b.y + H / 2} ${b.x + W},${b.y + H / 2}`}><title>{l.note || 'These leads combine into one attack'}</title></path>;
            })}
            {placed.map((p) => {
              const n = p.node, l = n.lead;
              const status = l?.status ?? (n.confirmed ? 'confirmed' : n.active ? 'active' : 'group');
              const hasKids = n.children.length > 0;
              const cls = ['node', l ? l.kind : 'synthetic', status, n.confirmed > 0 ? 'lit' : '', l && l.id === focus ? 'focus' : ''].join(' ');
              const sub = l && l.kind === 'lead' && !hasKids
                ? `${STATUS[l.status] ?? l.status}${l.requests ? `, ${l.requests} sent` : ''}`
                : `${n.leads} lead${n.leads === 1 ? '' : 's'}${n.confirmed ? `, ${n.confirmed} confirmed` : ''}${n.review ? `, ${n.review} to review` : ''}${n.active ? `, ${n.active} testing` : ''}`;
              return (
                <g key={n.key} className={cls} transform={`translate(${p.x},${p.y})`}
                  onClick={() => { if (l) onFocus(l.id === focus ? null : l.id); else setToggled({ ...toggled, [n.key]: !(toggled[n.key] ?? true) }); }}>
                  <title>{n.title}{l?.note ? `\n${l.note}` : ''}</title>
                  <rect width={W} height={H} rx={7} />
                  <text className="title" x={10} y={18}>{n.title.length > 26 ? n.title.slice(0, 25) + '\u2026' : n.title}</text>
                  <text className="sub" x={10} y={34}>{sub}</text>
                  {hasKids && (
                    <g className="toggle" onClick={(e) => { e.stopPropagation(); const open = placed.some((q) => q.parent === p); setToggled({ ...toggled, [n.key]: !open }); }}>
                      <circle cx={W} cy={H / 2} r={8} /><text x={W} y={H / 2 + 4} textAnchor="middle">{placed.some((q) => q.parent === p) ? '\u2212' : '+'}</text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
        {focus !== null && <LeadPanel id={focus} close={() => onFocus(null)} go={go} />}
      </div>
    </div>
  );
}

const STATUS: Record<string, string> = {
  confirmed: 'Confirmed', needs_review: 'Needs review', active: 'Testing now', tested: 'Tested, nothing found', prepared: 'Prepared, not sent',
  idea: 'Not tested', dead_end: 'Dead end', dropped: 'Dropped untested',
};

/** Opens over the graph, so the chat stays visible. */
function LeadPanel({ id, close, go }: { id: number; close: () => void; go: (n: Nav) => void }) {
  const [d] = useLive<any>(() => act('leads.detail', { id }), ['leads', 'traffic', 'findings', 'log'], [id]);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'' | 'child' | 'stop' | 'rename'>('');
  if (!d) return null;
  const l = d.lead as LeadView;
  const submit = () => {
    const t = text.trim();
    if (!t) return;
    const done = () => { setText(''); setMode(''); };
    if (mode === 'child') act('leads.add', { title: t, parentId: l.id }).then(done).catch(() => {});
    if (mode === 'stop') act('leads.stop', { id: l.id, why: t }).then(done).catch(() => {});
    if (mode === 'rename') act('leads.update', { id: l.id, title: t }).then(done).catch(() => {});
  };
  return (
    <div className="lead-panel">
      <div className="toolbar">
        <strong className="grow ellipsis">{l.title}</strong>
        <button className="btn small ghost" onClick={close}>Close</button>
      </div>
      <div><span className={`lead-status ${l.status}`}>{STATUS[l.status] ?? l.status}</span> <Author author={l.author} /> <span className="muted small">lead {l.id}</span></div>
      {l.note && <div className="note">{l.note}</div>}
      {l.stopReason !== null && <div className="warn-text"><strong>Why work stopped.</strong> {l.stopReason}</div>}
      {(l.status === 'tested' || l.status === 'dead_end') && <div className="muted small">Nothing was found here. That is not the same as safe.</div>}
      {(l.status === 'idea' || l.status === 'dropped') && <div className="muted small">No request has been sent for this lead.</div>}
      <div className="row">
        <button className="btn small primary" onClick={() => { void app('agent.say', `Go deeper on lead ${l.id} ("${l.title}"). Use leadId ${l.id} for the work.`); }}>Ask the agent to go deeper</button>
        <button className="btn small" onClick={() => setMode(mode === 'child' ? '' : 'child')}>Add a lead under it</button>
        <button className="btn small" onClick={() => act('leads.moveUp', { id: l.id }).catch(() => {})}>Move up</button>
        <button className="btn small" onClick={() => { setMode(mode === 'rename' ? '' : 'rename'); setText(l.title); }}>Rename</button>
        {l.stopReason === null
          ? <button className="btn small danger" onClick={() => setMode(mode === 'stop' ? '' : 'stop')}>Stop</button>
          : <button className="btn small" onClick={() => act('leads.reopen', { id: l.id }).catch(() => {})}>Reopen</button>}
        <button className="btn small ghost" onClick={() => act('leads.remove', { id: l.id }).then(close).catch(() => {})}>Remove</button>
      </div>
      {mode && (
        <div className="row">
          <input className="grow" autoFocus value={text} placeholder={mode === 'child' ? 'What to test' : mode === 'stop' ? 'Why stop?' : 'New name'}
            onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
          <button className="btn small primary" onClick={submit}>Save</button>
        </div>
      )}
      {d.findings.length > 0 && <h4>Proof</h4>}
      {d.findings.map((f: any) => (
        <div key={f.id} className="card click" onClick={() => go({ tool: 'access', findingId: f.id })}>
          <div><Verdict v={f.status} /> {f.title}</div><div className="muted small">{f.proof}</div>
        </div>
      ))}
      <h4>Requests sent ({d.requests.length})</h4>
      {!d.requests.length && <div className="muted small">None.</div>}
      {d.requests.slice(0, 50).map((r: any) => (
        <div key={r.id} className="logline" onClick={() => go({ tool: 'traffic', requestId: r.id })}>
          <span className="muted">{r.id}</span> <Author author={r.author} /> <span className="mono">{r.method} {r.path.slice(0, 48)}</span> <Status code={r.status} error={r.error} />
        </div>
      ))}
      <h4>What was tried ({d.attempts.length})</h4>
      {d.attempts.map((a: any) => (
        <div key={a.id} className={`logline ${a.outcome}`} onClick={() => go({ tool: a.tool === 'findings' ? 'access' : a.tool })}>
          <span className="muted">{time(a.ts)}</span> <Author author={a.author} /> <span className="mono">{a.action}</span>
          {a.outcome !== 'ok' && <span className="outcome"> {a.outcome.replace('_', ' ')}</span>}
          <div className="muted small">{a.reason}{a.detail ? ` \u2192 ${a.detail}` : ''}</div>
        </div>
      ))}
    </div>
  );
}
