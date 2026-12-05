import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSignificant, normalizeLine, significantLineSet, SurvivalTracker } from '../../src/survival/survival.ts';
import { assistant, ok, prompt, resetClock, task, toolCall, toolResult } from '../helpers/build-session.ts';
import { FakeRepo } from '../helpers/fake-git.ts';
import type { Task, ToolCall } from '../../src/types.ts';

const D0 = Date.parse('2026-03-01T00:00:00Z');
const day = (d: number, h = 0): string => new Date(D0 + d * 86_400_000 + h * 3_600_000).toISOString();

const OLD = ['export function oldThing() {', '  return 1;', '}', ''].join('\n');
const AI = ['export function parseConfig(text: string) {', '  const lines = text.split("\\n");', '  return lines.map((l) => l.trim());', '}', 'export const VERSION_STRING = "1.0";'];

let ids = 0;
function writeCall(file: string, content: string): ToolCall {
  return toolCall('Write', { file_path: file, content }, { id: `w${++ids}`, filesWritten: [file] });
}
function editCall(file: string, oldS: string, newS: string): ToolCall {
  return toolCall('Edit', { file_path: file, old_string: oldS, new_string: newS }, { id: `e${++ids}`, filesWritten: [file] });
}
function aiTask(calls: ToolCall[], start: string, end: string): Task {
  resetClock();
  const t = task([prompt('add a config parser', start), assistant({ toolCalls: calls }, start), toolResult(calls.map((c) => ok(c.id)), end)]);
  return t;
}

function measure(t: Task, nowIso: string, projectPath: string | null = null) {
  const tracker = new SurvivalTracker({ now: new Date(nowIso) });
  try {
    return tracker.measure(t, projectPath);
  } finally {
    tracker.close();
  }
}

test('line normalization and significance', () => {
  assert.equal(normalizeLine('   const  a =   1; '), 'const a = 1;');
  assert.equal(isSignificant('}'), false);
  assert.equal(isSignificant('});'), false);
  assert.equal(isSignificant('*/'), false);
  assert.equal(isSignificant('x=1'), false, 'too short');
  assert.equal(isSignificant('return a;'), true);
  assert.deepEqual([...significantLineSet('a\n  return value;\r\n}\n')], ['return value;']);
});

/** Repo: baseline at day 0, AI lines land day 1, one removed day 5, one rewritten day 20. */
function scenarioRepo(): { r: FakeRepo; file: string; t: Task } {
  const r = new FakeRepo();
  const file = join(r.dir, 'src', 'config.ts');
  r.write('src/config.ts', OLD);
  r.commit('baseline', day(0));
  const t = aiTask([editCall(file, 'export function oldThing() {', AI.join('\n') + '\nexport function oldThing() {')], day(1, 10), day(1, 10.5));
  r.write('src/config.ts', AI.join('\n') + '\n' + OLD);
  r.commit('ai work', day(1, 11));
  r.write('src/config.ts', AI.slice(0, 4).join('\n') + '\n' + OLD); // VERSION_STRING removed
  r.commit('drop version', day(5));
  r.write('src/config.ts', AI.slice(0, 2).join('\n') + '\n  return lines.map((l) => l.trimEnd());\n}\n' + OLD); // rewrote one line
  r.commit('tweak', day(20));
  return { r, file, t };
}

test('measured: survival at 7 and 30 days after landing', () => {
  const { r, t } = scenarioRepo();
  try {
    const s = measure(t, day(60));
    assert.equal(s.status, 'measured');
    assert.equal(s.aiLines, 4, '`}` is not significant');
    assert.equal(s.landedLines, 4);
    assert.equal(s.landedAt, day(1, 11));
    const [c7, c30] = s.checkpoints;
    assert.equal(c7!.days, 7);
    assert.equal(c7!.survivedLines, 3);
    assert.equal(c7!.rate, 0.75);
    assert.equal(c30!.survivedLines, 2);
    assert.equal(c30!.rate, 0.5);
    assert.equal(c30!.dueAt, day(31, 11));
    assert.deepEqual(s.repos, [r.dir]);
    assert.equal(s.files, 1);
  } finally {
    r.cleanup();
  }
});

test('measured but checkpoints pending before they are due', () => {
  const { r, t } = scenarioRepo();
  try {
    const early = measure(t, day(3));
    assert.equal(early.status, 'measured');
    assert.equal(early.checkpoints[0]!.rate, null);
    assert.equal(early.checkpoints[0]!.dueAt, day(8, 11));
    const mid = measure(t, day(10));
    assert.equal(mid.checkpoints[0]!.rate, 0.75);
    assert.equal(mid.checkpoints[1]!.rate, null);
  } finally {
    r.cleanup();
  }
});

test('the same results from a packed repository', () => {
  const { r, t } = scenarioRepo();
  try {
    r.gc();
    const s = measure(t, day(60));
    assert.deepEqual(s.checkpoints.map((c) => c.rate), [0.75, 0.5]);
  } finally {
    r.cleanup();
  }
});

