import { useEffect, useMemo, useState } from 'react';
import { act, isAgent, useLive, type Nav } from '../api';
import { Status, Verdict } from './shared';

interface Lead {
  id: number; parentId: number | null; kind: 'area' | 'lead' | 'group'; title: string; note: string; author: string; stopReason: string | null; claim: string | null;
  endpoint: string | null; status: string; requests: number; actions: number; confirmed: number; needsReview: number; lastTs: number; ts: number;
}
interface Endpoint { path: string; seen: number; requests: number; firstRequestId: number | null; leadIds: number[] }
interface Graph { leads: Lead[]; endpoints: Endpoint[]; links: { a: number; b: number; note: string }[] }
type Sel = { lead: number } | { endpoint: string } | null;
type Filter = 'all' | 'confirmed' | 'active' | 'untested';

/** How a lead reads on the map. "Evidence" is the author's claim about requests that ran; only a finding confirms. */
function look(l: Lead): { cls: string; label: string; chip: string } {
  switch (l.status) {
    case 'confirmed': return { cls: 'confirmed', label: 'Confirmed · proof attached', chip: 'Confirmed' };
    case 'needs_review': return { cls: 'needs_review', label: 'Needs your review', chip: 'Needs review' };
    case 'active': return !l.requests ? { cls: 'prepared', label: 'Prepared · not sent', chip: 'Prepared, not sent' } : { cls: l.claim ? 'evidence' : 'active', label: l.claim ? 'Testing · evidence found' : 'Testing now', chip: l.claim ? 'Evidence found, not proven' : 'Testing now' };
    case 'tested': return l.claim ? { cls: 'evidence', label: 'Evidence found · not proven', chip: 'Evidence found, not proven' } : { cls: 'tested', label: 'Tested · nothing found', chip: 'Tested, nothing found' };
    case 'prepared': return { cls: 'prepared', label: 'Prepared · not sent', chip: 'Prepared, not sent' };
    case 'dead_end': return { cls: 'dead_end', label: 'Dead end · stopped', chip: 'Dead end' };
    case 'dropped': return { cls: 'dropped', label: 'Dropped untested', chip: 'Dropped untested' };
    default: return { cls: 'idea', label: 'Not tested', chip: 'Not tested' };
  }
}
const clip = (t: string) => (t.length > 150 ? `${t.slice(0, 148)}\u2026` : t);
const OPEN = new Set(['active', 'tested', 'prepared', 'needs_review']);
const UNTESTED = new Set(['idea', 'dropped', 'prepared']);
const RANK: Record<string, number> = { confirmed: 0, needs_review: 1, active: 2, tested: 3, prepared: 4, idea: 5, dead_end: 6, dropped: 7 };
const MAX = 5;

interface Branch { key: string; title: string; code: boolean; sub: string; endpoint: Endpoint | null; leads: Lead[]; hidden: number; more?: number }

const ROOT = { w: 168, h: 64 }, B = { x: 248, w: 200, h: 56 }, L = { x: 528, w: 248, h: 56 }, PITCH = 80;

