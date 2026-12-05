import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexAdapter, isInjectedUserText, parseCodexLines, parseCodexOutput } from '../../src/adapters/logs/codex.ts';
import { geminiCliAdapter, readConversation } from '../../src/adapters/logs/gemini-cli.ts';
import { aiderAdapter, parseAiderCount, parseSearchReplace } from '../../src/adapters/logs/aider.ts';
import { parseApplyPatch, resolveLogPath } from '../../src/adapters/logs/common.ts';
import { extractAiEdits } from '../../src/tasks/edits.ts';
import { splitSession } from '../../src/tasks/split.ts';
import { computeSignals } from '../../src/signals/index.ts';
import { runScan } from '../../src/scan.ts';
import { Store } from '../../src/store/db.ts';
import type { AssistantEvent, Session, ToolResultEvent, UserPromptEvent } from '../../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FX = join(here, '..', 'fixtures');
process.env.BENCHSTICK_HOME = mkdtempSync(join(tmpdir(), 'cal-p8-home-'));

const prompts = (s: Session) => s.events.filter((e): e is UserPromptEvent => e.kind === 'user_prompt');
const assistants = (s: Session) => s.events.filter((e): e is AssistantEvent => e.kind === 'assistant');
const results = (s: Session) => s.events.filter((e): e is ToolResultEvent => e.kind === 'tool_result').flatMap((e) => e.results);
const calls = (s: Session) => assistants(s).flatMap((a) => a.toolCalls);

describe('codex adapter', () => {
  const root = join(FX, 'codex');
  const sessions = codexAdapter.load(codexAdapter.find(root));
  const s = sessions.find((x) => x.id === 'codex:0199aaaa-bbbb-7ccc-8ddd-000000000001') as Session;

  test('finds both fixture versions', () => {
    assert.equal(codexAdapter.find(root).length, 2);
    assert.equal(sessions.length, 2);
  });

  test('session metadata', () => {
    assert.equal(s.source, 'codex');
    assert.equal(s.projectPath, '/home/dev/acme-app');
    assert.equal(s.gitBranch, 'main');
    assert.equal(s.toolVersion, '0.173.0');
    assert.deepEqual(s.models, ['gpt-5.1-codex']);
  });

  test('typed prompts only, once each, injected context skipped, secrets redacted', () => {
    const p = prompts(s);
    assert.equal(p.length, 2);
    assert.ok(!p[0]?.text.includes('sk-ant-api03'), 'secret redacted');
    assert.ok(p[0]?.text.startsWith('fix the add function'));
    assert.ok(isInjectedUserText('<environment_context>x'));
  });

  test('tool calls normalized: Bash, multi-file apply_patch -> Edit + Write', () => {
    const c = calls(s);
    const names = c.map((x) => x.name);
    assert.deepEqual(names, ['Bash', 'Edit', 'Write', 'Bash', 'Bash']);
    assert.equal(c[0]?.command, 'cat src/math.ts');
    assert.equal(c[1]?.id, 'call_2#1');
    assert.deepEqual(c[1]?.filesWritten, ['/home/dev/acme-app/src/math.ts']);
    assert.equal(c[1]?.input['new_string'], '  return a + b;');
    assert.equal(c[2]?.input['file_path'], '/home/dev/acme-app/test/math.test.ts');
    assert.equal(c[3]?.command, 'npm test');
  });

  test('results: exit codes, patch result fans out, rejection', () => {
    const r = results(s);
    assert.equal(r.find((x) => x.toolUseId === 'call_1')?.exitCode, 0);
    assert.ok(r.find((x) => x.toolUseId === 'call_2#1') && r.find((x) => x.toolUseId === 'call_2#2'));
    const t = r.find((x) => x.toolUseId === 'call_3');
    assert.equal(t?.exitCode, 1);
    assert.equal(t?.isError, true);
    const rej = r.find((x) => x.toolUseId === 'call_4');
    assert.equal(rej?.rejectedByUser, true);
  });

  test('usage: last_token_usage per call, cached split out, duplicate count ignored', () => {
    const total = assistants(s).reduce((a, e) => ({ i: a.i + e.usage.inputTokens, o: a.o + e.usage.outputTokens, c: a.c + e.usage.cacheReadTokens }), { i: 0, o: 0, c: 0 });
    assert.deepEqual(total, { i: 7600 - 6500, o: 280, c: 6500 });
  });

  test('interrupt, compact and warnings', () => {
    assert.equal(s.events.filter((e) => e.kind === 'interrupt').length, 1);
    assert.equal(s.events.filter((e) => e.kind === 'compact').length, 1);
    assert.ok(s.warnings.some((w) => w.includes('not valid JSON')));
    assert.ok(s.warnings.some((w) => w.includes('mystery_record')));
  });

  test('survival sees the AI-added lines; signals see the correction', () => {
    const tasks = splitSession(s);
    const edits = tasks.flatMap((t) => extractAiEdits(t));
    assert.ok(edits.some((e) => e.addedLines.includes('  return a + b;')));
    const sig = tasks.map((t) => computeSignals(t));
    assert.ok(sig.reduce((a, x) => a + x.toolFailures, 0) >= 1);
  });

  test('early 2025 shape', () => {
    const e = sessions.find((x) => x.id === 'codex:0188aaaa-0000-4000-8000-000000000002') as Session;
    assert.equal(prompts(e)[0]?.text, 'add a README');
    assert.equal(calls(e)[0]?.name, 'Write');
    assert.ok(e.warnings.some((w) => w.includes('usage not logged')));
  });

  test('output parsing and patch parsing', () => {
    assert.deepEqual(parseCodexOutput('Exit code: 3\nWall time: 1s').exitCode, 3);
    assert.equal(parseCodexOutput({ content: 'x', success: false }).isError, true);
    const p = parseApplyPatch('*** Begin Patch\n*** Delete File: a.txt\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n x\n-y\n+z\n*** End Patch');
    assert.deepEqual(p.map((f) => [f.op, f.path, f.movedTo]), [['delete', 'a.txt', null], ['update', 'b.txt', 'c.txt']]);
    assert.equal(p[1]?.oldText, 'x\ny');
    assert.equal(p[1]?.newText, 'x\nz');
  });

  test('garbage never throws', () => {
    assert.deepEqual(parseCodexLines(['', 'nope', '[]', '{"type":"event_msg"}'], 'x.jsonl'), []);
  });
});

