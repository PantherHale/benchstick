import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultClaudeCodeRoot,
  findClaudeCodeLogs,
  isSubagentFile,
  loadClaudeCodeSessions,
  parseClaudeCodeLines,
  readClaudeCodeFile,
} from '../../src/adapters/logs/claude-code.ts';
import type {
  AssistantEvent,
  InterruptEvent,
  Session,
  SessionEvent,
  ToolResultEvent,
  UserPromptEvent,
} from '../../src/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', 'fixtures', 'claude-code', 'projects');
const PROJ = path.join(ROOT, '-home-dev-acme-app');
const S1 = '11111111-aaaa-4bbb-8ccc-000000000001';
const D1 = '44444444-aaaa-4bbb-8ccc-000000000001';

const prompts = (s: Session) => s.events.filter((e): e is UserPromptEvent => e.kind === 'user_prompt');
const assistants = (s: Session) => s.events.filter((e): e is AssistantEvent => e.kind === 'assistant');
const results = (s: Session) =>
  s.events.filter((e): e is ToolResultEvent => e.kind === 'tool_result').flatMap((e) => e.results);
const interrupts = (s: Session) => s.events.filter((e): e is InterruptEvent => e.kind === 'interrupt');

function only<T>(arr: T[]): T {
  assert.equal(arr.length, 1);
  return arr[0] as T;
}

// --- tiny line builders for inline tests --------------------------------------------------------
let counter = 0;
function u(content: unknown, extra: Record<string, unknown> = {}): string {
  counter++;
  return JSON.stringify({
    type: 'user',
    sessionId: 'sess-x',
    uuid: `u${counter}`,
    parentUuid: null,
    timestamp: `2026-01-01T00:00:${String(counter % 60).padStart(2, '0')}.000Z`,
    cwd: '/tmp/p',
    message: { role: 'user', content },
    ...extra,
  });
}
function a(id: string, content: unknown[], usage: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  counter++;
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-x',
    uuid: `a${counter}`,
    parentUuid: null,
    timestamp: `2026-01-01T00:00:${String(counter % 60).padStart(2, '0')}.000Z`,
    message: { id, model: (extra['model'] as string) ?? 'claude-test-1', role: 'assistant', content, stop_reason: null, usage },
    ...extra,
  });
}
function parseOne(lines: string[], file = '/x/proj/sess-x.jsonl'): Session {
  return only(parseClaudeCodeLines(lines, file));
}

