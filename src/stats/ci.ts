/**
 * Confidence intervals for the report.
 *
 * - Proportions ("share of tasks with a correction"): Wilson score interval.
 *   Well behaved at 0%, 100% and small n, unlike the normal approximation.
 * - Medians and means (cost, time, survival): percentile bootstrap with a
 *   SEEDED generator, so the same data always gives the same interval and the
 *   report is reproducible.
 *
 * Every interval is 95% by default. An interval says how much the number could
 * move from sampling noise alone. It says nothing about bias: a setup that
 * gets harder tasks will still look worse with a tight interval. That is why
 * the report also compares within task type + difficulty band.
 */

export interface Interval {
  /** Point estimate. */
  value: number;
  low: number;
  high: number;
  /** Sample size the interval is based on. */
  n: number;
}

/** z for a two-sided 95% interval. */
export const Z95 = 1.959963984540054;

/** Wilson score interval for `successes` out of `n`. null when n = 0. */
export function wilson(successes: number, n: number, z = Z95): Interval | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (successes < 0 || successes > n) throw new RangeError(`wilson: successes ${successes} out of range 0..${n}`);
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    value: p,
    // Exact endpoints at 0% / 100% (floating point would give 0.9999999999999999).
    low: successes === 0 ? 0 : Math.max(0, centre - half),
    high: successes === n ? 1 : Math.min(1, centre + half),
    n,
  };
}

/** mulberry32: tiny, fast, good-enough PRNG for resampling. Returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a hash of a string, used to derive a stable seed from a label. */
export function hashSeed(label: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function medianOf(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function meanOf(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** Linear-interpolated quantile of an already sorted array, q in [0, 1]. */
export function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const w = pos - lo;
  return sorted[lo]! * (1 - w) + sorted[hi]! * w;
}

export interface BootstrapOptions {
  /** Resamples. Default 2000. */
  resamples?: number;
  /** Seed; default derived from the data so identical data gives an identical interval. */
  seed?: number;
  /** Two-sided confidence level. Default 0.95. */
  level?: number;
}

/**
 * Percentile bootstrap interval of `stat` over `values`. null for an empty list.
 * With one value the interval collapses to that value (honest: n = 1 is shown).
 */
export function bootstrap(
  values: readonly number[],
  stat: (xs: readonly number[]) => number,
  opts: BootstrapOptions = {},
): Interval | null {
  const n = values.length;
  if (n === 0) return null;
  const value = stat(values);
  if (n === 1) return { value, low: value, high: value, n };
  const resamples = opts.resamples ?? 2000;
  const level = opts.level ?? 0.95;
  const rand = seededRandom(opts.seed ?? hashSeed(`${n}:${values.join(',')}`));
  const stats = new Float64Array(resamples);
  const sample = new Array<number>(n);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i++) sample[i] = values[Math.floor(rand() * n)]!;
    stats[r] = stat(sample);
  }
  const sorted = Array.from(stats).sort((a, b) => a - b);
  const alpha = (1 - level) / 2;
  return { value, low: quantileSorted(sorted, alpha), high: quantileSorted(sorted, 1 - alpha), n };
}

export const bootstrapMedian = (values: readonly number[], opts?: BootstrapOptions): Interval | null =>
  bootstrap(values, medianOf, opts);

export const bootstrapMean = (values: readonly number[], opts?: BootstrapOptions): Interval | null =>
  bootstrap(values, meanOf, opts);

/** Width of an interval (high - low). */
export function width(iv: Interval): number {
  return iv.high - iv.low;
}

/**
 * True when the two intervals do not overlap. This is a CONSERVATIVE test
 * (two 95% intervals can overlap a little while the difference is still
 * significant), which is the direction we want: the report only says "clearly
 * different" when it really is.
 */
export function clearlyDifferent(a: Interval, b: Interval): boolean {
  return a.high < b.low || b.high < a.low;
}
