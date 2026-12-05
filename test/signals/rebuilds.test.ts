import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheRebuilds, summarizeRebuilds, REBUILD_MIN_TOKENS } from '../../src/signals/rebuilds.ts';
import { rebuildsSection } from '../../src/report/html.ts';
import { BUILTIN_PRICES } from '../../src/pricing/prices.ts';
import type { AssistantEvent, CompactEvent, Session, SessionEvent, UserPromptEvent } from '../../src/types.ts';

let n = 0;
const reply = (ts: string, model: string, cacheWrite: number, opts: { sidechain?: boolean; read?: number } = {}): AssistantEvent => ({
  kind: 'assistant', uuid: `a${n}`, parentUuid: null, timestamp: ts, isSidechain: opts.sidechain ?? false,
  messageId: `m${n++}`, model, text: '', toolCalls: [], stopReason: null,
  usage: { inputTokens: 10, outputTokens: 100, cacheWriteTokens: cacheWrite, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: opts.read ?? 0 },
});
const prompt = (ts: string, text: string, slashCommand: string | null = null): UserPromptEvent => ({
  kind: 'user_prompt', uuid: `u${n++}`, parentUuid: null, timestamp: ts, isSidechain: false, text, slashCommand,
});
const compact = (ts: string): CompactEvent => ({ kind: 'compact', uuid: `c${n++}`, parentUuid: null, timestamp: ts, isSidechain: false });
const session = (events: SessionEvent[]): Session => ({
  id: 's1', source: 'claude-code', filePath: '/x', projectPath: null, gitBranch: null, toolVersion: null,
  startedAt: events[0]?.timestamp ?? '', endedAt: '', models: [], events, warnings: [],
});

const S = 'claude-sonnet-5-5';
const O = 'claude-opus-5-5';
const BIG = 100_000;

const events: SessionEvent[] = [
  prompt('2026-11-01T10:00:00Z', 'build it'),
  reply('2026-11-01T10:00:10Z', S, BIG), // session start
  reply('2026-11-01T10:00:20Z', S, 2_000, { read: BIG }), // small write: not a rebuild
  reply('2026-11-01T10:00:30Z', S, BIG, { sidechain: true }), // subagent: left out
  prompt('2026-11-01T10:01:00Z', '/model opus', '/model'),
  reply('2026-11-01T10:01:10Z', O, BIG), // model switch
  prompt('2026-11-01T10:20:00Z', 'next'),
  reply('2026-11-01T10:20:10Z', O, BIG), // idle 5-60 min
  prompt('2026-11-01T12:00:00Z', 'back'),
  reply('2026-11-01T12:00:10Z', O, BIG), // idle over an hour
  compact('2026-11-01T12:01:00Z'),
  reply('2026-11-01T12:01:10Z', O, BIG), // compaction
  reply('2026-11-01T12:01:20Z', O, BIG), // other: large new content
];

test('cache rebuilds on the main chain are found and given a cause', () => {
  const hits = cacheRebuilds(session(events), BUILTIN_PRICES);
  assert.deepEqual(hits.map((h) => h.cause), ['session_start', 'model_switch', 'idle_short', 'idle_long', 'compaction', 'new_content']);
  assert.ok(hits.every((h) => h.tokens >= REBUILD_MIN_TOKENS));
  // Sonnet 5.5: 100k written at the 5-minute rate (1.25 x $2/M) = $0.25; as cache reads ($0.10/M) it would have been $0.01.
  assert.ok(Math.abs((hits[0]?.usd ?? 0) - 0.25) < 1e-9);
  assert.ok(Math.abs((hits[0]?.extraUsd ?? 0) - 0.24) < 1e-9);
});

test('a reply on a different model with no /model command still counts as a model switch', () => {
  const hits = cacheRebuilds(session([reply('2026-11-01T10:00:00Z', S, BIG), reply('2026-11-01T10:00:30Z', O, BIG)]), BUILTIN_PRICES);
  assert.deepEqual(hits.map((h) => h.cause), ['session_start', 'model_switch']);
});

test('an unpriced model is counted but not priced', () => {
  const hits = cacheRebuilds(session([reply('2026-11-01T10:00:00Z', 'mystery-model', BIG)]), BUILTIN_PRICES);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.usd, null);
  const sum = summarizeRebuilds(hits);
  assert.equal(sum.unpriced, 1);
  assert.equal(sum.usd, 0);
});

test('the summary adds up by cause, most costly first, and the report explains each cause', () => {
  const sum = summarizeRebuilds(cacheRebuilds(session(events), BUILTIN_PRICES));
  assert.equal(sum.rebuilds, 6);
  assert.equal(sum.tokens, 6 * BIG);
  assert.equal(sum.byCause.length, 6);
  assert.equal(sum.byCause[0]?.cause !== 'session_start', true, 'Opus rebuilds cost more than the Sonnet session start');
  const html = rebuildsSection(sum);
  assert.match(html, /<h2>Cache rebuilds<\/h2>/);
  assert.match(html, /Switched model/);
  assert.match(html, /Came back after an hour or more/);
  assert.equal(rebuildsSection(summarizeRebuilds([])), '');
  assert.equal(rebuildsSection(null), '');
});
