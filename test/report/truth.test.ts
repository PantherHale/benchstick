import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStrata, buildTruthRows, findingsFor, isWide, mixCounts, truthRow, MIN_SURVIVAL_TASKS } from '../../src/report/truth.ts';
import { renderReport } from '../../src/report/html.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import type { TaskTruth } from '../../src/truth.ts';
import type { TaskClassification } from '../../src/tasks/classify.ts';
import type { TaskSurvival } from '../../src/survival/survival.ts';
import type { RuleViolation } from '../../src/signals/rules.ts';
import { many, scored, type ScoredOpts } from '../helpers/scored-task.ts';

function cls(type: TaskClassification['type'], band: TaskClassification['band'], extra: Partial<TaskClassification> = {}): TaskClassification {
  return { type, band, confidence: 'high', language: 'en', filesWritten: 1, linesAdded: 10, reasons: [], ...extra };
}

function surv(rate7: number | null, rate30: number | null = null, status: TaskSurvival['status'] = 'measured'): TaskSurvival {
  return {
    status,
    aiLines: 10,
    landedLines: status === 'measured' ? 10 : 0,
    landedAt: status === 'measured' ? '2026-10-01T00:00:00.000Z' : null,
    checkpoints: [
      { days: 7, survivedLines: rate7 === null ? null : rate7 * 10, rate: rate7, dueAt: null },
      { days: 30, survivedLines: rate30 === null ? null : rate30 * 10, rate: rate30, dueAt: null },
    ],
    repos: ['/r'],
    files: 1,
  };
}

const violation: RuleViolation = { rule: 'unrequested-commit', detail: 'git commit -m x', timestamp: '2026-11-01T10:00:00.000Z', source: 'default', blocked: false };

function withTruth(t: ScoredTask, truth: Partial<TaskTruth>): ScoredTask {
  return { ...t, truth: { classification: cls('bugfix', 'small'), violations: [], survival: null, ...truth } };
}

function group(n: number, opts: ScoredOpts, truth: (i: number) => Partial<TaskTruth>): ScoredTask[] {
  return many(n, opts).map((t, i) => withTruth(t, truth(i)));
}

test('truthRow: Wilson rates, bootstrap survival, landed share, unmeasured corrections', () => {
  const ts = [
    ...group(30, { model: 'claude-opus-4-5', signals: { corrections: 0 } }, (i) => ({
      violations: i < 3 ? [violation] : [],
      survival: i < 12 ? surv(0.8, 0.6) : i < 15 ? surv(null, null, 'not-landed') : null,
    })),
    ...group(10, { model: 'claude-opus-4-5', signals: { corrections: 1 } }, () => ({})),
    ...group(5, { model: 'claude-opus-4-5', signals: { corrections: 3, correctionsMeasured: false } }, () => ({ violations: null })),
  ];
  const r = truthRow('claude-code + claude-opus-4-5', ts);
  assert.equal(r.tasks, 45);
  assert.equal(r.correctionUnmeasured, 5);
  assert.equal(r.correction!.n, 40);
  assert.equal(r.correction!.value, 0.25, 'non-English tasks are left out, not counted as zero');
  assert.equal(r.violation!.n, 40, 'tasks without rule checks are left out');
  assert.equal(r.violation!.value, 3 / 40);
  assert.equal(r.violationsByRule['unrequested-commit'], 3);
  assert.equal(r.survival7!.n, 12);
  assert.ok(Math.abs(r.survival7!.value - 0.8) < 1e-9);
  assert.ok(Math.abs(r.survival30!.value - 0.6) < 1e-9);
  assert.equal(r.landed!.value, 12 / 15);
  assert.equal(r.survivalStatus.measured, 12);
  assert.equal(r.survivalStatus['not-landed'], 3);
  assert.equal(r.enoughData, true);
});

test('tasks without truth (P0 data) are classified on the fly and never counted as zero violations', () => {
  const ts = many(3, { model: 'claude-sonnet-4-5', prompt: 'fix the crash' });
  const r = truthRow('s', ts);
  assert.equal(r.violation, null);
  assert.equal(r.survival7, null);
  const strata = buildStrata(ts);
  assert.equal(strata.length, 1);
  assert.equal(strata[0]!.band, 'no-code');
});

