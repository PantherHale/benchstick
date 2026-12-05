import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSavings, savingsHeadline } from '../../src/report/savings.ts';
import type { Stratum, TruthRow } from '../../src/report/truth.ts';
import type { Interval } from '../../src/stats/ci.ts';

const iv = (value: number, low: number, high: number, n = 40): Interval => ({ value, low, high, n });

function row(setup: string, o: { tasks?: number; cost: Interval | null; corr?: Interval; viol?: Interval; surv?: Interval | null }): TruthRow {
  const tasks = o.tasks ?? 40;
  return {
    setup,
    tasks,
    correction: o.corr ?? iv(0.05, 0.01, 0.15, tasks),
    correctionUnmeasured: 0,
    interrupt: null,
    violation: o.viol ?? iv(0.02, 0, 0.1, tasks),
    violationsByRule: {},
    survival7: o.surv ?? null,
    survival30: null,
    landed: null,
    survivalStatus: {},
    medianCost: o.cost,
    medianDuration: null,
    enoughData: tasks >= 20,
  };
}

const stratum = (label: string, rows: TruthRow[]): Stratum => ({ type: 'bugfix', band: 'small', label, tasks: rows.reduce((n, r) => n + r.tasks, 0), rows, findings: [] });

const OPUS = 'claude-code + claude-opus-5-5';
const SONNET = 'claude-code + claude-sonnet-5-5';

test('a cheaper setup with no clear quality loss is a lever; the saving is tasks x median cost difference', () => {
  const levers = findSavings([
    stratum('Bug fix · small', [row(OPUS, { tasks: 50, cost: iv(2, 1.8, 2.2, 50) }), row(SONNET, { tasks: 30, cost: iv(0.5, 0.4, 0.6, 30) })]),
  ]);
  assert.equal(levers.length, 1);
  const l = levers[0]!;
  assert.equal(l.from, OPUS);
  assert.equal(l.to, SONNET);
  assert.equal(l.fromTasks, 50);
  assert.equal(l.estimatedUsd, 75);
  assert.equal(l.costRatio, 0.25);
  assert.deepEqual(l.checked, ['corrections', 'rule breaks']);
  const h = savingsHeadline(levers);
  assert.ok(h);
  assert.match(h.body, /claude-sonnet-5-5 showed no clear quality loss against claude-code \+ claude-opus-5-5/);
  assert.match(h.body, /about 25% of the median cost/);
  assert.match(h.body, /about \$75 less/);
  assert.match(h.body, /not a controlled test/);
});

test('no lever when the cheaper setup is clearly worse on any quality signal (here: code survival)', () => {
  const levers = findSavings([
    stratum('Bug fix · small', [
      row(OPUS, { cost: iv(2, 1.8, 2.2), surv: iv(0.95, 0.9, 0.99, 20) }),
      row(SONNET, { cost: iv(0.5, 0.4, 0.6), surv: iv(0.6, 0.5, 0.7, 20) }),
    ]),
  ]);
  assert.deepEqual(levers, []);
});

test('no lever when costs overlap, a side lacks data, or the model is unknown', () => {
  assert.deepEqual(findSavings([stratum('a', [row(OPUS, { cost: iv(2, 1, 3) }), row(SONNET, { cost: iv(1.5, 0.8, 2.5) })])]), [], 'overlapping cost');
  assert.deepEqual(findSavings([stratum('b', [row(OPUS, { cost: iv(2, 1.8, 2.2) }), row(SONNET, { tasks: 10, cost: iv(0.5, 0.4, 0.6, 10) })])]), [], 'thin data');
  assert.deepEqual(findSavings([stratum('c', [row(OPUS, { cost: iv(2, 1.8, 2.2) }), row('claude-code + unknown', { cost: iv(0, 0, 0) })])]), [], 'unknown model');
  assert.equal(savingsHeadline([]), null);
});

test('the same pair across strata adds up into one lever, biggest first', () => {
  const levers = findSavings([
    stratum('Bug fix · small', [row(OPUS, { tasks: 20, cost: iv(2, 1.8, 2.2, 20) }), row(SONNET, { cost: iv(1, 0.9, 1.1) })]),
    stratum('Docs · small', [row(OPUS, { tasks: 20, cost: iv(1, 0.9, 1.1, 20) }), row(SONNET, { cost: iv(0.5, 0.4, 0.6) })]),
  ]);
  assert.equal(levers.length, 1);
  assert.deepEqual(levers[0]!.strata, ['Bug fix · small', 'Docs · small']);
  assert.equal(levers[0]!.estimatedUsd, 30);
  assert.equal(levers[0]!.costRatio, 0.5);
  assert.match(savingsHeadline(levers)!.body, /In 2 kinds of work \(Bug fix · small; Docs · small\)/);
});
