import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type {
  Approval, BulkAttack, BulkResult, Finding, HeaderPairs, Lead, LogEntry, Outcome, RequestRecord, RequestSummary, SenderTab, Source, Target,
} from './types.js';
import { header, looksText } from './httpText.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS bodies (hash TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL, author TEXT NOT NULL, reason TEXT,
  identity TEXT, method TEXT NOT NULL, scheme TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
  path TEXT NOT NULL, req_headers TEXT NOT NULL, req_body TEXT, raw_request TEXT,
  status INTEGER, resp_headers TEXT, resp_body TEXT, resp_length INTEGER, mime TEXT, duration_ms INTEGER, error TEXT
);
CREATE INDEX IF NOT EXISTS requests_host ON requests(host, path);
CREATE VIRTUAL TABLE IF NOT EXISTS requests_fts USING fts5(url, req, resp, tokenize = 'trigram');
CREATE TABLE IF NOT EXISTS ws_messages (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, stream TEXT NOT NULL, direction TEXT NOT NULL, binary INTEGER NOT NULL, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS action_log (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, author TEXT NOT NULL, action TEXT NOT NULL, tool TEXT NOT NULL,
  params TEXT, reason TEXT, outcome TEXT NOT NULL, detail TEXT, approval_id INTEGER, undo TEXT, undone INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, author TEXT NOT NULL, action TEXT NOT NULL, params TEXT NOT NULL,
  reason TEXT, why TEXT NOT NULL, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL, proof TEXT NOT NULL, evidence TEXT NOT NULL, request_ids TEXT NOT NULL, agent_opinion TEXT
);
CREATE TABLE IF NOT EXISTS sender_tabs (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, grp TEXT, target TEXT NOT NULL, raw TEXT NOT NULL, author TEXT NOT NULL,
  pins TEXT NOT NULL DEFAULT '[]', changed TEXT NOT NULL DEFAULT '[]', last_request_id INTEGER
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY, parent_id INTEGER, kind TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', author TEXT NOT NULL,
  stop_reason TEXT, placed_by_tester INTEGER NOT NULL DEFAULT 0, pos REAL NOT NULL DEFAULT 0, ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bulk_attacks (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, target TEXT NOT NULL, raw TEXT NOT NULL, type TEXT NOT NULL, payload_sets TEXT NOT NULL,
  rate REAL NOT NULL, match TEXT NOT NULL, author TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', total INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bulk_results (
  attack_id INTEGER NOT NULL, idx INTEGER NOT NULL, payloads TEXT NOT NULL, request_id INTEGER, status INTEGER, length INTEGER, ms INTEGER,
  matches TEXT NOT NULL, error TEXT, PRIMARY KEY (attack_id, idx)
);
CREATE TABLE IF NOT EXISTS secrets (placeholder TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const FTS_BODY_LIMIT = 64 * 1024;

export interface NewRequest {
  source: Source; author: string; reason?: string | null; identity?: string | null; leadId?: number | null;
  method: string; target: Target; path: string; reqHeaders: HeaderPairs; reqBody: Buffer; rawRequest?: Buffer | null;
}
export interface NewResponse {
  status: number | null; respHeaders: HeaderPairs; respBody: Buffer; durationMs: number; error?: string | null;
}
export interface TrafficFilter {
  search?: string; host?: string; method?: string; status?: number; author?: string; source?: Source;
  identity?: string; limit?: number; beforeId?: number; leadId?: number;
}

const SUMMARY_COLS = `id, ts, source, author, reason, identity, method, scheme, host, port, path, status,
  resp_length AS respLength, mime, duration_ms AS durationMs, error, lead_id AS leadId`;

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    this.db.exec(`CREATE TABLE IF NOT EXISTS callbacks (token TEXT PRIMARY KEY, ts INTEGER NOT NULL, note TEXT NOT NULL, author TEXT NOT NULL, lead_id INTEGER);
      CREATE TABLE IF NOT EXISTS callback_hits (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, token TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, remote TEXT NOT NULL, headers TEXT NOT NULL, body TEXT NOT NULL);`);
    // Columns added after the first release. Older project files gain them on open.
    for (const [table, column] of [['requests', 'lead_id INTEGER'], ['action_log', 'lead_id INTEGER'], ['findings', 'lead_id INTEGER'], ['leads', 'endpoint TEXT'], ['leads', 'claim TEXT'], ['callbacks', 'serve TEXT'], ['callbacks', 'content_type TEXT']]) {
      const have = (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column.split(' ')[0]);
      if (!have) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS requests_lead ON requests(lead_id)');
    // Nothing runs across a restart: a Bulk Sender run the app was closed on is stopped, not running.
    this.db.exec("UPDATE bulk_attacks SET status = 'stopped' WHERE status = 'running'");
  }
  close() { this.db.close(); }

  // --- key/value settings
  kvGet<T>(key: string, def: T): T {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : def;
  }
  kvSet(key: string, value: unknown) {
    this.db.prepare('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  // --- bodies, stored once by hash
  private putBody(buf: Buffer | null | undefined): string | null {
    if (!buf || buf.length === 0) return null;
    const hash = createHash('sha256').update(buf).digest('hex');
    this.db.prepare('INSERT OR IGNORE INTO bodies(hash, data) VALUES(?, ?)').run(hash, buf);
    return hash;
  }
  private getBody(hash: string | null): Buffer {
    if (!hash) return Buffer.alloc(0);
    const row = this.db.prepare('SELECT data FROM bodies WHERE hash = ?').get(hash) as { data: Uint8Array } | undefined;
    return row ? Buffer.from(row.data) : Buffer.alloc(0);
  }

  // --- requests
  insertRequest(r: NewRequest): number {
    const res = this.db.prepare(
      `INSERT INTO requests(ts, source, author, reason, identity, method, scheme, host, port, path, req_headers, req_body, raw_request, lead_id)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(Date.now(), r.source, r.author, r.reason ?? null, r.identity ?? null, r.method, r.target.scheme, r.target.host,
      r.target.port, r.path, JSON.stringify(r.reqHeaders), this.putBody(r.reqBody), this.putBody(r.rawRequest), r.leadId ?? null);
    const id = Number(res.lastInsertRowid);
    const reqText = r.reqHeaders.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n' + this.ftsBody(r.reqBody, header(r.reqHeaders, 'content-type'));
    this.db.prepare('INSERT INTO requests_fts(rowid, url, req, resp) VALUES(?, ?, ?, ?)')
      .run(id, `${r.method} ${r.target.scheme}://${r.target.host}${r.path}`, reqText, '');
    return id;
  }
  private ftsBody(body: Buffer, mime?: string | null): string {
    return body.length && looksText(body, mime) ? body.subarray(0, FTS_BODY_LIMIT).toString('utf8') : '';
  }
  setResponse(id: number, r: NewResponse) {
    const mime = (header(r.respHeaders, 'content-type') ?? '').split(';')[0].trim() || null;
    this.db.prepare(
      `UPDATE requests SET status = ?, resp_headers = ?, resp_body = ?, resp_length = ?, mime = ?, duration_ms = ?, error = ? WHERE id = ?`,
    ).run(r.status, JSON.stringify(r.respHeaders), this.putBody(r.respBody), r.respBody.length, mime, Math.round(r.durationMs), r.error ?? null, id);
    const text = r.respHeaders.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n' + this.ftsBody(r.respBody, mime);
    this.db.prepare('UPDATE requests_fts SET resp = ? WHERE rowid = ?').run(text, id);
  }
  getRequest(id: number): RequestRecord | null {
    const row = this.db.prepare(
      `SELECT ${SUMMARY_COLS}, req_headers, req_body, resp_headers, resp_body, raw_request FROM requests WHERE id = ?`,
    ).get(id) as any;
    if (!row) return null;
    const { req_headers, req_body, resp_headers, resp_body, raw_request, ...summary } = row;
    return {
      ...summary,
      reqHeaders: JSON.parse(req_headers), reqBody: this.getBody(req_body),
      respHeaders: resp_headers ? JSON.parse(resp_headers) : [], respBody: this.getBody(resp_body),
      rawRequest: raw_request ? this.getBody(raw_request) : null,
    };
  }
  listRequests(f: TrafficFilter = {}): RequestSummary[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.search) {
      if (f.search.length >= 3) {
        where.push('id IN (SELECT rowid FROM requests_fts WHERE requests_fts MATCH ?)');
        args.push('"' + f.search.replace(/"/g, '""') + '"');
      } else {
        where.push("(host || path) LIKE ? ESCAPE '\\'");
        args.push('%' + f.search.replace(/[\\%_]/g, '\\$&') + '%');
      }
    }
    if (f.host) { where.push('host = ?'); args.push(f.host); }
    if (f.method) { where.push('method = ?'); args.push(f.method.toUpperCase()); }
    if (f.status) { where.push('status = ?'); args.push(f.status); }
    if (f.source) { where.push('source = ?'); args.push(f.source); }
    if (f.identity) { where.push('identity = ?'); args.push(f.identity); }
    if (f.author) {
      if (f.author === 'agent') where.push("author LIKE 'agent:%'");
      else { where.push('author = ?'); args.push(f.author); }
    }
    if (f.beforeId) { where.push('id < ?'); args.push(f.beforeId); }
    if (f.leadId) { where.push('lead_id = ?'); args.push(f.leadId); }
    const sql = `SELECT ${SUMMARY_COLS} FROM requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.min(f.limit ?? 200, 2000)) as unknown as RequestSummary[];
  }
  siteMap(): { scheme: string; host: string; port: number; path: string; methods: string; count: number; statuses: string }[] {
    return this.db.prepare(
      `SELECT scheme, host, port, CASE WHEN instr(path, '?') > 0 THEN substr(path, 1, instr(path, '?') - 1) ELSE path END AS path,
        group_concat(DISTINCT method) AS methods, count(*) AS count, group_concat(DISTINCT status) AS statuses
       FROM requests GROUP BY scheme, host, port, 4 ORDER BY host, 4`,
    ).all() as any;
  }

  addWsMessage(stream: string, direction: 'sent' | 'received', binary: boolean, data: Buffer) {
    this.db.prepare('INSERT INTO ws_messages(ts, stream, direction, binary, data) VALUES(?, ?, ?, ?, ?)')
      .run(Date.now(), stream, direction, binary ? 1 : 0, data);
  }
  listWsMessages(limit = 200) {
    return (this.db.prepare('SELECT id, ts, stream, direction, binary, data FROM ws_messages ORDER BY id DESC LIMIT ?').all(limit) as any[])
      .map((r) => ({ ...r, binary: !!r.binary, data: r.binary ? Buffer.from(r.data).toString('base64') : Buffer.from(r.data).toString('utf8') }));
  }

  // --- action log
  log(e: { author: string; action: string; tool: string; params: unknown; reason?: string | null; outcome: Outcome;
    detail?: string | null; approvalId?: number | null; undo?: unknown; leadId?: number | null }): number {
    const res = this.db.prepare(
      'INSERT INTO action_log(ts, author, action, tool, params, reason, outcome, detail, approval_id, undo, lead_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(Date.now(), e.author, e.action, e.tool, JSON.stringify(e.params ?? null), e.reason ?? null, e.outcome, e.detail ?? null,
      e.approvalId ?? null, e.undo === undefined ? null : JSON.stringify(e.undo), e.leadId ?? null);
    return Number(res.lastInsertRowid);
  }
  private logRow = (r: any): LogEntry => ({
    id: r.id, ts: r.ts, author: r.author, action: r.action, tool: r.tool, params: JSON.parse(r.params ?? 'null'), reason: r.reason,
    outcome: r.outcome, detail: r.detail, approvalId: r.approval_id, undoable: r.undo !== null && !r.undone, undone: !!r.undone, leadId: r.lead_id ?? null,
  });
  listLog(f: { author?: string; afterId?: number; limit?: number; mutatingOnly?: boolean } = {}): LogEntry[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.author === 'agent') where.push("author LIKE 'agent:%'");
    else if (f.author) { where.push('author = ?'); args.push(f.author); }
    if (f.afterId) { where.push('id > ?'); args.push(f.afterId); }
    const sql = `SELECT * FROM action_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, f.limit ?? 200) as any[]).map(this.logRow);
  }
  lastLogId(): number {
    return ((this.db.prepare('SELECT max(id) AS m FROM action_log').get() as any).m as number) ?? 0;
  }
  getUndo(id: number): { entry: LogEntry; undo: any } | null {
    const r = this.db.prepare('SELECT * FROM action_log WHERE id = ?').get(id) as any;
    return r ? { entry: this.logRow(r), undo: r.undo ? JSON.parse(r.undo) : null } : null;
  }
  markUndone(id: number) { this.db.prepare('UPDATE action_log SET undone = 1 WHERE id = ?').run(id); }

  // --- approvals
  createApproval(a: Omit<Approval, 'id' | 'ts' | 'status'>): number {
    return Number(this.db.prepare('INSERT INTO approvals(ts, author, action, params, reason, why, status) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), a.author, a.action, JSON.stringify(a.params), a.reason ?? null, a.why, 'pending').lastInsertRowid);
  }
  getApproval(id: number): Approval | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as any;
    return r ? { ...r, params: JSON.parse(r.params) } : null;
  }
  setApprovalStatus(id: number, status: Approval['status']) {
    this.db.prepare('UPDATE approvals SET status = ? WHERE id = ?').run(status, id);
  }
  listApprovals(status?: string): Approval[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY id DESC LIMIT 200').all(status)
      : this.db.prepare('SELECT * FROM approvals ORDER BY id DESC LIMIT 200').all();
    return (rows as any[]).map((r) => ({ ...r, params: JSON.parse(r.params) }));
  }

  // --- findings
  addFinding(f: Omit<Finding, 'id' | 'ts' | 'agentOpinion'>): number {
    return Number(this.db.prepare(
      'INSERT INTO findings(ts, author, kind, title, status, proof, evidence, request_ids, lead_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(Date.now(), f.author, f.kind, f.title, f.status, f.proof, JSON.stringify(f.evidence), JSON.stringify(f.requestIds), f.leadId ?? null).lastInsertRowid);
  }
  private findingRow = (r: any): Finding => ({
    id: r.id, ts: r.ts, author: r.author, kind: r.kind, title: r.title, status: r.status, proof: r.proof,
    evidence: JSON.parse(r.evidence), requestIds: JSON.parse(r.request_ids), agentOpinion: r.agent_opinion, leadId: r.lead_id ?? null,
  });
  listFindings(): Finding[] {
    return (this.db.prepare('SELECT * FROM findings ORDER BY id DESC').all() as any[]).map(this.findingRow);
  }
  getFinding(id: number): Finding | null {
    const r = this.db.prepare('SELECT * FROM findings WHERE id = ?').get(id);
    return r ? this.findingRow(r) : null;
  }
  addCallback(c: { token: string; note: string; author: string; leadId: number | null; serve?: string | null; contentType?: string | null }) {
    this.db.prepare('INSERT INTO callbacks(token, ts, note, author, lead_id, serve, content_type) VALUES(?, ?, ?, ?, ?, ?, ?)').run(c.token, Date.now(), c.note, c.author, c.leadId, c.serve ?? null, c.contentType ?? null);
  }
  getCallback(token: string): { token: string; ts: number; note: string; author: string; serve: string | null; contentType: string | null } | null {
    return (this.db.prepare('SELECT token, ts, note, author, serve, content_type AS contentType FROM callbacks WHERE token = ?').get(token) as any) ?? null;
  }
  removeCallback(token: string) {
    this.db.prepare('DELETE FROM callback_hits WHERE token = ?').run(token);
    this.db.prepare('DELETE FROM callbacks WHERE token = ?').run(token);
  }
  /** Recorded requests that carried a callback address, oldest first. */
  requestsCarrying(token: string): number[] {
    return (this.db.prepare(`SELECT rowid FROM requests_fts WHERE requests_fts MATCH ? ORDER BY rowid LIMIT 8`).all(`{url req} : "${token}"`) as { rowid: number }[]).map((r) => r.rowid);
  }
  listCallbacks(): { token: string; ts: number; note: string; author: string; hits: number; serve: string | null }[] {
    return this.db.prepare('SELECT c.token, c.ts, c.note, c.author, c.serve, (SELECT count(*) FROM callback_hits h WHERE h.token = c.token) AS hits FROM callbacks c ORDER BY c.ts DESC LIMIT 200').all() as any;
  }
  addCallbackHit(h: { token: string; method: string; path: string; remote: string; headers: [string, string][]; body: string }) {
    this.db.prepare('INSERT INTO callback_hits(ts, token, method, path, remote, headers, body) VALUES(?, ?, ?, ?, ?, ?, ?)').run(Date.now(), h.token, h.method, h.path, h.remote, JSON.stringify(h.headers), h.body);
  }
  /** Newest first. */
  listCallbackHits(token?: string, limit = 100): { id: number; ts: number; token: string; method: string; path: string; remote: string; headers: [string, string][]; body: string }[] {
    const rows = token
      ? this.db.prepare('SELECT * FROM callback_hits WHERE token = ? ORDER BY id DESC LIMIT ?').all(token, limit)
      : this.db.prepare('SELECT * FROM callback_hits ORDER BY id DESC LIMIT ?').all(limit);
    return (rows as any[]).map((r) => ({ ...r, headers: JSON.parse(r.headers) }));
  }
  /**
   * Endpoints that look like an AI feature. A POST counts when its path is named like one, when it sends a chat-shaped body
   * (messages with roles, or a prompt), or when the reply comes in pieces. A GET counts only when its path is named like one and the reply is a stream:
   * a plain event stream is more often notifications.
   */
  aiPaths(): { host: string; port: number; path: string }[] {
    const named = "(path LIKE '%chat%' OR path LIKE '%completion%' OR path LIKE '%assistant%' OR path LIKE '%copilot%' OR path LIKE '%/ask%' OR path LIKE '%llm%' OR path LIKE '%/ai/%' OR path LIKE '%/ai' OR path LIKE '%prompt%' OR path LIKE '%generate%' OR path LIKE '%/agent%' OR path LIKE '%/v1/messages%' OR path LIKE '%/v1/responses%')";
    const stream = "(mime LIKE '%event-stream%' OR mime LIKE '%ndjson%' OR mime LIKE '%jsonl%')";
    const rows = this.db.prepare(`SELECT DISTINCT host, port, path FROM requests WHERE (method = 'POST' AND (${named} OR ${stream}
      OR id IN (SELECT rowid FROM requests_fts WHERE requests_fts MATCH 'req : ("messages" AND "role" AND "content") OR req : "prompt"')))
      OR (method = 'GET' AND ${named} AND ${stream}) LIMIT 500`).all() as { host: string; port: number; path: string }[];
    return rows.map((r) => ({ ...r, path: r.path.split('?')[0] }));
  }
  /** Labels requests as sent by a test user. A request that already has a user keeps it. */
  tagIdentity(ids: number[], name: string) {
    const q = this.db.prepare('UPDATE requests SET identity = ? WHERE id = ? AND identity IS NULL');
    for (const id of ids) q.run(name, id);
  }
  removeFinding(id: number) { this.db.prepare('DELETE FROM findings WHERE id = ?').run(id); }
  setFindingEvidence(id: number, evidence: unknown) {
    this.db.prepare('UPDATE findings SET evidence = ? WHERE id = ?').run(JSON.stringify(evidence), id);
  }
  /** Counts requests that were sent before the lead existed towards it. A request already counted for another lead stays there. */
  creditRequests(leadId: number, ids: number[], move = false): number {
    let n = 0;
    const q = this.db.prepare(`UPDATE requests SET lead_id = ? WHERE id = ?${move ? '' : ' AND lead_id IS NULL'}`);
    for (const id of ids) n += Number(q.run(leadId, id).changes);
    return n;
  }
  setFindingOpinion(id: number, opinion: string) {
    this.db.prepare('UPDATE findings SET agent_opinion = ? WHERE id = ?').run(opinion, id);
  }

  // --- Request Sender tabs
  private tabRow = (r: any): SenderTab => ({
    id: r.id, title: r.title, group: r.grp, target: JSON.parse(r.target), raw: r.raw, author: r.author,
    pins: JSON.parse(r.pins), changed: JSON.parse(r.changed), lastRequestId: r.last_request_id,
  });
  createTab(t: Omit<SenderTab, 'id' | 'pins' | 'changed' | 'lastRequestId'> & { changed?: string[] }): SenderTab {
    const id = Number(this.db.prepare('INSERT INTO sender_tabs(title, grp, target, raw, author, changed) VALUES(?, ?, ?, ?, ?, ?)')
      .run(t.title, t.group ?? null, JSON.stringify(t.target), t.raw, t.author, JSON.stringify(t.changed ?? [])).lastInsertRowid);
    return this.getTab(id)!;
  }
  getTab(id: number): SenderTab | null {
    const r = this.db.prepare('SELECT * FROM sender_tabs WHERE id = ?').get(id);
    return r ? this.tabRow(r) : null;
  }
  listTabs(): SenderTab[] {
    return (this.db.prepare('SELECT * FROM sender_tabs ORDER BY id').all() as any[]).map(this.tabRow);
  }
  saveTab(t: SenderTab) {
    this.db.prepare('UPDATE sender_tabs SET title = ?, grp = ?, target = ?, raw = ?, author = ?, pins = ?, changed = ?, last_request_id = ? WHERE id = ?')
      .run(t.title, t.group, JSON.stringify(t.target), t.raw, t.author, JSON.stringify(t.pins), JSON.stringify(t.changed), t.lastRequestId, t.id);
  }
  deleteTab(id: number) { this.db.prepare('DELETE FROM sender_tabs WHERE id = ?').run(id); }

  // --- leads (the research graph is drawn from these plus what the log shows actually ran)
  private leadRow = (r: any): Lead => ({
    id: r.id, parentId: r.parent_id, kind: r.kind, title: r.title, note: r.note, author: r.author, stopReason: r.stop_reason,
    placedByTester: !!r.placed_by_tester, pos: r.pos, ts: r.ts, endpoint: r.endpoint ?? null, claim: r.claim ?? null,
  });
  addLead(l: Pick<Lead, 'parentId' | 'kind' | 'title' | 'note' | 'author' | 'placedByTester'> & { endpoint?: string | null }): Lead {
    const pos = ((this.db.prepare('SELECT max(pos) AS m FROM leads').get() as any).m ?? 0) + 1;
    const id = Number(this.db.prepare('INSERT INTO leads(parent_id, kind, title, note, author, placed_by_tester, pos, ts, endpoint) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(l.parentId, l.kind, l.title, l.note, l.author, l.placedByTester ? 1 : 0, pos, Date.now(), l.endpoint ?? null).lastInsertRowid);
    return this.getLead(id)!;
  }
  getLead(id: number): Lead | null {
    const r = this.db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
    return r ? this.leadRow(r) : null;
  }
  listLeads(): Lead[] { return (this.db.prepare('SELECT * FROM leads ORDER BY pos').all() as any[]).map(this.leadRow); }
  saveLead(l: Lead) {
    this.db.prepare('UPDATE leads SET parent_id = ?, kind = ?, title = ?, note = ?, stop_reason = ?, placed_by_tester = ?, pos = ?, endpoint = ?, claim = ? WHERE id = ?')
      .run(l.parentId, l.kind, l.title, l.note, l.stopReason, l.placedByTester ? 1 : 0, l.pos, l.endpoint, l.claim, l.id);
  }
  /** Every recorded path with how often it was requested, split by the lead the request was sent for. */
  pathCounts(): { scheme: string; host: string; port: number; path: string; leadId: number | null; n: number; firstId: number; found: number }[] {
    return this.db.prepare('SELECT scheme, host, port, path, lead_id AS leadId, count(*) AS n, min(id) AS firstId, sum(CASE WHEN status IS NOT NULL AND status NOT IN (404, 405) THEN 1 ELSE 0 END) AS found FROM requests GROUP BY scheme, host, port, path, lead_id').all() as any[];
  }
  deleteLead(id: number) { this.db.prepare('DELETE FROM leads WHERE id = ?').run(id); }
  /** What actually ran for each lead: requests sent, the time of the latest one, and findings by status. */
  leadActivity(): Map<number, { requests: number; lastTs: number; confirmed: number; byHand: number; needsReview: number; actions: number }> {
    const out = new Map<number, { requests: number; lastTs: number; confirmed: number; byHand: number; needsReview: number; actions: number }>();
    const at = (id: number) => { if (!out.has(id)) out.set(id, { requests: 0, lastTs: 0, confirmed: 0, byHand: 0, needsReview: 0, actions: 0 }); return out.get(id)!; };
    for (const r of this.db.prepare('SELECT lead_id AS id, count(*) AS n, max(ts) AS last FROM requests WHERE lead_id IS NOT NULL GROUP BY lead_id').all() as any[]) {
      const a = at(r.id); a.requests = r.n; a.lastTs = r.last;
    }
    for (const r of this.db.prepare("SELECT lead_id AS id, count(*) AS n, max(ts) AS last FROM action_log WHERE lead_id IS NOT NULL AND outcome = 'ok' GROUP BY lead_id").all() as any[]) {
      const a = at(r.id); a.actions = r.n; a.lastTs = Math.max(a.lastTs, r.last);
    }
    for (const r of this.db.prepare("SELECT lead_id AS id, status, kind = 'by-hand' AS hand, count(*) AS n FROM findings WHERE lead_id IS NOT NULL GROUP BY lead_id, status, 3").all() as any[]) {
      const a = at(r.id);
      if (r.status !== 'confirmed') a.needsReview += r.n;
      else { a.confirmed += r.n; if (r.hand) a.byHand += r.n; }
    }
    return out;
  }
  setFindingLead(id: number, leadId: number | null) { this.db.prepare('UPDATE findings SET lead_id = ? WHERE id = ?').run(leadId, id); }

  // --- Bulk Sender
  private attackRow = (r: any): BulkAttack => ({
    id: r.id, title: r.title, target: JSON.parse(r.target), raw: r.raw, type: r.type, payloadSets: JSON.parse(r.payload_sets), ratePerSec: r.rate,
    match: JSON.parse(r.match), author: r.author, status: r.status, total: r.total,
    done: (this.db.prepare('SELECT count(*) AS n FROM bulk_results WHERE attack_id = ?').get(r.id) as any).n,
  });
  saveAttack(a: Omit<BulkAttack, 'id' | 'done'> & { id?: number }): BulkAttack {
    const args = [a.title, JSON.stringify(a.target), a.raw, a.type, JSON.stringify(a.payloadSets), a.ratePerSec, JSON.stringify(a.match), a.author, a.status, a.total];
    let id = a.id;
    if (id) this.db.prepare('UPDATE bulk_attacks SET title = ?, target = ?, raw = ?, type = ?, payload_sets = ?, rate = ?, match = ?, author = ?, status = ?, total = ? WHERE id = ?').run(...args, id);
    else id = Number(this.db.prepare('INSERT INTO bulk_attacks(title, target, raw, type, payload_sets, rate, match, author, status, total) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(...args).lastInsertRowid);
    return this.getAttack(id)!;
  }
  getAttack(id: number): BulkAttack | null {
    const r = this.db.prepare('SELECT * FROM bulk_attacks WHERE id = ?').get(id);
    return r ? this.attackRow(r) : null;
  }
  listAttacks(): BulkAttack[] { return (this.db.prepare('SELECT * FROM bulk_attacks ORDER BY id').all() as any[]).map(this.attackRow); }
  deleteAttack(id: number) {
    this.db.prepare('DELETE FROM bulk_results WHERE attack_id = ?').run(id);
    this.db.prepare('DELETE FROM bulk_attacks WHERE id = ?').run(id);
  }
  clearResults(id: number) { this.db.prepare('DELETE FROM bulk_results WHERE attack_id = ?').run(id); }
  addResult(attackId: number, r: BulkResult) {
    this.db.prepare('INSERT OR REPLACE INTO bulk_results(attack_id, idx, payloads, request_id, status, length, ms, matches, error) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(attackId, r.idx, JSON.stringify(r.payloads), r.requestId, r.status, r.length, r.ms, JSON.stringify(r.matches), r.error);
  }
  listResults(attackId: number): BulkResult[] {
    return (this.db.prepare('SELECT * FROM bulk_results WHERE attack_id = ? ORDER BY idx').all(attackId) as any[]).map((r) => ({
      idx: r.idx, payloads: JSON.parse(r.payloads), requestId: r.request_id, status: r.status, length: r.length, ms: r.ms, matches: JSON.parse(r.matches), error: r.error,
    }));
  }

  // --- secrets vault for placeholders shown to models
  putSecret(placeholder: string, value: string) {
    this.db.prepare('INSERT OR IGNORE INTO secrets(placeholder, value) VALUES(?, ?)').run(placeholder, value);
  }
  allSecrets(): { placeholder: string; value: string }[] {
    return this.db.prepare('SELECT placeholder, value FROM secrets').all() as any;
  }
}
