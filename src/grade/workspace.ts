/**
 * The grading clone: one throwaway clone per task (P3's sandbox.ts, so the
 * same lock-down: no remote, commits refused, your repository only read and
 * fingerprinted before/after). Inside it the grader switches between states:
 *
 *   base      the starting commit (+ the result of your --setup-command)
 *   accepted  the commit you accepted
 *   run       base + the run's patch
 *
 * Switching uses `git read-tree -u --reset` + `git clean -ffdx`, keeping only
 * the ignored dependency folders listed in keepIgnored (node_modules, .venv
 * ...), so build output never leaks from one state into the next.
 *
 * Every command (your project's checks, test files, the dev server for
 * screenshots, and git itself) runs inside the OS sandbox with NO network.
 * The code being run includes AI-written code from the replay: it is
 * treated as untrusted. Only --setup-command gets network, as in replay.
 * Git's config in the clone is restored from a saved copy before each git
 * command, because the code under test could have planted a filter driver.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redactText } from '../privacy/redact.ts';
import type { Exec, ExecResult } from '../replay/exec.ts';
import { planIsolation, type IsolationPlan, type IsolationTools } from '../replay/isolation.ts';
import { cloneGit, createSandbox, destroySandbox, fingerprintRepo, markSetupDone, type Sandbox, type SandboxDeps } from '../replay/sandbox.ts';
import type { ReplayTask } from '../replay/types.ts';
import { parseTestCounts } from './test-output.ts';
import type { CheckResult, CheckSpec, CheckStatus } from './types.ts';

export interface WorkspaceDeps {
  exec: Exec;
  isolation: IsolationTools;
  allowWeak: boolean;
  env: Readonly<Record<string, string | undefined>>;
  realHome: string;
  sandboxBaseDir?: string;
  keepSandbox?: boolean;
}

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

const TAIL = 2000;

function isInside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r));
}

/** Folders under the hidden home that hold tools on PATH (~/.nvm, ~/.cargo, ~/.local ...), re-exposed read-only. */
export function exposeFromPath(pathVar: string | undefined, home: string): string[] {
  const out = new Set<string>();
  if (!home || home === '/') return [];
  for (const d of (pathVar ?? '').split(delimiter)) {
    if (!d || !isAbsolute(d) || !isInside(d, home) || resolve(d) === resolve(home)) continue;
    const first = relative(home, d).split(sep)[0];
    if (first && existsSync(join(home, first))) out.add(join(home, first));
  }
  return [...out].sort();
}

export function statusOf(r: ExecResult): CheckStatus {
  if (r.timedOut) return 'timeout';
  if (r.spawnError || r.exitCode === 126 || r.exitCode === 127) return 'error';
  return r.exitCode === 0 ? 'pass' : 'fail';
}

export class GradingWorkspace {
  readonly sb: Sandbox;
  readonly task: ReplayTask;
  private readonly deps: WorkspaceDeps;
  private readonly sdeps: SandboxDeps;
  private readonly keep: string[];
  private readonly fingerprint: string;
  private readonly expose: string[];
  /** Folder for screenshots etc. inside the sandbox's TMPDIR (writable from inside). */
  readonly scratch: string;

  private constructor(task: ReplayTask, sb: Sandbox, deps: WorkspaceDeps, sdeps: SandboxDeps, keep: string[], fingerprint: string) {
    this.task = task;
    this.sb = sb;
    this.deps = deps;
    this.sdeps = sdeps;
    this.keep = keep;
    this.fingerprint = fingerprint;
    this.expose = exposeFromPath(deps.env['PATH'], deps.realHome);
    this.scratch = join(sb.tmp, 'benchstick-grade');
    mkdirSync(this.scratch, { recursive: true });
  }

  /** Clone the task's repository at its starting commit and run the setup command (with network). */
  static async open(task: ReplayTask, o: { setupCommand: string | null; keepIgnored: string[]; setupTimeoutMs: number }, deps: WorkspaceDeps): Promise<GradingWorkspace> {
    if (!task.repoRoot || !task.baseSha) throw new WorkspaceError(`task ${task.id} has no repository or starting commit`);
    const sdeps: SandboxDeps = { exec: deps.exec, env: deps.env, ...(deps.sandboxBaseDir && { baseDir: deps.sandboxBaseDir }) };
    const sb = await createSandbox(task.repoRoot, task.baseSha, sdeps);
    try {
      const fp = await fingerprintRepo(task.repoRoot, sdeps, sb.home);
      const ws = new GradingWorkspace(task, sb, deps, sdeps, o.keepIgnored, fp);
      if (o.setupCommand) {
        const r = await ws.run(o.setupCommand, o.setupTimeoutMs, 'open');
        if (r.exitCode !== 0) throw new WorkspaceError(`setup command failed (exit ${r.exitCode ?? r.signal ?? r.spawnError}): ${redactText(r.stderr.slice(-500) || r.stdout.slice(-500))}`);
        await markSetupDone(sb, sdeps, ws.plan('none').wrap);
      }
      return ws;
    } catch (err) {
      if (!deps.keepSandbox) destroySandbox(sb);
      throw err;
    }
  }