describe('main fixture session', () => {
  const sessions = readClaudeCodeFile(path.join(PROJ, `${S1}.jsonl`));
  const s = only(sessions);

  test('session metadata', () => {
    assert.equal(s.id, S1);
    assert.equal(s.source, 'claude-code');
    assert.equal(s.projectPath, '/home/dev/acme-app');
    assert.equal(s.gitBranch, 'main');
    assert.equal(s.toolVersion, '2.0.14');
    assert.equal(s.startedAt, '2026-11-20T10:00:00.000Z');
    assert.equal(s.endedAt, '2026-11-20T10:00:25.000Z');
    assert.deepEqual(s.models, ['claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805']);
    const ts = s.events.map((e) => Date.parse(e.timestamp));
    assert.deepEqual(ts, [...ts].sort((x, y) => x - y));
  });

  test('streamed chunks merge into one assistant event with usage counted once', () => {
    const merged = assistants(s).filter((e) => e.messageId === 'msg_01FAKE0001');
    const ev = only(merged);
    assert.equal(ev.text, 'I will fix the bug.');
    assert.ok(!ev.text.includes('secret reasoning'));
    assert.equal(ev.toolCalls.length, 1);
    assert.equal(ev.toolCalls[0]?.name, 'Edit');
    assert.deepEqual(ev.toolCalls[0]?.filesWritten, ['/home/dev/acme-app/src/auth.ts']);
    assert.equal(ev.stopReason, 'tool_use');
    assert.deepEqual(ev.usage, {
      inputTokens: 12,
      outputTokens: 250,
      cacheWriteTokens: 1500,
      cacheWrite5mTokens: 1500,
      cacheWrite1hTokens: 0,
      cacheReadTokens: 20000,
    });
    // first chunk's position/uuid kept
    assert.equal(ev.timestamp, '2026-11-20T10:00:05.000Z');
  });

  test('prompt, meta/caveat/local-command/system-reminder filtering, slash command', () => {
    const p = prompts(s);
    assert.deepEqual(
      p.map((e) => [e.text, e.slashCommand]),
      [
        ['/model opus', '/model'],
        ['Fix the login bug in src/auth.ts. Use key [REDACTED:anthropic-key] for testing.', null],  // proves the adapter redacts before storing
        ['no, do not touch .env', null],
        ['now add a test\n[image]', null],
      ],
    );
  });

  test('tool_result pairing, success exit code, is_error failure, rejection', () => {
    const r = results(s);
    const byId = new Map(r.map((x) => [x.toolUseId, x]));
    const toolIds = assistants(s).flatMap((e) => e.toolCalls.map((c) => c.id));
    for (const x of r) assert.ok(toolIds.includes(x.toolUseId), `result ${x.toolUseId} pairs with a tool_use`);

    const edit = byId.get('toolu_01EDIT');
    assert.equal(edit?.isError, false);
    assert.equal(edit?.exitCode, null);

    const bash1 = byId.get('toolu_01BASH1');
    assert.equal(bash1?.isError, true);
    assert.equal(bash1?.rejectedByUser, false);
    assert.equal(bash1?.exitCode, 1);
    assert.match(bash1?.text ?? '', /^Exit code 1/);

    const bash2 = byId.get('toolu_01BASH2');
    assert.equal(bash2?.isError, false);
    assert.equal(bash2?.exitCode, 0);
    assert.equal(bash2?.text, 'All tests passed');

    const write = byId.get('toolu_01WRITE');
    assert.equal(write?.isError, true);
    assert.equal(write?.rejectedByUser, true);

    // two results in one entry
    assert.ok(byId.has('toolu_01MULTI'));
    assert.ok(byId.has('toolu_01NB'));
  });

  test('Bash command and file-writing tools', () => {
    const calls = assistants(s).flatMap((e) => e.toolCalls);
    const bash = calls.find((c) => c.id === 'toolu_01BASH1');
    assert.equal(bash?.command, 'npm test');
    assert.deepEqual(bash?.filesWritten, []);
    assert.deepEqual(calls.find((c) => c.id === 'toolu_01WRITE')?.filesWritten, ['/home/dev/acme-app/.env']);
    assert.deepEqual(calls.find((c) => c.id === 'toolu_01MULTI')?.filesWritten, ['/home/dev/acme-app/src/auth.test.ts']);
    assert.deepEqual(calls.find((c) => c.id === 'toolu_01NB')?.filesWritten, ['/home/dev/acme-app/nb.ipynb']);
  });

  test('both interrupt forms', () => {
    assert.deepEqual(
      interrupts(s).map((e) => e.during),
      ['tool_use', 'response'],
    );
  });

  test('synthetic model kept as event with zero usage, excluded from models', () => {
    const syn = only(assistants(s).filter((e) => e.model === '<synthetic>'));
    assert.equal(syn.text, 'API Error: 529 Overloaded');
    assert.equal(syn.usage.inputTokens + syn.usage.outputTokens + syn.usage.cacheReadTokens, 0);
    assert.ok(!s.models.includes('<synthetic>'));
  });

  test('compact boundary yields exactly one compact event (summary deduped)', () => {
    const c = s.events.filter((e) => e.kind === 'compact');
    assert.equal(c.length, 1);
    assert.equal(c[0]?.uuid, 'sys-compact-0001');
  });

  test('cache write without TTL breakdown defaults to 5m', () => {
    const ev = only(assistants(s).filter((e) => e.messageId === 'msg_01FAKE0006'));
    assert.equal(ev.usage.cacheWriteTokens, 800);
    assert.equal(ev.usage.cacheWrite5mTokens, 800);
    assert.equal(ev.usage.cacheWrite1hTokens, 0);
  });

  test('malformed line and unknown types are warnings, not crashes', () => {
    assert.ok(s.warnings.some((w) => /unparseable JSON/.test(w)), s.warnings.join('\n'));
    // file-history-snapshot / queue-operation / summary are known bookkeeping types: silent.
    assert.ok(!s.warnings.some((w) => /file-history-snapshot|queue-operation|summary/.test(w)), s.warnings.join('\n'));
  });

  test('truly unknown entry types produce one aggregate warning', () => {
    const lines = [
      JSON.stringify({ type: 'brand-new-type', timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'u1' }),
      JSON.stringify({ type: 'brand-new-type', timestamp: '2026-01-01T00:00:01.000Z', sessionId: 'u1' }),
      JSON.stringify({ type: 'user', uuid: 'x1', parentUuid: null, sessionId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'user', content: 'hello there' } }),
    ];
    const [only] = parseClaudeCodeLines(lines, '/fake/u1.jsonl');
    const agg = (only?.warnings ?? []).filter((w) => /ignored \d+ entries of other types/.test(w));
    assert.equal(agg.length, 1);
    assert.match(agg[0] ?? '', /brand-new-type x2/);
  });
});

