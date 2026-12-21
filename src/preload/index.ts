import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('balrog', {
  /** Every tool in the interface goes through the same action layer the agents use. */
  action: (name: string, params?: unknown) => ipcRenderer.invoke('action', name, params),
  /** App-level controls that are never exposed to agents: model key, MCP tokens, chat. */
  app: (method: string, ...args: unknown[]) => ipcRenderer.invoke('app', method, ...args),
  on: (cb: (event: unknown) => void) => {
    const listener = (_e: unknown, event: unknown) => cb(event);
    ipcRenderer.on('event', listener);
    return () => ipcRenderer.removeListener('event', listener);
  },
});
