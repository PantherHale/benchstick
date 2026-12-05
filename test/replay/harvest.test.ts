import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { harvestTasks } from '../../src/replay/harvest.ts';
import { FakeRepo } from '../helpers/fake-git.ts';
import { AI_LINES, OLD, aiTask, day, editCall, landedScenario, storedTask, writeCall } from '../helpers/replay-fixtures.ts';
import { assistant, prompt, resetClock, task } from '../helpers/build-session.ts';

const codes = (t: { issues: Array<{ code: string }> }): string[] => t.issues.map((i) => i.code).sort();

test('a task whose code landed on trunk is replayable: clean start, request, accepted commit', () => {
  const s = landedScenario();
  try {
    const r = harvestTasks([s.stored], { now: new Date(day(60)) });
    assert.equal(r.tasks.length, 1);
    const t = r.tasks[0]!;
    assert.equal(t.replayable, true, JSON.stringify(t.issues));
    assert.deepEqual(t.issues, []);
    assert.equal(t.baseSha, s.baseSha);
    assert.equal(t.acceptedSha, s.aiSha);
    assert.equal(t.acceptedAt, day(1, 11));
    assert.equal(t.repoRoot, s.repo.dir);
    assert.equal(t.trunkRef, 'refs/heads/main');
    assert.deepEqual(t.files, ['src/config.ts']);
    assert.equal(t.request, 'add a config parser');
    assert.deepEqual(t.startCheck, { checked: 1, matched: 1, skipped: 0 });
    assert.equal(t.interveningCommits, 0);
    assert.equal(t.originalModel, 'claude-sonnet-4-5');
    assert.equal(t.originalUsage.inputTokens, 20_000);
    assert.equal(t.originalTurns, 2);
  } finally {
    s.repo.cleanup();
  }
});

test('uncommitted work at task start (Edit old_string not in the starting commit) blocks the task', () => {
  const repo = new FakeRepo();
  try {
    const file = join(repo.dir, 'src', 'config.ts');
    repo.write('src/config.ts', OLD);
    repo.commit('baseline', day(0));
    // The user had a local, uncommitted helper; the AI edited around it.
    const t = aiTask([editCall(file, 'export function localHelper() {', AI_LINES.join('\n') + '\nexport function localHelper() {')], day(1, 10), day(1, 10.5));
    repo.write('src/config.ts', AI_LINES.join('\n') + '\nexport function localHelper() {\n  return 2;\n}\n' + OLD);
    repo.commit('ai work + helper', day(1, 11));
    const r = harvestTasks([storedTask(t, day(60))], { now: new Date(day(60)) });
    const h = r.tasks[0]!;
    assert.equal(h.replayable, false);
    assert.ok(codes(h).includes('start-mismatch'));
    assert.deepEqual(h.startCheck, { checked: 1, matched: 0, skipped: 0 });
    assert.ok(h.acceptedSha, 'the accepted commit is still found');
  } finally {
    repo.cleanup();
  }
});

test('code that never reached trunk has no accepted result', () => {
  const repo = new FakeRepo();
  try {
    const file = join(repo.dir, 'src', 'config.ts');
    repo.write('src/config.ts', OLD);
    repo.commit('baseline', day(0));
    const t = aiTask([editCall(file, 'export function oldThing() {', AI_LINES.join('\n') + '\nexport function oldThing() {')], day(1, 10), day(1, 10.5));
    const h = harvestTasks([storedTask(t, day(60))], { now: new Date(day(60)) }).tasks[0]!;
    assert.equal(h.replayable, false);
    assert.deepEqual(codes(h), ['no-accepted-result']);
    assert.match(h.issues[0]!.message, /never reached trunk/);
  } finally {
    repo.cleanup();
  }
});

test('warnings: later prompts and other commits between start and accepted', () => {
  const s = landedScenario({ intervening: true, followUps: 2 });
  try {
    const h = harvestTasks([s.stored], { now: new Date(day(60)) }).tasks[0]!;
    assert.equal(h.replayable, true);
    assert.deepEqual(codes(h), ['follow-ups', 'intervening-commits']);
    assert.equal(h.interveningCommits, 1);
    assert.deepEqual(h.followUps, ['follow up 1', 'follow up 2']);
    assert.equal(h.request, 'add a config parser', 'only the opening request is replayed');
  } finally {
    s.repo.cleanup();
  }
});

test('a task that only wrote new files is replayable with an "unverified start" warning', () => {
  const repo = new FakeRepo();
  try {
    repo.write('README.md', '# x\n');
    const base = repo.commit('baseline', day(0));
    const file = join(repo.dir, 'src', 'parse.ts');
    const t = aiTask([writeCall(file, AI_LINES.join('\n') + '\n')], day(1, 10), day(1, 10.5));
    repo.write('src/parse.ts', AI_LINES.join('\n') + '\n');
    const ai = repo.commit('add parser', day(1, 12));
    const h = harvestTasks([storedTask(t, day(60))], { now: new Date(day(60)) }).tasks[0]!;
    assert.equal(h.replayable, true);
    assert.deepEqual(codes(h), ['start-unverified']);
    assert.equal(h.baseSha, base);
    assert.equal(h.acceptedSha, ai);
  } finally {
    repo.cleanup();
  }
});

test('missing survival, redacted request, tasks without code', () => {
  const s = landedScenario();
  try {
    const noSurvival = { ...s.stored, truth: { ...s.stored.truth!, survival: null } };
    const r1 = harvestTasks([noSurvival]);
    assert.deepEqual(codes(r1.tasks[0]!), ['survival-not-measured']);

    resetClock();
    const chat = task([prompt('what does this do?', day(2)), assistant({ text: 'It parses.' }, day(2))], 'chat#0');
    const r2 = harvestTasks([storedTask(chat, day(60))]);
    assert.equal(r2.tasks.length, 0);
    assert.equal(r2.skippedNoCode, 1);

    const redacted = structuredClone(s.stored);
    const p = redacted.task.events[0]!;
    if (p.kind === 'user_prompt') p.text = 'use key [REDACTED:api-key] to call the service';
    const h = harvestTasks([redacted], { now: new Date(day(60)) }).tasks[0]!;
    assert.equal(h.replayable, true);
    assert.deepEqual(codes(h), ['request-redacted']);
  } finally {
    s.repo.cleanup();
  }
});

test('replayable tasks are listed first; the repository is never written', () => {
  const a = landedScenario();
  const b = landedScenario();
  try {
    const before = a.repo.git('for-each-ref').toString() + a.repo.git('status', '--porcelain');
    const broken = { ...b.stored, truth: { ...b.stored.truth!, survival: null } };
    const r = harvestTasks([broken, a.stored], { now: new Date(day(60)) });
    assert.equal(r.tasks[0]!.replayable, true);
    assert.equal(r.tasks[1]!.replayable, false);
    assert.equal(a.repo.git('for-each-ref').toString() + a.repo.git('status', '--porcelain'), before);
  } finally {
    a.repo.cleanup();
    b.repo.cleanup();
  }
});
