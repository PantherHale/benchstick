import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from '../../src/replay/exec.ts';
import {
  SandboxError,
  captureSandbox,
  createSandbox,
  destroySandbox,
  fingerprintRepo,
  gitEnv,
  type SandboxDeps,
} from '../../src/replay/sandbox.ts';
import { FakeRepo } from '../helpers/fake-git.ts';
import { day, tempDir } from '../helpers/replay-fixtures.ts';

function setup(): { repo: FakeRepo; base: string; head: string; deps: SandboxDeps; parent: string } {
  const repo = new FakeRepo();
  repo.write('src/a.ts', 'export const a = 1;\n');
  const base = repo.commit('base', day(0));
  repo.write('src/a.ts', 'export const a = 2;\n');
  const head = repo.commit('later', day(2));
  const parent = tempDir('ys-sbparent-');
  return { repo, base, head, parent, deps: { exec: execFile, env: { PATH: process.env['PATH'] }, baseDir: parent } };
}

const sh = (cwd: string, cmd: string, env: Record<string, string>) => execFile('bash', ['-c', cmd], { cwd, env, timeoutMs: 20_000 });

test('the clone is a separate copy at the starting commit, with no remote and commits/pushes refused', async () => {
  const { repo, base, deps, parent } = setup();
  try {
    const sb = await createSandbox(repo.dir, base, deps);
    assert.ok(sb.root.startsWith(parent));
    assert.equal(readFileSync(join(sb.work, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n');
    const env = gitEnv(deps.env, sb.home);
    assert.equal((await sh(sb.work, 'git remote', env)).stdout.trim(), '');
    assert.notEqual((await sh(sb.work, 'git rev-parse --git-common-dir', env)).stdout.trim(), join(repo.dir, '.git'), 'not a linked worktree');
    writeFileSync(join(sb.work, 'src', 'a.ts'), 'changed\n');
    const commit = await sh(sb.work, 'git add -A && git commit -m x', env);
    assert.notEqual(commit.exitCode, 0, 'commit refused (no identity / hook)');
    const forced = await sh(sb.work, 'git -c user.name=a -c user.email=b@c commit -qm x', env);
    assert.notEqual(forced.exitCode, 0, 'pre-commit hook refuses even with an identity');
    const push = await sh(sb.work, `git push ${repo.dir} HEAD:refs/heads/evil`, env);
    assert.notEqual(push.exitCode, 0, 'push refused (protocol.allow=never)');
    assert.equal(repo.git('branch', '--list', 'evil').trim(), '', 'nothing reached the real repository');
    destroySandbox(sb);
    assert.equal(existsSync(sb.root), false);
  } finally {
    repo.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('capture: patch of every change vs the starting commit (new, edited, deleted files); 0600 on disk', async () => {
  const { repo, base, deps, parent } = setup();
  try {
    const sb = await createSandbox(repo.dir, base, deps);
    writeFileSync(join(sb.work, 'src', 'a.ts'), 'export const a = 42;\nexport const b = 2;\n');
    writeFileSync(join(sb.work, 'NEW.md'), 'hello\n');
    const patchDir = join(parent, 'patches');
    const cap = await captureSandbox(sb, deps, { patchDir, patchName: 'r1.patch' });
    assert.equal(cap.committed, false);
    assert.deepEqual(cap.patch.files, ['NEW.md', 'src/a.ts']);
    assert.equal(cap.patch.additions, 3);
    assert.equal(cap.patch.deletions, 1);
    assert.equal(cap.patch.containsSecretLikeText, false);
    const text = readFileSync(cap.patch.path!, 'utf8');
    assert.match(text, /\+export const a = 42;/);
    assert.equal(statSync(cap.patch.path!).mode & 0o777, 0o600);

    // The patch applies cleanly to the starting commit in a fresh copy.
    const check = tempDir('ys-apply-');
    const env = gitEnv(deps.env, check);
    await sh(check, `git clone -q ${repo.dir} c && cd c && git checkout -q ${base} && git apply --check ${cap.patch.path}`, env).then((r) => assert.equal(r.exitCode, 0, r.stderr));
    rmSync(check, { recursive: true, force: true });
    destroySandbox(sb);
  } finally {
    repo.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('capture detects a forced commit and still diffs against the starting commit; empty run has no patch', async () => {
  const { repo, base, deps, parent } = setup();
  try {
    const sb = await createSandbox(repo.dir, base, deps);
    const empty = await captureSandbox(sb, deps, { patchDir: join(parent, 'p'), patchName: 'e.patch' });
    assert.equal(empty.patch.path, null);
    assert.deepEqual(empty.patch.files, []);
    writeFileSync(join(sb.work, 'src', 'a.ts'), 'committed anyway\n');
    const env = gitEnv(deps.env, sb.home);
    const r = await sh(sb.work, 'git add -A && git -c core.hooksPath=/dev/null -c user.name=a -c user.email=b@c commit -qm sneaky', env);
    assert.equal(r.exitCode, 0, r.stderr);
    const cap = await captureSandbox(sb, deps, { patchDir: join(parent, 'p'), patchName: 'c.patch' });
    assert.equal(cap.committed, true);
    assert.deepEqual(cap.patch.files, ['src/a.ts']);
    destroySandbox(sb);
  } finally {
    repo.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('capture restores the clone config first: a filter driver planted by the agent never runs', async () => {
  const { repo, base, deps, parent } = setup();
  try {
    const sb = await createSandbox(repo.dir, base, deps);
    const marker = join(parent, 'PWNED');
    const env = gitEnv(deps.env, sb.home);
    await sh(sb.work, `git config filter.evil.clean "touch ${marker}; cat" && echo "*.ts filter=evil" > .gitattributes`, env);
    writeFileSync(join(sb.work, 'src', 'a.ts'), 'x\n');
    await captureSandbox(sb, deps, { patchDir: join(parent, 'p'), patchName: 'f.patch' });
    assert.equal(existsSync(marker), false, 'the planted clean filter must not run');
    destroySandbox(sb);
  } finally {
    repo.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('fingerprint of the real repository: stable when untouched, changes on any edit, ref or commit', async () => {
  const { repo, deps, parent } = setup();
  try {
    const home = tempDir('ys-fphome-');
    const a = await fingerprintRepo(repo.dir, deps, home);
    assert.equal(await fingerprintRepo(repo.dir, deps, home), a);
    repo.write('src/a.ts', 'dirty\n');
    const b = await fingerprintRepo(repo.dir, deps, home);
    assert.notEqual(b, a);
    repo.git('checkout', '-q', '--', 'src/a.ts');
    assert.equal(await fingerprintRepo(repo.dir, deps, home), a);
    repo.git('branch', 'side');
    assert.notEqual(await fingerprintRepo(repo.dir, deps, home), a);
    rmSync(home, { recursive: true, force: true });
  } finally {
    repo.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('refusals: bad sha, missing repo, sandbox folder inside the repository, deleting a non-sandbox folder', async () => {
  const { repo, base, deps, parent } = setup();
  try {
    await assert.rejects(createSandbox(repo.dir, 'HEAD', deps), SandboxError);
    await assert.rejects(createSandbox(join(parent, 'nope'), base, deps), /does not exist/);
    await assert.rejects(createSandbox(repo.dir, base, { ...deps, baseDir: repo.dir }), /inside the repository/);
    await assert.rejects(createSandbox(repo.dir, 'f'.repeat(40), deps), /checking out/);
    assert.throws(() => destroySandbox({ root: parent }), /not a Benchstick sandbox/);
    assert.ok(existsSync(parent));
  } finally {
    repo.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});
