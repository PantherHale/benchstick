/**
 * Test files from real history, read straight from .git with the P1 pure-TS
 * reader (no git subprocess, works under the offline guard):
 *
 *  - KEPT tests: test files you added or changed between the starting commit
 *    and the accepted result. They encode what you accepted, so they are the
 *    strongest "matches what you kept" check (acceptance layer).
 *  - FUTURE tests: test files added or changed on trunk AFTER the accepted
 *    result (within a window, default 60 days) that relate to the task's
 *    files: same base name (config.ts <-> config.test.ts, test_config.py),
 *    an import of the file, or (Go) the same package folder. The earliest
 *    version after the accepted result is used: closest to the feature.
 *
 * Both lists are only CANDIDATES. The grader calibrates them: a file counts
 * only if it passes on your accepted code (a future test that needs later
 * code can't be held against the replay).
 */
import { basename, dirname, extname } from 'node:path';
import type { GitRepo } from '../survival/git.ts';
import type { FileReader } from './detect.ts';
import { isTestFile } from './detect.ts';

export interface TreeChange {
  path: string;
  status: 'A' | 'M' | 'D';
  oldSha: string | null;
  newSha: string | null;
}

export interface HistoryTestFile {
  path: string;
  content: string;
  /** Commit the content was taken from. */
  commit: string;
  committedAt: string;
  reason: string;
}

export const FUTURE_WINDOW_DAYS = 60;
export const MAX_TEST_FILES = 20;
const MAX_TEST_BYTES = 512 * 1024;

/** Recursive diff of two trees (null = empty tree). Submodules are skipped. */
export function diffTrees(repo: GitRepo, a: string | null, b: string | null, prefix = ''): TreeChange[] {
  if (a === b) return [];
  const ea = a ? repo.readTree(a) : [];
  const eb = b ? repo.readTree(b) : [];
  const names = new Set([...ea.map((e) => e.name), ...eb.map((e) => e.name)]);
  const out: TreeChange[] = [];
  for (const name of [...names].sort()) {
    const x = ea.find((e) => e.name === name);
    const y = eb.find((e) => e.name === name);
    const path = prefix + name;
    if (x && y && x.sha === y.sha && x.mode === y.mode) continue;
    if (x?.mode === '160000' || y?.mode === '160000') continue;
    const xt = x?.isTree ? x.sha : null;
    const yt = y?.isTree ? y.sha : null;
    if (xt || yt) out.push(...diffTrees(repo, xt, yt, path + '/'));
    const xb = x && !x.isTree ? x.sha : null;
    const yb = y && !y.isTree ? y.sha : null;
    if (xb && yb) out.push({ path, status: 'M', oldSha: xb, newSha: yb });
    else if (xb) out.push({ path, status: 'D', oldSha: xb, newSha: null });
    else if (yb) out.push({ path, status: 'A', oldSha: null, newSha: yb });
  }
  return out;
}