describe('gemini-cli adapter', () => {
  const root = join(FX, 'gemini-cli', 'v0.72-shape', 'tmp');
  const files = geminiCliAdapter.find(root);
  const sessions = geminiCliAdapter.load(files);
  const s = sessions.find((x) => x.id === 'gemini-cli:2a7f0c11-1111-4222-8333-444455556666') as Session;

  test('finds main, subagent and legacy recordings; subagent folded in', () => {
    assert.equal(files.length, 3);
    assert.equal(sessions.length, 2);
    assert.ok(assistants(s).some((a) => a.isSidechain && a.model === 'gemini-3-flash'));
  });

  test('project path from .project_root, and from projects.json via sha256 for old hash folders', () => {
    assert.equal(s.projectPath, '/home/dev/acme-app');
    const legacy = sessions.find((x) => x.id === 'gemini-cli:legacy-0001') as Session;
    assert.equal(legacy.projectPath, '/home/dev/old-proj');
    assert.equal(calls(legacy)[0]?.name, 'Edit');
  });

  test('prompts: context and tool-response turns skipped, rewind applied, redacted', () => {
    const p = prompts(s).map((x) => x.text);
    assert.equal(p.length, 2);
    assert.ok(!p[0]?.includes('ghp_'), 'token redacted');
    assert.ok(!assistants(s).some((a) => a.text.includes('rewound')));
  });

  test('upsert keeps one assistant per id, $patch updates content, usage split', () => {
    const main = assistants(s).filter((a) => !a.isSidechain);
    assert.equal(main.length, 2);
    assert.equal(main[1]?.text, 'Added the toggle; the build fails on a type error.');
    assert.equal(main[0]?.usage.inputTokens, 1000);
    assert.equal(main[0]?.usage.cacheReadTokens, 4000);
    assert.equal(main[0]?.usage.outputTokens, 180);
  });

  test('tool calls normalized and results mapped', () => {
    assert.deepEqual(calls(s).filter((c) => !c.id.startsWith('s')).map((c) => c.name), ['Read', 'Edit', 'Write', 'Bash', 'Bash', 'activate_skill']);
    const r = results(s);
    const build = r.find((x) => x.toolUseId === 'run_shell_command-4');
    assert.equal(build?.exitCode, 2);
    assert.equal(build?.isError, true);
    assert.equal(r.find((x) => x.toolUseId === 'run_shell_command-5')?.rejectedByUser, true);
    assert.equal(s.events.filter((e) => e.kind === 'interrupt').length, 1);
    assert.ok(s.warnings.some((w) => w.includes('not valid JSON')));
  });

  test('readConversation: rewind to unknown id clears; metadata-less file is skipped', () => {
    const w: string[] = [];
    const c = readConversation('{"sessionId":"a","projectHash":"h"}\n{"id":"1","type":"user","content":"x"}\n{"$rewindTo":"zzz"}\n', w);
    assert.equal(c?.messages.length, 0);
    assert.equal(readConversation('{"id":"1","type":"user","content":"x"}\n', []), null);
  });
});

