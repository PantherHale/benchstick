/** Registry entry for the Claude Code adapter (P0). */
import { defaultClaudeCodeRoot, findClaudeCodeLogs, loadClaudeCodeSessionFiles } from './claude-code.ts';
import type { LogAdapter } from './index.ts';

export const claudeCodeAdapter: LogAdapter = {
  id: 'claude-code',
  label: 'Claude Code',
  defaultRoot: defaultClaudeCodeRoot,
  find: (root) => findClaudeCodeLogs(root),
  load: (files) => loadClaudeCodeSessionFiles(files),
  formatConfidence: 'verified',
  formatNote: 'checked against real Claude Code 2.0.x and 2.1.x transcripts (~/.claude/projects/**/*.jsonl)',
};
