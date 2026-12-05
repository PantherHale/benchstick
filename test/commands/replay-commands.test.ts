import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHarvestCommand } from '../../src/commands/harvest.ts';
import { runReplayCommand, runRunnersCommand, type ReplayIo } from '../../src/commands/replay.ts';
import { detectIsolation } from '../../src/replay/isolation.ts';
import { Store } from '../../src/store/db.ts';
import type { Session } from '../../src/types.ts';
import { FAKE_CLAUDE, FAKE_CODEX, day, fakeBin, landedScenario, tempDir, type Scenario } from '../helpers/replay-fixtures.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Fx {
  s: Scenario;
  ydir: string;
  db: string;
  bin: string;
  out: string[];
  err: string[];
  io(extra?: Partial<ReplayIo>): ReplayIo;
  cleanup(): void;
}

function fx(): Fx {
  const s = landedScenario();
  const ydir = tempDir('ys-ydir-');
  const db = join(ydir, 'benchstick.db');
  const t = s.stored.task;
  const session: Session = {
    id: t.sessionId,
    source: 'claude-code',
    filePath: '/logs/x.jsonl',
    projectPath: s.repo.dir,
    gitBranch: 'main',
    toolVersion: '2.1.0',
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    models: ['claude-sonnet-4-5'],
    events: t.events,
    warnings: [],
  };
  const store = new Store(db);
  store.saveSession(session, [s.stored]);
  store.close();
  writeFileSync(join(ydir, 'prices.json'), JSON.stringify([{ provider: 'openai', model: 'gpt-x', input: 2, output: 10, cachedInput: 0.2 }]));
  const bin = join(ydir, 'bin');
  fakeBin(bin, 'claude', FAKE_CLAUDE);
  fakeBin(bin, 'codex', FAKE_CODEX);
  const out: string[] = [];
  const err: string[] = [];
  return {
    s,
    ydir,
    db,
    bin,
    out,
    err,
    io: (extra = {}) => ({
      out: (x) => out.push(x),
      err: (x) => err.push(x),
      env: { PATH: `${bin}:${process.env['PATH']}`, OPENAI_API_KEY: 'sk-fake', ANTHROPIC_API_KEY: 'sk-ant-fake' },
      ydir,
      home: join(ydir, 'home'),
      isolation: { ...detectIsolation(), bwrap: null, sandboxExec: null },
      sandboxBaseDir: ydir,
      minRunMs: 1,
      skipOfflineGuard: true,
      ...extra,
    }),
    cleanup: () => {
      s.repo.cleanup();
      rmSync(ydir, { recursive: true, force: true });
    },
  };
}

const harvestIo = (f: Fx) => ({ out: (x: string) => f.out.push(x), err: (x: string) => f.err.push(x), now: () => new Date(day(60)) });

