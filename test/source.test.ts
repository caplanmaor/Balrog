import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, TESTER, type Actor } from '../src/core/index.js';
import { isGithubUrl, sourceName } from '../src/core/source.js';

const AGENT: Actor = { kind: 'agent', name: 'test-agent' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-src-'));
const repo = path.join(tmp, 'shop');
let engine: Engine;

beforeAll(() => {
  fs.mkdirSync(path.join(repo, 'src', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules', 'left-pad'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'routes', 'orders.js'), "const r = require('express').Router();\nr.get('/api/orders/:id', (req, res) => {\n  res.json(db.orders[req.params.id]); // no owner check\n});\n");
  fs.writeFileSync(path.join(repo, 'src', 'config.json'), '{"dbPassword": "hunter2-very-secret", "port": 3000}');
  fs.writeFileSync(path.join(repo, '.env'), 'STRIPE_KEY=sk_live_do_not_show\n');
  fs.writeFileSync(path.join(repo, 'node_modules', 'left-pad', 'index.js'), "r.get('/api/orders/:id')\n");
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside the folder');
  engine = new Engine(path.join(tmp, 'project.db'));
});
afterAll(() => { engine.close?.(); });

describe('source code as a target', () => {
  it('only the tester can add or remove source', async () => {
    expect((await engine.dispatch(AGENT, 'source.list')).result).toEqual([]);
    expect((await engine.dispatch(AGENT, 'source.tree', {})).status).toBe('blocked');
    expect((await engine.dispatch(AGENT, 'source.add', { path: repo }, { reason: 'let me in' })).status).toBe('blocked');
    const added = await engine.dispatch(TESTER, 'source.add', { path: repo });
    expect(added.result).toMatchObject({ name: 'shop' });
    expect((await engine.dispatch(AGENT, 'source.remove', { name: 'shop' }, { reason: 'x' })).status).toBe('blocked');
    expect((await engine.dispatch(TESTER, 'source.add', { path: path.join(tmp, 'outside.txt') })).status).toBe('blocked');
  });
  it('lists, reads and searches the code, skipping dependencies', async () => {
    expect((await engine.dispatch(AGENT, 'source.list')).result).toEqual([{ name: 'shop', origin: null, files: 3, missing: false }]);
    const t = (await engine.dispatch(AGENT, 'source.tree', { depth: 3 })).result as any;
    expect(t.entries.some((e: string) => /^src\/routes\/orders\.js  \d+ bytes$/.test(e))).toBe(true);
    expect(t.entries).toContain('node_modules/  (skipped)');
    expect(t.entries.some((e: string) => e.startsWith('.env') && e.includes('not readable'))).toBe(true);
    const f = (await engine.dispatch(AGENT, 'source.read', { file: 'src/routes/orders.js', from: 2, lines: 2 })).result as any;
    expect(f).toMatchObject({ from: 2, to: 3, total: 5 });
    expect(f.text).toContain("2\tr.get('/api/orders/:id'");
    const s = (await engine.dispatch(AGENT, 'source.search', { query: "r\\.get\\(", regex: true })).result as any;
    expect(s.matches).toEqual(["src/routes/orders.js:2: r.get('/api/orders/:id', (req, res) => {"]);
  });
  it('never leaves the folder and never shows a secrets file', async () => {
    for (const file of ['../outside.txt', '..\\outside.txt', path.join(tmp, 'outside.txt'), '/etc/passwd']) {
      const r = await engine.dispatch(AGENT, 'source.read', { file });
      expect(r.status).toBe('error');
      expect(JSON.stringify(r)).not.toContain('outside the folder');
    }
    const env = await engine.dispatch(AGENT, 'source.read', { file: '.env' });
    expect(env.status).toBe('error');
    expect(env.message).toMatch(/secrets file/);
    expect(JSON.stringify(await engine.dispatch(AGENT, 'source.search', { query: 'sk_live' }))).not.toContain('sk_live_do_not_show');
    // A secret inside an ordinary file reaches the agent as a placeholder.
    const cfg = JSON.stringify(await engine.dispatch(AGENT, 'source.read', { file: 'src/config.json' }));
    expect(cfg).not.toContain('hunter2-very-secret');
    expect(cfg).toContain('{{secret:');
  });
  it('accepts only plain GitHub repository links for cloning', () => {
    expect(isGithubUrl('https://github.com/owner/repo')).toBe(true);
    expect(isGithubUrl('https://github.com/owner/repo.git')).toBe(true);
    for (const bad of ['http://github.com/o/r', 'https://github.com/o', 'https://evil.test/o/r', 'https://github.com/o/r --upload-pack=x', '--upload-pack=x', 'https://github.com/o/r/../../x', 'file:///c/x']) expect(isGithubUrl(bad)).toBe(false);
    expect(sourceName('https://github.com/Owner/My.Repo.git')).toBe('Owner-My.Repo');
  });
});
