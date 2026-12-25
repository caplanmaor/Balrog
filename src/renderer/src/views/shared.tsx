import { useMemo, useState, type ReactNode } from 'react';
import { isAgent, toast } from '../api';
import { Icon, IconButton } from '../icons';

export function Author({ author, reason }: { author: string; reason?: string | null }) {
  const agent = isAgent(author);
  return <span className={agent ? 'chip agent' : 'chip tester'} title={reason ?? undefined}>{agent ? author.slice(6) : 'you'}</span>;
}

export function Status({ code, error }: { code: number | null; error?: string | null }) {
  if (code === null) return <span className="status err" title={error ?? ''}>{error ? 'failed' : '...'}</span>;
  const cls = code >= 500 ? 'err' : code >= 400 ? 'warn' : code >= 300 ? 'redir' : 'ok';
  return <span className={`status ${cls}`}>{code}</span>;
}

export function Pane({ title, actions, children, className }: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`pane ${className ?? ''}`}>
      <div className="pane-head"><h3>{title}</h3><div className="pane-actions">{actions}</div></div>
      <div className="pane-body">{children}</div>
    </section>
  );
}

/** How far something got. The icon carries it, so colour stays free for severity. */
const VERDICT: Record<string, [string, string]> = {
  confirmed: ['Confirmed', 's-confirmed'], needs_review: ['Needs review', 's-review'], inconclusive: ['Inconclusive', 's-evidence'],
  enforced: ['Enforced', 'check'], public: ['Public', 'globe'], skipped: ['Skipped', 's-dropped'], byhand: ['Confirmed by you', 's-confirmed'],
};
export const Verdict = ({ v }: { v: string }) => <span className={`verdict ${v}`}><Icon name={VERDICT[v]?.[1] ?? 's-untested'} size={13} />{VERDICT[v]?.[0] ?? v}</span>;

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
const KIND_SEVERITY: Record<string, string> = { idor: 'high', stored: 'high', exposure: 'high', reflection: 'medium', redirect: 'low' };
/** A finding's severity: what the tester set, or a suggestion from the kind of finding. */
export const severityOf = (f: any): string => f?.evidence?.severity ?? KIND_SEVERITY[f?.kind] ?? 'medium';
export const sevLabel = (s: string) => (s === 'info' ? 'Info' : s[0].toUpperCase() + s.slice(1));
export const Severity = ({ s }: { s: string }) => <span className={`sevb sev-${s}`}>{sevLabel(s)}</span>;

const REF_ICON: Record<string, string> = { request: 'traffic', req: 'traffic', finding: 'findings', lead: 's-testing', tab: 'sender', attack: 'bulk' };
/** A reference to a request, finding, lead or tab, as a small chip that opens it. An anchor, so it can sit inside a row that is itself a button. */
export function RefChip({ kind, label, onClick }: { kind: string; label: string; onClick: () => void }) {
  return <a className="refchip" role="link" tabIndex={0} onClick={onClick} onKeyDown={(e) => { if (e.key === 'Enter') onClick(); }}><Icon name={REF_ICON[kind.toLowerCase()] ?? 'link'} size={12} />{label}</a>;
}

// ---- The HTTP inspector ----

const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-csrf-token|x-xsrf-token|[\w-]*(token|secret|session|api-?key|auth)[\w-]*)$/i;
const SECRET_KEY = /token|secret|passw(or)?d|api_?key|session|credential/i;
const COOKIE_ATTR = /^(path|domain|expires|max-age|samesite|secure|httponly|priority|partitioned)$/i;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g;
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b/g;

/** A secret as it is shown: dots, and its last four characters so two sessions can still be told apart. */
const dots = (v: string) => `••••••${v.length > 12 ? v.slice(-4) : ''}`;

type Seg = { t: string; c?: string; secret?: boolean };

