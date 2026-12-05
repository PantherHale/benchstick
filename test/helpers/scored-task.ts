/** Builders for hand-made ScoredTasks used by report tests. All data is fake. */
import type { ScoredTask } from '../../src/report/aggregate.ts';
import type { AssistantEvent, CostBreakdown, Task, TaskSignals, Usage, UserPromptEvent } from '../../src/types.ts';
import { emptyUsage } from '../../src/types.ts';

let seq = 0;

export function usage(outputTokens: number, extra: Partial<Usage> = {}): Usage {
  return { ...emptyUsage(), outputTokens, ...extra };
}

export function assistantEvent(model: string, outputTokens: number, opts: { sidechain?: boolean; ts?: string } = {}): AssistantEvent {
  const n = ++seq;
  return {
    kind: 'assistant',
    uuid: `a-${n}`,
    parentUuid: null,
    timestamp: opts.ts ?? '2026-11-01T10:00:00.000Z',
    isSidechain: opts.sidechain ?? false,
    messageId: `msg_${n}`,
    model,
    text: '',
    toolCalls: [],
    usage: usage(outputTokens),
    stopReason: 'end_turn',
  };
}

export function promptEvent(text: string, ts = '2026-11-01T10:00:00.000Z'): UserPromptEvent {
  return { kind: 'user_prompt', uuid: `u-${++seq}`, parentUuid: null, timestamp: ts, isSidechain: false, text, slashCommand: null };
}

export interface TaskOpts {
  id?: string;
  prompt?: string;
  startedAt?: string;
  /** Main-chain model (one assistant event, 100 output tokens). Ignored if `events` is given. */
  model?: string;
  events?: Task['events'];
}

export function task(opts: TaskOpts = {}): Task {
  const n = ++seq;
  const id = opts.id ?? `sess-${n}#0`;
  const startedAt = opts.startedAt ?? '2026-11-01T10:00:00.000Z';
  const prompt = opts.prompt ?? `fake prompt ${n}`;
  const events = opts.events ?? [promptEvent(prompt, startedAt), assistantEvent(opts.model ?? 'claude-sonnet-4-5', 100, { ts: startedAt })];
  const models = [...new Set(events.flatMap((e) => (e.kind === 'assistant' ? [e.model] : [])))];
  return {
    id,
    sessionId: id.split('#')[0] ?? id,
    index: 0,
    prompt,
    startedAt,
    endedAt: startedAt,
    models,
    boundary: 'session_start',
    events,
  };
}

export function signals(taskId: string, s: Partial<TaskSignals> = {}): TaskSignals {
  return {
    taskId,
    corrections: 0,
    followUps: 0,
    interrupts: 0,
    toolRejections: 0,
    toolCalls: 0,
    toolFailures: 0,
    retries: 0,
    reworkEdits: 0,
    filesTouched: 0,
    assistantTurns: 1,
    durationMs: 60_000,
    usage: emptyUsage(),
    peakContextTokens: 0,
    ...s,
  };
}

export function cost(usd: number | null, unpricedModels: string[] = [], priceTableDate = '2026-11-01'): CostBreakdown {
  return { usd, unpricedModels, priceTableDate };
}

export interface ScoredOpts extends TaskOpts {
  signals?: Partial<TaskSignals>;
  usd?: number | null;
  unpricedModels?: string[];
  projectPath?: string | null;
}

export function scored(opts: ScoredOpts = {}): ScoredTask {
  const t = task(opts);
  const usd = opts.usd === undefined ? 0.1 : opts.usd;
  return {
    task: t,
    signals: signals(t.id, opts.signals),
    cost: cost(usd, opts.unpricedModels ?? []),
    projectPath: opts.projectPath === undefined ? '/home/dev/projects/alpha' : opts.projectPath,
    tool: 'claude-code',
  };
}

export function many(n: number, opts: ScoredOpts | ((i: number) => ScoredOpts)): ScoredTask[] {
  return Array.from({ length: n }, (_, i) => scored(typeof opts === 'function' ? opts(i) : opts));
}
