import { useEffect, useMemo, useRef, useState } from 'react';
import { act, addSource, allowTargets, app, pickSource, reposIn, targetsIn, onEvent, onToast, useLive, type Nav } from './api';
import { AgentView } from './views/Agent';
import { TrafficView } from './views/Traffic';
import { SenderView } from './views/Sender';
import { AccessView } from './views/Access';
import { BulkView } from './views/Bulk';
import { FindingsView, exportReport } from './views/Findings';
import { ProjectMenu } from './views/Projects';
import { SiteMapView, CallbacksView, DecoderView, CompareView, HistoryView } from './views/Tools';
import { SettingsView } from './views/Settings';
import { Icon, IconButton } from './icons';

// What the tester looks at all day sits at the top of the rail; the workbenches they reach for now and then sit under Tools.
const MAIN: { id: string; label: string }[] = [
  { id: 'agent', label: 'Research' }, { id: 'findings', label: 'Findings' }, { id: 'traffic', label: 'Traffic' }, { id: 'sitemap', label: 'Site map' }, { id: 'history', label: 'History' },
];
const TOOLS: { id: string; label: string }[] = [
  { id: 'sender', label: 'Request Sender' }, { id: 'bulk', label: 'Bulk Sender' }, { id: 'access', label: 'Access Tester' },
  { id: 'callbacks', label: 'Callbacks' }, { id: 'decoder', label: 'Decoder' }, { id: 'compare', label: 'Compare' },
];
const TOOL_TAB: Record<string, string> = { scope: 'settings', browser: 'access' };
const MODES: [string, string, string][] = [
  ['auto', 'Autonomous', 'The agent sends requests itself, only to targets in scope and inside the limits. Take over stops it at once.'],
  ['assist', 'Assisted', 'The agent drafts requests and waits for you to send them.'],
  ['manual', 'Read-only', 'The agent can read what was recorded but not act.'],
];

type Theme = 'dark' | 'light';
interface Command { id: string; label: string; hint?: string; icon: string; run: () => void }

