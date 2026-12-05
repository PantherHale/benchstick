/**
 * Gemini CLI (Google) log adapter (P8).
 *
 * Reads the chat recordings Gemini CLI keeps for every session:
 *   ~/.gemini/tmp/<project>/chats/session-<time>-<shortId>.jsonl   (current)
 *   ~/.gemini/tmp/<project>/chats/session-<time>-<shortId>.json    (older: one JSON object)
 *   ~/.gemini/tmp/<project>/chats/<parentSessionId>/<id>.jsonl     (subagents)
 * <project> is a slug registered in ~/.gemini/projects.json ({projects: {path: slug}})
 * with the owner path in <project>/.project_root; older versions used
 * sha256(project path) as the folder name (also stored as projectHash).
 *
 * FORMAT CONFIDENCE: checked against the SOURCE of @google/gemini-cli-core
 * 0.72.0 (dist/src/services/chatRecordingService.js + chatRecordingTypes.d.ts,
 * config/storage.js, config/projectRegistry.js), 2026-12-03. Not checked
 * against files written by a real run. JSONL records: a metadata record
 * {sessionId, projectHash, startTime, lastUpdated, kind, directories}, message
 * records upserted by id, {$set: {...}} metadata updates (a legacy $set.messages
 * replaces the history), {$rewindTo: id} (drops that message and everything
 * after it) and {$patch: {...}} message patches. We replay them the same way
 * the CLI's own loader does.
 *
 * Token counts come from Gemini's usageMetadata: `input` = promptTokenCount,
 * which INCLUDES `cached`; `thoughts` are billed as output.
 */
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AssistantEvent, Session, SessionEvent, ToolCall, ToolResult } from '../../types.ts';
import {
  bashCall,
  blankAssistant,
  clean,
  editCall,
  eventUuid,
  finishSession,
  isObj,
  MAX_TEXT_CHARS,
  num,
  otherCall,
  readCall,
  readText,
  result,
  sortEvents,
  str,
  usageOf,
  walkFiles,
  writeCall,
  type Json,
} from './common.ts';
import type { LogAdapter } from './index.ts';

export function defaultGeminiRoot(): string {
  return path.join(os.homedir(), '.gemini', 'tmp');
}

export function findGeminiLogs(root: string): string[] {
  return walkFiles(root, (name, full) => {
    if (!/\.jsonl?$/.test(name)) return false;
    const parts = full.split(/[\\/]/);
    const i = parts.lastIndexOf('chats');
    if (i < 0) return false;
    // chats/session-*.json(l) or chats/<parent>/<id>.jsonl
    return (i === parts.length - 2 && name.startsWith('session-')) || (i === parts.length - 3 && name.endsWith('.jsonl'));
  });
}

const INTERRUPTED = 'Response was lost or interrupted.';

function partsOf(content: unknown): Json[] {
  if (typeof content === 'string') return [{ text: content }];
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? { text: p } : isObj(p) ? p : {}));
  return isObj(content) ? [content] : [];
}

function textOf(content: unknown): string {
  return partsOf(content)
    .filter((p) => typeof p['text'] === 'string' && p['thought'] !== true)
    .map((p) => p['text'] as string)
    .join('');
}

/** Text of a tool result (functionResponse parts, plain text, or resultDisplay). */
function resultText(tc: Json): string {
  const out: string[] = [];
  for (const p of partsOf(tc['result'])) {
    const fr = p['functionResponse'];
    if (isObj(fr) && isObj(fr['response'])) {
      const r = fr['response'];
      for (const k of ['output', 'error', 'content']) {
        const v = r[k];
        if (typeof v === 'string') out.push(v);
      }
    } else if (typeof p['text'] === 'string') out.push(p['text']);
  }
  if (out.length === 0 && typeof tc['resultDisplay'] === 'string') out.push(tc['resultDisplay']);
  return out.join('\n');
}

