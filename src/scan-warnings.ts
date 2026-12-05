/**
 * Collapse per-file "skipped entry type" notes into one line per scan.
 *
 * Tools add bookkeeping record types often (Claude Code 2.1.x added a dozen in
 * a few months). Each adapter notes the types it skipped per file; on a real
 * machine that is hundreds of near-identical warnings that hide the ones that
 * matter. The detail stays available: the summary names every type and count.
 */

const CLAUDE_CODE_SKIPPED = /ignored \d+ entries of other types \((.*)\)$/;
const TYPE_COUNT = /^(.+) x(\d+)$/;
const RECORD_TYPE_SKIPPED = /unknown record type "(.+)" skipped$/;

export interface CollapsedWarnings {
  /** Warnings that are not skipped-type notes, unchanged and in order. */
  kept: string[];
  /** One summary line, or null when nothing was skipped. */
  summary: string | null;
}

export function collapseSkippedTypeWarnings(warnings: Iterable<string>): CollapsedWarnings {
  const kept: string[] = [];
  const entries = new Map<string, number>();
  let files = 0;
  const add = (type: string, n: number): void => {
    entries.set(type, (entries.get(type) ?? 0) + n);
  };
  for (const w of warnings) {
    const cc = CLAUDE_CODE_SKIPPED.exec(w);
    if (cc) {
      files++;
      for (const part of (cc[1] ?? '').split(', ')) {
        const m = TYPE_COUNT.exec(part);
        if (m) add(m[1] ?? part, Number(m[2]));
      }
      continue;
    }
    const rt = RECORD_TYPE_SKIPPED.exec(w);
    if (rt) {
      files++;
      add(rt[1] ?? 'unknown', 1);
      continue;
    }
    kept.push(w);
  }
  if (entries.size === 0) return { kept, summary: null };
  const detail = [...entries.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t, n]) => `${t} x${n}`)
    .join(', ');
  return {
    kept,
    summary: `Skipped log entry types Benchstick does not read (bookkeeping, in ${files} file(s)): ${detail}`,
  };
}
