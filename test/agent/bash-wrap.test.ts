import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBash } from '../../src/agent/bash.ts';
import { executeTool, NEUTRAL_LIMITS } from '../../src/agent/index.ts';

test('P3: runBash runs the command through a sandbox wrapper when given one', async () => {
  const seen: string[] = [];
  const r = await runBash('echo inner', {
    cwd: '/',
    timeoutMs: 5000,
    maxOutputChars: 1000,
    env: { PATH: process.env['PATH'] ?? '' },
    wrap: (cmd) => {
      seen.push(cmd);
      return { file: 'bash', args: ['-c', `echo wrapped; ${cmd}`] };
    },
  });
  assert.deepEqual(seen, ['echo inner']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output, 'wrapped\ninner\n');
});

test('P3: the bash tool passes ToolContext.bashWrap to runBash', async () => {
  let calls = 0;
  const res = await executeTool(
    { type: 'tool_call', id: 'c1', name: 'bash', arguments: { command: 'echo hi' } },
    {
      workspace: process.cwd(),
      limits: NEUTRAL_LIMITS,
      env: { PATH: process.env['PATH'] ?? '' },
      bashWrap: (cmd) => {
        calls++;
        return { file: 'bash', args: ['-c', cmd] };
      },
    },
  );
  assert.equal(calls, 1);
  assert.match(res.content, /\[exit code 0\]\nhi/);
});
