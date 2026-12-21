import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { BrowserControl, ProxyControl } from './engine.js';

function candidates(): { name: string; path: string }[] {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter((x): x is string => !!x);
    return roots.flatMap((r) => [
      { name: 'Chrome', path: path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Edge', path: path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { name: 'Chromium', path: path.join(r, 'Chromium', 'Application', 'chrome.exe') },
    ]).sort((a, b) => ['Chrome', 'Edge', 'Chromium'].indexOf(a.name) - ['Chrome', 'Edge', 'Chromium'].indexOf(b.name));
  }
  if (process.platform === 'darwin') {
    return [
      { name: 'Chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { name: 'Edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { name: 'Chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
    ];
  }
  const dirs = (env['PATH'] ?? '').split(':');
  return ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser']
    .flatMap((bin) => dirs.map((d) => ({ name: bin, path: path.join(d, bin) })));
}

export function findBrowser(): { name: string; path: string } | null {
  return candidates().find((c) => fs.existsSync(c.path)) ?? null;
}

/**
 * Starts the installed Chrome, Edge or Chromium with its own profile directory, pointed at the proxy.
 * The Balrog certificate is trusted by key fingerprint in that window only; nothing is installed system-wide,
 * and the tester's everyday profile is never opened.
 */
export class BrowserLauncher implements BrowserControl {
  constructor(private proxy: ProxyControl, private profilesDir: string) {}

  async open(profile: string, url?: string) {
    const browser = findBrowser();
    if (!browser) throw new Error('No Chrome, Edge or Chromium found on this machine.');
    const status = this.proxy.status();
    if (!status.running || !status.caFingerprint) throw new Error('Start the proxy first.');
    const port = await this.proxy.profilePort(profile);
    const dir = path.join(this.profilesDir, profile.replace(/[^\w-]+/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    const args = [
      `--user-data-dir=${dir}`,
      `--proxy-server=127.0.0.1:${port}`,
      '--proxy-bypass-list=<-loopback>',
      `--ignore-certificate-errors-spki-list=${status.caFingerprint}`,
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
      '--disable-quic', '--disable-sync', '--no-pings', '--disable-domain-reliability', '--disable-client-side-phishing-detection',
      '--disable-features=OptimizationHints,OptimizationGuideModelDownloading,MediaRouter,InterestFeedContentSuggestions,Translate',
      '--new-window', url ?? 'about:blank',
    ];
    const child = spawn(browser.path, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return { profile, browser: browser.name, pid: child.pid };
  }
}