function canonicalCall(tc: Json): ToolCall {
  const id = str(tc['id']) ?? '';
  const name = str(tc['name']) ?? 'unknown';
  const a: Json = isObj(tc['args']) ? tc['args'] : {};
  const fp = str(a['file_path']) ?? str(a['absolute_path']) ?? str(a['path']);
  switch (name) {
    case 'write_file':
      if (fp !== null) return writeCall(id, fp, str(a['content']) ?? '', name);
      break;
    case 'replace':
      if (fp !== null) return editCall(id, fp, str(a['old_string']) ?? '', str(a['new_string']) ?? '', name);
      break;
    case 'run_shell_command': {
      const c = str(a['command']);
      if (c !== null) return bashCall(id, c, name);
      break;
    }
    case 'read_file':
      if (fp !== null) return readCall(id, fp, name);
      break;
  }
  return otherCall(id, name, a);
}

function toolResult(tc: Json): ToolResult | null {
  const status = str(tc['status']);
  if (status !== 'success' && status !== 'error' && status !== 'cancelled') return null; // still running when logged
  const text = resultText(tc);
  const m = /Exit Code: (-?\d+)/.exec(text);
  const exitCode = m ? Number(m[1]) : tc['name'] === 'run_shell_command' && status === 'success' ? 0 : null;
  const rejected = status === 'cancelled' && /denied|cancelled by user/i.test(text);
  return result(str(tc['id']) ?? '', status !== 'success', text, exitCode, rejected);
}

interface Conversation {
  meta: Json;
  messages: Json[];
}

/** Replays a JSONL recording like the CLI's own loader. Legacy .json = one object. */
export function readConversation(text: string, warnings: string[]): Conversation | null {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const whole = JSON.parse(text) as unknown;
      if (isObj(whole) && Array.isArray(whole['messages'])) {
        const { messages, ...meta } = whole;
        return { meta, messages: (messages as unknown[]).filter(isObj) };
      }
    } catch {
      /* JSONL */
    }
  }
  let meta: Json = {};
  const map = new Map<string, Json>();
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      warnings.push(`line ${i + 1}: not valid JSON`);
      return;
    }
    if (!isObj(r)) return;
    if (typeof r['$rewindTo'] === 'string') {
      const ids = [...map.keys()];
      const at = ids.indexOf(r['$rewindTo']);
      if (at < 0) map.clear();
      else for (const id of ids.slice(at)) map.delete(id);
    } else if (isObj(r['$patch'])) {
      const p = r['$patch'];
      const apply = (u: unknown): void => {
        if (!isObj(u) || typeof u['id'] !== 'string') return;
        const m = map.get(u['id']);
        if (!m) return;
        if (u['content'] !== undefined) m['content'] = u['content'];
        if (Array.isArray(u['toolCalls']) && Array.isArray(m['toolCalls'])) {
          for (const tp of u['toolCalls']) {
            if (!isObj(tp)) continue;
            const tc = (m['toolCalls'] as unknown[]).find((t) => isObj(t) && t['id'] === tp['id']);
            if (isObj(tc) && 'result' in tp) tc['result'] = tp['result'];
          }
        }
      };
      apply(p);
      if (Array.isArray(p['updates'])) p['updates'].forEach(apply);
      if (Array.isArray(p['removeIds'])) for (const id of p['removeIds']) if (typeof id === 'string') map.delete(id);
      if (Array.isArray(p['orderIds'])) {
        const ordered = (p['orderIds'] as unknown[]).flatMap((id) => (typeof id === 'string' && map.has(id) ? [[id, map.get(id) as Json] as const] : []));
        const keep = new Set(ordered.map(([id]) => id));
        const prefix = [...map].filter(([id]) => !keep.has(id));
        map.clear();
        for (const [id, m] of [...prefix, ...ordered]) map.set(id, m);
      }
    } else if (typeof r['id'] === 'string') {
      map.set(r['id'], r);
    } else if (isObj(r['$set'])) {
      const s = r['$set'];
      if (Array.isArray(s['messages'])) {
        map.clear();
        for (const m of s['messages']) if (isObj(m) && typeof m['id'] === 'string') map.set(m['id'], m);
      }
      const { messages: _drop, ...rest } = s;
      meta = { ...meta, ...rest };
    } else if (typeof r['sessionId'] === 'string' && typeof r['projectHash'] === 'string') {
      const { messages, ...rest } = r;
      meta = { ...meta, ...rest };
      if (Array.isArray(messages)) for (const m of messages) if (isObj(m) && typeof m['id'] === 'string') map.set(m['id'], m);
    }
  });
  if (typeof meta['sessionId'] !== 'string') return null;
  return { meta, messages: [...map.values()] };
}

