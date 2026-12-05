import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { computeSignals } from '../../src/signals/index.ts';
import { computeInterrupts } from '../../src/signals/interrupts.ts';
import { computeFailures } from '../../src/signals/failures.ts';
import { computeRework } from '../../src/signals/rework.ts';
import {
  assistant, bash, compact, edit, fail, interrupt, minutes, ok, prompt, read, rejected, resetClock, slash, task,
  toolCall, toolResult, write,
} from '../helpers/build-session.ts';

beforeEach(() => resetClock());

describe('interrupts', () => {
  it('counts interrupt events and user rejections', () => {
    const ev = [
      prompt('do x'),
      assistant({ toolCalls: [bash('b1', 'rm -rf build'), bash('b2', 'ls')] }),
      toolResult([rejected('b1'), ok('b2')]),
      interrupt('tool_use'),
      interrupt('response'),
    ];
    assert.deepEqual(computeInterrupts(ev), { interrupts: 2, toolRejections: 1 });
  });
});

describe('failures', () => {
  it('counts tool calls incl. sidechain, failures excluding rejections', () => {
    const ev = [
      prompt('do x'),
      assistant({ toolCalls: [read('r1', '/a'), bash('b1', 'npm test')] }),
      toolResult([ok('r1'), fail('b1')]),
      assistant({ sidechain: true, toolCalls: [bash('s1', 'grep foo'), read('s2', '/b')] }),
      toolResult([fail('s1'), ok('s2')], undefined, { sidechain: true }),
      assistant({ toolCalls: [edit('e1', '/a')] }),
      toolResult(rejected('e1')),
    ];
    assert.deepEqual(computeFailures(ev), { toolCalls: 5, toolFailures: 2, retries: 0 });
  });

  it('counts each identical re-run after a failure', () => {
    const ev = [
      prompt('fix tests'),
      assistant({ toolCalls: [bash('b1', 'npm test')] }),
      toolResult(fail('b1')),
      assistant({ toolCalls: [bash('b2', 'npm test')] }), // retry 1
      toolResult(fail('b2')),
      assistant({ toolCalls: [edit('e1', '/src/a.ts')] }),
      toolResult(ok('e1')),
      assistant({ toolCalls: [bash('b3', '  npm test ')] }), // retry 2 (trimmed match)
      toolResult(ok('b3', 'passed', 0)),
      assistant({ toolCalls: [bash('b4', 'npm test')] }), // previous run passed: not a retry
      toolResult(ok('b4', 'passed', 0)),
    ];
    assert.equal(computeFailures(ev).retries, 2);
  });

  it('treats a non-zero exit code as failure, but not rejections or missing results', () => {
    const ev = [
      assistant({ toolCalls: [bash('b1', 'make')] }),
      toolResult(ok('b1', 'make: *** [all] Error 2', 2)),
      assistant({ toolCalls: [bash('b2', 'make')] }), // retry (exit 2 before)
      toolResult(rejected('b2')),
      assistant({ toolCalls: [bash('b3', 'make')] }), // previous was rejected: not a retry
      assistant({ toolCalls: [bash('b4', 'make')] }), // previous had no result: not a retry
      assistant({ toolCalls: [bash('b5', 'make -j4')] }), // different command
    ];
    assert.equal(computeFailures(ev).retries, 1);
  });

  it('ignores non-Bash calls for retries', () => {
    const ev = [
      assistant({ toolCalls: [read('r1', '/a')] }),
      toolResult(fail('r1')),
      assistant({ toolCalls: [read('r2', '/a')] }),
    ];
    assert.equal(computeFailures(ev).retries, 0);
  });
});

