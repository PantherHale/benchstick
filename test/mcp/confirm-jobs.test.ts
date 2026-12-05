import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, ConfirmTokens, TOKEN_TTL_MS } from '../../src/mcp/confirm.ts';
import { createJobDir, jobFiles, jobStatus, loadJob, newJobId, pidAlive, runningJobs, saveJob, type JobRecord } from '../../src/mcp/jobs.ts';

test('canonical JSON sorts keys at every depth and drops undefined', () => {
  assert.equal(canonical({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } }), '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  assert.equal(canonical({ x: 1, y: undefined }), canonical({ x: 1 }));
});

test('tokens: bound to tool + exact arguments + binding; expire; survive key order; die with the secret', () => {
  let now = 1_000_000;
  const t = new ConfirmTokens({ secret: Buffer.alloc(32, 7), now: () => now });
  const args = { setups: ['a', 'b'], budget_usd: 5 };
  const tok = t.issue('benchstick_replay', args);
  assert.equal(t.verify('benchstick_replay', { budget_usd: 5, setups: ['a', 'b'] }, tok), '');
  assert.throws(() => t.verify('benchstick_replay', { ...args, budget_usd: 9 }, tok), /does not match these arguments/);
  assert.throws(() => t.verify('benchstick_replay', { ...args, setups: ['a'] }, tok), /does not match/);
  assert.throws(() => t.verify('benchstick_apply', args, tok), /does not match/);
  assert.throws(() => t.verify('benchstick_replay', args, 'nonsense'), /malformed/);
  assert.throws(() => t.verify('benchstick_replay', args, 'zz!.x.y'), /malformed|does not match/);
  const other = new ConfirmTokens({ secret: Buffer.alloc(32, 8), now: () => now });
  assert.throws(() => other.verify('benchstick_replay', args, tok), /does not match/);

  const bound = t.issue('benchstick_apply', { project: 'x' }, 'abc123');
  assert.equal(t.verify('benchstick_apply', { project: 'x' }, bound), 'abc123');
  const [e, , mac] = bound.split('.');
  assert.throws(() => t.verify('benchstick_apply', { project: 'x' }, `${e}.ffff.${mac}`), /does not match/, 'binding cannot be swapped');
  now += TOKEN_TTL_MS + 1;
  assert.throws(() => t.verify('benchstick_replay', args, tok), /expired/);
});

test('jobs: running, finished (summary written), failed (process gone without summary); ids are safe', () => {
  const home = mkdtempSync(join(tmpdir(), 'ys-jobs-'));
  try {
    const id = newJobId(new Date('2026-12-02T12:00:00Z'), () => 0.5);
    assert.match(id, /^replay-2026-12-02T12-00-00-000Z-[0-9a-f]{4}$/);
    const f = createJobDir(home, id);
    const job: JobRecord = { id, kind: 'replay', startedAt: '2026-12-02T12:00:00Z', pid: 4242, args: ['run'], budgetUsd: 5 };
    saveJob(home, job);
    assert.deepEqual(loadJob(home, id), job);
    assert.equal(loadJob(home, '../etc'), null);
    assert.equal(jobStatus(home, 'missing'), null);

    assert.equal(jobStatus(home, id, () => true)!.state, 'running');
    assert.deepEqual(runningJobs(home, () => true).map((j) => j.id), [id]);
    assert.equal(jobStatus(home, id, () => false)!.state, 'failed');
    writeFileSync(f.stderr, 'line 1\nline 2\n');
    assert.deepEqual(jobStatus(home, id, () => false)!.logTail, ['line 1', 'line 2']);
    writeFileSync(f.stdout, JSON.stringify({ batchId: 'b1', runs: [], planned: 3, spentUsd: 1.2, stopped: null }));
    const s = jobStatus(home, id, () => true)!;
    assert.equal(s.state, 'finished');
    assert.deepEqual((s.summary as { batchId: string }).batchId, 'b1');
    assert.deepEqual(runningJobs(home, () => true), []);
    assert.equal(jobFiles(home, id).meta, join(home, 'mcp-jobs', id, 'job.json'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('pidAlive: this process is alive; an absurd pid is not', () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(2 ** 22 + 12345), false);
});
