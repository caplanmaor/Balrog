import { useEffect, useRef, useState } from 'react';
import { app, toast, useLive } from '../api';

interface Project { createdAt: number; id: string; name: string | null; target: string | null; lastOpened: number; current: boolean }

const ago = (ts: number) => {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 2) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  const d = Math.round(m / 1440);
  return d < 30 ? `${d} day${d === 1 ? '' : 's'} ago` : new Date(ts).toLocaleDateString();
};
export const projectTitle = (p: { name: string | null; target: string | null; n?: number }) => `${p.name ?? p.target ?? 'New project'}${p.n && p.n > 1 ? ` (${p.n})` : ''}`;
/** Numbers projects that would otherwise show the same title, oldest first. */
const numbered = <T extends { id: string; name: string | null; target: string | null; createdAt: number }>(ps: T[]): (T & { n: number })[] => {
  const seen = new Map<string, number>();
  const order = new Map([...ps].sort((a, b) => a.createdAt - b.createdAt).map((p) => { const k = projectTitle(p); seen.set(k, (seen.get(k) ?? 0) + 1); return [p.id, seen.get(k)!] as const; }));
  return ps.map((p) => ({ ...p, n: order.get(p.id)! }));
};

/**
 * The project switcher in the header. One project is open at a time: opening another stops the agent here
 * and shows the other project as it was left.
 */
export function ProjectMenu({ proxyDown, agentRunning, onScope }: { proxyDown: boolean; agentRunning: boolean; onScope: () => void }) {
  const [raw] = useLive<Project[]>(() => app('projects.list'), ['projects', 'scope', 'source']);
  const projects = raw ? numbered(raw) : raw;
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) { setRenaming(null); setDeleting(null); return; }
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close); window.addEventListener('keydown', close);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', close); };
  }, [open]);

  const current = projects?.find((p) => p.current);
  const fail = (e: unknown) => { setBusy(false); toast(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e)); };
  // The window reloads on the other project, so there is nothing to tidy up here after a switch.
  const switchTo = (id: string) => { setBusy(true); app('projects.open', id).catch(fail); };
  const create = () => { setBusy(true); app('projects.create').catch(fail); };
  const saveName = (id: string) => { app('projects.rename', id, name).catch(fail); setRenaming(null); };

  return (
    <div className="menu-wrap" ref={ref}>
      <button className="target tab" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)} title="Projects. One is open at a time.">
        {proxyDown && <span className="dot" title="The proxy is stopped" />}
        <b>{current ? projectTitle(current) : 'Project'}</b>
        {current?.name && current.target && <span className="mono">{current.target}</span>}
        <span aria-hidden>▾</span>
      </button>
      {open && (
        <div className="menu projects" role="menu">
          <div className="menu-label">Projects</div>
          <div className="plist">
            {projects?.map((p) => (
              <div key={p.id} className={p.current ? 'prow current' : 'prow'}>
                {renaming === p.id ? (
                  <input autoFocus value={name} placeholder={p.target ?? 'Project name'} onChange={(e) => setName(e.target.value)} onBlur={() => saveName(p.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter') saveName(p.id); if (e.key === 'Escape') { e.stopPropagation(); setRenaming(null); } }} />
                ) : deleting === p.id ? (
                  <>
                    <span className="pmain"><b>Delete {projectTitle(p)}?</b><span className="psub wrap">Its traffic, findings and chat are gone for good.</span></span>
                    <button className="btn danger small" onClick={() => { app('projects.remove', p.id).catch(fail); setDeleting(null); }}>Delete</button>
                    <button className="btn ghost small" onClick={() => setDeleting(null)}>Keep</button>
                  </>
                ) : (
                  <>
                    <button className="pmain" role="menuitem" disabled={busy} onClick={() => (p.current ? setOpen(false) : switchTo(p.id))}>
                      <b>{projectTitle(p)}</b>
                      <span className="psub">{p.current ? 'Open now' : ago(p.lastOpened)}{p.name && p.target ? ` \u00b7 ${p.target}` : ''}</span>
                    </button>
                    <button className="pact" title="Rename" aria-label={`Rename ${projectTitle(p)}`} onClick={() => { setName(p.name ?? ''); setRenaming(p.id); }}>Rename</button>
                    {!p.current && <button className="pact" title="Delete this project" aria-label={`Delete ${projectTitle(p)}`} onClick={() => setDeleting(p.id)}>Delete</button>}
                  </>
                )}
              </div>
            ))}
          </div>
          {agentRunning && <div className="menu-note">The agent is working here. Opening another project stops it.</div>}
          <div className="menu-foot">
            <button className="btn" disabled={busy} onClick={create}>New project</button>
            <button className="btn ghost" onClick={() => { setOpen(false); onScope(); }}>Targets and scope</button>
          </div>
        </div>
      )}
    </div>
  );
}