describe('rework', () => {
  it('multiple edits to one file in one uninterrupted run are not rework', () => {
    const ev = [
      prompt('add feature'),
      assistant({ toolCalls: [edit('e1', '/a.ts')] }),
      toolResult(ok('e1')),
      assistant({ toolCalls: [bash('b1', 'npm test')] }),
      toolResult(fail('b1')),
      assistant({ toolCalls: [edit('e2', '/a.ts'), edit('e3', '/a.ts')] }),
      toolResult([ok('e2'), ok('e3')]),
    ];
    assert.equal(computeRework(ev), 0);
  });

  it('re-editing a file after a follow-up prompt counts each such edit', () => {
    const ev = [
      prompt('add feature'),
      assistant({ toolCalls: [edit('e1', '/a.ts'), write('w1', '/b.ts')] }),
      toolResult([ok('e1'), ok('w1')]),
      assistant({ text: 'Done.' }),
      prompt('no, use the other API'),
      assistant({ toolCalls: [edit('e2', '/a.ts')] }), // rework
      toolResult(ok('e2')),
      assistant({ toolCalls: [edit('e3', '/a.ts'), edit('e4', '/c.ts')] }), // rework (same epoch, earlier-epoch write within window)
    ];
    assert.equal(computeRework(ev), 2);
  });

  it('an interrupt also opens a new epoch', () => {
    const ev = [
      prompt('add feature'),
      assistant({ toolCalls: [edit('e1', '/a.ts')] }),
      interrupt('tool_use'),
      assistant({ toolCalls: [edit('e2', '/a.ts')] }),
    ];
    assert.equal(computeRework(ev), 1);
  });

  it('respects the turn window', () => {
    const ev = [
      prompt('add feature'),
      assistant({ toolCalls: [edit('e1', '/a.ts')] }), // turn 1
      assistant({}), assistant({}), assistant({}), assistant({}), // turns 2-5
      prompt('also handle the empty case'),
      assistant({ toolCalls: [edit('e2', '/a.ts')] }), // turn 6: 6-1 = 5 <= 5
      prompt('and nulls'),
      assistant({}), assistant({}), assistant({}), assistant({}), assistant({}), // 7-11
      assistant({ toolCalls: [edit('e3', '/a.ts')] }), // turn 12: 12-6 = 6 > 5
    ];
    assert.equal(computeRework(ev), 1);
    assert.equal(computeRework(ev, 10), 2);
  });

  it('ignores sidechain writes and admin slash commands', () => {
    const ev = [
      prompt('add feature'),
      assistant({ toolCalls: [edit('e1', '/a.ts')] }),
      slash('/compact'),
      compact(),
      assistant({ toolCalls: [edit('e2', '/a.ts')] }), // same epoch: not rework
      prompt('fix it'),
      assistant({ sidechain: true, toolCalls: [edit('s1', '/a.ts')] }), // sidechain: ignored
    ];
    assert.equal(computeRework(ev), 0);
  });
});

