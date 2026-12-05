/**
 * Code survival: are the lines the AI wrote still in your repository 7 and 30
 * days after they landed?
 *
 * This is the strongest passive "it was actually good" signal: code you kept
 * survives, code you threw away or rewrote does not.
 *
 * Definitions (per task, per file the AI wrote):
 *  - AI lines: significant lines added by successful Edit/MultiEdit/Write
 *    calls (src/tasks/edits.ts), normalized (trimmed, whitespace collapsed),
 *    MINUS lines already present in that file on trunk just before the task
 *    started. "Significant" = at least MIN_LINE_CHARS characters and two
 *    letters/digits in a row, so `}` or `});` never count.
 *  - Trunk: origin's default branch as last fetched, else local
 *    main/master/trunk/develop, else HEAD (GitRepo.trunkRef). History is the
 *    first-parent chain, so a feature branch counts when it is merged (or
 *    squash-merged: matching is by line content, not by commit).
 *  - Landed: the first trunk commit between task start and task end +
 *    LANDING_WINDOW_DAYS that changes the file and contains at least one AI
 *    line. The landed lines are the AI lines present in that commit.
 *  - Survival at d days: landed lines still present in the file in the trunk
 *    snapshot at (landing time + d days). Measured from LANDING, so every
 *    task gets the same time in the repo regardless of how long it took to
 *    commit. Task-level rate = survived lines / landed lines over its files.
 *
 * Statuses: 'measured' (landed; each checkpoint is a rate or still pending),
 * 'pending' (not landed yet, window still open), 'not-landed' (window passed,
 * never reached trunk: abandoned, still on a branch, or committed elsewhere),
 * 'no-code' (no significant new lines), 'no-repo' (files not inside a git
 * repository on this machine), 'error' (repository could not be read).
 *
 * Honest limits:
 *  - Line identity is by content. A moved line still "survives"; a line the
 *    user reformatted (e.g. prettier changed quotes) "dies". A renamed or
 *    moved FILE counts as deleted (no rename detection yet).
 *  - Lines the AI wrote with Bash (sed -i, heredocs, codegen) are invisible.
 *  - Measured against trunk as of the last `git fetch`: a stale origin ref
 *    makes recent code look like it survived.
 *  - Lines with redacted secrets are skipped (they no longer match the file).
 *  - Claude Code deletes transcripts after 30 days by default
 *    (cleanupPeriodDays). Benchstick keeps tasks in its database, so the
 *    30-day checkpoint works if you scan at least once a month.
 */
import { isAbsolute, resolve } from 'node:path';
import type { Task } from '../types.ts';
import { extractAiEdits } from '../tasks/edits.ts';
import { GitReadError, GitRepo, findRepository, repoRelative, type Commit } from './git.ts';

export const LANDING_WINDOW_DAYS = 7;
export const CHECKPOINT_DAYS = [7, 30] as const;
export const MIN_LINE_CHARS = 4;
const MAX_BLOB_BYTES = 5 * 1024 * 1024;
const DAY_S = 86_400;

export type SurvivalStatus = 'measured' | 'pending' | 'not-landed' | 'no-code' | 'no-repo' | 'error';

export interface SurvivalCheckpoint {
  days: number;
  /** Lines still present, or null while the checkpoint is not due yet. */
  survivedLines: number | null;
  /** survivedLines / landedLines, or null while pending. */
  rate: number | null;
  /** When the (last) file's checkpoint is due, ISO. */
  dueAt: string | null;
}

export interface TaskSurvival {
  status: SurvivalStatus;
  /** Significant new lines the AI wrote (after removing lines already in the repo). */
  aiLines: number;
  /** AI lines that reached trunk. */
  landedLines: number;
  /** Earliest landing commit time, ISO. */
  landedAt: string | null;
  checkpoints: SurvivalCheckpoint[];
  /** Work trees involved (redacted paths as logged). */
  repos: string[];
  /** Files with AI lines inside a repository. */
  files: number;
  /** When status is 'error'. */
  error?: string;
}

/** Trim + collapse whitespace. */
export function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

export function isSignificant(normalized: string): boolean {
  return normalized.length >= MIN_LINE_CHARS && /[\p{L}\p{N}_]{2}/u.test(normalized);
}

export function significantLineSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const n = normalizeLine(raw);
    if (isSignificant(n)) out.add(n);
  }
  return out;
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

const iso = (s: number): string => new Date(s * 1000).toISOString();

/** First-parent trunk history of one repository, extended lazily back in time. Also used by replay harvest. */
export class TrunkHistory {
  /** Newest first. */
  readonly commits: Commit[] = [];
  private done = false;
  private next: string | undefined;
  readonly repo: GitRepo;
  readonly ref: string;
  constructor(repo: GitRepo, headSha: string, ref: string) {
    this.repo = repo;
    this.ref = ref;
    this.next = headSha;
  }

