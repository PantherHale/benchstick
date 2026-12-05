import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseClaudeCodeLines } from '../src/adapters/logs/claude-code.ts';
import { runScan, renderFromDb } from '../src/scan.ts';
import { Store } from '../src/store/db.ts';
import { automatedNote } from '../src/report/html.ts';

const ISOLATED = mkdtempSync(join(tmpdir(), 'cal-auto-home-'));
process.env.BENCHSTICK_HOME = join(ISOLATED, 'benchstick');
process.env.CLAUDE_CONFIG_DIR = join(ISOLATED, 'claude');

const T0 = Date.parse('2026-11-04T19:07:53.000Z');
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();

/** A minimal Claude Code 2.1.x transcript: one prompt, one reply. */
function transcript(sessionId: string, prompt: string, origin: 'human' | 'sdk' | null, model: string): string[] {
  const user: Record<string, unknown> = {
    type: 'user', uuid: `${sessionId}-u`, parentUuid: null, sessionId, timestamp: at(0), cwd: '/home/dev/app', version: '2.1.310',
    message: { role: 'user', content: prompt },
  };
  if (origin !== null) {
    user['turnOrigin'] = origin;
  }
  const assistant = {
    type: 'assistant', uuid: `${sessionId}-a`, parentUuid: `${sessionId}-u`, sessionId, timestamp: at(5), cwd: '/home/dev/app',
    message: { id: `${sessionId}-m`, role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 100 } },
  };
  return [JSON.stringify(user), JSON.stringify(assistant)];
}

test('a session whose prompts were all sent by a program is marked automated; typed or unlabelled ones are not', () => {
  const [auto] = parseClaudeCodeLines(transcript('a1', 'Below is a conversation log from a Claude Code session', 'sdk', 'claude-haiku-5-5'), '/x/a1.jsonl');
  const [human] = parseClaudeCodeLines(transcript('h1', 'fix the login bug', 'human', 'claude-opus-5-5'), '/x/h1.jsonl');
  const [old] = parseClaudeCodeLines(transcript('o1', 'fix the login bug', null, 'claude-opus-5-5'), '/x/o1.jsonl');
  assert.equal(auto?.automated, true);
  assert.equal(auto?.events.some((e) => e.kind === 'user_prompt'), false, 'the program-sent prompt is not a user prompt');
  assert.equal(human?.automated, false);
  assert.equal(old?.automated, false, 'older logs without origin labels are treated as human');
});

test('scan keeps automated sessions out of the database, forgets ones stored by older scans, and reports them in one line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cal-auto-'));
  try {
    const root = join(dir, 'projects', '-home-dev-app');
    mkdirSync(root, { recursive: true });
    const humanId = '11111111-aaaa-4bbb-8ccc-000000000001';
    const autoId = '22222222-aaaa-4bbb-8ccc-000000000002';
    writeFileSync(join(root, `${humanId}.jsonl`), transcript(humanId, 'fix the login bug', 'human', 'claude-opus-5-5').join('\n'));
    writeFileSync(join(root, `${autoId}.jsonl`), transcript(autoId, 'Below is a conversation log', 'sdk', 'claude-haiku-5-5').join('\n'));
    const dbPath = join(dir, 'c.db');
    const reportPath = join(dir, 'report.html');

    // An older Benchstick stored the automated session as if it were real work.
    const pre = new Store(dbPath);
    const [stale] = parseClaudeCodeLines(transcript(autoId, 'Below is a conversation log', null, 'claude-haiku-5-5'), join(root, `${autoId}.jsonl`));
    assert.ok(stale);
    pre.saveSession(stale, []);
    pre.close();

    const r = runScan({ logsRoot: join(dir, 'projects'), dbPath, reportPath, pricesPath: join(dir, 'none.json'), skipSurvival: true });
    assert.equal(r.automated.sessions, 1);
    assert.ok(r.automated.usd > 0, 'priced like any other task');

    const store = new Store(dbPath);
    try {
      assert.deepEqual([...new Set(store.loadTasks().map((t) => t.task.sessionId))], [humanId]);
      assert.equal(store.countSessions(), 1, 'the stale automated session row is gone too');
    } finally {
      store.close();
    }
    assert.match(readFileSync(reportPath, 'utf8'), /Left out of every table: 1 automated session \(\$\d+\.\d\d API-price/);
    renderFromDb({ dbPath, reportPath });
    assert.match(readFileSync(reportPath, 'utf8'), /1 automated session/, 'a re-render from the database keeps the note');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no note when nothing was automated', () => {
  assert.equal(automatedNote(null), '');
  assert.equal(automatedNote({ sessions: 0, usd: 0, noReplyTasks: 0 }), '');
  assert.match(automatedNote({ sessions: 0, usd: 0, noReplyTasks: 3 }), /Left out of every table: 3 tasks no model answered/);
});