/** Project path for a chats file: <project>/.project_root, else projects.json (slug or sha256 hash). */
export function projectPathFor(file: string, projectHash: string | null, registry: Map<string, string>): string | null {
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf('chats');
  if (i <= 0) return null;
  const projectDir = parts.slice(0, i).join(path.sep) || path.sep;
  const marker = readText(path.join(projectDir, '.project_root'));
  if (marker !== null && marker.trim() !== '') return marker.trim();
  const slug = parts[i - 1] ?? '';
  return registry.get(slug) ?? (projectHash ? registry.get(projectHash) ?? null : null);
}

/** slug -> path and sha256(path) -> path, from ~/.gemini/projects.json (next to tmp/). */
export function loadProjectRegistry(root: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const candidate of [path.join(path.dirname(root), 'projects.json'), path.join(root, 'projects.json')]) {
    const text = readText(candidate);
    if (text === null) continue;
    try {
      const j = JSON.parse(text) as unknown;
      if (isObj(j) && isObj(j['projects'])) {
        for (const [p, slug] of Object.entries(j['projects'])) {
          if (typeof slug === 'string') map.set(slug, p);
          map.set(createHash('sha256').update(p).digest('hex'), p);
        }
      }
    } catch {
      /* ignore */
    }
  }
  return map;
}

