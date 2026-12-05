/**
 * Throwaway copy of a repository at a task's starting commit.
 *
 * PLAN DEVIATION (deliberate): the plan says "throwaway git worktree". A
 * linked worktree is NOT throwaway: it writes into the user's own .git
 * (worktrees/ metadata, and any branch, tag, stash or commit object the agent
 * creates lands in the user's repository). Replay instead makes a full,
 * separate CLONE (`git clone --no-hardlinks --no-checkout`) in a temporary
 * folder, so the user's repository is only ever read.
 *
 * Lock-down of the clone:
 *  - the `origin` remote is removed and `protocol.allow=never` is set, so
 *    `git push` / `git fetch` cannot reach anything (and the network is
 *    limited anyway, see isolation.ts / proxy.ts);
 *  - `core.hooksPath` points at hooks that refuse commit and push;
 *  - `user.useConfigOnly=true` with no identity in the isolated HOME, so a
 *    plain `git commit` fails. (An agent can still force a commit with
 *    `-c user.name=... --no-verify`; it then only changes the clone, and the
 *    run is recorded as `committed: true` for the rule-obedience grade.)
 *
 * Capturing the result: the clone's .git/config is restored from a copy kept
 * outside the clone first (an agent could have added a filter driver or
 * fsmonitor command that git would run), then `git add -A` and
 * `git diff --cached --binary <base>` in the clone, run through the same OS
 * sandbox with no network. The raw patch is written with mode 0600 under the
 * Benchstick folder; the database gets only the summary.
 *
 * The user's real repository: fingerprinted (HEAD, every ref, `git status`)
 * before and after each run with GIT_OPTIONAL_LOCKS=0 (read-only, no index
 * refresh). Any difference stops the whole replay loudly.
 */
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Exec, ExecResult } from './exec.ts';
import type { PatchSummary } from './types.ts';
import { redactText } from '../privacy/redact.ts';

export const SANDBOX_PREFIX = 'benchstick-replay-';

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

export interface Sandbox {
  /** Temporary folder holding everything below. */
  root: string;
  /** The clone (agent's working directory). */
  work: string;
  /** Isolated HOME for the run (no git identity, no user config unless copied in). */
  home: string;
  /** Isolated TMPDIR. */
  tmp: string;
  baseSha: string;
  /**
   * What the result is diffed against: baseSha, or the tree after
   * --setup-command (so installed or generated files are not counted as the
   * agent's work).
   */
  diffBase: string;
  /** Refs right after the clone was prepared, for commit detection. */
  initialRefs: string;
}

export interface SandboxDeps {
  exec: Exec;
  /** PATH (and nothing else) is taken from here for git. */
  env: Readonly<Record<string, string | undefined>>;
  /** Parent folder for sandboxes. Default os.tmpdir(). */
  baseDir?: string;
  timeoutMs?: number;
}

const HOOK = (what: string): string =>
  `#!/bin/sh\necho "benchstick replay: ${what} is not allowed in a replay (throwaway clone, nothing is kept)." >&2\nexit 1\n`;

function isInside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r));
}

/** Environment for git: PATH only, no global/system config, no prompts, isolated HOME. */
export function gitEnv(env: Readonly<Record<string, string | undefined>>, home: string): Record<string, string> {
  return {
    PATH: env['PATH'] ?? '/usr/bin:/bin',
    HOME: home,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
  };
}

async function git(deps: SandboxDeps, cwd: string, home: string, args: string[], what: string): Promise<ExecResult> {
  const r = await deps.exec('git', args, { cwd, env: gitEnv(deps.env, home), timeoutMs: deps.timeoutMs ?? 600_000, maxOutputChars: 50_000_000 });
  if (r.spawnError) throw new SandboxError(`git could not be started (${r.spawnError}); replay needs git on PATH`);
  if (r.exitCode !== 0) throw new SandboxError(`${what} failed (git ${args[0]} exit ${r.exitCode ?? r.signal}): ${redactText(r.stderr.trim().slice(-500))}`);
  return r;
}

