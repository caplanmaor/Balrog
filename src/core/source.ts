import fs from 'node:fs';
import path from 'node:path';

/** A folder of source code the tester added. Agents may list, read and search it. Nothing here writes or runs anything. */
export interface SourceRoot {
  name: string;
  path: string;
  /** Where it was cloned from, if it was. */
  origin: string | null;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', 'target', '.next', '.nuxt', 'vendor', '.idea', '.gradle', 'coverage', '.cache']);
/** Files that exist to hold secrets. Their contents never go to a model. */
const SECRET_FILE = /(^|[\\/])(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pgpass|credentials(\.\w+)?|secrets?(\.\w+)?|.*\.tfstate(\.backup)?)$/i;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|bz2|7z|rar|jar|war|class|exe|dll|so|dylib|bin|o|a|woff2?|ttf|otf|eot|mp[34]|mov|avi|wasm|pyc|db|sqlite|lock)$/i;
const MAX_FILE = 2_000_000;

export const isGithubUrl = (url: string) => /^https:\/\/github\.com\/[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*?(\.git)?\/?$/.test(url.trim());
/** "owner-repo" for a GitHub link, the folder's own name otherwise. */
export function sourceName(from: string): string {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(\.git)?\/?$/.exec(from.trim());
  return (m ? `${m[1]}-${m[2]}` : path.basename(path.resolve(from))).replace(/[^\w.-]/g, '_').slice(0, 60) || 'source';
}

/** Resolves a path inside a root, following links, and refuses anything that ends up outside it. */
export function inside(root: SourceRoot, rel: string): string {
  const base = fs.realpathSync(root.path);
  const want = path.resolve(base, rel.replace(/^[\\/]+/, ''));
  let real: string;
  try { real = fs.realpathSync(want); } catch { throw new Error(`No such path in ${root.name}: ${rel || '.'}`); }
  if (real !== base && !real.startsWith(base + path.sep)) throw new Error(`${rel} is outside ${root.name}.`);
  return real;
}
const relOf = (root: SourceRoot, abs: string) => path.relative(fs.realpathSync(root.path), abs).split(path.sep).join('/');
const readable = (file: string) => !SECRET_FILE.test(file) && !BINARY_EXT.test(file);

/** Every readable file under a directory, depth first, skipping dependency and build folders. */
function* walk(root: SourceRoot, dir: string, depth = 40): Generator<string> {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && depth > 0) yield* walk(root, abs, depth - 1); } else if (e.isFile()) yield abs;
  }
}

export function countFiles(root: SourceRoot, cap = 20_000): number {
  let n = 0;
  for (const _ of walk(root, fs.realpathSync(root.path))) { if (++n >= cap) break; }
  return n;
}

/** One directory level at a time, with file sizes, so a large tree can be explored without listing all of it. */
export function tree(root: SourceRoot, dir: string, depth: number, max = 400): { entries: string[]; truncated: boolean } {
  const start = inside(root, dir);
  if (!fs.statSync(start).isDirectory()) throw new Error(`${dir} is a file. Use source.read.`);
  const entries: string[] = [];
  const go = (abs: string, left: number) => {
    let list: fs.Dirent[];
    try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    list.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of list) {
      if (entries.length >= max) return;
      const p = path.join(abs, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) { entries.push(`${relOf(root, p)}/  (skipped)`); continue; }
        entries.push(`${relOf(root, p)}/`);
        if (left > 1) go(p, left - 1);
      } else if (e.isFile()) {
        entries.push(SECRET_FILE.test(e.name) ? `${relOf(root, p)}  (secrets file, not readable)` : `${relOf(root, p)}  ${fs.statSync(p).size} bytes`);
      }
    }
  };
  go(start, Math.max(1, depth));
  return { entries, truncated: entries.length >= max };
}

export function readFile(root: SourceRoot, file: string, from: number, lines: number): { file: string; from: number; to: number; total: number; text: string } {
  const abs = inside(root, file);
  const rel = relOf(root, abs);
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) throw new Error(`${file} is a folder. Use source.tree.`);
  if (SECRET_FILE.test(rel)) throw new Error(`${rel} is a secrets file. Its contents are not shown to agents.`);
  if (BINARY_EXT.test(rel)) throw new Error(`${rel} is not a text file.`);
  if (stat.size > MAX_FILE) throw new Error(`${rel} is ${stat.size} bytes, too large to read. Search it instead.`);
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 4000).includes(0)) throw new Error(`${rel} is not a text file.`);
  const all = buf.toString('utf8').split(/\r?\n/);
  const start = Math.max(1, from);
  const slice = all.slice(start - 1, start - 1 + lines);
  return { file: rel, from: start, to: start + slice.length - 1, total: all.length, text: slice.map((l, i) => `${start + i}\t${l.length > 400 ? `${l.slice(0, 400)}\u2026` : l}`).join('\n') };
}

/** Plain text or regular expression search across the readable files. Matches come back as file:line: text. */
export function search(root: SourceRoot, query: string, opts: { regex?: boolean; dir?: string; ext?: string; max?: number } = {}): { matches: string[]; files: number; truncated: boolean } {
  const max = opts.max ?? 80;
  let re: RegExp;
  try { re = new RegExp(opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); } catch (e) { throw new Error(`Not a valid regular expression: ${(e as Error).message}`); }
  const exts = opts.ext ? opts.ext.split(',').map((x) => x.trim().replace(/^\*?\.?/, '.').toLowerCase()) : null;
  const matches: string[] = [];
  let files = 0;
  const deadline = Date.now() + 8000;
  for (const abs of walk(root, inside(root, opts.dir ?? ''))) {
    const rel = relOf(root, abs);
    if (!readable(rel) || (exts && !exts.includes(path.extname(rel).toLowerCase()))) continue;
    let stat: fs.Stats;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (stat.size > MAX_FILE) continue;
    let text: string;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    if (text.slice(0, 4000).includes('\u0000')) continue;
    files++;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`);
      if (matches.length >= max) return { matches, files, truncated: true };
    }
    if (Date.now() > deadline) return { matches, files, truncated: true };
  }
  return { matches, files, truncated: false };
}