describe('aider adapter', () => {
  const root = join(FX, 'aider');
  const sessions = aiderAdapter.load(aiderAdapter.find(root));
  const [a, b] = sessions as [Session, Session];

  test('no default folder; one session per "chat started" heading', () => {
    assert.equal(aiderAdapter.defaultRoot(), null);
    assert.equal(sessions.length, 2);
    assert.equal(a.toolVersion, '0.86.2');
    assert.deepEqual(a.models, ['anthropic/claude-sonnet-4-5']);
    assert.equal(a.startedAt, '2026-11-22T14:05:10.000Z');
    assert.ok(a.projectPath?.endsWith('acme-app'));
    assert.ok(a.warnings.some((w) => w.includes('durations are unknown')));
  });

  test('prompts: multi-line joined, slash command marked', () => {
    const p = prompts(a);
    assert.equal(p[0]?.slashCommand, '/add');
    assert.equal(p[1]?.text, 'make greet() say hello in French\nand keep the docstring');
    assert.equal(p.length, 3);
  });

  test('SEARCH/REPLACE -> Edit/Write with results from "Applied edit" and failed matches', () => {
    const c = calls(a);
    assert.deepEqual(c.map((x) => x.name), ['Edit', 'Write', 'Edit']);
    assert.ok(c[1]?.filesWritten[0]?.replace(/\\/g, '/').endsWith('tests/test_greet.py'));
    const r = results(a);
    assert.equal(r.filter((x) => !x.isError).length, 2);
    assert.equal(r.filter((x) => x.isError).length, 1);
    assert.equal(a.events.filter((e) => e.kind === 'interrupt').length, 1);
  });

  test('usage from rounded token report', () => {
    const u = assistants(a)[0]?.usage;
    assert.equal(u?.inputTokens, 1100);
    assert.equal(u?.cacheReadTokens, 1200);
    assert.equal(u?.outputTokens, 140);
    assert.equal(parseAiderCount('12k'), 12000);
    assert.equal(parseAiderCount('950'), 950);
  });

  test('second session: local model, shell command', () => {
    assert.deepEqual(b.models, ['ollama_chat/qwen3-coder:30b']);
    assert.equal(calls(b)[0]?.command, 'pytest -q');
  });

  test('unterminated SEARCH block is ignored', () => {
    assert.deepEqual(parseSearchReplace('a.py\n<<<<<<< SEARCH\nx\n=======\ny\n'), []);
  });
});

describe('scan over several tools', () => {
  test('runScan reads every chosen tool and stores tool per task', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cal-p8-scan-'));
    try {
      const r = runScan({
        tools: ['codex', 'gemini-cli', 'aider'],
        logRoots: { codex: join(FX, 'codex'), 'gemini-cli': join(FX, 'gemini-cli', 'v0.72-shape', 'tmp'), aider: join(FX, 'aider') },
        dbPath: join(dir, 'c.db'),
        reportPath: join(dir, 'r.html'),
        pricesPath: join(dir, 'none.json'),
        rulesPath: join(dir, 'none-rules.json'),
        skipSurvival: true,
        home: dir,
      });
      assert.equal(r.sessions, 6);
      const store = new Store(r.dbPath);
      try {
        const tools = new Set(store.loadTasks().map((t) => t.tool));
        assert.deepEqual([...tools].sort(), ['aider', 'codex', 'gemini-cli']);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--logs alone keeps the old meaning: Claude Code only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cal-p8-scan-'));
    try {
      writeFileSync(join(dir, 'x.txt'), '');
      const r = runScan({ logsRoot: join(dir, 'empty'), dbPath: join(dir, 'c.db'), reportPath: join(dir, 'r.html'), skipSurvival: true, home: dir });
      assert.equal(r.scannedFiles, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('real-file shapes (checked 2026-12-04)', () => {
  test('codex: token_usage_record, world_state and additional_tools are skipped without warnings; usage counted once', () => {
    const ts = '2026-11-24T00:41:44.000Z';
    const usage = { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 1050 };
    const lines = [
      { timestamp: ts, type: 'session_meta', payload: { id: 'real-shape', cwd: '/home/dev/app', cli_version: '0.180.0' } },
      { timestamp: ts, type: 'world_state', payload: { full: true, state: { model: {} } } },
      { timestamp: ts, type: 'turn_context', payload: { model: 'gpt-6.1-sol', cwd: '/home/dev/app' } },
      { timestamp: ts, type: 'response_item', payload: { type: 'additional_tools', id: 'x', role: 'developer', tools: [] } },
      { timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: 'fix the bug' } },
      { timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
      { timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } },
      { timestamp: ts, type: 'token_usage_record', payload: { usage, turn_token_usage: usage, thread_token_usage: usage } },
    ].map((o) => JSON.stringify(o));
    const [s] = parseCodexLines(lines, 'rollout-real-shape.jsonl');
    assert.ok(s);
    assert.deepEqual(s.warnings.filter((w) => /unknown record type/.test(w)), []);
    const a = s.events.filter((e): e is AssistantEvent => e.kind === 'assistant');
    const total = a.reduce((n, e) => n + e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.outputTokens, 0);
    assert.equal(total, 1050, 'counted once, not twice');
  });

  test('resolveLogPath keeps the log\'s own path style on any OS', () => {
    assert.equal(resolveLogPath('/home/dev/app', 'src/a.ts'), '/home/dev/app/src/a.ts');
    assert.equal(resolveLogPath(String.raw`C:\code\app`, 'src/a.ts'), String.raw`C:\code\app\src\a.ts`);
    assert.equal(resolveLogPath('/home/dev/app', '/etc/x'), '/etc/x');
    assert.equal(resolveLogPath(String.raw`C:\code\app`, String.raw`D:\other\x.ts`), String.raw`D:\other\x.ts`);
    assert.equal(resolveLogPath(null, 'src/a.ts'), 'src/a.ts');
  });
});
