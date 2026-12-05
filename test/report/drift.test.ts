import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDrift, driftAlert, driftSection, whatChanged } from '../../src/report/drift.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import { assistantEvent, promptEvent, scored, usage } from '../helpers/scored-task.ts';

const OPUS = 'claude-opus-5-5';

interface At {
  day: number; // day of November 2026
  corrections?: number;
  usd?: number;
  version?: string;
  effort?: string;
  context?: number;
  type?: 'bugfix' | 'feature';
  project?: string;
}

/** A small Opus task (bugfix unless `type` says otherwise) on `day`. */
function at(o: At): ScoredTask {
  const ts = `2026-11-${String(o.day).padStart(2, '0')}T10:00:00.000Z`;
  const reply = { ...assistantEvent(OPUS, 100, { ts }), usage: usage(100, { cacheReadTokens: o.context ?? 50_000 }), ...(o.effort ? { effort: o.effort } : {}) };
  const t = scored({ events: [promptEvent('fix the bug', ts), reply], startedAt: ts, usd: o.usd ?? 1, signals: { corrections: o.corrections ?? 0 }, ...(o.project ? { projectPath: o.project } : {}) });
  return {
    ...t,
    task: { ...t.task, ...(o.version ? { toolVersion: o.version } : {}) },
    truth: { classification: { type: o.type ?? 'bugfix', band: 'small', confidence: 'high', language: 'en', filesWritten: 1, linesAdded: 5, reasons: [] }, violations: [], survival: null },
  };
}

const range = (n: number, f: (i: number) => ScoredTask): ScoredTask[] => Array.from({ length: n }, (_, i) => f(i));

test('a clear rise in corrections in the latest 14 days is reported with its dates and what else changed', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), corrections: i < 3 ? 1 : 0, version: '2.1.300', effort: 'high', context: 40_000 })),
    ...range(30, (i) => at({ day: 20 + (i % 10), corrections: i < 21 ? 1 : 0, version: '2.1.330', effort: 'medium', context: 120_000 })),
  ];
  const d = buildDrift(tasks);
  assert.ok(d);
  assert.equal(d.cutoff, '2026-11-15T10:00:00.000Z', '14 days before the newest task');
  assert.equal(d.newest, '2026-11-29T10:00:00.000Z');
  assert.equal(d.compared, 1);
  const worse = d.changes.filter((c) => c.worse);
  assert.deepEqual(worse.map((c) => [c.setup, c.metric]), [['claude-code + claude-opus-5-5', 'corrections']]);
  assert.equal(worse[0]?.earlier, 0.1);
  assert.equal(worse[0]?.recent, 0.7);
  assert.deepEqual(whatChanged(d.setups[0]!), ['tool version 2.1.300 → 2.1.330', 'usual effort high → medium', 'median context 40k → 120k tokens']);

  const alert = driftAlert(d);
  assert.match(alert, /Something got worse in your latest 14 days \(2026-11-15 to 2026-11-29\)/);
  assert.match(alert, /corrections rose from 10% to 70%/);
  assert.match(alert, /In the same period: tool version 2\.1\.300 → 2\.1\.330; usual effort high → medium/);
  const section = driftSection(d);
  assert.match(section, /<section id="drift" class="drift"><h2>Changes over time<\/h2>/);
  assert.match(section, /<strong>Worse:<\/strong>/);
  assert.match(section, /Latest 14 days: 2026-11-15 to 2026-11-29 \(up to the newest task in this scan\)/);
  assert.match(section, /1 clear change across 1 setup and kind-of-work pair compared/);
});

test('no change claimed when the periods differ only by noise; the table still shows the periods', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), corrections: i < 5 ? 1 : 0 })),
    ...range(30, (i) => at({ day: 20 + (i % 10), corrections: i < 7 ? 1 : 0 })),
  ];
  const d = buildDrift(tasks);
  assert.ok(d);
  assert.deepEqual(d.changes, []);
  assert.equal(driftAlert(d), '');
  assert.match(driftSection(d), /No setup got clearly better or worse \(1 setup and kind-of-work pair compared\)/);
  assert.match(driftSection(d), /<table class="drift-table">/);
});

test('a cheaper recent period is reported as better, not as an alert', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), usd: 2 + (i % 3) * 0.01 })),
    ...range(30, (i) => at({ day: 20 + (i % 10), usd: 1 + (i % 3) * 0.01 })),
  ];
  const d = buildDrift(tasks);
  assert.deepEqual(d?.changes.map((c) => [c.metric, c.worse]), [['median cost per task', false]]);
  assert.equal(driftAlert(d), '');
  assert.match(driftSection(d), /Better: .*median cost per task fell from \$2\.0\d to \$1\.0\d/);
});

