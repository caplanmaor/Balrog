import { useEffect, useMemo, useRef, useState } from 'react';
import { act, isAgent, useLive, type Nav } from '../api';
import { Severity, Status, Verdict, severityOf } from './shared';
import { exportReport } from './Findings';
import { Icon, IconButton } from '../icons';

interface Lead {
  id: number; parentId: number | null; kind: 'area' | 'lead' | 'group'; title: string; note: string; author: string; stopReason: string | null; claim: string | null;
  endpoint: string | null; status: string; requests: number; actions: number; confirmed: number; byHand?: number; needsReview: number; lastTs: number; ts: number;
}
interface Endpoint { path: string; seen: number; requests: number; firstRequestId: number | null; leadIds: number[]; ai?: boolean }
interface Graph { leads: Lead[]; endpoints: Endpoint[]; links: { a: number; b: number; note: string }[] }
type Sel = { lead: number } | { endpoint: string } | null;
export type Filter = 'all' | 'confirmed' | 'active' | 'dead' | 'untested';
export const FILTERS: [Filter, string][] = [['all', 'All'], ['confirmed', 'Confirmed'], ['active', 'Open'], ['dead', 'Dead ends'], ['untested', 'Untested']];

/** How a lead reads on the map: an icon for how far it got, and a few words. "Evidence" is the author's claim about requests that ran; only a finding confirms. */
function look(l: Lead): { cls: string; label: string; chip: string; icon: string } {
  switch (l.status) {
    case 'confirmed': return l.byHand && l.byHand === l.confirmed ? { cls: 'byhand', label: 'Confirmed by you', chip: 'Confirmed by you', icon: 's-confirmed' } : { cls: 'confirmed', label: 'Confirmed', chip: 'Confirmed', icon: 's-confirmed' };
    case 'needs_review': return { cls: 'needs_review', label: 'Needs your review', chip: 'Needs review', icon: 's-review' };
    case 'active': return !l.requests ? { cls: 'prepared', label: 'Prepared, not sent', chip: 'Prepared, not sent', icon: 's-untested' } : { cls: l.claim ? 'evidence' : 'active', label: l.claim ? 'Testing, evidence found' : 'Testing now', chip: l.claim ? 'Evidence found, not proven' : 'Testing now', icon: 's-testing' };
    case 'tested': return l.claim ? { cls: 'evidence', label: 'Evidence, not proven', chip: 'Evidence found, not proven', icon: 's-evidence' } : { cls: 'tested', label: 'Nothing found', chip: 'Tested, nothing found', icon: 's-dropped' };
    case 'prepared': return { cls: 'prepared', label: 'Prepared, not sent', chip: 'Prepared, not sent', icon: 's-untested' };
    case 'dead_end': return { cls: 'dead_end', label: 'Dead end', chip: 'Dead end', icon: 's-dead' };
    case 'dropped': return { cls: 'dropped', label: 'Dropped untested', chip: 'Dropped untested', icon: 's-dropped' };
    default: return { cls: 'idea', label: 'Not tested', chip: 'Not tested', icon: 's-untested' };
  }
}
const clip = (t: string) => (t.length > 150 ? `${t.slice(0, 148)}\u2026` : t);
const OPEN = new Set(['active', 'tested', 'prepared', 'needs_review']);
const UNTESTED = new Set(['idea', 'dropped', 'prepared']);
const RANK: Record<string, number> = { confirmed: 0, needs_review: 1, active: 2, tested: 3, prepared: 4, idea: 5, dead_end: 6, dropped: 7 };
const MAX = 5;

interface Branch { key: string; title: string; code: boolean; sub: string; endpoint: Endpoint | null; leads: Lead[]; hidden: number; more?: number }

const ROOT = { w: 184, h: 52 }, B = { x: 248, w: 224, h: 48 }, L = { x: 536, w: 280, h: 48 }, PITCH = 62;
const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const curve = (x1: number, y1: number, x2: number, y2: number) => `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`;
const passes = (f: Filter, status: string) => f === 'all' || (f === 'confirmed' ? status === 'confirmed' : f === 'active' ? OPEN.has(status) : f === 'dead' ? status === 'dead_end' : UNTESTED.has(status));