export function App() {
  const [nav, setNav] = useState<Nav>({ tool: 'agent' });
  const [badges, setBadges] = useState<Record<string, string>>({});
  const [toasts, setToasts] = useState<{ id: number; msg: string }[]>([]);
  const [slim, setSlim] = useState(() => localStorage.getItem('balrog.rail') === 'slim');
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  const [palette, setPalette] = useState(false);
  const [task] = useLive<any>(() => act('task.get'), ['task']);
  const [info] = useLive<any>(() => app('info'), ['proxy']);
  const [agentState] = useLive<any>(() => app('agent.settings'), ['chat']);
  const [project, reloadProject] = useLive<any>(() => act('project.info'), ['settings']);
  const [waiting] = useLive<any[]>(() => act('approvals.list', { status: 'pending' }), ['approvals']);

  // The agent never switches tabs: it leaves a badge and the tester decides when to look.
  useEffect(() => onEvent((e) => {
    if (e.type !== 'badge') return;
    const tab = TOOL_TAB[e.tool] ?? e.tool;
    setBadges((b) => (tab === nav.tool ? b : { ...b, [tab]: `${e.author.replace('agent:', '')}: ${e.text}` }));
  }), [nav.tool]);
  useEffect(() => onToast((msg) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, msg }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 6000);
  }), []);
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('balrog.theme', theme); }, [theme]);

  // A finding has its own page now, wherever the link to it came from.
  const go = (n: Nav) => {
    const to = n.findingId && n.tool === 'access' ? { ...n, tool: 'findings' } : n;
    setNav(to); setPalette(false); setBadges((b) => { const { [to.tool]: _gone, ...rest } = b; return rest; });
  };
  const takenOver = !!task?.takenOver;
  const takeOver = () => act(takenOver ? 'task.handBack' : 'task.takeOver', takenOver ? { note: '' } : {}).catch(() => {});
  const toggleRail = () => setSlim((v) => { localStorage.setItem('balrog.rail', v ? 'wide' : 'slim'); return !v; });
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'F9') { e.preventDefault(); if (!takenOver) act('task.takeOver').catch(() => {}); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [takenOver]);

  const View = { agent: AgentView, findings: FindingsView, traffic: TrafficView, sitemap: SiteMapView, sender: SenderView, bulk: BulkView, access: AccessView, callbacks: CallbacksView, decoder: DecoderView, compare: CompareView, history: HistoryView, settings: SettingsView }[nav.tool] ?? AgentView;
  const item = (t: { id: string; label: string }) => (
    <button key={t.id} className={nav.tool === t.id ? 'nav-item active' : 'nav-item'} aria-current={nav.tool === t.id ? 'page' : undefined} title={slim ? t.label : undefined} onClick={() => go({ tool: t.id })}>
      <Icon name={t.id} />
      <span className="nav-label">{t.label}</span>
      {t.id === 'agent' && nav.tool !== 'agent' && !!waiting?.length && <span className="badge ask-badge" title="An agent is waiting for your approval">{waiting.length}</span>}
      {badges[t.id] && <span className="badge dot-badge" title={`An agent worked here. ${badges[t.id]}`} aria-label="An agent worked here" />}
    </button>
  );
  const mode: string = task?.mode ?? 'auto';
  const modeInfo = MODES.find((m) => m[0] === mode) ?? MODES[0];
  const status: [string, string] = agentState?.running ? ['working', 'Working'] : takenOver ? ['waiting', 'Paused'] : waiting?.length ? ['waiting', 'Waiting for you'] : ['idle', 'Idle'];
  const title = [...MAIN, ...TOOLS, { id: 'settings', label: 'Settings' }].find((t) => t.id === nav.tool)?.label ?? 'Research';

  const commands: Command[] = [
    ...[...MAIN, ...TOOLS, { id: 'settings', label: 'Settings' }].map((t) => ({ id: `go:${t.id}`, label: t.label, hint: 'Go to', icon: t.id, run: () => go({ tool: t.id }) })),
    { id: 'takeover', label: takenOver ? 'Hand back to the agent' : 'Take over from the agent', hint: takenOver ? undefined : 'F9', icon: takenOver ? 'play' : 'hand', run: takeOver },
    { id: 'theme', label: theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme', icon: theme === 'dark' ? 'sun' : 'moon', run: () => setTheme(theme === 'dark' ? 'light' : 'dark') },
    { id: 'rail', label: slim ? 'Show navigation labels' : 'Collapse the navigation', icon: 'panel', run: toggleRail },
    { id: 'report', label: 'Export a report of confirmed findings', icon: 'export', run: () => { void exportReport(undefined, 'security-report').catch(() => {}); } },
  ];

  const [target, setTarget] = useState('');
  const named = targetsIn(target, false);
  const repos = reposIn(target);
  const [sources] = useLive<any[]>(() => act('source.list'), ['source']);
  const [busy, setBusy] = useState(false);
  const begin = async () => {
    setBusy(true);
    try {
      for (const r of repos) await addSource(r);
      await allowTargets(named.map((t) => t.rule));
      reloadProject();
    } catch { /* already shown */ } finally { setBusy(false); }
  };
  // A folder dropped anywhere on the window becomes source the agent can read.
  const drop = (e: React.DragEvent) => {
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    e.preventDefault();
    void (async () => { for (const f of files.slice(0, 5)) await addSource(f); })();
  };

  return (
    <div className={slim ? 'app slim' : 'app'} onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={drop}>
      <aside className="rail">
        <div className="brand">
          <svg aria-hidden="true" width="22" height="22" viewBox="0 0 22 22"><rect width="22" height="22" rx="6" fill="var(--accent-solid)" /><circle cx="11" cy="12.6" r="4.2" fill="#fff" /></svg>
          <span className="nav-label">Balrog</span>
        </div>
        <nav className="rail-nav" aria-label="Main">
          {MAIN.map(item)}
          <div className="rail-head"><span className="nav-label">Tools</span></div>
          {TOOLS.map(item)}
        </nav>
        <div className="rail-foot">
          {item({ id: 'settings', label: 'Settings' })}
          <button className="nav-item" title={slim ? 'Show labels' : undefined} aria-label={slim ? 'Show navigation labels' : 'Collapse the navigation'} onClick={toggleRail}><Icon name="panel" /><span className="nav-label">Collapse</span></button>
        </div>
      </aside>

      <div className="shell">
        <header className="topbar">
          <div className="topbar-left">
            <ProjectMenu proxyDown={!!info && !info.proxy.running} agentRunning={!!agentState?.running} onScope={() => go({ tool: 'settings' })} />
            <span className="crumb-sep" aria-hidden="true">/</span>
            <span className="crumb-here">{title}</span>
            {sources?.length ? <span className="chip" title={`The agent can read: ${sources.map((s) => s.name).join(', ')}`}><Icon name="code" size={12} />code</span> : null}
          </div>
          <div className="controls">
            <button className="kbtn" onClick={() => setPalette(true)} title="Jump to a view or run a command"><Icon name="search" size={14} /><span>Search</span><kbd>Ctrl K</kbd></button>
            <div className="agentctl tw">
              <span className={`astatus ${status[0]}`}><span className={`adot ${status[0]}${agentState?.running ? ' pulse' : ''}`} aria-hidden="true" />{status[1]}</span>
              <label className="amode">
                <span className="sr">How the agent works</span>
                <select value={mode} onChange={(e) => act('task.setMode', { mode: e.target.value }).catch(() => {})}>{MODES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
                <Icon name="down" size={12} />
              </label>
              <button className={takenOver ? 'atake on' : 'atake'} onClick={takeOver} title={takenOver ? 'Let the agent continue. It is told what you changed and sent.' : 'Stop new agent requests now (F9). Every tab stays as it is.'}>
                <Icon name={takenOver ? 'play' : 'hand'} size={14} />{takenOver ? 'Hand back' : 'Take over'}
              </button>
              <div className="tip right">
                {takenOver ? 'You took over. Hand back to let it continue.' : modeInfo[2]}<br />
                <span className="dim">{task?.limits ? `Agent requests ${task.used.requests} / ${task.limits.maxRequests}` : 'No request limit set'} · {info?.proxy.running ? `Proxy on :${info.proxy.port}` : 'Proxy off'}</span>
              </div>
            </div>
            <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
          </div>
        </header>
        {takenOver && <div className="banner"><Icon name="hand" size={14} />You have taken over. No agent requests are being sent. Tabs are as the agent left them.</div>}
        <main className={nav.tool === 'agent' ? 'view flush' : 'view'}><View nav={nav} go={go} /></main>
      </div>

      <div className="toasts">{toasts.map((t) => <div key={t.id} className="toast">{t.msg}</div>)}</div>
      {palette && <Palette commands={commands} close={() => setPalette(false)} />}
      {project && !project.permissionConfirmed && (
        <div className="modal-back">
          <div className="modal">
            <h2>What are you testing?</h2>
            <p>Balrog sends real requests to real systems. Only test targets you own or have written permission to test, and follow the rules of any bug bounty program, including its limits on automated testing.</p>
            <label className="muted small" htmlFor="first-target">A URL or host to test, a GitHub link, or both</label>
            <input id="first-target" autoFocus value={target} placeholder="https://staging.example.com   https://github.com/owner/repo" onChange={(e) => setTarget(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (named.length || repos.length) && !busy) void begin(); }} />
            <div className="dropzone">
              <span>{sources?.length ? <>The agent can read <b>{sources.map((s) => s.name).join(', ')}</b>.</> : 'Have the code? Drop a folder here, or'}</span>
              <button className="btn small" onClick={() => void pickSource()}>{sources?.length ? 'Add another folder' : 'Choose a folder'}</button>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn primary" disabled={busy || (!named.length && !repos.length && !sources?.length)} onClick={() => void begin()}>
                {busy ? 'Cloning\u2026' : named.length ? `I have permission to test ${named.map((t) => t.label).join(', ')}` : repos.length || sources?.length ? 'Start with the code only' : 'I have permission to test this target'}
              </button>
              <button className="btn ghost" onClick={() => act('project.confirmPermission').then(reloadProject)}>Set this up later</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Ctrl+K: type to find a view or a command, arrows to move, Enter to run. */
function Palette({ commands, close }: { commands: Command[]; close: () => void }) {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return commands.filter((c) => words.every((w) => c.label.toLowerCase().includes(w)));
  }, [q, commands]);
  useEffect(() => { setAt(0); }, [q]);
  useEffect(() => { list.current?.children[at]?.scrollIntoView({ block: 'nearest' }); }, [at]);
  const run = (c?: Command) => { if (c) { close(); c.run(); } };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); run(shown[at]); }
  };
  return (
    <div className="modal-back top" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <div className="palette-in"><Icon name="search" /><input autoFocus value={q} placeholder="Go to a view or run a command" aria-label="Search commands" onChange={(e) => setQ(e.target.value)} onKeyDown={key} /><kbd>Esc</kbd></div>
        <div className="palette-list" ref={list} role="listbox">
          {shown.map((c, i) => (
            <button key={c.id} role="option" aria-selected={i === at} className={i === at ? 'on' : ''} onMouseEnter={() => setAt(i)} onClick={() => run(c)}>
              <Icon name={c.icon} /><span className="grow">{c.label}</span>{c.hint && <span className="hint">{c.hint}</span>}
            </button>
          ))}
          {!shown.length && <div className="palette-none">Nothing matches "{q}"</div>}
        </div>
      </div>
    </div>
  );
}

export interface ViewProps { nav: Nav; go: (n: Nav) => void }
