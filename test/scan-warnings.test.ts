import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collapseSkippedTypeWarnings } from '../src/scan-warnings.ts';

test('skipped-type notes from every file become one summary line; other warnings are kept in order', () => {
  const r = collapseSkippedTypeWarnings([
    'a: a.jsonl: ignored 5 entries of other types (data-flow-records x3, pr-link x2)',
    'b: line 4: not valid JSON',
    'c: agent-1.jsonl: ignored 2 entries of other types (data-flow-records x2)',
    'codex:x: unknown record type "inter_agent_communication_metadata" skipped',
    'No price for model "m": tasks using it show no cost.',
  ]);
  assert.deepEqual(r.kept, ['b: line 4: not valid JSON', 'No price for model "m": tasks using it show no cost.']);
  assert.equal(
    r.summary,
    'Skipped log entry types Benchstick does not read (bookkeeping, in 3 file(s)): data-flow-records x5, pr-link x2, inter_agent_communication_metadata x1',
  );
});

test('no summary when nothing was skipped', () => {
  assert.deepEqual(collapseSkippedTypeWarnings(['x']), { kept: ['x'], summary: null });
});
