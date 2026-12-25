export type Actor = { kind: 'tester' } | { kind: 'agent'; name: string };
export const TESTER: Actor = { kind: 'tester' };
export const actorLabel = (a: Actor) => (a.kind === 'tester' ? 'tester' : `agent:${a.name}`);

export type Mode = 'manual' | 'assist' | 'auto';
export type HeaderPairs = [string, string][];

export interface Target {
  scheme: 'http' | 'https';
  host: string;
  port: number;
}

export interface ScopeRule {
  /** Host glob, `*` matches any run of characters. e.g. `*.example.com` */
  host: string;
  scheme?: 'http' | 'https';
  port?: number;
  /** Path prefix, e.g. `/api/` */
  pathPrefix?: string;
}
export interface Scope {
  include: ScopeRule[];
  exclude: ScopeRule[];
}

export interface TaskLimits {
  maxRequests: number;
  maxRatePerSec: number;
  maxSpendUsd: number;
}
export interface TaskState {
  mode: Mode;
  limits: TaskLimits | null;
  used: { requests: number; spendUsd: number };
  takenOver: boolean;
  /** Action-log id at the moment of take over; hand back reports tester actions after it. */
  takeoverLogId: number | null;
}

export interface MatchReplaceRule {
  id: string;
  enabled: boolean;
  on: 'request-header' | 'request-body' | 'request-url' | 'response-header' | 'response-body';
  /** JavaScript regular expression source */
  match: string;
  replace: string;
  note?: string;
  author: string;
}

export interface Identity {
  /** Strings that belong only to this user (email, account number, name). Proof of an IDOR needs one of these in the other user's response. */
  markers: string[];
  /** Latest authentication headers seen per host for this profile. */
  auth: Record<string, Record<string, string>>;
  /** When each host's session was last seen, so a stale one can be told from a fresh one. */
  at?: Record<string, number>;
  /** How to sign this user in again: requests to replay in order, and where the session comes out. */
  signIn?: { steps: number[]; tokenField?: string; tokenHost?: string; scheme?: string };
}

export interface SenderTab {
  id: number;
  title: string;
  group: string | null;
  target: Target;
  raw: string;
  author: string;
  /** Field keys (see fieldsOf) the tester pinned. Agents cannot change them. */
  pins: string[];
  /** Field keys the last agent edit changed, for highlighting. */
  changed: string[];
  lastRequestId: number | null;
}

export type Source = 'proxy' | 'sender' | 'access' | 'bulk';

export interface Lead {
  id: number;
  parentId: number | null;
  /** area: a part of the target or stack. lead: one idea to test. group: a named bundle of leads. */
  kind: 'area' | 'lead' | 'group';
  title: string;
  note: string;
  author: string;
  /** Set when someone stopped working on it. The reason is kept so a dead end explains itself. */
  stopReason: string | null;
  /** The path this lead concerns, like /api/orders/{id}. When unset it is worked out from the requests sent for the lead. */
  endpoint: string | null;
  /** What the requests sent for this lead showed, in the author's words. Evidence, not proof: only a finding confirms. */
  claim: string | null;
  /** True once the tester placed or renamed it by hand; agents then leave its position alone. */
  placedByTester: boolean;
  pos: number;
  ts: number;
}

export type AttackType = 'sniper' | 'battering-ram' | 'pitchfork' | 'cluster-bomb';
export interface BulkAttack {
  id: number;
  title: string;
  target: Target;
  /** Request text with payload positions marked like §value§. */
  raw: string;
  type: AttackType;
  payloadSets: string[][];
  ratePerSec: number;
  /** Regular expressions counted in each response. */
  match: string[];
  author: string;
  status: 'draft' | 'running' | 'done' | 'stopped';
  total: number;
  done: number;
}
export interface BulkResult {
  idx: number;
  payloads: string[];
  requestId: number | null;
  status: number | null;
  length: number | null;
  ms: number | null;
  matches: number[];
  error: string | null;
}

export interface RequestSummary {
  id: number;
  ts: number;
  source: Source;
  author: string;
  reason: string | null;
  identity: string | null;
  method: string;
  scheme: string;
  host: string;
  port: number;
  path: string;
  status: number | null;
  respLength: number | null;
  mime: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface RequestRecord extends RequestSummary {
  reqHeaders: HeaderPairs;
  reqBody: Buffer;
  respHeaders: HeaderPairs;
  respBody: Buffer;
  /** Exact bytes sent, when sent by Request Sender. */
  rawRequest: Buffer | null;
}

export type Outcome = 'ok' | 'blocked' | 'needs_approval' | 'error';

export interface LogEntry {
  id: number;
  ts: number;
  author: string;
  action: string;
  tool: string;
  params: unknown;
  reason: string | null;
  outcome: Outcome;
  detail: string | null;
  approvalId: number | null;
  undoable: boolean;
  undone: boolean;
  leadId: number | null;
}

export interface Approval {
  id: number;
  ts: number;
  author: string;
  action: string;
  params: unknown;
  reason: string | null;
  why: string;
  status: 'pending' | 'approved' | 'denied' | 'used';
}

export interface Finding {
  id: number;
  ts: number;
  author: string;
  kind: string;
  title: string;
  /** `confirmed` only when a fixed proof rule passed. `needs_review` otherwise. */
  status: 'confirmed' | 'needs_review';
  proof: string;
  evidence: unknown;
  requestIds: number[];
  /** The agent's view, kept apart from the proof. */
  agentOpinion: string | null;
  leadId: number | null;
}

export interface ActionResult<T = unknown> {
  status: Outcome;
  result?: T;
  message?: string;
  approvalId?: number;
  logId?: number;
}

export class BlockedError extends Error {}
