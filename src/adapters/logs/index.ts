/**
 * Log adapter registry (P8).
 *
 * Every coding tool whose history Benchstick can read registers ONE adapter
 * here. Scan, the dashboard and everything downstream only see normalized
 * `Session`s (src/types.ts), so adding a tool = one adapter file + one line in
 * LOG_ADAPTERS + versioned fixtures under test/fixtures/<tool>/.
 *
 * Contract every adapter keeps (test/adapters/contract.test.ts):
 * - Offline and read-only (node:fs/path/os only). Never throws on bad data: a
 *   bad line/file becomes a `warnings` entry.
 * - All text redacted with src/privacy/redact.ts before it leaves the adapter.
 * - `Session.source` = the adapter id; `Session.id` prefixed `<id>:` for every
 *   tool except claude-code (keeps old Claude Code ids stable).
 * - Tool calls normalized to the names the rest of the code knows when the
 *   meaning matches: `Write` {file_path, content}, `Edit` {file_path,
 *   old_string, new_string}, `Bash` {command} (+ ToolCall.command), `Read`
 *   {file_path}. A patch touching several files becomes several calls with ids
 *   `<callId>#<n>` and one tool_result each. Unknown tools keep their name.
 * - Usage counted once per model call; when the tool logs only running totals
 *   the adapter takes differences; when it logs none: zeros + a warning,
 *   never invented numbers.
 * - formatConfidence / formatNote say honestly how the format was checked.
 */
import type { Session, ToolSource } from '../../types.ts';
import { claudeCodeAdapter } from './claude-code-adapter.ts';
import { codexAdapter } from './codex.ts';
import { geminiCliAdapter } from './gemini-cli.ts';
import { aiderAdapter } from './aider.ts';

export interface LogAdapter {
  id: ToolSource;
  /** Human name, e.g. "Codex CLI". */
  label: string;
  /** Default folder to look in; null when the tool has no fixed place. */
  defaultRoot(): string | null;
  /** Log files under root. Missing root -> []. */
  find(root: string): string[];
  /** Parse files into sessions. Never throws. */
  load(files: readonly string[]): Session[];
  /**
   * 'verified' = checked against files the real tool wrote; 'source' = checked
   * against the tool's source code; 'unverified' = from docs/examples only.
   */
  formatConfidence: 'verified' | 'source' | 'unverified';
  /** One line: versions checked and how. Shown by `benchstick tools`. */
  formatNote: string;
}

export const LOG_ADAPTERS: readonly LogAdapter[] = [claudeCodeAdapter, codexAdapter, geminiCliAdapter, aiderAdapter];

export function logAdapter(id: string): LogAdapter | undefined {
  return LOG_ADAPTERS.find((a) => a.id === id);
}

export function parseToolList(list: string): ToolSource[] {
  const out: ToolSource[] = [];
  for (const raw of list.split(',')) {
    const id = raw.trim();
    if (id === '') continue;
    const a = logAdapter(id);
    if (!a) throw new Error(`Unknown tool "${id}" (known: ${LOG_ADAPTERS.map((x) => x.id).join(', ')})`);
    if (!out.includes(a.id)) out.push(a.id);
  }
  return out;
}

export interface DiscoveredLogs {
  adapter: LogAdapter;
  root: string | null;
  files: string[];
}

/** Find log files for the chosen tools. `roots` overrides an adapter's default folder. */
export function discoverLogs(tools: readonly ToolSource[], roots: Partial<Record<ToolSource, string>> = {}): DiscoveredLogs[] {
  const out: DiscoveredLogs[] = [];
  for (const id of tools) {
    const adapter = logAdapter(id);
    if (!adapter) continue;
    const root = roots[id] ?? adapter.defaultRoot();
    out.push({ adapter, root, files: root === null ? [] : adapter.find(root) });
  }
  return out;
}
