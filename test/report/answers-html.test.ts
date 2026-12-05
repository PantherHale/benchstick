import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answersSection, buildReportAnswers, paretoSvg } from '../../src/report/answers-html.ts';
import { renderReport } from '../../src/report/html.ts';
import { scenario, spec } from '../helpers/fake-grades.ts';

const OPUS = spec('claude-code:claude-opus-5-5');
const GPT = spec('codex:gpt-6');

function data() {
  const d = scenario('/p/acme-shop', 'ui', 20, [
    { s: OPUS, exec: () => 1, cost: 1 },
    { s: GPT, exec: (i) => (i % 4 ? 0 : 1), cost: 0.3 },
    { s: spec('gemini-cli:gemini-<b>'), exec: () => 0, cost: null },
  ]);
  return { ...d, pairs: [] };
}

test('answers: cards, fronts and scoreboard from graded runs; null without grades', () => {
  const a = buildReportAnswers(data(), [], 200)!;
  assert.equal(a.cards.length, 1);
  assert.equal(a.fronts.length, 1);
  assert.ok(a.scoreboard.rows.some((r) => r.taskType === 'ui'));
  assert.equal(buildReportAnswers({ grades: [], pairs: [], replayTasks: [], replayRuns: [] }, []), null);
});

test('answers section: escaped text, an SVG chart with intervals, no script', () => {
  const html = answersSection(buildReportAnswers(data(), [], 200));
  assert.match(html, /<h2>What to use<\/h2>/);
  assert.match(html, /<svg class="pareto"/);
  assert.match(html, /<line class="ci"/);
  assert.match(html, /Cost unknown: gemini-cli:gemini-&lt;b&gt;/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /gemini-<b>/);
  assert.equal(answersSection(null), '');
});

test('pareto chart handles a single point and a wide cost range (log scale)', () => {
  const a = buildReportAnswers(data(), [], 200)!;
  const f = a.fronts[0]!;
  assert.match(paretoSvg({ ...f, points: f.points.slice(0, 1) }), /<circle/);
  const wide = { ...f, points: f.points.map((p, i) => ({ ...p, setup: { ...p.setup, medianCostUsd: i === 0 ? 0.001 : 5 } })) };
  assert.match(paretoSvg(wide), /log scale/);
  assert.equal(paretoSvg({ ...f, points: [] }), '');
});

test('the full report includes the answers section when given', () => {
  const html = renderReport({ generatedAt: '2026-12-02T00:00:00Z', scannedFiles: 0, sessions: 0, tasks: [], warnings: [], priceTableDate: '2026-12-02', answers: buildReportAnswers(data(), [], 200) });
  assert.match(html, /id="answers"/);
});

test('pareto chart: the label of the most expensive setup sits left of its dot so it is not cut off', () => {
  const a = buildReportAnswers(data(), [], 200)!;
  const f = a.fronts[0]!;
  const svg = paretoSvg(f);
  const anchored = svg.match(/<text [^>]*text-anchor="end">[^<]+<\/text>/g) ?? [];
  // y-axis labels (100%, 50%, 0%) and the max-cost label are end-anchored, plus one setup label.
  assert.ok(anchored.some((t) => !/%|\$/.test(t)), svg);
});
