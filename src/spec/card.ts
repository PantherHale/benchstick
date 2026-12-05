/**
 * Task Card v1 (spec/task-card-v1.schema.json): build cards from Benchstick's
 * own data, and validate cards from anyone.
 *
 * Two visibilities:
 *  - private:   may carry the request text, follow-ups, file names, commits
 *               and check commands. For your own machine or your own team.
 *  - shareable: none of those (the schema forbids them), the id is a hash,
 *               and only numbers, task type/band, languages (from file
 *               extensions) and setup names remain. This is the shape the
 *               opt-in leaderboard will take.
 *
 * Offline and pure apart from reading the schema file once.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ProjectChecks, RunGrade } from '../grade/types.ts';
import type { ReplayRun, ReplayTask } from '../replay/types.ts';
import type { TaskTruth } from '../truth.ts';
import { validate, type Schema, type ValidationError } from './validate.ts';

export const TASK_CARD_SPEC_VERSION = '1.0';

let cachedSchema: Schema | null = null;

/** The Task Card v1 JSON Schema (spec/ sits next to src/ and dist/). */
export function taskCardSchema(): Schema {
  if (!cachedSchema) {
    cachedSchema = JSON.parse(readFileSync(new URL('../../spec/task-card-v1.schema.json', import.meta.url), 'utf8')) as Schema;
  }
  return cachedSchema;
}

export function validateTaskCard(card: unknown): ValidationError[] {
  return validate(taskCardSchema(), card);
}

export type Visibility = 'private' | 'shareable';

export interface TaskCardInput {
  task: ReplayTask;
  runs: readonly ReplayRun[];
  grades: readonly RunGrade[];
  truth?: TaskTruth | null;
  checks?: ProjectChecks | null;
  visibility: Visibility;
  producerVersion: string;
  now?: Date;
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php',
  lua: 'lua', luau: 'luau', sh: 'shell', sql: 'sql', css: 'css', scss: 'css', html: 'html',
  vue: 'vue', svelte: 'svelte', md: 'markdown', yml: 'yaml', yaml: 'yaml', json: 'json',
};

/** Languages of the changed files, from extensions only (no names leave the card). */
export function languagesOf(files: readonly string[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const ext = /\.([A-Za-z0-9]+)$/.exec(f)?.[1]?.toLowerCase();
    const lang = ext ? LANGUAGE_BY_EXT[ext] : undefined;
    if (lang) out.add(lang);
  }
  return [...out].sort();
}

function shareableId(taskId: string): string {
  return createHash('sha256').update(`task-card-v1|${taskId}`).digest('hex').slice(0, 24);
}

const TASK_TYPES = new Set(['ui', 'bugfix', 'feature', 'refactor', 'tests', 'docs', 'infra', 'research', 'review', 'game']);
const BANDS = new Set(['no-code', 'small', 'medium', 'large']);

function nonNegInt(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function clampScore(n: number | null | undefined): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.round(Math.min(1, Math.max(0, n)) * 10_000) / 10_000;
}

/** Build one Task Card from a harvested task and its graded runs. */
export function buildTaskCard(input: TaskCardInput): Record<string, unknown> {
  const { task, visibility } = input;
  const shareable = visibility === 'shareable';
  const gradeByRun = new Map(input.grades.map((g) => [g.runId, g]));

  const cardTask: Record<string, unknown> = {
    type: task.taskType && TASK_TYPES.has(task.taskType) ? task.taskType : 'other',
    band: task.band && BANDS.has(task.band) ? task.band : null,
    languages: languagesOf(task.files),
    source: {
      tool: task.originalTool,
      model: task.originalModel,
      // Shareable cards keep the day only, so the time cannot be matched to a person's activity.
      recordedAt: shareable ? `${task.taskStartedAt.slice(0, 10)}T00:00:00Z` : task.taskStartedAt,
    },
  };
  if (!shareable) {
    cardTask.request = task.request;
    if (task.followUps.length) cardTask.followUps = [...task.followUps];
    cardTask.files = [...task.files];
    if (task.baseSha) {
      cardTask.repo = { baseSha: task.baseSha, acceptedSha: task.acceptedSha, interveningCommits: task.interveningCommits };
    }
  }
  if (input.checks) {
    cardTask.checks = input.checks.checks.map((c) => (shareable ? { kind: c.kind } : { kind: c.kind, command: c.command }));
  }

  const original: Record<string, unknown> = {
    costUsd: task.originalCostUsd,
    turns: nonNegInt(task.originalTurns),
  };
  const survival = input.truth?.survival;
  if (survival && survival.status === 'measured') {
    original.survival = survival.checkpoints.map((c) => ({ days: c.days, rate: clampScore(c.rate) }));
  }

  const runs = [...input.runs]
    .sort((a, b) => a.setup.id.localeCompare(b.setup.id) || a.runIndex - b.runIndex)
    .map((r) => {
      const g = gradeByRun.get(r.id);
      const run: Record<string, unknown> = {
        setup: {
          id: r.setup.id,
          runner: r.setup.runner,
          provider: r.setup.provider,
          model: r.setup.model,
          company: r.setup.company,
          level: r.setup.level,
          local: r.setup.local,
        },
        runIndex: r.runIndex,
        status: r.status,
        costUsd: r.costUsd,
        costSource: r.costSource,
        durationMs: nonNegInt(r.durationMs),
        turns: nonNegInt(r.turns),
        scores: {
          exec: clampScore(g?.exec?.score),
          acceptance: clampScore(g?.acceptance?.score),
          taste: clampScore(g?.judgeWinRate),
          visual: clampScore(g?.visual?.score),
        },
      };
      if (g) {
        const violations = g.rules.hits.filter((h) => h.severity === 'violation');
        const rules: Record<string, unknown> = {
          violations: g.rules.violations,
          findings: [...new Set(violations.map((h) => h.rule))].sort(),
        };
        if (!shareable && violations.length) rules.details = violations.map((h) => h.detail);
        run.rules = rules;
        run.efficiency = { costRatio: g.efficiency.costRatio, timeRatio: g.efficiency.timeRatio };
      }
      return run;
    });

  return {
    specVersion: TASK_CARD_SPEC_VERSION,
    id: shareable ? shareableId(task.id) : task.id,
    visibility,
    createdAt: (input.now ?? new Date()).toISOString(),
    producer: { name: 'benchstick', version: input.producerVersion },
    task: cardTask,
    original,
    runs,
  };
}
