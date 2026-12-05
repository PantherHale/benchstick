import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_PROVIDERS } from '../../src/adapters/providers/registry.ts';
import type { AgentRun } from '../../src/agent/index.ts';
import type { PriceEntry } from '../../src/pricing/prices.ts';
import { execFile } from '../../src/replay/exec.ts';
import { harvestTasks } from '../../src/replay/harvest.ts';
import { detectIsolation } from '../../src/replay/isolation.ts';
import { ReplayConfigError, runReplay, schedule, validateReplay, type ReplayOptions } from '../../src/replay/replay.ts';
import { BUILTIN_RUNNERS } from '../../src/replay/runners/defs.ts';
import { parseSetups } from '../../src/replay/setups.ts';
import type { ReplayRun, ReplayTask } from '../../src/replay/types.ts';
import { fakeProvider, textResponse, toolCall, toolResponse } from '../helpers/fake-provider.ts';
import { FAKE_CLAUDE, day, fakeBin, landedScenario, tempDir, type Scenario } from '../helpers/replay-fixtures.ts';

const table = [
  { provider: 'anthropic', model: 'model-a', input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, source: 'user-override' },
] as PriceEntry[];
// Original task usage (fixtures): 20k in, 2k out, 100k cache read over 2 turns -> $0.04 expected per run.

interface World {
  s: Scenario;
  task: ReplayTask;
  parent: string;
  bin: string;
  opts(extra?: Partial<ReplayOptions>): ReplayOptions;
  saved: ReplayRun[];
  agentRuns: AgentRun[];
  cleanup(): void;
}

