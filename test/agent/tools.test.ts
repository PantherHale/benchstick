import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallPart } from '../../src/adapters/providers/types.ts';
import { NEUTRAL_LIMITS, TOOL_SPECS, executeTool, globToRegExp, toolsHash, truncateOutput, withLimitOverrides } from '../../src/agent/index.ts';
import type { AgentLimits, ToolContext } from '../../src/agent/index.ts';

let base: string;
let ws: string;
let outside: string;

function ctx(limits: AgentLimits = NEUTRAL_LIMITS): ToolContext {
  return { workspace: ws, limits, env: { PATH: process.env.PATH } };
}
function call(name: string, args: Record<string, unknown>, extra: Partial<ToolCallPart> = {}): ToolCallPart {
  return { type: 'tool_call', id: 'c1', name, arguments: args, ...extra };
}
const run = (name: string, args: Record<string, unknown>, limits?: AgentLimits) => executeTool(call(name, args), ctx(limits));

before(() => {
  base = mkdtempSync(join(tmpdir(), 'ys-tools-'));
  ws = join(base, 'ws');
  outside = join(base, 'outside');
  mkdirSync(ws);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET\n');
  writeFileSync(join(ws, 'lines.txt'), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  mkdirSync(join(ws, 'src'));
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const foo = 1;\nconst bar = foo + 1;\n');
  writeFileSync(join(ws, 'src', 'b.js'), 'const foo = 2;\n');
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'const foo = 3;\n');
  mkdirSync(join(ws, '.git'));
  writeFileSync(join(ws, '.git', 'config'), 'foo = 4\n');
  writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x66, 0x6f, 0x6f, 0, 1, 2]));
  symlinkSync(outside, join(ws, 'escape'));
  symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape-file.txt'));
  symlinkSync(join(ws, 'lines.txt'), join(ws, 'inner-link.txt'));
});
after(() => rmSync(base, { recursive: true, force: true }));

describe('specs', () => {
  test('exactly four tools with simple strict schemas', () => {
    assert.deepEqual(TOOL_SPECS.map((t) => t.name), ['read_file', 'edit_file', 'bash', 'search']);
    for (const t of TOOL_SPECS) {
      assert.equal(t.parameters.type, 'object');
      assert.equal(t.parameters.additionalProperties, false);
      assert.ok(Array.isArray(t.parameters.required));
    }
    assert.match(toolsHash(), /^[0-9a-f]{64}$/);
    assert.equal(toolsHash(), toolsHash());
  });
});

describe('read_file', () => {
  test('line-numbered output with offset and limit', async () => {
    const all = await run('read_file', { path: 'lines.txt' });
    assert.equal(all.isError, false);
    assert.match(all.content, /^ 1\tline 1\n/);
    assert.match(all.content, /10\tline 10$/);
    const part = await run('read_file', { path: 'lines.txt', offset: 3, limit: 2 });
    assert.equal(part.content.split('\n')[0], '3\tline 3');
    assert.match(part.content, /4\tline 4\n\[showing lines 3-4 of 10; use offset=5 to continue\]/);
    const str = await run('read_file', { path: 'lines.txt', offset: '9' });
    assert.match(str.content, /^ 9\tline 9\n10\tline 10$/);
  });
  test('readMaxLines caps the limit', async () => {
    const r = await run('read_file', { path: 'lines.txt', limit: 100 }, withLimitOverrides({ readMaxLines: 3 }));
    assert.match(r.content, /showing lines 1-3 of 10/);
  });
  test('errors: missing file, offset past end, bad args, binary, directory listing', async () => {
    const missing = await run('read_file', { path: 'nope.txt' });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /file not found: nope.txt/);
    assert.match((await run('read_file', { path: 'lines.txt', offset: 50 })).content, /past the end.*10 lines/);
    assert.match((await run('read_file', { path: 'lines.txt', offset: 0 })).content, /positive integer/);
    assert.match((await run('read_file', {})).content, /missing required argument "path"/);
    assert.match((await run('read_file', { path: 'lines.txt', bogus: 1 })).content, /unknown argument "bogus"/);
    assert.match((await run('read_file', { path: 'bin.dat' })).content, /binary/);
    const dir = await run('read_file', { path: 'src' });
    assert.equal(dir.isError, false);
    assert.match(dir.content, /a\.ts\nb\.js/);
  });
  test('symlink inside the workspace is fine', async () => {
    const r = await run('read_file', { path: 'inner-link.txt', limit: 1 });
    assert.equal(r.isError, false);
    assert.match(r.content, /line 1/);
  });
});

