import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfirmTokens } from '../../src/mcp/confirm.ts';
import { jobFiles } from '../../src/mcp/jobs.ts';
import type { ElicitResult, ToolContext, ToolHandler, ToolResult } from '../../src/mcp/protocol.ts';
import type { CliResult } from '../../src/mcp/spawn.ts';
import { DEFAULT_MAX_BUDGET_USD, SERVER_INSTRUCTIONS, benchstickTools } from '../../src/mcp/tools.ts';

type Reply = Partial<CliResult> | ((args: readonly string[]) => Partial<CliResult>);

function setup(replies: Record<string, Reply> = {}, opts: { alive?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ys-mcp-tools-'));
  const calls: string[][] = [];
  const started: Array<{ args: readonly string[]; files: { stdout: string; stderr: string } }> = [];
  let exitCb: ((c: number | null) => void) | null = null;
  const tools = benchstickTools({
    runCli: async (args) => {
      calls.push([...args]);
      const key = Object.keys(replies)
        .sort((a, b) => b.length - a.length)
        .find((k) => args.join(' ').startsWith(k));
      const r = key ? replies[key]! : {};
      const v = typeof r === 'function' ? r(args) : r;
      return { code: 0, stdout: '', stderr: '', timedOut: false, ...v };
    },
    startJob: (args, files) => {
      started.push({ args, files });
      return { pid: 99999, onExit: (cb) => (exitCb = cb) };
    },
    tokens: new ConfirmTokens({ secret: Buffer.alloc(32, 1) }),
    home,
    maxBudgetUsd: DEFAULT_MAX_BUDGET_USD,
    dbArgs: ['--db=/tmp/x.db'],
    now: () => new Date('2026-12-02T12:00:00Z'),
    isAlive: () => opts.alive ?? true,
  });
  const byName = new Map(tools.map((t) => [t.definition.name, t] as [string, ToolHandler]));
  const ctx = (elicit: ToolContext['elicit'] = null): ToolContext => ({ signal: new AbortController().signal, elicit });
  const call = (name: string, args: Record<string, unknown>, c = ctx()): Promise<ToolResult> => byName.get(name)!.call(args, c);
  return { home, calls, started, call, ctx, tools, exit: (c: number | null) => exitCb?.(c), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const text = (r: ToolResult): string => r.content.map((c) => c.text).join('');

const DIGEST = {
  filter: {},
  tasks: 25,
  projects: [{ name: 'acme', path: '/p/acme', tasks: 25 }],
  taskTypes: { bugfix: 25 },
  setups: [
    {
      setup: 'claude-code + claude-opus-5-5',
      tasks: 25,
      enoughData: true,
      correctionRate: { value: 0.2, low: 0.08, high: 0.4, n: 25 },
      interruptRate: null,
      ruleViolationRate: null,
      survival7: null,
      survival30: { value: 0.8, low: 0.7, high: 0.9, n: 12 },
      medianCostUsd: { value: 0.42, low: 0.3, high: 0.5, n: 25 },
      medianDurationMs: null,
    },
  ],
  findings: [],
  stratifiedFindings: [],
  caveat: 'Observational.',
};

test('five tools, each with a schema, annotations that tell clients which ones act; instructions demand a preview', () => {
  const s = setup();
  try {
    assert.deepEqual(s.tools.map((t) => t.definition.name), ['benchstick_scan', 'benchstick_compare', 'benchstick_recommend', 'benchstick_replay', 'benchstick_apply']);
    const a = Object.fromEntries(s.tools.map((t) => [t.definition.name, t.definition.annotations]));
    assert.equal(a['benchstick_compare']!.readOnlyHint, true);
    assert.equal(a['benchstick_recommend']!.readOnlyHint, true);
    assert.equal(a['benchstick_scan']!.openWorldHint, false);
    assert.equal(a['benchstick_replay']!.destructiveHint, true);
    assert.equal(a['benchstick_replay']!.openWorldHint, true);
    assert.equal(a['benchstick_apply']!.destructiveHint, true);
    for (const t of s.tools) {
      assert.equal(t.definition.inputSchema['type'], 'object');
      assert.equal(t.definition.inputSchema['additionalProperties'], false);
    }
    const replay = s.tools[3]!.definition;
    assert.deepEqual(((replay.inputSchema['properties'] as Record<string, Record<string, unknown>>)['budget_usd'])!['maximum'], DEFAULT_MAX_BUDGET_USD);
    assert.match(replay.description, /SPENDS MONEY/);
    assert.match(SERVER_INSTRUCTIONS, /explicit yes/);
    assert.doesNotMatch(SERVER_INSTRUCTIONS + s.tools.map((t) => t.definition.description).join(' '), /allow.weak.sandbox|allow.unpriced/);
  } finally {
    s.cleanup();
  }
});

test('scan: runs `scan --json` with --name=value flags and the server db, and formats the digest with intervals and the caveat', async () => {
  const s = setup({
    scan: {
      stdout: JSON.stringify({
        result: { scannedFiles: 3, sessions: 2, tasks: 25, reportPath: '/h/report.html', warnings: [], unpricedModels: ['m-x'], survival: { measured: 4, skipped: false } },
        digest: DIGEST,
      }),
    },
  });
  try {
    const r = await s.call('benchstick_scan', { logs_dir: '-weird dir', skip_survival: true });
    assert.deepEqual(s.calls[0], ['scan', '--json', '--logs=-weird dir', '--skip-survival', '--db=/tmp/x.db']);
    const t = text(r);
    assert.match(t, /Scanned 3 log file\(s\): 2 session\(s\), 25 task\(s\)\. Report: \/h\/report\.html/);
    assert.match(t, /Unpriced models \(no cost shown\): m-x/);
    assert.match(t, /Code survival: 4 task\(s\) checked/);
    assert.match(t, /corrections 20% \(8%–40%\)/);
    assert.match(t, /30-day survival 80% \(70%–90%\)/);
    assert.match(t, /Note: Observational\./);
    assert.equal((r.structuredContent!['digest'] as { tasks: number }).tasks, 25);
  } finally {
    s.cleanup();
  }
});

test('argument validation: unknown keys, wrong types and control characters are tool errors the model can fix', async () => {
  const s = setup();
  try {
    await assert.rejects(s.call('benchstick_scan', { logs: '/x' }), /Unknown argument\(s\): logs/);
    await assert.rejects(s.call('benchstick_scan', { skip_survival: 'yes' }), /true or false/);
    await assert.rejects(s.call('benchstick_compare', { project: 'a\nb' }), /control characters/);
    await assert.rejects(s.call('benchstick_compare', { level: 'company' }), /one of: setup, model/);
    await assert.rejects(s.call('benchstick_compare', { setups: [1] }), /list of strings/);
    await assert.rejects(s.call('benchstick_replay', { setups: ['a'], budget_usd: 1, allow_weak_sandbox: true }), /Unknown argument/);
    assert.equal(s.calls.length, 0);
  } finally {
    s.cleanup();
  }
});

test('compare / recommend: pass filters through; recommend without graded runs explains the steps and shows the log view', async () => {
  const s = setup({ compare: { stdout: 'From your logs (observational):\n...\n' }, recommend: { stdout: 'No graded replay runs yet. Run ...\n' } });
  try {
    const c = await s.call('benchstick_compare', { project: 'acme', task_type: 'ui', setups: ['opus', 'codex'], level: 'setup' });
    assert.deepEqual(s.calls[0], ['compare', '--project=acme', '--type=ui', '--setups=opus,codex', '--level=setup', '--db=/tmp/x.db']);
    assert.match(text(c), /observational/);
    const r = await s.call('benchstick_recommend', { project: 'acme' });
    assert.deepEqual(s.calls.slice(1), [
      ['recommend', '--project=acme', '--db=/tmp/x.db'],
      ['compare', '--project=acme', '--db=/tmp/x.db'],
    ]);
    assert.match(text(r), /No recommendation yet: a recommendation needs controlled data/);
    assert.match(text(r), /from your logs only/);
  } finally {
    s.cleanup();
  }
});

test('a failing child becomes an isError result with the CLI message, not a crash', async () => {
  const s = setup({ compare: { code: 1, stderr: 'Unknown task type "x". Known: ui, ...\n' }, scan: { code: null, timedOut: true } });
  try {
    const r = await s.call('benchstick_compare', { task_type: 'x' });
    assert.equal(r.isError, true);
    assert.match(text(r), /Compare failed: Unknown task type "x"/);
    const t = await s.call('benchstick_scan', {});
    assert.match(text(t), /took too long/);
  } finally {
    s.cleanup();
  }
});

const ESTIMATE = { total: { runs: 6, expected: 1.5, high: 3, unpricedSetups: [] } };

test('replay: budget is required and capped; the first call only estimates (dry run) and returns a token', async () => {
  const s = setup({ 'run --dry-run --json': { stdout: JSON.stringify(ESTIMATE) }, 'run --dry-run': { stdout: 'Dry run: 6 run(s)...\nBudget $5.00: fits even at the high estimate.\n' } });
  try {
    await assert.rejects(s.call('benchstick_replay', { setups: ['claude-code:opus'] }), /budget_usd is required/);
    await assert.rejects(s.call('benchstick_replay', { setups: ['claude-code:opus'], budget_usd: 0 }), /budget_usd is required/);
    await assert.rejects(s.call('benchstick_replay', { setups: ['claude-code:opus'], budget_usd: 50 }), /above this server's limit of \$10/);
    await assert.rejects(s.call('benchstick_replay', { budget_usd: 5 }), /setups is required/);
    await assert.rejects(s.call('benchstick_replay', { setups: ['a'], budget_usd: 5, runs: 11 }), /10 or fewer/);
    assert.equal(s.calls.length, 0);

    const r = await s.call('benchstick_replay', { setups: ['claude-code:opus', 'codex:gpt'], budget_usd: 5, runs: 1 });
    assert.deepEqual(s.calls[0], ['run', '--dry-run', '--setups=claude-code:opus,codex:gpt', '--budget=5', '--runs=1', '--db=/tmp/x.db']);
    assert.ok(s.calls.every((c) => c.includes('--dry-run')), 'preview never runs a real replay');
    assert.equal(s.started.length, 0);
    const t = text(r);
    assert.match(t, /NOTHING HAS RUN/);
    assert.match(t, /Only if they explicitly approve/);
    assert.equal(typeof r.structuredContent!['confirm_token'], 'string');
    assert.deepEqual(r.structuredContent!['estimate'], ESTIMATE.total);
  } finally {
    s.cleanup();
  }
});

test('replay: the token only works for the same arguments; confirming starts ONE background job with the hard cap', async () => {
  const s = setup({ 'run --dry-run --json': { stdout: JSON.stringify(ESTIMATE) }, 'run --dry-run': { stdout: 'Dry run\n' } });
  try {
    const args = { setups: ['claude-code:opus'], budget_usd: 5 };
    const tok = (await s.call('benchstick_replay', args)).structuredContent!['confirm_token'] as string;
    await assert.rejects(s.call('benchstick_replay', { ...args, budget_usd: 9, confirm_token: tok }), /does not match these arguments/);
    await assert.rejects(s.call('benchstick_replay', { ...args, setups: ['claude-code:opus', 'codex:gpt'], confirm_token: tok }), /does not match/);
    assert.equal(s.started.length, 0);

    const r = await s.call('benchstick_replay', { ...args, confirm_token: tok });
    assert.equal(r.isError, undefined);
    assert.equal(s.started.length, 1);
    assert.deepEqual(s.started[0]!.args, ['run', '--json', '--setups=claude-code:opus', '--budget=5', '--db=/tmp/x.db']);
    const id = r.structuredContent!['job_id'] as string;
    const meta = JSON.parse(readFileSync(jobFiles(s.home, id).meta, 'utf8')) as { pid: number; budgetUsd: number };
    assert.equal(meta.pid, 99999);
    assert.equal(meta.budgetUsd, 5);

    // A second batch is refused while the first runs.
    const tok2 = (await s.call('benchstick_replay', args)).structuredContent!['confirm_token'] as string;
    await assert.rejects(s.call('benchstick_replay', { ...args, confirm_token: tok2 }), /already running/);

    // Status by job id; exit code recorded when the job ends.
    const st = await s.call('benchstick_replay', { job_id: id });
    assert.match(text(st), /running/);
    s.exit(0);
    assert.equal((JSON.parse(readFileSync(jobFiles(s.home, id).meta, 'utf8')) as { exitCode: number }).exitCode, 0);
    await assert.rejects(s.call('benchstick_replay', { job_id: id, budget_usd: 5 }), /job_id alone/);
    await assert.rejects(s.call('benchstick_replay', { job_id: 'nope' }), /No replay job/);
  } finally {
    s.cleanup();
  }
});

test('replay: when the client can ask the human (elicitation), a decline means nothing starts', async () => {
  const s = setup({ 'run --dry-run --json': { stdout: JSON.stringify(ESTIMATE) }, 'run --dry-run': { stdout: 'Dry run\n' } });
  try {
    const args = { setups: ['claude-code:opus'], budget_usd: 5 };
    const asked: string[] = [];
    const answer = (a: ElicitResult) => async (msg: string) => {
      asked.push(msg);
      return a;
    };
    for (const a of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { confirm: false } }] as ElicitResult[]) {
      const tok = (await s.call('benchstick_replay', args)).structuredContent!['confirm_token'] as string;
      const r = await s.call('benchstick_replay', { ...args, confirm_token: tok }, s.ctx(answer(a)));
      assert.equal(r.isError, true);
      assert.match(text(r), /nothing was done/);
    }
    assert.equal(s.started.length, 0);
    assert.match(asked[0]!, /spends up to \$5\.00/);
    const tok = (await s.call('benchstick_replay', args)).structuredContent!['confirm_token'] as string;
    await s.call('benchstick_replay', { ...args, confirm_token: tok }, s.ctx(answer({ action: 'accept', content: { confirm: true } })));
    assert.equal(s.started.length, 1);
  } finally {
    s.cleanup();
  }
});

test('replay status reports the finished summary and the next step', async () => {
  const s = setup({ 'run --dry-run --json': { stdout: JSON.stringify(ESTIMATE) }, 'run --dry-run': { stdout: 'Dry run\n' } }, { alive: false });
  try {
    const args = { setups: ['claude-code:opus'], budget_usd: 2 };
    const tok = (await s.call('benchstick_replay', args)).structuredContent!['confirm_token'] as string;
    const id = (await s.call('benchstick_replay', { ...args, confirm_token: tok })).structuredContent!['job_id'] as string;
    const f = jobFiles(s.home, id);
    (await import('node:fs')).writeFileSync(f.stdout, JSON.stringify({ batchId: 'b9', runs: [{}, {}], planned: 3, spentUsd: 1.5, stopped: { message: 'budget reached' } }));
    const t = text(await s.call('benchstick_replay', { job_id: id }));
    assert.match(t, /finished/);
    assert.match(t, /Batch b9: 2 of 3 run\(s\) done, spent \$1\.50/);
    assert.match(t, /Stopped early: budget reached/);
    assert.match(t, /benchstick grade/);
  } finally {
    s.cleanup();
  }
});

const PLAN = { planHash: 'a'.repeat(32), basis: ['acme: decided from all task types [real tool]'], skipped: [], changes: [{ path: '/p/acme/.claude/settings.local.json', tool: 'gemini-cli', setup: 's', model: 'm', diff: '--- a\n+++ b\n+  "model": "m"', unverified: true }] };

test('apply: preview shows the diff and binds the token to the plan hash; confirming passes --expect-plan', async () => {
  const s = setup({
    'apply --json --yes': (args) => ({ stdout: JSON.stringify({ planHash: PLAN.planHash, written: 1, backupId: 'B1', files: [PLAN.changes[0]!.path], args }) }),
    'apply --json': { stdout: JSON.stringify(PLAN) },
  });
  try {
    const p = await s.call('benchstick_apply', { project: 'acme', prefer: 'quality' });
    assert.deepEqual(s.calls[0], ['apply', '--json', '--project=acme', '--prefer=quality', '--db=/tmp/x.db']);
    const t = text(p);
    assert.match(t, /\+ {2}"model": "m"/);
    assert.match(t, /unverified/);
    assert.match(t, /NOTHING HAS BEEN WRITTEN/);
    const tok = p.structuredContent!['confirm_token'] as string;
    await assert.rejects(s.call('benchstick_apply', { project: 'other', prefer: 'quality', confirm_token: tok }), /does not match/);
    const r = await s.call('benchstick_apply', { project: 'acme', prefer: 'quality', confirm_token: tok });
    assert.deepEqual(s.calls[1], ['apply', '--json', '--yes', `--expect-plan=${PLAN.planHash}`, '--project=acme', '--prefer=quality', '--db=/tmp/x.db']);
    assert.match(text(r), /Wrote 1 file\(s\).*Backup B1.*benchstick apply --undo B1/s);
  } finally {
    s.cleanup();
  }
});

test('apply: a plan that changed since the preview writes nothing; no graded runs passes the message through', async () => {
  const s = setup({ 'apply --json --yes': { code: 3, stderr: 'The plan changed' }, 'apply --json': { stdout: JSON.stringify(PLAN) } });
  try {
    const tok = (await s.call('benchstick_apply', {})).structuredContent!['confirm_token'] as string;
    const r = await s.call('benchstick_apply', { confirm_token: tok });
    assert.equal(r.isError, true);
    assert.match(text(r), /plan changed since the preview/);
    const declined = await s.call('benchstick_apply', { confirm_token: tok }, s.ctx(async () => ({ action: 'decline' })));
    assert.match(text(declined), /declined; nothing was done/);
  } finally {
    s.cleanup();
  }
  const e = setup({ 'apply --json': { stdout: 'No graded replay runs yet. Run `benchstick harvest`...\n' } });
  try {
    const r = await e.call('benchstick_apply', {});
    assert.match(text(r), /No graded replay runs yet/);
    assert.equal(r.structuredContent, undefined, 'no token without a plan');
  } finally {
    e.cleanup();
  }
});
