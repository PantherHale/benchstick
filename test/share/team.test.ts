/** Team mode and anonymous rows. All data is fake. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTeamCommand, type TeamIo } from '../../src/commands/team.ts';
import { anonymousRows, assertAnonymousRow, publicModelId, MIN_SHARE_TASKS } from '../../src/share/anonymous.ts';
import { cardVerdict, checkBundle, makeBundle, mergeBundles, mergeScanRows, renderTeamSummary } from '../../src/share/team.ts';
import { Store } from '../../src/store/db.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import { scenario, spec } from '../helpers/fake-grades.ts';
import { task } from '../helpers/scored-task.ts';
import { emptyUsage } from '../../src/types.ts';

const NOW = new Date('2026-12-03T12:00:00Z');

function scored(model: string, opts: { corrections?: number; cost?: number; tool?: ScoredTask['tool']; prompt?: string } = {}): ScoredTask {
  const t = task({ model, ...(opts.prompt !== undefined && { prompt: opts.prompt }) });
  return {
    task: t,
    signals: {
      taskId: t.id, corrections: opts.corrections ?? 0, followUps: 0, interrupts: 0, toolRejections: 0, toolCalls: 0, toolFailures: 0, retries: 0,
      reworkEdits: 0, filesTouched: 0, assistantTurns: 1, durationMs: 1000, usage: emptyUsage(), peakContextTokens: 0, correctionsMeasured: true,
    },
    cost: { usd: opts.cost ?? 0.1, unpricedModels: [], priceTableDate: 'x' },
    projectPath: '/home/dev/secret-project',
    tool: opts.tool ?? 'claude-code',
  };
}

function io(home: string): { io: TeamIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s) => out.push(s), err: (s) => err.push(s), home, skipOfflineGuard: true, now: NOW, resamples: 100 }, out, err };
}

test('anonymous rows: grouped, small groups dropped, no names or prompts, custom models hidden', () => {
  const tasks = [
    ...Array.from({ length: 4 }, (_, i) => scored('claude-sonnet-4-5', { corrections: i === 0 ? 1 : 0, prompt: 'fix the secret-project login' })),
    ...Array.from({ length: 2 }, () => scored('gpt-5.1-codex', { tool: 'codex' })),
    ...Array.from({ length: 3 }, () => scored('acme-internal-finetune-v3')),
  ];
  const rows = anonymousRows(tasks);
  assert.equal(rows.length, 2, 'the 2-task group is dropped');
  assert.equal(rows[0]?.tasks, 4);
  assert.equal(rows[0]?.correctionRate, 0.25);
  assert.equal(rows[1]?.model, 'other');
  const text = JSON.stringify(rows);
  for (const leak of ['secret-project', 'login', 'acme-internal', '/home']) assert.ok(!text.includes(leak), leak);
  for (const r of rows) assertAnonymousRow(r);
  assert.equal(publicModelId('acme-internal-finetune-v3', true), 'acme-internal-finetune');
  assert.equal(MIN_SHARE_TASKS, 3);
});

test('assertAnonymousRow rejects extra fields, free text and tiny groups', () => {
  const good = anonymousRows(Array.from({ length: 3 }, () => scored('claude-sonnet-4-5')))[0]!;
  assert.throws(() => assertAnonymousRow({ ...good, prompt: 'x' }), /unexpected/);
  assert.throws(() => assertAnonymousRow({ ...good, model: 'has spaces and /paths' }), /model/);
  assert.throws(() => assertAnonymousRow({ ...good, stack: 'my-secret-stack' }), /stack/);
  assert.throws(() => assertAnonymousRow({ ...good, tasks: 2 }), /tasks/);
});

test('card verdict follows the local order of evidence', () => {
  const base = { setup: 'a', level: 'setup' as const, runIndex: 1, completed: true, exec: 1, acceptance: null, violations: 0, taste: null, visual: null };
  assert.equal(cardVerdict(base, { ...base, setup: 'b', completed: false }), 1);
  assert.equal(cardVerdict(base, { ...base, setup: 'b', exec: 0.5 }), 1);
  assert.equal(cardVerdict(base, { ...base, setup: 'b', violations: 1 }), 1);
  assert.equal(cardVerdict({ ...base, taste: 0.2 }, { ...base, setup: 'b', taste: 0.8 }), 0);
  assert.equal(cardVerdict(base, { ...base, setup: 'b' }), 0.5);
});

test('team export -> check -> merge across two members ranks setups from shareable cards only', async () => {
  const A = spec('claude-code:claude-opus-5-5');
  const B = spec('codex:gpt-6.2-sol');
  const homes = [mkdtempSync(join(tmpdir(), 'cal-team-a-')), mkdtempSync(join(tmpdir(), 'cal-team-b-'))];
  homes.forEach((home, k) => {
    const sc = scenario('/home/dev/acme', 'bugfix', 4, [{ s: A, exec: () => 1 }, { s: B, exec: (i) => (i % 4 === 0 ? 1 : 0) }], `m${k}t`);
    const store = new Store(join(home, 'benchstick.db'));
    store.saveReplayTasks(sc.replayTasks);
    for (const r of sc.replayRuns) store.saveReplayRun(r);
    for (const g of sc.grades) store.saveRunGrade(g);
    store.close();
  });
  const files: string[] = [];
  for (const [k, home] of homes.entries()) {
    const f = io(home);
    const file = join(home, `m${k}.json`);
    assert.equal(await runTeamCommand(['team', 'export', '--member', `dev ${k}`, '--project', 'acme', '--as', 'web app', '--out', file], f.io), 0, f.err.join(''));
    const text = readFileSync(file, 'utf8');
    for (const leak of ['fix the thing', 'src/x.ts', 'aaaaaaaa', '/home/dev']) assert.ok(!text.includes(leak), `bundle leaks ${leak}`);
    files.push(file);
  }
  const chk = io(homes[0]!);
  assert.equal(await runTeamCommand(['team', 'check', ...files], chk.io), 0);

  const m = io(homes[0]!);
  assert.equal(await runTeamCommand(['team', 'merge', ...files, '--json'], m.io), 0, m.err.join(''));
  const summary = JSON.parse(m.out.join(''));
  assert.deepEqual(summary.members, ['dev 0', 'dev 1']);
  assert.deepEqual(summary.projects, ['web app']);
  assert.equal(summary.cards, 8);
  const setupLevel = summary.replay.find((r: { level: string }) => r.level === 'setup');
  assert.equal(setupLevel.status, 'ranked');
  assert.equal(setupLevel.rows[0].setup, A.id);
  assert.equal(summary.replay.find((r: { level: string }) => r.level === 'model').status, 'not-enough-data');

  // Merging the same bundle twice does not double-count cards.
  const d = io(homes[0]!);
  assert.equal(await runTeamCommand(['team', 'merge', files[0]!, files[0]!, '--json'], d.io), 0);
  assert.equal(JSON.parse(d.out.join('')).duplicateCards, 4);
});

test('team check rejects tampered bundles: extra fields, private cards, x- fields, bad aliases', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cal-team-c-'));
  const ok = makeBundle({ member: 'ana', scan: [], cards: [], version: '0.1.0', now: NOW });
  assert.deepEqual(checkBundle(ok), []);
  assert.ok(checkBundle({ ...ok, prompts: ['x'] }).some((p) => p.includes('unexpected')));
  assert.ok(checkBundle({ ...ok, member: '../etc/passwd' }).some((p) => p.includes('member')));
  const example = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'spec', 'examples', 'private.json'), 'utf8'));
  assert.ok(checkBundle({ ...ok, cards: [example] }).some((p) => p.includes('only shareable')));
  const shareable = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'spec', 'examples', 'shareable.json'), 'utf8'));
  assert.deepEqual(checkBundle({ ...ok, cards: [shareable] }), []);
  assert.ok(checkBundle({ ...ok, cards: [{ ...shareable, 'x-notes': 'the whole prompt' }] }).some((p) => p.includes('x-')));
  const f = join(home, 'bad.json');
  writeFileSync(f, JSON.stringify({ ...ok, prompts: [] }));
  const c = io(home);
  assert.equal(await runTeamCommand(['team', 'check', f], c.io), 1);
  assert.match(c.err.join(''), /rejected/);
  const e = io(home);
  assert.equal(await runTeamCommand(['team', 'export', '--member', 'a/b'], e.io), 1);
});

test('pooled scan rows weight by tasks and mark the cost as approximate', () => {
  const r = anonymousRows(Array.from({ length: 3 }, () => scored('claude-sonnet-4-5', { cost: 0.3 })))[0]!;
  const pooled = mergeScanRows([
    { member: 'a', rows: [{ ...r, tasks: 3, correctionRate: 0, medianCostUsd: 0.3 }] },
    { member: 'b', rows: [{ ...r, tasks: 9, correctionRate: 0.4, medianCostUsd: 0.1 }] },
  ]);
  assert.equal(pooled.length, 1);
  assert.equal(pooled[0]?.tasks, 12);
  assert.equal(pooled[0]?.correctionRate, 0.3);
  assert.equal(pooled[0]?.medianCostUsd, 0.15);
  assert.equal(pooled[0]?.costIsApprox, true);
  assert.equal(pooled[0]?.members, 2);
  assert.match(renderTeamSummary(mergeBundles([])), /not enough data/);
});
