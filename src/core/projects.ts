import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ProjectInfo {
  id: string;
  /** The name the tester gave it, or null to show what it is testing. */
  name: string | null;
  /** What it is testing, kept here so the list can show it without opening the project. */
  target: string | null;
  createdAt: number;
  lastOpened: number;
}
interface Index { current: string | null; projects: ProjectInfo[] }

/**
 * The projects on this machine. Each is one file holding everything about one piece of work: traffic, the map,
 * findings, scope, limits, source list and the chat. One is open at a time. The model key, the proxy and the
 * certificate belong to the app, not to a project.
 */
export class Projects {
  private dir: string;
  private file: string;
  private index: Index;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'projects');
    this.file = path.join(this.dir, 'projects.json');
    fs.mkdirSync(this.dir, { recursive: true });
    let index: Index | null = null;
    try { index = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run, or unreadable */ }
    if (!index || !Array.isArray(index.projects)) {
      // Project files that are already here (the single project of earlier versions, or a lost index) are picked up.
      const found = fs.readdirSync(this.dir).filter((f) => f.endsWith('.balrog')).map((f) => f.slice(0, -'.balrog'.length));
      const now = Date.now();
      index = { current: found[0] ?? null, projects: found.map((id) => ({ id, name: null, target: null, createdAt: now, lastOpened: now })) };
    }
    this.index = index;
    this.index.projects = this.index.projects.filter((p) => /^[\w-]+$/.test(p.id) && fs.existsSync(this.pathOf(p.id)));
    if (!this.index.projects.length) this.create();
    if (!this.get(this.index.current ?? '')) this.index.current = this.list()[0].id;
    this.save();
  }

  private save() { fs.writeFileSync(this.file, JSON.stringify(this.index, null, 2)); }
  private get(id: string) { return this.index.projects.find((p) => p.id === id); }
  private need(id: string) { const p = this.get(id); if (!p) throw new Error('No such project.'); return p; }

  pathOf(id: string) { return path.join(this.dir, `${id}.balrog`); }
  /** Where this project's test browsers keep their profiles, so a sign-in never carries over to another project. */
  profilesOf(id: string) { return path.join(this.dir, `${id}.profiles`); }
  get current(): ProjectInfo { return this.need(this.index.current!); }
  /** Most recently opened first. */
  list(): (ProjectInfo & { current: boolean })[] {
    return [...this.index.projects].sort((a, b) => b.lastOpened - a.lastOpened).map((p) => ({ ...p, current: p.id === this.index.current }));
  }

  create(name?: string): ProjectInfo {
    const now = Date.now();
    const p: ProjectInfo = { id: crypto.randomBytes(6).toString('hex'), name: name?.trim() || null, target: null, createdAt: now, lastOpened: now };
    fs.closeSync(fs.openSync(this.pathOf(p.id), 'a'));
    this.index.projects.push(p);
    this.save();
    return p;
  }
  open(id: string): ProjectInfo {
    const p = this.need(id);
    p.lastOpened = Date.now();
    this.index.current = id;
    this.save();
    return p;
  }
  rename(id: string, name: string) { this.need(id).name = name.trim().slice(0, 80) || null; this.save(); }
  /** Records what the open project is testing. */
  note(target: string | null) {
    const p = this.current;
    if (p.target === target) return;
    p.target = target;
    this.save();
  }
  /** Deletes a project's file and browser profiles. The open project cannot be deleted: open another first. */
  remove(id: string) {
    this.need(id);
    if (id === this.index.current) throw new Error('This project is open. Open another one first.');
    for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(this.pathOf(id) + suffix, { force: true });
    fs.rmSync(this.profilesOf(id), { recursive: true, force: true });
    this.index.projects = this.index.projects.filter((p) => p.id !== id);
    this.save();
  }
}