test('findings only when both setups have enough data AND intervals do not overlap', () => {
  const good = group(40, { model: 'model-a' }, (i) => ({ survival: surv(0.9) , violations: i < 2 ? [violation] : [] }));
  const bad = group(40, { model: 'model-b', signals: { corrections: 1 } }, (i) => ({ survival: surv(0.3), violations: i < 30 ? [violation] : [] }));
  const goodCorr = good.map((t, i) => (i < 4 ? { ...t, signals: { ...t.signals, corrections: 1 } } : t));
  const f = findingsFor(buildTruthRows([...goodCorr, ...bad]));
  assert.ok(f.some((x) => /model-a: fewer corrections than claude-code \+ model-b/.test(x)), f.join('\n'));
  assert.ok(f.some((x) => /model-a: more code surviving 7 days/.test(x)));
  assert.ok(f.some((x) => /model-a: fewer rule violations/.test(x)));
  assert.ok(f.every((x) => x.includes('95% intervals do not overlap')));

  // Same split, but one side under the minimum -> no findings.
  const thin = group(10, { model: 'model-c', signals: { corrections: 1 } }, () => ({ survival: surv(0.1) }));
  assert.deepEqual(findingsFor(buildTruthRows([...goodCorr, ...thin])), []);

  // Overlapping intervals -> no findings.
  const x = group(25, { model: 'x' }, (i) => ({ survival: surv(i % 2 ? 0.6 : 0.7) }));
  const y = group(25, { model: 'y' }, (i) => ({ survival: surv(i % 2 ? 0.65 : 0.7) }));
  assert.deepEqual(findingsFor(buildTruthRows([...x, ...y])).filter((s) => s.includes('surviving')), []);
});

test('survival findings need MIN_SURVIVAL_TASKS measured tasks', () => {
  const a = group(30, { model: 'a' }, (i) => ({ survival: i < MIN_SURVIVAL_TASKS - 1 ? surv(1) : null }));
  const b = group(30, { model: 'b' }, (i) => ({ survival: i < MIN_SURVIVAL_TASKS - 1 ? surv(0) : null }));
  assert.deepEqual(findingsFor(buildTruthRows([...a, ...b])).filter((s) => s.includes('surviving')), []);
});

test('strata split by type and band; comparisons stay inside a stratum', () => {
  // model-a does only easy docs, model-b only large bug fixes: no stratum has both -> no findings.
  const a = group(30, { model: 'a' }, () => ({ classification: cls('docs', 'small') }));
  const b = group(30, { model: 'b', signals: { corrections: 1 } }, () => ({ classification: cls('bugfix', 'large') }));
  const strata = buildStrata([...a, ...b]);
  assert.deepEqual(strata.map((s) => s.label).sort(), ['Bug fix · large', 'Docs · small']);
  assert.ok(strata.every((s) => s.findings.length === 0));
  // Overall rows would show a big gap; that is exactly the bias strata avoid.
  assert.ok(findingsFor(buildTruthRows([...a, ...b])).length > 0);
});

test('isWide and mixCounts', () => {
  assert.equal(isWide({ value: 0.5, low: 0.1, high: 0.9, n: 3 }), true);
  assert.equal(isWide({ value: 0.5, low: 0.45, high: 0.55, n: 300 }), false);
  assert.equal(isWide(null), false);
  const m = mixCounts([
    withTruth(scored(), { classification: cls('ui', 'medium', { confidence: 'low' }) }),
    withTruth(scored(), { classification: cls('ui', 'small', { language: 'other' }) }),
  ]);
  assert.equal(m.byType.get('ui'), 2);
  assert.equal(m.lowConfidence, 1);
  assert.equal(m.nonEnglish, 1);
});

test('report renders the P1 sections, escapes evidence, and says when nothing can be compared', () => {
  const evil: RuleViolation = { ...violation, detail: '<img src=x onerror=alert(1)>', source: '<b>CLAUDE.md</b>:1' };
  const ts = [
    ...group(25, { model: 'claude-opus-4-5' }, (i) => ({ survival: surv(0.8, 0.7), violations: i === 0 ? [evil] : [] })),
    ...group(3, { model: 'claude-haiku-4-5' }, () => ({ classification: cls('docs', 'small'), survival: surv(null, null, 'pending') })),
  ];
  const html = renderReport({
    generatedAt: '2026-12-01T12:34:00Z',
    scannedFiles: 1,
    sessions: 1,
    tasks: ts,
    warnings: [],
    priceTableDate: '2026-11-01',
    ruleSources: ['commits ask: /home/dev/app/CLAUDE.md:2', 'banned `<script>`: rules.json'],
  });
  for (const id of ['truth', 'strata', 'survival', 'rules', 'mix']) assert.ok(html.includes(`<section id="${id}">`), id);
  assert.ok(html.includes('No clear differences yet.'));
  assert.ok(html.includes('so no setup can be fairly compared with another yet'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<b>CLAUDE.md'));
  assert.ok(html.includes('banned &#96;&lt;script&gt;&#96;: rules.json'));
  assert.equal(html.match(/<script/g)?.length, 1, 'still exactly one (inline sorter) script');
  assert.ok(html.includes('Bug fix · small'));
  assert.ok(html.includes('<span class="ci">'), 'intervals are shown');
  assert.ok(html.includes('not enough data'));
  assert.ok(html.includes('Survival 7d'));
  assert.ok(html.includes('Committed without being asked: 1'));
});
