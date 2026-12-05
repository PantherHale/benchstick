/**
 * The MCP server's ONLY subprocess code: it runs each tool call as a fresh
 * `benchstick <command>` child process.
 *
 * Why a child per call instead of calling the engine in-process: the offline
 * guard (src/privacy/offline.ts) is one-way for the whole process. scan,
 * compare, recommend and apply must run with it ON; replay must run with it
 * OFF (it talks to the model providers you chose). A long-lived server process
 * can't be both, so each call gets its own process and the CLI switches the
 * guard on for the offline commands exactly as it does in a terminal. The
 * server process itself never imports network code (checked by
 * test/no-network.test.ts).
 *
 * Allowlisted in test/no-network.test.ts for importing node:child_process.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type RunCli = (args: readonly string[], opts?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<CliResult>;

export interface StartedJob {
  pid: number;
  /** Called once with the exit code if this server process is still alive when the job ends. */
  onExit: (cb: (code: number | null) => void) => void;
}

export type StartJob = (args: readonly string[], files: { stdout: string; stderr: string }) => StartedJob;

export interface CliEntry {
  command: string;
  args: string[];
}

const MAX_OUTPUT = 16 * 1024 * 1024;
export const DEFAULT_CALL_TIMEOUT_MS = 10 * 60_000;

/** `node <this package>/cli.(ts|js)`: same file type as this module (src/ in dev, dist/ when built). */
export function defaultCliEntry(): CliEntry {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return { command: process.execPath, args: [fileURLToPath(new URL(`../cli${ext}`, import.meta.url))] };
}

export function createCliRunner(entry: CliEntry = defaultCliEntry(), env: NodeJS.ProcessEnv = process.env): RunCli {
  return (args, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(entry.command, [...entry.args, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      let timedOut = false;
      child.stdout.on('data', (b: Buffer) => {
        if (outLen < MAX_OUTPUT) out.push(b);
        outLen += b.length;
      });
      child.stderr.on('data', (b: Buffer) => {
        if (errLen < MAX_OUTPUT) err.push(b);
        errLen += b.length;
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
      const onAbort = (): void => {
        child.kill('SIGTERM');
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut });
      });
    });
}

/** One child at a time: concurrent scans/reads of the same SQLite file would only wait on each other. */
export function serialize(run: RunCli): RunCli {
  let tail: Promise<unknown> = Promise.resolve();
  return (args, opts) => {
    const next = tail.then(
      () => run(args, opts),
      () => run(args, opts),
    );
    tail = next.catch(() => undefined);
    return next;
  };
}

/**
 * Start a long job (a replay batch) detached from this server: it keeps
 * running if the MCP client restarts the server, with stdout/stderr going to
 * files that benchstick_replay's status call reads.
 */
export function createJobStarter(entry: CliEntry = defaultCliEntry(), env: NodeJS.ProcessEnv = process.env): StartJob {
  return (args, files) => {
    const outFd = openSync(files.stdout, 'a', 0o600);
    const errFd = openSync(files.stderr, 'a', 0o600);
    try {
      const child = spawn(entry.command, [...entry.args, ...args], { env, detached: true, windowsHide: true, stdio: ['ignore', outFd, errFd] });
      if (child.pid === undefined) throw new Error('could not start the replay process');
      child.unref();
      return {
        pid: child.pid,
        onExit: (cb) => {
          child.on('exit', (code) => cb(code));
        },
      };
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
  };
}
