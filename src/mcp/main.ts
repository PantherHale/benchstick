/**
 * `benchstick mcp`: the MCP server on stdio.
 *
 *   claude mcp add benchstick -- npx benchstick mcp    (Claude Code; the plugin does this for you)
 *   { "command": "benchstick", "args": ["mcp"] }            (Cursor, Codex, Gemini CLI, Claude Desktop, ...)
 *
 * Options:
 *   --max-budget USD   highest budget_usd benchstick_replay accepts (default 10)
 *   --db FILE          database for every tool call (default ~/.benchstick/benchstick.db)
 *
 * This process only speaks JSON-RPC on stdin/stdout and starts child
 * `benchstick` processes; it never opens a network connection itself.
 */
import { parseArgs } from 'node:util';
import { ConfirmTokens } from './confirm.ts';
import { McpServer, serveStream } from './protocol.ts';
import { createCliRunner, createJobStarter, serialize } from './spawn.ts';
import { DEFAULT_MAX_BUDGET_USD, SERVER_INSTRUCTIONS, benchstickTools } from './tools.ts';
import { packageVersion } from '../version.ts';
import { benchstickHome } from '../scan.ts';

const USAGE = `benchstick mcp [--max-budget USD] [--db FILE]
    Model Context Protocol server on stdio, for Claude Code, Cursor, Codex, Gemini CLI,
    Claude Desktop or any MCP client. Tools: benchstick_scan, benchstick_compare,
    benchstick_recommend (offline), benchstick_replay (spends money; preview + confirm,
    capped by --max-budget, default $${DEFAULT_MAX_BUDGET_USD}), benchstick_apply (writes settings; preview + confirm).
`;

export async function runMcpCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { 'max-budget': { type: 'string' }, db: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const maxBudget = values['max-budget'] === undefined ? DEFAULT_MAX_BUDGET_USD : Number(values['max-budget']);
  if (!Number.isFinite(maxBudget) || maxBudget <= 0) {
    process.stderr.write('--max-budget must be a number > 0 (US dollars).\n');
    return 1;
  }
  const server = new McpServer(
    { name: 'benchstick', title: 'Benchstick', version: packageVersion(), instructions: SERVER_INSTRUCTIONS },
    benchstickTools({
      runCli: serialize(createCliRunner()),
      startJob: createJobStarter(),
      tokens: new ConfirmTokens(),
      home: benchstickHome(),
      maxBudgetUsd: maxBudget,
      dbArgs: values.db !== undefined ? [`--db=${values.db}`] : [],
    }),
    (line) => process.stdout.write(line + '\n'),
    (s) => process.stderr.write(`[benchstick mcp] ${s}`),
  );
  await serveStream(server, process.stdin);
  return 0;
}
