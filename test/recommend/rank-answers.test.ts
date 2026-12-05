import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerCell, companyScoreboard, paretoFront, projectCards } from '../../src/recommend/answers.ts';
import { ALL, buildCells, MIN_RANK_TASKS, rankCell } from '../../src/recommend/rank.ts';
import { scenario, spec } from '../helpers/fake-grades.ts';

const OPUS = spec('claude-code:claude-opus-5-5');
const GPT = spec('codex:gpt-6');
const GEM = spec('gemini-cli:gemini-3-pro');
const R = { resamples: 300 };

function cellFor(data: ReturnType<typeof scenario>, project = '/p/shot', type = 'ui', level: 'setup' | 'model' = 'setup') {
  const cells = buildCells({ ...data, pairs: [] }, { ...R, level });
  const c = cells.find((x) => x.project === project && x.taskType === type);
  assert.ok(c, 'cell exists');
  return c;
}

test('clear winner: strong setup beats a weak one on 20 tasks', () => {
  const d = scenario('/p/shot', 'ui', 20, [
    { s: OPUS, exec: () => 1, cost: 1 },
    { s: GPT, exec: (i) => (i % 5 === 0 ? 1 : 0), cost: 0.3 },
  ]);
  const c = cellFor(d);
  assert.equal(c.status, 'ranked');
  assert.equal(c.rows[0]!.id, OPUS.id);
  assert.equal(c.early, false);
  const a = answerCell(c);
  assert.equal(a.status, 'clear-best');
  assert.equal(a.recommended?.id, OPUS.id);
  assert.equal(a.value, null, 'the cheap setup is clearly worse, so it is not offered as good enough');
  assert.match(a.valueNote ?? '', /none proven as good/);
  assert.match(a.sentence, /clearly ahead/);
});

test('good enough: equal quality at 30% of the cost recommends the cheaper setup', () => {
  const d = scenario('/p/shot', 'bugfix', 30, [
    { s: OPUS, exec: () => 1, cost: 1 },
    { s: GPT, exec: () => 1, cost: 0.3 },
  ]);
  const a = answerCell(cellFor(d, '/p/shot', 'bugfix'));
  assert.equal(a.status, 'top-group');
  assert.equal(a.recommended?.id, GPT.id);
  assert.ok(a.value && Math.abs(a.value.costRatio - 0.3) < 1e-9);
  assert.match(a.sentence, /at 30% of its cost/);
});

test('thin data: fewer than MIN_RANK_TASKS tasks gives "not enough data", never a ranking', () => {
  const d = scenario('/p/shot', 'ui', MIN_RANK_TASKS - 1, [
    { s: OPUS, exec: () => 1 },
    { s: GPT, exec: () => 0 },
  ]);
  const c = cellFor(d);
  assert.equal(c.status, 'not-enough-data');
  assert.equal(c.rows.length, 0);
  const a = answerCell(c);
  assert.equal(a.recommended, null);
  assert.match(a.sentence, /not enough data/);
});

test('early data with a modest lead: no clear winner and no cheaper pick without evidence', () => {
  const d = scenario('/p/shot', 'ui', 6, [
    { s: OPUS, exec: (i) => (i < 4 ? 1 : 0), cost: 1 },
    { s: GPT, exec: (i) => (i < 4 ? 0 : 1), cost: 0.2 },
  ]);
  const c = cellFor(d);
  assert.equal(c.early, true);
  assert.ok(c.notes.some((n) => /Early result/.test(n)));
  const a = answerCell(c);
  assert.equal(a.recommended, null);
  assert.match(a.sentence, /early \(6 tasks\).*no recommendation until 10 tasks/);
});

test('early guard: 6 tasks that all went one way do not produce a recommendation or a "cheaper is as good" claim', () => {
  const allWins = scenario('/p/shot', 'ui', 6, [{ s: OPUS, exec: () => 1, cost: 1 }, { s: GPT, exec: () => 0, cost: 0.2 }]);
  const w = answerCell(cellFor(allWins));
  assert.equal(w.status, 'clear-best', 'the bootstrap alone would call it');
  assert.equal(w.recommended, null);
  const allTies = scenario('/p/shot', 'ui', 6, [{ s: OPUS, exec: () => 1, cost: 1 }, { s: GPT, exec: () => 1, cost: 0.2 }]);
  const t = answerCell(cellFor(allTies));
  assert.equal(t.value, null);
  assert.equal(t.recommended, null);
});

test('setups never compared on the same task are not ranked on one scale', () => {
  const ab = scenario('/p/shot', 'ui', 8, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }], 'x');
  const cd = scenario('/p/shot', 'ui', 3, [{ s: GEM, exec: () => 1 }, { s: spec('claude-code:claude-haiku-5-5'), exec: () => 0 }], 'y');
  const data = { grades: [...ab.grades, ...cd.grades], replayTasks: [...ab.replayTasks, ...cd.replayTasks], replayRuns: [...ab.replayRuns, ...cd.replayRuns] };
  const c = cellFor(data);
  assert.equal(c.status, 'ranked');
  assert.deepEqual(c.rows.map((r) => r.id).sort(), [GPT.id, OPUS.id].sort());
  assert.equal(c.unranked.length, 2);
  assert.ok(c.notes.some((n) => /never compared/.test(n)));
});

