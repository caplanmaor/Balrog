import { z } from 'zod';
import type { Engine } from './engine.js';
import { BlockedError, type Finding, type RequestRecord } from './types.js';
import { buildReplay, isAuthHeader } from './accessTester.js';
import { signInUser } from './actions3.js';
import { assembledReply, isStream, leakIn, loose, replyText } from './aiPack.js';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];
interface Extra { severity?: Severity; notes?: string; retests?: Retest[]; owner?: string; other?: string; markersFound?: string[]; labels?: string[]; also?: string[] }
export interface Retest { ts: number; result: 'still there' | 'fixed' | 'unclear'; why: string; requestIds: number[] }

/** Where a finding starts on the scale, by what was proved. The tester can change it. */
const SUGGESTED: Record<string, Severity> = { idor: 'high', stored: 'high', exposure: 'high', reflection: 'medium', redirect: 'low', 'by-hand': 'medium', leak: 'high', callback: 'medium', 'prompt-leak': 'low' };
const KIND: Record<string, string> = { idor: 'Broken access control', stored: 'Stored input (stored XSS)', reflection: 'Reflected input (reflected XSS)', redirect: 'Open redirect', exposure: 'Sensitive data exposed', 'by-hand': 'Verified by the tester', leak: 'Data leak through an assistant (prompt injection)', callback: 'Target contacts a given address (server-side request forgery)', 'prompt-leak': 'Hidden instructions revealed' };
const extra = (f: Finding) => (f.evidence ?? {}) as Extra;
export const severityOf = (f: Finding): Severity => extra(f).severity ?? SUGGESTED[f.kind] ?? 'medium';
const hostKey = (r: { host: string; port: number }) => `${r.host}:${r.port}`;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** A recorded request as a curl command. Sessions are named, not written out: a report is read by more people than the test was. */
export function curlOf(r: RequestRecord, real = false): string {
  const def = r.scheme === 'https' ? 443 : 80;
  const url = `${r.scheme}://${r.host}${r.port === def ? '' : `:${r.port}`}${r.path}`;
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const parts = ['curl', '-i'];
  if (r.scheme === 'https') parts.push('-k');
  if (r.method !== 'GET') parts.push('-X', r.method);
  for (const [k, v] of r.reqHeaders) {
    const n = k.toLowerCase();
    if (n.startsWith(':') || ['host', 'content-length', 'connection', 'accept-encoding'].includes(n)) continue;
    const who = r.identity && r.identity !== 'signed out' ? `session of ${r.identity}` : 'session';
    parts.push('-H', q(`${k}: ${!real && isAuthHeader(n) ? `<${who}>` : v}`));
  }
  if (r.reqBody.length) parts.push('--data-raw', q(r.reqBody.toString('utf8')));
  parts.push(q(url));
  return parts.join(' ');
}

/** The part of a response worth quoting: the lines around what proved the finding, or the start of the body. */
function excerpt(r: RequestRecord, markers: string[]): string {
  // An assistant's reply is quoted as the user reads it, not as the pieces it arrived in.
  const body = ((r.status === 101 || isStream(r)) && assembledReply(r)) || r.respBody.toString('utf8');
  const hit = markers.map((m) => body.indexOf(m)).find((i) => i >= 0);
  const from = hit === undefined ? 0 : Math.max(0, hit - 200);
  const text = body.slice(from, from + 600).replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, '.');
  const location = r.respHeaders.find(([k]) => k.toLowerCase() === 'location')?.[1];
  return `HTTP ${r.status ?? r.error ?? 'no response'}${location ? `\nLocation: ${location}` : ''}\n\n${from > 0 ? '…' : ''}${text}${from + 600 < body.length ? '…' : ''}`;
}