describe('parseClaudeCodeLines unit cases', () => {
  test('usage is max across chunks, not summed', () => {
    const s = parseOne([
      u('go'),
      a('m1', [{ type: 'text', text: 'a' }], { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }),
      a('m1', [{ type: 'text', text: 'b' }], { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }),
      a('m1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }], { input_tokens: 10, output_tokens: 77, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 }),
    ]);
    const ev = only(assistants(s));
    assert.equal(ev.text, 'a\nb');
    assert.equal(ev.usage.inputTokens, 10);
    assert.equal(ev.usage.outputTokens, 77);
    assert.equal(ev.usage.cacheReadTokens, 100);
    assert.deepEqual(ev.toolCalls[0]?.filesWritten, []);
  });

  test('cache_creation breakdown with 1h tokens', () => {
    const s = parseOne([
      a('m', [], { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } }),
    ]);
    const ev = only(assistants(s));
    assert.equal(ev.usage.cacheWriteTokens, 300);
    assert.equal(ev.usage.cacheWrite5mTokens, 100);
    assert.equal(ev.usage.cacheWrite1hTokens, 200);
  });

  test('isMeta, caveat, local-command stderr, empty text skipped; interrupt in string form', () => {
    const s = parseOne([
      u('real prompt'),
      u('anything', { isMeta: true }),
      u('Caveat: generated by local commands'),
      u('<local-command-stderr>boom</local-command-stderr>'),
      u('   '),
      u('[Request interrupted by user]'),
      u('[Request interrupted by user for tool use]'),
    ]);
    assert.deepEqual(prompts(s).map((p) => p.text), ['real prompt']);
    assert.deepEqual(interrupts(s).map((i) => i.during), ['response', 'tool_use']);
  });

  test('non-human origins (newer versions) are not prompts', () => {
    const s = parseOne([
      u('typed by human', { origin: { kind: 'human' }, promptSource: 'sdk' }),
      u('<task-notification>\n<task-id>abc</task-id>', { origin: { kind: 'task-notification' }, promptSource: 'system' }),
      u('Another Claude session sent a message', { origin: { kind: 'peer' } }),
      u('wake', { promptSource: 'system' }),
      u('<task-notification>\n<task-id>old</task-id>'),
    ]);
    assert.deepEqual(prompts(s).map((p) => p.text), ['typed by human']);
  });

  test('slash command without args and without leading slash', () => {
    const s = parseOne([
      u('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>'),
      u('<command-message>review</command-message>\n<command-name>review</command-name>\n<command-args>PR 12</command-args>'),
    ]);
    assert.deepEqual(prompts(s).map((p) => [p.text, p.slashCommand]), [
      ['/clear', '/clear'],
      ['/review PR 12', '/review'],
    ]);
  });

  test('isCompactSummary without boundary still yields a compact event', () => {
    const s = parseOne([u('summary...', { isCompactSummary: true })]);
    assert.equal(only(s.events).kind, 'compact');
  });

  test('tool use interrupted result is not a real failure; toolUseResult.returnCode used', () => {
    const s = parseOne([
      a('m', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 100' } }, { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } }], {}),
      u([{ type: 'tool_result', tool_use_id: 't1', content: '[Request interrupted by user for tool use]', is_error: true }]),
      u([{ type: 'tool_result', tool_use_id: 't2', content: 'failed', is_error: true }], { toolUseResult: { stdout: '', stderr: 'x', interrupted: false, returnCode: 2 } }),
    ]);
    const r = results(s);
    assert.equal(r[0]?.rejectedByUser, true);
    assert.equal(r[0]?.exitCode, null);
    assert.equal(r[1]?.exitCode, 2);
    assert.equal(r[1]?.rejectedByUser, false);
  });

  test('truncation of tool result and assistant text', () => {
    const s = parseOne([
      a('m', [{ type: 'text', text: 'y'.repeat(5000) }], {}),
      u([{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(5000) }]),
    ]);
    assert.equal(only(assistants(s)).text.length, 4000);
    assert.equal(only(results(s)).text.length, 2000);
  });

  test('multiple sessionIds in one file → one Session each', () => {
    const sessions = readClaudeCodeFile(path.join(PROJ, '22222222-aaaa-4bbb-8ccc-000000000002.jsonl'));
    assert.equal(sessions.length, 2);
    const [first, second] = sessions;
    assert.equal(first?.id, '22222222-aaaa-4bbb-8ccc-000000000001');
    assert.equal(second?.id, '22222222-aaaa-4bbb-8ccc-000000000002');
    assert.equal(second?.gitBranch, 'feature/x');
    assert.equal(second?.toolVersion, '2.0.20');
    assert.deepEqual(second?.models, ['claude-haiku-4-5-20251001']);
    assert.deepEqual(prompts(first as Session).map((p) => p.text), ['first session prompt']);
  });

  test('garbage input never throws', () => {
    const lines = ['', 'null', '42', '[1,2]', '{"type":"user"}', '{"type":"assistant","message":"str"}',
      '{"type":"user","message":{"content":[null, 5, {"type":"tool_result"}]}}', '{"type":7}', '{bad'];
    const sessions = parseClaudeCodeLines(lines, '/x/y.jsonl');
    for (const s of sessions) assert.ok(s.warnings.length > 0);
    assert.doesNotThrow(() => parseClaudeCodeLines(['{"type":"assistant","message":{"content":[{"type":"tool_use","input":null}]}}'], '/x/y.jsonl'));
  });

  test('entries lacking sessionId fall back to the file name', () => {
    const line = JSON.stringify({ type: 'user', uuid: 'q', timestamp: '2026-01-01T00:00:00Z', message: { content: 'hi' } });
    assert.equal(only(parseClaudeCodeLines([line], '/p/abc-123.jsonl')).id, 'abc-123');
  });
});

describe('sidechains', () => {
  test('in-file sidechain: prompt skipped, assistant/tool events kept with isSidechain', () => {
    const s = only(readClaudeCodeFile(path.join(PROJ, '33333333-aaaa-4bbb-8ccc-000000000001.jsonl')));
    assert.deepEqual(prompts(s).map((p) => p.text), ['search the repo for TODOs']);
    const side = s.events.filter((e: SessionEvent) => e.isSidechain);
    assert.deepEqual(side.map((e) => e.kind), ['assistant', 'tool_result', 'assistant']);
    const failed = results(s).find((r) => r.toolUseId === 'toolu_01GREP');
    assert.equal(failed?.isError, true);
    assert.equal(failed?.exitCode, null);
  });

  test('subagent file parsed alone: all events forced sidechain, prompt skipped', () => {
    const f = path.join(PROJ, D1, 'subagents', 'agent-a1b2c3.jsonl');
    assert.ok(isSubagentFile(f));
    assert.ok(isSubagentFile('/p/proj/agent-123.jsonl'));
    assert.ok(!isSubagentFile(path.join(PROJ, `${D1}.jsonl`)));
    const s = only(readClaudeCodeFile(f));
    assert.equal(s.id, D1);
    assert.equal(prompts(s).length, 0);
    assert.ok(s.events.length > 0 && s.events.every((e) => e.isSidechain));
  });

  test('subagent lines without sessionId fall back to parent dir name', () => {
    const s = only(readClaudeCodeFile(path.join(PROJ, D1, 'subagents', 'agent-d4e5f6.jsonl')));
    assert.equal(s.id, D1);
  });
});

describe('loadClaudeCodeSessions and discovery', () => {
  test('loads fixture tree and attaches subagent transcripts to parent', () => {
    const sessions = loadClaudeCodeSessions(ROOT);
    assert.deepEqual(sessions.map((s) => s.id).sort(), [
      S1,
      '22222222-aaaa-4bbb-8ccc-000000000001',
      '22222222-aaaa-4bbb-8ccc-000000000002',
      '33333333-aaaa-4bbb-8ccc-000000000001',
      D1,
    ].sort());
    const d = sessions.find((s) => s.id === D1) as Session;
    assert.equal(d.filePath, path.join(PROJ, `${D1}.jsonl`));
    assert.deepEqual(prompts(d).map((p) => p.text), ['review my diff']);
    assert.deepEqual(
      assistants(d).map((e) => [e.messageId, e.isSidechain]),
      [['msg_01FAKED001', false], ['msg_01FAKED002', true], ['msg_01FAKED003', true]],
    );
    assert.deepEqual(d.models, ['claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001']);
    const bash = results(d).find((r) => r.toolUseId === 'toolu_01RUN');
    assert.equal(bash?.exitCode, 0);
    // merged events stay time-ordered
    const ts = d.events.map((e) => Date.parse(e.timestamp));
    assert.deepEqual(ts, [...ts].sort((x, y) => x - y));
    assert.equal(d.endedAt, '2026-11-20T10:06:50.000Z');
  });

  test('findClaudeCodeLogs on a temp dir: recursive, sorted, jsonl only; missing dir → []', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'benchstick-cc-'));
    try {
      fs.mkdirSync(path.join(tmp, 'b-proj', 'sid', 'subagents'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'a-proj'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'b-proj', 'z.jsonl'), '');
      fs.writeFileSync(path.join(tmp, 'b-proj', 'sid', 'subagents', 'agent-1.jsonl'), '');
      fs.writeFileSync(path.join(tmp, 'a-proj', 'y.jsonl'), '');
      fs.writeFileSync(path.join(tmp, 'a-proj', 'notes.txt'), '');
      assert.deepEqual(findClaudeCodeLogs(tmp), [
        path.join(tmp, 'a-proj', 'y.jsonl'),
        path.join(tmp, 'b-proj', 'sid', 'subagents', 'agent-1.jsonl'),
        path.join(tmp, 'b-proj', 'z.jsonl'),
      ]);
      assert.deepEqual(findClaudeCodeLogs(path.join(tmp, 'does-not-exist')), []);
      assert.deepEqual(loadClaudeCodeSessions(path.join(tmp, 'does-not-exist')), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('default root honours CLAUDE_CONFIG_DIR', () => {
    const prev = process.env['CLAUDE_CONFIG_DIR'];
    try {
      process.env['CLAUDE_CONFIG_DIR'] = '/opt/fake-claude';
      assert.equal(defaultClaudeCodeRoot(), path.join('/opt/fake-claude', 'projects'));
      delete process.env['CLAUDE_CONFIG_DIR'];
      assert.equal(defaultClaudeCodeRoot(), path.join(os.homedir(), '.claude', 'projects'));
    } finally {
      if (prev === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
      else process.env['CLAUDE_CONFIG_DIR'] = prev;
    }
  });

  test('readClaudeCodeFile on missing file → []', () => {
    assert.deepEqual(readClaudeCodeFile('/nonexistent/x.jsonl'), []);
  });
});

test('bookkeeping entry types seen in real 2.1.x transcripts do not produce warnings', () => {
  const ts = '2026-12-01T10:00:00.000Z';
  const sid = '99999999-aaaa-4bbb-8ccc-000000000001';
  const lines = [
    { type: 'user', uuid: 'u1', parentUuid: null, sessionId: sid, timestamp: ts, cwd: '/home/dev/app', message: { role: 'user', content: 'hello' } },
    { type: 'ai-title', aiTitle: 'x', sessionId: sid },
    { type: 'mode', mode: 'auto', sessionId: sid },
    { type: 'session-owner', accountUuid: 'a', organizationUuid: 'o', via: 'v', sessionId: sid },
    { type: 'cost-state', sessionId: sid, totalCostUSD: 1 },
    { type: 'api-request', sessionId: sid, id: 'r', timestamp: ts },
    { type: 'api-request-blob', sessionId: sid, hash: 'h' },
    { type: 'api-request-shape', sessionId: sid, shapeHash: 'h', timestamp: ts },
    { type: 'file-history-delta', messageId: 'm', timestamp: ts },
  ].map((o) => JSON.stringify(o));
  const sessions = parseClaudeCodeLines(lines, `/x/${sid}.jsonl`);
  const warnings = sessions.flatMap((s) => s.warnings);
  assert.ok(!warnings.some((w) => /entries of other types/.test(w)), warnings.join('\n'));
});
