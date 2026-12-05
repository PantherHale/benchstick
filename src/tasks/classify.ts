/**
 * Task type + difficulty band.
 *
 * Observational data is biased: people give harder tasks to stronger models.
 * The report therefore compares setups only WITHIN the same type + band.
 * This file decides both. It is a transparent heuristic; every decision
 * carries the reasons that produced it so a reader can check it.
 *
 * TYPE comes from three kinds of evidence, scored and summed:
 *   1. Keywords in the opening prompt (weight 2 per category hit) and in
 *      follow-up prompts (weight 1). English only: for prompts detected as
 *      non-English (src/tasks/language.ts) keywords are skipped and the type
 *      rests on file/tool evidence, with confidence 'low'.
 *   2. Files the AI wrote (weight up to 3): test files -> tests, docs files ->
 *      docs, UI files -> ui, CI/container/IaC files -> infra, .lua/.luau -> game.
 *      "Wrote" covers the Edit/Write tools AND files written through shell
 *      commands (heredocs, sed -i, edit scripts, PowerShell Set-Content; see
 *      shell-writes.ts), because agents often write code that way.
 *   3. Tool profile: a task that wrote no files is research or review, never
 *      a build/fix type.
 * Highest score wins; ties are broken by TYPE_PRIORITY. Nothing matched ->
 * 'feature' if files were written, 'research' if not.
 *
 * DIFFICULTY BAND uses the size of what was written, NOT turns, time or cost.
 * Turns/time/cost are outcomes: a model that struggles takes more turns, which
 * would push its tasks into a "harder" band and flatter it. Size is less
 * outcome-dependent but not free of it (a model that rewrites a lot adds more
 * distinct lines), so bands are coarse:
 *   no-code : no files written (research, review, Q&A)
 *   small   : 1 file  and <= 40 added lines
 *   medium  : <= 4 files and <= 250 added lines
 *   large   : anything bigger
 * Each of files and lines gives a level; the band is the higher one.
 */
import type { Task } from '../types.ts';
import { extractAiEdits, filesWrittenOk } from './edits.ts';
import { isTempOrDevice, sameFileAsAny, taskShellWrites } from './shell-writes.ts';
import { detectLanguage, type PromptLanguage } from './language.ts';

export type TaskType =
  | 'ui'
  | 'bugfix'
  | 'feature'
  | 'refactor'
  | 'tests'
  | 'docs'
  | 'infra'
  | 'research'
  | 'review'
  | 'game';

export const TASK_TYPES: readonly TaskType[] = [
  'ui', 'bugfix', 'feature', 'refactor', 'tests', 'docs', 'infra', 'research', 'review', 'game',
];

export const TASK_TYPE_LABELS: Record<TaskType, string> = {
  ui: 'UI build',
  bugfix: 'Bug fix',
  feature: 'Feature',
  refactor: 'Refactor',
  tests: 'Tests',
  docs: 'Docs',
  infra: 'Infra / CI',
  research: 'Research / Q&A',
  review: 'Review',
  game: 'Game / Luau',
};

export type DifficultyBand = 'no-code' | 'small' | 'medium' | 'large';
export const BANDS: readonly DifficultyBand[] = ['no-code', 'small', 'medium', 'large'];

export interface TaskClassification {
  type: TaskType;
  band: DifficultyBand;
  /** 'high' when two kinds of evidence agree, 'low' when the type is a fallback or only weak evidence. */
  confidence: 'high' | 'medium' | 'low';
  /** Language of the opening prompt. */
  language: PromptLanguage;
  filesWritten: number;
  /** Distinct non-blank lines added by successful writes. */
  linesAdded: number;
  /** Human-readable evidence, e.g. "prompt: 'fix'", "files: 3/3 test files". */
  reasons: string[];
}

/** Tie-break order: more specific types first. */
const TYPE_PRIORITY: readonly TaskType[] = [
  'game', 'tests', 'docs', 'infra', 'review', 'bugfix', 'refactor', 'ui', 'research', 'feature',
];

interface KeywordRule {
  type: TaskType;
  re: RegExp;
}

