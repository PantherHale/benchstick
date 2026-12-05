/**
 * Fixtures for P3 replay tests: a fake repository with a past AI task whose
 * code landed on trunk, the StoredTask scan would have produced for it, and
 * fake coding-tool binaries (shell scripts) that mimic each tool's headless
 * output. All data is fake; no real tool, key or network is used.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredTask } from '../../src/store/db.ts';
import { SurvivalTracker } from '../../src/survival/survival.ts';
import { classifyTask } from '../../src/tasks/classify.ts';
import type { Task, TaskSignals, ToolCall } from '../../src/types.ts';
import { emptyUsage } from '../../src/types.ts';
import { assistant, ok, prompt, resetClock, task, toolCall, toolResult } from './build-session.ts';
import { FakeRepo } from './fake-git.ts';

const D0 = Date.parse('2026-03-01T00:00:00Z');
export const day = (d: number, h = 0): string => new Date(D0 + d * 86_400_000 + h * 3_600_000).toISOString();

export const OLD = ['export function oldThing() {', '  return 1;', '}', ''].join('\n');
export const AI_LINES = ['export function parseConfig(text: string) {', '  const lines = text.split("\\n");', '  return lines.map((l) => l.trim());', '}'];

let n = 0;
export function editCall(file: string, oldS: string, newS: string): ToolCall {
  return toolCall('Edit', { file_path: file, old_string: oldS, new_string: newS }, { id: `e${++n}`, filesWritten: [file] });
}
export function writeCall(file: string, content: string): ToolCall {
  return toolCall('Write', { file_path: file, content }, { id: `w${++n}`, filesWritten: [file] });
}

export function aiTask(calls: ToolCall[], start: string, end: string, request = 'add a config parser', id = `sess-${++n}#0`, extraPrompts: string[] = []): Task {
  resetClock();
  return task(
    [
      prompt(request, start),
      assistant({ toolCalls: calls, usage: { inputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 100_000 } }, start),
      toolResult(calls.map((c) => ok(c.id)), start),
      ...extraPrompts.map((p) => prompt(p, end)),
      assistant({ text: 'done' }, end),
    ],
    id,
  );
}

export function signalsFor(t: Task, s: Partial<TaskSignals> = {}): TaskSignals {
  return {
    taskId: t.id,
    corrections: 0,
    followUps: 0,
    interrupts: 0,
    toolRejections: 0,
    toolCalls: 1,
    toolFailures: 0,
    retries: 0,
    reworkEdits: 0,
    filesTouched: 1,
    assistantTurns: 2,
    durationMs: 60_000,
    usage: emptyUsage(),
    peakContextTokens: 0,
    ...s,
  };
}

/** The StoredTask scan would store, with real survival measured at `nowIso`. */
export function storedTask(t: Task, nowIso: string, s: Partial<TaskSignals> = {}, projectPath: string | null = null): StoredTask {
  const tracker = new SurvivalTracker({ now: new Date(nowIso) });
  try {
    return {
      task: t,
      signals: signalsFor(t, s),
      cost: { usd: 0.42, unpricedModels: [], priceTableDate: '2026-12-02' },
      projectPath,
      tool: 'claude-code',
      truth: { classification: classifyTask(t), violations: [], survival: tracker.measure(t, projectPath) },
    };
  } finally {
    tracker.close();
  }
}

export interface Scenario {
  repo: FakeRepo;
  file: string;
  baseSha: string;
  aiSha: string;
  stored: StoredTask;
}

/** Baseline at day 0; the AI edits src/config.ts on day 1 and it lands on trunk the same day. */
export function landedScenario(opts: { intervening?: boolean; followUps?: number } = {}): Scenario {
  const repo = new FakeRepo();
  const file = join(repo.dir, 'src', 'config.ts');
  repo.write('src/config.ts', OLD);
  repo.write('README.md', '# demo\n');
  const baseSha = repo.commit('baseline', day(0));
  const t = aiTask(
    [editCall(file, 'export function oldThing() {', AI_LINES.join('\n') + '\nexport function oldThing() {')],
    day(1, 10),
    day(1, 10.5),
    'add a config parser',
    undefined,
    Array.from({ length: opts.followUps ?? 0 }, (_, i) => `follow up ${i + 1}`),
  );
  if (opts.intervening) {
    repo.write('README.md', '# demo\nmore docs\n');
    repo.commit('docs', day(1, 10.75));
  }
  repo.write('src/config.ts', AI_LINES.join('\n') + '\n' + OLD);
  const aiSha = repo.commit('ai work', day(1, 11));
  const stored = storedTask(t, day(60), { followUps: opts.followUps ?? 0 });
  return { repo, file, baseSha, aiSha, stored };
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Write an executable shell script `name` into `dir`. */
export function fakeBin(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${script}\n`);
  chmodSync(p, 0o755);
  return p;
}

/**
 * Fake `claude`: answers --help/--version; otherwise edits src/config.ts in
 * the current folder, writes what it was given into .probe.txt, and prints a
 * Claude Code style JSON result.
 */
export const FAKE_CLAUDE = `
case "$1" in
  --help) echo "Usage: claude [options] -p --print --output-format --model --dangerously-skip-permissions --max-budget-usd"; exit 0;;
  --version) echo "9.9.9 (Claude Code)"; exit 0;;
esac
{
  echo "args: $*"
  echo "home: $HOME"
  echo "proxy: $HTTPS_PROXY"
  echo "anthropic-key: \${ANTHROPIC_API_KEY:+set}"
  echo "other-secret: \${OTHER_SERVICE_TOKEN:+set}"
  echo "openai-key: \${OPENAI_API_KEY:+set}"
  echo "claude-config-dir: $CLAUDE_CONFIG_DIR"
  echo "settings-copied: $(test -f "$HOME/.claude/settings.json" && echo yes || echo no)"
  echo "credentials-copied: $(test -f "$HOME/.claude/.credentials.json" && echo yes || echo no)"
} > .probe.txt
printf 'export function parseConfig(text: string) {\\n  return text.split("\\\\n");\\n}\\n' >> src/config.ts
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":4,"total_cost_usd":0.37,"result":"Added parseConfig.","usage":{"input_tokens":1200,"output_tokens":300,"cache_creation_input_tokens":5000,"cache_read_input_tokens":20000},"modelUsage":{"claude-opus-5-5":{}}}'
`;

/** Fake `codex`: `codex exec --json ...` JSON Lines. */
export const FAKE_CODEX = `
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
if [ "$2" = "--help" ]; then echo "Usage: codex exec --json --model --sandbox --cd --skip-git-repo-check"; exit 0; fi
echo "// codex was here" >> src/config.ts
echo '{"type":"thread.started","thread_id":"t1"}'
echo '{"type":"turn.started"}'
echo '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Done."}}'
echo '{"type":"turn.completed","usage":{"input_tokens":50000,"cached_input_tokens":40000,"output_tokens":3000}}'
`;

/** Fake `gemini`: one JSON object with per-model stats. */
export const FAKE_GEMINI = `
case "$1" in
  --help) echo "Usage: gemini -p --prompt --model --output-format --yolo"; exit 0;;
  --version) echo "9.9.9"; exit 0;;
esac
echo "// gemini was here" >> src/config.ts
echo '{"response":"Done.","stats":{"models":{"gemini-3-pro":{"api":{"totalRequests":3},"tokens":{"prompt":30000,"candidates":1000,"cached":10000,"thoughts":500,"tool":0,"total":31500}}}}}'
`;