describe('path escapes are rejected', () => {
  for (const [label, p] of [
    ['..', '../outside/secret.txt'],
    ['nested ..', 'src/../../outside/secret.txt'],
    ['absolute outside', '/etc/passwd'],
    ['proc', '/proc/self/environ'],
    ['symlinked dir', 'escape/secret.txt'],
    ['symlinked file', 'escape-file.txt'],
  ] as const) {
    test(`read_file ${label}`, async () => {
      const r = await run('read_file', { path: p });
      assert.equal(r.isError, true);
      assert.match(r.content, /outside the workspace/);
      assert.ok(!r.content.includes('TOP SECRET'));
    });
  }
  test('edit_file cannot create through a symlinked dir or ..', async () => {
    const a = await run('edit_file', { path: 'escape/new.txt', old_string: '', new_string: 'x' });
    assert.equal(a.isError, true);
    assert.ok(!existsSync(join(outside, 'new.txt')));
    const b = await run('edit_file', { path: '../outside/secret.txt', old_string: 'TOP', new_string: 'NOT' });
    assert.equal(b.isError, true);
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'TOP SECRET\n');
  });
  test('search cannot start outside', async () => {
    const r = await run('search', { pattern: 'SECRET', path: 'escape' });
    assert.equal(r.isError, true);
  });
  test('absolute path inside the workspace is allowed', async () => {
    const r = await run('read_file', { path: join(ws, 'lines.txt'), limit: 1 });
    assert.equal(r.isError, false);
  });
});

describe('edit_file', () => {
  test('unique match is replaced', async () => {
    writeFileSync(join(ws, 'e1.txt'), 'alpha\nbeta\ngamma\n');
    const r = await run('edit_file', { path: 'e1.txt', old_string: 'beta', new_string: 'BETA\nBETA2' });
    assert.equal(r.isError, false, r.content);
    assert.match(r.content, /replaced 1 occurrence \(now lines 2-3\)/);
    assert.equal(readFileSync(join(ws, 'e1.txt'), 'utf8'), 'alpha\nBETA\nBETA2\ngamma\n');
  });
  test('$ patterns in new_string are literal', async () => {
    writeFileSync(join(ws, 'e2.txt'), 'x = 1\n');
    await run('edit_file', { path: 'e2.txt', old_string: '1', new_string: "$& $1 $$" });
    assert.equal(readFileSync(join(ws, 'e2.txt'), 'utf8'), 'x = $& $1 $$\n');
  });
  test('multiple matches are refused with a count', async () => {
    writeFileSync(join(ws, 'e3.txt'), 'a\na\na\n');
    const r = await run('edit_file', { path: 'e3.txt', old_string: 'a', new_string: 'b' });
    assert.equal(r.isError, true);
    assert.match(r.content, /matches 3 places/);
    assert.equal(readFileSync(join(ws, 'e3.txt'), 'utf8'), 'a\na\na\n');
  });
  test('missing match explains what to do', async () => {
    writeFileSync(join(ws, 'e4.txt'), 'hello\n');
    const r = await run('edit_file', { path: 'e4.txt', old_string: 'goodbye', new_string: 'x' });
    assert.equal(r.isError, true);
    assert.match(r.content, /not found in e4.txt.*exactly/);
    const nofile = await run('edit_file', { path: 'nofile.txt', old_string: 'a', new_string: 'b' });
    assert.match(nofile.content, /file not found/);
    const same = await run('edit_file', { path: 'e4.txt', old_string: 'hello', new_string: 'hello' });
    assert.match(same.content, /identical/);
  });
  test('empty old_string creates a new file (with parents) but never overwrites', async () => {
    const r = await run('edit_file', { path: 'new/dir/f.txt', old_string: '', new_string: 'one\ntwo\n' });
    assert.equal(r.isError, false, r.content);
    assert.match(r.content, /Created new\/dir\/f.txt \(2 lines\)/);
    assert.equal(readFileSync(join(ws, 'new/dir/f.txt'), 'utf8'), 'one\ntwo\n');
    const again = await run('edit_file', { path: 'new/dir/f.txt', old_string: '', new_string: 'x' });
    assert.equal(again.isError, true);
    assert.match(again.content, /already exists/);
    assert.equal(readFileSync(join(ws, 'new/dir/f.txt'), 'utf8'), 'one\ntwo\n');
  });
  test('argument type errors', async () => {
    const r = await run('edit_file', { path: 'e4.txt', old_string: 1, new_string: 'x' });
    assert.match(r.content, /"old_string" must be a string/);
    const m = await run('edit_file', { path: 'e4.txt', old_string: 'x' });
    assert.match(m.content, /missing required argument "new_string"/);
  });
});