test('not landed: pending inside the window, not-landed after it', () => {
  const r = new FakeRepo();
  try {
    r.write('src/a.ts', OLD);
    r.commit('baseline', day(0));
    const file = join(r.dir, 'src', 'b.ts');
    const t = aiTask([writeCall(file, AI.join('\n'))], day(1), day(1, 1));
    r.write('src/unrelated.ts', 'export const unrelatedThing = 1;\n');
    r.commit('other work', day(2));
    assert.equal(measure(t, day(3)).status, 'pending');
    const late = measure(t, day(30));
    assert.equal(late.status, 'not-landed');
    assert.equal(late.aiLines, 4);
    assert.equal(late.landedLines, 0);
    // A commit after the landing window does not count as landing.
    r.write('src/b.ts', AI.join('\n'));
    r.commit('much later', day(20));
    assert.equal(measure(t, day(30)).status, 'not-landed');
  } finally {
    r.cleanup();
  }
});

test('deleted file: survival 0', () => {
  const r = new FakeRepo();
  try {
    r.write('README.md', '# x\n');
    r.commit('baseline', day(0));
    const file = join(r.dir, 'src', 'gone.ts');
    const t = aiTask([writeCall(file, AI.join('\n'))], day(1), day(1, 1));
    r.write('src/gone.ts', AI.join('\n'));
    r.commit('ai', day(1, 2));
    r.remove('src/gone.ts');
    r.commit('delete', day(3));
    const s = measure(t, day(40));
    assert.equal(s.status, 'measured');
    assert.deepEqual(s.checkpoints.map((c) => c.rate), [0, 0]);
  } finally {
    r.cleanup();
  }
});

test('lines that already existed before the task do not count (no-code)', () => {
  const r = new FakeRepo();
  try {
    r.write('src/a.ts', AI.join('\n'));
    r.commit('baseline', day(0));
    const file = join(r.dir, 'src', 'a.ts');
    const t = aiTask([writeCall(file, AI.join('\n') + '\n}')], day(1), day(1, 1));
    const s = measure(t, day(40));
    assert.equal(s.status, 'no-code');
    assert.equal(s.aiLines, 0);
  } finally {
    r.cleanup();
  }
});

test('feature branch merged into main lands at merge time', () => {
  const r = new FakeRepo();
  try {
    r.write('src/a.ts', OLD);
    r.commit('baseline', day(0));
    const file = join(r.dir, 'src', 'feat.ts');
    const t = aiTask([writeCall(file, AI.join('\n'))], day(1), day(1, 1));
    r.git('checkout', '-q', '-b', 'feature');
    r.write('src/feat.ts', AI.join('\n'));
    r.commit('feat', day(1, 2));
    r.git('checkout', '-q', 'main');
    r.write('src/other.ts', 'export const otherWork = 1;\n');
    r.commit('main moves on', day(2));
    r.merge('feature', day(4));
    const s = measure(t, day(40));
    assert.equal(s.status, 'measured');
    assert.equal(s.landedLines, 4);
    assert.equal(s.landedAt, day(4), 'first-parent history: lands when merged, not when committed on the branch');
    assert.deepEqual(s.checkpoints.map((c) => c.rate), [1, 1]);
  } finally {
    r.cleanup();
  }
});

test('no repository on this machine -> no-repo; no code -> no-code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-norepo-'));
  try {
    const t = aiTask([writeCall(join(dir, 'x.ts'), AI.join('\n'))], day(1), day(1, 1));
    const s = measure(t, day(40));
    assert.equal(s.status, 'no-repo');
    assert.equal(s.aiLines, 4);
    resetClock();
    const chat = task([prompt('what is a monad?', day(1)), assistant({ text: 'a monoid in…' }, day(1))]);
    assert.equal(measure(chat, day(40)).status, 'no-code');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relative paths resolve against the project path; files in two states', () => {
  const r = new FakeRepo();
  try {
    r.write('src/a.ts', OLD);
    r.commit('baseline', day(0));
    const t = aiTask([writeCall('src/landed.ts', AI.join('\n')), writeCall('src/never.ts', 'export const neverCommitted = 42;')], day(1), day(1, 1));
    r.write('src/landed.ts', AI.join('\n'));
    r.commit('only one file', day(1, 3));
    const s = measure(t, day(40), r.dir);
    assert.equal(s.status, 'measured');
    assert.equal(s.aiLines, 5);
    assert.equal(s.landedLines, 4);
    assert.equal(s.files, 2);
    assert.deepEqual(s.checkpoints.map((c) => c.rate), [1, 1]);
    // Without a project path, relative paths cannot be placed.
    assert.equal(measure(t, day(40), null).status, 'no-code');
  } finally {
    r.cleanup();
  }
});

test('unreadable repository -> status error, never a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-bad-'));
  try {
    mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(dir, '.git', 'config'), '[extensions]\n\tobjectformat = sha256\n');
    const t = aiTask([writeCall(join(dir, 'x.ts'), AI.join('\n'))], day(1), day(1, 1));
    const s = measure(t, day(40));
    assert.equal(s.status, 'error');
    assert.match(s.error ?? '', /SHA-256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty repository (no commits) -> pending, then not-landed', () => {
  const r = new FakeRepo();
  try {
    const t = aiTask([writeCall(join(r.dir, 'a.ts'), AI.join('\n'))], day(1), day(1, 1));
    assert.equal(measure(t, day(2)).status, 'pending');
    assert.equal(measure(t, day(20)).status, 'not-landed');
  } finally {
    r.cleanup();
  }
});
