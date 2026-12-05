import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCompareCommand } from '../../src/commands/compare.ts';
import { runHookCommand } from '../../src/commands/hook.ts';
import { hookEventsPath, parseHookPayload, readHookConfig, recordHook, sessionFiles, writeHookConfig } from '../../src/hooks/record.ts';
import { filterTasks, formatDigest, scanDigest } from '../../src/report/digest.ts';
import type { ScoredTask } from '../../src/report/aggregate.ts';
import { runScan } from '../../src/scan.ts';
import { Store } from '../../src/store/db.ts';

const FIX = fileURLToPath(new URL('../fixtures/', import.meta.url));
const LOGS = join(FIX, 'claude-code', 'projects');
const SCORED = JSON.parse(readFileSync(join(FIX, 'report', 'scored-tasks.json'), 'utf8')) as ScoredTask[];

const tmp = (): string => mkdtempSync(join(tmpdir(), 'ys-p6-'));

test('digest: same numbers as the report, JSON-safe, filtered by project / type / setup, with the observational caveat', () => {
  const d = scanDigest(SCORED);
  assert.equal(d.tasks, SCORED.length);
  assert.ok(d.setups.length >= 2);
  const sonnet = d.setups.find((s) => s.setup.includes('sonnet'))!;
  assert.equal(sonnet.enoughData, true);
  assert.ok(sonnet.correctionRate && sonnet.correctionRate.low <= sonnet.correctionRate.value && sonnet.correctionRate.value <= sonnet.correctionRate.high);
  assert.match(d.caveat, /harder tasks to stronger models/);
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d, 'round-trips through JSON');

  const proj = d.projects[0]!;
  assert.equal(scanDigest(SCORED, { project: proj.name }).tasks, proj.tasks);
  if (proj.path) assert.equal(scanDigest(SCORED, { project: proj.path }).tasks, proj.tasks);
  assert.equal(scanDigest(SCORED, { project: 'no-such-project' }).tasks, 0);
  assert.ok(filterTasks(SCORED, { setups: ['HAIKU'] }).every((t) => t.task.models.some((m) => m.includes('haiku'))));
  assert.throws(() => filterTasks(SCORED, { taskType: 'vibes' }), /Unknown task type "vibes"/);
  const type = Object.keys(d.taskTypes)[0]!;
  assert.equal(scanDigest(SCORED, { taskType: type }).tasks, d.taskTypes[type as keyof typeof d.taskTypes]);

  const text = formatDigest(d);
  assert.match(text, /not enough data/);
  assert.match(text, /Note: Observational numbers/);
  assert.match(formatDigest(scanDigest([])), /^0 task\(s\)/);
});

function scanned(): { home: string; db: string } {
  const home = tmp();
  const db = join(home, 'benchstick.db');
  runScan({ logsRoot: LOGS, dbPath: db, reportPath: join(home, 'r.html'), skipSurvival: true, home });
  return { home, db };
}