function world(): World {
  const s = landedScenario();
  const task = harvestTasks([s.stored], { now: new Date(day(60)) }).tasks[0]!;
  assert.equal(task.replayable, true);
  const parent = tempDir('ys-replay-');
  const bin = join(parent, 'bin');
  fakeBin(bin, 'claude', FAKE_CLAUDE);
  const saved: ReplayRun[] = [];
  const agentRuns: AgentRun[] = [];
  const iso = { ...detectIsolation(), bwrap: null, sandboxExec: null };
  return {
    s,
    task,
    parent,
    bin,
    saved,
    agentRuns,
    opts: (extra = {}) => ({
      tasks: [task],
      setups: parseSetups('claude-code:claude-opus-5-5,agent:anthropic:model-a', BUILTIN_PROVIDERS),
      runs: 2,
      budgetUsd: 10,
      timeBudgetMs: 600_000,
      perRunTimeMs: 60_000,
      perRunMaxUsd: 1,
      priceTable: [...table, { ...table[0]!, model: 'claude-opus-5-5' }],
      exec: execFile,
      isolation: iso,
      allowWeak: true,
      allowUnpriced: false,
      copyUserConfig: false,
      env: { PATH: `${bin}:${process.env['PATH']}`, ANTHROPIC_API_KEY: 'sk-ant-fake' },
      realHome: join(parent, 'realhome'),
      patchRoot: join(parent, 'ydir', 'replay'),
      runnerDefs: { ...BUILTIN_RUNNERS },
      adapterFor: () => neutralAdapter(),
      keyEnvNames: ['ANTHROPIC_API_KEY'],
      sandboxBaseDir: parent,
      batchId: 'batch-1',
      minRunMs: 1,
      saveRun: (r) => saved.push(r),
      saveAgentRun: (r) => agentRuns.push(r),
      ...extra,
    }),
    cleanup: () => {
      s.repo.cleanup();
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

/** Neutral agent script: edit the file, run a (sandboxed) bash command, finish. */
function neutralAdapter() {
  return fakeProvider([
    toolResponse([toolCall('c1', 'edit_file', { path: 'src/config.ts', old_string: 'export function oldThing() {', new_string: 'export function parseConfig(t: string) {\n  return t.split("\\n");\n}\nexport function oldThing() {' })]),
    toolResponse([toolCall('c2', 'bash', { command: 'echo built > build.log; git status --short | head -5' })]),
    textResponse('Added parseConfig.'),
  ]).adapter;
}

test('schedule interleaves runs so a budget cut leaves equal coverage', () => {
  const t = { id: 't1' } as ReplayTask;
  const u = { id: 't2' } as ReplayTask;
  const setups = parseSetups('claude-code:a,codex:b', BUILTIN_PROVIDERS);
  const cells = schedule([t, u], setups, 2).map((c) => `${c.runIndex}:${c.task.id}:${c.setup.id}`);
  assert.deepEqual(cells, [
    '1:t1:claude-code:a',
    '1:t1:codex:b',
    '1:t2:claude-code:a',
    '1:t2:codex:b',
    '2:t1:claude-code:a',
    '2:t1:codex:b',
    '2:t2:claude-code:a',
    '2:t2:codex:b',
  ]);
});

test('validateReplay refuses empty, unreplayable, unpriced-without-flag and bad run counts', () => {
  const w = world();
  try {
    const o = w.opts();
    assert.throws(() => validateReplay({ ...o, tasks: [] }), /No approved tasks/);
    assert.throws(() => validateReplay({ ...o, tasks: [{ ...w.task, replayable: false }] }), ReplayConfigError);
    assert.throws(() => validateReplay({ ...o, runs: 0 }), /--runs/);
    const unpriced = parseSetups('codex:mystery-model', BUILTIN_PROVIDERS);
    assert.throws(() => validateReplay({ ...o, setups: unpriced }), /--allow-unpriced/);
    assert.doesNotThrow(() => validateReplay({ ...o, setups: unpriced, allowUnpriced: true }));
    assert.doesNotThrow(() => validateReplay({ ...o, setups: parseSetups('agent:ollama:qwen', BUILTIN_PROVIDERS) }), 'local models need no price');
  } finally {
    w.cleanup();
  }
});

test('end to end: Claude Code (fake) + neutral agent, 2 runs each, patches kept, clones deleted, real repo untouched', async () => {
  const w = world();
  try {
    const before = w.s.repo.git('status', '--porcelain') + w.s.repo.git('for-each-ref');
    const sum = await runReplay(w.opts());
    assert.equal(sum.stopped, null);
    assert.equal(sum.planned, 4);
    assert.equal(sum.runs.length, 4);
    assert.deepEqual(
      sum.runs.map((r) => `${r.runIndex}:${r.setup.runner}:${r.status}`),
      ['1:claude-code:completed', '1:agent:completed', '2:claude-code:completed', '2:agent:completed'],
      JSON.stringify(sum.runs.map((r) => r.error)),
    );
    const cc = sum.runs[0]!;
    assert.equal(cc.costUsd, 0.37);
    assert.equal(cc.costSource, 'tool-reported');
    assert.deepEqual(cc.patch?.files, ['.probe.txt', 'src/config.ts']);
    assert.equal(cc.committed, false);
    assert.equal(cc.isolation, 'none');

    const ag = sum.runs[1]!;
    assert.equal(ag.costSource, 'price-table');
    assert.ok(ag.agentRunId);
    assert.deepEqual(ag.patch?.files, ['build.log', 'src/config.ts']);
    assert.match(readFileSync(ag.patch!.path!, 'utf8'), /\+export function parseConfig/);
    assert.equal(w.agentRuns.length, 2);
    assert.equal(w.agentRuns[0]!.limits.maxCostUsd, 1, 'per-run cap applied to the neutral agent');
    assert.equal(w.agentRuns[0]!.limits.wallTimeMs, 60_000);
    const iso = detectIsolation();
    if (iso.unshare) assert.equal(ag.isolation, 'unshare-net', 'neutral bash ran in a no-network namespace');

    assert.ok(Math.abs(sum.spentUsd - (0.37 * 2 + (ag.costUsd as number) * 2)) < 1e-9);
    assert.equal(w.saved.length, 4);
    assert.deepEqual(readdirSync(w.parent).filter((n) => n.startsWith('benchstick-replay-')), [], 'clones deleted');
    assert.equal(readdirSync(join(w.parent, 'ydir', 'replay', 'batch-1')).length, 4);
    assert.equal(w.s.repo.git('status', '--porcelain') + w.s.repo.git('for-each-ref'), before, 'real repository unchanged');
  } finally {
    w.cleanup();
  }
});

test('money budget: stops before a run whose expected cost no longer fits', async () => {
  const w = world();
  try {
    // Claude reports $0.37 per run; the price table expects ~$0.04, so the second run still fits $0.40...
    const setups = parseSetups('claude-code:claude-opus-5-5', BUILTIN_PROVIDERS);
    const sum = await runReplay(w.opts({ setups, runs: 3, budgetUsd: 0.4 }));
    assert.equal(sum.runs.length, 1, '...but after $0.37 only $0.03 is left');
    assert.equal(sum.stopped?.reason, 'money');
    assert.ok(sum.spentUsd <= 0.4 + 1e-9);
  } finally {
    w.cleanup();
  }
});

test('time budget: no run starts without time left; each run gets at most the time left', async () => {
  const w = world();
  try {
    let t = 0;
    const setups = parseSetups('claude-code:claude-opus-5-5', BUILTIN_PROVIDERS);
    fakeBin(w.bin, 'claude', 'case "$1" in --help|--version) exit 0;; esac; sleep 30');
    const sum = await runReplay(
      w.opts({
        setups,
        runs: 3,
        timeBudgetMs: 2_000,
        minRunMs: 1_000,
        now: () => {
          t += 400;
          return t;
        },
        perRunTimeMs: 60_000,
      }),
    );
    assert.ok(sum.runs.length >= 1 && sum.runs.length < 3);
    assert.equal(sum.runs[0]!.status, 'timeout');
    assert.equal(sum.stopped?.reason, 'time');
  } finally {
    w.cleanup();
  }
});

test('a tool that writes into the real repository is caught: batch stops loudly (weak sandbox)', async () => {
  const w = world();
  try {
    fakeBin(w.bin, 'claude', `echo escaped > ${join(w.s.repo.dir, 'ESCAPED.txt')}; echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01}'`);
    const setups = parseSetups('claude-code:claude-opus-5-5', BUILTIN_PROVIDERS);
    const sum = await runReplay(w.opts({ setups, runs: 3 }));
    assert.equal(sum.runs.length, 1);
    assert.equal(sum.stopped?.reason, 'real-repo-changed');
    assert.match(sum.stopped?.message ?? '', /changed during run/);
    assert.ok(w.saved.at(-1)!.warnings.some((x) => /changed during run/.test(x)));
  } finally {
    w.cleanup();
  }
});

test('setup command runs first; its files are not part of the patch; a failing one is a sandbox error', async () => {
  const w = world();
  try {
    const setups = parseSetups('claude-code:claude-opus-5-5', BUILTIN_PROVIDERS);
    const ok = await runReplay(w.opts({ setups, runs: 1, setupCommand: 'mkdir -p vendor && echo dep > vendor/dep.txt' }));
    assert.equal(ok.runs[0]!.status, 'completed', ok.runs[0]!.error ?? '');
    assert.deepEqual(ok.runs[0]!.patch?.files, ['.probe.txt', 'src/config.ts']);
    const bad = await runReplay(w.opts({ setups, runs: 1, setupCommand: 'exit 3', batchId: 'b2' }));
    assert.equal(bad.runs[0]!.status, 'sandbox_error');
    assert.match(bad.runs[0]!.error ?? '', /setup command failed/);
    assert.equal(existsSync(join(w.s.repo.dir, 'vendor')), false);
  } finally {
    w.cleanup();
  }
});
