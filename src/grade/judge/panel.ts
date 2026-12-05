/**
 * The judge panel: blind, pairwise, order-swapped, multi-company.
 *
 * For each task, setups are compared in pairs: run i of setup A against run
 * i of setup B (same run number, so 3 runs per setup give 3 comparisons per
 * pair of setups, not 9). For each pair:
 *
 *  1. Judges whose company made either contestant are left out (a model
 *     never judges its own company). A judge whose company is unknown is
 *     left out too, because the rule could not be guaranteed.
 *  2. Each remaining judge sees the pair twice, in both orders, as
 *     "Solution 1 / Solution 2" (anonymised patches, see anonymize.ts).
 *     Same winner both times -> that winner; different -> tie, counted as
 *     an order-swap inconsistency.
 *  3. The panel decision is the plurality of the judges' decisions;
 *     agreement = share of judges that agree with it.
 *  4. Your override, if any, replaces the panel decision (final).
 *
 * Money: every call is priced before it is made (prompt size / 4 tokens in,
 * a fixed allowance out); the panel stops when the next call would pass the
 * judge budget. Local judges cost 0. Calls go through the P2 provider
 * adapters, injected as `call` (no network code here).
 */
import type { ReplayRun } from '../../replay/types.ts';
import type { RubricItem } from '../../rubric/learn.ts';
import type { JudgeOverride, JudgePair, JudgeSpec, JudgeVote, Winner } from '../types.ts';
import { LOW_PAIR_AGREEMENT, plurality } from './agreement.ts';
import { anonymizePatch, DEFAULT_MAX_PATCH_CHARS } from './anonymize.ts';
import { effectiveCompany } from './company.ts';
import { buildJudgePrompt, JUDGE_SYSTEM, mapBack, mapCriteria, parseJudgment } from './prompt.ts';

export const JUDGE_MAX_OUTPUT_TOKENS = 1500;

export interface JudgeCallResult {
  text: string;
  /** Actual cost of the call, null when unknown. */
  costUsd: number | null;
}

export type JudgeCall = (judge: JudgeSpec, req: { system: string; user: string; maxOutputTokens: number }) => Promise<JudgeCallResult>;