describe('computeSignals', () => {
  it('computes the full signal set for a task', () => {
    const t = task([
      prompt('Add a login form', 0),
      assistant(
        {
          text: 'Working on it',
          toolCalls: [edit('e1', '/p/login.tsx'), bash('b1', 'npm test')],
          usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWrite5mTokens: 200 },
        },
        10,
      ),
      toolResult([ok('e1'), fail('b1')], 20),
      assistant({ toolCalls: [bash('b2', 'npm test')], usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3000 } }, 30),
      toolResult(ok('b2', 'pass', 0), 40),
      assistant({ text: 'Done. Want me to add validation?', usage: { inputTokens: 5, outputTokens: 20 } }, 50),
      prompt('no', 60), // answers the question: follow-up, not a correction
      assistant({ text: 'OK.' }, 70),
      prompt("that's not what I asked, the button is missing", 80),
      assistant({ toolCalls: [edit('e2', '/p/login.tsx'), write('w1', '/p/button.tsx')] }, 90),
      toolResult([ok('e2'), rejected('w1')], 100),
      interrupt('tool_use', 110),
      slash('/cost', 115),
      prompt('stop', 120),
      assistant({ sidechain: true, model: 'claude-haiku-4-5', toolCalls: [write('s1', '/p/x.ts')], usage: { inputTokens: 7, cacheWrite1hTokens: 9000 } }, 130),
      assistant({ model: '<synthetic>', text: 'No response requested.' }, 140),
    ]);
    const s = computeSignals(t);
    assert.equal(s.taskId, 'sess-test#0');
    assert.equal(s.followUps, 3);
    assert.equal(s.corrections, 2);
    assert.equal(s.interrupts, 1);
    assert.equal(s.toolRejections, 1);
    assert.equal(s.toolCalls, 6);
    assert.equal(s.toolFailures, 1);
    assert.equal(s.retries, 1);
    assert.equal(s.reworkEdits, 1); // login.tsx re-edited after the correction
    assert.equal(s.filesTouched, 3); // login.tsx, button.tsx, x.ts (sidechain counts)
    assert.equal(s.assistantTurns, 5); // main chain, excluding <synthetic>
    assert.equal(s.durationMs, 140_000);
    assert.deepEqual(s.usage, {
      inputTokens: 122,
      outputTokens: 75,
      cacheWriteTokens: 9200,
      cacheWrite5mTokens: 200,
      cacheWrite1hTokens: 9000,
      cacheReadTokens: 4000,
    });
    assert.equal(s.peakContextTokens, 9007);
  });

  it('handles a minimal task', () => {
    const s = computeSignals(task([prompt('hello there, refactor utils', 0)]));
    assert.equal(s.followUps, 0);
    assert.equal(s.corrections, 0);
    assert.equal(s.durationMs, 0);
    assert.equal(s.assistantTurns, 0);
    assert.equal(s.peakContextTokens, 0);
  });

  it('does not treat a leading admin slash command as the opening prompt', () => {
    const s = computeSignals(task([slash('/model', 0, 'opus'), prompt('Add tests', 1), assistant({}, 2), prompt('wrong file', 3)]));
    assert.equal(s.followUps, 1);
    assert.equal(s.corrections, 1);
  });

  it('passes reworkWindowTurns through', () => {
    const ev = [prompt('a', 0), assistant({ toolCalls: [edit('e1', '/a')] }, 1)];
    for (let i = 0; i < 7; i++) ev.push(assistant({}, 2 + i));
    ev.push(prompt('you forgot the null case', 20), assistant({ toolCalls: [edit('e2', '/a')] }, 21));
    assert.equal(computeSignals(task(ev)).reworkEdits, 0);
    assert.equal(computeSignals(task(ev), { reworkWindowTurns: 10 }).reworkEdits, 1);
  });

  it('counts MCP and other tool calls without command as non-retryable', () => {
    const s = computeSignals(
      task([
        prompt('look it up', 0),
        assistant({ toolCalls: [toolCall('mcp__docs__search', { q: 'x' }, { id: 'm1' })] }, 1),
        toolResult(fail('m1', 'timeout', null), 2),
        assistant({ toolCalls: [toolCall('mcp__docs__search', { q: 'x' }, { id: 'm2' })] }, 3),
      ]),
    );
    assert.equal(s.toolCalls, 2);
    assert.equal(s.toolFailures, 1);
    assert.equal(s.retries, 0);
  });

  it('duration ignores unparseable timestamps', () => {
    const ev = [prompt('a', 0), assistant({}, minutes(2))];
    ev.push({ ...assistant({}, 0), timestamp: 'garbage' });
    assert.equal(computeSignals(task(ev)).durationMs, 120_000);
  });
});

describe('P1: correctionsMeasured (English-only correction detection)', () => {
  it('is true for English tasks', () => {
    const s = computeSignals(task([prompt('fix the parser please'), assistant(), prompt('no, that is wrong')]));
    assert.equal(s.correctionsMeasured, true);
    assert.equal(s.corrections, 1);
  });
  it('is false when the opening prompt or a follow-up is not English', () => {
    const a = computeSignals(task([prompt('bhai yeh parser theek karo, kaam nahi kar raha hai'), assistant()]));
    assert.equal(a.correctionsMeasured, false);
    resetClock();
    const b = computeSignals(task([prompt('fix the parser please'), assistant(), prompt('nahi bhai, yeh galat hai, phir se karo abhi')]));
    assert.equal(b.correctionsMeasured, false);
  });
  it('short replies ("ok", "no") do not make a task unmeasured', () => {
    const s = computeSignals(task([prompt('fix the parser please'), assistant(), prompt('ok')]));
    assert.equal(s.correctionsMeasured, true);
  });
});