test('harvest lists replayable tasks; approval is explicit and only for replayable tasks', () => {
  const f = fx();
  try {
    assert.equal(runHarvestCommand(['harvest', '--db', f.db], harvestIo(f)), 0);
    const text = f.out.join('');
    assert.match(text, /Harvest: 1 replayable task\(s\), 0 not replayable/);
    assert.match(text, /request: add a config parser/);
    assert.match(text, new RegExp(`start ${f.s.baseSha.slice(0, 10)}  accepted ${f.s.aiSha.slice(0, 10)}`));
    assert.match(text, /benchstick harvest --approve/);
    const id = f.s.stored.task.id;
    let store = new Store(f.db);
    assert.equal(store.loadReplayTasks()[0]!.status, 'candidate');
    store.close();

    f.out.length = 0;
    assert.equal(runHarvestCommand(['harvest', '--db', f.db, '--approve', `${id},nope#0`], harvestIo(f)), 1);
    assert.match(f.out.join(''), /Approved 1 task/);
    assert.match(f.err.join(''), /Not approved .*nope#0/);
    // A re-harvest keeps the approval.
    runHarvestCommand(['harvest', '--db', f.db], harvestIo(f));
    store = new Store(f.db);
    assert.equal(store.loadReplayTasks('approved').length, 1);
    store.close();
    f.out.length = 0;
    runHarvestCommand(['harvest', 'list', '--db', f.db], harvestIo(f));
    assert.match(f.out.join(''), /\[approved\]/);
    runHarvestCommand(['harvest', '--db', f.db, '--reject', id], harvestIo(f));
    store = new Store(f.db);
    assert.equal(store.loadReplayTasks('rejected').length, 1);
    store.close();
    assert.equal(runHarvestCommand(['harvest', '--db', f.db, '--reset', id], harvestIo(f)), 0);
    assert.equal(runHarvestCommand(['harvest', '--db', f.db, '--approve-all'], harvestIo(f)), 0);
    assert.equal(runHarvestCommand(['harvest', 'bogus', '--db', f.db], harvestIo(f)), 1);
  } finally {
    f.cleanup();
  }
});

test('store: an approval is dropped when a re-harvest finds the task no longer replayable', () => {
  const f = fx();
  try {
    const store = new Store(f.db);
    runHarvestCommand(['harvest', '--db', f.db, '--approve-all'], harvestIo(f));
    runHarvestCommand(['harvest', '--db', f.db], harvestIo(f));
    runHarvestCommand(['harvest', '--db', f.db, '--approve-all'], harvestIo(f));
    assert.equal(store.loadReplayTasks('approved').length, 1);
    const t = store.loadReplayTasks()[0]!.task;
    store.saveReplayTasks([{ ...t, replayable: false }]);
    assert.equal(store.loadReplayTasks()[0]!.status, 'candidate');
    assert.deepEqual(store.setReplayTaskStatus([t.id], 'approved').refused, [t.id]);
    store.close();
  } finally {
    f.cleanup();
  }
});

test('run --dry-run: estimate per setup, per company and total; nothing started', async () => {
  const f = fx();
  try {
    runHarvestCommand(['harvest', '--db', f.db, '--approve-all'], harvestIo(f));
    f.out.length = 0;
    const code = await runReplayCommand(['run', '--setups', 'claude-code:claude-opus-5-5,codex:gpt-x,agent:ollama:qwen3', '--budget', '5', '--dry-run'], f.io());
    assert.equal(code, 0);
    const text = f.out.join('');
    assert.match(text, /Dry run: 9 run\(s\), 3 per setup per task\. Nothing was started\./);
    assert.match(text, /Per company:\n\s+anthropic .*\n\s+local .* expected\s+\$0\.00/);
    assert.match(text, /openai/);
    assert.match(text, /Total \(priced setups\): expected \$\d+\.\d\d, high \$\d+\.\d\d/);
    assert.match(text, /Budget \$5\.00: fits/);
    assert.deepEqual(f.err, []);
    f.out.length = 0;
    await runReplayCommand(['run', '--setups', 'codex:gpt-x', '--dry-run', '--json', '--runs', '1'], f.io());
    const json = JSON.parse(f.out.join('')) as { total: { runs: number } };
    assert.equal(json.total.runs, 1);
  } finally {
    f.cleanup();
  }
});

test('run: argument checks before anything starts', async () => {
  const f = fx();
  try {
    await assert.rejects(runReplayCommand(['run', '--budget', '5'], f.io()), /--setups is required/);
    await assert.rejects(runReplayCommand(['run', '--setups', 'codex:gpt-x'], f.io()), /--budget USD is required/);
    await assert.rejects(runReplayCommand(['run', '--setups', 'codex:gpt-x', '--budget=-1'], f.io()), /--budget must be/);
    await assert.rejects(runReplayCommand(['run', '--setups', 'codex:gpt-x', '--budget', '5'], f.io()), /No approved tasks/);
    runHarvestCommand(['harvest', '--db', f.db, '--approve-all'], harvestIo(f));
    await assert.rejects(runReplayCommand(['run', '--setups', 'codex:gpt-x', '--budget', '5', '--tasks', 'other#1'], f.io()), /Not approved/);
    await assert.rejects(
      runReplayCommand(['run', '--setups', 'codex:gpt-x', '--budget', '5'], f.io({ isolation: { platform: 'linux', bwrap: null, sandboxExec: null, unshare: null } })),
      /install bubblewrap/,
    );
    await assert.rejects(runReplayCommand(['run', '--setups', 'codex:unpriced-model', '--budget', '5'], f.io()), /--allow-unpriced/);
  } finally {
    f.cleanup();
  }
});

test('run: real batch with fake Claude Code and Codex binaries; runs stored; real repo untouched', async () => {
  const f = fx();
  try {
    runHarvestCommand(['harvest', '--db', f.db, '--approve-all'], harvestIo(f));
    f.out.length = 0;
    const before = f.s.repo.git('status', '--porcelain') + f.s.repo.git('for-each-ref');
    const code = await runReplayCommand(
      ['run', '--setups', 'claude-code:claude-opus-5-5,codex:gpt-x', '--budget', '5', '--runs', '1', '--allow-weak-sandbox', '--no-user-config'],
      f.io(),
    );
    assert.equal(code, 0, f.err.join(''));
    assert.match(f.out.join(''), /2 of 2 run\(s\) done \(2 completed\)/);
    assert.match(f.err.join(''), /Starting .* x claude-code:claude-opus-5-5 \(run 1\/1\)/);
    const store = new Store(f.db);
    const runs = store.loadReplayRuns();
    store.close();
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map((r) => r.setup.id).sort(), ['claude-code:claude-opus-5-5', 'codex:gpt-x']);
    assert.ok(runs.every((r) => r.patch && r.patch.files.includes('src/config.ts')));
    assert.equal(f.s.repo.git('status', '--porcelain') + f.s.repo.git('for-each-ref'), before);
  } finally {
    f.cleanup();
  }
});

