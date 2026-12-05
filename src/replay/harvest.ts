/**
 * Harvest: find past tasks that can be replayed fairly.
 *
 * A task is replayable when it has all three things Mode B needs:
 *  1. A clean starting commit: trunk as it was just before the task started
 *     (`baseSha`), and the files the AI edited really looked like that commit
 *     at the time. Checked from the log: the first Edit the AI made to each
 *     file replaced an `old_string`; that text must exist in the file at
 *     `baseSha`. If it does not, the user had uncommitted work or was on
 *     another branch, and replaying from `baseSha` would be unfair (blocker).
 *  2. The original request: the opening prompt of the task (redacted the same
 *     way scan stores it).
 *  3. A known accepted result: the first trunk commit (within the survival
 *     landing window) that contains the AI's new lines (`acceptedSha`). Tasks
 *     whose code never reached trunk have no accepted result (blocker).
 *
 * Warnings (the user decides): later prompts inside the task (the accepted
 * result also reflects instructions replay does not send), redacted text in
 * the request, other trunk commits between base and accepted, a start that
 * could not be verified (only new files written), a non-English request.
 *
 * Offline and read-only: reads the Benchstick database's stored tasks and the
 * repository's .git with the pure-TS reader (src/survival/git.ts). No
 * subprocess, no network; runs under the offline guard. Nothing is written to
 * the repository.
 */
import { isAbsolute, resolve } from 'node:path';
import type { StoredTask } from '../store/db.ts';
import type { AssistantEvent, Task, ToolCall } from '../types.ts';
import { addUsage, emptyUsage } from '../types.ts';
import { extractAiEdits } from '../tasks/edits.ts';
import { detectLanguage } from '../tasks/language.ts';
import { GitReadError, GitRepo, findRepository, repoRelative, type Commit } from '../survival/git.ts';
import { LANDING_WINDOW_DAYS, TrunkHistory, isSignificant, normalizeLine, significantLineSet } from '../survival/survival.ts';
import type { HarvestIssue, ReplayTask, StartCheck } from './types.ts';

const DAY_S = 86_400;
const REDACTED = '[REDACTED:';
const MAX_BLOB_BYTES = 2 * 1024 * 1024;

export interface HarvestOptions {
  now?: Date;
  landingWindowDays?: number;
}

export interface HarvestResult {
  tasks: ReplayTask[];
  /** Tasks skipped before any check because they wrote no code (not worth listing). */
  skippedNoCode: number;
}

function blocker(code: string, message: string): HarvestIssue {
  return { severity: 'blocker', code, message };
}
function warning(code: string, message: string): HarvestIssue {
  return { severity: 'warning', code, message };
}

function mainPrompts(task: Task): string[] {
  const out: string[] = [];
  for (const e of task.events) if (e.kind === 'user_prompt' && !e.isSidechain) out.push(e.text);
  return out;
}

function mainModel(task: Task): string | null {
  for (const e of task.events) if (e.kind === 'assistant' && !e.isSidechain && e.model !== '<synthetic>') return e.model;
  return task.models[0] ?? null;
}

function taskUsage(task: Task) {
  let u = emptyUsage();
  for (const e of task.events) if (e.kind === 'assistant') u = addUsage(u, (e as AssistantEvent).usage);
  return u;
}

/** First successful Edit / MultiEdit old_string per absolute file, in log order. */
function firstEditOldStrings(task: Task, projectPath: string | null): Map<string, string | null> {
  const failed = new Set<string>();
  for (const e of task.events) {
    if (e.kind !== 'tool_result') continue;
    for (const r of e.results) if (r.isError || r.rejectedByUser) failed.add(r.toolUseId);
  }
  // null = the first write to this file was a Write (whole content): nothing to check.
  const first = new Map<string, string | null>();
  for (const e of task.events) {
    if (e.kind !== 'assistant') continue;
    for (const c of (e as AssistantEvent).toolCalls) {
      if (failed.has(c.id)) continue;
      const file = absFile(c, projectPath);
      if (!file || first.has(file)) continue;
      if (c.name === 'Write') first.set(file, null);
      else if (c.name === 'Edit') {
        const o = c.input['old_string'];
        if (typeof o === 'string' && o !== '') first.set(file, o);
      } else if (c.name === 'MultiEdit') {
        const edits = c.input['edits'];
        const o = Array.isArray(edits) ? (edits[0] as Record<string, unknown> | undefined)?.['old_string'] : undefined;
        if (typeof o === 'string' && o !== '') first.set(file, o);
      }
    }
  }
  return first;
}

