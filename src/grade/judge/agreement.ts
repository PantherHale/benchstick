/**
 * How much the judges agree.
 *
 * - Per pair: share of judges that agree with the panel decision.
 * - Per judge: order-swap consistency (same winner whichever solution was
 *   shown first). Low consistency = position bias or noise.
 * - Over a batch: Krippendorff's alpha (nominal), which handles judges that
 *   did not rate every pair. 1 = perfect agreement, 0 = chance level,
 *   < 0 = systematic disagreement. Rule of thumb used here: alpha < 0.4 is
 *   flagged as LOW (judge verdicts should not be trusted alone).
 */
import type { Winner } from '../types.ts';

export const LOW_ALPHA = 0.4;
export const LOW_PAIR_AGREEMENT = 2 / 3;

/** Plurality of the votes; equal top counts between a and b -> tie. Null when no votes. */
export function plurality(votes: readonly Winner[]): Winner | null {
  if (votes.length === 0) return null;
  const n = { a: 0, b: 0, tie: 0 };
  for (const v of votes) n[v]++;
  if (n.a > n.b && n.a >= n.tie) return 'a';
  if (n.b > n.a && n.b >= n.tie) return 'b';
  return 'tie';
}

/** Krippendorff's alpha for nominal data. `units` = the values given to each item (missing ones left out). */
export function krippendorffAlpha(units: ReadonlyArray<readonly string[]>): number | null {
  const o = new Map<string, Map<string, number>>();
  const add = (c: string, k: string, w: number): void => {
    const row = o.get(c) ?? new Map<string, number>();
    row.set(k, (row.get(k) ?? 0) + w);
    o.set(c, row);
  };
  for (const u of units) {
    const m = u.length;
    if (m < 2) continue;
    for (let i = 0; i < m; i++) for (let j = 0; j < m; j++) if (i !== j) add(u[i] as string, u[j] as string, 1 / (m - 1));
  }
  const nc = new Map<string, number>();
  for (const [c, row] of o) nc.set(c, [...row.values()].reduce((a, b) => a + b, 0));
  const n = [...nc.values()].reduce((a, b) => a + b, 0);
  if (n <= 1) return null;
  let observed = 0;
  for (const [c, row] of o) for (const [k, v] of row) if (c !== k) observed += v;
  let expected = 0;
  for (const [c, x] of nc) for (const [k, y] of nc) if (c !== k) expected += x * y;
  if (expected === 0) return null; // everyone always gave the same value: alpha undefined
  return 1 - ((n - 1) * observed) / expected;
}
