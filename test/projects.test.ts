import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Engine, Projects, TESTER } from '../src/core/index.js';

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'balrog-proj-'));

describe('projects', () => {
  it('starts with one project and picks up the single project of earlier versions', () => {
    const a = new Projects(fresh());
    expect(a.list()).toHaveLength(1);
    expect(a.list()[0].current).toBe(true);

    const dir = fresh();
    fs.mkdirSync(path.join(dir, 'projects'));
    fs.writeFileSync(path.join(dir, 'projects', 'default.balrog'), '');
    const b = new Projects(dir);
    expect(b.list().map((p) => p.id)).toEqual(['default']);
    expect(b.current.id).toBe('default');
  });

  it('creates, opens, renames and remembers across restarts', () => {
    const dir = fresh();
    const p = new Projects(dir);
    const first = p.current.id;
    p.note('shop.test:443');
    const second = p.create('Client B');
    p.open(second.id);
    expect(p.current.id).toBe(second.id);
    p.rename(first, '  Shop  ');
    const again = new Projects(dir);
    expect(again.current.id).toBe(second.id);
    expect(again.list().find((x) => x.id === first)).toMatchObject({ name: 'Shop', target: 'shop.test:443', current: false });
  });

  it('deletes a project and its files, but never the open one', () => {
    const p = new Projects(fresh());
    const other = p.create();
    fs.mkdirSync(p.profilesOf(other.id));
    expect(() => p.remove(p.current.id)).toThrow(/open/);
    p.remove(other.id);
    expect(fs.existsSync(p.pathOf(other.id))).toBe(false);
    expect(fs.existsSync(p.profilesOf(other.id))).toBe(false);
    expect(p.list()).toHaveLength(1);
    expect(() => p.remove('../../etc')).toThrow();
  });

  it('keeps each project\'s work apart when the engine switches', async () => {
    const p = new Projects(fresh());
    const a = p.current, b = p.create();
    const engine = new Engine(p.pathOf(a.id));
    const events: string[] = [];
    engine.on('event', (e: { type: string }) => events.push(e.type));
    await engine.dispatch(TESTER, 'scope.set', { include: [{ host: 'a.test' }], exclude: [] });
    await engine.dispatch(TESTER, 'leads.add', { title: 'Lead in A' });
    await engine.dispatch(TESTER, 'project.confirmPermission');

    engine.open(p.pathOf(b.id));
    expect(events).toContain('project');
    expect(engine.scope.include).toEqual([]);
    expect(engine.store.listLeads()).toEqual([]);
    expect(engine.store.kvGet('permissionConfirmed', false)).toBe(false);
    expect(engine.task.mode).toBe('auto');
    await engine.dispatch(TESTER, 'leads.add', { title: 'Lead in B' });

    engine.open(p.pathOf(a.id));
    expect(engine.scope.include[0].host).toBe('a.test');
    expect(engine.store.listLeads().map((l) => l.title)).toEqual(['Lead in A']);
    engine.store.close();
  });
});