export function parseGeminiFile(text: string, filePath: string, registry: Map<string, string> = new Map()): Session[] {
  const warnings: string[] = [];
  const conv = readConversation(text, warnings);
  if (!conv) return [];
  const sessionId = str(conv.meta['sessionId']) ?? path.basename(filePath);
  const sid = `gemini-cli:${sessionId}`;
  const isSub = conv.meta['kind'] === 'subagent';
  const projectHash = str(conv.meta['projectHash']);
  const projectPath = projectPathFor(filePath, projectHash, registry);
  if (projectPath === null) warnings.push('project folder unknown (no .project_root or projects.json entry): code survival and project rules skipped');
  const events: SessionEvent[] = [];
  let n = 0;
  let sawTokens = false;
  let sawGemini = false;
  for (const m of conv.messages) {
    const ts = str(m['timestamp']) ?? str(conv.meta['startTime']) ?? '';
    const type = str(m['type']);
    if (type === 'user') {
      const parts = partsOf(m['content']);
      if (parts.length > 0 && parts.every((p) => isObj(p['functionResponse']))) {
        // Tool responses recorded as a "user" turn. An interrupted turn closes unanswered calls.
        const interrupted = parts.some((p) => {
          const r = (p['functionResponse'] as Json)['response'];
          return isObj(r) && r['error'] === INTERRUPTED;
        });
        if (interrupted) events.push({ kind: 'interrupt', uuid: eventUuid(sid, n++), parentUuid: null, timestamp: ts, isSidechain: isSub, during: 'tool_use' });
        continue;
      }
      const shown = m['displayContent'] !== undefined ? textOf(m['displayContent']) : textOf(m['content']);
      const t = shown.trim();
      if (t === '' || t.startsWith('<session_context>') || t.startsWith('<hook_context>') || t.startsWith('?')) continue;
      const slash = /^\/[\w-]+/.exec(t);
      events.push({ kind: 'user_prompt', uuid: eventUuid(sid, n++), parentUuid: null, timestamp: ts, isSidechain: isSub, text: clean(t), slashCommand: slash ? slash[0] : null });
    } else if (type === 'gemini') {
      sawGemini = true;
      const a: AssistantEvent = blankAssistant(sid, n++, ts, str(m['model']) ?? 'unknown', str(m['id']) ?? undefined);
      a.isSidechain = isSub;
      a.text = clean(textOf(m['content']), MAX_TEXT_CHARS);
      const tok = m['tokens'];
      if (isObj(tok)) {
        sawTokens = true;
        const cached = num(tok['cached']);
        a.usage = usageOf(num(tok['input']) - cached + num(tok['tool']), num(tok['output']) + num(tok['thoughts']), cached);
      }
      const calls = Array.isArray(m['toolCalls']) ? (m['toolCalls'] as unknown[]).filter(isObj) : [];
      a.toolCalls = calls.map(canonicalCall);
      events.push(a);
      for (const tc of calls) {
        const r = toolResult(tc);
        if (!r) continue;
        events.push({
          kind: 'tool_result',
          uuid: eventUuid(sid, n++),
          parentUuid: null,
          timestamp: str(tc['timestamp']) ?? ts,
          isSidechain: isSub,
          results: [r],
        });
      }
    }
    // info / error / warning messages are UI notices, not conversation.
  }
  if (sawGemini && !sawTokens) warnings.push('usage not logged in this file: cost unknown');
  if (events.length === 0) return [];
  return [
    finishSession({
      id: sid,
      source: 'gemini-cli',
      filePath,
      projectPath: projectPath === null ? null : clean(projectPath),
      gitBranch: null,
      toolVersion: null,
      events: sortEvents(events),
      warnings,
      ...(typeof conv.meta['startTime'] === 'string' && { startedAt: conv.meta['startTime'] }),
    }),
  ];
}

export function loadGeminiFiles(files: readonly string[]): Session[] {
  const registries = new Map<string, Map<string, string>>();
  const byId = new Map<string, Session>();
  const subs: Session[] = [];
  for (const f of files) {
    const text = readText(f);
    if (text === null) continue;
    const parts = f.split(/[\\/]/);
    const i = parts.lastIndexOf('tmp');
    const root = i > 0 ? parts.slice(0, i + 1).join(path.sep) : path.dirname(f);
    let reg = registries.get(root);
    if (!reg) registries.set(root, (reg = loadProjectRegistry(root)));
    for (const s of parseGeminiFile(text, f, reg)) {
      const isSubFile = parts[parts.length - 3] === 'chats';
      if (isSubFile) subs.push(s);
      else if (!byId.has(s.id)) byId.set(s.id, s);
      else byId.get(s.id)?.warnings.push(`duplicate recording ${path.basename(f)} ignored`);
    }
  }
  // Subagent recordings live in chats/<parentSessionId>/: fold them into the parent as sidechain events.
  for (const s of subs) {
    const parentId = `gemini-cli:${path.basename(path.dirname(s.filePath))}`;
    const parent = byId.get(parentId);
    if (!parent) {
      byId.set(s.id, s);
      continue;
    }
    parent.events = sortEvents([...parent.events, ...s.events.map((e) => ({ ...e, isSidechain: true }))]);
    parent.models = [...new Set([...parent.models, ...s.models])];
  }
  return [...byId.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
}

export const geminiCliAdapter: LogAdapter = {
  id: 'gemini-cli',
  label: 'Gemini CLI',
  defaultRoot: defaultGeminiRoot,
  find: findGeminiLogs,
  load: loadGeminiFiles,
  formatConfidence: 'source',
  formatNote: 'checked against the source of @google/gemini-cli-core 0.72.0 (chat recording service); not against files from a real run',
};
