import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOG_ADAPTERS, parseToolList } from '../../src/adapters/logs/index.ts';

test('every registered log adapter keeps the contract on missing and garbage input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cal-contract-'));
  try {
    const garbage = join(dir, 'chats');
    mkdirSync(garbage, { recursive: true });
    const files = ['rollout-x.jsonl', 'session-x.json', 'session-y.jsonl', 'x.jsonl', '.aider.chat.history.md'].map((n) => join(garbage, n));
    for (const f of files) writeFileSync(f, '\u0000{{{ not a log\n[1,2]\n"str"\n# aider chat started at nonsense\n');
    for (const a of LOG_ADAPTERS) {
      assert.deepEqual(a.find(join(dir, 'missing')), [], `${a.id}: find on missing dir`);
      assert.deepEqual(a.load([]), [], `${a.id}: load([])`);
      const sessions = a.load([...a.find(dir), ...files, join(dir, 'missing.jsonl')]);
      for (const s of sessions) {
        assert.equal(s.source, a.id);
        if (a.id !== 'claude-code') assert.ok(s.id.startsWith(`${a.id}:`), `${a.id}: id prefix`);
      }
      assert.ok(['verified', 'source', 'unverified'].includes(a.formatConfidence));
      assert.ok(a.formatNote.length > 10);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ids are unique and parseToolList validates', () => {
  const ids = LOG_ADAPTERS.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(parseToolList('codex, aider,codex'), ['codex', 'aider']);
  assert.throws(() => parseToolList('nope'), /Unknown tool/);
});
