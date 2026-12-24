import type { ReactNode } from 'react';
import { isAgent } from '../api';

export function Author({ author, reason }: { author: string; reason?: string | null }) {
  const agent = isAgent(author);
  return <span className={agent ? 'chip agent' : 'chip tester'} title={reason ?? undefined}>{agent ? author.slice(6) : 'you'}</span>;
}

export function Status({ code, error }: { code: number | null; error?: string | null }) {
  if (code === null) return <span className="status err" title={error ?? ''}>{error ? 'failed' : '...'}</span>;
  const cls = code >= 500 ? 'err' : code >= 400 ? 'warn' : code >= 300 ? 'redir' : 'ok';
  return <span className={`status ${cls}`}>{code}</span>;
}

/** Target content is always shown as text, never rendered. */
export function HttpText({ text, empty }: { text: string; empty?: string }) {
  if (!text) return <div className="empty">{empty ?? 'Nothing yet'}</div>;
  return <pre className="http">{text}</pre>;
}

export function Pane({ title, actions, children, className }: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`pane ${className ?? ''}`}>
      <div className="pane-head"><h3>{title}</h3><div className="pane-actions">{actions}</div></div>
      <div className="pane-body">{children}</div>
    </section>
  );
}

const VERDICT: Record<string, string> = { confirmed: 'Confirmed', needs_review: 'Needs review', inconclusive: 'Inconclusive', enforced: 'Enforced', public: 'Public', skipped: 'Skipped' };
export const Verdict = ({ v }: { v: string }) => <span className={`verdict ${v}`}>{VERDICT[v] ?? v}</span>;
