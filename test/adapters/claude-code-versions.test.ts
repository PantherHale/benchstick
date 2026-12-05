import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadClaudeCodeSessionFiles, parseClaudeCodeLines } from '../../src/adapters/logs/claude-code.ts';
import { splitSession } from '../../src/tasks/split.ts';

const SID = 's-ver';
const user = (uuid: string, ts: string, text: string, version: string): string =>
  JSON.stringify({ sessionId: SID, version, type: 'user', uuid, parentUuid: null, timestamp: ts, turnOrigin: 'human', message: { role: 'user', content: text } });
const reply = (id: string, ts: string, version: string): string =>
  JSON.stringify({ sessionId: SID, version, type: 'assistant', uuid: `a-${id}`, parentUuid: null, timestamp: ts, message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } } });

const day1 = [user('u1', '2026-12-01T10:00:00Z', 'fix the login bug', '2.1.330'), reply('m1', '2026-12-01T10:00:05Z', '2.1.330')];
const day3 = [user('u2', '2026-12-03T09:00:00Z', 'now add a logout button', '2.1.332'), reply('m2', '2026-12-03T09:00:05Z', '2.1.332')];

test('a session resumed on a newer tool version keeps when the version changed; each task gets the version it ran on', () => {
  const [s] = parseClaudeCodeLines([...day1, ...day3], '/p/s-ver.jsonl');
  assert.ok(s);
  assert.equal(s.toolVersion, '2.1.330', 'the first version stays the session\'s version');
  assert.deepEqual(s.toolVersions, [
    { from: '2026-12-01T10:00:00Z', version: '2.1.330' },
    { from: '2026-12-03T09:00:00Z', version: '2.1.332' },
  ]);
  assert.deepEqual(splitSession(s).map((t) => t.toolVersion), ['2.1.330', '2.1.332']);
});

test('one version for the whole session: no history is kept and every task gets that version', () => {
  const [s] = parseClaudeCodeLines([...day1, user('u2', '2026-12-03T09:00:00Z', 'now add a logout button', '2.1.330')], '/p/s-ver.jsonl');
  assert.equal(s?.toolVersions, undefined);
  assert.deepEqual(splitSession(s!).map((t) => t.toolVersion), ['2.1.330', '2.1.330']);
});

test('the same session in two files on different versions is merged into one history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'benchstick-ver-'));
  try {
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, day3.join('\n'));
    writeFileSync(b, day1.join('\n'));
    const [s] = loadClaudeCodeSessionFiles([a, b]);
    assert.deepEqual(s?.toolVersions?.map((m) => m.version), ['2.1.330', '2.1.332']);
    assert.deepEqual(splitSession(s!).map((t) => t.toolVersion), ['2.1.330', '2.1.332']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