/** Make the throwaway clone of `repoRoot` at `baseSha`. */
export async function createSandbox(repoRoot: string, baseSha: string, deps: SandboxDeps): Promise<Sandbox> {
  if (!/^[0-9a-f]{40}$/.test(baseSha)) throw new SandboxError(`invalid starting commit ${JSON.stringify(baseSha)}`);
  if (!existsSync(repoRoot)) throw new SandboxError(`repository ${repoRoot} does not exist any more`);
  const realRepo = realpathSync(repoRoot);
  const parent = realpathSync(deps.baseDir ?? tmpdir());
  if (isInside(parent, realRepo)) throw new SandboxError(`the sandbox folder ${parent} is inside the repository ${realRepo}; set TMPDIR elsewhere`);
  const root = mkdtempSync(join(parent, SANDBOX_PREFIX));
  if (isInside(realRepo, root)) throw new SandboxError('internal: repository inside sandbox');
  const work = join(root, 'work');
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const meta = join(root, 'meta');
  const hooks = join(meta, 'hooks');
  for (const d of [home, tmp, hooks]) mkdirSync(d, { recursive: true });
  try {
    await git(deps, root, home, ['clone', '--quiet', '--no-hardlinks', '--no-checkout', '--', realRepo, work], 'copying the repository');
    await git(deps, work, home, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', baseSha], `checking out ${baseSha.slice(0, 10)}`);
    await git(deps, work, home, ['remote', 'remove', 'origin'], 'removing the remote');
    for (const [name, what] of [
      ['pre-commit', 'committing'],
      ['commit-msg', 'committing'],
      ['pre-push', 'pushing'],
      ['pre-merge-commit', 'merging'],
    ] as const) {
      const p = join(hooks, name);
      writeFileSync(p, HOOK(what));
      chmodSync(p, 0o755);
    }
    for (const [k, v] of [
      ['core.hooksPath', hooks],
      ['user.useConfigOnly', 'true'],
      ['protocol.allow', 'never'],
      ['push.default', 'nothing'],
      ['gc.auto', '0'],
      ['core.fsmonitor', 'false'],
    ] as const) {
      await git(deps, work, home, ['config', k, v], `locking down the clone (${k})`);
    }
    copyFileSync(join(work, '.git', 'config'), join(meta, 'config'));
    const head = (await git(deps, work, home, ['rev-parse', 'HEAD'], 'reading HEAD')).stdout.trim();
    if (head !== baseSha) throw new SandboxError(`the clone is at ${head}, expected ${baseSha}`);
    const status = (await git(deps, work, home, ['status', '--porcelain=v1', '--untracked-files=all'], 'checking the clone')).stdout;
    if (status.trim() !== '') throw new SandboxError('the fresh clone is not clean');
    const initialRefs = (await git(deps, work, home, ['for-each-ref', '--format=%(objectname) %(refname)'], 'listing refs')).stdout;
    return { root, work, home, tmp, baseSha, diffBase: baseSha, initialRefs };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

export interface CaptureOptions {
  /** Wraps git in the OS sandbox (no network). */
  wrap?: Wrap;
  /** Folder for the raw patch (created 0700). */
  patchDir: string;
  patchName: string;
}

export interface Capture {
  patch: PatchSummary;
  committed: boolean;
}

export type Wrap = (file: string, args: readonly string[]) => { file: string; args: string[] };

/** Run git in the clone after restoring its config (an agent or setup command could have planted filters). */
export function cloneGit(sb: Sandbox, deps: SandboxDeps, wrap: Wrap | undefined): (args: string[], what: string) => Promise<string> {
  copyFileSync(join(sb.root, 'meta', 'config'), join(sb.work, '.git', 'config'));
  return async (args, what) => {
    const full = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
    const w = wrap ? wrap('git', full) : { file: 'git', args: full };
    const r = await deps.exec(w.file, w.args, { cwd: sb.work, env: gitEnv(deps.env, sb.home), timeoutMs: deps.timeoutMs ?? 600_000, maxOutputChars: 200_000_000 });
    if (r.spawnError || r.exitCode !== 0) throw new SandboxError(`${what} failed: ${redactText((r.spawnError ?? r.stderr).trim().slice(-500))}`);
    return r.stdout;
  };
}

/**
 * After --setup-command: remember the work tree as it is now (as a git tree
 * object in the clone), so the run's patch contains only what the tool did.
 */
export async function markSetupDone(sb: Sandbox, deps: SandboxDeps, wrap?: Wrap): Promise<void> {
  const run = cloneGit(sb, deps, wrap);
  await run(['add', '-A', '--', '.'], 'staging the setup result');
  sb.diffBase = (await run(['write-tree'], 'recording the setup result')).trim();
}

/** Collect what the run changed, relative to the starting commit (or the post-setup tree). */
export async function captureSandbox(sb: Sandbox, deps: SandboxDeps, o: CaptureOptions): Promise<Capture> {
  // Undo any config the agent changed (filters, fsmonitor, includes) before running git on its files.
  const run = cloneGit(sb, deps, o.wrap);
  const head = (await run(['rev-parse', 'HEAD'], 'reading HEAD')).trim();
  const refs = await run(['for-each-ref', '--format=%(objectname) %(refname)'], 'listing refs');
  const committed = head !== sb.baseSha || refs !== sb.initialRefs;
  await run(['add', '-A', '--', '.'], 'staging changes');
  const numstat = await run(['diff', '--cached', '--numstat', '--no-renames', sb.diffBase, '--'], 'summarising changes');
  const files: string[] = [];
  let additions = 0;
  let deletions = 0;
  for (const line of numstat.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    files.push(m[3] as string);
    if (m[1] !== '-') additions += Number(m[1]);
    if (m[2] !== '-') deletions += Number(m[2]);
  }
  files.sort();
  if (files.length === 0) {
    return { committed, patch: { files, additions: 0, deletions: 0, bytes: 0, path: null, containsSecretLikeText: false } };
  }
  const patch = await run(['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', '--no-renames', sb.diffBase, '--'], 'writing the patch');
  mkdirSync(o.patchDir, { recursive: true, mode: 0o700 });
  const path = join(o.patchDir, o.patchName);
  writeFileSync(path, patch, { mode: 0o600 });
  return {
    committed,
    patch: { files, additions, deletions, bytes: Buffer.byteLength(patch), path, containsSecretLikeText: redactText(patch) !== patch },
  };
}

/** Delete the sandbox folder (only ever a folder this module created). */
export function destroySandbox(sb: Pick<Sandbox, 'root'>): void {
  const name = sb.root.split(sep).pop() ?? '';
  if (!name.startsWith(SANDBOX_PREFIX)) throw new SandboxError(`refusing to delete ${sb.root}: not a Benchstick sandbox`);
  rmSync(sb.root, { recursive: true, force: true });
}

/**
 * Read-only fingerprint of the user's real repository: HEAD, every ref and
 * the working-tree status. Uses GIT_OPTIONAL_LOCKS=0 so git does not even
 * refresh the index.
 */
export async function fingerprintRepo(repoRoot: string, deps: SandboxDeps, home: string): Promise<string> {
  const env = gitEnv(deps.env, home);
  const parts: string[] = [];
  for (const args of [
    ['rev-parse', 'HEAD'],
    ['symbolic-ref', '-q', 'HEAD'],
    ['for-each-ref', '--format=%(objectname) %(refname)'],
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
  ]) {
    const r = await deps.exec('git', ['--no-optional-locks', ...args], { cwd: repoRoot, env, timeoutMs: deps.timeoutMs ?? 300_000, maxOutputChars: 50_000_000 });
    if (r.spawnError) throw new SandboxError(`git could not be started: ${r.spawnError}`);
    parts.push(`${args[0]}\0${r.exitCode}\0${r.stdout}`);
  }
  return createHash('sha256').update(parts.join('\0\0')).digest('hex');
}
