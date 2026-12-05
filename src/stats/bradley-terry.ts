/**
 * Pairwise ranking: Bradley-Terry (the ranking Benchstick decides with) and
 * Elo (shown for familiarity only).
 *
 * Bradley-Terry: each player i has a strength p_i > 0 and
 *     P(i beats j) = p_i / (p_i + p_j)  =  sigmoid(s_i - s_j),  s = ln p.
 * Fitted by Newton's method on weighted comparisons. A tie counts as half a
 * win for each side.
 *
 * Two problems the textbook fit has on small personal datasets, and what we
 * do about them:
 *
 *  1. Perfect separation. With 6 tasks, one setup often wins every
 *     comparison; the maximum-likelihood strength is then infinite. We add a
 *     weak prior: every player plays PRIOR_GAMES virtual games against a fixed
 *     reference player of strength 1 and wins half of them. That keeps every
 *     estimate finite and pulls thin evidence toward "average". It is NOT
 *     used to connect players: connectivity is checked on real comparisons
 *     only (see components()).
 *
 *  2. Dependence. The 3 runs of one task, and every comparison made on the
 *     same task, are not independent: they share the task's difficulty. A
 *     bootstrap that resamples comparisons would give intervals that are far
 *     too narrow. bootstrapBT() resamples whole TASKS (cluster bootstrap) and
 *     refits, so an interval reflects "how would this look on other tasks
 *     like yours".
 *
 * Elo depends on the order games are played in and has no proper interval.
 * For a fixed set of results Bradley-Terry is the better model; Elo is only
 * reported (averaged over many seeded random orders) because people know the
 * scale. No decision uses it.
 */
import { hashSeed, quantileSorted, seededRandom } from './ci.ts';

/** One comparison between two players, with a weight (a task's comparisons share weight 1). */
export interface Comparison {
  a: string;
  b: string;
  /** Result for a: 1 = a won, 0 = b won, 0.5 = tie. */
  score: number;
  weight: number;
  /** Cluster id (the task). The bootstrap resamples clusters, never single comparisons. */
  cluster: string;
}

/** Virtual games against the reference player, per player. */
export const PRIOR_GAMES = 1;

export interface BTFit {
  players: string[];
  /** Log-strengths, centred so the mean over players is 0. */
  logStrength: Map<string, number>;
  iterations: number;
  converged: boolean;
}

export const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/** P(a beats b) from two log-strengths. */
export function winProbability(sa: number, sb: number): number {
  return sigmoid(sa - sb);
}

/**
 * Fit Bradley-Terry with the PRIOR_GAMES regulariser by Newton's method on
 * the log-strengths. The regularised log-likelihood is strictly concave, so
 * Newton converges in a handful of steps (the classic MM algorithm needs
 * thousands here, which would make the bootstrap slow). Steps are capped for
 * safety. Players that appear in no comparison stay at the prior (0).
 */
export function fitBT(
  comparisons: readonly Comparison[],
  players: readonly string[] = playersOf(comparisons),
  opts: { prior?: number; maxIter?: number; tol?: number } = {},
): BTFit {
  const prior = opts.prior ?? PRIOR_GAMES;
  const maxIter = opts.maxIter ?? 100;
  const tol = opts.tol ?? 1e-10;
  const idx = new Map(players.map((p, i) => [p, i]));
  const n = players.length;
  const wins = new Float64Array(n).fill(prior / 2);
  const games: Float64Array[] = Array.from({ length: n }, () => new Float64Array(n));
  for (const c of comparisons) {
    const i = idx.get(c.a);
    const j = idx.get(c.b);
    if (i === undefined || j === undefined || i === j || c.weight <= 0) continue;
    wins[i]! += c.weight * c.score;
    wins[j]! += c.weight * (1 - c.score);
    games[i]![j]! += c.weight;
    games[j]![i]! += c.weight;
  }
  const s = new Float64Array(n);
  let it = 0;
  let converged = n === 0;
  for (; it < maxIter && n > 0; it++) {
    const g = new Float64Array(n);
    const H: Float64Array[] = Array.from({ length: n }, () => new Float64Array(n));
    for (let i = 0; i < n; i++) {
      const p0 = sigmoid(s[i]!);
      g[i] = wins[i]! - prior * p0;
      H[i]![i]! -= prior * p0 * (1 - p0);
      for (let j = 0; j < n; j++) {
        const nij = games[i]![j]!;
        if (nij === 0) continue;
        const pij = sigmoid(s[i]! - s[j]!);
        g[i]! -= nij * pij;
        const v = nij * pij * (1 - pij);
        H[i]![i]! -= v;
        H[i]![j]! += v;
      }
    }
    const step = solve(H, g);
    let maxStep = 0;
    for (const x of step) maxStep = Math.max(maxStep, Math.abs(x));
    const scale = maxStep > 5 ? 5 / maxStep : 1;
    for (let i = 0; i < n; i++) s[i]! -= scale * step[i]!;
    if (maxStep * scale < tol) {
      converged = true;
      break;
    }
  }
  const logs = Array.from(s);
  const mean = logs.length ? logs.reduce((a, x) => a + x, 0) / logs.length : 0;
  return {
    players: [...players],
    logStrength: new Map(players.map((pl, i) => [pl, logs[i]! - mean])),
    iterations: it + 1,
    converged,
  };
}

