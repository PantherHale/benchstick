/**
 * Shared suite (P8, for teams and CI): turn PRIVATE Task Cards that a team
 * keeps in its own repository back into replayable tasks, so a CI job (the
 * GitHub Action in action/) can replay the same tasks whenever a model, tool,
 * skill or instruction file changes.
 *
 * A private card carries the request, follow-ups, repo-relative files and the
 * base/accepted commits, which is what replay and grading need. Shareable cards
 * cannot be imported (they have no request or commits, by design).
 *
 * Pure.
 */
import { validateTaskCard } from '../spec/card.ts';
import type { ReplayTask } from '../replay/types.ts';
import { emptyUsage } from '../types.ts';

export class SuiteCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SuiteCardError';
  }
}

type J = Record<string, unknown>;
const obj = (v: unknown): J => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as J) : {});

export function cardToReplayTask(card: unknown, opts: { repoRoot: string; trunkRef?: string; now?: Date }): ReplayTask {
  const errors = validateTaskCard(card);
  if (errors.length) throw new SuiteCardError(`not a valid Task Card v1 (${errors[0]?.path || '(root)'} ${errors[0]?.message ?? ''})`);
  const c = card as J;
  if (c['visibility'] !== 'private') throw new SuiteCardError('only private Task Cards can be replayed (shareable cards have no request or commits)');
  const task = obj(c['task']);
  const repo = obj(task['repo']);
  const source = obj(task['source']);
  const original = obj(c['original']);
  const request = typeof task['request'] === 'string' ? task['request'] : '';
  const baseSha = typeof repo['baseSha'] === 'string' ? repo['baseSha'] : null;
  if (request.trim() === '') throw new SuiteCardError('card has no request text');
  if (!baseSha) throw new SuiteCardError('card has no repo.baseSha (the starting commit)');
  const id = String(c['id']);
  return {
    id,
    sessionId: id.split('#')[0] ?? id,
    harvestedAt: (opts.now ?? new Date()).toISOString(),
    taskStartedAt: typeof source['recordedAt'] === 'string' ? source['recordedAt'] : '',
    projectPath: opts.repoRoot,
    repoRoot: opts.repoRoot,
    trunkRef: opts.trunkRef ?? 'HEAD',
    baseSha,
    acceptedSha: typeof repo['acceptedSha'] === 'string' ? repo['acceptedSha'] : null,
    acceptedAt: null,
    interveningCommits: typeof repo['interveningCommits'] === 'number' ? repo['interveningCommits'] : 0,
    files: Array.isArray(task['files']) ? (task['files'] as unknown[]).filter((f): f is string => typeof f === 'string') : [],
    request,
    followUps: Array.isArray(task['followUps']) ? (task['followUps'] as unknown[]).filter((f): f is string => typeof f === 'string') : [],
    originalTool: typeof source['tool'] === 'string' ? source['tool'] : 'unknown',
    originalModel: typeof source['model'] === 'string' ? source['model'] : null,
    originalUsage: emptyUsage(),
    originalTurns: typeof original['turns'] === 'number' ? original['turns'] : 10,
    originalCostUsd: typeof original['costUsd'] === 'number' ? original['costUsd'] : null,
    taskType: typeof task['type'] === 'string' ? task['type'] : null,
    band: typeof task['band'] === 'string' ? task['band'] : null,
    startCheck: { checked: 0, matched: 0, skipped: 0 },
    issues: [{ severity: 'warning', code: 'imported-card', message: 'imported from a shared Task Card; the start check was not run here' }],
    replayable: true,
  };
}