test('runners: installed / version / key / flags the help text does not mention', async () => {
  const f = fx();
  try {
    fakeBin(f.bin, 'codex', 'if [ "$1" = "--version" ]; then echo "codex 1.0"; else echo "codex exec --json --model"; fi');
    await runRunnersCommand(['runners'], f.io({ env: { PATH: f.bin, ANTHROPIC_API_KEY: 'x' } }));
    const text = f.out.join('');
    assert.match(text, /claude-code\s+installed \(9\.9\.9 \(Claude Code\)\)\s+key set/);
    assert.match(text, /codex\s+installed \(codex 1\.0\)\s+key NOT set \(OPENAI_API_KEY or CODEX_API_KEY\)/);
    assert.match(text, /flags its --help does not mention: --sandbox --cd --skip-git-repo-check/);
    assert.match(text, /gemini-cli\s+not found/);
    assert.match(text, /OS sandbox:/);
    assert.match(text, /not verified/);
  } finally {
    f.cleanup();
  }
});

test('CLI: harvest and run --dry-run work with the process-wide offline guard on (child process)', () => {
  const f = fx();
  try {
    const env = { ...process.env, BENCHSTICK_HOME: f.ydir, HTTPS_PROXY: '', https_proxy: '' };
    const run = (args: string[]): string => execFileSync(process.execPath, [join(ROOT, 'src', 'cli.ts'), ...args], { env, encoding: 'utf8', cwd: f.ydir });
    assert.match(run(['harvest', '--approve-all']), /Approved|No replayable/);
    const h = run(['harvest', 'list']);
    assert.match(h, /\[approved\]/);
    const d = run(['run', '--setups', 'claude-code:claude-opus-5-5,codex:gpt-x', '--budget', '3', '--dry-run']);
    assert.match(d, /Dry run: 6 run\(s\)/);
    assert.match(d, /Per company:/);
    mkdirSync(join(f.ydir, 'x'), { recursive: true });
  } finally {
    f.cleanup();
  }
});