/** The leads worth showing: real leads, and areas that already have work on them. */
export const shownLeads = (g?: Graph) => (g?.leads ?? []).filter((l) => l.kind === 'lead' || l.requests > 0 || !!l.endpoint || !!l.claim);
/** How many leads and endpoints fall under each filter. The agent panel's summary and the filter chips both read this. */
export function countsOf(g?: Graph): Record<Filter, number> {
  const leads = shownLeads(g);
  return {
    all: leads.length + (g?.endpoints ?? []).filter((e) => !e.leadIds.length).length,
    confirmed: leads.filter((l) => l.status === 'confirmed').length,
    active: leads.filter((l) => OPEN.has(l.status)).length,
    dead: leads.filter((l) => l.status === 'dead_end').length,
    untested: (g?.endpoints ?? []).filter((e) => !e.leadIds.length && !e.requests).length + leads.filter((l) => UNTESTED.has(l.status)).length,
  };
}

export function ResearchMap({ go, focus, onFocus, say, filter, setFilter }: { go: (n: Nav) => void; focus: number | null; onFocus: (id: number | null) => void; say: (text: string) => void; filter: Filter; setFilter: (f: Filter) => void }) {
  const [g] = useLive<Graph>(() => act('leads.graph'), ['leads', 'traffic', 'findings', 'scope', 'settings']);
  const [scope] = useLive<any>(() => act('scope.get'), ['scope', 'settings']);
  const [findings] = useLive<any[]>(() => act('findings.list'), ['findings']);
  const [view, setView] = useState<'graph' | 'list'>('graph');
  const [zoom, setZoom] = useState(1);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const stage = useRef<HTMLDivElement>(null);
  const [find, setFind] = useState('');
  const [sel, setSel] = useState<Sel>(null);
  const [adding, setAdding] = useState('');
  useEffect(() => { if (focus !== null) { setSel({ lead: focus }); setView('graph'); setFilter('all'); setFind(''); } }, [focus]);
  const select = (s: Sel) => { setSel(s); onFocus(s && 'lead' in s ? s.lead : null); };

  const leads = useMemo(() => shownLeads(g), [g]);
  const byId = useMemo(() => new Map((g?.leads ?? []).map((l) => [l.id, l])), [g]);
  const probedOnly = (e: Endpoint) => !e.leadIds.length && e.requests > 0;
  const counts = countsOf(g);
  // A lead takes the colour of its most severe finding. A lead without a finding has no severity yet.
  const sevOf = useMemo(() => {
    const m = new Map<number, string>();
    for (const f of findings ?? []) {
      if (!f.leadId) continue;
      const s = severityOf(f), had = m.get(f.leadId);
      if (!had || SEV_RANK[s] < SEV_RANK[had]) m.set(f.leadId, s);
    }
    return m;
  }, [findings]);

  const branches = useMemo<Branch[]>(() => {
    const q = find.trim().toLowerCase();
    const keep = (l: Lead) => passes(filter, l.status)
      && (!q || l.title.toLowerCase().includes(q) || (l.endpoint ?? '').toLowerCase().includes(q));
    const sort = (ls: Lead[]) => [...ls].sort((a, b) => RANK[a.status] - RANK[b.status] || a.id - b.id);
    const cap = (ls: Lead[]) => (ls.length > MAX ? { leads: ls.slice(0, MAX - 1), hidden: ls.length - (MAX - 1) } : { leads: ls, hidden: 0 });
    const out: Branch[] = [];
    for (const e of g?.endpoints ?? []) {
      const all = e.leadIds.map((id) => byId.get(id)!).filter(Boolean);
      const mine = sort(all.filter(keep));
      const untested = !all.length;
      // Paths a lead only swept past stay off the graph: they are in the list, and would bury the leads here.
      if (probedOnly(e) && filter !== 'untested' && !q) continue;
      if (untested ? (filter !== 'all' && filter !== 'untested') || (q && !e.path.toLowerCase().includes(q)) : !mine.length) continue;
      // With more than one host on the map the endpoint carries its host: the path is the title, the host goes on the second line.
      const hostPart = e.path.startsWith('/') ? '' : e.path.slice(0, e.path.indexOf('/'));
      out.push({ key: `e:${e.path}`, title: e.path.slice(hostPart.length), code: true, endpoint: e, ...cap(mine), sub: (hostPart ? `${hostPart} · ` : '') + (e.ai ? 'AI feature · ' : '') + (probedOnly(e) ? `Probed · ${e.requests} request${e.requests === 1 ? '' : 's'}` : untested ? 'Not tested' : (() => { const sent = all.reduce((n, l) => n + l.requests, 0); return `${all.length} lead${all.length === 1 ? '' : 's'} · ${sent} request${sent === 1 ? '' : 's'}`; })()) });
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

  // Layout: one row per lead; a branch sits level with the middle of its leads; the root with the middle of everything. A folded branch keeps one row.
  const layout = useMemo(() => {
    let row = 0;
    const rows = branches.map((b) => {
      const shut = folded.has(b.key);
      const kids = shut ? 0 : b.leads.length + (b.hidden ? 1 : 0);
      const n = Math.max(1, kids);
      const first = row; row += n;
      return { b, first, n, kids, shut, leads: shut ? [] : b.leads, y: (first + (n - 1) / 2) * PITCH };
    });
    return { rows, height: Math.max(1, row) * PITCH - (PITCH - B.h), rootY: rows.length ? (rows[0].y + rows[rows.length - 1].y) / 2 - (ROOT.h - B.h) / 2 : 0 };
  }, [branches, folded]);
  const W = L.x + L.w, H = Math.max(layout.height, ROOT.h);
  const fit = () => {
    const el = stage.current;
    auto.current = false;
    if (el) setZoom(Math.max(0.4, Math.min(1.25, (el.clientWidth - 64) / W, (el.clientHeight - 48) / H)));
  };
  // Until the tester zooms by hand, the map shrinks to stay whole when the space for it is narrow.
  const auto = useRef(true);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const size = () => { if (auto.current) setZoom(Math.round(Math.max(0.6, Math.min(1, (el.clientWidth - 56) / W)) * 100) / 100); };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(el);
    return () => ro.disconnect();
  }, [W, view]);
  const step = (d: number) => { auto.current = false; setZoom((z) => Math.round(Math.max(0.4, Math.min(1.6, z + d)) * 10) / 10); };
  const toggleFold = (key: string) => setFolded((f) => { const n = new Set(f); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  // A lead that is asked for is never left inside a folded branch.
  useEffect(() => {
    if (focus === null) return;
    const home = branches.find((b) => b.leads.some((l) => l.id === focus));
    if (home && folded.has(home.key)) toggleFold(home.key);
  }, [focus, branches]);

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
  const wire = (l: Lead) => (l.status === 'confirmed' ? 'wire proven' : l.status === 'dead_end' || l.status === 'dropped' ? 'wire dead' : 'wire');
  // With something selected, its branch stays lit and the rest of the map steps back.
  const litKey = selLead ? branches.find((b) => b.leads.some((l) => l.id === selLead.id))?.key ?? null : selEndpoint ? `e:${selEndpoint.path}` : null;
  const dim = (key: string) => (litKey && litKey !== key ? ' dim' : '');
  const on = (key: string, leadId?: number) => (litKey === key && (leadId === undefined || !selLead || selLead.id === leadId) ? ' on' : '');
  const mid = (y: number, h: number) => y + h / 2;

  return (
    <section className="map-col" aria-label="Research">
      <div className="map-bar">
        <div>
          <div className="segmented" role="group" aria-label="View">
            <button className={view === 'graph' ? 'on' : ''} aria-pressed={view === 'graph'} onClick={() => setView('graph')}>Graph</button>
            <button className={view === 'list' ? 'on' : ''} aria-pressed={view === 'list'} onClick={() => setView('list')}>List</button>
          </div>
          <div className="filters" role="group" aria-label="Filter">
            {FILTERS.map(([f, label]) => (
              <button key={f} className={filter === f ? 'fpill on' : 'fpill'} aria-pressed={filter === f} onClick={() => setFilter(f)}>{label}<span className="n">{counts[f]}</span></button>
            ))}
          </div>
          {loose.length > 0 && <a className="ref small" title="Findings from the Access Tester that are not attached to a lead" onClick={() => go({ tool: 'access', findingId: loose[0].id })}>{loose.length} finding{loose.length === 1 ? '' : 's'} not on the map</a>}
        </div>
        <div className="gbar-right">
          {(findings ?? []).some((f) => f.status === 'confirmed') && <button className="btn small" title="Save every confirmed finding as a Markdown report, with the commands to reproduce each one" onClick={() => { void exportReport(undefined, 'security-report'); }}><Icon name="export" size={13} />Export report</button>}
          <label htmlFor="find" className="sr">Find a lead or endpoint</label>
          <div className="search"><Icon name="search" size={14} /><input id="find" type="search" placeholder="Find" value={find} onChange={(e) => setFind(e.target.value)} /></div>
        </div>
      </div>

      {view === 'graph' && (
        <div className="map-stage" ref={stage}>
          <div className="map-scroll" onWheel={(e) => { if (e.ctrlKey) step(e.deltaY < 0 ? 0.1 : -0.1); }}>
            {empty ? (
              <div className="map-empty">
                <Icon name="sitemap" size={22} />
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
              <div className="map-zoom" style={{ width: W * zoom, height: H * zoom }}>
                <div className={litKey ? 'map focus' : 'map'} style={{ width: W, height: H, transform: `scale(${zoom})` }}>
                  <svg width={W} height={H} aria-hidden="true">
                    {layout.rows.map((r) => <path key={r.b.key} className={`wire${dim(r.b.key)}${on(r.b.key)}`} d={curve(ROOT.w, mid(layout.rootY, ROOT.h), B.x, mid(r.y, B.h))} />)}
                    {layout.rows.flatMap((r) => Array.from({ length: r.kids }, (_, i) => {
                      const l = r.leads[i];
                      return <path key={`${r.b.key}:${i}`} className={`${l ? wire(l) : 'wire dead'}${dim(r.b.key)}${l ? on(r.b.key, l.id) : ''}`} d={curve(B.x + B.w, mid(r.y, B.h), L.x, mid((r.first + i) * PITCH, L.h))} />;
                    }))}
                    {(g?.links ?? []).map((k, i) => {
                      const pos = (id: number) => { for (const r of layout.rows) { const j = r.leads.findIndex((l) => l.id === id); if (j >= 0) return mid((r.first + j) * PITCH, L.h); } return null; };
                      const a = pos(k.a), b = pos(k.b);
                      if (a === null || b === null) return null;
                      return <path key={`l${i}`} className="wire link" d={`M ${W} ${a} C ${W + 36} ${a} ${W + 36} ${b} ${W} ${b}`} />;
                    })}
                  </svg>
                  <div className="gn root" style={{ left: 0, top: layout.rootY, width: ROOT.w, height: ROOT.h }}>
                    <Icon name="globe" size={16} />
                    <span className="gtx"><span className="t1">{hostLabel}</span><span className="t2">{g!.endpoints.length} endpoint{g!.endpoints.length === 1 ? '' : 's'} · {leads.length} lead{leads.length === 1 ? '' : 's'}</span></span>
                  </div>
                  {layout.rows.map((r) => {
                    const b = r.b, e = b.endpoint;
                    const total = b.leads.length + b.hidden;
                    const cls = ['gn branch', b.more ? 'more' : e && !e.leadIds.length && !e.requests ? 'untested' : '', e && selEndpoint?.path === e.path ? 'sel' : ''].join(' ') + dim(b.key);
                    const click = () => (b.more ? (setView('list'), setFilter(filter === 'all' ? 'untested' : filter)) : e ? select({ endpoint: e.path }) : b.leads[0] && select({ lead: b.leads[0].id }));
                    return [
                      <button key={b.key} className={cls} style={{ left: B.x, top: r.y, width: B.w, height: B.h }} onClick={click}>
                        <span className="gtx"><span className={b.code ? 't1 code' : 't1'}>{b.title}</span><span className="t2">{b.sub}</span></span>
                        {e && <span className="tip"><b>Endpoint</b>{e.firstRequestId ? `First seen in req ${e.firstRequestId}, recorded ${e.seen} time${e.seen === 1 ? '' : 's'}.` : 'Named by a lead; not seen in traffic yet.'}{e.leadIds.length ? '' : ' Nobody has tested it.'}<span className="dim">Click for details</span></span>}
                      </button>,
                      total > 0 && (
                        <button key={`${b.key}~`} className={`gfold${r.shut ? ' shut' : ''}${dim(b.key)}`} style={{ left: B.x + B.w - 10, top: r.y + B.h / 2 - 10 }} aria-expanded={!r.shut} aria-label={r.shut ? `Show ${total} lead${total === 1 ? '' : 's'}` : 'Fold this branch'} title={r.shut ? `Show ${total} lead${total === 1 ? '' : 's'}` : 'Fold this branch'} onClick={() => toggleFold(b.key)}>
                          {r.shut ? total : <Icon name="minus" size={12} />}
                        </button>
                      ),
                    ];
                  })}
                  {layout.rows.flatMap((r) => [
                    ...r.leads.map((l, i) => {
                      const k = look(l), sev = sevOf.get(l.id);
                      return (
                        <button key={l.id} id={`lead${l.id}`} className={`gn lead st-${k.cls}${sev ? ` sev-${sev} has-sev` : ''}${selLead?.id === l.id ? ' sel' : ''}${dim(r.b.key)}`} style={{ left: L.x, top: (r.first + i) * PITCH, width: L.w, height: L.h }} onClick={() => select({ lead: l.id })}>
                          <Icon name={k.icon} size={16} className={`sicon${l.status === 'active' && l.requests ? ' pulse' : ''}`} />
                          <span className="gtx"><span className="t1">{l.title}</span><span className="t2">{k.label}{l.requests ? ` · ${l.requests} req` : ''}</span></span>
                          {sev && <Severity s={sev} />}
                          <span className="tip right"><b>Lead {l.id} · {k.chip}</b>{clip(l.claim ?? l.stopReason ?? (l.note || 'No notes yet.'))}<span className="dim">{l.requests} request{l.requests === 1 ? '' : 's'} · {isAgent(l.author) ? 'by the agent' : 'by you'} · click for details</span></span>
                        </button>
                      );
                    }),
                    ...(!r.shut && r.b.hidden ? [(
                      <button key={`${r.b.key}+`} className={`gn lead more${dim(r.b.key)}`} style={{ left: L.x, top: (r.first + r.b.leads.length) * PITCH, width: L.w, height: L.h }} onClick={() => { setView('list'); setFind(r.b.title); }}>
                        <span className="gtx"><span className="t1">{r.b.hidden} more leads</span><span className="t2">Open the list</span></span>
                      </button>
                    )] : []),
                  ])}
                </div>
              </div>
            )}
          </div>
          {!empty && branches.length > 0 && (
            <div className="zoomer" role="group" aria-label="Zoom">
              <button aria-label="Zoom out" title="Zoom out" onClick={() => step(-0.1)}><Icon name="minus" size={14} /></button>
              <button className="pct" title="Back to 100%" onClick={() => { auto.current = false; setZoom(1); }}>{Math.round(zoom * 100)}%</button>
              <button aria-label="Zoom in" title="Zoom in" onClick={() => step(0.1)}><Icon name="plus" size={14} /></button>
              <span className="sep" />
              <button aria-label="Fit to screen" title="Fit to screen" onClick={fit}><Icon name="fit" size={14} /></button>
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
                    const pass = filter === 'all' || (r.lead ? passes(filter, s!) : filter === 'untested' && !r.e?.requests);
                    return pass && (!q || (r.path ?? '').toLowerCase().includes(q) || (r.lead?.title ?? '').toLowerCase().includes(q));
                  }).sort((a, b) => (a.lead ? RANK[a.lead.status] : 8) - (b.lead ? RANK[b.lead.status] : 8));
                  if (!shown.length) return <tr><td colSpan={5} className="muted">Nothing matches this filter.</td></tr>;
                  return shown.map((r) => {
                    const k = r.lead ? look(r.lead) : null;
                    return (
                      <tr key={r.key} className="click" onClick={() => { select(r.lead ? { lead: r.lead.id } : { endpoint: r.path! }); }}>
                        <th scope="row">{r.path ? <code>{r.path}</code> : <span className="muted">No endpoint yet</span>}</th>
                        <td>{r.lead ? <a className="ref">{r.lead.title}</a> : <span className="muted">{r.e?.requests ? 'Swept by another lead' : 'No lead yet'}</span>}</td>
                        <td><span className="pill"><Icon name={k?.icon ?? 's-untested'} size={13} />{k?.chip ?? (r.e?.requests ? 'Probed, nothing claimed' : 'Not tested')}</span>{r.lead && sevOf.get(r.lead.id) && <> <Severity s={sevOf.get(r.lead.id)!} /></>}</td>
                        <td className="mono">{r.lead ? r.lead.requests : r.e?.requests ?? 0}</td>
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
            <span className="pill">{selEndpoint.leadIds.length ? `${selEndpoint.leadIds.length} lead${selEndpoint.leadIds.length === 1 ? '' : 's'}` : selEndpoint.requests ? 'Probed, nothing claimed' : 'Not tested'}</span>
            <div className="sum">Recorded {selEndpoint.seen} time{selEndpoint.seen === 1 ? '' : 's'}{selEndpoint.firstRequestId ? <>, first in <a className="ref" onClick={() => go({ tool: 'traffic', requestId: selEndpoint.firstRequestId! })}>req {selEndpoint.firstRequestId}</a></> : ''}.</div>
            <button className="btn primary" onClick={() => say(`Test the endpoint ${selEndpoint.path}. Add a lead for each idea with endpoint "${selEndpoint.path}", and pass its leadId on the requests you send.`)}>Ask the agent to test it</button>
          </div>
          <div className="gd-side">
            <div className="gd-h"><h3>Leads here</h3><IconButton icon="close" label="Close details" onClick={() => select(null)} /></div>
            {!selEndpoint.leadIds.length && <div className="muted" style={{ padding: '8px 0' }}>{selEndpoint.requests ? `A lead sent ${selEndpoint.requests} request${selEndpoint.requests === 1 ? '' : 's'} here while sweeping and claimed nothing. No lead is about this endpoint itself.` : 'No lead has sent a request here, so this endpoint does not count as tested.'}</div>}
            {selEndpoint.leadIds.map((id) => byId.get(id)).filter(Boolean).map((l) => (
              <button key={l!.id} className="frow" onClick={() => select({ lead: l!.id })}><span className="grow">{l!.title}</span><span className="pill"><Icon name={look(l!).icon} size={13} />{look(l!).chip}</span></button>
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
  const [mode, setMode] = useState<'' | 'stop' | 'rename' | 'confirm'>('');
  const [text, setText] = useState('');
  const k = look(l);
  const requests: any[] = d?.requests ?? [];
  const findings: any[] = d?.findings ?? [];
  const deeper = () => say(`Go deeper on lead ${l.id} ("${l.title}"). Use leadId ${l.id} for the work.`);
  const prove = () => go({ tool: 'access', leadId: l.id, endpoint: l.endpoint ?? undefined });

  const proof = findings.find((f) => f.kind !== 'by-hand') ?? null;
  const mine = findings.find((f) => f.kind === 'by-hand') ?? null;
  const stopped = l.stopReason !== null;
  const primary = proof && l.status === 'confirmed' ? { label: 'Open the proof', run: () => go({ tool: 'access', findingId: proof.id }) }
    : proof ? { label: 'Review the evidence', run: () => go({ tool: 'access', findingId: proof.id }) }
    : stopped || mine ? null
    : l.requests ? { label: 'Prove with Access Tester', run: prove }
    : { label: 'Ask the agent to test it', run: deeper };
  const summary = mine && !proof ? `${mine.proof}\nYou confirmed this yourself. No fixed rule proved it.`
    : l.status === 'confirmed' ? (proof?.proof ?? l.claim ?? l.note)
    : stopped ? `${l.stopReason}\nKept with its reason, so nobody retests it by accident. Nothing found here is not the same as safe.`
    : l.claim ? `${l.claim}\nThis is evidence, not proof yet. Open the requests to check it, then confirm it yourself, or let a fixed rule prove it.`
    : l.note || (l.requests ? 'Requests were sent and nothing has been claimed. That is not the same as safe.' : 'No request has been sent for this lead yet.');
  const submit = () => {
    const t = text.trim();
    if (mode === 'confirm') { act('findings.confirmByHand', { leadId: l.id, note: t }).then(() => { setMode(''); setText(''); }).catch(() => {}); return; }
    if (!t) return;
    (mode === 'stop' ? act('leads.stop', { id: l.id, why: t }) : act('leads.update', { id: l.id, title: t })).then(() => { setMode(''); setText(''); }).catch(() => {});
  };
  const open = (m: typeof mode, initial = '') => { setMode(mode === m ? '' : m); setText(initial); };
  const remove = () => { if (window.confirm('Remove this lead from the map? Requests already sent stay in Traffic.')) act('leads.remove', { id: l.id }).then(close).catch(() => {}); };
  const canConfirm = l.requests > 0 && !mine && !(proof && l.status === 'confirmed');
  const FORM = { rename: ['New name', 'Save'], stop: ['Why stop? This is shown on the lead.', 'Stop lead'], confirm: ['What did you check? Shown as the reason.', 'Confirm it'] } as const;

  return (
    <div className="gdetail lead">
      <div className="ld-head">
        <div className="ld-title">
          <div className="small muted">Lead {l.id}{l.endpoint ? <> · <code>{l.endpoint}</code></> : ''} · {isAgent(l.author) ? 'by the agent' : 'by you'}</div>
          <h2>{l.title}</h2>
          <span className="pill"><Icon name={k.icon} size={13} />{k.chip}</span>
        </div>
        <div className="ld-tools">
          <IconButton icon="rename" label="Rename" on={mode === 'rename'} onClick={() => open('rename', l.title)} />
          {stopped
            ? <IconButton icon="reopen" label="Reopen this lead" onClick={() => { act('leads.reopen', { id: l.id }).catch(() => {}); }} />
            : <IconButton icon="stop" label="Stop working on this lead" on={mode === 'stop'} onClick={() => open('stop')} />}
          <IconButton icon="remove" label="Remove from the map" danger onClick={remove} />
          <span className="sep" />
          <IconButton icon="close" label="Close details" onClick={close} />
        </div>
      </div>
      <div className="sum">{summary}</div>
      {mode && (
        <div className="inline-form" style={{ maxWidth: 640 }}>
          <input className="grow" autoFocus value={text} placeholder={FORM[mode][0]} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') setMode(''); }} />
          <button className="btn primary" onClick={submit}>{FORM[mode][1]}</button>
          <button className="btn ghost" onClick={() => setMode('')}>Cancel</button>
        </div>
      )}
      {findings.length > 0 && (
        <div className="ld-list">
          {findings.map((f) => f.kind === 'by-hand' ? (
            <div key={f.id} className="frow" style={{ cursor: 'default' }}>
              <Verdict v="byhand" />
              <span className="grow muted">Your own check, not a fixed rule. Finding {f.id}.</span>
              <button className="btn ghost small" onClick={() => { act('findings.withdraw', { id: f.id }).catch(() => {}); }}>Take back</button>
            </div>
          ) : (
            <button key={f.id} className="frow" onClick={() => go({ tool: 'access', findingId: f.id })}>
              {f.status !== l.status && <Verdict v={f.status} />}
              <span className="chip id">Finding {f.id}</span>
              <span className="grow">{f.title}</span>
              <Icon name="right" size={14} />
            </button>
          ))}
        </div>
      )}
      <div className="ld-bar">
        <h3>{requests.length ? `${l.requests} request${l.requests === 1 ? '' : 's'}` : 'Requests'}</h3>
        {canConfirm && <button className="btn" onClick={() => open('confirm')}><Icon name="check" size={14} /> I verified this</button>}
        {l.requests > 0 && !stopped && <button className="btn" onClick={deeper}>Ask the agent to go deeper</button>}
        {primary && <button className="btn primary" onClick={primary.run}>{primary.label}</button>}
      </div>
      {requests.length ? (
        <table className="t fixed">
          <thead><tr><th style={{ width: 64 }}>Req</th><th style={{ width: '38%' }}>Request</th><th style={{ width: 72 }}>Status</th><th style={{ width: 96 }}>By</th>{requests.some((r) => r.identity) && <th style={{ width: 96 }}>As</th>}<th>Reason</th></tr></thead>
          <tbody>
            {requests.slice(0, 60).map((r) => (
              <tr key={r.id} className="click" onClick={() => go({ tool: 'traffic', requestId: r.id })}>
                <th scope="row" className="mono muted">{r.id}</th>
                <td className="cut" title={`${r.method} ${r.path}`}><code>{r.method} {r.path}</code></td>
                <td><Status code={r.status} error={r.error} /></td>
                <td className="cut" title={r.author} style={{ color: isAgent(r.author) ? 'var(--agent)' : 'var(--you)' }}>{isAgent(r.author) ? (r.author === 'agent:built-in' ? 'Agent' : r.author.replace('agent:', '')) : 'You'}</td>
                {requests.some((x) => x.identity) && <td className="cut" title={r.identity ? `Sent with ${r.identity}'s session` : 'No test user'}>{r.identity ?? ''}</td>}
                <td className="cut" title={r.reason ?? ''} style={{ color: 'var(--text2)' }}>{r.reason ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <div className="muted">No requests sent, so this does not count as tested.</div>}
      {requests.length > 60 && <div className="muted small">Showing the latest 60. All of them are in Traffic.</div>}
    </div>
  );
}
