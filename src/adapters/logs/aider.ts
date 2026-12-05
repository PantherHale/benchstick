/**
 * Aider log adapter (P8).
 *
 * Aider writes a Markdown chat log per repository: <repo>/.aider.chat.history.md
 * (or the file given by --chat-history-file). There is no fixed global folder,
 * so this adapter has NO default root: point it at a repo, a folder of repos,
 * or the file itself with `--aider-logs DIR`. The folder walk only looks at
 * files named *.aider.chat.history.md and skips node_modules/.git.
 *
 * FORMAT CONFIDENCE: checked against the SOURCE of aider-chat 0.86.2
 * (aider/io.py append_chat_history, user_input, ai_output; coders/base_coder.py
 * get_announcements, usage report, "Applied edit to"), 2026-12-03. Not checked
 * against a file written by a real run. Shape:
 *   "# aider chat started at YYYY-MM-DD HH:MM:SS"   (local time, no zone)
 *   "> Aider v0.86.2", "> Main model: <id> with diff edit format", "> Model: ..."
 *   "#### <prompt line>"  (each line of a typed message; /commands too)
 *   assistant replies as plain Markdown (SEARCH/REPLACE blocks for edits)
 *   "> Applied edit to <path>", "> Tokens: 2.3k sent, 120 received. Cost: $0.01 message, $0.02 session."
 *   "> Running <command>", "> ^C KeyboardInterrupt"
 *
 * Honest limits, also written as session warnings:
 * - Only the session start has a timestamp; every event of a session gets it,
 *   so durations and idle-gap task splits are unknown (0).
 * - Token counts are Aider's rounded display ("2.3k"), so cost is approximate.
 * - Edits are read from SEARCH/REPLACE blocks in the reply; whole-file and
 *   udiff edit formats are not parsed (edits then show only as "Applied edit").
 * - The repo is the folder holding the history file (projectPath).
 */
import * as path from 'node:path';
import type { AssistantEvent, Session, SessionEvent } from '../../types.ts';
import { addUsage } from '../../types.ts';
import { blankAssistant, bashCall, clean, editCall, eventUuid, finishSession, MAX_TEXT_CHARS, readText, resolveLogPath, result, usageOf, walkFiles, writeCall } from './common.ts';
import type { LogAdapter } from './index.ts';

const HISTORY_SUFFIX = '.aider.chat.history.md';

export function findAiderLogs(root: string): string[] {
  return walkFiles(root, (name, full) => name.endsWith(HISTORY_SUFFIX) && !/[\\/](node_modules|\.git)[\\/]/.test(full), 6);
}

/** "2.3k" -> 2300, "12k" -> 12000, "950" -> 950. */
export function parseAiderCount(s: string): number {
  const m = /^([\d.,]+)\s*([kKmM]?)$/.exec(s.trim());
  if (!m) return 0;
  const v = Number((m[1] ?? '0').replace(/,/g, ''));
  const mult = m[2]?.toLowerCase() === 'k' ? 1000 : m[2]?.toLowerCase() === 'm' ? 1_000_000 : 1;
  return Number.isFinite(v) ? Math.round(v * mult) : 0;
}

/** "YYYY-MM-DD HH:MM:SS" (local time, no zone) -> ISO, read as UTC (zone unknown; noted in warnings). */
function startIso(s: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(s.trim());
  return m ? `${m[1]}T${m[2]}.000Z` : '';
}

export interface SearchReplace {
  file: string;
  search: string;
  replace: string;
}

/** SEARCH/REPLACE blocks in an assistant reply (aider "diff" edit format). */
export function parseSearchReplace(text: string): SearchReplace[] {
  const out: SearchReplace[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^<{5,9} SEARCH\s*$/.test(lines[i] ?? '')) continue;
    // The file name is the closest non-fence, non-empty line above.
    let file = '';
    for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
      const l = (lines[j] ?? '').trim();
      if (l === '' || l.startsWith('```')) continue;
      file = l.replace(/^[`*]+|[`*:]+$/g, '');
      break;
    }
    const search: string[] = [];
    const replace: string[] = [];
    let k = i + 1;
    while (k < lines.length && !/^={5,9}\s*$/.test(lines[k] ?? '')) search.push(lines[k++] ?? '');
    k++;
    while (k < lines.length && !/^>{5,9} REPLACE\s*$/.test(lines[k] ?? '')) replace.push(lines[k++] ?? '');
    if (k >= lines.length) break; // unterminated block
    if (file !== '') out.push({ file, search: search.join('\n'), replace: replace.join('\n') });
    i = k;
  }
  return out;
}

