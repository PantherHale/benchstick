/** Opt-in leaderboard client: exact payload preview, confirmation, no default endpoint. Fake data only. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runLeaderboardCommand, type LeaderboardIo } from '../../src/commands/leaderboard.ts';
import { NotAnonymousError } from '../../src/share/anonymous.ts';
import { assertPayload, buildPayload, checkEndpoint, payloadHash } from '../../src/share/leaderboard.ts';
import { Store, type StoredTask } from '../../src/store/db.ts';
import type { Session } from '../../src/types.ts';
import { emptyUsage } from '../../src/types.ts';
import { task } from '../helpers/scored-task.ts';
import { fakeTransport } from '../helpers/fake-transport.ts';

const NOW = new Date('2026-12-03T10:00:00Z');

function homeWithTasks(n: number): string {
  const home = mkdtempSync(join(tmpdir(), 'cal-lb-'));
  const store = new Store(join(home, 'benchstick.db'));
  for (let i = 0; i < n; i++) {
    const t = task({ id: `s${i}#0`, model: 'claude-sonnet-4-5', prompt: 'rename the secret billing module' });
    const session: Session = {
      id: `s${i}`, source: 'claude-code', filePath: '/home/dev/.claude/x.jsonl', projectPath: '/home/dev/billing', gitBranch: 'main', toolVersion: '2.1.0',
      startedAt: t.startedAt, endedAt: t.endedAt, models: t.models, events: t.events, warnings: [],
    };
    const st: StoredTask = {
      task: t,
      signals: {
        taskId: t.id, corrections: i % 2, followUps: 0, interrupts: 0, toolRejections: 0, toolCalls: 0, toolFailures: 0, retries: 0, reworkEdits: 0,
        filesTouched: 0, assistantTurns: 1, durationMs: 1, usage: emptyUsage(), peakContextTokens: 0, correctionsMeasured: true,
      },
      cost: { usd: 0.2, unpricedModels: [], priceTableDate: 'x' },
      projectPath: '/home/dev/billing',
      tool: 'claude-code',
    };
    store.saveSession(session, [st]);
  }
  store.close();
  return home;
}

function io(home: string, extra: Partial<LeaderboardIo> = {}): { io: LeaderboardIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s) => out.push(s), err: (s) => err.push(s), home, now: NOW, skipOfflineGuard: true, ask: null, ...extra }, out, err };
}

test('preview shows the exact anonymous payload and its hash; nothing identifying inside', async () => {
  const home = homeWithTasks(4);
  const p = io(home);
  assert.equal(await runLeaderboardCommand(['leaderboard', 'preview'], p.io), 0);
  const text = p.out.join('');
  assert.match(text, /EXACTLY what would be sent \(1 row\(s\), period 2026-12\)/);
  assert.match(text, /SHA-256: [0-9a-f]{64}/);
  for (const leak of ['billing', '/home/dev', 'rename', 's0#0', '2026-12-03', 'main']) assert.ok(!text.split('Not included:')[0]!.includes(leak), `leaks ${leak}`);
  const f = join(home, 'payload.json');
  const w = io(home);
  assert.equal(await runLeaderboardCommand(['leaderboard', 'preview', '--out', f], w.io), 0);
  const saved = JSON.parse(readFileSync(f, 'utf8'));
  assertPayload(saved);
  assert.equal(saved.rows[0]!.tasks, 4);
  assert.equal(saved.rows[0]!.correctionRate, 0.5);
});

test('submit: no default endpoint; needs a terminal "yes" or --yes with the exact hash', async () => {
  const home = homeWithTasks(3);
  const none = io(home);
  assert.equal(await runLeaderboardCommand(['leaderboard', 'submit'], none.io), 1);
  assert.match(none.err.join(''), /no public leaderboard server exists yet/);

  const ft = fakeTransport([{ status: 201, body: {} }]);
  const noTty = io(home, { transport: () => ft.transport });
  assert.equal(await runLeaderboardCommand(['leaderboard', 'submit', '--endpoint', 'https://lb.example.test/v1'], noTty.io), 3);
  assert.equal(ft.requests.length, 0, 'nothing sent without confirmation');

  const wrongHash = io(home, { transport: () => ft.transport });
  assert.equal(await runLeaderboardCommand(['leaderboard', 'submit', '--endpoint', 'https://lb.example.test/v1', '--yes', '--expect-hash', 'abc'], wrongHash.io), 3);
  assert.equal(ft.requests.length, 0);

  const declined = io(home, { transport: () => ft.transport, ask: async () => 'no' });
  assert.equal(await runLeaderboardCommand(['leaderboard', 'submit', '--endpoint', 'https://lb.example.test/v1'], declined.io), 0);
  assert.match(declined.out.join(''), /Not sent/);
  assert.equal(ft.requests.length, 0);

  const yes = io(home, { transport: () => ft.transport, ask: async () => 'yes' });
  assert.equal(await runLeaderboardCommand(['leaderboard', 'submit', '--endpoint', 'https://lb.example.test/v1'], yes.io), 0);
  assert.equal(ft.requests.length, 1);
  assert.equal(ft.requests[0]?.url, 'https://lb.example.test/v1');
  const sent = ft.requests[0]?.rawBody ?? '';
  assert.ok(yes.out.join('').includes(sent.trim()), 'what was sent is exactly what was shown');
});

test('payload checks and endpoint rules', () => {
  const p = buildPayload([], '0.1.0', NOW);
  assert.equal(p.period, '2026-12');
  assert.throws(() => assertPayload({ ...p, member: 'x' }), NotAnonymousError);
  assert.throws(() => assertPayload({ ...p, period: '2026-12-03' }), /YYYY-MM/);
  assert.equal(payloadHash(p), payloadHash(buildPayload([], '0.1.0', NOW)));
  assert.throws(() => checkEndpoint('http://lb.example.test'), /https/);
  assert.throws(() => checkEndpoint('https://u:p@lb.example.test'), /password/);
  assert.equal(checkEndpoint('http://127.0.0.1:9000/x').port, '9000');
});
