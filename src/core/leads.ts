import type { Lead } from './types.js';
import type { Store } from './store.js';

export type LeadStatus = 'confirmed' | 'needs_review' | 'active' | 'tested' | 'prepared' | 'idea' | 'dead_end' | 'dropped';

export interface LeadView extends Lead {
  status: LeadStatus;
  /** Requests actually sent for this lead. */
  requests: number;
  /** Other logged actions, such as drafted tabs. */
  actions: number;
  confirmed: number;
  needsReview: number;
  lastTs: number;
}

const ACTIVE_WINDOW_MS = 90_000;

/**
 * A lead's status comes from what the log shows ran, never from what an agent says about it.
 * "tested" needs at least one request sent. A stopped lead with no requests was dropped, not disproved.
 */
export function viewLeads(store: Store, now = Date.now()): LeadView[] {
  const activity = store.leadActivity();
  return store.listLeads().map((l) => {
    const a = activity.get(l.id) ?? { requests: 0, actions: 0, confirmed: 0, needsReview: 0, lastTs: 0 };
    let status: LeadStatus;
    if (a.confirmed) status = 'confirmed';
    else if (a.needsReview) status = 'needs_review';
    else if (l.stopReason !== null) status = a.requests ? 'dead_end' : 'dropped';
    else if (a.lastTs && now - a.lastTs < ACTIVE_WINDOW_MS) status = 'active';
    else if (a.requests) status = 'tested';
    else if (a.actions) status = 'prepared';
    else status = 'idea';
    return { ...l, status, ...a };
  });
}

/** True when `id` is `ancestor` or sits anywhere beneath it. Used to refuse moves that would make a loop. */
export function isWithin(leads: Lead[], id: number | null, ancestor: number): boolean {
  const byId = new Map(leads.map((l) => [l.id, l]));
  for (let cur = id, hops = 0; cur !== null && hops < 1000; hops++) {
    if (cur === ancestor) return true;
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}
