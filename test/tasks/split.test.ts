import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { splitSession } from '../../src/tasks/split.ts';
import {
  assistant, at, bash, compact, edit, interrupt, minutes, ok, prompt, resetClock, session, slash, toolResult,
} from '../helpers/build-session.ts';

beforeEach(() => resetClock());

const summary = (tasks: ReturnType<typeof splitSession>) => tasks.map((t) => [t.boundary, t.prompt]);

describe('splitSession', () => {
  it('returns no tasks for a session without user prompts', () => {
    assert.deepEqual(splitSession(session([])), []);
    assert.deepEqual(splitSession(session([assistant({ text: 'hi' }, 0), compact(5)])), []);
  });

  it('returns no tasks when only sidechain prompts exist', () => {
    const s = session([prompt('subagent: search the repo', 0, { sidechain: true }), assistant({ sidechain: true }, 1)]);
    assert.deepEqual(splitSession(s), []);
  });

  it('opens a single task and keeps corrections and continuations in it', () => {
    const s = session([
      prompt('Add a login form', 0),
      assistant({ text: 'Done. Shall I add validation?', toolCalls: [edit('t1', '/p/login.tsx')] }, 10),
      toolResult(ok('t1'), 11),
      prompt('yes', 60),
      assistant({ toolCalls: [edit('t2', '/p/login.tsx')] }, 70),
      prompt("no, that's not what I asked", 120),
      assistant({ text: 'Fixed.' }, 130),
      prompt('lgtm thanks', 200),
    ]);
    const tasks = splitSession(s);
    assert.equal(tasks.length, 1);
    const t = tasks[0]!;
    assert.equal(t.id, 'sess-test#0');
    assert.equal(t.sessionId, 'sess-test');
    assert.equal(t.index, 0);
    assert.equal(t.boundary, 'session_start');
    assert.equal(t.prompt, 'Add a login form');
    assert.equal(t.events.length, 8);
    assert.equal(t.startedAt, at(0));
    assert.equal(t.endedAt, at(200));
  });

  it('opens a new task for a new goal', () => {
    const s = session([
      prompt('Add a login form', 0),
      assistant({ text: 'Done.' }, 10),
      prompt('Now write a CSV exporter for the reports page', 30),
      assistant({ text: 'Done.' }, 40),
    ]);
    const tasks = splitSession(s);
    assert.deepEqual(summary(tasks), [
      ['session_start', 'Add a login form'],
      ['new_prompt', 'Now write a CSV exporter for the reports page'],
    ]);
    assert.equal(tasks[1]!.id, 'sess-test#1');
    assert.equal(tasks[1]!.index, 1);
    assert.equal(tasks[0]!.events.length, 2);
    assert.equal(tasks[1]!.events.length, 2);
  });

  it('splits on an idle gap, even for a continuation', () => {
    const s = session([
      prompt('Add a login form', 0),
      assistant({ text: 'Done.' }, 10),
      prompt('ok', minutes(45)),
      assistant({ text: 'Done.' }, minutes(46)),
    ]);
    assert.deepEqual(summary(splitSession(s)), [
      ['session_start', 'Add a login form'],
      ['idle_gap', 'ok'],
    ]);
  });

  it('keeps a correction after an idle gap in the previous task (documented choice)', () => {
    const s = session([
      prompt('Add a login form', 0),
      assistant({ text: 'Done.' }, 10),
      prompt('it still fails on submit', minutes(90)),
      assistant({ text: 'Fixed.' }, minutes(91)),
    ]);
    const tasks = splitSession(s);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.endedAt, at(minutes(91)));
  });

  it('respects a custom idleGapMs and measures the gap from the previous event, not the previous prompt', () => {
    const events = [
      prompt('Add a login form', 0),
      assistant({ text: 'working' }, minutes(20)),
      assistant({ text: 'Done.' }, minutes(40)),
      prompt('ok', minutes(50)),
    ];
    assert.equal(splitSession(session(events)).length, 1); // 10 min gap < 30
    assert.equal(splitSession(session(events), { idleGapMs: 5 * 60_000 }).length, 2);
  });

  it('/clear ends the task; the next prompt opens a "clear" task; /clear itself is dropped', () => {
    const s = session([
      prompt('Add a login form', 0),
      assistant({ text: 'Done.' }, 10),
      slash('/clear', 20),
      prompt('yes', 30), // even a continuation opens a new task after /clear
      assistant({ text: 'Hmm?' }, 40),
    ]);
    const tasks = splitSession(s);
    assert.deepEqual(summary(tasks), [
      ['session_start', 'Add a login form'],
      ['clear', 'yes'],
    ]);
    const all = tasks.flatMap((t) => t.events);
    assert.ok(!all.some((e) => e.kind === 'user_prompt' && e.slashCommand === '/clear'));
    assert.equal(tasks[0]!.endedAt, at(10));
  });

  it('/new and /reset behave like /clear', () => {
    for (const cmd of ['/new', '/reset']) {
      resetClock();
      const s = session([prompt('Task A', 0), assistant({}, 1), slash(cmd, 2), prompt('thanks', 3)]);
      assert.deepEqual(summary(splitSession(s)), [['session_start', 'Task A'], ['clear', 'thanks']], cmd);
    }
  });

  it('a /clear with nothing after it leaves trailing non-prompt events on the last task', () => {
    const s = session([prompt('Task A', 0), assistant({}, 1), slash('/clear', 2), compact(3)]);
    const tasks = splitSession(s);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.events.at(-1)!.kind, 'compact');
  });

  it('admin slash commands and compaction stay in the current task', () => {
    const s = session([
      prompt('Add a login form', 0),
      assistant({}, 1),
      slash('/compact', 2),
      compact(3),
      slash('/model', 4, 'opus'),
      slash('/cost', 5),
      assistant({ model: 'claude-opus-4-1' }, 6),
    ]);
    const tasks = splitSession(s);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.events.length, 7);
    assert.deepEqual(tasks[0]!.models, ['claude-sonnet-4-5', 'claude-opus-4-1']);
  });

  it('custom slash commands are treated like normal prompts', () => {
    const s = session([prompt('Add a login form', 0), assistant({}, 1), slash('/review-pr', 2, '42'), assistant({}, 3)]);
    assert.deepEqual(summary(splitSession(s)), [['session_start', 'Add a login form'], ['new_prompt', '/review-pr 42']]);
  });

  it('attaches events before the first prompt to the first task', () => {
    const s = session([compact(0), slash('/model', 1, 'opus'), prompt('Add a login form', 2), assistant({}, 3)]);
    const tasks = splitSession(s);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.events.length, 4);
    assert.equal(tasks[0]!.startedAt, at(0));
    assert.equal(tasks[0]!.prompt, 'Add a login form');
  });

  it('sidechain events (including sidechain prompts) never open tasks', () => {
    const s = session([
      prompt('Investigate the flaky test', 0),
      assistant({ toolCalls: [{ id: 'task1', name: 'Task', input: {}, filesWritten: [] }] }, 1),
      prompt('Search the codebase for retry logic and report back', 2, { sidechain: true }),
      assistant({ sidechain: true, model: 'claude-haiku-4-5', toolCalls: [bash('b1', 'grep -r retry')] }, 3),
      toolResult(ok('b1'), 4, { sidechain: true }),
      prompt('Now write a completely different feature please', 5, { sidechain: true }),
      toolResult(ok('task1'), 6),
      assistant({ text: 'Found it.' }, 7),
    ]);
    const tasks = splitSession(s);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.events.length, 8);
    assert.deepEqual(tasks[0]!.models, ['claude-sonnet-4-5', 'claude-haiku-4-5']);
  });

  it('excludes <synthetic> from models', () => {
    const s = session([prompt('hi there, fix the bug', 0), assistant({ model: '<synthetic>' }, 1), assistant({}, 2)]);
    assert.deepEqual(splitSession(s)[0]!.models, ['claude-sonnet-4-5']);
  });

  it('truncates the task prompt to 500 characters', () => {
    const long = 'x'.repeat(800);
    const s = session([prompt(long, 0)]);
    assert.equal(splitSession(s)[0]!.prompt.length, 500);
  });

  it('a prompt right after an interrupt stays in the task (redirect), unless disabled', () => {
    const events = [
      prompt('Add a login form', 0),
      assistant({ toolCalls: [edit('t1', '/p/a.ts')] }, 1),
      interrupt('tool_use', 2),
      prompt('Use the shared Form component from the design system instead', 3),
      assistant({}, 4),
    ];
    assert.equal(splitSession(session(events)).length, 1);
    assert.equal(splitSession(session(events), { interruptKeepsTask: false }).length, 2);
  });

  it('a short answer to an assistant question stays in the task', () => {
    const s = session([
      prompt('Set up a database layer', 0),
      assistant({ text: 'Which database should I use, SQLite or Postgres?' }, 1),
      prompt('postgres', 2),
      assistant({ text: 'Done.' }, 3),
      prompt('postgres 16 with pgvector', 4), // no question pending now -> new goal
    ]);
    const tasks = splitSession(s);
    assert.deepEqual(summary(tasks), [['session_start', 'Set up a database layer'], ['new_prompt', 'postgres 16 with pgvector']]);
  });

  it('a compact event alone does not open a task', () => {
    const s = session([prompt('Task A', 0), assistant({}, 1), compact(2), assistant({}, 3)]);
    assert.equal(splitSession(s).length, 1);
  });
});
