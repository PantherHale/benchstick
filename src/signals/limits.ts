/**
 * Usage-limit hits and tasks with no model reply.
 *
 * Claude Code writes its own notices into the transcript as assistant entries
 * with the model "<synthetic>" (seen in real 2.1.x logs, 2026-12-04):
 *   "You've hit your 5-hour limit · resets 4:00pm"
 *   "You've hit your weekly limit · resets Nov 30"
 *   "Failed to authenticate: OAuth session expired ..."
 * They are not model work, so a task whose only "replies" are such notices (or
 * that got no reply at all) says nothing about any setup. The limit notices are
 * still worth counting: how often the plan ran out, and on which model.
 */
import type { AssistantEvent, Session, Task } from '../types.ts';

export const SYNTHETIC_MODEL = '<synthetic>';

export type LimitKind = '5-hour' | 'weekly';

export interface LimitHit {
  at: string;
  kind: LimitKind;
  /** Model of the last real reply before the notice in the same session (null if none). */
  modelBefore: string | null;
  /** The notice's reset text, e.g. "9:40pm (Asia/Kolkata)"; identifies the limit window. */
  resets: string | null;
}

/** Notices for the same window (same kind + reset text) within this long count as one hit. */
const SAME_WINDOW_MS = 24 * 60 * 60 * 1000;

const LIMIT_TEXT = /You['’]ve hit your (5-hour|weekly) limit(?:\s*·\s*resets\s+(.+))?/i;

const isReal = (e: AssistantEvent): boolean => e.model !== SYNTHETIC_MODEL && e.model !== 'unknown';

/** Usage-limit notices in a session, in order. */
export function limitHits(session: Session): LimitHit[] {
  const out: LimitHit[] = [];
  let lastModel: string | null = null;
  for (const e of session.events) {
    if (e.kind !== 'assistant') continue;
    if (isReal(e)) {
      lastModel = e.model;
      continue;
    }
    const m = LIMIT_TEXT.exec(e.text);
    if (m) out.push({ at: e.timestamp, kind: m[1]?.toLowerCase() === 'weekly' ? 'weekly' : '5-hour', modelBefore: lastModel, resets: m[2]?.trim() ?? null });
  }
  return out;
}

/** True when no real model replied in the task (no reply, or only the tool's own notices). */
export function hasNoModelReply(task: Task): boolean {
  return !task.events.some((e) => e.kind === 'assistant' && isReal(e));
}

export interface LimitSummary {
  total: number;
  byKind: Record<LimitKind, number>;
  last: string | null;
  /** Model before the notice -> hits, most first. */
  byModel: Array<[string, number]>;
}

/**
 * One hit per limit window. The tool repeats the notice for every retry, queued
 * message and subagent (one real session had 80 notices for one window), and
 * parallel sessions see the same window: notices with the same kind and reset
 * text within 24 hours of the window's first notice are one hit.
 */
export function distinctLimitHits(hits: readonly LimitHit[]): LimitHit[] {
  const sorted = [...hits].sort((a, b) => a.at.localeCompare(b.at));
  const firstSeen = new Map<string, number>();
  const out: LimitHit[] = [];
  for (const h of sorted) {
    const key = `${h.kind}|${h.resets ?? ''}`;
    const t = Date.parse(h.at);
    const first = firstSeen.get(key);
    if (first !== undefined && !Number.isNaN(t) && t - first < SAME_WINDOW_MS) continue;
    firstSeen.set(key, Number.isNaN(t) ? 0 : t);
    out.push(h);
  }
  return out;
}

export function summarizeLimits(allHits: readonly LimitHit[]): LimitSummary {
  const hits = distinctLimitHits(allHits);
  const byKind: Record<LimitKind, number> = { '5-hour': 0, weekly: 0 };
  const models = new Map<string, number>();
  let last: string | null = null;
  for (const h of hits) {
    byKind[h.kind]++;
    if (h.modelBefore) models.set(h.modelBefore, (models.get(h.modelBefore) ?? 0) + 1);
    if (last === null || h.at > last) last = h.at;
  }
  return {
    total: hits.length,
    byKind,
    last,
    byModel: [...models].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  };
}
