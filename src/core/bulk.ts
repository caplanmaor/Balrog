import type { AttackType, BulkResult } from './types.js';

export const MARK = '\u00a7';
export const MAX_REQUESTS = 20_000;

export interface Position { start: number; end: number; value: string }

/** Payload positions are the spans between pairs of marks: `id=\u00a71001\u00a7`. */
export function positions(raw: string): Position[] {
  const out: Position[] = [];
  let open = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== MARK) continue;
    if (open === -1) open = i;
    else { out.push({ start: open, end: i + 1, value: raw.slice(open + 1, i) }); open = -1; }
  }
  return out;
}

function build(raw: string, pos: Position[], values: string[]): string {
  let out = '';
  let last = 0;
  pos.forEach((p, i) => { out += raw.slice(last, p.start) + values[i]; last = p.end; });
  return (out + raw.slice(last)).split(MARK).join('');
}

export interface Planned { payloads: string[]; raw: string }

/**
 * The four attack types:
 * - sniper: one list; each position in turn takes each payload while the others keep their original value.
 * - battering-ram: one list; every position takes the same payload.
 * - pitchfork: one list per position, walked in step.
 * - cluster-bomb: one list per position, every combination.
 */
export function plan(raw: string, type: AttackType, sets: string[][]): Planned[] {
  const pos = positions(raw);
  if (!pos.length) throw new Error(`Mark at least one payload position, like id=${MARK}1001${MARK}.`);
  const original = pos.map((p) => p.value);
  const first = sets[0] ?? [];
  if (!first.length) throw new Error('Add at least one payload.');
  const out: Planned[] = [];
  const add = (values: string[]) => {
    if (out.length >= MAX_REQUESTS) throw new Error(`This attack would send more than ${MAX_REQUESTS} requests. Use fewer payloads or positions.`);
    out.push({ payloads: values, raw: build(raw, pos, values) });
  };
  if (type === 'sniper') {
    pos.forEach((_p, i) => first.forEach((payload) => add(original.map((v, j) => (j === i ? payload : v)))));
  } else if (type === 'battering-ram') {
    first.forEach((payload) => add(pos.map(() => payload)));
  } else {
    if (sets.length < pos.length || sets.slice(0, pos.length).some((s) => !s.length)) {
      throw new Error(`${type} needs one payload list per position: ${pos.length} positions, ${sets.filter((s) => s.length).length} lists.`);
    }
    const lists = sets.slice(0, pos.length);
    if (type === 'pitchfork') {
      const n = Math.min(...lists.map((l) => l.length));
      for (let i = 0; i < n; i++) add(lists.map((l) => l[i]));
    } else {
      const idx = lists.map(() => 0);
      for (;;) {
        add(lists.map((l, i) => l[idx[i]]));
        let k = lists.length - 1;
        while (k >= 0 && ++idx[k] === lists[k].length) idx[k--] = 0;
        if (k < 0) break;
      }
    }
  }
  return out;
}

export interface ResultGroup { status: number | null; length: number | null; matches: number[]; count: number; examples: string[]; firstIdx: number }

/** Buckets responses that look alike, rarest first: the odd one out is usually the interesting one. */
export function groupResults(results: BulkResult[]): ResultGroup[] {
  const groups = new Map<string, ResultGroup>();
  for (const r of results) {
    const key = `${r.status}|${r.length}|${r.matches.join(',')}`;
    const g = groups.get(key) ?? { status: r.status, length: r.length, matches: r.matches, count: 0, examples: [], firstIdx: r.idx };
    g.count++;
    if (g.examples.length < 3) g.examples.push(r.payloads.join(' / '));
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.count - b.count);
}
