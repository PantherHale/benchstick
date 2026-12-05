/**
 * Writes a small fake Claude Code transcript (JSONL) for end-to-end tests
 * that need a session pointing at a real (fake) git repository on disk.
 * The line shapes follow test/fixtures/claude-code (Claude Code 2.x format).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type LogStep =
  | { kind: 'prompt'; text: string; at: string }
  | { kind: 'tool'; name: string; input: Record<string, unknown>; at: string; result?: string; isError?: boolean };

export function writeFakeSession(logsRoot: string, sessionId: string, cwd: string, steps: LogStep[], model = 'claude-sonnet-4-5-20250929'): string {
  const dir = join(logsRoot, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const common = { cwd, gitBranch: 'main', version: '2.1.3', userType: 'external', sessionId, isSidechain: false };
  const lines: string[] = [];
  let n = 0;
  const uuid = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  for (const s of steps) {
    if (s.kind === 'prompt') {
      lines.push(JSON.stringify({ ...common, parentUuid: null, type: 'user', message: { role: 'user', content: s.text }, uuid: uuid(), timestamp: s.at }));
      continue;
    }
    const id = `toolu_${n + 1}`;
    lines.push(
      JSON.stringify({
        ...common,
        parentUuid: null,
        type: 'assistant',
        message: {
          id: `msg_${n + 1}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'tool_use', id, name: s.name, input: s.input }],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 },
        },
        requestId: `req_${n + 1}`,
        uuid: uuid(),
        timestamp: s.at,
      }),
    );
    lines.push(
      JSON.stringify({
        ...common,
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: s.result ?? 'ok', ...(s.isError ? { is_error: true } : {}) }] },
        uuid: uuid(),
        timestamp: s.at,
      }),
    );
  }
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}
