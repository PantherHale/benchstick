// End-to-end over the normalized-session JSON fixtures: split, then compute signals.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Session } from '../../src/types.ts';
import { splitSession } from '../../src/tasks/split.ts';
import { computeSignals } from '../../src/signals/index.ts';

function load(name: string): Session {
  const url = new URL(`../fixtures/sessions/${name}`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as Session;
}

describe('fixture: single-task-with-correction.json', () => {
  const tasks = splitSession(load('single-task-with-correction.json'));
  it('is one task', () => {
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.id, 'fixture-single-task#0');
    assert.deepEqual(tasks[0]!.models, ['claude-sonnet-4-5']);
  });
  it('has the expected signals', () => {
    const s = computeSignals(tasks[0]!);
    assert.equal(s.followUps, 2);
    assert.equal(s.corrections, 1);
    assert.equal(s.toolCalls, 6);
    assert.equal(s.toolFailures, 1);
    assert.equal(s.retries, 1);
    assert.equal(s.reworkEdits, 1);
    assert.equal(s.filesTouched, 1);
    assert.equal(s.assistantTurns, 8);
    assert.equal(s.durationMs, 400_000);
    assert.equal(s.peakContextTokens, 16_002);
  });
});

describe('fixture: multi-task.json', () => {
  const tasks = splitSession(load('multi-task.json'));
  it('splits on new goal, /clear and idle gap', () => {
    assert.deepEqual(
      tasks.map((t) => [t.boundary, t.prompt]),
      [
        ['session_start', 'Rename the getUser helper to fetchUser everywhere'],
        ['new_prompt', 'Now add a CSV export button to the reports page'],
        ['clear', 'Why is the dashboard slow on first load?'],
        ['idle_gap', 'ok'],
      ],
    );
    assert.deepEqual(tasks[2]!.models, ['claude-opus-4-1']);
  });
  it('"no" answering a question is a follow-up but not a correction', () => {
    const s = computeSignals(tasks[0]!);
    assert.equal(s.followUps, 1);
    assert.equal(s.corrections, 0);
  });
  it('interrupt + redirect stays in the task and produces rework', () => {
    const s = computeSignals(tasks[1]!);
    assert.equal(s.interrupts, 1);
    assert.equal(s.toolRejections, 1);
    assert.equal(s.toolFailures, 0);
    assert.equal(s.reworkEdits, 1);
    assert.equal(s.followUps, 1);
  });
});

describe('fixture: subagent-and-compact.json', () => {
  const tasks = splitSession(load('subagent-and-compact.json'));
  it('is one task including the leading /model and the subagent', () => {
    assert.equal(tasks.length, 1);
    const t = tasks[0]!;
    assert.equal(t.prompt, 'Find where retries are configured and make the backoff exponential');
    assert.deepEqual(t.models, ['claude-sonnet-4-5', 'claude-haiku-4-5']);
    assert.equal(t.events[0]!.kind, 'user_prompt');
  });
  it('counts sidechain usage and tool calls but not sidechain turns', () => {
    const s = computeSignals(tasks[0]!);
    assert.equal(s.followUps, 0);
    assert.equal(s.toolCalls, 3);
    assert.equal(s.assistantTurns, 3);
    assert.equal(s.usage.inputTokens, 1912);
    assert.equal(s.peakContextTokens, 10_004);
  });
});
