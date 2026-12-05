import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION, Store, type StoredTask } from '../../src/store/db.ts';
import { emptyUsage, type Session } from '../../src/types.ts';

function fakeSession(id: string): Session {
  return {
    id, source: 'claude-code', filePath: `/fake/${id}.jsonl`, projectPath: '/home/dev/demo',
    gitBranch: 'main', toolVersion: '2.0.0', startedAt: '2026-01-01T10:00:00.000Z',
    endedAt: '2026-01-01T10:05:00.000Z', models: ['claude-opus-5-5'], events: [], warnings: [],
  };
}
function fakeTask(sessionId: string, index: number, usd: number | null): StoredTask {
  const id = `${sessionId}#${index}`;
  return {
    task: { id, sessionId, index, prompt: 'fix the bug', startedAt: `2026-01-01T10:0${index}:00.000Z`,
      endedAt: `2026-01-01T10:0${index}:30.000Z`, models: ['claude-opus-5-5'], boundary: 'new_prompt', events: [] },
    signals: { taskId: id, corrections: 1, followUps: 2, interrupts: 0, toolRejections: 0, toolCalls: 3,
      toolFailures: 1, retries: 0, reworkEdits: 0, filesTouched: 1, assistantTurns: 3, durationMs: 30000,
      usage: emptyUsage(), peakContextTokens: 1000 },
    cost: { usd, unpricedModels: [], priceTableDate: '2026-11-03' },
    projectPath: '/home/dev/demo', tool: 'claude-code',
  };
}

test('store round-trips sessions and tasks, re-save is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-db-'));
  try {
    const path = join(dir, 'nested', 'y.db');
    const s = new Store(path);
    s.saveSession(fakeSession('a'), [fakeTask('a', 0, 0.5), fakeTask('a', 1, null)]);
    s.saveSession(fakeSession('a'), [fakeTask('a', 0, 0.75)]); // re-scan replaces
    s.saveSession(fakeSession('b'), [fakeTask('b', 0, 1)]);
    const tasks = s.loadTasks();
    assert.equal(tasks.length, 2);
    assert.equal(s.countSessions(), 2);
    const a0 = tasks.find((t) => t.task.id === 'a#0');
    assert.equal(a0?.cost.usd, 0.75);
    assert.equal(a0?.signals.corrections, 1);
    s.recordRun({ startedAt: 'x', finishedAt: 'y', scannedFiles: 2, sessions: 2, tasks: 2, warnings: ['w'], priceTableDate: 'd' });
    assert.deepEqual(s.lastRun()?.warnings, ['w']);
    s.close();
    // reopen: schema is preserved
    const s2 = new Store(path);
    assert.equal(s2.loadTasks().length, 2);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadTasks: one folder spelled two ways (c:\\ and C:\\) is one project', () => {
  const s = new Store(':memory:');
  s.saveSession({ ...fakeSession('a'), projectPath: 'c:\\Users\\me\\app' }, [{ ...fakeTask('a', 0, 1), projectPath: 'c:\\Users\\me\\app' }]);
  s.saveSession({ ...fakeSession('b'), projectPath: 'C:\\Users\\me\\app' }, [{ ...fakeTask('b', 0, 1), projectPath: 'C:\\Users\\me\\app' }]);
  s.saveSession({ ...fakeSession('c'), projectPath: '/home/me/App' }, [{ ...fakeTask('c', 0, 1), projectPath: '/home/me/App' }]);
  assert.deepEqual([...new Set(s.loadTasks().map((t) => t.projectPath))], ['C:\\Users\\me\\app', '/home/me/App']);
  s.close();
});

test('store refuses a newer schema version', () => {
  const s = new Store(':memory:');
  s.db.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run();
  // simulate reopen by calling the constructor logic on the same db is not possible for :memory:, so use a file
  s.close();
  const dir = mkdtempSync(join(tmpdir(), 'ys-db-'));
  try {
    const path = join(dir, 'y.db');
    const a = new Store(path);
    a.db.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run();
    a.close();
    assert.throws(() => new Store(path), /newer than this Benchstick/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: truth_json round-trips, updateTruth, truthForSession, meta', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ys-db-truth-'));
  try {
    const store = new Store(join(dir, 'y.db'));
    const t = fakeTask('s1', 0, 0.1);
    const truth = {
      classification: { type: 'bugfix' as const, band: 'small' as const, confidence: 'high' as const, language: 'en' as const, filesWritten: 1, linesAdded: 3, reasons: ['prompt: fix'] },
      violations: [],
      survival: null,
    };
    store.saveSession(fakeSession('s1'), [{ ...t, truth }, fakeTask('s1', 1, null)]);
    const loaded = store.loadTasks();
    assert.deepEqual(loaded[0]!.truth, truth);
    assert.equal(loaded[1]!.truth, undefined, 'no truth stored -> absent, not empty');
    store.updateTruth('s1#1', { ...truth, violations: null });
    assert.equal(store.truthForSession('s1').get('s1#1')!.violations, null);
    assert.equal(store.truthForSession('s1').size, 2);
    store.setMeta('rule_sources', '["x"]');
    store.setMeta('rule_sources', '["y"]');
    assert.equal(store.getMeta('rule_sources'), '["y"]');
    assert.equal(store.getMeta('missing'), null);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: a v1 (P0) database is migrated in place and keeps its rows', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'ys-db-mig-'));
  try {
    const path = join(dir, 'old.db');
    // Build a v1 database the way P0 did (no truth_json column).
    const old = new Store(path);
    old.saveSession(fakeSession('s1'), [fakeTask('s1', 0, 0.2)]);
    old.close();
    const raw = new DatabaseSync(path);
    raw.exec('ALTER TABLE tasks DROP COLUMN truth_json');
    raw.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    raw.close();

    const store = new Store(path);
    assert.equal(store.getMeta('schema_version'), String(SCHEMA_VERSION));
    const rows = store.loadTasks();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.truth, undefined);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: a v2 database gains agent_runs; runs round-trip', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'ys-db-v3-'));
  try {
    const path = join(dir, 'v2.db');
    const old = new Store(path);
    old.saveSession(fakeSession('s1'), [fakeTask('s1', 0, 0.2)]);
    old.close();
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE agent_runs');
    raw.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    raw.close();

    const store = new Store(path);
    assert.ok(SCHEMA_VERSION >= 3);
    assert.equal(store.getMeta('schema_version'), String(SCHEMA_VERSION));

    assert.equal(store.loadTasks().length, 1);
    store.saveAgentRun({
      id: 'run-1',
      startedAt: '2026-12-02T10:00:00.000Z',
      endedAt: '2026-12-02T10:05:00.000Z',
      provider: 'openai',
      company: 'openai',
      model: 'gpt-6.2-sol',
      configHash: 'abc',
      stopReason: 'end_turn',
      costUsd: null,
      record: { turns: 3, transcript: [] },
    });
    const runs = store.loadAgentRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.model, 'gpt-6.2-sol');
    assert.equal(runs[0]!.costUsd, null);
    assert.deepEqual(runs[0]!.record, { turns: 3, transcript: [] });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
