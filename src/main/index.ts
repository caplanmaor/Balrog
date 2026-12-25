import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { isGithubUrl, sourceName } from '../core/source.js';
import { BrowserLauncher, Callbacks, Engine, McpServer, Projects, Proxy, TESTER, TokenStore, findBrowser } from '../core/index.js';
import { BuiltInAgent } from './agent.js';
import { installTlsCompat } from './tlsCompat.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let win: BrowserWindow | null = null;

async function listenWithFallback(start: (port: number) => Promise<void>, preferred: number) {
  try { await start(preferred); } catch { await start(0); }
}

async function main() {
  installTlsCompat();
  // Windows groups taskbar windows, and picks their icon, by this id. Without it the app shows as Electron.
  if (process.platform === 'win32') app.setAppUserModelId('dev.balrog.app');
  await app.whenReady();
  if (process.platform === 'darwin') app.dock?.setIcon(path.join(app.getAppPath(), 'resources', 'icon.png'));
  const dataDir = app.getPath('userData');
  const projects = new Projects(dataDir);
  const engine = new Engine(projects.pathOf(projects.open(projects.current.id).id));
  // The name an outside agent sees for the open project. A rename or a new target changes the name, not the id.
  const nameProject = () => { const p = projects.current; engine.project = { id: p.id, name: p.name ?? p.target ?? 'New project' }; };
  nameProject();
  const proxy = new Proxy(engine, dataDir);
  const tokens = new TokenStore(dataDir);
  const mcp = new McpServer(engine, tokens);
  const callbacks = new Callbacks(engine);
  const agent = new BuiltInAgent(engine, dataDir);
  engine.services.proxy = proxy;
  // Earlier versions kept one set of browser profiles for the one project there was.
  const oldProfiles = path.join(dataDir, 'profiles');
  if (fs.existsSync(oldProfiles) && !fs.existsSync(projects.profilesOf(projects.current.id))) { try { fs.renameSync(oldProfiles, projects.profilesOf(projects.current.id)); } catch { /* in use: leave it */ } }
  const browser = new BrowserLauncher(proxy, projects.profilesOf(projects.current.id));
  engine.services.browser = browser;
  const targetOf = () => { const r = engine.scope.include[0]; return r ? `${r.host}${r.port ? `:${r.port}` : ''}${engine.scope.include.length > 1 ? ` +${engine.scope.include.length - 1}` : ''}` : engine.store.kvGet<{ name: string }[]>('sources', [])[0]?.name ?? null; };
  /** One project is open at a time: the agent and anything in flight stop, then everything points at the other project. */
  const openProject = async (id: string) => {
    projects.note(targetOf());
    await agent.quiesce();
    proxy.reset();
    engine.open(projects.pathOf(projects.open(id).id));
    nameProject();
    browser.profilesDir = projects.profilesOf(id);
    agent.reload();
    win?.webContents.reload();
  };

  const startup: string[] = [];
  await listenWithFallback((p) => proxy.start(p), 8080).catch((e) => startup.push(`Proxy did not start: ${e.message}`));
  await listenWithFallback((p) => callbacks.start(p), 8790).catch((e) => startup.push(`Callbacks did not start: ${e.message}`));
  await listenWithFallback((p) => mcp.start(p), 8765).catch((e) => startup.push(`MCP server did not start: ${e.message}`));

  engine.on('event', (event: { type: string; topics?: string[] }) => {
    if (event.type === 'changed' && event.topics?.some((t) => t === 'scope' || t === 'source')) { projects.note(targetOf()); nameProject(); event.topics.push('projects'); }
    win?.webContents.send('event', event);
  });

  // The interface is one more caller of the action layer, always as the tester.
  ipcMain.handle('action', (_e, name: string, params: unknown) => engine.dispatch(TESTER, name, params));

  const appApi: Record<string, (...args: any[]) => unknown> = {
    info: () => ({
      version: app.getVersion(), proxy: proxy.status(), mcpPort: mcp.port, caCertPath: proxy.caCertPath(), browser: findBrowser()?.name ?? null,
      startup, platform: process.platform,
    }),
    'projects.list': () => { projects.note(targetOf()); return projects.list(); },
    'projects.create': async (name?: string) => { const p = projects.create(name); await openProject(p.id); return p; },
    'projects.open': async (id: string) => { if (id !== projects.current.id) await openProject(id); },
    'projects.rename': (id: string, name: string) => { projects.rename(id, name); nameProject(); engine.changed('projects'); },
    'projects.remove': (id: string) => { projects.remove(id); engine.changed('projects'); },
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
    /** Saves a report where the tester chooses. Returns the path, or null when they cancel. */
    'report.save': async (markdown: string, name: string) => {
      const r = await dialog.showSaveDialog(win!, { title: 'Save the report', defaultPath: `${String(name).replace(/[^\w.-]+/g, '-').slice(0, 60) || 'report'}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }] });
      if (r.canceled || !r.filePath) return null;
      fs.writeFileSync(r.filePath, String(markdown), 'utf8');
      return r.filePath;
    },
    'source.pick': async () => {
      const r = await dialog.showOpenDialog(win!, { title: 'Source code for the agent to read', properties: ['openDirectory'] });
      if (r.canceled || !r.filePaths[0]) return null;
      return engine.dispatch(TESTER, 'source.add', { path: r.filePaths[0] });
    },
    'source.addPath': (p: string) => engine.dispatch(TESTER, 'source.add', { path: fs.statSync(p).isDirectory() ? p : path.dirname(p) }),
    /** Clones a public GitHub repository, newest commit only, into the app's own folder. Nothing in it is built or run. */
    'source.clone': async (url: string) => {
      const clean = String(url).trim().replace(/\/$/, '');
      if (!isGithubUrl(clean)) return { status: 'error', message: 'Give a link of the form https://github.com/owner/repository.' };
      const dest = path.join(dataDir, 'sources', sourceName(clean));
      if (!fs.existsSync(path.join(dest, '.git'))) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.rmSync(dest, { recursive: true, force: true });
        const failed = await new Promise<string | null>((resolve) => {
          // No submodules, no tags, no symlinks, and no prompt for credentials: a private repository fails instead of asking.
          execFile('git', ['-c', 'core.symlinks=false', 'clone', '--depth', '1', '--no-tags', '--single-branch', '--', clean, dest],
            { timeout: 180_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
            (err, _out, stderr) => resolve(err ? ((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'Git is not installed, so the repository cannot be cloned. Install Git, or download the code and add the folder.' : (stderr.trim().split('\n').pop() ?? err.message)) : null));
        });
        if (failed) { fs.rmSync(dest, { recursive: true, force: true }); return { status: 'error', message: failed }; }
      }
      return engine.dispatch(TESTER, 'source.add', { path: dest, origin: clean });
    },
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
    icon: path.join(app.getAppPath(), 'resources', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { preload: path.join(here, '../preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // The window shows only the app itself. Target content is never loaded here: it opens in the separate test browser.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env['ELECTRON_RENDERER_URL']) await win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  else await win.loadFile(path.join(here, '../renderer/index.html'));

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { void proxy.stop(); void mcp.stop(); void callbacks.stop(); });
}

main().catch((err) => { console.error(err); app.exit(1); });