  /** Make sure history reaches back past `seconds` (or to the root / shallow boundary). */
  extendTo(seconds: number): void {
    const seen = new Set<string>();
    while (!this.done) {
      const oldest = this.commits[this.commits.length - 1];
      if (oldest && oldest.committerTime < seconds - DAY_S) return;
      if (!this.next || seen.has(this.next)) {
        this.done = true;
        return;
      }
      seen.add(this.next);
      let c: Commit;
      try {
        c = this.repo.readCommit(this.next);
      } catch (err) {
        if (this.commits.length > 0 && err instanceof GitReadError) {
          this.done = true; // shallow clone boundary
          return;
        }
        throw err;
      }
      this.commits.push(c);
      this.next = c.parents[0];
    }
  }

  /** Newest commit with committerTime <= t, or null if history starts after t. */
  snapshotAt(t: number): Commit | null {
    this.extendTo(t);
    for (const c of this.commits) if (c.committerTime <= t) return c;
    return null;
  }

  /** Commits with from < time <= to, oldest first. */
  between(from: number, to: number): Commit[] {
    this.extendTo(from);
    const out: Commit[] = [];
    for (let i = this.commits.length - 1; i >= 0; i--) {
      const c = this.commits[i]!;
      if (c.committerTime > from && c.committerTime <= to) out.push(c);
    }
    return out;
  }
}

interface FileWork {
  rel: string;
  ai: Set<string>;
}

interface FileOutcome {
  ai: number;
  landed: number;
  landedAt: number | null;
  checkpoints: Array<{ days: number; due: number; survived: number | null }>;
}

export interface SurvivalOptions {
  now: Date;
  landingWindowDays?: number;
  checkpointDays?: readonly number[];
}

/**
 * Measures survival for many tasks, reusing open repositories and trunk
 * histories. Call close() when done.
 */
export class SurvivalTracker {
  private readonly now: number;
  private readonly landingWindow: number;
  private readonly checkpointDays: readonly number[];
  private readonly repoByRoot = new Map<string, GitRepo | Error>();
  private readonly rootByDir = new Map<string, string | null>();
  private readonly trunks = new Map<string, TrunkHistory | null>();
  private readonly linesCache = new Map<string, Set<string> | null>();

  constructor(opts: SurvivalOptions) {
    this.now = Math.floor(opts.now.getTime() / 1000);
    this.landingWindow = (opts.landingWindowDays ?? LANDING_WINDOW_DAYS) * DAY_S;
    this.checkpointDays = opts.checkpointDays ?? CHECKPOINT_DAYS;
  }

  close(): void {
    for (const r of this.repoByRoot.values()) if (r instanceof GitRepo) r.close();
  }

  private rootFor(absFile: string): string | null {
    const dir = absFile.replace(/[\\/][^\\/]*$/, '') || absFile;
    const cached = this.rootByDir.get(dir);
    if (cached !== undefined) return cached;
    const found = findRepository(dir);
    const root = found ? found.workTree : null;
    this.rootByDir.set(dir, root);
    return root;
  }

  private repo(root: string): GitRepo {
    let r = this.repoByRoot.get(root);
    if (r === undefined) {
      try {
        r = GitRepo.open(root) ?? new GitReadError(`${root}: not a git repository`);
      } catch (err) {
        r = err instanceof Error ? err : new Error(String(err));
      }
      this.repoByRoot.set(root, r);
    }
    if (r instanceof Error) throw r;
    return r;
  }

  private trunk(root: string): TrunkHistory | null {
    if (this.trunks.has(root)) return this.trunks.get(root)!;
    const repo = this.repo(root);
    const t = repo.trunkRef();
    const h = t ? new TrunkHistory(repo, t.sha, t.ref) : null;
    this.trunks.set(root, h);
    return h;
  }

  /** Significant line set of `rel` in `commit`, by blob sha (cached). null = file absent/binary/huge. */
  private linesAt(repo: GitRepo, commit: Commit | null, rel: string): { sha: string | null; lines: Set<string> | null } {
    if (!commit) return { sha: null, lines: null };
    const sha = repo.blobShaInTree(commit.tree, rel);
    if (!sha) return { sha: null, lines: null };
    const key = `${repo.gitDir}:${sha}`;
    let lines = this.linesCache.get(key);
    if (lines === undefined) {
      const blob = repo.readBlob(sha);
      lines = blob.length > MAX_BLOB_BYTES || isBinary(blob) ? null : significantLineSet(blob.toString('utf8'));
      this.linesCache.set(key, lines);
    }
    return { sha, lines };
  }

