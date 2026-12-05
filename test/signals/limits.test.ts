import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasNoModelReply, limitHits, summarizeLimits } from '../../src/signals/limits.ts';
import { limitsNote } from '../../src/report/html.ts';
import type { AssistantEvent, Session, Task, UserPromptEvent } from '../../src/types.ts';

let n = 0;
const assistant = (model: string, text: string, ts: string): AssistantEvent => ({
  kind: 'assistant',
  uuid: `a${n}`,
  parentUuid: null,
  timestamp: ts,
  isSidechain: false,
  messageId: `m${n++}`,
  model,
  text,
  toolCalls: [],
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 },
  stopReason: null,
} as unknown as AssistantEvent);
const prompt = (text: string, ts: string): UserPromptEvent => ({ kind: 'user_prompt', uuid: `u${n++}`, parentUuid: null, timestamp: ts, isSidechain: false, text, slashCommand: null });

const session = (events: Session['events']): Session => ({
  id: 's', source: 'claude-code', filePath: '/x', projectPath: null, gitBranch: null, toolVersion: null,
  startedAt: '2026-11-01T00:00:00Z', endedAt: '2026-11-02T00:00:00Z', models: [], events, warnings: [],
});
const task = (events: Task['events']): Task => ({ id: 's#0', sessionId: 's', index: 0, prompt: '', startedAt: '', endedAt: '', models: [], boundary: 'session_start', events });

test('limit notices from the tool are counted with the model used just before; other synthetic notices are not', () => {
  const s = session([
    prompt('build it', '2026-11-01T10:00:00Z'),
    assistant('claude-opus-5-5', 'working', '2026-11-01T10:01:00Z'),
    assistant('<synthetic>', "You've hit your 5-hour limit · resets 4:00pm", '2026-11-01T10:02:00Z'),
    assistant('<synthetic>', 'Failed to authenticate: OAuth session expired', '2026-11-01T11:00:00Z'),
    assistant('claude-sonnet-5-5', 'ok', '2026-11-03T09:00:00Z'),
    assistant('<synthetic>', 'You’ve hit your weekly limit · resets Nov 30', '2026-11-03T09:05:00Z'),
  ]);
  const hits = limitHits(s);
  assert.deepEqual(hits.map((h) => [h.kind, h.modelBefore]), [['5-hour', 'claude-opus-5-5'], ['weekly', 'claude-sonnet-5-5']]);
  const sum = summarizeLimits(hits);
  assert.equal(sum.total, 2);
  assert.deepEqual(sum.byKind, { '5-hour': 1, weekly: 1 });
  assert.equal(sum.last, '2026-11-03T09:05:00Z');
  const note = limitsNote(sum);
  assert.match(note, /stopped work 2 times: 1× the 5-hour limit, 1× the weekly limit/);
  assert.equal(limitsNote(summarizeLimits([])), '');
});

test('repeated notices for one limit window (retries, subagents, parallel sessions) are one hit; the next day is a new one', () => {
  const hit = (at: string, resets: string) => ({ at, kind: '5-hour' as const, modelBefore: 'claude-opus-5-5', resets });
  const sum = summarizeLimits([
    hit('2026-11-01T10:00:00Z', '4:00pm (Asia/Kolkata)'),
    hit('2026-11-01T10:05:00Z', '4:00pm (Asia/Kolkata)'),
    hit('2026-11-01T10:06:00Z', '4:00pm (Asia/Kolkata)'),
    hit('2026-11-01T12:00:00Z', '9:00pm (Asia/Kolkata)'),
    hit('2026-11-02T10:30:00Z', '4:00pm (Asia/Kolkata)'),
  ]);
  assert.equal(sum.total, 3);
  const [first] = limitHits(session([assistant('<synthetic>', "You've hit your 5-hour limit · resets 9:40pm (Asia/Kolkata)", '2026-11-01T10:00:00Z')]));
  assert.equal(first?.resets, '9:40pm (Asia/Kolkata)');
});

test('a task is "no model reply" when nothing answered or only the tool\'s own notices did', () => {
  assert.equal(hasNoModelReply(task([prompt('hi', 't')])), true);
  assert.equal(hasNoModelReply(task([prompt('hi', 't'), assistant('<synthetic>', "You've hit your 5-hour limit", 't')])), true);
  assert.equal(hasNoModelReply(task([prompt('hi', 't'), assistant('claude-opus-5-5', 'hello', 't')])), false);
});
