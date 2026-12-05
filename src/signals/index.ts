/**
 * computeSignals: per-task outcome signals from the normalized events.
 *
 * - corrections / followUps: main-chain human prompts after the task's opening prompt,
 *   excluding slash commands (followUps), and those of them classified 'correction'
 *   by classifyFollowUp (corrections). The classifier gets `assistantAskedQuestion`
 *   context the same way the splitter does, so "no" answering "Should I also ...?" is
 *   not a correction.
 * - interrupts / toolRejections: see interrupts.ts.
 * - toolCalls / toolFailures / retries: see failures.ts.
 * - reworkEdits: see rework.ts.
 * - filesTouched: distinct paths in `filesWritten` of all tool calls (incl. sidechain).
 * - assistantTurns: main-chain AssistantEvents, excluding model '<synthetic>' (Claude Code's
 *   locally generated placeholder messages, which are not API calls).
 * - durationMs: last minus first parseable event timestamp (0 if fewer than two).
 * - usage: summed over ALL assistant events (incl. sidechain).
 * - peakContextTokens: max over assistant events (incl. sidechain) of
 *   inputTokens + cacheReadTokens + cacheWriteTokens.
 * - correctionsMeasured (P1): false when the opening prompt or any follow-up is
 *   detected as non-English (src/tasks/language.ts). The correction classifier
 *   is English-only, so such tasks are left OUT of correction rates rather than
 *   counted as "no corrections".
 */
import { addUsage, emptyUsage } from '../types.ts';
import type { Task, TaskSignals, UserPromptEvent } from '../types.ts';
import { classifyFollowUp } from './corrections.ts';
import { computeFailures } from './failures.ts';
import { computeInterrupts } from './interrupts.ts';
import { computeRework, DEFAULT_REWORK_WINDOW_TURNS } from './rework.ts';
import { endsWithQuestion, isAdminSlashCommand, isClearSlashCommand } from '../tasks/split.ts';
import { detectLanguage } from '../tasks/language.ts';

export interface SignalOptions {
  /** Window for rework detection, in main-chain assistant turns. Default 5. */
  reworkWindowTurns?: number;
}

export function computeSignals(task: Task, opts: SignalOptions = {}): TaskSignals {
  const events = task.events;
  const reworkWindowTurns = opts.reworkWindowTurns ?? DEFAULT_REWORK_WINDOW_TURNS;

  let followUps = 0;
  let corrections = 0;
  let assistantTurns = 0;
  let usage = emptyUsage();
  let peakContextTokens = 0;
  const files = new Set<string>();
  let opening: UserPromptEvent | null = null;
  let lastAssistantText: string | null = null;
  let nonEnglish = false;
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;

  for (const e of events) {
    const t = Date.parse(e.timestamp);
    if (Number.isFinite(t)) {
      if (t < first) first = t;
      if (t > last) last = t;
    }
    if (e.kind === 'assistant') {
      usage = addUsage(usage, e.usage);
      const ctx = e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens;
      if (ctx > peakContextTokens) peakContextTokens = ctx;
      for (const c of e.toolCalls) for (const f of c.filesWritten) files.add(f);
      if (!e.isSidechain) {
        if (e.model !== '<synthetic>') assistantTurns++;
        if (e.text.trim() !== '') lastAssistantText = e.text;
      }
      continue;
    }
    if (e.kind !== 'user_prompt' || e.isSidechain) continue;
    if (opening === null) {
      // Admin/clear slash commands that precede the opening prompt are not the opening.
      if (isAdminSlashCommand(e) || isClearSlashCommand(e)) continue;
      opening = e;
      lastAssistantText = null;
      if (detectLanguage(e.text) === 'other') nonEnglish = true;
      continue;
    }
    if (e.slashCommand !== null) continue;
    followUps++;
    if (detectLanguage(e.text) === 'other') nonEnglish = true;
    const asked = lastAssistantText !== null && endsWithQuestion(lastAssistantText);
    if (classifyFollowUp(e.text, { assistantAskedQuestion: asked }) === 'correction') corrections++;
    lastAssistantText = null;
  }

  const { interrupts, toolRejections } = computeInterrupts(events);
  const { toolCalls, toolFailures, retries } = computeFailures(events);

  return {
    taskId: task.id,
    corrections,
    followUps,
    interrupts,
    toolRejections,
    toolCalls,
    toolFailures,
    retries,
    reworkEdits: computeRework(events, reworkWindowTurns),
    filesTouched: files.size,
    assistantTurns,
    durationMs: Number.isFinite(first) && Number.isFinite(last) ? last - first : 0,
    usage,
    peakContextTokens,
    correctionsMeasured: !nonEnglish,
  };
}

export { classifyFollowUp, explainFollowUp, normalizeFollowUp } from './corrections.ts';
