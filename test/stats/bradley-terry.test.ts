import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapBT, components, elo, fitBT, pairKey, sigmoid, winProbability, winRateVsField, type Comparison } from '../../src/stats/bradley-terry.ts';

const c = (a: string, b: string, score: number, cluster: string, weight = 1): Comparison => ({ a, b, score, weight, cluster });

/** Deterministic games from known strengths: a wins round(n * P(a beats b)) of n. */
function games(strength: Record<string, number>, perPair: number): Comparison[] {
  const names = Object.keys(strength).sort();
  const out: Comparison[] = [];
  let k = 0;
  for (let i = 0; i < names.length; i++)
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i]!;
      const b = names[j]!;
      const wins = Math.round(perPair * winProbability(strength[a]!, strength[b]!));
      for (let g = 0; g < perPair; g++) out.push(c(a, b, g < wins ? 1 : 0, `task${k++}`));
    }
  return out;
}

test('fitBT recovers the order and roughly the gaps of known strengths', () => {
  const truth = { A: 1, B: 0, C: -1 };
  const fit = fitBT(games(truth, 200));
  assert.ok(fit.converged);
  const s = fit.logStrength;
  assert.ok(s.get('A')! > s.get('B')! && s.get('B')! > s.get('C')!);
  assert.ok(Math.abs(s.get('A')! - s.get('B')! - 1) < 0.15, `A-B gap ${s.get('A')! - s.get('B')!}`);
  // centred
  assert.ok(Math.abs([...s.values()].reduce((x, y) => x + y, 0)) < 1e-9);
});

test('perfect separation stays finite thanks to the prior; more evidence moves further', () => {
  const few = fitBT([c('A', 'B', 1, 't1'), c('A', 'B', 1, 't2')]);
  const many = fitBT(Array.from({ length: 20 }, (_, i) => c('A', 'B', 1, `t${i}`)));
  const gap = (f: typeof few): number => f.logStrength.get('A')! - f.logStrength.get('B')!;
  assert.ok(Number.isFinite(gap(few)) && gap(few) > 0);
  assert.ok(gap(many) > gap(few));
  assert.ok(Number.isFinite(gap(many)));
});

test('ties count half; all ties means equal strength; weights scale evidence', () => {
  const tied = fitBT([c('A', 'B', 0.5, 't1'), c('A', 'B', 0.5, 't2')]);
  assert.ok(Math.abs(tied.logStrength.get('A')! - tied.logStrength.get('B')!) < 1e-9);
  const half = fitBT([c('A', 'B', 1, 't1', 0.5), c('A', 'B', 0, 't1', 0.5)]);
  assert.ok(Math.abs(half.logStrength.get('A')!) < 1e-9);
  const heavy = fitBT([c('A', 'B', 1, 't1', 5)]);
  const light = fitBT([c('A', 'B', 1, 't1', 1)]);
  assert.ok(heavy.logStrength.get('A')! > light.logStrength.get('A')!);
});

test('a player with no games stays at the prior and components() keeps it separate', () => {
  const fit = fitBT([c('A', 'B', 1, 't')], ['A', 'B', 'Z']);
  assert.ok(fit.logStrength.has('Z'));
  const groups = components([c('A', 'B', 1, 't'), c('C', 'D', 1, 'u')], ['A', 'B', 'C', 'D', 'E']);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[2], ['E']);
});

test('sigmoid / winProbability / winRateVsField', () => {
  assert.equal(sigmoid(0), 0.5);
  assert.ok(Math.abs(winProbability(1, 0) - 0.7310585786) < 1e-9);
  const fit = fitBT(games({ A: 1, B: 0, C: -1 }, 100));
  assert.ok(winRateVsField(fit, 'A')! > 0.5 && winRateVsField(fit, 'C')! < 0.5);
  assert.equal(winRateVsField(fit, 'nobody'), null);
});

test('bootstrap: deterministic, intervals contain the estimate, and they shrink with more tasks', () => {
  const small = games({ A: 1, B: 0 }, 8);
  const big = games({ A: 1, B: 0 }, 80);
  const s1 = bootstrapBT(small, { resamples: 300 });
  const s2 = bootstrapBT(small, { resamples: 300 });
  assert.deepEqual(s1.players, s2.players);
  const b = bootstrapBT(big, { resamples: 300 });
  const w = (x: typeof s1): number => x.players[0]!.winRateHigh - x.players[0]!.winRateLow;
  assert.ok(w(b) < w(s1), `wide ${w(s1)} vs ${w(b)}`);
  for (const p of s1.players) assert.ok(p.logStrengthLow <= p.logStrength + 1e-9 && p.logStrength <= p.logStrengthHigh + 1e-9);
  assert.equal(s1.players[0]!.player, 'A');
  const pw = b.pairwise.get(pairKey('A', 'B'))!;
  assert.ok(pw.low > 0.5, 'A clearly beats B with 80 tasks');
  const rev = b.pairwise.get(pairKey('B', 'A'))!;
  assert.ok(Math.abs(pw.p + rev.p - 1) < 1e-9);
});

test('bootstrap resamples TASKS: copying every comparison 10x inside the same tasks does not narrow the interval', () => {
  const base = games({ A: 0.7, B: 0 }, 12);
  const copied = base.flatMap((x) => Array.from({ length: 10 }, () => ({ ...x, weight: x.weight / 10 })));
  const a = bootstrapBT(base, { resamples: 400, seed: 7 });
  const b = bootstrapBT(copied, { resamples: 400, seed: 7 });
  const w = (x: typeof a): number => x.players[0]!.winRateHigh - x.players[0]!.winRateLow;
  assert.ok(Math.abs(w(a) - w(b)) < 0.02, `${w(a)} vs ${w(b)}`);
  assert.equal(a.clusters, 12);
});

test('elo: averaged over orders, ordered like Bradley-Terry, reproducible', () => {
  const g = games({ A: 1, B: 0, C: -1 }, 30);
  const e1 = elo(g);
  const e2 = elo(g);
  assert.deepEqual(e1, e2);
  assert.ok(e1.get('A')! > e1.get('B')! && e1.get('B')! > e1.get('C')!);
  const mean = [...e1.values()].reduce((x, y) => x + y, 0) / 3;
  assert.ok(Math.abs(mean - 1500) < 1e-6, 'Elo is zero-sum');
});