const KEYWORDS: KeywordRule[] = [
  { type: 'bugfix', re: /\b(?:fix(?:es|ed|ing)?|bug(?:s|gy)?|broken|crash(?:es|ed|ing)?|error|exception|regression|fails?|failing|doesn't work|does not work|not working|stack ?trace|traceback|issue)\b/ },
  { type: 'refactor', re: /\b(?:refactor\w*|rename|clean ?up|restructur\w*|reorganiz\w*|simplif\w*|extract (?:a |the )?(?:function|method|component|module|class)|dedupe|deduplicate|split (?:up |into )|move \w+ (?:to|into))\b/ },
  { type: 'ui', re: /\b(?:ui|ux|button|page|layout|css|styl(?:e|es|ing)|component|screen|modal|dialog|dark mode|responsive|navbar|sidebar|header|footer|font|colou?r|animation|tailwind|figma|design|landing page|dashboard|form)\b/ },
  { type: 'tests', re: /\b(?:tests?|testing|unit tests?|e2e|spec|coverage|jest|vitest|pytest|mocha|playwright|cypress|test suite|fixtures?)\b/ },
  { type: 'docs', re: /\b(?:readme|docs?|documentation|docstrings?|changelog|comments?|jsdoc|tutorial|guide)\b/ },
  { type: 'infra', re: /\b(?:deploy\w*|docker\w*|ci|cd|pipeline|github actions?|workflow|kubernetes|k8s|terraform|helm|nginx|vercel|netlify|aws|gcp|azure|env(?:ironment)? var\w*|bump|upgrade (?:the )?(?:deps|dependencies)|lockfile|build script|makefile)\b/ },
  { type: 'research', re: /\b(?:explain|how does|how do|why does|why is|what is|what does|investigate|find out|look into|figure out|research|compare|understand|summari[sz]e)\b/ },
  { type: 'review', re: /\b(?:review|audit|code review|pr review|look over|check (?:my|the|this) (?:code|pr|diff|changes))\b/ },
  { type: 'game', re: /\b(?:roblox|luau|lua|game|unity|godot|unreal|sprite|gameplay|npc|level design|player)\b/ },
  { type: 'feature', re: /\b(?:add|implement|build|create|support|introduce|make (?:a|an|it)|new (?:feature|endpoint|command|page))\b/ },
];

const TEST_FILE = /(?:^|[\\/])(?:tests?|__tests__|spec|e2e)[\\/]|[._-](?:test|spec)\.[a-z0-9]+$|(?:^|[\\/])test_[^\\/]+\.py$|_test\.(?:go|py|rb)$/i;
const DOCS_FILE = /\.(?:md|mdx|rst|adoc|txt)$|(?:^|[\\/])docs?[\\/]/i;
const UI_FILE = /\.(?:tsx|jsx|vue|svelte|css|scss|sass|less|html|astro)$/i;
const INFRA_FILE = /(?:^|[\\/])(?:Dockerfile[^\\/]*|docker-compose[^\\/]*|\.dockerignore|Makefile|Procfile|\.github[\\/]workflows[\\/][^\\/]+|\.gitlab-ci\.yml|Jenkinsfile|vercel\.json|netlify\.toml|fly\.toml|[^\\/]+\.tf|[^\\/]+\.tfvars|k8s[\\/][^\\/]+|helm[\\/][^\\/]+|\.env[^\\/]*)$/i;
const GAME_FILE = /\.(?:lua|luau|rbxm|rbxl|gd|unity|prefab)$/i;

function fileCategory(path: string): TaskType | null {
  if (GAME_FILE.test(path)) return 'game';
  if (TEST_FILE.test(path)) return 'tests';
  if (INFRA_FILE.test(path)) return 'infra';
  if (DOCS_FILE.test(path)) return 'docs';
  if (UI_FILE.test(path)) return 'ui';
  return null;
}

/**
 * Files that are not the work asked for: the agent's own notes (a skill's
 * ledger, Claude Code's memory and plan files) and throwaway files (temp
 * folders, a `tmp` part in the name such as x.tmp.mjs or .tmp-shots.mjs, and
 * zz-prefixed probes). They are left out of the type and the size, so a
 * question answered with a ledger note stays a question and a debugging probe
 * does not make a fix "large". "temp" and "scratch" in a name are not enough
 * (temp_sensor.py, scratch.py can be the work).
 */
const AGENT_NOTES = /(?:^|\/)[^/]*ledger[^/]*\.md$|(?:^|\/)memory\.md$|(?:^|\/)\.claude\/(?:projects\/[^/]+\/memory|plans)\//i;
const THROWAWAY_NAME = /(?:^|[._-])tmp(?:[._-]|$)|^zz[-_]/i;

export function isWorkFile(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  const base = p.split('/').pop() ?? '';
  return !AGENT_NOTES.test(p) && !THROWAWAY_NAME.test(base) && !isTempOrDevice(p);
}

function levelOfFiles(n: number): 1 | 2 | 3 {
  return n <= 1 ? 1 : n <= 4 ? 2 : 3;
}
function levelOfLines(n: number): 1 | 2 | 3 {
  return n <= 40 ? 1 : n <= 250 ? 2 : 3;
}
const LEVEL_BAND: Record<1 | 2 | 3, DifficultyBand> = { 1: 'small', 2: 'medium', 3: 'large' };

export function difficultyBand(filesWritten: number, linesAdded: number): DifficultyBand {
  if (filesWritten === 0) return 'no-code';
  return LEVEL_BAND[Math.max(levelOfFiles(filesWritten), levelOfLines(linesAdded)) as 1 | 2 | 3];
}

function normalizePrompt(text: string): string {
  return text
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, ' ')
    .toLowerCase()
    .replace(/[’‘]/g, "'");
}

/** Opening prompt and follow-up prompt texts (main chain, human, not slash commands). */
function promptsOf(task: Task): { opening: string; followUps: string[] } {
  let opening: string | null = null;
  const followUps: string[] = [];
  for (const e of task.events) {
    if (e.kind !== 'user_prompt' || e.isSidechain) continue;
    if (opening === null) {
      if (e.slashCommand !== null && e.text.trim() === e.slashCommand) continue;
      opening = e.text;
    } else if (e.slashCommand === null) {
      followUps.push(e.text);
    }
  }
  return { opening: opening ?? task.prompt, followUps };
}

export interface ClassifyOptions {
  /** The project folder the session ran in: places relative shell writes, so one file is not counted twice. */
  cwd?: string | null;
}

export function classifyTask(task: Task, opts: ClassifyOptions = {}): TaskClassification {
  const reasons: string[] = [];
  const scores = new Map<TaskType, number>();
  const bump = (t: TaskType, w: number): void => {
    scores.set(t, (scores.get(t) ?? 0) + w);
  };

  const { opening, followUps } = promptsOf(task);
  const language = detectLanguage(opening);

  // 1. keywords
  let keywordKinds = 0;
  if (language !== 'other') {
    const open = normalizePrompt(opening);
    for (const k of KEYWORDS) {
      const m = k.re.exec(open);
      if (m) {
        bump(k.type, 2);
        keywordKinds++;
        reasons.push(`prompt: '${m[0]}' -> ${k.type}`);
      }
    }
    for (const f of followUps) {
      if (detectLanguage(f) === 'other') continue;
      const text = normalizePrompt(f);
      for (const k of KEYWORDS) if (k.re.test(text)) bump(k.type, 1);
    }
  } else {
    reasons.push('prompt is not English: keyword evidence skipped');
  }

  // 2. files (tools, then shell commands that wrote other files), without notes and throwaway files
  const allToolFiles = filesWrittenOk(task);
  const allShell = taskShellWrites(task, opts.cwd ?? null).filter((w) => !sameFileAsAny(w.file, allToolFiles));
  const toolFiles = allToolFiles.filter(isWorkFile);
  const shell = allShell.filter((w) => isWorkFile(w.file));
  const files = [...toolFiles, ...shell.map((w) => w.file)];
  if (shell.length > 0) reasons.push(`shell commands wrote ${shell.length} file${shell.length === 1 ? '' : 's'}`);
  const leftOut = allToolFiles.length + allShell.length - files.length;
  if (leftOut > 0) reasons.push(`left out ${leftOut} note, temp or scratch file${leftOut === 1 ? '' : 's'}`);
  const counts = new Map<TaskType, number>();
  for (const f of files) {
    const c = fileCategory(f);
    if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let fileEvidence = false;
  for (const [cat, n] of counts) {
    const shareOfFiles = n / files.length;
    // Majority of files in one category = strong evidence; some = weak.
    const w = shareOfFiles > 0.5 ? 3 : shareOfFiles >= 0.25 ? 1 : 0;
    if (w > 0) {
      bump(cat, w);
      fileEvidence = true;
      reasons.push(`files: ${n}/${files.length} ${cat} file${n === 1 ? '' : 's'}`);
    }
  }

  // 3. tool profile
  const noCode = files.length === 0;
  if (noCode) {
    reasons.push('no files written');
    for (const t of ['ui', 'bugfix', 'feature', 'refactor', 'tests', 'docs', 'infra', 'game'] as const) scores.delete(t);
    // "fix" questions without edits are investigations.
  }

  let type: TaskType | null = null;
  let best = 0;
  for (const t of TYPE_PRIORITY) {
    const s = scores.get(t) ?? 0;
    if (s > best) {
      best = s;
      type = t;
    }
  }
  let confidence: TaskClassification['confidence'];
  if (type === null) {
    type = noCode ? 'research' : 'feature';
    confidence = 'low';
    reasons.push(`no type evidence: defaulted to ${type}`);
  } else {
    const agree = fileEvidence && keywordKinds > 0 && (counts.get(type) ?? 0) > 0 && scoresFromKeywords(opening, type, language);
    const runnerUp = Math.max(0, ...[...scores].filter(([t]) => t !== type).map(([, s]) => s));
    if (agree) confidence = 'high';
    else if (best - runnerUp >= 2 && language !== 'other') confidence = 'medium';
    else confidence = 'low';
  }

  const lines = new Set<string>();
  for (const e of extractAiEdits(task)) {
    if (!isWorkFile(e.file)) continue;
    for (const l of e.addedLines) {
      const t = l.trim();
      if (t !== '') lines.add(`${e.file}\u0000${t}`);
    }
  }
  for (const w of shell) {
    for (const l of w.lines) {
      const t = l.trim();
      if (t !== '') lines.add(`${w.file}\u0000${t}`);
    }
  }
  const band = difficultyBand(files.length, lines.size);

  return { type, band, confidence, language, filesWritten: files.length, linesAdded: lines.size, reasons };
}

function scoresFromKeywords(opening: string, type: TaskType, language: PromptLanguage): boolean {
  if (language === 'other') return false;
  const text = normalizePrompt(opening);
  return KEYWORDS.some((k) => k.type === type && k.re.test(text));
}

export function stratumKey(c: Pick<TaskClassification, 'type' | 'band'>): string {
  return `${c.type}/${c.band}`;
}

export function stratumLabel(c: Pick<TaskClassification, 'type' | 'band'>): string {
  return `${TASK_TYPE_LABELS[c.type]} · ${c.band}`;
}
