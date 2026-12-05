/**
 * Interrupt and permission-rejection counts.
 *
 * - interrupts: every InterruptEvent in the task (main chain and sidechain; in practice
 *   interrupts are recorded on the main chain).
 * - toolRejections: tool results the user rejected at the permission prompt
 *   (`rejectedByUser`), as detected by the adapter.
 */
import type { SessionEvent } from '../types.ts';

export interface InterruptSignals {
  interrupts: number;
  toolRejections: number;
}

export function computeInterrupts(events: readonly SessionEvent[]): InterruptSignals {
  let interrupts = 0;
  let toolRejections = 0;
  for (const e of events) {
    if (e.kind === 'interrupt') interrupts++;
    else if (e.kind === 'tool_result') {
      for (const r of e.results) if (r.rejectedByUser) toolRejections++;
    }
  }
  return { interrupts, toolRejections };
}
