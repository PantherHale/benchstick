import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReport } from '../../src/report/html.ts';
import { latestGrades } from '../../src/scan.ts';
import { judgeStats, summarizeGrades } from '../../src/grade/summary.ts';
import type { JudgePair, RunGrade } from '../../src/grade/types.ts';
import { SCHEMA_VERSION, Store } from '../../src/store/db.ts';

function grade(runId: string, setup: string, o: Partial<RunGrade> = {}): RunGrade {
  return {
    runId, batchId: 'b1', taskId: 't1', setup, company: setup.split(':')[1] ?? 'x', level: 'model', runIndex: 1, gradedAt: '2026-12-02T10:00:00Z', runStatus: 'completed', applied: true,
    exec: { checks: [], score: 1, futureTests: null, note: null }, acceptance: { keptTests: null, api: null, fileOverlap: { accepted: 1, run: 1, both: 1 }, score: 0.5, note: null },
    visual: null, rules: { hits: [], violations: 0, coverage: [] },
    efficiency: { costUsd: 0.2, costSource: 'price-table', durationMs: 60_000, turns: 3, costRatio: 1, timeRatio: 1, vsOriginalCost: null }, judgeWinRate: 1, notes: [], ...o,
  };
}

function pair(id: string, votes: Array<[string, 'ab' | 'ba', 'a' | 'b' | 'tie']>, panel: 'a' | 'b' | 'tie' = 'a'): JudgePair {
  return {
    id, batchId: 'b1', taskId: 't1', a: { setup: 'agent:anthropic:x', company: 'anthropic', runId: 'r1' }, b: { setup: 'agent:openai:y', company: 'openai', runId: 'r2' }, runIndex: 1,
    votes: votes.map(([judge, order, winner]) => ({ judge, judgeCompany: judge.split(':')[0] as string, order, winner, criteria: [], reason: '', costUsd: 0.01, error: null })),
    excluded: [], swapConsistency: 1, panel, agreement: 1, override: null, final: panel, flags: [], rubricVersion: null,
  };
}

test('store v5: grades, judge pairs and overrides round-trip; overrides win when loading', () => {
  const s = new Store(':memory:');
  try {
    assert.equal(SCHEMA_VERSION, 5);
    s.saveRunGrade(grade('r1', 'agent:anthropic:x'));
    s.saveRunGrade(grade('r2', 'agent:openai:y', { batchId: 'b2', gradedAt: '2026-12-01T00:00:00Z' }));
    assert.equal(s.loadRunGrades('b1').length, 1);
    assert.equal(s.loadRunGrades().length, 2);
    s.saveJudgePair(pair('p1', [['google:g', 'ab', 'a']]));
    assert.equal(s.loadJudgePairs('b1')[0]?.final, 'a');
    s.saveJudgeOverride({ pairId: 'p1', winner: 'b', note: 'mine is better', at: '2026-12-02' });
    const p = s.loadJudgePairs('b1')[0]!;
    assert.equal(p.final, 'b');
    assert.equal(p.panel, 'a');
    assert.equal(p.override?.note, 'mine is better');
    assert.equal(s.deleteJudgeOverride('p1'), true);
    assert.equal(s.deleteJudgeOverride('p1'), false);
    assert.equal(s.loadJudgePairs('b1')[0]?.final, 'a');
    assert.equal(latestGrades(s)?.batchId, 'b1');
  } finally {
    s.close();
  }
});

test('summary: layers averaged only where measured, with counts; judge stats', () => {
  const rows = summarizeGrades([
    grade('r1', 'agent:anthropic:x'),
    grade('r2', 'agent:anthropic:x', { exec: null, judgeWinRate: 0, rules: { hits: [], violations: 2, coverage: [] }, efficiency: { costUsd: 0.4, costSource: 'price-table', durationMs: 120_000, turns: 3, costRatio: 2, timeRatio: 2, vsOriginalCost: null } }),
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.exec, { mean: 1, n: 1 });
  assert.deepEqual(rows[0]?.judge, { mean: 0.5, n: 2 });
  assert.equal(rows[0]?.violations, 2);
  assert.ok(Math.abs((rows[0]?.medianCostUsd ?? 0) - 0.3) < 1e-9);
  assert.deepEqual(rows[0]?.visual, { mean: null, n: 0 });
  const js = judgeStats([pair('p1', [['google:g', 'ab', 'a'], ['google:g', 'ba', 'a'], ['xai:x', 'ab', 'a'], ['xai:x', 'ba', 'b']]), pair('p2', [['google:g', 'ab', 'b'], ['google:g', 'ba', 'b'], ['xai:x', 'ab', 'b'], ['xai:x', 'ba', 'b']], 'b')]);
  assert.equal(js.swapConsistency, 0.75);
  assert.equal(js.pairs, 2);
  assert.ok(js.alpha !== null);
});

test('report: a "Replay grades" section appears only when there are grades', () => {
  const base = { generatedAt: '2026-12-02T00:00:00Z', scannedFiles: 0, sessions: 0, tasks: [], warnings: [], priceTableDate: '2026-12-02' };
  assert.doesNotMatch(renderReport(base), /Replay grades/);
  const html = renderReport({ ...base, grades: { batchId: 'b<1>', grades: [grade('r1', 'agent:anthropic:<x>')], pairs: [] } });
  assert.match(html, /<h2>Replay grades/);
  assert.match(html, /b&lt;1&gt;/, 'escaped');
  assert.match(html, /agent:anthropic:&lt;x&gt;/);
  assert.match(html, /100%<div class="iv">1 run<\/div>/);
});
