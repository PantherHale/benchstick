/**
 * The agent's `bash` tool runner.
 *
 * !!! `benchstick agent run` (P2): bash is NOT SANDBOXED. !!!
 * (P3 replay passes `wrap` to run every command inside an OS sandbox with no
 * network; see src/replay/isolation.ts.)
 * Commands run as the user running Benchstick, with that user's file system
 * permissions and network access, with the workspace as working directory.
 * Nothing stops a command from `cd ..` or touching files outside the
 * workspace; the workspace boundary is enforced only for read_file /
 * edit_file / search. Sandboxing (containers / OS sandbox, no network) is
 * planned for P3. Only run the agent on repositories and tasks you trust.
 *
 * What this module does guarantee:
 * - The environment is scrubbed (`scrubEnv`): provider API keys and anything
 *   that looks like a token/secret/password are removed, so the model cannot
 *   read them with `env` or `echo $X`.
 * - The command runs in its own process group (detached); on timeout or abort
 *   the WHOLE group gets SIGTERM, then SIGKILL after a grace period, so child
 *   processes do not survive. Background processes still in the group when
 *   the command finishes are killed too (no leaked dev servers between turns).
 *   A process that escapes the group (setsid / nohup + setsid) is not tracked.
 * - Output (stdout + stderr interleaved as received) is captured with a cap:
 *   the first and last halves are kept, the middle is dropped with a marker.
 *
 * This is the ONLY agent file allowed to import node:child_process.
 */
import { spawn } from 'node:child_process';

export interface RunBashOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputChars: number;
  /** Full environment for the child (pass it through scrubEnv first). */
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Time between SIGTERM and SIGKILL. Default 2000 ms. */
  killGraceMs?: number;
  /**
   * P3 replay: wrap the command in an OS sandbox (bubblewrap, sandbox-exec,
   * unshare). Returns the program and arguments to spawn instead of
   * `bash -c command`. Default: no wrapper.
   */
  wrap?: BashWrapper;
}

/** Turns a bash command into the argv that runs it inside a sandbox. */
export type BashWrapper = (command: string) => { file: string; args: string[] };

export interface BashResult {
  /** Exit code, or null when killed by a signal / failed to start. */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  output: string;
}

const SECRET_NAME_RE = /(_API_KEY|_TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

/**
 * Copy of `env` without secrets: every variable whose name matches
 * /(_API_KEY|_TOKEN|SECRET|PASSWORD|CREDENTIAL)/i, plus every name listed in
 * `extraNames` (e.g. the provider's apiKeyEnv), is removed.
 */
export function scrubEnv(
  env: Readonly<Record<string, string | undefined>>,
  extraNames: ReadonlyArray<string | null | undefined> = [],
): Record<string, string> {
  const extra = new Set(extraNames.filter((n): n is string => typeof n === 'string' && n.length > 0));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (extra.has(k) || SECRET_NAME_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Keeps the first and last halves of a stream (maxChars in total) without unbounded memory. */
export class CappedOutput {
  private head = '';
  private tail = '';
  private total = 0;
  private readonly max: number;
  private readonly headMax: number;
  private readonly tailMax: number;
  constructor(max: number) {
    this.max = Math.max(0, Math.floor(max));
    this.headMax = Math.floor(this.max / 2);
    this.tailMax = this.max - this.headMax;
  }
  push(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < this.headMax) {
      const room = this.headMax - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (chunk.length === 0) return;
    this.tail += chunk;
    if (this.tail.length > 2 * this.tailMax + 4096) this.tail = this.tail.slice(-this.tailMax);
  }
  toString(): string {
    if (this.total <= this.max) return this.head + this.tail;
    const tailPart = this.tailMax > 0 ? this.tail.slice(-this.tailMax) : '';
    const dropped = this.total - this.head.length - tailPart.length;
    return `${this.head}\n[truncated ${dropped} chars]\n${tailPart}`;
  }
}

function killGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, sig);
  } catch {
    // Group already gone.
  }
}

/** Run `bash -c command` in its own process group. Never throws. */
export function runBash(command: string, o: RunBashOptions): Promise<BashResult> {
  return new Promise((resolve) => {
    const out = new CappedOutput(o.maxOutputChars);
    const grace = o.killGraceMs ?? 2000;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    let child;
    try {
      const argv = o.wrap ? o.wrap(command) : { file: 'bash', args: ['-c', command] };
      child = spawn(argv.file, argv.args, {
        cwd: o.cwd,
        env: o.env as NodeJS.ProcessEnv,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ exitCode: null, signal: null, timedOut: false, aborted: false, output: `failed to start bash: ${(err as Error).message}` });
      return;
    }
    const pid = child.pid;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      o.signal?.removeEventListener('abort', onAbort);
      // Leftover background processes of this command die with it.
      killGroup(pid, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ exitCode, signal: exitSignal, timedOut, aborted, output: out.toString() });
    };

    const terminate = (): void => {
      killGroup(pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(pid, 'SIGKILL'), grace);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, o.timeoutMs));

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    if (o.signal) {
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => out.push(d));
    child.stderr?.on('data', (d: string) => out.push(d));

    child.on('error', (err) => {
      out.push(`failed to run bash: ${err.message}`);
      finish();
    });
    child.on('exit', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      // Give the pipes a moment to drain; a background process holding them
      // open must not hang the agent.
      closeTimer = setTimeout(finish, 200);
    });
    child.on('close', () => finish());
  });
}