export function ResearchMap({ go, focus, onFocus, say }: { go: (n: Nav) => void; focus: number | null; onFocus: (id: number | null) => void; say: (text: string) => void }) {
  const [g] = useLive<Graph>(() => act('leads.graph'), ['leads', 'traffic', 'findings', 'scope', 'settings']);
  const [scope] = useLive<any>(() => act('scope.get'), ['scope', 'settings']);
  const [findings] = useLive<any[]>(() => act('findings.list'), ['findings']);
  const [view, setView] = useState<'graph' | 'list'>('graph');
  const [filter, setFilter] = useState<Filter>('all');
  const [find, setFind] = useState('');
  const [sel, setSel] = useState<Sel>(null);
  const [adding, setAdding] = useState('');
  useEffect(() => { if (focus !== null) { setSel({ lead: focus }); setView('graph'); setFilter('all'); setFind(''); } }, [focus]);
  const select = (s: Sel) => { setSel(s); onFocus(s && 'lead' in s ? s.lead : null); };

  const leads = useMemo(() => (g?.leads ?? []).filter((l) => l.kind === 'lead' || l.requests > 0 || !!l.endpoint || !!l.claim), [g]);
  const byId = useMemo(() => new Map((g?.leads ?? []).map((l) => [l.id, l])), [g]);
  const untestedEndpoints = (g?.endpoints ?? []).filter((e) => !e.leadIds.length);
  const counts = {
    all: leads.length,
    confirmed: leads.filter((l) => l.status === 'confirmed').length,
    active: leads.filter((l) => OPEN.has(l.status)).length,
    untested: untestedEndpoints.length + leads.filter((l) => UNTESTED.has(l.status)).length,
  };

  const branches = useMemo<Branch[]>(() => {
    const q = find.trim().toLowerCase();
    const keep = (l: Lead) => (filter === 'all' || (filter === 'confirmed' ? l.status === 'confirmed' : filter === 'active' ? OPEN.has(l.status) : UNTESTED.has(l.status)))
      && (!q || l.title.toLowerCase().includes(q) || (l.endpoint ?? '').toLowerCase().includes(q));
    const sort = (ls: Lead[]) => [...ls].sort((a, b) => RANK[a.status] - RANK[b.status] || a.id - b.id);
    const cap = (ls: Lead[]) => (ls.length > MAX ? { leads: ls.slice(0, MAX - 1), hidden: ls.length - (MAX - 1) } : { leads: ls, hidden: 0 });
    const out: Branch[] = [];
    for (const e of g?.endpoints ?? []) {
      const all = e.leadIds.map((id) => byId.get(id)!).filter(Boolean);
      const mine = sort(all.filter(keep));
      const untested = !all.length;
      if (untested ? (filter !== 'all' && filter !== 'untested') || (q && !e.path.toLowerCase().includes(q)) : !mine.length) continue;
      out.push({ key: `e:${e.path}`, title: e.path, code: true, endpoint: e, ...cap(mine), sub: untested ? 'Not tested' : `${all.length} lead${all.length === 1 ? '' : 's'} · ${e.requests} request${e.requests === 1 ? '' : 's'}` });
    }
    // Leads nobody has tied to an endpoint yet sit under the area they were filed in.
    const loose = new Map<string, Lead[]>();
    for (const l of leads.filter((x) => !x.endpoint && keep(x))) {
      const area = l.parentId !== null ? byId.get(l.parentId)?.title ?? 'Ideas' : 'Ideas';
      loose.set(area, [...(loose.get(area) ?? []), l]);
    }
    for (const [area, ls] of loose) out.push({ key: `a:${area}`, title: area, code: false, endpoint: null, ...cap(sort(ls)), sub: `${ls.length} lead${ls.length === 1 ? '' : 's'} · no endpoint yet` });
    out.sort((a, b) => Number(b.leads.length > 0) - Number(a.leads.length > 0) || Math.min(...a.leads.map((l) => RANK[l.status]), 9) - Math.min(...b.leads.map((l) => RANK[l.status]), 9));
    if (out.length <= MAX) return out;
    // Five branches at most, except that nothing live or confirmed is ever folded away: dead ends and untested endpoints are one click away in the list.
    const live = out.filter((b) => b.leads.some((l) => l.status !== 'dead_end' && l.status !== 'dropped')).length;
    const shown = Math.max(MAX - 1, live);
    const rest = out.length - shown;
    if (rest <= 0) return out;
    return [...out.slice(0, shown), { key: 'more', title: `${rest} more endpoint${rest === 1 ? '' : 's'}`, code: false, endpoint: null, leads: [], hidden: 0, more: rest, sub: 'Dead ends and untested \u00b7 open the list' }];
  }, [g, leads, byId, filter, find]);

  // Layout: one row per lead; a branch sits level with the middle of its leads; the root with the middle of everything.
  const layout = useMemo(() => {
    let row = 0;
    const rows = branches.map((b) => {
      const n = Math.max(1, b.leads.length + (b.hidden ? 1 : 0));
      const first = row; row += n;
      return { b, first, n, y: (first + (n - 1) / 2) * PITCH };
    });
    return { rows, height: Math.max(1, row) * PITCH - (PITCH - B.h), rootY: rows.length ? (rows[0].y + rows[rows.length - 1].y) / 2 - (ROOT.h - B.h) / 2 : 0 };
  }, [branches]);

  const targets: string[] = (scope?.scope.include ?? []).map((r: any) => `${r.host}${r.port ? `:${r.port}` : ''}`);
  const hostLabel = targets.length > 1 ? `${targets[0]} +${targets.length - 1}` : targets[0] ?? 'Project';
  const selLead = sel && 'lead' in sel ? byId.get(sel.lead) : undefined;
  const selEndpoint = sel && 'endpoint' in sel ? g?.endpoints.find((e) => e.path === sel.endpoint) : undefined;
  const loose = (findings ?? []).filter((f) => !f.leadId && (f.status === 'confirmed' || f.status === 'needs_review'));
  const empty = !g || (!g.endpoints.length && !leads.length);
  const addLead = () => {
    const t = adding.trim();
    if (!t) return;
    act('leads.add', { title: t, endpoint: selEndpoint?.path ?? null }).then((l) => { setAdding(''); select({ lead: l.id }); }).catch(() => {});
  };
  const wire = (l: Lead) => (l.status === 'confirmed' ? 'wire proven' : l.status === 'dead_end' || l.status === 'dropped' ? 'wire dead' : l.status === 'active' || l.claim || l.status === 'needs_review' ? 'wire lit' : 'wire');
  const mid = (y: number, h: number) => y + h / 2;

  return (
    <section className="map-col" aria-label="Research">
      <div className="map-bar">
        <div>
          <div className="segmented" role="group" aria-label="View">
            <button className={view === 'graph' ? 'on' : ''} aria-pressed={view === 'graph'} onClick={() => setView('graph')}>Graph</button>
            <button className={view === 'list' ? 'on' : ''} aria-pressed={view === 'list'} onClick={() => setView('list')}>List</button>
          </div>
          <div role="group" aria-label="Filter" style={{ display: 'flex', gap: 6 }}>
            {(['all', 'confirmed', 'active', 'untested'] as const).map((f) => (
              <button key={f} className={filter === f ? 'fpill on' : 'fpill'} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f[0].toUpperCase() + f.slice(1)} {counts[f]}</button>
            ))}
          </div>
          {loose.length > 0 && <a className="ref small" title="Findings from the Access Tester that are not attached to a lead" onClick={() => go({ tool: 'access', findingId: loose[0].id })}>{loose.length} finding{loose.length === 1 ? '' : 's'} not on the map</a>}
        </div>
        <div>
          <label htmlFor="find" className="sr">Find a lead or endpoint</label>
          <input id="find" type="search" placeholder="Find" value={find} onChange={(e) => setFind(e.target.value)} />
        </div>
      </div>

      {view === 'graph' && (
        <div className="map-scroll">
          {empty ? (
            <div className="map-empty">
              <b>Nothing on the map yet</b>
              <span>Endpoints appear here as traffic in scope is recorded, and leads as you or the agent add them. A lead counts as tested only once requests were sent for it.</span>
              <div className="inline-form" style={{ maxWidth: 360 }}>
                <input className="grow" placeholder="Add a lead, e.g. Orders readable by other users" value={adding} onChange={(e) => setAdding(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addLead()} />
                <button className="btn" disabled={!adding.trim()} onClick={addLead}>Add</button>
              </div>
              {!scope?.scope.include.length && <a className="ref" onClick={() => go({ tool: 'settings' })}>Set a scope first</a>}
            </div>
          ) : !branches.length ? (
            <div className="map-empty"><b>Nothing matches</b><span>No lead or endpoint fits this filter.</span><button className="btn" onClick={() => { setFilter('all'); setFind(''); }}>Show everything</button></div>
          ) : (
            <div className="map" style={{ width: L.x + L.w, height: Math.max(layout.height, ROOT.h) }}>
              <svg width={L.x + L.w} height={layout.height} aria-hidden="true">
                <path className="wire" d={`M ${ROOT.w} ${mid(layout.rootY, ROOT.h)} H ${B.x - 40}`} />
                {layout.rows.length > 1 && <path className="wire" d={`M ${B.x - 40} ${mid(layout.rows[0].y, B.h)} V ${mid(layout.rows[layout.rows.length - 1].y, B.h)}`} />}
                {layout.rows.map((r) => <path key={r.b.key} className="wire" d={`M ${B.x - 40} ${mid(r.y, B.h)} H ${B.x}`} />)}
                {layout.rows.map((r) => {
                  const kids = r.b.leads.length + (r.b.hidden ? 1 : 0);
                  if (!kids) return null;
                  const tx = L.x - 40, by = mid(r.y, B.h);
                  const ys = Array.from({ length: kids }, (_, i) => mid((r.first + i) * PITCH, L.h));
                  const first = r.b.leads[0];
                  return (
                    <g key={`k${r.b.key}`}>
                      <path className={kids === 1 && first ? wire(first) : 'wire'} d={`M ${B.x + B.w} ${by} H ${tx}`} />
                      {kids > 1 && <path className="wire" d={`M ${tx} ${ys[0]} V ${ys[kids - 1]}`} />}
                      {ys.map((y, i) => <path key={i} className={r.b.leads[i] ? wire(r.b.leads[i]) : 'wire dead'} d={`M ${tx} ${y} H ${L.x}`} />)}
                    </g>
                  );
                })}
                {(g?.links ?? []).map((k, i) => {
                  const pos = (id: number) => { for (const r of layout.rows) { const j = r.b.leads.findIndex((l) => l.id === id); if (j >= 0) return mid((r.first + j) * PITCH, L.h); } return null; };
                  const a = pos(k.a), b = pos(k.b);
                  if (a === null || b === null) return null;
                  const x = L.x + L.w;
                  return <path key={`l${i}`} className="wire link" d={`M ${x} ${a} C ${x + 36} ${a} ${x + 36} ${b} ${x} ${b}`} />;
                })}
              </svg>
              <div className="gn root" style={{ left: 0, top: layout.rootY, width: ROOT.w, height: ROOT.h }}>
                <span><span className="t1">{hostLabel}</span><span className="t2">{g!.endpoints.length} endpoint{g!.endpoints.length === 1 ? '' : 's'} · {leads.length} lead{leads.length === 1 ? '' : 's'}</span></span>
              </div>
              {layout.rows.map((r) => {
                const b = r.b, e = b.endpoint;
                const cls = ['gn', b.more ? 'more' : e && !e.leadIds.length ? 'untested' : '', e && selEndpoint?.path === e.path ? 'sel' : ''].join(' ');
                const click = () => (b.more ? (setView('list'), setFilter(filter === 'all' ? 'untested' : filter)) : e ? select({ endpoint: e.path }) : b.leads[0] && select({ lead: b.leads[0].id }));
                return (
                  <button key={b.key} className={cls} style={{ left: B.x, top: r.y, width: B.w, height: B.h }} onClick={click}>
                    <span>
                      <span className={b.code ? 't1 code' : 't1'}>{b.title}</span><span className="t2">{b.sub}</span>
                      {e && <span className="tip"><b>Endpoint</b>{e.firstRequestId ? `First seen in req ${e.firstRequestId}, recorded ${e.seen} time${e.seen === 1 ? '' : 's'}.` : 'Named by a lead; not seen in traffic yet.'}{e.leadIds.length ? '' : ' Nobody has tested it.'}<span className="dim">Click for details</span></span>}
                    </span>
                  </button>
                );
              })}
              {layout.rows.flatMap((r) => [
                ...r.b.leads.map((l, i) => {
                  const k = look(l);
                  return (
                    <button key={l.id} id={`lead${l.id}`} className={`gn ${k.cls} ${selLead?.id === l.id ? 'sel' : ''}`} style={{ left: L.x, top: (r.first + i) * PITCH, width: L.w, height: L.h }} onClick={() => select({ lead: l.id })}>
                      <span>
                        <span className="t1">{l.title}</span><span className="t2">{k.label}</span>
                        <span className="tip right"><b>Lead {l.id} · {k.chip}</b>{clip(l.claim ?? l.stopReason ?? (l.note || 'No notes yet.'))}<span className="dim">{l.requests} request{l.requests === 1 ? '' : 's'} · {isAgent(l.author) ? 'by the agent' : 'by you'} · click for details</span></span>
                      </span>
                    </button>
                  );
                }),
                ...(r.b.hidden ? [(
                  <button key={`${r.b.key}+`} className="gn more" style={{ left: L.x, top: (r.first + r.b.leads.length) * PITCH, width: L.w, height: L.h }} onClick={() => { setView('list'); setFind(r.b.title); }}>
                    <span><span className="t1">{r.b.hidden} more leads</span><span className="t2">Open the list</span></span>
                  </button>
                )] : []),
              ])}
            </div>
          )}
        </div>
      )}

      {view === 'list' && (
        <div className="listwrap">
          <div className="listcard">
            <table className="t" style={{ minWidth: 640 }}>
              <thead><tr><th style={{ width: '26%' }}>Endpoint</th><th style={{ width: '31%' }}>Lead</th><th style={{ width: '22%' }}>Status</th><th style={{ width: '10%' }}>Requests</th><th style={{ width: '11%' }}>By</th></tr></thead>
              <tbody>
                {(() => {
                  const q = find.trim().toLowerCase();
                  const rows: { key: string; path: string | null; lead: Lead | null; e: Endpoint | null }[] = [];
                  for (const e of g?.endpoints ?? []) {
                    if (!e.leadIds.length) rows.push({ key: `e:${e.path}`, path: e.path, lead: null, e });
                    for (const id of e.leadIds) { const l = byId.get(id); if (l) rows.push({ key: `l${id}`, path: e.path, lead: l, e }); }
                  }
                  for (const l of leads.filter((x) => !x.endpoint)) rows.push({ key: `l${l.id}`, path: null, lead: l, e: null });
                  const shown = rows.filter((r) => {
                    const s = r.lead?.status;
                    const pass = filter === 'all' || (filter === 'confirmed' ? s === 'confirmed' : filter === 'active' ? !!s && OPEN.has(s) : !r.lead || UNTESTED.has(s!));
                    return pass && (!q || (r.path ?? '').toLowerCase().includes(q) || (r.lead?.title ?? '').toLowerCase().includes(q));
                  }).sort((a, b) => (a.lead ? RANK[a.lead.status] : 8) - (b.lead ? RANK[b.lead.status] : 8));
                  if (!shown.length) return <tr><td colSpan={5} className="muted">Nothing matches this filter.</td></tr>;
                  return shown.map((r) => {
                    const k = r.lead ? look(r.lead) : null;
                    return (
                      <tr key={r.key} className="click" onClick={() => { select(r.lead ? { lead: r.lead.id } : { endpoint: r.path! }); }}>
                        <th scope="row">{r.path ? <code>{r.path}</code> : <span className="muted">No endpoint yet</span>}</th>
                        <td>{r.lead ? <a className="ref">{r.lead.title}</a> : <span className="muted">No lead yet</span>}</td>
                        <td><span className={`pill ${k?.cls ?? ''}`}>{k?.chip ?? 'Not tested'}</span></td>
                        <td className="mono">{r.lead ? r.lead.requests : 0}</td>
                        <td style={{ color: r.lead && isAgent(r.lead.author) ? 'var(--agent)' : 'var(--you)' }}>{r.lead ? (isAgent(r.lead.author) ? 'Agent' : 'You') : ''}</td>
                      </tr>
                    );
                  });
                })()}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selLead && <LeadDetail key={selLead.id} lead={selLead} close={() => select(null)} go={go} say={say} />}
      {selEndpoint && (
        <div className="gdetail">
          <div className="gd-main">
            <div><div className="small muted">Endpoint</div><h2 className="mono" style={{ fontSize: 15 }}>{selEndpoint.path}</h2></div>
            <span className="pill">{selEndpoint.leadIds.length ? `${selEndpoint.leadIds.length} lead${selEndpoint.leadIds.length === 1 ? '' : 's'}` : 'Not tested'}</span>
            <div className="sum">Recorded {selEndpoint.seen} time{selEndpoint.seen === 1 ? '' : 's'}{selEndpoint.firstRequestId ? <>, first in <a className="ref" onClick={() => go({ tool: 'traffic', requestId: selEndpoint.firstRequestId! })}>req {selEndpoint.firstRequestId}</a></> : ''}.</div>
            <button className="btn primary big" onClick={() => say(`Test the endpoint ${selEndpoint.path}. Add a lead for each idea with endpoint "${selEndpoint.path}", and pass its leadId on the requests you send.`)}>Ask the agent to test it</button>
          </div>
          <div className="gd-side">
            <div className="gd-h"><h3>Leads here</h3><button className="xbtn" aria-label="Close details" onClick={() => select(null)}>×</button></div>
            {!selEndpoint.leadIds.length && <div className="muted" style={{ padding: '8px 0' }}>No lead has sent a request here, so this endpoint does not count as tested.</div>}
            {selEndpoint.leadIds.map((id) => byId.get(id)).filter(Boolean).map((l) => (
              <div key={l!.id} className="logline" style={{ padding: '8px 0' }} onClick={() => select({ lead: l!.id })}><a className="ref">{l!.title}</a> <span className={`pill ${look(l!).cls}`}>{look(l!).chip}</span></div>
            ))}
            <div className="inline-form" style={{ marginTop: 8 }}>
              <input className="grow" placeholder="Add your own lead for this endpoint" value={adding} onChange={(e) => setAdding(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addLead()} />
              <button className="btn" disabled={!adding.trim()} onClick={addLead}>Add lead</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function LeadDetail({ lead: l, close, go, say }: { lead: Lead; close: () => void; go: (n: Nav) => void; say: (text: string) => void }) {
  const [d] = useLive<any>(() => act('leads.detail', { id: l.id }), ['leads', 'traffic', 'findings', 'log'], [l.id]);
  const [mode, setMode] = useState<'' | 'stop' | 'rename'>('');
  const [text, setText] = useState('');
  const k = look(l);
  const requests: any[] = d?.requests ?? [];
  const findings: any[] = d?.findings ?? [];
  const deeper = () => say(`Go deeper on lead ${l.id} ("${l.title}"). Use leadId ${l.id} for the work.`);
  const prove = () => go({ tool: 'access', leadId: l.id, endpoint: l.endpoint ?? undefined });

  const primary = l.status === 'confirmed' && findings[0] ? { label: 'Open the proof', run: () => go({ tool: 'access', findingId: findings[0].id }) }
    : l.status === 'needs_review' && findings[0] ? { label: 'Review in Access Tester', run: () => go({ tool: 'access', findingId: findings[0].id }) }
    : l.status === 'dead_end' || l.status === 'dropped' ? { label: 'Reopen lead', run: () => { act('leads.reopen', { id: l.id }).catch(() => {}); } }
    : l.requests ? { label: 'Prove with Access Tester', run: prove }
    : { label: 'Ask the agent to test it', run: deeper };
  const summary = l.status === 'confirmed' ? (findings[0]?.proof ?? l.claim ?? l.note)
    : l.stopReason !== null ? `${l.stopReason}\nKept with its reason, so nobody retests it by accident. Nothing found here is not the same as safe.`
    : l.claim ? `${l.claim}\nThis is evidence, not proof. It is confirmed only once the two-user access test shows the owner's data in another user's response.`
    : l.note || (l.requests ? 'Requests were sent and nothing has been claimed. That is not the same as safe.' : 'No request has been sent for this lead yet.');
  const submit = () => {
    const t = text.trim();
    if (!t) return;
    (mode === 'stop' ? act('leads.stop', { id: l.id, why: t }) : act('leads.update', { id: l.id, title: t })).then(() => { setMode(''); setText(''); }).catch(() => {});
  };

  return (
    <div className="gdetail">
      <div className="gd-main">
        <div><div className="small muted">Lead {l.id}{l.endpoint ? <> · <code>{l.endpoint}</code></> : ''} · {isAgent(l.author) ? 'by the agent' : 'by you'}</div><h2>{l.title}</h2></div>
        <span className={`pill ${k.cls}`}>{k.chip}</span>
        <div className="sum">{summary}</div>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <button className="btn primary big" onClick={primary.run}>{primary.label}</button>
          {l.requests > 0 && l.stopReason === null && primary.label !== 'Ask the agent to test it' && <button className="btn" onClick={deeper}>Ask the agent to go deeper</button>}
        </div>
        <div className="row" style={{ gap: 4 }}>
          <button className="btn ghost small" onClick={() => { setMode(mode === 'rename' ? '' : 'rename'); setText(l.title); }}>Rename</button>
          {l.stopReason === null && <button className="btn ghost small" onClick={() => { setMode(mode === 'stop' ? '' : 'stop'); setText(''); }}>Stop</button>}
          <button className="btn ghost small" onClick={() => { if (window.confirm('Remove this lead from the map? Requests already sent stay in Traffic.')) act('leads.remove', { id: l.id }).then(close).catch(() => {}); }}>Remove</button>
        </div>
        {mode && (
          <div className="inline-form">
            <input className="grow" autoFocus value={text} placeholder={mode === 'stop' ? 'Why stop? This is shown on the lead.' : 'New name'} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
            <button className="btn" onClick={submit}>Save</button>
          </div>
        )}
      </div>
      <div className="gd-side">
        <div className="gd-h"><h3>Requests</h3><button className="xbtn" aria-label="Close details" onClick={close}>×</button></div>
        {findings.map((f) => (
          <div key={f.id} className="logline" style={{ padding: '6px 0' }} onClick={() => go({ tool: 'access', findingId: f.id })}><Verdict v={f.status} /> <a className="ref">{f.title}</a></div>
        ))}
        {requests.length ? (
          <table className="t">
            <thead><tr><th style={{ width: '8%' }}>Req</th><th style={{ width: '40%' }}>Request</th><th style={{ width: '11%' }}>Status</th><th style={{ width: '11%' }}>By</th><th style={{ width: '30%' }}>Reason</th></tr></thead>
            <tbody>
              {requests.slice(0, 60).map((r) => (
                <tr key={r.id} className="click" onClick={() => go({ tool: 'traffic', requestId: r.id })}>
                  <th scope="row" className="mono muted">{r.id}</th>
                  <td><code style={{ overflowWrap: 'anywhere' }}>{r.method} {r.path.length > 44 ? `\u2026${r.path.slice(-42)}` : r.path}</code></td>
                  <td><Status code={r.status} error={r.error} /></td>
                  <td style={{ color: isAgent(r.author) ? 'var(--agent)' : 'var(--you)' }}>{isAgent(r.author) ? 'Agent' : 'You'}</td>
                  <td style={{ color: 'var(--text2)' }}>{r.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <div className="muted" style={{ padding: '12px 0' }}>No requests sent, so this does not count as tested.</div>}
      </div>
    </div>
  );
}
