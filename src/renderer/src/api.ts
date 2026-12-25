import { useCallback, useEffect, useRef, useState } from 'react';

interface Bridge {
  action(name: string, params?: unknown): Promise<{ status: string; result?: any; message?: string; logId?: number; approvalId?: number }>;
  app(method: string, ...args: unknown[]): Promise<any>;
  on(cb: (event: any) => void): () => void;
  pathOf(file: File): string;
}
declare global { interface Window { balrog: Bridge } }

export type Nav = { tool: string; requestId?: number; tabId?: number; findingId?: number; leadId?: number; endpoint?: string };

const toastListeners = new Set<(msg: string) => void>();
export const toast = (msg: string) => toastListeners.forEach((l) => l(msg));
export const onToast = (l: (msg: string) => void) => { toastListeners.add(l); return () => { toastListeners.delete(l); }; };

/** Calls an action as the tester. Blocked and failed actions surface as a message, never silently. */
export async function act<T = any>(name: string, params?: unknown): Promise<T> {
  const r = await window.balrog.action(name, params);
  if (r.status !== 'ok') {
    const msg = r.message ?? r.status;
    toast(msg);
    throw new Error(msg);
  }
  return r.result as T;
}
export const app = (method: string, ...args: unknown[]) => window.balrog.app(method, ...args);