/** Solve A x = b by Gaussian elimination with partial pivoting (A is small and negative definite). */
function solve(A: Float64Array[], b: Float64Array): Float64Array {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    [M[col], M[piv]] = [M[piv]!, M[col]!];
    const d = M[col]![col]!;
    if (Math.abs(d) < 1e-300) continue;
    for (let r = col + 1; r < n; r++) {
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let k = col; k <= n; k++) M[r]![k]! -= f * M[col]![k]!;
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let acc = M[r]![n]!;
    for (let k = r + 1; k < n; k++) acc -= M[r]![k]! * x[k]!;
    const d = M[r]![r]!;
    x[r] = Math.abs(d) < 1e-300 ? 0 : acc / d;
  }
  return x;
}

export function playersOf(comparisons: readonly Comparison[]): string[] {
  const s = new Set<string>();
  for (const c of comparisons) {
    s.add(c.a);
    s.add(c.b);
  }
  return [...s].sort();
}

/** Connected groups of players, using real comparisons only. Largest first. */
export function components(comparisons: readonly Comparison[], players: readonly string[] = playersOf(comparisons)): string[][] {
  const parent = new Map(players.map((p) => [p, p]));
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  for (const c of comparisons) {
    if (c.weight <= 0 || !parent.has(c.a) || !parent.has(c.b)) continue;
    parent.set(find(c.a), find(c.b));
  }
  const groups = new Map<string, string[]>();
  for (const p of players) {
    const r = find(p);
    groups.set(r, [...(groups.get(r) ?? []), p]);
  }
  return [...groups.values()].map((g) => g.sort()).sort((x, y) => y.length - x.length || x[0]!.localeCompare(y[0]!));
}

/** Expected share of wins against the other players (each opponent counted once). */
export function winRateVsField(fit: BTFit, player: string): number | null {
  const s = fit.logStrength.get(player);
  if (s === undefined || fit.players.length < 2) return null;
  let sum = 0;
  for (const o of fit.players) if (o !== player) sum += winProbability(s, fit.logStrength.get(o)!);
  return sum / (fit.players.length - 1);
}

export interface PlayerInterval {
  player: string;
  /** Point estimates on the full data. */
  logStrength: number;
  winRate: number;
  /** 95% cluster-bootstrap intervals. */
  logStrengthLow: number;
  logStrengthHigh: number;
  winRateLow: number;
  winRateHigh: number;
}

export interface BootstrapBT {
  fit: BTFit;
  players: PlayerInterval[];
  /** Distinct clusters (tasks) behind the fit. */
  clusters: number;
  resamples: number;
  /**
   * 95% interval of P(row beats col) for every ordered pair, from the same
   * bootstrap draws (so differences are judged directly, not by checking
   * whether two separate intervals overlap).
   */
  pairwise: Map<string, { p: number; low: number; high: number }>;
}

export const pairKey = (a: string, b: string): string => `${a}\u0000${b}`;

/**
 * Fit + cluster bootstrap. Resamples tasks with replacement, refits, and
 * reads 2.5% / 97.5% quantiles. Seeded from the data, so the same results
 * always give the same intervals.
 */
