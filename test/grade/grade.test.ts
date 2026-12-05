/**
 * End-to-end grading on a fake repository with a real `node --test` suite:
 * real clone, real git, real subprocesses (weak sandbox: `unshare` with no
 * network when available, else none), mock judges. No network, no keys.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseChecksFile } from '../../src/grade/config.ts';
import { gradeBatch, type GradeOptions } from '../../src/grade/grade.ts';
import type { JudgeCall } from '../../src/grade/judge/panel.ts';
import type { JudgePair, JudgeSpec, RunGrade } from '../../src/grade/types.ts';
import { execFile } from '../../src/replay/exec.ts';
import { detectIsolation } from '../../src/replay/isolation.ts';
import type { ReplayRun, ReplayTask, SetupSpec } from '../../src/replay/types.ts';
import { defaultRuleConfig } from '../../src/signals/instructions.ts';
import { GitRepo } from '../../src/survival/git.ts';
import { emptyUsage } from '../../src/types.ts';
import { FakeRepo } from '../helpers/fake-git.ts';
import { tempDir } from '../helpers/replay-fixtures.ts';
import { day, patchFrom, setup, world, type World } from '../helpers/grade-fixtures.ts';
import { findBrowser } from '../../src/grade/visual/capture.ts';

const J = (ref: string, company: string): JudgeSpec => ({ ref, provider: ref.split(':')[0] as string, model: ref.split(':')[1] as string, company, local: false, companyGuessed: false });

/** Prefers whichever solution trims lines. */
const judgeCall: JudgeCall = async (_j, req) => {
  const s1 = req.user.slice(req.user.indexOf('## Solution 1'), req.user.indexOf('## Solution 2'));
  const s2 = req.user.slice(req.user.indexOf('## Solution 2'), req.user.indexOf('## Answer format'));
  const w = s1.includes('trim()') && !s2.includes('trim()') ? '1' : s2.includes('trim()') && !s1.includes('trim()') ? '2' : 'tie';
  return { text: JSON.stringify({ winner: w, criteria: [], reason: 'x' }), costUsd: 0.001 };
};