export function reportOf(e: Engine, ids?: number[]): string {
  const all = e.store.listFindings().filter((f) => (ids ? ids.includes(f.id) : f.status === 'confirmed')).sort((a, b) => SEVERITIES.indexOf(severityOf(a)) - SEVERITIES.indexOf(severityOf(b)) || a.id - b.id);
  const scope = e.scope.include.map((r) => `${r.host}${r.port ? `:${r.port}` : ''}`).join(', ') || 'not set';
  const day = new Date().toISOString().slice(0, 10);
  const out: string[] = [`# Security test report${e.project ? `: ${e.project.name}` : ''}`, '', `Date: ${day}  `, `In scope: ${scope}  `, `Findings: ${all.length}`, ''];
  if (!all.length) return [...out, 'No confirmed findings.', ''].join('\n');
  out.push('| # | Severity | Finding | How it was confirmed |', '|---|---|---|---|');
  for (const f of all) out.push(`| ${f.id} | ${cap(severityOf(f))} | ${f.title.replace(/\|/g, '\\|')} | ${f.kind === 'by-hand' ? 'By the tester' : 'By a fixed proof rule'} |`);
  out.push('');
  for (const f of all) {
    const x = extra(f);
    const reqs = f.requestIds.map((id) => e.store.getRequest(id)).filter((r): r is RequestRecord => !!r);
    const labels = x.labels ?? (f.kind === 'idor' ? [`As ${x.owner} (the owner)`, `As ${x.other} (another user)`, 'Signed out'] : []);
    out.push(`## ${f.id}. ${f.title}`, '', `Severity: ${cap(severityOf(f))}${x.severity ? '' : ' (suggested)'}  `, `Type: ${KIND[f.kind] ?? f.kind}  `, `Found: ${new Date(f.ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`, '', '### What was proved', '', f.proof, '');
    if (x.also?.length) out.push(`The same problem was seen on: ${x.also.slice(0, 10).join(', ')}`, '');
    if (x.notes) out.push('### Notes', '', x.notes, '');
    if (reqs.length) {
      out.push('### Steps to reproduce', '');
      reqs.forEach((r, i) => {
        out.push(`${i + 1}. ${labels[i] ?? `Request ${r.id}`}`, '', '```sh', curlOf(r), '```', '', '```http', excerpt(r, x.markersFound ?? []), '```', '');
      });
    }
    const last = x.retests?.[x.retests.length - 1];
    if (last) out.push(`Retested ${new Date(last.ts).toISOString().slice(0, 16).replace('T', ' ')} UTC: ${last.result}. ${last.why}`, '');
  }
  out.push('---', 'Sessions and other secrets are left out of the commands above. Made with Balrog.', '');
  return out.join('\n');
}

