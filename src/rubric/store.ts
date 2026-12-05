/**
 * Rubric files and the texts the rubric is learned from. Local file reads
 * only (no network, no subprocess): safe under the offline guard.
 *
 * Rubric file: ~/.benchstick/rubrics/<folder-name>-<hash>.json, one per
 * project. Edit it freely: change "text", "weight", set "enabled": false, or
 * add items with "source": "user". Re-learning keeps your edits.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { instructionFilesFor } from '../signals/instructions.ts';
import { pathKey } from '../paths.ts';
import { classifyFollowUp } from '../signals/corrections.ts';
import type { StoredTask } from '../store/db.ts';
import { itemId, rubricVersion, type InstructionText, type Rubric, type RubricItem } from './learn.ts';

export class RubricFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RubricFileError';
  }
}

export function rubricPath(dir: string, project: string): string {
  const abs = resolve(project);
  const slug = (basename(abs) || 'root').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
  const h = createHash('sha256').update(abs).digest('hex').slice(0, 8);
  return join(dir, `${slug}-${h}.json`);
}

export function loadRubric(path: string): Rubric | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new RubricFileError(`${path}: not valid JSON (${(err as Error).message})`);
  }
  const r = raw as Partial<Rubric>;
  if (typeof r !== 'object' || r === null || !Array.isArray(r.items) || typeof r.project !== 'string') {
    throw new RubricFileError(`${path}: expected { "project": ..., "items": [...] }`);
  }
  const items: RubricItem[] = r.items.map((x, i) => {
    const it = x as Partial<RubricItem>;
    if (typeof it.text !== 'string' || it.text.trim() === '') throw new RubricFileError(`${path}: items[${i}].text must be a non-empty string`);
    const source = it.source ?? 'user';
    if (!['instruction', 'correction', 'override', 'user'].includes(source)) throw new RubricFileError(`${path}: items[${i}].source is not valid`);
    const weight = it.weight ?? 1;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) throw new RubricFileError(`${path}: items[${i}].weight must be a number >= 0`);
    return {
      id: typeof it.id === 'string' && it.id ? it.id : itemId(it.text),
      text: it.text,
      source,
      evidence: Array.isArray(it.evidence) ? it.evidence.filter((e): e is string => typeof e === 'string') : [],
      weight,
      enabled: it.enabled !== false,
    };
  });
  return { project: r.project, learnedAt: typeof r.learnedAt === 'string' ? r.learnedAt : '', version: rubricVersion(items), items, notes: Array.isArray(r.notes) ? r.notes.filter((n): n is string => typeof n === 'string') : [] };
}

export function saveRubric(path: string, r: Rubric): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(r, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** Claude Code keeps per-project memory under ~/.claude/projects/<path with / -> ->/memory/. */
function claudeProjectDir(project: string, claudeDir: string): string {
  return join(claudeDir, 'projects', resolve(project).replace(/[^A-Za-z0-9]/g, '-'));
}

/** Instruction + memory files that exist for a project (P1's list plus other tools' files). */
export function instructionTexts(project: string, opts: { home?: string; claudeConfigDir?: string } = {}): InstructionText[] {
  const home = opts.home ?? homedir();
  const claudeDir = opts.claudeConfigDir ?? join(home, '.claude');
  const files = new Set(instructionFilesFor(project, { home, claudeConfigDir: claudeDir }));
  const root = resolve(project);
  for (const f of ['AGENTS.md', 'GEMINI.md', '.cursorrules', '.windsurfrules', '.github/copilot-instructions.md', 'CONVENTIONS.md']) files.add(join(root, f));
  for (const dir of [join(root, '.cursor', 'rules'), join(claudeProjectDir(project, claudeDir), 'memory')]) {
    try {
      for (const n of readdirSync(dir).sort()) if (/\.(md|mdc|txt)$/i.test(n)) files.add(join(dir, n));
    } catch {
      // absent
    }
  }
  const out: InstructionText[] = [];
  for (const f of files) {
    try {
      const st = statSync(f);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      out.push({ path: f, text: readFileSync(f, 'utf8') });
    } catch {
      // absent
    }
  }
  return out;
}

/** Follow-up messages classified as corrections, from scanned tasks of this project. */
export function correctionTexts(tasks: readonly StoredTask[], project: string): string[] {
  const root = pathKey(resolve(project));
  const out: string[] = [];
  for (const st of tasks) {
    if (!st.projectPath || pathKey(resolve(st.projectPath)) !== root) continue;
    if (st.signals.correctionsMeasured === false) continue;
    let first = true;
    let askedQuestion = false;
    for (const e of st.task.events) {
      if (e.kind === 'assistant' && !e.isSidechain) askedQuestion = /\?\s*$/.test(e.text.trim());
      if (e.kind !== 'user_prompt' || e.isSidechain) continue;
      if (first) {
        first = false;
        continue;
      }
      if (classifyFollowUp(e.text, { assistantAskedQuestion: askedQuestion }) === 'correction') out.push(e.text);
    }
  }
  return out;
}
