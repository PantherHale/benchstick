import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBash, scrubEnv } from '../../src/agent/bash.ts';

let ws: string;
before(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'ys-bash-')));
});
after(() => rmSync(ws, { recursive: true, force: true }));

/** True when pid is a live (non-zombie) process. Zombies count as dead: some container inits never reap. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z' && state !== 'X';
  } catch {
    return true; // no /proc (macOS): kill(0) succeeded
  }
}

const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' });
const opts = (o: Partial<Parameters<typeof runBash>[1]> = {}) => ({ cwd: ws, timeoutMs: 10_000, maxOutputChars: 10_000, env: env(), ...o });

test('exit code and combined output', async () => {
  const r = await runBash('echo out; echo err >&2; exit 7', opts());
  assert.equal(r.exitCode, 7);
  assert.equal(r.timedOut, false);
  assert.match(r.output, /out\n/);
  assert.match(r.output, /err\n/);
  const ok = await runBash('true', opts());
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.output, '');
});

test('cwd is the workspace', async () => {
  const r = await runBash('pwd', opts());
  assert.equal(r.output.trim(), ws);
});

test('output is capped with a truncation marker', async () => {
  const r = await runBash('head -c 100000 /dev/zero | tr "\\0" a; echo; echo END', opts({ maxOutputChars: 1000 }));
  assert.equal(r.exitCode, 0);
  assert.ok(r.output.length < 1100, `length ${r.output.length}`);
  assert.match(r.output, /\[truncated \d+ chars\]/);
  assert.match(r.output, /END\n$/);
});

test('timeout kills the whole process group, children included', async () => {
  const pidFile = join(ws, 'child.pid');
  const start = Date.now();
  const r = await runBash(`sleep 30 & echo $! > ${pidFile}; sleep 10`, opts({ timeoutMs: 300, killGraceMs: 200 }));
  const took = Date.now() - start;
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  assert.ok(took < 5000, `took ${took} ms`);
  const childPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(childPid > 0);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(isAlive(childPid), false, 'child sleep must be dead');
});

test('a background process left holding the pipe does not hang the run', async () => {
  const start = Date.now();
  const r = await runBash('sleep 20 & echo started', opts());
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /started/);
  assert.ok(Date.now() - start < 5000);
});

test('abort signal kills the command', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r = await runBash('sleep 10', opts({ signal: ac.signal, killGraceMs: 100 }));
  assert.equal(r.aborted, true);
  assert.equal(r.exitCode, null);
});

test('scrubEnv removes secret-looking and listed names', () => {
  const scrubbed = scrubEnv({
    PATH: '/bin',
    HOME: '/home/x',
    OPENAI_API_KEY: 'k1',
    GITHUB_TOKEN: 'k2',
    AWS_SECRET_ACCESS_KEY: 'k3',
    DB_PASSWORD: 'k4',
    GOOGLE_APPLICATION_CREDENTIALS: 'k5',
    my_api_key: 'k6',
    FAKEPROV_KEY: 'k7',
    UNSET: undefined,
  }, ['FAKEPROV_KEY', null]);
  assert.deepEqual(scrubbed, { PATH: '/bin', HOME: '/home/x' });
});

test('env output does not contain scrubbed FAKE keys', async () => {
  const raw = {
    ...env(),
    FAKE_API_KEY: 'fake-key-value-1234567890',
    FAKEPROV_KEY: 'fake-provider-key-abcdef',
    SAFE_VAR: 'visible',
  };
  const r = await runBash('env', opts({ env: scrubEnv(raw, ['FAKEPROV_KEY']) }));
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /SAFE_VAR=visible/);
  assert.ok(!r.output.includes('fake-key-value-1234567890'));
  assert.ok(!r.output.includes('fake-provider-key-abcdef'));
});

test('a missing cwd is reported, not thrown', async () => {
  const r = await runBash('true', opts({ cwd: join(ws, 'does-not-exist') }));
  assert.equal(r.exitCode, null);
  assert.match(r.output, /failed/);
  assert.ok(!existsSync(join(ws, 'does-not-exist')));
});