export function registerReportActions(e: Engine) {
  e.define({
    name: 'findings.annotate', tool: 'findings', effect: 'draft', testerOnly: true,
    schema: z.object({ id: z.number().int(), severity: z.enum(SEVERITIES).optional(), notes: z.string().max(8000).optional() }),
    description: 'Set a finding\'s severity and the tester\'s notes. Both go in the report. Neither changes whether the finding is confirmed.',
    run: (e, p) => {
      const f = e.store.getFinding(p.id);
      if (!f) throw new Error(`No finding ${p.id}`);
      const x = extra(f);
      e.store.setFindingEvidence(f.id, { ...x, ...(p.severity ? { severity: p.severity } : {}), ...(p.notes !== undefined ? { notes: p.notes.trim() || undefined } : {}) });
      e.changed('findings');
      return {};
    },
  });
  e.define({
    name: 'findings.report', tool: 'findings', effect: 'read', schema: z.object({ ids: z.array(z.number().int()).max(200).optional().describe('Leave out for every confirmed finding.') }),
    description: 'A report of the confirmed findings as Markdown: a summary table, then for each finding what was proved, the commands to reproduce it and the part of the response that shows it. Sessions are left out.',
    run: (e, p) => ({ result: { markdown: reportOf(e, p.ids) } }),
  });
  e.define({
    name: 'findings.curl', tool: 'findings', effect: 'read', testerOnly: true, schema: z.object({ requestId: z.number().int() }),
    description: 'A recorded request as a curl command with its real headers, for the tester to run in a terminal.',
    run: (e, p) => {
      const r = e.store.getRequest(p.requestId);
      if (!r) throw new Error(`No request ${p.requestId}`);
      return { result: { curl: curlOf(r, true) } };
    },
  });
  e.define({
    name: 'findings.retest', tool: 'findings', effect: 'network', schema: z.object({ id: z.number().int() }),
    description: 'Send a finding\'s requests again and check whether what proved it is still there, for example after a fix. The answer is "still there", "fixed" or "unclear", and is kept with the finding. The finding itself stays as it was. Test users are signed in again first when their sign-in is saved.',
    targets: (e, p) => {
      const f = e.store.getFinding(p.id);
      return (f ? replayed(e, f) : []).map((r) => ({ url: `${r.scheme}://${r.host}:${r.port}${r.path}`, method: r.method }));
    },
    run: async (e, p, actor, reason, ctx) => {
      const f = e.store.getFinding(p.id);
      if (!f) throw new Error(`No finding ${p.id}`);
      const x = extra(f);
      const recs = replayed(e, f);
      if (f.kind === 'by-hand' || !recs.length) throw new BlockedError('This finding was confirmed by hand, so there is no rule to run again. Check it yourself.');
      if (recs.some((r) => r.status === 101)) throw new BlockedError('This finding was proved over a WebSocket, which a retest cannot send again. Repeat the exchange with websocket.exchange and prove it again.');
      const markers = x.markersFound ?? [];
      const leadId = ctx.leadId ?? f.leadId;
      const authFor = (r: RequestRecord) => {
        if (r.identity === 'signed out') return null;
        const id = r.identity ? e.identities[r.identity] : undefined;
        return id?.auth[hostKey(r)] ?? id?.auth[r.host] ?? Object.fromEntries(r.reqHeaders.filter(([k]) => isAuthHeader(k.toLowerCase())).map(([k, v]) => [k.toLowerCase(), v]));
      };
      const go = (r: RequestRecord) => e.send(actor, { target: { scheme: r.scheme as 'http' | 'https', host: r.host, port: r.port }, bytes: buildReplay(r, authFor(r)), source: 'access', reason: reason ?? `Retest finding ${f.id}`, identity: r.identity, leadId });
      const started = Date.now();
      let sends = [];
      for (const r of recs) sends.push(await go(r));
      // A refused first request usually means the session ran out since the finding was made.
      const users = [...new Set(recs.map((r) => r.identity).filter((n): n is string => !!n && n !== 'signed out' && !!e.identities[n]?.signIn))];
      if (sends[0].response.status === 401 && users.length) {
        for (const name of users) await signInUser(e, actor, name, reason, leadId);
        sends = [];
        for (const r of recs) sends.push(await go(r));
      }
      // The response that held the proof: the other user's for access control, the page for stored input, otherwise the only one.
      const shown = sends[f.kind === 'idor' ? 1 : sends.length - 1].response;
      const first = sends[0].response;
      // A reply that arrives in pieces is put together first: what proved the finding may be split across them.
      const said = shown.status === null ? '' : replyText({ status: shown.status, respHeaders: shown.headers, respBody: shown.body, mime: null } as unknown as RequestRecord);
      const text = `${shown.headers.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${shown.body.toString('utf8')}\n${said}`;
      let there = markers.length > 0 && (f.kind === 'prompt-leak' ? markers.some((m) => loose(text).includes(loose(m))) : markers.some((m) => text.includes(m)));
      // A leak is checked by its rule again: the address the assistant writes may differ from last time and still carry the user's data.
      if (f.kind === 'leak' && !there && said && x.owner) there = !!leakIn(said, recs.at(-1)!, e.identities[x.owner]?.markers ?? []).hit;
      let result: Retest['result'], why: string;
      // Proved by a contact to a callback address: the proof is a new contact, not anything in the response.
      const cb = (x as { callback?: { token?: string; afterMs?: number } }).callback;
      const byContact = f.kind === 'callback' || (x as { via?: string }).via === 'callback';
      let contact: { method: string; path: string } | undefined, waited = 0;
      if (byContact && cb?.token && e.store.getCallback(cb.token) && shown.status !== null) {
        const carries = (h: { path: string; body: string }) => f.kind === 'callback' || markers.some((m) => `${h.path}\n${h.body}`.includes(m));
        waited = Math.min(15_000, Math.max(4000, 2 * (cb.afterMs ?? 0)));
        for (const until = Date.now() + waited; Date.now() < until && !contact;) {
          contact = e.store.listCallbackHits(cb.token, 50).find((h) => h.ts >= started && carries(h));
          if (!contact) await new Promise((r) => setTimeout(r, 200));
        }
        there = !!contact;
      }
      if (byContact && shown.status !== null && !(cb?.token && e.store.getCallback(cb.token))) { result = 'unclear'; why = 'The callback address this finding was proved with is no longer there, so a new contact cannot be seen. Prove it again with a new address.'; }
      else if (byContact && contact) { result = 'still there'; why = `The callback address was contacted again: ${contact.method} ${contact.path.slice(0, 120)}`; }
      else if (byContact && shown.status !== null && shown.status < 500) {
        const late = (cb?.afterMs ?? 0) > 1500;
        result = late ? 'unclear' : 'fixed';
        why = `Nothing contacted the callback address in the ${Math.round(waited / 1000)} seconds after the request was sent again.${late ? ' The first time, the contact came later than that or after something else happened, so this does not show it is fixed.' : ''}`;
      }
      else if (there) { result = 'still there'; why = `The response still contains what proved it (status ${shown.status}).`; }
      else if (shown.status === null) { result = 'unclear'; why = `No response: ${shown.error ?? 'the target did not answer'}.`; }
      else if (f.kind === 'idor' && !markers.some((m) => first.body.toString('utf8').includes(m))) { result = 'unclear'; why = `The owner's own request no longer returns their data (status ${first.status}), so there is nothing to compare. The object may be gone or the session may have run out.`; }
      else if (shown.status >= 500) { result = 'unclear'; why = `The target answered ${shown.status}.`; }
      else if (!markers.length) { result = 'unclear'; why = 'This finding has no recorded text to look for.'; }
      else { result = 'fixed'; why = `The same request no longer returns it (status ${shown.status}).`; }
      const retest: Retest = { ts: Date.now(), result, why, requestIds: sends.map((s) => s.id) };
      e.store.setFindingEvidence(f.id, { ...extra(e.store.getFinding(f.id)!), retests: [...(x.retests ?? []), retest].slice(-10) });
      e.changed('findings', 'leads');
      return { result: { findingId: f.id, ...retest }, detail: `finding ${f.id}: ${result}` };
    },
  });
}

/** The requests a retest sends. For stored input only the page is requested again: saving the value a second time would add to the target. */
function replayed(e: Engine, f: Finding): RequestRecord[] {
  const recs = f.requestIds.map((id) => e.store.getRequest(id)).filter((r): r is RequestRecord => !!r);
  // The same goes for an instruction planted for an assistant: only the request that got the reply is sent again.
  return f.kind === 'stored' || f.kind === 'leak' || f.kind === 'prompt-leak' ? recs.slice(-1) : recs;
}
