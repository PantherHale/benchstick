/**
 * Rework: edits that redo recent work after the human pushed back.
 *
 * Rule (main chain only): walk main-chain events in order, numbering main-chain
 * assistant turns (one AssistantEvent = one turn, '<synthetic>' excluded) and an
 * "epoch" that advances at every main-chain human follow-up prompt (not admin/clear slash commands)
 * and every InterruptEvent. A file-writing tool call (each entry of `filesWritten`)
 * counts as ONE rework edit when the same file was already written in an EARLIER epoch
 * within the last N assistant turns (N = reworkWindowTurns, default 5), i.e.
 * currentTurn - thatWriteTurn <= N.
 *
 * Why: several edits to one file inside a single uninterrupted agent run are how agents
 * normally work (write, test, fix) and should not count. Touching the same file again
 * right after the human said something / pressed Esc means the earlier edit was not
 * accepted as-is. Failed tool results alone do not advance the epoch (self-correction
 * within a run is not rework).
 *
 * Known failure modes:
 *  - The window is in assistant turns (API messages); a long run of 20+ tool calls before
 *    the correction pushes earlier writes out of the window, so rework on a file edited
 *    early in a long run is missed.
 *  - A follow-up that legitimately extends the same file ("now add a second endpoint")
 *    counts as rework, though it is new work. (The splitter usually puts such prompts in
 *    a new task, which limits this.)
 *  - Sidechain (subagent) writes are ignored for rework.
 *  - Files are compared by the exact path string the adapter logged.
 */
import type { SessionEvent } from '../types.ts';
import { isAdminSlashCommand, isClearSlashCommand } from '../tasks/split.ts';

export const DEFAULT_REWORK_WINDOW_TURNS = 5;

export function computeRework(events: readonly SessionEvent[], reworkWindowTurns = DEFAULT_REWORK_WINDOW_TURNS): number {
  let turn = 0;
  let epoch = 0;
  let sawPrompt = false;
  /** file -> writes (turn, epoch), most recent last */
  const writes = new Map<string, { turn: number; epoch: number }[]>();
  let rework = 0;
  for (const e of events) {
    if (e.isSidechain) continue;
    if (e.kind === 'user_prompt') {
      if (isAdminSlashCommand(e) || isClearSlashCommand(e)) continue;
      // The opening prompt starts epoch 0; each later human prompt advances it.
      if (sawPrompt) epoch++;
      sawPrompt = true;
      continue;
    }
    if (e.kind === 'interrupt') {
      epoch++;
      continue;
    }
    if (e.kind !== 'assistant' || e.model === '<synthetic>') continue;
    turn++;
    for (const call of e.toolCalls) {
      for (const file of call.filesWritten) {
        const prior = writes.get(file);
        if (prior !== undefined && prior.some((w) => w.epoch < epoch && turn - w.turn <= reworkWindowTurns)) {
          rework++;
        }
        if (prior === undefined) writes.set(file, [{ turn, epoch }]);
        else prior.push({ turn, epoch });
      }
    }
  }
  return rework;
}