function absFile(c: ToolCall, projectPath: string | null): string | null {
  const f = c.filesWritten[0];
  if (!f || f.includes(REDACTED)) return null;
  if (isAbsolute(f)) return f;
  return projectPath ? resolve(projectPath, f) : null;
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

function textAt(repo: GitRepo, commit: Commit | null, rel: string): string | null {
  if (!commit) return null;
  const sha = repo.blobShaInTree(commit.tree, rel);
  if (!sha) return null;
  const blob = repo.readBlob(sha);
  if (blob.length > MAX_BLOB_BYTES || isBinary(blob)) return null;
  return blob.toString('utf8');
}

/**
 * Harvest replay candidates from stored (scanned) tasks. Tasks that wrote no
 * code are skipped silently (counted); every other task is returned with its
 * issues, replayable ones first.
 */
export function harvestTasks(stored: readonly StoredTask[], opts: HarvestOptions = {}): HarvestResult {
  const now = opts.now ?? new Date();
  const window = (opts.landingWindowDays ?? LANDING_WINDOW_DAYS) * DAY_S;
  const repos = new Map<string, GitRepo | Error>();
  const trunks = new Map<string, TrunkHistory | null>();
  const out: ReplayTask[] = [];
  let skippedNoCode = 0;

  const openRepo = (root: string): GitRepo => {
    let r = repos.get(root);
    if (r === undefined) {
      try {
        r = GitRepo.open(root) ?? new GitReadError(`${root}: not a git repository`);
      } catch (err) {
        r = err instanceof Error ? err : new Error(String(err));
      }
      repos.set(root, r);
    }
    if (r instanceof Error) throw r;
    return r;
  };
  const trunkOf = (root: string): TrunkHistory | null => {
    if (trunks.has(root)) return trunks.get(root)!;
    const repo = openRepo(root);
    const t = repo.trunkRef();
    const h = t ? new TrunkHistory(repo, t.sha, t.ref) : null;
    trunks.set(root, h);
    return h;
  };

  try {
    for (const st of stored) {
      const task = st.task;
      const edits = extractAiEdits(task);
      if (edits.length === 0) {
        skippedNoCode++;
        continue;
      }
      const issues: HarvestIssue[] = [];
      const prompts = mainPrompts(task);
      const request = (prompts[0] ?? task.prompt).trim();
      const rt: ReplayTask = {
        id: task.id,
        sessionId: task.sessionId,
        harvestedAt: now.toISOString(),
        taskStartedAt: task.startedAt,
        projectPath: st.projectPath,
        repoRoot: null,
        trunkRef: null,
        baseSha: null,
        acceptedSha: null,
        acceptedAt: null,
        interveningCommits: 0,
        files: [],
        request,
        followUps: prompts.slice(1),
        originalTool: st.tool,
        originalModel: mainModel(task),
        originalUsage: taskUsage(task),
        originalTurns: Math.max(1, st.signals.assistantTurns),
        originalCostUsd: st.cost.usd,
        taskType: st.truth?.classification.type ?? null,
        band: st.truth?.classification.band ?? null,
        startCheck: { checked: 0, matched: 0, skipped: 0 },
        issues,
        replayable: false,
      };
      out.push(rt);

      // --- the request ---------------------------------------------------------
      if (request === '') issues.push(blocker('no-request', 'The task has no readable opening prompt.'));
      if (request.includes(REDACTED)) {
        issues.push(warning('request-redacted', 'The request contains redacted text ([REDACTED:...]); the replayed model sees the placeholder, not the original.'));
      }
      if (/^\/[a-z]/i.test(request)) issues.push(warning('slash-command', 'The request is a slash command; it may not mean the same thing to other tools.'));
      if (detectLanguage(request) === 'other') issues.push(warning('not-english', 'The request is not in English (fine for replay, noted for grading).'));
      if (st.signals.followUps > 0) {
        issues.push(
          warning(
            'follow-ups',
            `${st.signals.followUps} later prompt(s) inside the task (${st.signals.corrections} correction(s)). The accepted result also reflects them; replay sends only the opening request.`,
          ),
        );
      }

      // --- accepted result: survival must have seen the code land ---------------
      const surv = st.truth?.survival ?? null;
      if (!surv) {
        issues.push(blocker('survival-not-measured', 'Code survival was not measured for this task; run `benchstick scan` without --skip-survival first.'));
        continue;
      }
      if (surv.status !== 'measured') {
        const why: Record<string, string> = {
          pending: 'the AI code has not reached trunk yet (still inside the landing window)',
          'not-landed': 'the AI code never reached trunk (abandoned, or still on a branch)',
          'no-code': 'every line the AI wrote already existed',
          'no-repo': 'the files are not inside a git repository on this machine',
          error: `the repository could not be read${surv.error ? ` (${surv.error})` : ''}`,
        };
        issues.push(blocker('no-accepted-result', `No known accepted result: ${why[surv.status] ?? surv.status}.`));
        continue;
      }
      if (surv.repos.length !== 1) {
        issues.push(blocker('multi-repo', `The task changed ${surv.repos.length} repositories; replay handles one repository per task.`));
        continue;
      }
      const root = surv.repos[0] as string;
      rt.repoRoot = root;

      let repo: GitRepo;
      let trunk: TrunkHistory | null;
      try {
        repo = openRepo(root);
        trunk = trunkOf(root);
      } catch (err) {
        issues.push(blocker('repo-unreadable', `Repository ${root} could not be read: ${err instanceof Error ? err.message : String(err)}`));
        continue;
      }
      if (!trunk) {
        issues.push(blocker('no-trunk', `Repository ${root} has no trunk branch.`));
        continue;
      }
      rt.trunkRef = trunk.ref;
      const start = Math.floor(Date.parse(task.startedAt) / 1000);
      const end = Math.floor(Date.parse(task.endedAt) / 1000);
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        issues.push(blocker('no-timestamps', 'The task has no valid timestamps.'));
        continue;
      }

      try {
        const base = trunk.snapshotAt(start - 1);
        if (!base) {
          issues.push(blocker('no-base', 'Trunk has no commit from before the task started.'));
          continue;
        }
        rt.baseSha = base.sha;

        // AI lines per repo-relative file, minus lines that existed at base.
        const aiByRel = new Map<string, Set<string>>();
        for (const e of edits) {
          const abs = isAbsolute(e.file) ? e.file : st.projectPath ? resolve(st.projectPath, e.file) : null;
          if (!abs) continue;
          const found = findRepository(abs.replace(/[\\/][^\\/]*$/, '') || abs);
          if (!found || found.workTree !== repo.workTree) continue;
          const rel = repoRelative(repo.workTree, abs);
          if (!rel) continue;
          let set = aiByRel.get(rel);
          if (!set) aiByRel.set(rel, (set = new Set()));
          for (const l of e.addedLines) {
            const n = normalizeLine(l);
            if (isSignificant(n)) set.add(n);
          }
        }
        rt.files = [...aiByRel.keys()].sort();
        const baseLines = new Map<string, Set<string>>();
        for (const rel of rt.files) {
          const text = textAt(repo, base, rel);
          baseLines.set(rel, text === null ? new Set() : significantLineSet(text));
        }

        // Accepted: first trunk commit after the task start containing any new AI line.
        const prevBlob = new Map<string, string | null>(rt.files.map((r) => [r, repo.blobShaInTree(base.tree, r)]));
        const between = trunk.between(start - 1, end + window);
        let accepted: Commit | null = null;
        let index = 0;
        for (const c of between) {
          index++;
          let hit = false;
          for (const rel of rt.files) {
            const sha = repo.blobShaInTree(c.tree, rel);
            if (sha === prevBlob.get(rel)) continue;
            prevBlob.set(rel, sha);
            const text = textAt(repo, c, rel);
            if (text === null) continue;
            const lines = significantLineSet(text);
            const before = baseLines.get(rel)!;
            for (const l of aiByRel.get(rel)!) {
              if (!before.has(l) && lines.has(l)) {
                hit = true;
                break;
              }
            }
            if (hit) break;
          }
          if (hit) {
            accepted = c;
            break;
          }
        }
        if (!accepted) {
          issues.push(blocker('no-accepted-commit', 'Could not find the trunk commit that landed the AI lines (history may have been rewritten).'));
          continue;
        }
        rt.acceptedSha = accepted.sha;
        rt.acceptedAt = new Date(accepted.committerTime * 1000).toISOString();
        rt.interveningCommits = index - 1;
        if (rt.interveningCommits > 0) {
          issues.push(
            warning(
              'intervening-commits',
              `${rt.interveningCommits} other trunk commit(s) landed between the starting commit and the accepted one; the accepted result may include unrelated changes.`,
            ),
          );
        }

        // Clean start: the first Edit to each file must match the file at base.
        const check: StartCheck = { checked: 0, matched: 0, skipped: 0 };
        const mismatched: string[] = [];
        for (const [abs, oldString] of firstEditOldStrings(task, st.projectPath)) {
          if (oldString === null) continue;
          const rel = repoRelative(repo.workTree, abs);
          if (!rel || oldString.includes(REDACTED)) {
            check.skipped++;
            continue;
          }
          check.checked++;
          const text = textAt(repo, base, rel);
          if (text !== null && text.includes(oldString)) check.matched++;
          else mismatched.push(rel);
        }
        rt.startCheck = check;
        if (mismatched.length > 0) {
          issues.push(
            blocker(
              'start-mismatch',
              `At task start, ${mismatched.join(', ')} did not match the starting commit ${base.sha.slice(0, 10)} (uncommitted work or another branch); replaying from it would be unfair.`,
            ),
          );
        } else if (check.checked === 0) {
          issues.push(warning('start-unverified', 'The start could not be verified against the starting commit (the AI only wrote whole files, or edits were redacted).'));
        }
      } catch (err) {
        issues.push(blocker('repo-unreadable', `Repository ${root} could not be read: ${err instanceof Error ? err.message : String(err)}`));
        continue;
      }
    }
  } finally {
    for (const r of repos.values()) if (r instanceof GitRepo) r.close();
  }

  for (const t of out) t.replayable = !t.issues.some((i) => i.severity === 'blocker');
  out.sort((a, b) => {
    if (a.replayable !== b.replayable) return a.replayable ? -1 : 1;
    const wa = a.issues.length;
    const wb = b.issues.length;
    if (wa !== wb) return wa - wb;
    return b.taskStartedAt.localeCompare(a.taskStartedAt);
  });
  return { tasks: out, skippedNoCode };
}
