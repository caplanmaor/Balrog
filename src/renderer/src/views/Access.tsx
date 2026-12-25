import { useEffect, useState } from 'react';
import { act, app, hostOf, time, toast, useLive } from '../api';
import type { ViewProps } from '../App';
import { HttpText, Pane, Verdict } from './shared';

export function AccessView({ nav, go }: ViewProps) {
  const [ids] = useLive<any[]>(() => act('access.identities'), ['access']);
  const [owner, setOwner] = useState('User A');
  const [other, setOther] = useState('User B');
  // Test users the agent signed in come first: the two empty defaults are only a starting point.
  const signedIn = (ids ?? []).filter((i) => Object.keys(i.hosts).length).map((i) => i.name as string);
  useEffect(() => {
    if (signedIn.length < 2 || signedIn.includes(owner) || signedIn.includes(other)) return;
    setOwner(signedIn[0]); setOther(signedIn[1]);
  }, [signedIn.join('|')]);
  const [cands] = useLive<any[]>(() => act('access.candidates', { owner, includeUnsafe: true }), ['traffic', 'access'], [owner]);
  const [last] = useLive<any>(() => act('access.lastRun'), ['access']);
  const [picked, setPicked] = useState<Set<number> | null>(null);
  const [running, setRunning] = useState(false);
  const [finding, setFinding] = useState<number | null>(nav.findingId ?? null);
  useEffect(() => { if (nav.findingId) setFinding(nav.findingId); }, [nav.findingId]);
  // Arriving from a lead: tick that lead's requests, and put what the run finds back on the lead.
  useEffect(() => {
    if (!nav.endpoint || !cands) return;
    // "/api/orders/{id}" matches any one segment in place of {id}; the owner's requests there are the ones worth replaying.
    const literal = (t: string) => t.replace(/[^A-Za-z0-9_/-]/g, (ch) => '\\' + ch);
    const shape = new RegExp('^' + nav.endpoint.split('{id}').map(literal).join('[^/?]+') + '/?(\\?.*)?$');
    const mine = cands.filter((c) => shape.test(c.path)).map((c) => c.id);
    if (mine.length) setPicked(new Set(mine));
  }, [nav.endpoint, cands]);

  // Read requests are ticked by default. Requests that change data are never ticked for you.
  const chosen = picked ?? new Set((cands ?? []).filter((c) => !c.changesData).map((c) => c.id));
  const toggle = (id: number) => { const s = new Set(chosen); if (s.has(id)) s.delete(id); else s.add(id); setPicked(s); };
  const unsafeChosen = (cands ?? []).filter((c) => c.changesData && chosen.has(c.id)).length;

  const run = async () => {
    if (unsafeChosen && !window.confirm(`${unsafeChosen} of the selected requests may change data. Replaying them as another user can alter or delete real records, and cannot be undone. Replay them?`)) return;
    setRunning(true);
    try {
      const out = await act('access.run', { requestIds: [...chosen], owner, other, includeUnsafe: unsafeChosen > 0 });
      const hit = out.results.filter((r: any) => r.verdict === 'confirmed').length;
      if (nav.leadId) for (const r of out.results) if (r.findingId) await act('leads.attachFinding', { findingId: r.findingId, leadId: nav.leadId }).catch(() => {});
      toast(hit ? `${hit} confirmed. Open the finding to see the proof.` : 'Run finished. Nothing was confirmed, which is not the same as safe.');
    } catch { /* toasted */ } finally { setRunning(false); }
  };
  const open = (profile: string) => act('browser.open', { profile }).catch(() => {});
  const names = [...new Set([...(signedIn.length >= 2 ? [] : ['User A', 'User B']), ...(ids ?? []).map((i) => i.name)])].filter((n) => signedIn.length < 2 || signedIn.includes(n) || n === owner || n === other);
  const ownerId = ids?.find((i) => i.name === owner);

  if (finding) return <FindingView id={finding} back={() => setFinding(null)} go={go} />;

  return (
    <div className="stack">
      <div className="steps">
        <div className="step">
          <h4>1. Sign in as two users</h4>
          <p className="muted small">Each browser has its own profile and trusts the Balrog certificate only in that window. Sign in here yourself, or give the agent two test accounts in the chat and it signs in for you.</p>
          <div className="row">
            {names.map((n) => {
              const id = ids?.find((i) => i.name === n);
              const hosts = id ? Object.keys(id.hosts) : [];
              const seen = Math.max(0, ...Object.values((id?.seenAt ?? {}) as Record<string, number>));
              const mins = seen ? Math.round((Date.now() - seen) / 60_000) : null;
              return (
                <div key={n} className="idcard">
                  <strong>{n}</strong>
                  <div className="muted small">{hosts.length ? `Signed in to ${hosts.slice(0, 3).join(', ')}${hosts.length > 3 ? ` +${hosts.length - 3}` : ''}` : 'Not signed in anywhere yet'}</div>
                  {hosts.length > 0 && mins !== null && <div className="muted small" title="Sessions run out. If replays come back skipped, sign in again.">Session from {mins < 1 ? 'just now' : mins < 90 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`}{id?.canSignInAgain ? ' · signs in again on its own' : ''}</div>}
                  <button className="btn small" onClick={() => open(n)}>Open browser</button>
                </div>
              );
            })}
          </div>
        </div>
        <div className="step">
          <h4>2. Use the app as the owner, then say what is theirs</h4>
          <p className="muted small">A finding is confirmed only when the other user receives something that belongs to the owner. Give one or more strings only the owner should see, such as their email.</p>
          <div className="row">
            <label>Owner <select value={owner} onChange={(e) => { setOwner(e.target.value); setPicked(null); }}>{names.map((n) => <option key={n}>{n}</option>)}</select></label>
            <label>Other user <select value={other} onChange={(e) => setOther(e.target.value)}>{names.map((n) => <option key={n}>{n}</option>)}</select></label>
            <Markers key={owner + (ownerId?.markers.join('|') ?? '')} name={owner} markers={ownerId?.markers ?? []} />
          </div>
        </div>
      </div>
      <div className="split grow">
        <Pane className="grow" title={<>3. Requests to replay ({chosen.size} selected){nav.leadId ? <span className="muted small" style={{ marginLeft: 8, fontWeight: 400 }}>results go on lead {nav.leadId}</span> : null}</>}
          actions={<button className="btn primary" disabled={running || !chosen.size || owner === other} onClick={run}>{running ? 'Replaying...' : `Replay as ${owner}, ${other} and signed out`}</button>}>
          <table className="grid">
            <thead><tr><th /><th>#</th><th>Method</th><th>Host</th><th>Path</th><th>Looks like an object ID</th></tr></thead>
            <tbody>
              {cands?.map((c) => (
                <tr key={c.id}>
                  <td><input type="checkbox" checked={chosen.has(c.id)} onChange={() => toggle(c.id)} /></td>
                  <td className="muted"><a className="ref" onClick={() => go({ tool: 'traffic', requestId: c.id })}>{c.id}</a></td>
                  <td>{c.method}{c.changesData && <span className="chip warn" title="May change data. Not selected unless you tick it.">writes</span>}</td>
                  <td>{hostOf(c)}</td><td className="path" title={c.path}>{c.path}</td>
                  <td>{c.objectIds.map((o: any, i: number) => <span key={i} className="chip id" title={o.where}>{o.name}={o.value.slice(0, 24)}</span>)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {cands && !cands.length && <div className="empty">Nothing recorded for {owner} yet. Open their browser and use the app.</div>}
        </Pane>
        <Pane className="grow" title="4. Results" actions={last && <span className="muted small">{last.owner} vs {last.other}{last.skippedUnsafe ? `, ${last.skippedUnsafe} write requests left out` : ''}</span>}>
          {!last && <div className="empty">No run yet.</div>}
          {last && (
            <table className="grid">
              <thead><tr><th>Verdict</th><th>Request</th><th>Why</th></tr></thead>
              <tbody>
                {last.results.map((r: any) => (
                  <tr key={r.requestId} className={r.findingId ? 'click' : ''} onClick={() => r.findingId && setFinding(r.findingId)}>
                    <td><Verdict v={r.verdict} /></td>
                    <td className="path" title={r.url}>{r.method} {new URL(r.url).pathname}</td>
                    <td className="wrap small">{r.reasons.join(' ')}</td>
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

function Markers({ name, markers }: { name: string; markers: string[] }) {
  const [text, setText] = useState(markers.join(', '));
  const save = () => act('access.setIdentity', { name, markers: text.split(',').map((s) => s.trim()).filter(Boolean) }).catch(() => {});
  return <label className="grow">Only {name} should see <input className="wide" value={text} placeholder="alice@example.com, 4111-account-number" onChange={(e) => setText(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && save()} /></label>;
}

/** Saves a report of the given findings, or of every confirmed one, to a file the tester picks. */
export async function exportReport(ids: number[] | undefined, name: string) {
  const r = await act('findings.report', ids ? { ids } : {});
  const where = await app('report.save', r.markdown, name);
  if (where) toast(`Report saved to ${where}`);
}

function Notes({ id, notes }: { id: number; notes: string }) {
  const [text, setText] = useState(notes);
  const save = () => { if (text !== notes) act('findings.annotate', { id, notes: text }).catch(() => {}); };
  return <textarea className="notes" rows={2} value={text} placeholder="Your notes: impact, who to tell, how to fix. They go in the report." onChange={(e) => setText(e.target.value)} onBlur={save} />;
}

function FindingView({ id, back, go }: { id: number; back: () => void; go: ViewProps['go'] }) {
  const [f] = useLive<any>(() => act('findings.get', { id }), ['findings'], [id]);
  const [busy, setBusy] = useState(false);
  if (!f) return <div className="empty">Loading...</div>;
  const last = f.evidence.retests?.[f.evidence.retests.length - 1];
  const severity: string = f.evidence.severity ?? ({ idor: 'high', stored: 'high', exposure: 'high', reflection: 'medium', redirect: 'low' } as Record<string, string>)[f.kind] ?? 'medium';
  const retest = () => { setBusy(true); act('findings.retest', { id }).then((r) => toast(`Retest: ${r.result}. ${r.why}`)).catch((e) => toast(String(e.message ?? e))).finally(() => setBusy(false)); };
  const exportIt = () => exportReport([id], f.title);
  const copyCurl = (requestId: number) => act('findings.curl', { requestId }).then((r) => navigator.clipboard.writeText(r.curl)).then(() => toast('Copied as a curl command. It holds the real session, so mind where you paste it.')).catch(() => toast('Could not copy.'));
  const labels: string[] = f.evidence.labels ?? [`As ${f.evidence.owner} (owner)`, `As ${f.evidence.other}`, 'Signed out'];
  return (
    <div className="stack">
      <div className="toolbar">
        <button className="btn small" onClick={back}>Back</button>
        <Verdict v={f.status} /><strong className="grow ellipsis">{f.title}</strong>
        <label className="small muted sev" title={f.evidence.severity ? 'Severity, as you set it' : 'Suggested from the kind of finding. Change it if you see it differently.'}>Severity{' '}
          <select value={severity} onChange={(e) => act('findings.annotate', { id, severity: e.target.value }).catch(() => {})}>{['critical', 'high', 'medium', 'low', 'info'].map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}</select>
        </label>
        {f.kind !== 'by-hand' && <button className="btn small" disabled={busy} onClick={retest} title="Send the same requests again and check whether the proof is still there, for example after a fix">{busy ? 'Retesting...' : 'Retest'}</button>}
        <button className="btn small" onClick={exportIt}>Export</button>
      </div>
      <div className="proof">
        <div><strong>Proof.</strong> {f.proof}</div>
        {f.status === 'needs_review' && <div className="muted">Not confirmed: no fixed rule proved the data belongs to the owner. Check the responses yourself.</div>}
        {f.agentOpinion && <div className="opinion"><strong>Agent opinion, not proof.</strong> {f.agentOpinion}</div>}
        {last && <div className={last.result === 'fixed' ? 'retest fixed' : last.result === 'still there' ? 'retest there' : 'retest'}><strong>Retested {time(last.ts)}: {last.result}.</strong> {last.why}</div>}
        <Notes key={id} id={id} notes={f.evidence.notes ?? ''} />
      </div>
      <div className="split grow three">
        {f.requests.map((r: any, i: number) => (
          <Pane key={r.id} className="grow" title={<>{labels[i]} <span className="muted small">{r.status ?? r.error}</span></>}
            actions={<><a className="ref small" onClick={() => copyCurl(r.id)}>copy as curl</a> <a className="ref small" onClick={() => go({ tool: 'traffic', requestId: r.id })}>request {r.id}</a></>}>
            <HttpText text={r.request} />
            <div className="divider" />
            <HttpText text={mark(r.response, f.evidence.markersFound)} />
          </Pane>
        ))}
      </div>
    </div>
  );
}

/** Brackets the owner's data in the response so the proof is easy to spot in plain text. */
const mark = (text: string, markers: string[]) => markers.reduce((t, m) => t.split(m).join(`\u27e6${m}\u27e7`), text);
