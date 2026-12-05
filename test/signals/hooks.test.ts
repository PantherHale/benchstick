import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaudeCodeLines } from '../../src/adapters/logs/claude-code.ts';
import { hookLabel, summarizeHooks } from '../../src/signals/hooks.ts';
import { hooksSection } from '../../src/report/html.ts';
import type { HookRun } from '../../src/types.ts';

const SID = 'sess-1';
const user = (uuid: string, ts: string, text: string): string =>
  JSON.stringify({ type: 'user', uuid, sessionId: SID, timestamp: ts, message: { role: 'user', content: text } });
const hook = (uuid: string, ts: string, attachment: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'attachment', uuid, sessionId: SID, timestamp: ts, isSidechain: false, attachment, ...extra });

const lines = [
  user('u1', '2026-11-01T10:00:00Z', 'build it'),
  // Two hooks on the same tool call and event run in parallel: the wait is the longer one.
  hook('h1', '2026-11-01T10:00:01Z', { type: 'hook_success', hookEvent: 'PreToolUse', hookName: 'PreToolUse:Bash', toolUseID: 't1', durationMs: 1200, exitCode: 0, command: 'node "C:/Users/someone/.claude/plugins/x/scripts/hooks/mcp-health-check.js" standard', stdout: 'big output', stderr: '' }),
  hook('h2', '2026-11-01T10:00:01Z', { type: 'hook_success', hookEvent: 'PreToolUse', hookName: 'PreToolUse:Bash', toolUseID: 't1', durationMs: '800', exitCode: 0, command: 'node -e "require(\'./scripts/hooks/governance-capture.js\')"' }),
  // After the tool: a separate wait on the same tool call.
  hook('h3', '2026-11-01T10:00:05Z', { type: 'hook_non_blocking_error', hookEvent: 'PostToolUse', hookName: 'PostToolUse:Bash', toolUseID: 't1', durationMs: 500, exitCode: 1, command: 'bash ~/hooks/post.sh', stderr: 'boom' }),
  // Async hooks do not hold Claude up.
  hook('h4', '2026-11-01T10:00:05Z', { type: 'async_hook_response', hookEvent: 'PostToolUse', hookName: 'PostToolUse:Bash', toolUseID: 't1', command: 'node tracker.js', exitCode: 0 }),
  hook('h4b', '2026-11-01T10:00:05Z', { type: 'async_hook_response', hookEvent: 'Stop', toolUseID: 't8', exitCode: 1 }),
  hook('h5', '2026-11-01T10:00:06Z', { type: 'hook_cancelled', hookEvent: 'Stop', hookName: 'Stop', toolUseID: 't9' }),
  // Context text a hook added is not a separate run.
  hook('h6', '2026-11-01T10:00:06Z', { type: 'hook_additional_context', hookEvent: 'PostToolUse', toolUseID: 't1', content: ['x'] }),
  // A non-hook attachment is still ignored.
  hook('h7', '2026-11-01T10:00:07Z', { type: 'todo_reminder', content: [] }),
];

test('the Claude Code adapter reads hook runs from attachment entries without making them events', () => {
  const [s] = parseClaudeCodeLines(lines, `/x/${SID}.jsonl`);
  assert.ok(s);
  assert.equal(s.events.length, 1, 'hook records are not conversation events');
  assert.ok(!s.warnings.some((w) => /attachment/.test(w)));
  const runs = s.hooks ?? [];
  assert.deepEqual(runs.map((r) => [r.event, r.durationMs, r.blocking, r.outcome]), [
    ['PreToolUse', 1200, true, 'ok'],
    ['PreToolUse', 800, true, 'ok'],
    ['PostToolUse', 500, true, 'error'],
    ['PostToolUse', null, false, 'ok'],
    ['Stop', null, false, 'error'],
    ['Stop', null, true, 'cancelled'],
  ]);
  assert.equal(runs[0]?.label, 'mcp-health-check.js standard');
  assert.equal(runs[1]?.label, 'governance-capture.js');
  assert.ok(runs.every((r) => r.bytes > 0));
  // The full command (with a user path) is not kept.
  assert.ok(!JSON.stringify(runs).includes('someone'));
});

test('hook wait counts parallel hooks once (the longest), leaves async hooks out, and ranks hooks by time used', () => {
  const [s] = parseClaudeCodeLines(lines, `/x/${SID}.jsonl`);
  const sum = summarizeHooks(s?.hooks ?? [], 1);
  assert.equal(sum.runs, 6);
  assert.equal(sum.asyncRuns, 2);
  assert.equal(sum.waitMs, 1200 + 500);
  assert.equal(sum.processMs, 1200 + 800 + 500);
  assert.equal(sum.errors, 1);
  assert.equal(sum.asyncErrors, 1);
  assert.equal(sum.cancelled, 1);
  assert.equal(sum.sessions, 1);
  const pre = sum.byEvent.find((e) => e.event === 'PreToolUse');
  assert.deepEqual(pre && [pre.waits, pre.waitMs, pre.runs], [1, 1200, 2]);
  assert.equal(sum.byEvent[0]?.event, 'PreToolUse', 'events are ordered by wait, longest first');
  assert.equal(sum.top[0]?.label, 'mcp-health-check.js standard');
});

test('the same tool-call id in two sessions is two waits', () => {
  const run = (session: string): HookRun => ({ at: '2026-11-01T10:00:00Z', session, event: 'PreToolUse', label: 'a.js', group: 't1', durationMs: 1000, blocking: true, outcome: 'ok', bytes: 10 });
  assert.equal(summarizeHooks([run('a'), run('b')], 2).waitMs, 2000);
});

test('hook labels name the script, else a short redacted command', () => {
  assert.equal(hookLabel('"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd" session-start'), 'run-hook.cmd session-start');
  assert.equal(hookLabel('python3 /home/me/check.py'), 'check.py');
  assert.equal(hookLabel('command hook 7'), 'command hook 7');
  assert.equal(hookLabel(''), '(no command recorded)');
  assert.ok(hookLabel('curl -H "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" x').length <= 60);
  assert.ok(!hookLabel('curl -H "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" x').includes('sk-ant-api03-abcdefghij'));
});

test('the report shows hook wait by event and the slowest hooks; nothing when no hooks ran', () => {
  const [s] = parseClaudeCodeLines(lines, `/x/${SID}.jsonl`);
  const html = hooksSection(summarizeHooks(s?.hooks ?? [], 1));
  assert.match(html, /<h2>Hook overhead<\/h2>/);
  assert.match(html, /Before a tool call/);
  assert.match(html, /mcp-health-check\.js standard/);
  assert.match(html, /1 blocking run failed/);
  assert.match(html, /1 async run ended with an error code/);
  assert.equal(hooksSection(summarizeHooks([], 0)), '');
  assert.equal(hooksSection(null), '');
});

test('hook wait in sessions started by scripts or hooks is shown apart, not added to your wait', () => {
  const [s] = parseClaudeCodeLines(lines, `/x/${SID}.jsonl`);
  const sum = { ...summarizeHooks(s?.hooks ?? [], 1), background: { sessions: 3, runs: 9, waitMs: 7_200_000 } };
  assert.match(hooksSection(sum), /Another 2h 0m of hook wait ran inside 3 sessions started by scripts or hooks/);
});
