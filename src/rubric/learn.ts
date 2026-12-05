/**
 * Your taste, as a rubric the judges score against. Learned per project from
 * three sources, plus anything you add yourself:
 *
 *  1. Instruction and memory files (CLAUDE.md, CLAUDE.local.md, AGENTS.md,
 *     GEMINI.md, .cursorrules, .cursor/rules/*.mdc,
 *     .github/copilot-instructions.md, Claude Code's per-project memory
 *     folder): bullet points and sentences that state a preference
 *     ("always / never / don't / avoid / prefer / keep / use ... instead").
 *     Code fences and headings are skipped.
 *  2. Past corrections: follow-up messages P0 classified as corrections
 *     ("no, keep the accent colour", "too many comments"). Similar ones are
 *     grouped; a group counts when you said it at least twice, or once with
 *     a general word (always, never, don't, stop, instead, keep, too).
 *  3. Your judge overrides with a note: when you overrule the panel and say
 *     why, the note becomes a rubric item with the highest weight.
 *  4. Items you add or edit in the rubric file (source "user") are kept as
 *     they are on every re-learn; items you switch off stay off.
 *
 * Pure: callers pass the texts in. English-only, like the correction
 * detector. This is extraction, not understanding: expect some items that
 * are about process, not taste. Edit the file; your edits win.
 */
import { createHash } from 'node:crypto';

export type RubricSource = 'instruction' | 'correction' | 'override' | 'user';

export interface RubricItem {
  id: string;
  text: string;
  source: RubricSource;
  /** Where it came from: file:line, or example corrections. */
  evidence: string[];
  weight: number;
  enabled: boolean;
}

export interface Rubric {
  project: string;
  learnedAt: string;
  /** Hash of the enabled items: judge results record which rubric they used. */
  version: string;
  items: RubricItem[];
  notes: string[];
}

export interface InstructionText {
  path: string;
  text: string;
}

export const MAX_INSTRUCTION_ITEMS = 40;
export const MAX_CORRECTION_ITEMS = 20;
/** How many items a judge sees (highest weight first). */
export const MAX_JUDGE_ITEMS = 25;

const PREFERENCE = /\b(?:always|never|don'?t|do not|avoid|prefer|instead of|keep|must|should|no more than|at most|only use|use\s+\S+\s+(?:for|instead|over|rather))\b/i;
const GENERAL_WORDS = /\b(?:always|never|don'?t|do not|stop|instead|keep|too (?:many|much|long|verbose)|again)\b/i;
const STOP = new Set('a an the to of and or in on for with is are be it this that you your i me my we please just can could would should do does not no dont'.split(' '));

export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[`*_>#]/g, '').replace(/\s+/g, ' ').trim();
}

export function itemId(text: string): string {
  return createHash('sha256').update(normalizeText(text)).digest('hex').slice(0, 10);
}

/** Preference statements in one instruction file. */
export function extractPreferences(file: InstructionText): Array<{ text: string; evidence: string }> {
  const out: Array<{ text: string; evidence: string }> = [];
  let fence = false;
  let frontMatter = false;
  file.text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (i === 0 && line === '---') {
      frontMatter = true;
      return;
    }
    if (frontMatter) {
      if (line === '---') frontMatter = false;
      return;
    }
    if (/^(```|~~~)/.test(line)) {
      fence = !fence;
      return;
    }
    if (fence || line === '' || line.startsWith('#') || line.startsWith('|') || line.startsWith('<!--')) return;
    const body = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\[[ x]\]\s+/i, '').trim();
    if (body.length < 8 || body.length > 240) return;
    if (!PREFERENCE.test(body)) return;
    out.push({ text: body, evidence: `${file.path}:${i + 1}` });
  });
  return out;
}

