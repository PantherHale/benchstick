import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildComparisons, judgeIndex, layerVerdict, qualityVerdict } from '../../src/recommend/outcomes.ts';
import { grade, judgePair, spec } from '../helpers/fake-grades.ts';

const A = spec('claude-code:opus');
const B = spec('codex:gpt');

test('quality: a run whose change applied beats one that did not', () => {
  const q = qualityVerdict(grade('t', A, { applied: false, exec: null }), grade('t', B, { exec: 0 }), null);
  assert.deepEqual(q, { verdict: 0, decidedBy: 'result' });
});

test('quality: correctness decides when all measured layers agree', () => {
  const a = grade('t', A, { exec: 1 });
  const b = grade('t', B, { exec: 0.5 });
  assert.deepEqual(qualityVerdict(a, b, 'b'), { verdict: 1, decidedBy: 'correctness' });
});

test('quality: conflicting correctness layers fall through to rules, then taste — no invented weights', () => {
  const a = grade('t', A, { exec: 1, acceptance: { keptTests: null, api: null, fileOverlap: { accepted: 1, run: 1, both: 1 }, score: 0.2, note: null } });
  const b = grade('t', B, { exec: 0.5, acceptance: { keptTests: null, api: null, fileOverlap: { accepted: 1, run: 1, both: 1 }, score: 0.9, note: null } });
  assert.deepEqual(qualityVerdict(a, b, 'b'), { verdict: 0, decidedBy: 'taste' });
  const bRules = { ...b, rules: { hits: [], violations: 2, coverage: [] } };
  assert.deepEqual(qualityVerdict(a, bRules, 'b'), { verdict: 1, decidedBy: 'rules' });
  assert.deepEqual(qualityVerdict(a, b, null), { verdict: 0.5, decidedBy: 'tie' });
});

test('quality: cost never decides', () => {
  const a = grade('t', A, { exec: 1, cost: 10 });
  const b = grade('t', B, { exec: 1, cost: 0.01 });
  assert.equal(qualityVerdict(a, b, null).verdict, 0.5);
});

test('quality: visual decides last, only beyond the screenshot noise', () => {
  const vis = (score: number, noise = 0) => ({ sizes: [], noise, reliable: true, score, note: null });
  const a = grade('t', A, { visual: vis(0.9) });
  const b = grade('t', B, { visual: vis(0.7) });
  assert.deepEqual(qualityVerdict(a, b, null), { verdict: 1, decidedBy: 'visual' });
  assert.equal(qualityVerdict(grade('t', A, { visual: vis(0.9, 0.3) }), b, null).verdict, 0.5);
});

test('single layers: null when one side was not measured; rules prefers fewer violations', () => {
  assert.equal(layerVerdict('judge', grade('t', A), grade('t', B), null), null);
  assert.equal(layerVerdict('future', grade('t', A), grade('t', B), null), null);
  assert.equal(layerVerdict('rules', grade('t', A, { rules: { hits: [], violations: 1, coverage: [] } }), grade('t', B), null), 0);
  assert.equal(layerVerdict('exec', grade('t', A, { applied: false, exec: null }), grade('t', B), null), 0);
});

test('judgeIndex looks up both directions and flips the winner', () => {
  const j = judgeIndex([judgePair('t', A, B, 'a')]); // A wins
  assert.equal(j('b1', 't', 1, A.id, B.id), 'a');
  assert.equal(j('b1', 't', 1, B.id, A.id), 'b');
  assert.equal(j('b1', 't', 2, A.id, B.id), null);
});

test('buildComparisons: run i vs run i, one task = weight 1 per pair, levels never mixed', () => {
  const N = spec('agent:openai:gpt');
  const grades = [1, 2, 3].flatMap((r) => [grade('t', A, { runIndex: r, exec: 1 }), grade('t', B, { runIndex: r, exec: r === 1 ? 1 : 0 }), grade('t', N, { runIndex: r })]);
  grades.push(grade('u', A, { exec: 1 }), grade('u', B, { exec: 0 }));
  const { comparisons, decidedBy } = buildComparisons(grades, []);
  const t = comparisons.filter((c) => c.cluster === 't');
  assert.equal(t.length, 3);
  assert.ok(Math.abs(t.reduce((s, c) => s + c.weight, 0) - 1) < 1e-9);
  assert.ok(comparisons.every((c) => c.a !== N.id && c.b !== N.id), 'neutral-arena run never compared with a real tool');
  assert.equal(comparisons.find((c) => c.cluster === 'u')!.weight, 1);
  assert.equal(decidedBy.correctness, 3);
  assert.equal(decidedBy.tie, 1);
});

test('buildComparisons on the judge layer skips pairs no judge decided', () => {
  const grades = [grade('t', A), grade('t', B), grade('u', A), grade('u', B)];
  const r = buildComparisons(grades, [judgePair('t', A, B, 'b')], 'judge');
  assert.equal(r.comparisons.length, 1);
  assert.equal(r.skipped, 1);
  const c0 = r.comparisons[0]!;
  assert.equal(c0.a === B.id ? c0.score : 1 - c0.score, 1);
});
