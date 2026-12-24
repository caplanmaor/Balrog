import { useCallback, useEffect, useRef, useState } from 'react';

interface Bridge {
  action(name: string, params?: unknown): Promise<{ status: string; result?: any; message?: string; logId?: number; approvalId?: number }>;
  app(method: string, ...args: unknown[]): Promise<any>;
  on(cb: (event: any) => void): () => void;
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

export const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour12: false });
export const isAgent = (author: string) => author.startsWith('agent:');
