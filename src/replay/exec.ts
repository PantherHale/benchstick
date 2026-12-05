/**
 * Subprocess runner for replay: git (on the throwaway clone), the OS sandbox
 * wrapper, and the coding tools under test. The ONLY replay file allowed to
 * import node:child_process (test/no-network.test.ts allowlists it; scan and
 * harvest cannot reach it, checked by the import-graph test).
 *
 * - argv only (no shell): spawn(file, args).
 * - Own process group; on timeout / abort the WHOLE group gets SIGTERM, then
 *   SIGKILL after a grace period. Leftover background processes in the group
 *   are killed when the command ends.
 * - stdout and stderr are captured separately with a cap (first and last
 *   halves kept).
 * - The caller passes the full environment; nothing is inherited implicitly.
 */
import { spawn } from 'node:child_process';

/** Keeps the first and last halves of a stream (max chars in total). */
class Capped {
  private head = '';
  private tail = '';
  private total = 0;
  private readonly half: number;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
    this.half = Math.floor(max / 2);
  }
  push(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (chunk === '') return;
    this.tail += chunk;
    const keep = this.max - this.half;
    if (this.tail.length > 2 * keep + 4096) this.tail = this.tail.slice(-keep);
  }
  toString(): string {
    if (this.total <= this.max) return this.head + this.tail;
    const t = this.tail.slice(-(this.max - this.half));
    return `${this.head}\n[truncated ${this.total - this.head.length - t.length} chars]\n${t}`;
  }
}

export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Per stream. Default 1,000,000 characters. */
  maxOutputChars?: number;
  stdin?: string;
  signal?: AbortSignal;
  killGraceMs?: number;
}

export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  /** Set when the program could not be started (ENOENT, EACCES). */
  spawnError: string | null;
  durationMs: number;
}

export type Exec = (file: string, args: readonly string[], o: ExecOptions) => Promise<ExecResult>;

function killGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, sig);
  } catch {
    // already gone
  }
}

/** Run a program. Never throws. */
export const execFile: Exec = (file, args, o) =>
  new Promise((resolve) => {
    const started = Date.now();
    const max = o.maxOutputChars ?? 1_000_000;
    const out = new Capped(max);
    const err = new Capped(max);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let spawnError: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    let child;
    try {
      child = spawn(file, [...args], {
        cwd: o.cwd,
        env: o.env,
        detached: true,
        windowsHide: true,
        stdio: [o.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ exitCode: null, signal: null, timedOut: false, aborted: false, stdout: '', stderr: '', spawnError: (e as Error).message, durationMs: 0 });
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
      killGroup(pid, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exitCode,
        signal: exitSignal,
        timedOut,
        aborted,
        stdout: out.toString(),
        stderr: err.toString(),
        spawnError,
        durationMs: Date.now() - started,
      });
    };
    const terminate = (): void => {
      killGroup(pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(pid, 'SIGKILL'), o.killGraceMs ?? 3000);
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
    child.stderr?.on('data', (d: string) => err.push(d));
    if (o.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // the program may exit without reading stdin
      });
      child.stdin.end(o.stdin);
    }
    child.on('error', (e) => {
      spawnError = e.message;
      finish();
    });
    child.on('exit', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      closeTimer = setTimeout(finish, 300);
    });
    child.on('close', () => finish());
  });