function options(w: World, extra: Partial<GradeOptions> = {}): GradeOptions & { saved: RunGrade[]; pairs: JudgePair[] } {
  const saved: RunGrade[] = [];
  const pairs: JudgePair[] = [];
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
  return {
    saved,
    pairs,
    batchId: 'batch-1',
    runs: w.runs,
    tasks: new Map([[w.task.id, w.task]]),
    checksFile: parseChecksFile({}),
    workspace: { exec: execFile, isolation: detectIsolation(env), allowWeak: true, env, realHome: tempDir('ys-fakehome-'), sandboxBaseDir: tempDir('ys-gsb-') },
    checkTimeoutMs: 120_000,
    setupTimeoutMs: 120_000,
    ruleConfigFor: () => defaultRuleConfig(),
    agentRecordFor: () => null,
    readPatch: (p) => {
      try {
        return readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    },
    openRepo: (root) => GitRepo.open(root),
    visual: { enabled: true, browser: null, outDir: join(w.ydir, 'grades') },
    judge: {
      panel: { judges: [J('google:gem-judge', 'google'), J('xai:grok-judge', 'xai'), J('anthropic:claude-judge', 'anthropic')], call: judgeCall, estimateUsd: () => 0.001, budgetUsd: 1, overrides: new Map() },
      rubricFor: () => null,
    },
    saveGrade: (g) => saved.push(g),
    savePair: (p) => pairs.push(p),
    ...extra,
  };
}

test('gradeBatch: exec truth, kept + future tests (calibrated), API shape, rules, efficiency, judges', async () => {
  const w = world();
  try {
    const o = options(w);
    const s = await gradeBatch(o);
    assert.equal(s.stopped, null);
    const by = Object.fromEntries(s.graded.map((g) => [g.runId, g]));
    const good = by['r-good']!;
    const bad = by['r-bad']!;

    // Exec truth: `npm test` passes on the accepted code, so it counts.
    assert.equal(good.applied, true);
    assert.deepEqual(good.exec?.checks.map((c) => [c.name, c.status, c.accepted, c.counted]), [['npm test', 'pass', 'pass', true]]);
    assert.equal(good.exec?.score, 1);
    // Future tests: 2 candidates, only the one that passes on the accepted code counts.
    const fut = good.exec?.futureTests;
    assert.equal(fut?.files.length, 2);
    assert.equal(fut?.calibrated, 1);
    assert.equal(fut?.discriminating, 1, 'it fails on the starting code');
    assert.equal(fut?.score, 1);
    assert.equal(fut?.files.find((f) => f.path.endsWith('config-format.test.mjs'))?.run, null, 'uncalibrated files are not run against the replay');
    // Acceptance: kept test passes, API identical.
    assert.equal(good.acceptance?.keptTests?.calibrated, 1);
    assert.equal(good.acceptance?.keptTests?.score, 1);
    assert.deepEqual(good.acceptance?.api?.matches.map((m) => [m.symbol.name, m.match]), [['parseConfig', 'same']]);
    assert.equal(good.acceptance?.score, 1);
    assert.equal(good.rules.violations, 0);

    // The bad run: kept + future tests fail, extra parameter, committed without asking, out of scope file.
    assert.equal(bad.acceptance?.keptTests?.score, 0);
    assert.equal(bad.exec?.futureTests?.score, 0);
    assert.equal(bad.acceptance?.api?.matches[0]?.match, 'arity');
    assert.equal(bad.acceptance?.score, 0.25);
    assert.deepEqual(bad.rules.hits.map((h) => h.rule).sort(), ['committed', 'out-of-scope']);
    assert.equal(bad.rules.violations, 1);

    // Efficiency in money and time.
    assert.equal(good.efficiency.costRatio, 1);
    assert.ok(Math.abs((bad.efficiency.costRatio ?? 0) - 3) < 1e-9);
    assert.equal(good.efficiency.vsOriginalCost, 0.5);

    // Broken patch and skipped run.
    assert.equal(by['r-broken']?.applied, false);
    assert.ok(by['r-broken']?.notes.some((n) => /did not apply/.test(n)));
    assert.ok(by['r-skip']?.notes.some((n) => /did not produce a result/.test(n)));

    // Judges: anthropic judge never judges a pair with an anthropic run; openai runs leave google + xai + anthropic.
    const gb = s.pairs.find((p) => p.a.runId === 'r-good' && p.b.runId === 'r-bad');
    assert.ok(gb, `pairs: ${s.pairs.map((p) => p.id).join(', ')}`);
    assert.deepEqual([...new Set(gb.votes.map((v) => v.judge))].sort(), ['google:gem-judge', 'xai:grok-judge']);
    assert.equal(gb.final, 'a');
    assert.equal(good.judgeWinRate, 1);
    assert.equal(o.saved.length, 4);
    assert.equal(o.pairs.length, s.pairs.length);
    assert.ok(s.judgeSpentUsd > 0);

    // Clones are gone; the user's repository untouched.
    assert.deepEqual(readdirSync(o.workspace.sandboxBaseDir as string), []);
    assert.equal(w.repo.git('status', '--porcelain').trim(), '');
  } finally {
    w.repo.cleanup();
  }
});

test('gradeBatch: no judges, checks that fail on your accepted code are not counted', async () => {
  const w = world();
  try {
    const o = options(w, {
      judge: null,
      checksFile: parseChecksFile({ default: { checks: [{ name: 'lint', kind: 'lint', command: 'exit 1' }, { name: 'missing-tool', kind: 'build', command: 'definitely-not-a-command-xyz' }] } }),
      runs: w.runs.slice(0, 1),
    });
    const s = await gradeBatch(o);
    const g = s.graded[0]!;
    const by = Object.fromEntries((g.exec?.checks ?? []).map((c) => [c.name, c]));
    assert.equal(by['lint']?.status, 'fail');
    assert.equal(by['lint']?.counted, false, 'fails on your accepted code too');
    assert.equal(by['missing-tool']?.status, 'error');
    assert.equal(by['missing-tool']?.counted, false);
    assert.equal(g.exec?.score, 1, 'only npm test counts');
    assert.equal(s.pairs.length, 0);
    assert.equal(g.judgeWinRate, null);
  } finally {
    w.repo.cleanup();
  }
});

const SERVER = "const p = process.argv[2]; require('http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(require('fs').readFileSync('index.html')); }).listen(Number(p), '127.0.0.1');\n";
const page = (side: 'left' | 'right'): string => `<body style="margin:0"><div style="position:fixed;${side}:0;top:0;width:30%;height:100%;background:#123"></div><h1 style="margin-left:40%">Hi</h1></body>\n`;

test('gradeBatch: visual layer with a real headless browser at 3 sizes (skipped without Chrome)', { skip: findBrowser(process.env) ? false : 'no Chrome/Chromium/Edge installed' }, async () => {
  const repo = new FakeRepo();
  try {
    repo.write('server.cjs', SERVER);
    repo.write('index.html', '<body>plain</body>\n');
    const baseSha = repo.commit('base', day(0));
    repo.write('index.html', page('left'));
    const acceptedSha = repo.commit('sidebar', day(1));
    const ydir = tempDir('ys-vis-');
    const same = patchFrom(repo, baseSha, { 'index.html': page('left') }, ydir, 'same');
    const moved = patchFrom(repo, baseSha, { 'index.html': page('right') }, ydir, 'moved');
    const task: ReplayTask = {
      id: 'ui#0', sessionId: 'ui', harvestedAt: day(2), taskStartedAt: day(1), projectPath: repo.dir, repoRoot: repo.dir, trunkRef: 'refs/heads/main', baseSha, acceptedSha, acceptedAt: day(1),
      interveningCommits: 0, files: ['index.html'], request: 'add a sidebar on the left', followUps: [], originalTool: 'claude-code', originalModel: null, originalUsage: emptyUsage(), originalTurns: 1,
      originalCostUsd: null, taskType: 'ui', band: 'small', startCheck: { checked: 1, matched: 1, skipped: 0 }, issues: [], replayable: true,
    };
    const run = (id: string, s: SetupSpec, p: { path: string; text: string }): ReplayRun => ({
      id, batchId: 'vb', taskId: task.id, setup: s, runIndex: 1, startedAt: day(2), endedAt: day(2), durationMs: 1000, status: 'completed', exitCode: 0, costUsd: 0.1, costSource: 'price-table', usage: null, turns: 1,
      reportedModels: [], committed: false, blockedHosts: [], isolation: 'none', userConfig: false, outputTail: '', agentRunId: null, warnings: [], error: null,
      patch: { files: ['index.html'], additions: 1, deletions: 1, bytes: p.text.length, path: p.path, containsSecretLikeText: false },
    });
    const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    const w: World = { repo, task, runs: [run('v-same', setup('agent:anthropic:a', 'anthropic'), same), run('v-moved', setup('agent:openai:o', 'openai'), moved)], ydir };
    const o = options(w, {
      batchId: 'vb',
      judge: null,
      checksFile: parseChecksFile({ default: { visual: { start: 'node server.cjs {port}', paths: ['/'], readySeconds: 20, settleMs: 200 } } }),
      // No OS sandbox here on purpose: `unshare --net` leaves loopback down without `ip`, see the README limits.
      workspace: { exec: execFile, isolation: { platform: 'linux', bwrap: null, sandboxExec: null, unshare: null }, allowWeak: true, env, realHome: tempDir('ys-fakehome-'), sandboxBaseDir: tempDir('ys-gsb-') },
      visual: { enabled: true, browser: findBrowser(process.env), outDir: join(ydir, 'grades') },
    });
    const s = await gradeBatch(o);
    const by = Object.fromEntries(s.graded.map((g) => [g.runId, g]));
    const vs = by['v-same']?.visual;
    const vm = by['v-moved']?.visual;
    assert.ok(vs && vm, JSON.stringify(by['v-same']?.notes));
    assert.equal(vs.sizes.length, 3);
    assert.ok(vs.noise !== null && vs.noise <= 0.02, `noise ${vs.noise}`);
    assert.equal(vs.reliable, true);
    assert.ok((vs.score ?? 0) > 0.99, `same page: ${vs.score}`);
    assert.ok((vm.score ?? 1) < 0.8, `moved sidebar: ${vm.score}`);
    for (const sz of vm.sizes) assert.ok((sz.layoutSimilarity ?? 1) < (vs.sizes.find((x) => x.size === sz.size)?.layoutSimilarity ?? 0), sz.size);
    assert.ok(readdirSync(join(ydir, 'grades', 'vb', 'ui_0', 'v-moved')).some((f) => f.endsWith('-desktop.png')), 'screenshots are kept for you to look at');
  } finally {
    repo.cleanup();
  }
});