export function bootstrapBT(
  comparisons: readonly Comparison[],
  opts: { resamples?: number; seed?: number; level?: number; players?: readonly string[] } = {},
): BootstrapBT {
  const players = opts.players ?? playersOf(comparisons);
  const fit = fitBT(comparisons, players);
  const byCluster = new Map<string, Comparison[]>();
  for (const c of comparisons) byCluster.set(c.cluster, [...(byCluster.get(c.cluster) ?? []), c]);
  const clusters = [...byCluster.keys()].sort();
  const resamples = opts.resamples ?? 1000;
  const level = opts.level ?? 0.95;
  const rand = seededRandom(
    opts.seed ?? hashSeed(comparisons.map((c) => `${c.cluster}|${c.a}|${c.b}|${c.score}|${c.weight}`).join(';')),
  );
  const draws = new Map(players.map((p) => [p, [] as number[]]));
  const wrDraws = new Map(players.map((p) => [p, [] as number[]]));
  const pairDraws = new Map<string, number[]>();
  for (const a of players) for (const b of players) if (a !== b) pairDraws.set(pairKey(a, b), []);
  if (clusters.length > 0) {
    for (let r = 0; r < resamples; r++) {
      const sample: Comparison[] = [];
      for (let k = 0; k < clusters.length; k++) {
        const cl = clusters[Math.floor(rand() * clusters.length)]!;
        // Each draw of a cluster is a separate copy (ids made unique for clarity).
        for (const c of byCluster.get(cl)!) sample.push({ ...c, cluster: `${cl}#${k}` });
      }
      const f = fitBT(sample, players, { tol: 1e-8 });
      for (const p of players) {
        draws.get(p)!.push(f.logStrength.get(p)!);
        wrDraws.get(p)!.push(winRateVsField(f, p) ?? 0.5);
      }
      for (const a of players)
        for (const b of players) if (a !== b) pairDraws.get(pairKey(a, b))!.push(winProbability(f.logStrength.get(a)!, f.logStrength.get(b)!));
    }
  }
  const alpha = (1 - level) / 2;
  const q = (xs: number[], at: number, fallback: number): number => {
    if (xs.length === 0) return fallback;
    return quantileSorted([...xs].sort((x, y) => x - y), at);
  };
  const out: PlayerInterval[] = players.map((p) => {
    const s = fit.logStrength.get(p)!;
    const wr = winRateVsField(fit, p) ?? 0.5;
    return {
      player: p,
      logStrength: s,
      winRate: wr,
      logStrengthLow: q(draws.get(p)!, alpha, s),
      logStrengthHigh: q(draws.get(p)!, 1 - alpha, s),
      winRateLow: q(wrDraws.get(p)!, alpha, wr),
      winRateHigh: q(wrDraws.get(p)!, 1 - alpha, wr),
    };
  });
  const pairwise = new Map<string, { p: number; low: number; high: number }>();
  for (const a of players)
    for (const b of players) {
      if (a === b) continue;
      const pt = winProbability(fit.logStrength.get(a)!, fit.logStrength.get(b)!);
      const d = pairDraws.get(pairKey(a, b))!;
      pairwise.set(pairKey(a, b), { p: pt, low: q(d, alpha, pt), high: q(d, 1 - alpha, pt) });
    }
  out.sort((x, y) => y.logStrength - x.logStrength || x.player.localeCompare(y.player));
  return { fit, players: out, clusters: clusters.length, resamples: clusters.length ? resamples : 0, pairwise };
}

// ----------------------------------------------------------------- Elo

export interface EloOptions {
  k?: number;
  initial?: number;
  /** Random orders averaged. */
  orders?: number;
  seed?: number;
}

/**
 * Elo ratings averaged over `orders` seeded random orderings of the games
 * (one ordering would make the result depend on when each run happened).
 * Display only.
 */
export function elo(comparisons: readonly Comparison[], opts: EloOptions = {}): Map<string, number> {
  const k = opts.k ?? 16;
  const initial = opts.initial ?? 1500;
  const orders = opts.orders ?? 100;
  const players = playersOf(comparisons);
  const total = new Map(players.map((p) => [p, 0]));
  const rand = seededRandom(opts.seed ?? hashSeed(`elo:${comparisons.length}:${players.join(',')}`));
  const games = comparisons.filter((c) => c.weight > 0 && c.a !== c.b);
  for (let o = 0; o < orders; o++) {
    const order = games.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const r = new Map(players.map((p) => [p, initial]));
    for (const gi of order) {
      const g = games[gi]!;
      const ra = r.get(g.a)!;
      const rb = r.get(g.b)!;
      const ea = 1 / (1 + 10 ** ((rb - ra) / 400));
      const delta = k * g.weight * (g.score - ea);
      r.set(g.a, ra + delta);
      r.set(g.b, rb - delta);
    }
    for (const p of players) total.set(p, total.get(p)! + r.get(p)!);
  }
  return new Map(players.map((p) => [p, total.get(p)! / orders]));
}