test('a rise in rule breaks names the rule broken most; a big shift in the usual effort is named', () => {
  const commit = { rule: 'unrequested-commit' as const, detail: 'git commit', timestamp: '2026-11-25T10:00:00.000Z', source: 'default', blocked: false };
  const withBreak = (t: ScoredTask, broke: boolean): ScoredTask => ({ ...t, truth: { ...t.truth!, violations: broke ? [commit] : [] } });
  const tasks = [
    ...range(30, (i) => withBreak(at({ day: 1 + (i % 10), effort: i < 18 ? 'medium' : 'high' }), false)),
    ...range(30, (i) => withBreak(at({ day: 20 + (i % 10), effort: i < 27 ? 'medium' : 'high' }), i < 15)),
  ];
  const d = buildDrift(tasks);
  const c = d?.changes.find((x) => x.metric === 'rule breaks');
  assert.equal(c?.topRule, 'Committed without being asked');
  assert.match(driftSection(d), /Most common recently: committed without being asked\./);
  assert.deepEqual(whatChanged(d!.setups[0]!), ['medium effort on 60% → 90% of tasks']);
});

test('enough tasks overall but not within one kind of work: says nothing could be compared, not "no change"', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), type: i % 2 === 0 ? 'bugfix' : 'feature' })),
    ...range(30, (i) => at({ day: 20 + (i % 10), type: i % 2 === 0 ? 'bugfix' : 'feature', corrections: 1 })),
  ];
  const d = buildDrift(tasks);
  assert.equal(d?.compared, 0);
  assert.deepEqual(d?.changes, []);
  const section = driftSection(d);
  assert.match(section, /No setup had 20\+ tasks in both periods within the same kind of work yet, so nothing could be compared/);
  assert.doesNotMatch(section, /No setup got clearly better or worse/);
});

test('a near-tie in effort that flips is not named as a change', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), effort: i < 15 ? 'high' : 'medium' })),
    ...range(31, (i) => at({ day: 20 + (i % 10), effort: i < 15 ? 'high' : 'medium' })),
  ];
  const d = buildDrift(tasks);
  assert.equal(d?.setups[0]?.earlier.efforts[0]?.effort, 'high');
  assert.equal(d?.setups[0]?.recent.efforts[0]?.effort, 'medium');
  assert.deepEqual(whatChanged(d!.setups[0]!), []);
});

test('text from the logs is escaped in the section', () => {
  const tasks = [
    ...range(25, (i) => at({ day: 1 + (i % 10), version: '<img src=x onerror=alert(1)>' })),
    ...range(25, (i) => at({ day: 20 + (i % 10), version: '2.1.330"' })),
  ];
  const section = driftSection(buildDrift(tasks));
  assert.doesNotMatch(section, /<img/);
  assert.match(section, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(section, /2\.1\.330&quot;/);
});

test('a worse change mostly from one project folder says so, with both counts', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), corrections: i < 3 ? 1 : 0, project: i % 2 === 0 ? 'C:\\Users\\dev\\game' : '/home/dev/web' })),
    // Latest period: 11 game tasks, all corrected; 19 web tasks, 3 corrected.
    ...range(30, (i) => at({ day: 20 + (i % 10), corrections: i < 11 || i >= 27 ? 1 : 0, project: i < 11 ? 'C:\\Users\\dev\\game' : '/home/dev/web' })),
  ];
  const d = buildDrift(tasks);
  const c = d?.changes.find((x) => x.worse);
  assert.deepEqual(c?.mostlyIn, { project: 'game', tasks: 11, of: 14, projectTasks: 11, allTasks: 30 });
  assert.match(driftAlert(d), /Mostly in one project folder: game \(11 of the 14 tasks with the problem, from 11 of all 30 tasks\), so it may be that project&#39;s work rather than the setup\./);
});

test('no project note when all the work was in one folder', () => {
  const tasks = [
    ...range(30, (i) => at({ day: 1 + (i % 10), corrections: i < 3 ? 1 : 0 })),
    ...range(30, (i) => at({ day: 20 + (i % 10), corrections: i < 21 ? 1 : 0 })),
  ];
  assert.equal(buildDrift(tasks)?.changes[0]?.mostlyIn, undefined);
  assert.doesNotMatch(driftAlert(buildDrift(tasks)), /Mostly in one project folder/);
});

test('nothing to show when no setup has 20+ tasks in both periods', () => {
  const tasks = [...range(30, (i) => at({ day: 1 + (i % 10) })), ...range(5, () => at({ day: 28 }))];
  assert.equal(buildDrift(tasks), null);
  assert.equal(driftSection(null), '');
  assert.equal(buildDrift([]), null);
});