function tokens(s: string): Set<string> {
  return new Set(
    normalizeText(s)
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(' ')
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Group similar corrections (token Jaccard >= 0.4). Returns groups, biggest first. */
export function groupCorrections(texts: readonly string[]): string[][] {
  const groups: Array<{ toks: Set<string>; texts: string[] }> = [];
  for (const t of texts) {
    const s = t.trim();
    if (s.length < 4) continue;
    const tk = tokens(s);
    const g = groups.find((x) => jaccard(x.toks, tk) >= 0.4);
    if (g) {
      g.texts.push(s);
      for (const w of tk) g.toks.add(w);
    } else groups.push({ toks: tk, texts: [s] });
  }
  return groups.map((g) => g.texts).sort((a, b) => b.length - a.length);
}

const shorten = (s: string, n = 200): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
};

export interface LearnInput {
  project: string;
  instructions: readonly InstructionText[];
  /** Follow-up messages classified as corrections, for this project. */
  corrections: readonly string[];
  /** Notes you gave when overriding the judge panel. */
  overrideNotes: readonly string[];
  /** The rubric file as it is now (your edits are kept). */
  existing?: Rubric | null;
  now?: Date;
}

export function rubricVersion(items: readonly RubricItem[]): string {
  const enabled = items.filter((i) => i.enabled).map((i) => `${i.id}:${i.weight}:${i.text}`);
  return createHash('sha256').update(enabled.join('\n')).digest('hex').slice(0, 12);
}

export function learnRubric(i: LearnInput): Rubric {
  const items = new Map<string, RubricItem>();
  const notes: string[] = [];
  const put = (it: RubricItem): void => {
    const prev = items.get(it.id);
    if (prev) {
      prev.weight = Math.max(prev.weight, it.weight);
      for (const e of it.evidence) if (!prev.evidence.includes(e)) prev.evidence.push(e);
    } else items.set(it.id, it);
  };

  let instr = 0;
  for (const f of i.instructions) {
    for (const p of extractPreferences(f)) {
      if (instr >= MAX_INSTRUCTION_ITEMS && !items.has(itemId(p.text))) continue;
      if (!items.has(itemId(p.text))) instr++;
      put({ id: itemId(p.text), text: p.text, source: 'instruction', evidence: [p.evidence], weight: 1, enabled: true });
    }
  }
  if (i.instructions.length === 0) notes.push('no instruction or memory files found for this project');

  let corr = 0;
  for (const g of groupCorrections(i.corrections)) {
    if (corr >= MAX_CORRECTION_ITEMS) break;
    const example = [...g].sort((a, b) => a.length - b.length)[0] as string;
    if (g.length < 2 && !GENERAL_WORDS.test(example)) continue;
    const text = g.length > 1 ? `You corrected this ${g.length} times: "${shorten(example, 160)}"` : `You corrected: "${shorten(example, 160)}"`;
    put({ id: itemId(`correction:${normalizeText(example)}`), text, source: 'correction', evidence: g.slice(0, 5).map((x) => shorten(x, 120)), weight: g.length > 1 ? Math.min(3, 1 + g.length / 3) : 0.5, enabled: true });
    corr++;
  }
  if (i.corrections.length === 0) notes.push('no past corrections in this project (or none in English)');

  for (const n of i.overrideNotes) {
    if (n.trim().length < 3) continue;
    put({ id: itemId(`override:${n}`), text: shorten(n), source: 'override', evidence: ['your judge override'], weight: 3, enabled: true });
  }

  // Your edits win: user items kept as they are; switched-off items stay off; edited weights stay.
  for (const e of i.existing?.items ?? []) {
    if (e.source === 'user') {
      items.set(e.id, { ...e });
      continue;
    }
    const cur = items.get(e.id);
    if (cur) {
      cur.enabled = e.enabled;
      cur.weight = e.weight;
    }
  }
  const list = [...items.values()].sort((a, b) => b.weight - a.weight || a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
  return { project: i.project, learnedAt: (i.now ?? new Date()).toISOString(), version: rubricVersion(list), items: list, notes };
}

/** The items a judge sees: enabled, highest weight first, capped. */
export function judgeItems(r: Rubric | null, max = MAX_JUDGE_ITEMS): RubricItem[] {
  if (!r) return [];
  return r.items.filter((i) => i.enabled).slice(0, max);
}
