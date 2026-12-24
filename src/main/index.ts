import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { BrowserLauncher, Engine, McpServer, Proxy, TESTER, TokenStore, findBrowser } from '../core/index.js';
import { BuiltInAgent } from './agent.js';
import { installTlsCompat } from './tlsCompat.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let win: BrowserWindow | null = null;

async function listenWithFallback(start: (port: number) => Promise<void>, preferred: number) {
  try { await start(preferred); } catch { await start(0); }
}

async function main() {
  installTlsCompat();
  await app.whenReady();
  const dataDir = app.getPath('userData');
  const projectsDir = path.join(dataDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });

  const engine = new Engine(path.join(projectsDir, 'default.balrog'));
  const proxy = new Proxy(engine, dataDir);
  const tokens = new TokenStore(dataDir);
  const mcp = new McpServer(engine, tokens);
  const agent = new BuiltInAgent(engine, dataDir);
  engine.services.proxy = proxy;
  engine.services.browser = new BrowserLauncher(proxy, path.join(dataDir, 'profiles'));

  const startup: string[] = [];
  await listenWithFallback((p) => proxy.start(p), 8080).catch((e) => startup.push(`Proxy did not start: ${e.message}`));
  await listenWithFallback((p) => mcp.start(p), 8765).catch((e) => startup.push(`MCP server did not start: ${e.message}`));

  engine.on('event', (event) => win?.webContents.send('event', event));

  // The interface is one more caller of the action layer, always as the tester.
  ipcMain.handle('action', (_e, name: string, params: unknown) => engine.dispatch(TESTER, name, params));

  const appApi: Record<string, (...args: any[]) => unknown> = {
    info: () => ({
      version: app.getVersion(), proxy: proxy.status(), mcpPort: mcp.port, caCertPath: proxy.caCertPath(), browser: findBrowser()?.name ?? null,
      startup, platform: process.platform,
    }),
    'tokens.list': () => tokens.list(),
    'tokens.create': (name: string) => tokens.create(name),
    'tokens.revoke': (name: string) => tokens.revoke(name),
    'agent.settings': () => agent.settings(),
    'agent.setKey': (key: string) => agent.setKey(key),
    'agent.setProvider': (p: 'openrouter' | 'anthropic') => agent.setProvider(p),
    'agent.setModel': (model: string) => agent.setModel(model),
    'agent.models': () => agent.models(),
    'agent.chat': () => agent.chat(),
    'agent.say': (text: string) => { void agent.say(text); },
    'agent.stop': () => agent.stop(),
    'agent.clear': () => agent.clear(),
    showCaCert: () => shell.showItemInFolder(proxy.caCertPath()),
  };
  ipcMain.handle('app', async (_e, method: string, ...args: unknown[]) => {
    const fn = appApi[method];
    if (!fn) throw new Error(`Unknown app method: ${method}`);
    return fn(...args);
  });

  // Taking over also interrupts the built-in agent mid-thought.
  engine.on('event', (event: { type: string; topics?: string[] }) => {
    if (event.type === 'changed' && event.topics?.includes('task') && engine.task.takenOver) agent.stop();
  });

  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600, backgroundColor: '#F6F7F9', title: 'Balrog', autoHideMenuBar: true,
    webPreferences: { preload: path.join(here, '../preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // The window shows only the app itself. Target content is never loaded here: it opens in the separate test browser.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env['ELECTRON_RENDERER_URL']) await win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  else await win.loadFile(path.join(here, '../renderer/index.html'));

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { void proxy.stop(); void mcp.stop(); });
}

main().catch((err) => { console.error(err); app.exit(1); });