describe('search', () => {
  test('finds matches as path:line: text, skipping .git, node_modules and binaries', async () => {
    const r = await run('search', { pattern: 'foo' });
    assert.equal(r.isError, false);
    const lines = r.content.split('\n');
    assert.ok(lines.includes('src/a.ts:1: export const foo = 1;'));
    assert.ok(lines.includes('src/a.ts:2: const bar = foo + 1;'));
    assert.ok(lines.includes('src/b.js:1: const foo = 2;'));
    assert.ok(!r.content.includes('node_modules'));
    assert.ok(!r.content.includes('.git'));
    assert.ok(!r.content.includes('bin.dat'));
  });
  test('does not follow symlinks out of the workspace', async () => {
    const r = await run('search', { pattern: 'TOP SECRET' });
    assert.equal(r.content, 'No matches.');
  });
  test('glob and path filters', async () => {
    const ts = await run('search', { pattern: 'foo', glob: '*.ts' });
    assert.ok(ts.content.split('\n').every((l) => l.startsWith('src/a.ts:')), ts.content);
    const brace = await run('search', { pattern: 'foo', glob: 'src/**/*.{js,md}' });
    assert.equal(brace.content, 'src/b.js:1: const foo = 2;');
    const p = await run('search', { pattern: 'foo', path: 'src/b.js' });
    assert.equal(p.content, 'src/b.js:1: const foo = 2;');
  });
  test('results are capped', async () => {
    const r = await run('search', { pattern: 'line', path: 'lines.txt' }, withLimitOverrides({ searchMaxResults: 3 }));
    assert.equal(r.content.split('\n').length, 4);
    assert.match(r.content, /results capped at 3/);
  });
  test('invalid regex is an error result', async () => {
    const r = await run('search', { pattern: '(' });
    assert.equal(r.isError, true);
    assert.match(r.content, /invalid regular expression/);
  });
  test('globToRegExp', () => {
    assert.ok(globToRegExp('**/*.ts').test('a/b/c.ts'));
    assert.ok(globToRegExp('**/*.ts').test('c.ts'));
    assert.ok(!globToRegExp('*.ts').test('a/c.ts'));
    assert.ok(globToRegExp('file?.txt').test('file1.txt'));
    assert.ok(!globToRegExp('*.ts').test('a.tsx'));
  });
});

describe('dispatch and truncation', () => {
  test('unknown tool and argument errors never throw', async () => {
    const u = await executeTool(call('rm_rf', {}), ctx());
    assert.equal(u.isError, true);
    assert.match(u.content, /unknown tool "rm_rf"/);
    const bad = await executeTool(call('read_file', {}, { argumentsError: 'Unexpected token }', rawArguments: '{"path": }' }), ctx());
    assert.equal(bad.isError, true);
    assert.match(bad.content, /not a valid JSON object/);
    const arr = await executeTool(call('read_file', [] as unknown as Record<string, unknown>), ctx());
    assert.equal(arr.isError, true);
  });
  test('output is truncated with a marker', async () => {
    writeFileSync(join(ws, 'big.txt'), 'x'.repeat(5000) + '\n');
    const r = await run('read_file', { path: 'big.txt' }, withLimitOverrides({ toolOutputMaxChars: 1000 }));
    assert.ok(r.content.length < 1100);
    assert.match(r.content, /\[truncated \d+ chars\]/);
    assert.equal(truncateOutput('short', 100), 'short');
    const t = truncateOutput('a'.repeat(50) + 'b'.repeat(50), 20);
    assert.equal(t, 'a'.repeat(10) + '\n[truncated 80 chars]\n' + 'b'.repeat(10));
  });
  test('bash tool reports exit code and runs in the workspace', async () => {
    const ok = await run('bash', { command: 'pwd' });
    assert.equal(ok.isError, false);
    assert.match(ok.content, /^\[exit code 0\]\n/);
    assert.ok(ok.content.trim().endsWith('/ws'));
    const fail = await run('bash', { command: 'echo boom >&2; exit 3' });
    assert.equal(fail.isError, true);
    assert.equal(fail.content, '[exit code 3]\nboom\n');
  });
});
