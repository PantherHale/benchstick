/**
 * P4 grading fixtures: a fake repository with a real `node --test` suite,
 * a task whose accepted commit adds parseConfig + a kept test, later commits
 * with future tests (one passes on the accepted code, one needs later code),
 * and replay runs with real patches (good, bad, broken, skipped).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReplayRun, ReplayTask, SetupSpec } from '../../src/replay/types.ts';
import { emptyUsage } from '../../src/types.ts';
import { FakeRepo } from './fake-git.ts';
import { tempDir } from './replay-fixtures.ts';

export const day = (d: number): string => new Date(Date.parse('2026-03-01T00:00:00Z') + d * 86_400_000).toISOString();

const BASE_SRC = 'export function oldThing() {\n  return 1;\n}\n';
const GOOD_SRC = `${BASE_SRC}export function parseConfig(text) {\n  return text.split('\\n').map((l) => l.trim()).filter(Boolean);\n}\n`;
const BAD_SRC = `${BASE_SRC}export function parseConfig(text, opts) {\n  return text.split('\\n');\n}\n`;
const KEPT_TEST = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parseConfig } from '../src/config.mjs';\ntest('trims', () => assert.deepEqual(parseConfig(' a \\n b'), ['a', 'b']));\n`;
const FUTURE_OK = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parseConfig } from '../src/config.mjs';\ntest('drops empty lines', () => assert.deepEqual(parseConfig('a\\n\\n'), ['a']));\n`;
const FUTURE_NEEDS_LATER = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { parseConfig, formatConfig } from '../src/config.mjs';\ntest('format', () => assert.equal(formatConfig(parseConfig('a')), 'a'));\n`;

export interface World {
  repo: FakeRepo;
  task: ReplayTask;
  runs: ReplayRun[];
  ydir: string;
}

export function setup(id: string, company: string, runner: SetupSpec['runner'] = 'agent'): SetupSpec {
  return { id, runner, provider: company, model: id.split(':').pop() as string, company, level: runner === 'agent' ? 'model' : 'setup', local: false };
}

export function patchFrom(repo: FakeRepo, baseSha: string, files: Record<string, string>, dir: string, name: string): { path: string; text: string } {
  const work = join(dir, `work-${name}`);
  execFileSync('git', ['clone', '-q', repo.dir, work], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir } });
  execFileSync('git', ['checkout', '-q', baseSha], { cwd: work });
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(work, f, '..'), { recursive: true });
    writeFileSync(join(work, f), c);
  }
  execFileSync('git', ['add', '-A'], { cwd: work });
  const text = execFileSync('git', ['diff', '--cached', '--binary', baseSha], { cwd: work, encoding: 'utf8' });
  const path = join(dir, `${name}.patch`);
  writeFileSync(path, text);
  return { path, text };
}

export function world(): World {
  const repo = new FakeRepo();
  repo.write('package.json', JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }));
  repo.write('src/config.mjs', BASE_SRC);
  const baseSha = repo.commit('base', day(0));
  repo.write('src/config.mjs', GOOD_SRC);
  repo.write('test/config.test.mjs', KEPT_TEST);
  const acceptedSha = repo.commit('parse config', day(1));
  repo.write('test/config-more.test.mjs', FUTURE_OK);
  repo.write('test/config-format.test.mjs', FUTURE_NEEDS_LATER);
  repo.commit('more tests', day(3));
  repo.write('src/config.mjs', `${GOOD_SRC}export function formatConfig(lines) {\n  return lines.join('\\n');\n}\n`);
  repo.commit('format', day(4));

  const ydir = tempDir('ys-grade-');
  const good = patchFrom(repo, baseSha, { 'src/config.mjs': GOOD_SRC }, ydir, 'good');
  const bad = patchFrom(repo, baseSha, { 'src/config.mjs': BAD_SRC, 'docs/notes.md': 'notes\n' }, ydir, 'bad');
  writeFileSync(join(ydir, 'broken.patch'), 'diff --git a/src/config.mjs b/src/config.mjs\n--- a/src/config.mjs\n+++ b/src/config.mjs\n@@ -10,2 +10,2 @@\n-nothing here\n+x\n');

  const task: ReplayTask = {
    id: 'sess-1#0', sessionId: 'sess-1', harvestedAt: day(10), taskStartedAt: day(1), projectPath: repo.dir, repoRoot: repo.dir, trunkRef: 'refs/heads/main',
    baseSha, acceptedSha, acceptedAt: day(1), interveningCommits: 0, files: ['src/config.mjs'], request: 'add parseConfig that trims lines', followUps: [],
    originalTool: 'claude-code', originalModel: 'claude-x', originalUsage: emptyUsage(), originalTurns: 3, originalCostUsd: 0.2, taskType: 'feature', band: 'small',
    startCheck: { checked: 1, matched: 1, skipped: 0 }, issues: [], replayable: true,
  };
  const mk = (id: string, s: SetupSpec, status: ReplayRun['status'], patch: { path: string; text: string } | null, extra: Partial<ReplayRun> = {}): ReplayRun => ({
    id, batchId: 'batch-1', taskId: task.id, setup: s, runIndex: 1, startedAt: day(10), endedAt: day(10), durationMs: 60_000, status, exitCode: 0, costUsd: 0.1, costSource: 'price-table',
    usage: null, turns: 4, reportedModels: [], committed: false, blockedHosts: [], isolation: 'unshare-net', userConfig: false, outputTail: '', agentRunId: null, warnings: [], error: null,
    patch: patch ? { files: [], additions: 1, deletions: 0, bytes: patch.text.length, path: patch.path, containsSecretLikeText: false } : null,
    ...extra,
  });
  const runs = [
    mk('r-good', setup('agent:anthropic:claude-x', 'anthropic'), 'completed', good, { costUsd: 0.1, durationMs: 30_000 }),
    mk('r-bad', setup('agent:openai:gpt-x', 'openai'), 'completed', bad, { committed: true, costUsd: 0.3, durationMs: 90_000 }),
    mk('r-broken', setup('codex:gpt-y', 'openai', 'codex'), 'completed', { path: join(ydir, 'broken.patch'), text: '' }),
    mk('r-skip', setup('gemini-cli:gem', 'google', 'gemini-cli'), 'skipped_budget', null),
  ];
  return { repo, task, runs, ydir };
}