  plan(network: 'none' | 'open'): IsolationPlan {
    return planIsolation(
      this.deps.isolation,
      {
        writable: [this.sb.work, this.sb.home, this.sb.tmp],
        hide: this.deps.realHome && this.deps.realHome !== '/' ? [this.deps.realHome] : [],
        expose: this.expose,
        network,
        cwd: this.sb.work,
      },
      { allowWeak: this.deps.allowWeak },
    );
  }

  private git(): (args: string[], what: string) => Promise<string> {
    return cloneGit(this.sb, this.sdeps, this.plan('none').wrap);
  }

  /** Run a shell command line in the clone, sandboxed. */
  async run(command: string, timeoutMs: number, network: 'none' | 'open' = 'none', args: string[] = []): Promise<ExecResult> {
    const w = this.plan(network).wrap('bash', ['-c', command, 'benchstick-grade', ...args]);
    return this.deps.exec(w.file, w.args, {
      cwd: this.sb.work,
      env: {
        PATH: this.deps.env['PATH'] ?? '/usr/bin:/bin',
        HOME: this.sb.home,
        TMPDIR: this.sb.tmp,
        LANG: 'C.UTF-8',
        CI: '1',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        npm_config_offline: network === 'none' ? 'true' : 'false',
      },
      timeoutMs,
      maxOutputChars: 400_000,
    });
  }

  async runCheck(spec: Pick<CheckSpec, 'name' | 'kind' | 'command'>, timeoutMs: number): Promise<CheckResult> {
    const r = await this.run(spec.command, timeoutMs);
    const out = `${r.stdout}\n${r.stderr}`;
    return {
      name: spec.name,
      kind: spec.kind,
      status: statusOf(r),
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      tests: parseTestCounts(out),
      outputTail: redactText((r.spawnError ?? out).trim().slice(-TAIL)),
    };
  }

  /** Switch the work tree to the starting state (after setup) or to the accepted commit. */
  async reset(to: 'base' | 'accepted'): Promise<void> {
    const target = to === 'base' ? this.sb.diffBase : this.task.acceptedSha;
    if (!target) throw new WorkspaceError(`task ${this.task.id} has no accepted commit`);
    const git = this.git();
    await git(['read-tree', '-u', '--reset', target], `switching to the ${to} state`);
    await git(['clean', '-ffdxq', ...this.keep.flatMap((k) => ['-e', k])], 'cleaning the clone');
  }

  /** base + patch. Returns null on success, or why it did not apply. */
  async applyPatch(patch: string): Promise<string | null> {
    await this.reset('base');
    if (patch.trim() === '') return null;
    const p = join(this.sb.tmp, 'run.patch');
    writeFileSync(p, patch);
    try {
      await this.git()(['apply', '--binary', '--whitespace=nowarn', p], 'applying the run\'s patch');
      return null;
    } catch (err) {
      return (err as Error).message.slice(0, 500);
    }
  }

  private safe(rel: string): string {
    if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || rel.startsWith('.git/') || rel === '.git') throw new WorkspaceError(`refusing path ${rel}`);
    const abs = resolve(this.sb.work, rel);
    if (!isInside(abs, this.sb.work)) throw new WorkspaceError(`refusing path ${rel}`);
    return abs;
  }

  writeFiles(files: ReadonlyArray<{ path: string; content: string }>): void {
    for (const f of files) {
      const abs = this.safe(f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content);
    }
  }

  readFile(rel: string): string | null {
    try {
      const abs = this.safe(rel);
      const buf = readFileSync(abs);
      return buf.length > 2_000_000 || buf.includes(0) ? null : buf.toString('utf8');
    } catch {
      return null;
    }
  }

  /** True when the user's real repository is unchanged since the clone was made. */
  async realRepoUnchanged(): Promise<boolean> {
    return (await fingerprintRepo(this.task.repoRoot as string, this.sdeps, this.sb.home)) === this.fingerprint;
  }

  close(): void {
    if (!this.deps.keepSandbox) destroySandbox(this.sb);
  }
}
