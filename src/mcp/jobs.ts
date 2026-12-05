/**
 * Replay jobs started from MCP: one folder per job under
 * ~/.benchstick/mcp-jobs/<id>/ with job.json (what was started), out.json
 * (the replay summary, written by `benchstick run --json` when it finishes) and
 * log.txt (progress lines). Status survives MCP server restarts.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface JobRecord {
  id: string;
  kind: 'replay';
  startedAt: string;
  pid: number;
  args: string[];
  budgetUsd: number;
  exitCode?: number | null;
  endedAt?: string;
}

export type JobState = 'running' | 'finished' | 'failed';

export interface JobStatus {
  job: JobRecord;
  state: JobState;
  summary: unknown | null;
  logTail: string[];
}

export const jobsRoot = (home: string): string => join(home, 'mcp-jobs');
export const jobFiles = (home: string, id: string): { dir: string; meta: string; stdout: string; stderr: string } => {
  const dir = join(jobsRoot(home), id);
  return { dir, meta: join(dir, 'job.json'), stdout: join(dir, 'out.json'), stderr: join(dir, 'log.txt') };
};

export function newJobId(now: Date, rand: () => number = Math.random): string {
  return `replay-${now.toISOString().replace(/[:.]/g, '-')}-${Math.floor(rand() * 0xffff).toString(16).padStart(4, '0')}`;
}

export function createJobDir(home: string, id: string): ReturnType<typeof jobFiles> {
  const f = jobFiles(home, id);
  mkdirSync(f.dir, { recursive: true, mode: 0o700 });
  return f;
}

export function saveJob(home: string, job: JobRecord): void {
  writeFileSync(jobFiles(home, job.id).meta, JSON.stringify(job, null, 2) + '\n', { mode: 0o600 });
}

export function loadJob(home: string, id: string): JobRecord | null {
  if (!/^[\w-]+$/.test(id)) return null;
  try {
    return JSON.parse(readFileSync(jobFiles(home, id).meta, 'utf8')) as JobRecord;
  } catch {
    return null;
  }
}

/** Is a process with this pid alive? (signal 0 checks without killing.) */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function jobStatus(home: string, id: string, alive: (pid: number) => boolean = pidAlive): JobStatus | null {
  const job = loadJob(home, id);
  if (!job) return null;
  const f = jobFiles(home, id);
  let summary: unknown | null = null;
  try {
    const text = readFileSync(f.stdout, 'utf8').trim();
    if (text) summary = JSON.parse(text);
  } catch {
    summary = null;
  }
  let logTail: string[] = [];
  try {
    logTail = readFileSync(f.stderr, 'utf8').split('\n').filter(Boolean).slice(-15);
  } catch {
    logTail = [];
  }
  const ended = job.exitCode !== undefined || !alive(job.pid);
  const state: JobState = summary !== null ? 'finished' : ended ? 'failed' : 'running';
  return { job, state, summary, logTail };
}

/** Jobs that are still running (used to refuse a second concurrent batch). */
export function runningJobs(home: string, alive: (pid: number) => boolean = pidAlive): JobRecord[] {
  const root = jobsRoot(home);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((id) => jobStatus(home, id, alive))
    .filter((s): s is JobStatus => s !== null && s.state === 'running')
    .map((s) => s.job);
}