export interface PanelOptions {
  judges: readonly JudgeSpec[];
  call: JudgeCall;
  /** USD estimate for one call with this many prompt characters; null = unpriced. */
  estimateUsd: (judge: JudgeSpec, promptChars: number) => number | null;
  budgetUsd: number;
  rubric: readonly RubricItem[];
  rubricVersion: string | null;
  overrides: ReadonlyMap<string, JudgeOverride>;
  maxPatchChars?: number;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export interface PanelState {
  spentUsd: number;
  calls: number;
  stoppedForBudget: boolean;
}

export interface JudgeableRun {
  run: ReplayRun;
  /** The run's raw patch ('' = no changes, null = could not be read). */
  patch: string | null;
}

export function pairId(taskId: string, a: string, b: string, runIndex: number): string {
  return `${taskId}|${a}|${b}|${runIndex}`;
}

function contestantCompany(r: ReplayRun): { company: string; guessed: boolean } {
  return effectiveCompany(r.setup.company, r.setup.model);
}

/** Which judges may judge this pair, and which are left out (with why). */
export function eligibleJudges(judges: readonly JudgeSpec[], a: ReplayRun, b: ReplayRun): { ok: JudgeSpec[]; excluded: string[] } {
  const ca = contestantCompany(a).company;
  const cb = contestantCompany(b).company;
  const ok: JudgeSpec[] = [];
  const excluded: string[] = [];
  for (const j of judges) {
    if (j.company === 'unknown') excluded.push(`${j.ref} (company unknown; pin it with \`benchstick models add ${j.provider} ${j.model} --company NAME\`)`);
    else if (j.company === ca || j.company === cb) excluded.push(`${j.ref} (${j.company} made one of the two)`);
    else ok.push(j);
  }
  return { ok, excluded };
}

/** All pairs of one task (setups sorted, matching run numbers). */
export function pairsForTask(runs: readonly JudgeableRun[]): Array<{ a: JudgeableRun; b: JudgeableRun; runIndex: number }> {
  const bySetup = new Map<string, Map<number, JudgeableRun>>();
  for (const r of runs) {
    const m = bySetup.get(r.run.setup.id) ?? new Map<number, JudgeableRun>();
    m.set(r.run.runIndex, r);
    bySetup.set(r.run.setup.id, m);
  }
  const setups = [...bySetup.keys()].sort();
  const out: Array<{ a: JudgeableRun; b: JudgeableRun; runIndex: number }> = [];
  for (let i = 0; i < setups.length; i++) {
    for (let j = i + 1; j < setups.length; j++) {
      const ma = bySetup.get(setups[i] as string)!;
      const mb = bySetup.get(setups[j] as string)!;
      for (const idx of [...ma.keys()].sort((x, y) => x - y)) {
        const b = mb.get(idx);
        if (b) out.push({ a: ma.get(idx)!, b, runIndex: idx });
      }
    }
  }
  return out;
}

function finalize(p: JudgePair, overrides: ReadonlyMap<string, JudgeOverride>): JudgePair {
  const o = overrides.get(p.id);
  p.override = o ? { winner: o.winner, note: o.note, at: o.at } : null;
  p.final = p.override ? p.override.winner : p.panel;
  return p;
}

/** Judge every pair of one task. Mutates `state` (money spent, calls). */
export async function judgeTask(
  task: { id: string; request: string; batchId: string },
  runs: readonly JudgeableRun[],
  o: PanelOptions,
  state: PanelState,
): Promise<JudgePair[]> {
  const log = o.log ?? (() => {});
  const out: JudgePair[] = [];
  for (const { a, b, runIndex } of pairsForTask(runs)) {
    const id = pairId(task.id, a.run.setup.id, b.run.setup.id, runIndex);
    const pair: JudgePair = {
      id,
      batchId: task.batchId,
      taskId: task.id,
      a: { setup: a.run.setup.id, company: contestantCompany(a.run).company, runId: a.run.id },
      b: { setup: b.run.setup.id, company: contestantCompany(b.run).company, runId: b.run.id },
      runIndex,
      votes: [],
      excluded: [],
      swapConsistency: null,
      panel: null,
      agreement: null,
      override: null,
      final: null,
      flags: [],
      rubricVersion: o.rubricVersion,
    };
    out.push(pair);
    if (contestantCompany(a.run).guessed || contestantCompany(b.run).guessed) pair.flags.push('contestant-company-guessed');
    if (a.patch === null || b.patch === null) {
      pair.flags.push('patch-unreadable');
      finalize(pair, o.overrides);
      continue;
    }
    if (a.patch.trim() === '' && b.patch.trim() === '') {
      pair.panel = 'tie';
      pair.flags.push('both-empty');
      finalize(pair, o.overrides);
      continue;
    }
    if (o.overrides.has(id)) {
      // Your decision stands; no need to pay judges for this pair.
      pair.flags.push('overridden-before-judging');
      finalize(pair, o.overrides);
      continue;
    }
    const { ok, excluded } = eligibleJudges(o.judges, a.run, b.run);
    pair.excluded = excluded;
    if (ok.length === 0) {
      pair.flags.push('no-eligible-judges');
      finalize(pair, o.overrides);
      continue;
    }
    const max = o.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS;
    const pa = anonymizePatch(a.patch, max);
    const pb = anonymizePatch(b.patch, max);
    if (pa.truncated || pb.truncated) pair.flags.push('patch-truncated');
    const prompts = {
      ab: buildJudgePrompt({ request: task.request, rubric: o.rubric, solution1: pa.text, solution2: pb.text }),
      ba: buildJudgePrompt({ request: task.request, rubric: o.rubric, solution1: pb.text, solution2: pa.text }),
    };
    const perJudge: Winner[] = [];
    let consistent = 0;
    let bothOrders = 0;
    for (const j of ok) {
      const votes: JudgeVote[] = [];
      for (const order of ['ab', 'ba'] as const) {
        if (o.signal?.aborted) break;
        const user = prompts[order];
        const est = o.estimateUsd(j, JUDGE_SYSTEM.length + user.length);
        if (est === null && !j.local) {
          votes.push({ judge: j.ref, judgeCompany: j.company, order, winner: null, criteria: [], reason: '', costUsd: null, error: 'judge model has no price; add it to prices.json' });
          continue;
        }
        if (state.spentUsd + (est ?? 0) > o.budgetUsd) {
          state.stoppedForBudget = true;
          votes.push({ judge: j.ref, judgeCompany: j.company, order, winner: null, criteria: [], reason: '', costUsd: null, error: 'judge budget reached' });
          continue;
        }
        let vote: JudgeVote;
        try {
          let res = await o.call(j, { system: JUDGE_SYSTEM, user, maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS });
          let cost = res.costUsd ?? est ?? 0;
          let parsed = parseJudgment(res.text);
          if (!parsed && state.spentUsd + cost + (est ?? 0) <= o.budgetUsd) {
            // One retry with a reminder of the format.
            res = await o.call(j, { system: JUDGE_SYSTEM, user: `${user}\n\nYour previous answer was not valid JSON in the required shape. Reply with the JSON object only.`, maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS });
            cost += res.costUsd ?? est ?? 0;
            parsed = parseJudgment(res.text);
          }
          state.spentUsd += cost;
          state.calls++;
          vote = parsed
            ? { judge: j.ref, judgeCompany: j.company, order, winner: mapBack(parsed.winner, order), criteria: mapCriteria(parsed.criteria, order), reason: parsed.reason, costUsd: cost, error: null }
            : { judge: j.ref, judgeCompany: j.company, order, winner: null, criteria: [], reason: '', costUsd: cost, error: 'answer was not the required JSON' };
        } catch (err) {
          vote = { judge: j.ref, judgeCompany: j.company, order, winner: null, criteria: [], reason: '', costUsd: null, error: (err as Error).message.slice(0, 300) };
        }
        votes.push(vote);
      }
      pair.votes.push(...votes);
      const w = votes.map((v) => v.winner).filter((x): x is Winner => x !== null);
      if (w.length === 2) {
        bothOrders++;
        if (w[0] === w[1]) {
          consistent++;
          perJudge.push(w[0] as Winner);
        } else perJudge.push('tie');
      } else if (w.length === 1) perJudge.push(w[0] as Winner);
    }
    pair.swapConsistency = bothOrders > 0 ? consistent / bothOrders : null;
    pair.panel = plurality(perJudge);
    if (pair.panel !== null) pair.agreement = perJudge.filter((w) => w === pair.panel).length / perJudge.length;
    if (perJudge.length === 1) pair.flags.push('single-judge');
    if (perJudge.length === 0) pair.flags.push('no-valid-votes');
    if (pair.agreement !== null && perJudge.length >= 2 && pair.agreement < LOW_PAIR_AGREEMENT) pair.flags.push('low-agreement');
    if (pair.swapConsistency !== null && pair.swapConsistency < 0.5) pair.flags.push('order-swap-inconsistent');
    if (pair.votes.some((v) => v.error === 'judge budget reached')) pair.flags.push('budget-reached');
    finalize(pair, o.overrides);
    log(`  judged ${id}: ${pair.final ?? 'no decision'}${pair.flags.length ? ` [${pair.flags.join(', ')}]` : ''}`);
  }
  return out;
}

/** Share of pairwise points per run id (win 1, tie 0.5) over decided pairs. */
export function winRates(pairs: readonly JudgePair[]): Map<string, number> {
  const pts = new Map<string, { won: number; n: number }>();
  const add = (id: string, p: number): void => {
    const x = pts.get(id) ?? { won: 0, n: 0 };
    x.won += p;
    x.n++;
    pts.set(id, x);
  };
  for (const p of pairs) {
    if (p.final === null) continue;
    add(p.a.runId, p.final === 'a' ? 1 : p.final === 'tie' ? 0.5 : 0);
    add(p.b.runId, p.final === 'b' ? 1 : p.final === 'tie' ? 0.5 : 0);
  }
  return new Map([...pts].map(([k, v]) => [k, v.won / v.n]));
}

/** Rough count + cost of judge calls for a dry run. */
export function estimatePanel(
  pairs: number,
  judges: readonly JudgeSpec[],
  avgPromptChars: number,
  estimateUsd: (j: JudgeSpec, chars: number) => number | null,
): { calls: number; usd: number | null } {
  let usd: number | null = 0;
  for (const j of judges) {
    const e = estimateUsd(j, avgPromptChars);
    if (e === null && !j.local) usd = null;
    else if (usd !== null) usd += (e ?? 0) * 2 * pairs;
  }
  return { calls: judges.length * 2 * pairs, usd };
}