const listeners = new Set<(event: any) => void>();
let subscribed = false;
export function onEvent(l: (event: any) => void) {
  if (!subscribed) { subscribed = true; window.balrog.on((e) => listeners.forEach((x) => x(e))); }
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** Loads data and reloads it whenever one of the topics changes, whoever changed it. */
export function useLive<T>(load: () => Promise<T>, topics: string[], deps: unknown[] = []): [T | undefined, () => void] {
  const [data, setData] = useState<T>();
  const loadRef = useRef(load);
  loadRef.current = load;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reload = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      loadRef.current().then(setData).catch(() => { /* already toasted */ });
    }, 60);
  }, []);
  useEffect(() => {
    reload();
    return onEvent((e) => { if (e.type === 'changed' && e.topics.some((t: string) => topics.includes(t))) reload(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return [data, reload];
}

/** Targets named in free text: full URLs, or host:port / IP forms. Returned as scope rules with a URL to check each against the scope. */
export function targetsIn(text: string, prose = true): { label: string; url: string; rule: { host: string; port?: number } }[] {
  const out = new Map<string, { label: string; url: string; rule: { host: string; port?: number } }>();
  const re = /\bhttps?:\/\/[^\s"'<>)\]]+|\b(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d{2,5})?(?=[\s/,;)]|$)/gi;
  for (const m of text.matchAll(re)) {
    const raw = m[0].replace(/[.,;:]+$/, '');
    if (/^https?:\/\/(www\.)?github\.com\//i.test(raw)) continue; // a repository is source to read, not a target to send requests to
    // A bare word with a dot is only a target when it has a port or is an address; "shop.test" in prose is too easy to hit by accident.
    // In a field that only takes targets, a bare host such as staging.example.com is one.
    if (prose && !/^https?:/i.test(raw) && !/:\d+$/.test(raw) && !/^(localhost|\d)/i.test(raw)) continue;
    try {
      const u = new URL(/^https?:/i.test(raw) ? raw : `http://${raw}`);
      const label = u.port ? `${u.hostname}:${u.port}` : u.hostname;
      out.set(label, { label, url: `${u.protocol}//${u.host}/`, rule: u.port ? { host: u.hostname, port: Number(u.port) } : { host: u.hostname } });
    } catch { /* not a target */ }
  }
  return [...out.values()];
}
/** GitHub repository links in free text. */
export function reposIn(text: string): string[] {
  return [...new Set([...text.matchAll(/https:\/\/github\.com\/[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*/g)].map((m) => m[0].replace(/\.git$/, '').replace(/[.,;:]+$/, '')))];
}
/** Adds source code for the agent to read: a GitHub link is cloned, a dropped file or folder is added where it is. Says what happened. */
export async function addSource(from: string | File): Promise<boolean> {
  const r = typeof from === 'string' ? await app('source.clone', from) : await app('source.addPath', window.balrog.pathOf(from));
  if (r?.status !== 'ok') { toast(r?.message ?? 'Could not add that source.'); return false; }
  toast(`The agent can now read ${r.result.name}. It cannot change or run it.`);
  return true;
}
export async function pickSource(): Promise<boolean> {
  const r = await app('source.pick');
  if (!r) return false;
  if (r.status !== 'ok') { toast(r.message ?? 'Could not add that folder.'); return false; }
  toast(`The agent can now read ${r.result.name}. It cannot change or run it.`);
  return true;
}

/** The tester vouches for these targets: they go in scope, and the project is marked as permitted. Only ever called from a tester click. */
export async function allowTargets(rules: { host: string; port?: number }[]) {
  const scope = await act('scope.get');
  const have = new Set(scope.scope.include.map((r: any) => `${r.host}:${r.port ?? ''}`));
  const add = rules.filter((r) => !have.has(`${r.host}:${r.port ?? ''}`));
  if (add.length) await act('scope.set', { include: [...scope.scope.include, ...add], exclude: scope.scope.exclude });
  await act('project.confirmPermission');
}

export const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour12: false });
export const isAgent = (author: string) => author.startsWith('agent:');
/** A host as the tester thinks of it: with its port unless that is the usual one, so two local targets stay apart. */
export const hostOf = (r: { host: string; port?: number; scheme?: string }) => (!r.port || r.port === (r.scheme === 'http' ? 80 : 443) || (!r.scheme && (r.port === 80 || r.port === 443)) ? r.host : `${r.host}:${r.port}`);
const TOOL_NAMES: Record<string, string> = { sender: 'Request Sender', bulk: 'Bulk Sender', access: 'Access Tester', leads: 'Lead', findings: 'Finding', scope: 'Scope', task: 'Agent', traffic: 'Traffic', rules: 'Rule', intercept: 'Intercept', proxy: 'Proxy', browser: 'Browser', source: 'Source code', project: 'Project', history: 'History', approvals: 'Approval', decoder: 'Decoder', compare: 'Compare', sitemap: 'Site Map' };
const ACTION_NAMES: Record<string, string> = {
  'sender.send': 'Sent a request', 'sender.request': 'Sent a request', 'websocket.exchange': 'Talked over a WebSocket', 'access.saveSignIn': 'Saved how a test user signs in', 'access.signIn': 'Signed a test user in again', 'findings.proveStored': 'Proved stored input', 'callbacks.new': 'Made a callback address', 'callbacks.remove': 'Removed a callback address', 'findings.proveCallback': 'Proved the target contacts a given address', 'findings.proveLeak': 'Proved an assistant leaks data', 'findings.provePromptLeak': 'Proved hidden instructions can be read', 'findings.retest': 'Retested a finding', 'findings.proveRedirect': 'Proved an open redirect', 'sender.createTab': 'Opened a Request Sender tab', 'sender.updateTab': 'Edited a request', 'sender.closeTab': 'Closed a Request Sender tab', 'sender.setPins': 'Pinned fields',
  'bulk.save': 'Set up a Bulk Sender run', 'bulk.run': 'Ran Bulk Sender', 'bulk.stop': 'Stopped Bulk Sender', 'bulk.remove': 'Removed a Bulk Sender run',
  'access.run': 'Ran the Access Tester', 'access.adoptSession': 'Set up a test user', 'access.setIdentity': 'Edited a test user',
  'leads.add': 'Added a lead', 'leads.update': 'Updated a lead', 'leads.stop': 'Stopped a lead', 'leads.reopen': 'Reopened a lead', 'leads.remove': 'Removed a lead', 'leads.credit': 'Counted requests for a lead', 'leads.link': 'Linked two leads', 'leads.attachFinding': 'Put a finding on a lead', 'leads.moveUp': 'Moved a lead',
  'findings.proveReflection': 'Proved reflected input', 'findings.proveExposure': 'Proved an exposure', 'findings.confirmByHand': 'Confirmed by hand', 'findings.withdraw': 'Took back a confirmation', 'findings.setOpinion': 'Added an opinion',
  'scope.set': 'Changed the scope', 'scope.setSensitive': 'Changed sensitive endpoints', 'task.setMode': 'Changed how the agent works', 'task.setLimits': 'Changed the limits', 'task.setDepth': 'Changed the depth', 'task.setConfirmChanges': 'Changed asking before changes', 'task.takeOver': 'Took over', 'task.handBack': 'Handed back',
  'project.confirmPermission': 'Confirmed permission to test', 'project.setPassthrough': 'Changed hosts left alone', 'browser.open': 'Opened a browser', 'source.add': 'Added source code', 'source.remove': 'Removed source code', 'approvals.decide': 'Answered an approval', 'history.undo': 'Undid a change',
};
/** An action as the tester would say it. The internal name stays available as a tooltip. */
export const actionLabel = (name: string) => ACTION_NAMES[name] ?? (() => { const [tool, verb = ''] = name.split('.'); return `${TOOL_NAMES[tool] ?? tool}: ${verb.replace(/([A-Z])/g, ' $1').toLowerCase()}`; })();
