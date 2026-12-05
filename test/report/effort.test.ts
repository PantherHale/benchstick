import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effortLevers, effortNote, effortRows, taskEffort } from '../../src/report/effort.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import { assistantEvent, promptEvent, scored } from '../helpers/scored-task.ts';

/** A bugfix/small task done by `model` at `effort` that cost `usd`. */
function at(model: string, effort: string | null, usd: number, corrections = 0): ScoredTask {
  const reply = assistantEvent(model, 100);
  const events = [promptEvent('fix the bug'), effort === null ? reply : { ...reply, effort }];
  const t = scored({ events, usd, signals: { corrections } });
  return { ...t, truth: { classification: { type: 'bugfix', band: 'small', confidence: 'high', language: 'en', filesWritten: 1, linesAdded: 5, reasons: [] }, violations: [], survival: null } };
}

const OPUS = 'claude-opus-5-5';

test('a task\'s effort is the one most of its main-chain replies used; none logged = null', () => {
  const r = (effort: string, sidechain = false) => ({ ...assistantEvent(OPUS, 10, { sidechain }), effort });
  const t = scored({ events: [promptEvent('x'), r('high'), r('medium'), r('high'), r('low', true), r('low', true), r('low', true)] });
  assert.equal(taskEffort(t.task), 'high', 'subagent replies do not decide it');
  assert.equal(taskEffort(at(OPUS, null, 1).task), null);
});

test('rows group by model and effort, leaving out tasks with no effort logged', () => {
  const tasks = [...Array.from({ length: 3 }, () => at(OPUS, 'high', 2)), at(OPUS, 'medium', 1), at(OPUS, null, 1)];
  const rows = effortRows(tasks);
  assert.deepEqual(rows.map((r) => [r.setup, r.tasks]), [['claude-code + claude-opus-5-5 @ high', 3], ['claude-code + claude-opus-5-5 @ medium', 1]]);
});

test('a lower effort on the same model that is clearly cheaper with no clear quality loss is a lever', () => {
  const tasks = [
    ...Array.from({ length: 30 }, (_, i) => at(OPUS, 'high', 2 + (i % 5) * 0.01)),
    ...Array.from({ length: 30 }, (_, i) => at(OPUS, 'medium', 0.8 + (i % 5) * 0.01)),
    // A cheaper different model must not appear: that is the main savings headline's job.
    ...Array.from({ length: 30 }, (_, i) => at('claude-sonnet-5-5', 'medium', 0.2 + (i % 5) * 0.01)),
  ];
  const levers = effortLevers(tasks);
  assert.equal(levers.length, 1);
  assert.equal(levers[0]?.from, 'claude-code + claude-opus-5-5 @ high');
  assert.equal(levers[0]?.to, 'claude-code + claude-opus-5-5 @ medium');
  const note = effortNote(tasks);
  assert.match(note, /Effort level/);
  assert.match(note, /claude-opus-5-5 at medium effort showed no clear quality loss against high/);
  assert.match(note, /about \$36 less/);
});

test('no lever when the lower effort needed clearly more corrections', () => {
  const tasks = [
    ...Array.from({ length: 30 }, () => at(OPUS, 'high', 2, 0)),
    ...Array.from({ length: 30 }, (_, i) => at(OPUS, 'medium', 0.8, i < 20 ? 1 : 0)),
  ];
  assert.deepEqual(effortLevers(tasks), []);
  assert.match(effortNote(tasks), /No effort level was clearly cheaper without a quality loss/);
});

test('no effort section when no task has an effort logged', () => {
  assert.equal(effortNote([at(OPUS, null, 1)]), '');
});
