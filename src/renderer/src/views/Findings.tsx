import { useEffect, useState } from 'react';
import { act, app, hostOf, time, toast, useLive } from '../api';
import type { ViewProps } from '../App';
import { HttpText, RefChip, SEVERITIES, Severity, Status, Verdict, sevLabel, severityOf } from './shared';
import { Icon } from '../icons';

/** Saves a report of the given findings, or of every confirmed one, to a file the tester picks. */
export async function exportReport(ids: number[] | undefined, name: string) {
  const r = await act('findings.report', ids ? { ids } : {});
  const where = await app('report.save', r.markdown, name);
  if (where) toast(`Report saved to ${where}`);
}

const RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const KIND: Record<string, string> = { idor: 'Access control', stored: 'Stored input', exposure: 'Exposure', reflection: 'Reflected input', redirect: 'Open redirect', 'by-hand': 'Checked by hand', callback: 'Callback', leak: 'Data leak', 'prompt-leak': 'Prompt leak' };
/** The title without the request it was found on: the page shows that on its own line. */
const headingOf = (f: any) => String(f.title).replace(/: [A-Z]+ \S+$/, '') || f.title;
const statusOf = (f: any) => (f.kind === 'by-hand' ? 'byhand' : f.status);

/** Every finding in the project, most severe first. */
export function FindingsView({ nav, go }: ViewProps) {
  const [findings] = useLive<any[]>(() => act('findings.list'), ['findings']);
  const [open, setOpen] = useState<number | null>(nav.findingId ?? null);
  const [filter, setFilter] = useState<'all' | 'confirmed' | 'needs_review'>('all');
  useEffect(() => { setOpen(nav.findingId ?? null); }, [nav]);
  if (open) return <FindingView id={open} back={() => setOpen(null)} go={go} />;

  const all = findings ?? [];
  const shown = all.filter((f) => filter === 'all' || f.status === filter).sort((a, b) => RANK[severityOf(a)] - RANK[severityOf(b)] || b.id - a.id);
  const count = { all: all.length, confirmed: all.filter((f) => f.status === 'confirmed').length, needs_review: all.filter((f) => f.status === 'needs_review').length };
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Findings</h1>
          <p className="muted">Confirmed means a fixed rule proved it, or you checked it yourself. Everything else still needs your eyes.</p>
        </div>
        {count.confirmed > 0 && <button className="btn" onClick={() => { void exportReport(undefined, 'security-report'); }}><Icon name="export" size={14} />Export report</button>}
      </header>
      <div className="filters" role="group" aria-label="Filter">
        {([['all', 'All'], ['confirmed', 'Confirmed'], ['needs_review', 'Needs review']] as const).map(([k, label]) => (
          <button key={k} className={filter === k ? 'fpill on' : 'fpill'} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}<span className="n">{count[k]}</span></button>
        ))}
      </div>
      {!shown.length ? (
        <div className="blank">
          <Icon name="findings" size={22} />
          <b>{all.length ? 'Nothing matches this filter' : 'No findings yet'}</b>
          <span>{all.length ? 'Try another filter.' : 'A finding appears here when a proof rule passes, or when you confirm a lead yourself.'}</span>
          {!all.length && <button className="btn" onClick={() => go({ tool: 'agent' })}>Open Research</button>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th style={{ width: 96 }}>Severity</th><th style={{ width: 150 }}>Status</th><th style={{ width: 56 }}>#</th><th>Finding</th><th style={{ width: 150 }}>Kind</th><th style={{ width: 90 }}>Found</th></tr></thead>
            <tbody>
              {shown.map((f) => (
                <tr key={f.id} className="click" onClick={() => setOpen(f.id)}>
                  <td><Severity s={severityOf(f)} /></td>
                  <td><Verdict v={statusOf(f)} /></td>
                  <td className="mono muted">{f.id}</td>
                  <td className="wrap"><b className="ftitle">{f.title}</b></td>
                  <td className="muted">{KIND[f.kind] ?? f.kind}</td>
                  <td className="mono muted">{time(f.ts).slice(0, 5)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

type Tab = 'overview' | 'evidence' | 'raw' | 'notes';

export function FindingView({ id, back, go }: { id: number; back: () => void; go: ViewProps['go'] }) {
  const [f] = useLive<any>(() => act('findings.get', { id }), ['findings'], [id]);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('overview');
  const [which, setWhich] = useState(0);
  const [noting, setNoting] = useState(false);
  if (!f) return <div className="empty">Loading...</div>;

  const retests: any[] = f.evidence.retests ?? [];
  const last = retests[retests.length - 1];
  const severity = severityOf(f);
  const notes: string = f.evidence.notes ?? '';
  const requests: any[] = f.requests ?? [];
  const labels: string[] = f.evidence.labels ?? [`As ${f.evidence.owner} (owner)`, `As ${f.evidence.other}`, 'Signed out'];
  const first = requests[0];
  const retest = () => { setBusy(true); act('findings.retest', { id }).then((r) => toast(`Retest: ${r.result}. ${r.why}`)).catch((e) => toast(String(e.message ?? e))).finally(() => setBusy(false)); };
  const copyCurl = (requestId: number) => act('findings.curl', { requestId }).then((r) => navigator.clipboard.writeText(r.curl)).then(() => toast('Copied as a curl command. It holds the real session, so mind where you paste it.')).catch(() => toast('Could not copy.'));
  const saveNotes = (text: string) => { if (text !== notes) act('findings.annotate', { id, notes: text }).catch(() => {}); };
  const tabs: [Tab, string, number?][] = [['overview', 'Overview'], ['evidence', 'Evidence', requests.length], ['raw', 'Raw traffic'], ['notes', 'Notes', notes ? 1 : undefined]];
  const colHead = (r: any, i: number) => (
    <div className="ev-head">
      <span className="ev-who">{labels[i] ?? `Request ${r.id}`}</span>
      <Status code={r.status} error={r.error} />
      <span className="grow" />
      <button className="btn ghost small" title="Copy this request as a curl command. It holds the real session." onClick={() => copyCurl(r.id)}><Icon name="copy" size={13} />curl</button>
      <RefChip kind="request" label={`Request ${r.id}`} onClick={() => go({ tool: 'traffic', requestId: r.id })} />
    </div>
  );

  return (
    <div className="page finding">
      <header className="fhead">
        <nav className="crumbs" aria-label="Breadcrumb">
          <a onClick={() => go({ tool: 'agent' })}>Research</a><span>/</span><a onClick={back}>Findings</a><span>/</span><b>#{id}</b>
        </nav>
        <div className="fhead-row">
          <div className="fhead-main">
            <h1 title={f.title}>{first ? headingOf(f) : f.title}</h1>
            <div className="fbadges">
              <label className={`sevb sevsel sev-${severity}`} title={f.evidence.severity ? 'Severity, as you set it' : 'Suggested from the kind of finding. Change it if you see it differently.'}>
                <span className="sr">Severity</span>
                <select value={severity} onChange={(e) => act('findings.annotate', { id, severity: e.target.value }).catch(() => {})}>{SEVERITIES.map((s) => <option key={s} value={s}>{sevLabel(s)}</option>)}</select>
                <Icon name="down" size={12} />
              </label>
              <Verdict v={statusOf(f)} />
              <span className="chip id">#{id}</span>
              {f.leadId && <RefChip kind="lead" label={`Lead ${f.leadId}`} onClick={() => go({ tool: 'agent', leadId: f.leadId })} />}
            </div>
            {first && <div className="fendpoint"><span className="method">{first.method}</span><code title={first.path}>{first.path}</code>{first.host && <span className="muted">{hostOf(first)}</span>}</div>}
          </div>
          <div className="fhead-actions">
            {f.kind !== 'by-hand' && <button className="btn" disabled={busy} onClick={retest} title="Send the same requests again and check whether the proof is still there, for example after a fix"><Icon name="retest" size={14} className={busy ? 'spin' : ''} />{busy ? 'Retesting' : 'Retest'}</button>}
            <button className="btn" onClick={() => exportReport([id], f.title)}><Icon name="export" size={14} />Export</button>
          </div>
        </div>
        <div className="tabs2" role="tablist">
          {tabs.map(([k, label, n]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{label}{n ? <span className="n">{n}</span> : null}</button>)}
        </div>
      </header>

      {tab === 'overview' && (
        <div className="fbody narrow">
          <section className="fcard">
            <h3>Proof</h3>
            <p className="proof-text">{f.proof}</p>
            {f.status === 'needs_review' && <p className="callout"><Icon name="s-review" size={14} />Not confirmed: no fixed rule proved the data belongs to the owner. Check the responses yourself.</p>}
            {last && <p className={`callout ${last.result === 'fixed' ? 'good' : last.result === 'still there' ? 'bad' : ''}`}><Icon name="retest" size={14} /><span><b>Retested {time(last.ts)}: {last.result}.</b> {last.why}</span></p>}
          </section>
          {f.agentOpinion && (
            <section className="fcard opinion">
              <h3><Icon name="agent" size={13} />Agent opinion, not proof</h3>
              <p>{f.agentOpinion}</p>
            </section>
          )}
          {requests.length > 0 && (
            <section className="fcard">
              <h3>What was compared</h3>
              <div className="cmp">
                {requests.map((r, i) => (
                  <button key={r.id} className="cmp-row" onClick={() => { setWhich(i); setTab('evidence'); }}>
                    <span className="cmp-who">{labels[i] ?? `Request ${r.id}`}</span>
                    <Status code={r.status} error={r.error} />
                    <code className="grow ellipsis">{r.method} {r.path}</code>
                    <span className="mono muted">req {r.id}</span>
                    <Icon name="right" size={14} />
                  </button>
                ))}
              </div>
            </section>
          )}
          <section className="fcard">
            <h3>Notes</h3>
            {noting || notes
              ? <NoteEditor key={id} notes={notes} save={saveNotes} autoFocus={noting} rows={3} />
              : <button className="btn ghost add-note" onClick={() => setNoting(true)}><Icon name="plus" size={14} />Add note</button>}
          </section>
        </div>
      )}

      {tab === 'evidence' && (
        requests.length ? (
          <div className="ev-cols" style={{ gridTemplateColumns: `repeat(${requests.length}, minmax(300px, 1fr))` }}>
            {requests.map((r, i) => (
              <section key={r.id} className={`ev-col${which === i ? ' lit' : ''}`}>
                {colHead(r, i)}
                <div className="ev-scroll">
                  <HttpText text={r.request} fold title="Request" />
                  <HttpText text={r.response} fold marks={f.evidence.markersFound} title="Response" empty={r.error ?? 'No response'} />
                </div>
              </section>
            ))}
          </div>
        ) : <div className="blank"><Icon name="s-confirmed" size={22} /><b>Checked by hand</b><span>You confirmed this yourself, so there is no recorded comparison. The requests are on the lead.</span></div>
      )}

      {tab === 'raw' && (
        requests.length ? (
          <div className="raw">
            <div className="segmented" role="group" aria-label="Which request">
              {requests.map((r, i) => <button key={r.id} className={which === i ? 'on' : ''} aria-pressed={which === i} onClick={() => setWhich(i)}>{labels[i] ?? `Request ${r.id}`}</button>)}
            </div>
            {(() => { const r = requests[Math.min(which, requests.length - 1)]; return (
              <div className="raw-cols" key={r.id}>
                <section className="ev-col"><div className="ev-scroll"><HttpText text={r.request} raw title="Request" /></div></section>
                <section className="ev-col"><div className="ev-scroll"><HttpText text={r.response} raw marks={f.evidence.markersFound} title="Response" empty={r.error ?? 'No response'} /></div></section>
              </div>
            ); })()}
          </div>
        ) : <div className="blank"><b>No recorded traffic</b><span>This finding was confirmed by hand.</span></div>
      )}

      {tab === 'notes' && (
        <div className="fbody narrow">
          <section className="fcard">
            <h3>Your notes</h3>
            <NoteEditor key={id} notes={notes} save={saveNotes} rows={8} />
            <p className="muted small">Saved when you click away. Notes go in the exported report.</p>
          </section>
          {retests.length > 0 && (
            <section className="fcard">
              <h3>Retests</h3>
              {[...retests].reverse().map((r, i) => <p key={i} className={`callout ${r.result === 'fixed' ? 'good' : r.result === 'still there' ? 'bad' : ''}`}><Icon name="retest" size={14} /><span><b>{time(r.ts)}: {r.result}.</b> {r.why}</span></p>)}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function NoteEditor({ notes, save, rows, autoFocus }: { notes: string; save: (t: string) => void; rows: number; autoFocus?: boolean }) {
  const [text, setText] = useState(notes);
  return <textarea className="notes" rows={rows} autoFocus={autoFocus} value={text} placeholder="Impact, who to tell, how to fix. Notes go in the report." onChange={(e) => setText(e.target.value)} onBlur={() => save(text)} />;
}