  measure(task: Task, projectPath: string | null): TaskSurvival {
    const base: TaskSurvival = {
      status: 'no-code',
      aiLines: 0,
      landedLines: 0,
      landedAt: null,
      checkpoints: this.checkpointDays.map((days) => ({ days, survivedLines: null, rate: null, dueAt: null })),
      repos: [],
      files: 0,
    };

    // Collect AI lines per absolute file.
    const perFile = new Map<string, Set<string>>();
    for (const e of extractAiEdits(task)) {
      const abs = isAbsolute(e.file) ? e.file : projectPath ? resolve(projectPath, e.file) : null;
      if (!abs) continue;
      let set = perFile.get(abs);
      if (!set) perFile.set(abs, (set = new Set()));
      for (const l of e.addedLines) {
        const n = normalizeLine(l);
        if (isSignificant(n)) set.add(n);
      }
    }
    for (const [f, s] of perFile) if (s.size === 0) perFile.delete(f);
    if (perFile.size === 0) return base;

    // Group by repository.
    const byRoot = new Map<string, string[]>();
    for (const abs of perFile.keys()) {
      const root = this.rootFor(abs);
      if (!root) continue;
      const list = byRoot.get(root);
      if (list) list.push(abs);
      else byRoot.set(root, [abs]);
    }
    if (byRoot.size === 0) {
      let n = 0;
      for (const s of perFile.values()) n += s.size;
      return { ...base, status: 'no-repo', aiLines: n };
    }

    const start = Math.floor(Date.parse(task.startedAt) / 1000);
    const end = Math.floor(Date.parse(task.endedAt) / 1000);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return { ...base, status: 'error', error: 'task has no valid timestamps' };
    }

    const outcomes: FileOutcome[] = [];
    const repos: string[] = [];
    try {
      for (const [root, files] of byRoot) {
        repos.push(root);
        const repo = this.repo(root);
        const trunk = this.trunk(root);
        const work: FileWork[] = [];
        for (const abs of files) {
          const rel = repoRelative(repo.workTree, abs);
          if (rel) work.push({ rel, ai: perFile.get(abs)! });
        }
        if (!trunk) {
          // Empty repository (no commits yet): nothing can have landed.
          for (const w of work) outcomes.push(this.unlanded(w.ai.size));
          continue;
        }
        const baseline = trunk.snapshotAt(start - 1);
        for (const w of work) {
          const before = this.linesAt(repo, baseline, w.rel);
          const ai = new Set([...w.ai].filter((l) => !(before.lines?.has(l) ?? false)));
          if (ai.size === 0) continue;
          outcomes.push(this.followFile(repo, trunk, w.rel, ai, before.sha, start, end));
        }
      }
    } catch (err) {
      return { ...base, status: 'error', repos, error: err instanceof Error ? err.message : String(err) };
    }

    return this.combine(base, outcomes, repos, start, end);
  }

  private unlanded(ai: number): FileOutcome {
    return { ai, landed: 0, landedAt: null, checkpoints: [] };
  }

  private followFile(
    repo: GitRepo,
    trunk: TrunkHistory,
    rel: string,
    ai: Set<string>,
    baselineSha: string | null,
    start: number,
    end: number,
  ): FileOutcome {
    let prevSha = baselineSha;
    for (const c of trunk.between(start - 1, end + this.landingWindow)) {
      const { sha, lines } = this.linesAt(repo, c, rel);
      if (sha === prevSha) continue;
      prevSha = sha;
      if (!lines) continue;
      const landed = [...ai].filter((l) => lines.has(l));
      if (landed.length === 0) continue;
      const checkpoints = this.checkpointDays.map((days) => {
        const due = c.committerTime + days * DAY_S;
        if (this.now < due) return { days, due, survived: null };
        const snap = trunk.snapshotAt(due);
        const later = this.linesAt(repo, snap, rel).lines;
        const survived = later ? landed.filter((l) => later.has(l)).length : 0;
        return { days, due, survived };
      });
      return { ai: ai.size, landed: landed.length, landedAt: c.committerTime, checkpoints };
    }
    return this.unlanded(ai.size);
  }

  private combine(base: TaskSurvival, outcomes: FileOutcome[], repos: string[], _start: number, end: number): TaskSurvival {
    const aiLines = outcomes.reduce((s, o) => s + o.ai, 0);
    const landedFiles = outcomes.filter((o) => o.landed > 0);
    const out: TaskSurvival = { ...base, repos, files: outcomes.length, aiLines };
    if (aiLines === 0) return out; // every AI line already existed before the task
    if (landedFiles.length === 0) {
      out.status = this.now < end + this.landingWindow ? 'pending' : 'not-landed';
      return out;
    }
    out.status = 'measured';
    out.landedLines = landedFiles.reduce((s, o) => s + o.landed, 0);
    out.landedAt = iso(Math.min(...landedFiles.map((o) => o.landedAt!)));
    out.checkpoints = this.checkpointDays.map((days, i) => {
      let survived = 0;
      let pending = false;
      let due = 0;
      for (const o of landedFiles) {
        const cp = o.checkpoints[i]!;
        due = Math.max(due, cp.due);
        if (cp.survived === null) pending = true;
        else survived += cp.survived;
      }
      return pending
        ? { days, survivedLines: null, rate: null, dueAt: iso(due) }
        : { days, survivedLines: survived, rate: survived / out.landedLines, dueAt: iso(due) };
    });
    return out;
  }
}
