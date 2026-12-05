import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addedLinesOf, extractAiEdits, filesWrittenOk, splitLines } from '../../src/tasks/edits.ts';
import { assistant, fail, ok, prompt, rejected, resetClock, task, toolCall, toolResult } from '../helpers/build-session.ts';

test('splitLines handles CRLF and a trailing newline', () => {
  assert.deepEqual(splitLines('a\r\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('x'), ['x']);
});

test('Edit adds only lines not in old_string; Write adds all; MultiEdit sums', () => {
  const e = toolCall('Edit', { file_path: '/r/a.ts', old_string: 'const a = 1;\nconst b = 2;', new_string: 'const a = 1;\n  const b = 3;\nconst c = 4;' }, { id: 'e', filesWritten: ['/r/a.ts'] });
  assert.deepEqual(addedLinesOf(e), ['  const b = 3;', 'const c = 4;']);
  const w = toolCall('Write', { file_path: '/r/b.ts', content: 'one\ntwo\n' }, { id: 'w', filesWritten: ['/r/b.ts'] });
  assert.deepEqual(addedLinesOf(w), ['one', 'two']);
  const m = toolCall('MultiEdit', { file_path: '/r/c.ts', edits: [{ old_string: 'x', new_string: 'x\ny' }, { old_string: 'p', new_string: 'q' }, 'junk'] }, { id: 'm', filesWritten: ['/r/c.ts'] });
  assert.deepEqual(addedLinesOf(m), ['y', 'q']);
  assert.deepEqual(addedLinesOf(toolCall('Read', { file_path: '/r/a.ts' }, { id: 'r' })), []);
});

test('extractAiEdits skips failed and rejected calls, drops redacted lines, keeps sidechain', () => {
  resetClock();
  const good = toolCall('Write', { file_path: '/r/a.ts', content: 'keep me\napi = [REDACTED:secret]' }, { id: 'g', filesWritten: ['/r/a.ts'] });
  const bad = toolCall('Write', { file_path: '/r/b.ts', content: 'never written' }, { id: 'b', filesWritten: ['/r/b.ts'] });
  const no = toolCall('Write', { file_path: '/r/c.ts', content: 'rejected' }, { id: 'n', filesWritten: ['/r/c.ts'] });
  const side = toolCall('Write', { file_path: '/r/d.ts', content: 'from subagent' }, { id: 's', filesWritten: ['/r/d.ts'] });
  const nores = toolCall('Write', { file_path: '/r/e.ts', content: 'log cut off' }, { id: 'x', filesWritten: ['/r/e.ts'] });
  const t = task([
    prompt('write files'),
    assistant({ toolCalls: [good, bad, no] }),
    toolResult([ok('g'), fail('b'), rejected('n')]),
    assistant({ toolCalls: [side], sidechain: true }),
    toolResult(ok('s'), undefined, { sidechain: true }),
    assistant({ toolCalls: [nores] }),
  ]);
  const edits = extractAiEdits(t);
  assert.deepEqual(edits.map((e) => e.file), ['/r/a.ts', '/r/d.ts', '/r/e.ts']);
  assert.deepEqual(edits[0]!.addedLines, ['keep me']);
  assert.equal(edits[1]!.sidechain, true);
  assert.deepEqual(filesWrittenOk(t).sort(), ['/r/a.ts', '/r/d.ts', '/r/e.ts']);
});
