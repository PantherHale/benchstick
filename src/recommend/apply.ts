/**
 * `benchstick apply`: write per-project model settings for the coding tools
 * you use, from the recommendation cards. Offline; touches only the files it
 * shows you.
 *
 * Safety, in order:
 *  1. planApply() is pure: it computes every file change and a diff, writes nothing.
 *  2. The command prints the diffs. Nothing is written unless you pass --yes
 *     or answer "y" at the prompt (a non-interactive run without --yes writes nothing).
 *  3. executeApply() copies every file it is about to change into
 *     ~/.benchstick/backups/<id>/ with a manifest (files that did not exist are
 *     recorded as "created"), THEN writes. `benchstick apply --undo <id>`
 *     restores the originals and removes files apply created.
 *  4. Only the one model key is changed; every other setting in the file is kept.
 *     A file that cannot be parsed is never touched.
 *
 * One project has ONE model setting per tool, but recommendations are per
 * task type. By default apply uses the project's "all task types" ranking
 * (your replayed mix for that project); --type picks one type instead.
 *
 * Which files (per project, never your global settings):
 *  - Claude Code : .claude/settings.local.json  { "model": "<id>" }  (the
 *                  personal, git-ignored settings file, so a team repo is not changed)
 *  - Gemini CLI  : .gemini/settings.json        { "model": { "name": "<id>" } }   UNVERIFIED
 *  - Codex CLI   : .codex/config.toml           model = "<id>"                    UNVERIFIED
 *                  (Codex reads project config only for trusted projects)
 * Neutral-arena results (runner "agent") say which MODEL is better, not which
 * tool; apply does not write them unless --allow-model-level, and then only
 * into a tool that can run that model's company.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CellAnswer, ProjectCard } from './answers.ts';
import { ALL, type RankRow } from './rank.ts';

export type ToolId = 'claude-code' | 'codex' | 'gemini-cli';

export interface ToolWriter {
  tool: ToolId;
  label: string;
  /** Path relative to the project root. */
  file: string;
  verified: boolean;
  /** Companies whose models this tool can run. */
  companies: string[];
  /** New file content with the model set; throws on a file it cannot safely edit. */
  update(existing: string | null, model: string): string;
}