export function parseAiderHistory(text: string, filePath: string): Session[] {
  const repo = path.dirname(filePath);
  const sessions: Session[] = [];
  // Split at "# aider chat started at ..." headings.
  const chunks = text.split(/^# aider chat started at /m).slice(1);
  chunks.forEach((chunk, ci) => {
    const nl = chunk.indexOf('\n');
    const ts = startIso(nl < 0 ? chunk : chunk.slice(0, nl));
    const body = nl < 0 ? '' : chunk.slice(nl + 1);
    const sid = `aider:${path.basename(repo)}-${ts || 'unknown'}-${ci}`;
    const warnings: string[] = ['Aider logs only the session start time: durations are unknown', 'token counts are rounded by Aider: cost is approximate'];
    const events: SessionEvent[] = [];
    let n = 0;
    let model = 'unknown';
    let version: string | null = null;
    let cur = null as AssistantEvent | null;
    let reply: string[] = [];
    let promptLines: string[] = [];
    const pendingEdits: { callId: string; file: string }[] = [];
    let sawUsage = false;

    const flushPrompt = (): void => {
      if (promptLines.length === 0) return;
      const t = promptLines.join('\n').trim();
      promptLines = [];
      if (t === '' || t === '<blank>') return;
      const slash = /^\/[\w-]+/.exec(t);
      events.push({ kind: 'user_prompt', uuid: eventUuid(sid, n++), parentUuid: null, timestamp: ts, isSidechain: false, text: clean(t), slashCommand: slash ? slash[0] : null });
      cur = null;
    };
    const flushReply = (): void => {
      const t = reply.join('\n').trim();
      reply = [];
      if (t === '') return;
      const a = blankAssistant(sid, n++, ts, model);
      a.text = clean(t, MAX_TEXT_CHARS);
      parseSearchReplace(t).forEach((b, i) => {
        const file = resolveLogPath(repo, b.file);
        const id = `${a.messageId}#${i + 1}`;
        a.toolCalls.push(b.search.trim() === '' ? writeCall(id, file, b.replace + '\n', 'aider-edit') : editCall(id, file, b.search, b.replace, 'aider-edit'));
        pendingEdits.push({ callId: id, file: b.file });
      });
      events.push(a);
      cur = a;
    };

    for (const raw of body.split(/\r?\n/)) {
      const line = raw.replace(/ {2}$/, '');
      if (line.startsWith('#### ')) {
        flushReply();
        promptLines.push(line.slice(5));
        continue;
      }
      if (line.startsWith('> ') || line === '>') {
        flushPrompt();
        flushReply();
        const note = line.slice(2).trim();
        let m: RegExpExecArray | null;
        if ((m = /^Aider v(\S+)/.exec(note))) version = m[1] ?? null;
        else if ((m = /^(?:Main model|Model): (\S+)/.exec(note))) model = m[1] ?? model;
        else if ((m = /^Tokens: ([\d.,]+[kKmM]?) sent(?:, ([\d.,]+[kKmM]?) cache write)?(?:, ([\d.,]+[kKmM]?) cache hit)?, ([\d.,]+[kKmM]?) received/.exec(note))) {
          sawUsage = true;
          const sent = parseAiderCount(m[1] ?? '0');
          const hit = parseAiderCount(m[3] ?? '0');
          const u = usageOf(sent - hit, parseAiderCount(m[4] ?? '0'), hit);
          u.cacheWriteTokens = u.cacheWrite5mTokens = parseAiderCount(m[2] ?? '0');
          if (cur) cur.usage = addUsage(cur.usage, u);
        } else if ((m = /^Applied edit to (.+)$/.exec(note))) {
          const f = (m[1] ?? '').trim();
          const idx = pendingEdits.findIndex((p) => p.file === f || p.file.endsWith(f) || f.endsWith(p.file));
          if (idx >= 0) {
            const [p] = pendingEdits.splice(idx, 1);
            if (p) events.push({ kind: 'tool_result', uuid: eventUuid(sid, n++), parentUuid: null, timestamp: ts, isSidechain: false, results: [result(p.callId, false, note, null)] });
          }
        } else if (/SearchReplaceNoExactMatch|failed to exactly match/.test(note)) {
          for (const p of pendingEdits.splice(0)) {
            events.push({ kind: 'tool_result', uuid: eventUuid(sid, n++), parentUuid: null, timestamp: ts, isSidechain: false, results: [result(p.callId, true, note, null)] });
          }
        } else if ((m = /^Running (.+)$/.exec(note)) && cur) {
          const id = `${cur.messageId}#run${cur.toolCalls.length + 1}`;
          cur.toolCalls.push(bashCall(id, m[1] ?? '', 'aider-run'));
        } else if (/^\^C KeyboardInterrupt/.test(note)) {
          events.push({ kind: 'interrupt', uuid: eventUuid(sid, n++), parentUuid: null, timestamp: ts, isSidechain: false, during: 'response' });
        }
        continue;
      }
      if (promptLines.length > 0 && line.trim() === '') {
        flushPrompt();
        continue;
      }
      reply.push(raw);
    }
    flushPrompt();
    flushReply();
    if (!sawUsage && events.some((e) => e.kind === 'assistant')) warnings.push('usage not logged in this file: cost unknown');
    if (events.length === 0) return;
    sessions.push(
      finishSession({ id: sid, source: 'aider', filePath, projectPath: clean(repo), gitBranch: null, toolVersion: version, events, warnings, startedAt: ts, endedAt: ts }),
    );
  });
  return sessions;
}

export function loadAiderFiles(files: readonly string[]): Session[] {
  const out: Session[] = [];
  for (const f of files) {
    const text = readText(f);
    if (text !== null) out.push(...parseAiderHistory(text, f));
  }
  return out;
}

export const aiderAdapter: LogAdapter = {
  id: 'aider',
  label: 'Aider',
  defaultRoot: () => null,
  find: findAiderLogs,
  load: loadAiderFiles,
  formatConfidence: 'source',
  formatNote: 'checked against the source of aider-chat 0.86.2 (chat history Markdown); no default folder: use --aider-logs DIR',
};