test('cells: per project x type, project x all types, all projects x type; levels kept apart', () => {
  const ui = scenario('/p/shot', 'ui', 6, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }], 'a');
  const fix = scenario('/p/other', 'bugfix', 6, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }], 'b');
  const arena = scenario('/p/shot', 'ui', 6, [{ s: spec('agent:anthropic:claude-opus-5-5'), exec: () => 1 }, { s: spec('agent:openai:gpt-6'), exec: () => 0 }], 'c');
  const all = { grades: [...ui.grades, ...fix.grades, ...arena.grades], replayTasks: [...ui.replayTasks, ...fix.replayTasks, ...arena.replayTasks], replayRuns: [...ui.replayRuns, ...fix.replayRuns, ...arena.replayRuns], pairs: [] };
  const cells = buildCells(all, R);
  const keys = cells.map((c) => `${c.level}|${c.projectLabel}|${c.taskType}`);
  for (const k of ['setup|shot|ui', 'setup|shot|*', 'setup|other|bugfix', 'setup|all projects|ui', 'setup|all projects|bugfix', 'model|shot|ui']) assert.ok(keys.includes(k), `missing ${k}`);
  const modelCell = cells.find((c) => c.level === 'model' && c.project === '/p/shot' && c.taskType === 'ui')!;
  assert.ok(modelCell.rows.every((r) => r.runner === 'agent'));
  assert.equal(buildCells(all, { ...R, project: 'shot' }).every((c) => c.project === '/p/shot'), true);
  assert.equal(buildCells(all, { ...R, taskType: 'bugfix' }).every((c) => c.taskType === 'bugfix'), true);
});

test('single setup cell says there is nothing to compare', () => {
  const d = scenario('/p/shot', 'ui', 10, [{ s: OPUS, exec: () => 1 }]);
  const c = rankCell({ project: '/p/shot', taskType: 'ui', level: 'setup', layer: 'quality' }, d.grades, [], d.replayRuns, R);
  assert.equal(c.status, 'single-setup');
  assert.match(answerCell(c).sentence, /only one setup/);
});

test('pareto: dominated setups are marked, unknown cost is left out', () => {
  const d = scenario('/p/shot', 'ui', 20, [
    { s: OPUS, exec: () => 1, cost: 1 },
    { s: GPT, exec: (i) => (i % 2 ? 1 : 0), cost: 0.3 },
    { s: GEM, exec: () => 0, cost: 2 },
    { s: spec('claude-code:claude-haiku-5-5'), exec: (i) => (i % 3 ? 1 : 0), cost: null },
  ]);
  const f = paretoFront(cellFor(d));
  const by = new Map(f.points.map((p) => [p.setup.id, p]));
  assert.equal(by.get(OPUS.id)!.onFront, true);
  assert.equal(by.get(GPT.id)!.onFront, true);
  assert.equal(by.get(GEM.id)!.onFront, false);
  assert.ok(by.get(GEM.id)!.dominatedBy);
  assert.deepEqual(f.unknownCost, ['claude-code:claude-haiku-5-5']);
  assert.equal(f.points[0]!.setup.id, GPT.id, 'sorted by cost');
});

test('company scoreboard: clear winner per type, "no clear winner" when close, best setup per company', () => {
  const ui = scenario('/p/shot', 'ui', 20, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }, { s: spec('claude-code:claude-haiku-5-5'), exec: () => 0 }], 'a');
  const docs = scenario('/p/shot', 'docs', 20, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 1 }], 'b');
  const data = { grades: [...ui.grades, ...docs.grades], replayTasks: [...ui.replayTasks, ...docs.replayTasks], replayRuns: [...ui.replayRuns, ...docs.replayRuns], pairs: [] };
  const sb = companyScoreboard(buildCells(data, { ...R, project: ALL }).filter((c) => c.taskType !== ALL));
  const uiRow = sb.rows.find((r) => r.taskType === 'ui')!;
  assert.equal(uiRow.status, 'clear-winner');
  assert.equal(uiRow.winner, 'anthropic');
  assert.equal(uiRow.companies.length, 2, 'one entry per company (its best setup)');
  const docsRow = sb.rows.find((r) => r.taskType === 'docs')!;
  assert.equal(docsRow.status, 'no-clear-winner');
  assert.deepEqual(sb.wins, [{ level: 'setup', company: 'anthropic', types: ['ui'] }]);
  assert.ok(sb.notes.length >= 2);
});

test('project cards: headline lists definite answers; observational findings kept separate', () => {
  const ui = scenario('/p/shot', 'ui', 20, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }], 'a');
  const thin = scenario('/p/shot', 'docs', 2, [{ s: OPUS, exec: () => 1 }, { s: GPT, exec: () => 0 }], 'b');
  const data = { grades: [...ui.grades, ...thin.grades], replayTasks: [...ui.replayTasks, ...thin.replayTasks], replayRuns: [...ui.replayRuns, ...thin.replayRuns], pairs: [] };
  const cells = buildCells(data, R).filter((c) => c.project !== ALL);
  const cards = projectCards(cells, new Map([['/p/shot', [{ stratum: 'UI build · small', finding: 'x: fewer corrections than y' }]]]));
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  assert.match(card.headline, /ui → claude-code:claude-opus-5-5/);
  assert.equal(card.observational.length, 1);
  const answers = card.levels[0]!.answers;
  assert.equal(answers.at(-1)!.cell.taskType, ALL, '"all types" comes last');
  assert.ok(answers.some((a) => a.status === 'not-enough-data'));
  const none = projectCards([], new Map([['/p/empty', []]]));
  assert.match(none[0]!.headline, /no definite recommendation/);
});
