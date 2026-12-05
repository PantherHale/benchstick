import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costCheckNote, summarizeCostCheck } from '../../src/signals/cost-check.ts';

test('Benchstick\'s price is compared with the tool\'s own total over sessions that have both', () => {
  const s = summarizeCostCheck([
    { benchstickUsd: 1.0, toolUsd: 1.0 },
    { benchstickUsd: 0.95, toolUsd: 1.0 },
    { benchstickUsd: 3.0, toolUsd: 2.0 },
    { benchstickUsd: null, toolUsd: 1.0 },
  ]);
  assert.equal(s.sessions, 3, 'runs Benchstick could not price are left out');
  assert.equal(s.unpriced, 1);
  assert.equal(s.benchstickUsd, 4.95);
  assert.equal(s.toolUsd, 4);
  assert.equal(s.withinTenPct, 2);
  const note = costCheckNote(s);
  assert.match(note, /Cost check/);
  assert.match(note, /Benchstick's prices come to \$4\.95 across 3 runs of Claude Code; Claude Code's own total for them is \$4\.00 \(Benchstick is 24% higher\)/);
  assert.match(note, /2 of 3 runs are within 10%\. 1 run with a model Benchstick has no price for is not compared/);
});

test('no note without sessions to compare; tiny totals still say "matches" when close', () => {
  assert.equal(costCheckNote(summarizeCostCheck([])), '');
  assert.equal(costCheckNote(null), '');
  assert.match(costCheckNote(summarizeCostCheck([{ benchstickUsd: 1.004, toolUsd: 1.0 }])), /matches within 1%/);
});
