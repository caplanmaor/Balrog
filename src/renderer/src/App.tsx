import { useEffect, useRef, useState } from 'react';
import { act, addSource, allowTargets, app, pickSource, reposIn, targetsIn, onEvent, onToast, useLive, type Nav } from './api';
import { AgentView } from './views/Agent';
import { TrafficView } from './views/Traffic';
import { SenderView } from './views/Sender';
import { AccessView } from './views/Access';
import { BulkView } from './views/Bulk';
import { ProjectMenu } from './views/Projects';
import { SiteMapView, CallbacksView, DecoderView, CompareView, HistoryView } from './views/Tools';
import { SettingsView } from './views/Settings';

// What the tester looks at all day sits in the bar; the workbenches they reach for now and then sit under Tools.
const MAIN: { id: string; label: string }[] = [
  { id: 'agent', label: 'Research' }, { id: 'traffic', label: 'Traffic' }, { id: 'sitemap', label: 'Site map' }, { id: 'history', label: 'History' },
];
const TOOLS: { id: string; label: string }[] = [
  { id: 'sender', label: 'Request Sender' }, { id: 'bulk', label: 'Bulk Sender' }, { id: 'access', label: 'Access Tester' },
  { id: 'callbacks', label: 'Callbacks' }, { id: 'decoder', label: 'Decoder' }, { id: 'compare', label: 'Compare' },
];
const TOOL_TAB: Record<string, string> = { findings: 'access', scope: 'settings', browser: 'access' };
const MODE: Record<string, [string, string]> = {
  auto: ['Agent runs on its own', 'It sends requests itself, only to targets in scope and inside the limits. Take over stops it at once.'],
  assist: ['Agent prepares, you send', 'It drafts requests and waits for you to send them. Change this in Settings.'],
  manual: ['Agent only reads', 'It can read what was recorded but not act. Change this in Settings.'],
};

export function App() {
  const [nav, setNav] = useState<Nav>({ tool: 'agent' });
  const [badges, setBadges] = useState<Record<string, string>>({});
  const [toasts, setToasts] = useState<{ id: number; msg: string }[]>([]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  const [task] = useLive<any>(() => act('task.get'), ['task']);
  const [info] = useLive<any>(() => app('info'), ['proxy']);
  const [agentState] = useLive<any>(() => app('agent.settings'), ['chat']);
  const [scope] = useLive<any>(() => act('scope.get'), ['scope', 'settings', 'task']);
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
  useEffect(() => {
    if (!toolsOpen) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !toolsRef.current?.contains(e.target as Node)) setToolsOpen(false);
    };
    window.addEventListener('mousedown', close); window.addEventListener('keydown', close);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', close); };
  }, [toolsOpen]);

  const go = (n: Nav) => { setNav(n); setToolsOpen(false); setBadges((b) => { const { [n.tool]: _gone, ...rest } = b; return rest; }); };
  const takeOver = () => act(task?.takenOver ? 'task.handBack' : 'task.takeOver', task?.takenOver ? { note: '' } : {}).catch(() => {});
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'F9') { e.preventDefault(); if (!task?.takenOver) act('task.takeOver').catch(() => {}); } };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [task?.takenOver]);

  const View = { agent: AgentView, traffic: TrafficView, sitemap: SiteMapView, sender: SenderView, bulk: BulkView, access: AccessView, callbacks: CallbacksView, decoder: CallbacksView, DecoderView, compare: CompareView, history: HistoryView, settings: SettingsView }[nav.tool] ?? AgentView;
  const tab = (t: { id: string; label: string }) => (
    <button key={t.id} className={nav.tool === t.id ? 'tab active' : 'tab'} aria-current={nav.tool === t.id ? 'page' : undefined} onClick={() => go({ tool: t.id })}>
      {t.label}
      {t.id === 'agent' && nav.tool !== 'agent' && !!waiting?.length && <span className="badge ask-badge" title="An agent is waiting for your approval">{waiting.length} waiting</span>}
      {badges[t.id] && <span className="badge dot-badge" title={`An agent worked here. ${badges[t.id]}`} aria-label="An agent worked here" />}
    </button>
  );
  const activeTool = TOOLS.find((t) => t.id === nav.tool);
  const toolBadges = TOOLS.filter((t) => badges[t.id]).length;
  const rule = scope?.scope.include[0];
  const mode: string = task?.mode ?? 'auto';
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
    <div className="app" onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={drop}>
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9" fill="#3B5BFF" /><circle cx="10" cy="12" r="4" fill="#fff" /></svg>
            Balrog
          </div>
          <nav className="tabs" aria-label="Main">
            {MAIN.map(tab)}
            <div className="menu-wrap" ref={toolsRef}>
              <button className={activeTool ? 'tab active' : 'tab'} aria-expanded={toolsOpen} onClick={() => setToolsOpen(!toolsOpen)}>
                {activeTool ? activeTool.label : 'Tools'} ▾
                {toolBadges > 0 && !toolsOpen && <span className="badge dot-badge" title="An agent worked in one of these tools" aria-label="An agent worked in one of these tools" />}
              </button>
              {toolsOpen && <div className="menu">{TOOLS.map(tab)}</div>}
            </div>
          </nav>
        </div>
        <div className="controls">
          <ProjectMenu proxyDown={!!info && !info.proxy.running} agentRunning={!!agentState?.running} onScope={() => go({ tool: 'settings' })} />
          {sources?.length ? <span className="chip" title={`The agent can read: ${sources.map((s) => s.name).join(', ')}`}>code</span> : null}
          <div className="tw">
            <button className="tab agent-mode" onClick={() => go({ tool: 'settings' })}><span className={!task?.takenOver && mode === 'auto' ? 'dot agent' : 'dot off'} />{task?.takenOver ? 'Agent paused' : MODE[mode][0]}</button>
            <div className="tip right">
              {task?.takenOver ? 'You took over. Hand back to let it continue.' : MODE[mode][1]}<br />
              <span className="dim">{task?.limits ? `Agent requests ${task.used.requests} / ${task.limits.maxRequests}` : 'No request limit set'} · {info?.proxy.running ? `Proxy on :${info.proxy.port}` : 'Proxy off'}</span>
            </div>
          </div>
          <button className={task?.takenOver ? 'btn primary big' : 'btn big'} onClick={takeOver} title={task?.takenOver ? 'Let the agent continue. It is told what you changed and sent.' : 'Stop new agent requests now (F9). Every tab stays as it is.'}>
            {task?.takenOver ? 'Hand back' : 'Take over'}
          </button>
          <button className={nav.tool === 'settings' ? 'tab active' : 'tab'} onClick={() => go({ tool: 'settings' })}>Settings</button>
        </div>
      </header>
      {task?.takenOver && <div className="banner">You have taken over. No agent requests are being sent. Tabs are as the agent left them.</div>}
      <main className={nav.tool === 'agent' ? 'view flush' : 'view'}><View nav={nav} go={go} /></main>
      <div className="toasts">{toasts.map((t) => <div key={t.id} className="toast">{t.msg}</div>)}</div>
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
              <button className="btn primary big" disabled={busy || (!named.length && !repos.length && !sources?.length)} onClick={() => void begin()}>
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

export interface ViewProps { nav: Nav; go: (n: Nav) => void }
