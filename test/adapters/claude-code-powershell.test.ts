import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClaudeCodeLines } from '../../src/adapters/logs/claude-code.ts';
import type { AssistantEvent } from '../../src/types.ts';

test('a PowerShell call keeps its command, like Bash, so rule checks and shell writes see it', () => {
  const [s] = parseClaudeCodeLines(
    [
      JSON.stringify({ sessionId: 'ps', type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T10:00:00Z', turnOrigin: 'human', message: { role: 'user', content: 'commit it' } }),
      JSON.stringify({
        sessionId: 'ps',
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-12-01T10:00:05Z',
        message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { command: 'git commit -m "x"' } }], usage: { input_tokens: 1, output_tokens: 1 } },
      }),
    ],
    '/p/ps.jsonl',
  );
  const call = (s?.events.find((e) => e.kind === 'assistant') as AssistantEvent | undefined)?.toolCalls[0];
  assert.equal(call?.name, 'PowerShell');
  assert.equal(call?.command, 'git commit -m "x"');
});