function parseJsonObject(existing: string | null, file: string): Record<string, unknown> {
  if (existing === null || existing.trim() === '') return {};
  let v: unknown;
  try {
    v = JSON.parse(existing);
  } catch {
    throw new Error(`${file} is not valid JSON; not touching it.`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${file} is not a JSON object; not touching it.`);
  return v as Record<string, unknown>;
}

export const WRITERS: Record<ToolId, ToolWriter> = {
  'claude-code': {
    tool: 'claude-code',
    label: 'Claude Code',
    file: '.claude/settings.local.json',
    verified: true,
    companies: ['anthropic'],
    update(existing, model) {
      const o = parseJsonObject(existing, this.file);
      o.model = model;
      return JSON.stringify(o, null, 2) + '\n';
    },
  },
  'gemini-cli': {
    tool: 'gemini-cli',
    label: 'Gemini CLI',
    file: '.gemini/settings.json',
    verified: false,
    companies: ['google'],
    update(existing, model) {
      const o = parseJsonObject(existing, this.file);
      if (typeof o.model === 'string') o.model = model;
      else if (o.model && typeof o.model === 'object' && !Array.isArray(o.model)) (o.model as Record<string, unknown>).name = model;
      else o.model = { name: model };
      return JSON.stringify(o, null, 2) + '\n';
    },
  },
  codex: {
    tool: 'codex',
    label: 'Codex CLI',
    file: '.codex/config.toml',
    verified: false,
    companies: ['openai'],
    update(existing, model) {
      const line = `model = ${JSON.stringify(model)}`;
      const lines = existing === null || existing === '' ? [] : existing.replace(/\n$/, '').split('\n');
      const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
      const top = firstTable === -1 ? lines.length : firstTable;
      const at = lines.slice(0, top).findIndex((l) => /^\s*model\s*=/.test(l));
      if (at !== -1) lines[at] = line;
      else lines.splice(0, 0, line);
      return lines.join('\n') + '\n';
    },
  },
};

export const isToolId = (x: string): x is ToolId => x === 'claude-code' || x === 'codex' || x === 'gemini-cli';

export interface FileChange {
  project: string;
  tool: ToolId;
  path: string;
  setup: string;
  model: string;
  before: string | null;
  after: string;
  diff: string;
  /** Unverified file location / key for this tool. */
  unverified: boolean;
}

export interface ApplyPlan {
  changes: FileChange[];
  /** Plain-English reasons for anything not written. */
  skipped: string[];
  /** One line per project: which cell the decision came from. */
  basis: string[];
}

/**
 * Fingerprint of exactly what a plan would write (paths, current contents and
 * new contents). The MCP server shows a plan, then asks for it to be applied
 * with `--expect-plan HASH`: if anything changed in between (new grades, a
 * settings file edited), the hash differs and nothing is written.
 */
export function planHash(plan: ApplyPlan): string {
  const h = createHash('sha256');
  h.update(JSON.stringify(plan.changes.map((c) => [c.path, c.before, c.after])));
  return h.digest('hex').slice(0, 32);
}

// ------------------------------------------------------------------ diff

/** Minimal line diff (LCS). Settings files are small, so O(n*m) is fine. */
export function lineDiff(before: string | null, after: string, path: string): string {
  const a = before === null ? [] : before.replace(/\n$/, '').split('\n');
  const b = after.replace(/\n$/, '').split('\n');
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: string[] = [`--- ${before === null ? '/dev/null' : path}`, `+++ ${path}`];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i]![j + 1]! > dp[i + 1]![j]!)) out.push(`+ ${b[j++]}`);
    else out.push(`- ${a[i++]}`);
  }
  return out.join('\n');
}

// ------------------------------------------------------------------ plan

export interface PlanOptions {
  /** Task type to decide from; default the project's "all types" cell. */
  taskType?: string;
  /** 'value' (default): the cheaper good-enough setup when there is one. 'quality': only a clearly best setup. */
  prefer?: 'value' | 'quality';
  allowModelLevel?: boolean;
  /** project key -> tools you used there (from scanned logs). */
  toolsUsed?: Map<string, Set<string>>;
  /** Read a file; null when missing. Injected for tests. */
  read?: (path: string) => string | null;
  /** Project directory exists? Injected for tests. */
  dirExists?: (path: string) => boolean;
}

const defaultRead = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);

function pickAnswer(card: ProjectCard, opts: PlanOptions): CellAnswer | null {
  const type = opts.taskType ?? ALL;
  const levels = opts.allowModelLevel ? ['setup', 'model'] : ['setup'];
  for (const lv of levels) {
    const a = card.levels.find((l) => l.level === lv)?.answers.find((x) => x.cell.taskType === type);
    if (a) return a;
  }
  return null;
}

function chosen(a: CellAnswer, prefer: 'value' | 'quality'): RankRow | null {
  if (prefer === 'quality') return a.status === 'clear-best' ? a.best : null;
  return a.recommended;
}

/** Tool a ranked setup runs in; the neutral agent has none (model level). */
function toolOf(r: RankRow): ToolId | null {
  return isToolId(r.runner) ? r.runner : null;
}

export function planApply(cards: readonly ProjectCard[], opts: PlanOptions = {}): ApplyPlan {
  const read = opts.read ?? defaultRead;
  const dirExists = opts.dirExists ?? existsSync;
  const prefer = opts.prefer ?? 'value';
  const changes: FileChange[] = [];
  const skipped: string[] = [];
  const basis: string[] = [];
  for (const card of cards) {
    const name = card.projectLabel;
    if (!dirExists(card.project)) {
      skipped.push(`${name}: project folder ${card.project} not found on this machine.`);
      continue;
    }
    const answer = pickAnswer(card, opts);
    if (!answer) {
      skipped.push(`${name}: no graded real-tool results${opts.taskType ? ` for ${opts.taskType}` : ''}${opts.allowModelLevel ? '' : ' (neutral-arena results need --allow-model-level)'}.`);
      continue;
    }
    const pick = chosen(answer, prefer);
    if (!pick) {
      skipped.push(`${name}: ${answer.sentence} Nothing to apply${prefer === 'quality' ? ' (--prefer quality needs a clearly best setup)' : ''}.`);
      continue;
    }
    const level = answer.cell.level;
    basis.push(`${name}: ${answer.sentence} [${level === 'model' ? 'neutral-arena level' : 'real-tool level'}]`);
    const used = opts.toolsUsed?.get(card.project) ?? new Set<string>();
    const targets = new Set<ToolId>([...used].filter(isToolId));
    const pickTool = toolOf(pick);
    if (pickTool) targets.add(pickTool);
    if (targets.size === 0) {
      skipped.push(`${name}: ${pick.id} is a neutral-arena result and you use no tool apply can configure in this project.`);
      continue;
    }
    for (const tool of [...targets].sort()) {
      const w = WRITERS[tool];
      let row: RankRow | null = null;
      if (pickTool === tool) row = pick;
      else if (pickTool === null && w.companies.includes(pick.company)) row = pick; // model-level: same model in your tool
      else row = answer.topGroup.find((r) => toolOf(r) === tool) ?? null;
      if (!row) {
        const anyOfTool = answer.cell.rows.find((r) => toolOf(r) === tool);
        skipped.push(
          anyOfTool
            ? `${name} / ${w.label}: every ${w.label} setup was clearly worse than ${answer.best?.id}; consider switching tool rather than model.`
            : `${name} / ${w.label}: no ${w.label} setup was graded here, so there is nothing to recommend for it.`,
        );
        continue;
      }
      const path = join(card.project, w.file);
      const before = read(path);
      let after: string;
      try {
        after = w.update(before, row.model);
      } catch (err) {
        skipped.push(`${name} / ${w.label}: ${(err as Error).message}`);
        continue;
      }
      if (before === after) {
        skipped.push(`${name} / ${w.label}: already set to ${row.model}.`);
        continue;
      }
      changes.push({ project: card.project, tool, path, setup: row.id, model: row.model, before, after, diff: lineDiff(before, after, path), unverified: !w.verified });
    }
  }
  return { changes, skipped, basis };
}

// --------------------------------------------------------------- execute

export interface BackupEntry {
  path: string;
  /** Backup copy, or null when apply created the file. */
  backup: string | null;
}

export interface BackupManifest {
  id: string;
  createdAt: string;
  entries: BackupEntry[];
}

/**
 * Back up every target, then write. Re-reads each file first: if it changed
 * since the plan was shown, nothing is written (the diff you approved would
 * no longer be the change made).
 */
export function executeApply(plan: ApplyPlan, backupsRoot: string, now: Date = new Date()): BackupManifest {
  for (const c of plan.changes) {
    const current = existsSync(c.path) ? readFileSync(c.path, 'utf8') : null;
    if (current !== c.before) throw new Error(`${c.path} changed after the diff was shown; nothing was written. Run apply again.`);
  }
  const id = now.toISOString().replace(/[:.]/g, '-');
  const dir = join(backupsRoot, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries: BackupEntry[] = plan.changes.map((c, i) => {
    if (c.before === null) return { path: c.path, backup: null };
    const b = join(dir, `${i}-${c.tool}${c.path.endsWith('.toml') ? '.toml' : '.json'}`);
    copyFileSync(c.path, b);
    return { path: c.path, backup: b };
  });
  const manifest: BackupManifest = { id, createdAt: now.toISOString(), entries };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  for (const c of plan.changes) {
    mkdirSync(dirname(c.path), { recursive: true });
    writeFileSync(c.path, c.after);
  }
  return manifest;
}

/** Restore originals from a backup; files apply created are removed. */
export function undoApply(backupsRoot: string, id: string): string[] {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Bad backup id "${id}".`);
  const file = join(backupsRoot, id, 'manifest.json');
  if (!existsSync(file)) throw new Error(`No backup "${id}" in ${backupsRoot}.`);
  const m = JSON.parse(readFileSync(file, 'utf8')) as BackupManifest;
  const done: string[] = [];
  for (const e of m.entries) {
    if (e.backup === null) {
      if (existsSync(e.path)) rmSync(e.path);
      done.push(`removed ${e.path}`);
    } else {
      copyFileSync(e.backup, e.path);
      done.push(`restored ${e.path}`);
    }
  }
  return done;
}