test('compare: observational view always; controlled view says "none yet" without grades; --json; bad input is an error', async () => {
  const { home, db } = scanned();
  try {
    let out = '';
    let err = '';
    const io = { out: (s: string) => (out += s), err: (s: string) => (err += s), home, skipOfflineGuard: true };
    assert.equal(await runCompareCommand(['compare', '--db', db], io), 0);
    assert.match(out, /From your logs \(observational\):/);
    assert.match(out, /From graded replays \(controlled\):\n {2}none yet/);
    out = '';
    assert.equal(await runCompareCommand(['compare', '--db', db, '--json', '--setups', 'sonnet'], io), 0);
    const j = JSON.parse(out) as { observational: { setups: Array<{ setup: string }> }; controlled: unknown };
    assert.ok(j.observational.setups.length > 0 && j.observational.setups.every((s) => s.setup.includes('sonnet')));
    assert.equal(j.controlled, null);
    assert.equal(await runCompareCommand(['compare', '--db', db, '--type', 'vibes'], io), 1);
    assert.match(err, /Unknown task type/);
    assert.equal(await runCompareCommand(['compare', '--db', db, '--level', 'company'], io), 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('hook payloads captured from real Claude Code 2.1.334 parse; junk is refused with a reason', () => {
  for (const f of ['claude-code-2.1.334-stop.json', 'claude-code-2.1.334-sessionend.json']) {
    const p = parseHookPayload(readFileSync(join(FIX, 'hooks', f), 'utf8'));
    assert.equal(typeof p, 'object', String(p));
    if (typeof p === 'string') continue;
    assert.equal(p.sessionId, '55555555-aaaa-4bbb-8ccc-000000000001');
    assert.match(p.transcriptPath, /\.jsonl$/);
    assert.equal(p.cwd, '/home/dev/acme-app');
  }
  assert.equal(parseHookPayload('nope'), 'payload is not JSON');
  assert.equal(parseHookPayload('[]'), 'payload is not a JSON object');
  assert.match(String(parseHookPayload('{"session_id":"../../x","transcript_path":"/a.jsonl","hook_event_name":"Stop"}')), /session_id/);
  assert.match(String(parseHookPayload('{"session_id":"abc","transcript_path":"/etc/passwd","hook_event_name":"Stop"}')), /transcript_path/);
  assert.match(String(parseHookPayload('{"session_id":"abc","transcript_path":"/a.jsonl","hook_event_name":"PreToolUse"}')), /not one Benchstick records/);
});

/** A Claude Code project folder with one session (from the fixtures) plus its subagents, as Claude Code lays it out. */
function liveProject(root: string): string {
  const src = join(LOGS, '-home-dev-acme-app');
  const dir = join(root, 'projects', '-home-dev-acme-app');
  const id = '44444444-aaaa-4bbb-8ccc-000000000001';
  mkdirSync(join(dir, id, 'subagents'), { recursive: true });
  copyFileSync(join(src, `${id}.jsonl`), join(dir, `${id}.jsonl`));
  for (const a of ['agent-a1b2c3.jsonl', 'agent-d4e5f6.jsonl']) copyFileSync(join(src, id, 'subagents', a), join(dir, id, 'subagents', a));
  copyFileSync(join(src, '11111111-aaaa-4bbb-8ccc-000000000001.jsonl'), join(dir, 'other-session.jsonl'));
  return join(dir, `${id}.jsonl`);
}

/** A path as it appears inside a JSON string (Windows backslashes escaped). */
const jsonInner = (s: string): string => JSON.stringify(s).slice(1, -1);

test('recordHook: off by default (no-op, nothing written); when on, ingests only that session (+ subagents) and logs the event', () => {
  const home = tmp();
  try {
    const transcript = liveProject(home);
    const stop = readFileSync(join(FIX, 'hooks', 'claude-code-2.1.334-stop.json'), 'utf8')
      .replace(/55555555-aaaa-4bbb-8ccc-000000000001/g, '44444444-aaaa-4bbb-8ccc-000000000001')
      .replace('/home/dev/.claude/projects/-home-dev-acme-app/44444444-aaaa-4bbb-8ccc-000000000001.jsonl', jsonInner(transcript));

    assert.equal(readHookConfig(home).recordOutcomes, false);
    assert.equal(recordHook(stop, { home }).status, 'disabled');
    assert.equal(existsSync(join(home, 'benchstick.db')), false);
    assert.equal(existsSync(hookEventsPath(home)), false);

    writeHookConfig(home, { recordOutcomes: true });
    const p = parseHookPayload(stop);
    assert.ok(typeof p === 'object');
    assert.equal(sessionFiles(p).length, 3, 'main transcript + 2 subagent transcripts');
    const e = recordHook(stop, { home, now: () => new Date('2026-12-02T12:00:00Z') });
    assert.equal(e.status, 'ingested', e.detail);
    assert.ok((e.tasks ?? 0) >= 1);
    const store = new Store(join(home, 'benchstick.db'));
    try {
      const ids = new Set(store.loadTasks().map((t) => t.task.sessionId));
      assert.deepEqual([...ids], ['44444444-aaaa-4bbb-8ccc-000000000001'], 'only the hooked session, not the other one in the folder');
      assert.equal(store.lastRun(), null, 'a hook ingest is not recorded as a full scan');
    } finally {
      store.close();
    }
    assert.equal(existsSync(join(home, 'report.html')), false, 'no report render from a hook');
    const log = readFileSync(hookEventsPath(home), 'utf8');
    assert.match(log, /"status":"ingested"/);
    assert.doesNotMatch(log, /FAKEFAKE|last_assistant_message|Done\./, 'the assistant message is never stored');

    assert.equal(recordHook('garbage', { home }).status, 'skipped');
    const gone = stop.replace(jsonInner(transcript), jsonInner(join(home, 'missing.jsonl')));
    assert.equal(recordHook(gone, { home }).detail, 'transcript file not found');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('benchstick hook: enable / status / disable; `record` always exits 0, even on junk', async () => {
  const home = tmp();
  try {
    let out = '';
    const io = (stdin = '') => ({ out: (s: string) => (out += s), err: (s: string) => (out += s), readStdin: () => stdin, home, skipOfflineGuard: true });
    assert.equal(await runHookCommand(['hook', 'record'], io('{bad')), 0);
    assert.equal(await runHookCommand(['hook', 'enable'], io()), 0);
    assert.match(out, /Recording on/);
    assert.equal(await runHookCommand(['hook', 'record'], io('{bad')), 0);
    out = '';
    assert.equal(await runHookCommand(['hook', 'status'], io()), 0);
    assert.match(out, /Recording: on/);
    assert.match(out, /skipped: payload is not JSON/);
    assert.equal(await runHookCommand(['hook', 'disable'], io()), 0);
    assert.equal(readHookConfig(home).recordOutcomes, false);
    assert.equal(await runHookCommand(['hook', 'bogus'], io()), 1);
    assert.equal(await runHookCommand(['hook'], io()), 1);
    writeFileSync(join(home, 'hook.json'), 'not json');
    assert.equal(readHookConfig(home).recordOutcomes, false, 'a broken config means off');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