function headerValue(name: string, value: string): Seg[] {
  const n = name.toLowerCase();
  if (!SECRET_HEADER.test(n)) return [{ t: value }];
  if (n === 'cookie' || n === 'set-cookie') {
    return value.split(/(;\s*)/).flatMap((part, i): Seg[] => {
      const eq = part.indexOf('=');
      if (i % 2 || eq === -1 || (n === 'set-cookie' && i > 0 && COOKIE_ATTR.test(part.slice(0, eq)))) return [{ t: part }];
      return [{ t: part.slice(0, eq + 1) }, { t: part.slice(eq + 1), secret: true }];
    });
  }
  const scheme = /^(Bearer|Basic|Digest|Token)\s+/i.exec(value);
  return scheme ? [{ t: scheme[0] }, { t: value.slice(scheme[0].length), secret: true }] : [{ t: value, secret: true }];
}

function jsonLine(line: string): Seg[] {
  const out: Seg[] = [];
  let last = 0, key = '';
  for (const m of line.matchAll(JSON_TOKEN)) {
    if (m.index! > last) out.push({ t: line.slice(last, m.index) });
    const tok = m[0];
    const isKey = tok[0] === '"' && /^\s*:/.test(line.slice(m.index! + tok.length));
    if (isKey) { key = tok; out.push({ t: tok, c: 'k' }); }
    else if (tok[0] === '"') {
      if (SECRET_KEY.test(key) && tok.length > 7) out.push({ t: '"', c: 's' }, { t: tok.slice(1, -1), c: 's', secret: true }, { t: '"', c: 's' });
      else out.push({ t: tok, c: 's' });
      key = '';
    } else { out.push({ t: tok, c: /\d/.test(tok[0]) || tok[0] === '-' ? 'n' : 'l' }); key = ''; }
    last = m.index! + tok.length;
  }
  if (last < line.length) out.push({ t: line.slice(last) });
  return out;
}