function textOf(repo: GitRepo, sha: string): string | null {
  const buf = repo.readBlob(sha);
  if (buf.length > MAX_TEST_BYTES || buf.includes(0)) return null;
  return buf.toString('utf8');
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function stemOf(file: string): string {
  let b = basename(file);
  while (extname(b) && b.lastIndexOf('.') > 0) b = b.slice(0, b.lastIndexOf('.'));
  // index.ts / __init__.py / mod.rs name their folder.
  if (['index', '__init__', 'mod', 'main', 'lib'].includes(b)) return basename(dirname(file)) || b;
  return b;
}

/** Why `testPath` (with `content`) relates to one of the task's source files, or null. */
export function relation(testPath: string, content: string, taskFiles: readonly string[]): string | null {
  const tBase = basename(testPath).toLowerCase();
  for (const f of taskFiles) {
    if (isTestFile(f)) continue;
    if (f.endsWith('.go') && testPath.endsWith('_test.go') && dirname(testPath) === dirname(f)) return `same Go package as ${f}`;
    const stem = stemOf(f);
    if (stem.length < 2) continue;
    const s = stem.toLowerCase();
    if (tBase.startsWith(`${s}.`) || tBase.startsWith(`${s}_test`) || tBase.startsWith(`test_${s}.`) || tBase.startsWith(`${s}-test`) || tBase.startsWith(`${s}_spec`)) {
      return `named after ${f}`;
    }
    const jsImport = new RegExp(`(?:from\\s+|require\\(\\s*|import\\(\\s*)['"\`][^'"\`]*\\b${escapeRe(stem)}(?:/index)?(?:\\.[cm]?[jt]sx?)?['"\`]`);
    if (jsImport.test(content)) return `imports ${f}`;
    const pyImport = new RegExp(`^\\s*(?:from\\s+[\\w.]*\\b${escapeRe(stem)}\\b|import\\s+[\\w.]*\\b${escapeRe(stem)}\\b)`, 'm');
    if (f.endsWith('.py') && pyImport.test(content)) return `imports ${f}`;
    if (f.endsWith('.rs') && new RegExp(`\\b${escapeRe(stem)}::`).test(content)) return `uses ${f}`;
  }
  return null;
}

export interface KeptTestsInput {
  repo: GitRepo;
  baseSha: string;
  acceptedSha: string;
  /** Repo-relative files the AI wrote in the original task. */
  taskFiles: readonly string[];
  /** Other commits landed between base and accepted: then only related test files count. */
  interveningCommits: number;
  testFilePattern?: string;
}

export function keptTests(i: KeptTestsInput): HistoryTestFile[] {
  const base = i.repo.readCommit(i.baseSha);
  const acc = i.repo.readCommit(i.acceptedSha);
  const out: HistoryTestFile[] = [];
  for (const ch of diffTrees(i.repo, base.tree, acc.tree)) {
    if (ch.status === 'D' || !ch.newSha || !isTestFile(ch.path, i.testFilePattern)) continue;
    const content = textOf(i.repo, ch.newSha);
    if (content === null) continue;
    let reason = ch.status === 'A' ? 'added with the accepted result' : 'changed with the accepted result';
    if (i.interveningCommits > 0) {
      const rel = relation(ch.path, content, i.taskFiles);
      if (!rel) continue;
      reason += ` (${rel})`;
    }
    out.push({ path: ch.path, content, commit: i.acceptedSha, committedAt: new Date(acc.committerTime * 1000).toISOString(), reason });
    if (out.length >= MAX_TEST_FILES) break;
  }
  return out;
}

export interface FutureTestsInput {
  repo: GitRepo;
  /** Current trunk tip. */
  trunkSha: string;
  acceptedSha: string;
  taskFiles: readonly string[];
  windowDays?: number;
  testFilePattern?: string;
}

export interface FutureTestsResult {
  files: HistoryTestFile[];
  /** Trunk commits inside the window that were looked at. */
  commitsScanned: number;
  note: string | null;
}

export function futureTests(i: FutureTestsInput): FutureTestsResult {
  const acc = i.repo.readCommit(i.acceptedSha);
  const until = acc.committerTime + (i.windowDays ?? FUTURE_WINDOW_DAYS) * 86_400;
  const history = i.repo.firstParentHistory(i.trunkSha, { stopBefore: acc.committerTime });
  const at = history.findIndex((c) => c.sha === i.acceptedSha);
  if (at === -1) {
    return { files: [], commitsScanned: 0, note: 'the accepted commit is not on the first-parent trunk history (merged from a branch?); future tests not searched' };
  }
  const later = history.slice(0, at).reverse().filter((c) => c.committerTime <= until);
  const accTree = acc.tree;
  const seen = new Set<string>();
  const out: HistoryTestFile[] = [];
  for (const c of later) {
    const parentTree = c.parents[0] ? i.repo.readCommit(c.parents[0]).tree : null;
    for (const ch of diffTrees(i.repo, parentTree, c.tree)) {
      if (ch.status === 'D' || !ch.newSha || seen.has(ch.path) || !isTestFile(ch.path, i.testFilePattern)) continue;
      seen.add(ch.path);
      if (i.repo.blobShaInTree(accTree, ch.path) === ch.newSha) continue;
      const content = textOf(i.repo, ch.newSha);
      if (content === null) continue;
      const rel = relation(ch.path, content, i.taskFiles);
      if (!rel) continue;
      out.push({ path: ch.path, content, commit: c.sha, committedAt: new Date(c.committerTime * 1000).toISOString(), reason: `${ch.status === 'A' ? 'added' : 'changed'} later on trunk; ${rel}` });
      if (out.length >= MAX_TEST_FILES) break;
    }
    if (out.length >= MAX_TEST_FILES) break;
  }
  return {
    files: out,
    commitsScanned: later.length,
    note: later.length === 0 ? `no trunk commits in the ${i.windowDays ?? FUTURE_WINDOW_DAYS} days after the accepted result yet` : null,
  };
}

/** FileReader over one commit, for detection without a checkout (dry-run). */
export function commitReader(repo: GitRepo, commitSha: string): FileReader {
  const tree = repo.readCommit(commitSha).tree;
  return {
    read(path) {
      const sha = repo.blobShaInTree(tree, path);
      if (!sha) return null;
      const buf = repo.readBlob(sha);
      return buf.length > 2_000_000 ? null : buf.toString('utf8');
    },
    exists(path) {
      return repo.blobShaInTree(tree, path) !== null;
    },
  };
}
