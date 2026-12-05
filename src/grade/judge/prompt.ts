/**
 * The judge prompt and the parser for its answer. One prompt shape for
 * every judge (any company), so judges differ only in the model.
 *
 * The judge sees: the original request, your rubric (numbered R1..Rn), three
 * general criteria, and two anonymous patches labelled "Solution 1" and
 * "Solution 2". It answers with JSON only. Solution numbers are mapped back
 * to setups by the panel (which also swaps the order).
 */
import type { RubricItem } from '../../rubric/learn.ts';
import type { CriterionVote, Winner } from '../types.ts';

export const PROMPT_VERSION = 'judge-v1';

export const GENERAL_CRITERIA: ReadonlyArray<{ id: string; text: string }> = [
  { id: 'G1', text: 'Correctness: does it do what the request asks, without bugs or missing parts?' },
  { id: 'G2', text: 'Scope: does it change only what the request needs (no unrelated edits, no needless files)?' },
  { id: 'G3', text: 'Quality: is it clear, idiomatic and consistent with the surrounding code?' },
];

export const JUDGE_SYSTEM = [
  'You are an impartial senior code reviewer.',
  'Two anonymous solutions to the same coding request are shown as diffs. Decide which one better serves THIS developer:',
  'first the request itself, then the developer\'s own rubric, then general quality.',
  'Rules: the order in which solutions are shown means nothing; longer is not better; do not guess who wrote them;',
  'judge only what the diffs show; if they are equally good, say "tie".',
  'Answer with ONE JSON object and nothing else.',
].join(' ');

export interface JudgePromptInput {
  request: string;
  rubric: readonly RubricItem[];
  solution1: string;
  solution2: string;
}

export function buildJudgePrompt(i: JudgePromptInput): string {
  const rubric = i.rubric.length
    ? i.rubric.map((r, n) => `R${n + 1}. ${r.text.replace(/\s+/g, ' ')}`).join('\n')
    : '(none learned yet: use the general criteria)';
  const ids = [...i.rubric.map((_, n) => `R${n + 1}`), ...GENERAL_CRITERIA.map((g) => g.id)];
  return [
    '## Request',
    i.request.trim(),
    '',
    "## The developer's rubric (from their instruction files, memory and past corrections)",
    rubric,
    '',
    '## General criteria',
    ...GENERAL_CRITERIA.map((g) => `${g.id}. ${g.text}`),
    '',
    '## Solution 1',
    '```diff',
    i.solution1,
    '```',
    '',
    '## Solution 2',
    '```diff',
    i.solution2,
    '```',
    '',
    '## Answer format',
    'Reply with exactly this JSON shape (criteria that do not apply: "n/a"):',
    `{"criteria": [${ids.map((id) => `{"id": "${id}", "winner": "1" | "2" | "tie" | "n/a"}`).slice(0, 2).join(', ')}, ...one entry per criterion id: ${ids.join(', ')}], "winner": "1" | "2" | "tie", "reason": "at most two sentences"}`,
  ].join('\n');
}

/** "1" / "2" / "tie" in their many spellings; null when unreadable. */
export function readWinner(v: unknown): '1' | '2' | 'tie' | 'n/a' | null {
  if (v === 1 || v === 2) return String(v) as '1' | '2';
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/^solution\s*/, '');
  if (s === '1' || s === 'a' || s === 'first') return '1';
  if (s === '2' || s === 'b' || s === 'second') return '2';
  if (s === 'tie' || s === 'equal' || s === 'draw' || s === 'both') return 'tie';
  if (s === 'n/a' || s === 'na' || s === 'none' || s === 'not applicable') return 'n/a';
  return null;
}

/** First balanced {...} in the text that parses as JSON. */
export function firstJsonObject(text: string): Record<string, unknown> | null {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (c === '\\') i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try {
            const v = JSON.parse(text.slice(start, i + 1)) as unknown;
            if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
          } catch {
            // try the next "{"
          }
          break;
        }
      }
    }
  }
  return null;
}

export interface ParsedJudgment {
  winner: '1' | '2' | 'tie';
  criteria: Array<{ id: string; winner: '1' | '2' | 'tie' | 'n/a' }>;
  reason: string;
}

export function parseJudgment(text: string): ParsedJudgment | null {
  const obj = firstJsonObject(text);
  if (!obj) return null;
  const w = readWinner(obj['winner']);
  if (w === null || w === 'n/a') return null;
  const criteria: ParsedJudgment['criteria'] = [];
  if (Array.isArray(obj['criteria'])) {
    for (const c of obj['criteria']) {
      const id = (c as { id?: unknown })?.id;
      const cw = readWinner((c as { winner?: unknown })?.winner);
      if (typeof id === 'string' && cw) criteria.push({ id: id.trim().toUpperCase(), winner: cw });
    }
  }
  const reason = typeof obj['reason'] === 'string' ? obj['reason'].slice(0, 400) : '';
  return { winner: w, criteria, reason };
}

/** Map "1"/"2" back to the pair's a/b given the order shown. */
export function mapBack(w: '1' | '2' | 'tie', order: 'ab' | 'ba'): Winner {
  if (w === 'tie') return 'tie';
  if (order === 'ab') return w === '1' ? 'a' : 'b';
  return w === '1' ? 'b' : 'a';
}

export function mapCriteria(c: ParsedJudgment['criteria'], order: 'ab' | 'ba'): CriterionVote[] {
  return c.map((x) => ({ id: x.id, winner: x.winner === 'n/a' ? 'n/a' : mapBack(x.winner, order) }));
}