function parse(text: string, pretty: boolean) {
  const norm = text.replace(/\r\n/g, '\n');
  const cut = norm.indexOf('\n\n');
  const head = (cut === -1 ? norm : norm.slice(0, cut)).split('\n');
  let body = cut === -1 ? '' : norm.slice(cut + 2);
  const looksJson = /^\s*[[{]/.test(body);
  let isJson = false;
  if (looksJson) {
    try { const v = JSON.parse(body); isJson = true; if (pretty) body = JSON.stringify(v, null, 2); } catch { isJson = /^\s*[[{]\s*"/.test(body); }
  }
  const start = head[0] ?? '';
  const res = /^(HTTP\/[\d.]+)\s+(\d{3})(.*)$/.exec(start);
  const req = /^([A-Z]+)\s+(\S+)(\s+HTTP\/[\d.]+)?$/.exec(start);
  const first: Seg[] = res ? [{ t: `${res[1]} `, c: 'd' }, { t: res[2], c: `st${res[2][0]}` }, { t: res[3] }]
    : req ? [{ t: req[1], c: 'm' }, { t: ` ${req[2]}` }, { t: req[3] ?? '', c: 'd' }] : [{ t: start }];
  const headers = head.slice(1).map((l): Seg[] => {
    const i = l.indexOf(':');
    if (i < 1) return [{ t: l }];
    const gap = /^\s*/.exec(l.slice(i + 1))![0];
    return [{ t: l.slice(0, i), c: 'k' }, { t: `:${gap}`, c: 'd' }, ...headerValue(l.slice(0, i), l.slice(i + 1 + gap.length))];
  });
  const bodyLines = body ? body.split('\n').map((l): Seg[] => (isJson ? jsonLine(l) : [{ t: l }])) : [];
  return { first, headers, bodyLines, canPretty: looksJson && isJson };
}

/** Splits a segment so signed tokens anywhere in it are hidden too. */
function withJwts(s: Seg): Seg[] {
  if (s.secret || !s.t.includes('eyJ')) return [s];
  const out: Seg[] = [];
  let last = 0;
  for (const m of s.t.matchAll(JWT)) {
    if (m.index! > last) out.push({ ...s, t: s.t.slice(last, m.index) });
    out.push({ ...s, t: m[0], secret: true });
    last = m.index! + m[0].length;
  }
  if (last < s.t.length) out.push({ ...s, t: s.t.slice(last) });
  return out;
}

/**
 * A request or response, always shown as text and never rendered. Line numbers, colour for the parts of the message,
 * JSON laid out, headers that fold away, and cookies, tokens and passwords hidden until the tester asks to see them.
 * `marks` are strings to highlight, such as the owner's data in someone else's response.
 */
export function HttpText({ text, empty, marks, title, fold, raw }: { text: string; empty?: string; marks?: string[]; title?: ReactNode; fold?: boolean; raw?: boolean }) {
  const [pretty, setPretty] = useState(!raw);
  const [folded, setFolded] = useState(!!fold);
  const [shown, setShown] = useState(false);
  const p = useMemo(() => parse(text ?? '', pretty), [text, pretty]);
  const hl = useMemo(() => { const ms = (marks ?? []).filter(Boolean); return ms.length ? new RegExp(`(${ms.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`) : null; }, [marks?.join('\u0000')]);
  if (!text) return <div className="empty">{empty ?? 'Nothing yet'}</div>;

  let hidden = 0;
  const lines: Seg[][] = [p.first, ...(folded ? [] : p.headers), ...(p.bodyLines.length ? [[{ t: '' }], ...p.bodyLines] : [])].map((l) => l.flatMap(withJwts));
  for (const l of [...lines, ...(folded ? p.headers : [])]) for (const s of l) if (s.secret) hidden++;
  const seg = (s: Seg, i: number) => {
    if (s.secret && !shown) return <span key={i} className="masked" title="Hidden. Use the eye above to show it.">{dots(s.t)}</span>;
    const body: ReactNode = hl ? s.t.split(hl).map((part, j) => (j % 2 ? <mark key={j}>{part}</mark> : part)) : s.t;
    return s.c ? <span key={i} className={`tk-${s.c}`}>{body}</span> : <span key={i}>{body}</span>;
  };
  const copy = () => {
    const out = [p.first, ...p.headers, ...(p.bodyLines.length ? [[{ t: '' }], ...p.bodyLines] : [])].map((l) => l.flatMap(withJwts).map((s) => (s.secret && !shown ? dots(s.t) : s.t)).join('')).join('\n');
    navigator.clipboard.writeText(out).then(() => toast(hidden && !shown ? 'Copied, with secrets still hidden.' : 'Copied.')).catch(() => toast('Could not copy.'));
  };
  const foldRow = p.headers.length > 0 && (
    <span className="cl fold" role="button" tabIndex={0} aria-expanded={!folded} onClick={() => setFolded(!folded)} onKeyDown={(e) => { if (e.key === 'Enter') setFolded(!folded); }}>
      <span className="no"><Icon name={folded ? 'right' : 'down'} size={12} /></span><span className="tx">{folded ? `${p.headers.length} header${p.headers.length === 1 ? '' : 's'}` : 'Hide headers'}</span>
    </span>
  );
  let n = 0;
  return (
    <div className="code">
      <div className="code-bar">
        <span className="code-title">{title}</span>
        {p.canPretty && <div className="seg"><button className={pretty ? 'on' : ''} onClick={() => setPretty(true)}>Pretty</button><button className={pretty ? '' : 'on'} onClick={() => setPretty(false)}>Raw</button></div>}
        {hidden > 0 && <IconButton icon={shown ? 'eye-off' : 'eye'} size={14} label={shown ? 'Hide cookies, tokens and passwords' : `Show ${hidden} hidden value${hidden === 1 ? '' : 's'}`} on={shown} onClick={() => setShown(!shown)} />}
        <IconButton icon="copy" size={14} label="Copy" onClick={copy} />
      </div>
      <pre className="http">
        {lines.map((l, i) => (
          <span key={i}>
            <span className="cl"><span className="no">{++n}</span><span className="tx">{l.map(seg)}</span></span>
            {i === 0 && foldRow}
          </span>
        ))}
      </pre>
    </div>
  );
}
