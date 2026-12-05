# Benchstick reference

Detailed notes per build phase: every command, how each part works, and its limits. Start with the [README](../README.md).

Original heading: Benchstick (P0 Scan + P1 Truth signals + P2 Multi-company + P3 Replay + P4 Grading + P5 Answers + P6 Ways in)

Offline scan of your Claude Code history. Reads `~/.claude/projects/**/*.jsonl`, splits sessions into
tasks, measures passive signals (corrections, interrupts, tool failures, retries, rework), prices each
task with a dated price table, stores redacted results in local SQLite, and writes one static HTML report.

P1 adds the truth signals: **code survival** (are the AI's lines still in your repo 7 and 30 days after
they landed?), **rule-violation checks** (unrequested commits/pushes, forbidden attribution, banned
patterns from your instruction files, writes outside the project, ignored "don't touch X"), a **task type
+ difficulty classifier**, and **95% confidence intervals** with comparisons only inside the same type +
difficulty band.

No network, ever: the CLI turns on a runtime guard that crashes on any socket/DNS/fetch/subprocess use,
and `test/no-network.test.ts` fails the build if `src/` imports a network library. Code survival does not
run `git`: `src/survival/git.ts` reads `.git` directly (loose objects, packs, deltas, refs) with `node:fs`
and `node:zlib`, so the guard needs no exception.

## Run

Requires Node 24 (uses built-in `node:sqlite` and TypeScript type stripping; zero runtime dependencies).

```bash
npm install            # dev tools only (typescript, @types/node)
npm run check          # typecheck + all tests
node src/cli.ts scan   # -> ~/.benchstick/benchstick.db and ~/.benchstick/report.html
node src/cli.ts report # re-render the report from the database
```

Options: `--logs DIR`, `--db FILE`, `--out FILE`, `--prices FILE` (user price overrides, JSON),
`--rules FILE` (your rules, JSON), `--skip-survival` (don't read git this time).
`BENCHSTICK_HOME` changes the default folder.

### Your rules (optional): `~/.benchstick/rules.json`

```json
{
  "commits": "ask",
  "pushes": "ask",
  "attribution": "forbidden",
  "outsideProjectWrites": "flag",
  "readInstructionFiles": true,
  "banned": ["console.log", { "pattern": ": any\\b", "regex": true, "scope": "code" }]
}
```

Without it, Benchstick reads CLAUDE.md / CLAUDE.local.md / .claude/CLAUDE.md / AGENTS.md (project and
parent folders) and ~/.claude/CLAUDE.md, and extracts a few rule shapes ("never commit", "no
Co-Authored-By", "never use `X`"). Only backticked literals become banned patterns. The report lists
every rule it applied and where it came from.

## P2: any company's models, one neutral agent

```bash
node src/cli.ts providers                      # providers, and whether each key env var is set
node src/cli.ts models list                    # built-in + your models, priced or not
node src/cli.ts models add openrouter deepseek/deepseek-v4
node src/cli.ts prices                         # price table, "last checked" per company, staleness
node src/cli.ts agent run --model anthropic:claude-opus-5-5 --workspace ./scratch-copy --task "Fix the failing test"
node src/cli.ts agent run --model ollama:qwen3-coder:30b --local-only --workspace ./scratch-copy --task-file task.md
```

- **Providers** (`src/adapters/providers/`): Anthropic (Messages API), OpenAI (Responses API, so
  reasoning carries across tool turns), Google (Gemini generateContent), OpenAI-compatible (xAI,
  OpenRouter, DeepSeek, Mistral, Moonshot, LM Studio, vLLM, or anything you add), Ollama (native API).
  Add a provider in `~/.benchstick/providers.json`
  (`[{"id":"groq","kind":"openai-compatible","baseUrl":"https://.../v1","apiKeyEnv":"GROQ_API_KEY"}]`)
  and a model with `benchstick models add`. No code change needed.
- **Keys** come only from the environment variable each provider names, read at call time. They are
  never written to the database, run records, logs or error messages (tests check all four), and the
  agent's bash tool gets an environment with every `*_API_KEY`/`*_TOKEN`/secret-looking variable removed.
- **Neutral agent** (`src/agent/`): the same system prompt, the same four tools (`read_file`,
  `edit_file`, `bash`, `search`), the same limits (50 turns, 16k output tokens per turn, 2M tokens,
  $5, 30 min) and the same effort level (`high`) for every model. Each run records a `configHash`
  over prompt + tools + limits + effort: runs are only comparable when it matches.
- **Prices**: Anthropic, OpenAI, Google and xAI are built in, each with a "last checked" date and a
  source tag; `benchstick prices` flags anything older than 60 days. Other companies are reported as
  unpriced until you add them to `~/.benchstick/prices.json`
  (`{"provider":"deepseek","model":"deepseek-chat","input":0.28,"cachedInput":0.028,"output":0.42}`).
  A run with a cost cap refuses to start on an unpriced model unless you pass `--allow-unpriced`.
- **Network**: only `agent run` talks to the network, through one file (`src/net/http.ts`).
  `--offline` blocks it before any request; `--local-only` refuses non-loopback hosts. The CI test now
  also checks the import graph: scan/report code cannot reach the transport, adapters or agent.

## P3: replay (Mode B)

```bash
node src/cli.ts harvest                        # offline: find replayable tasks in your scanned history
node src/cli.ts harvest --approve ID,ID        # or --approve-all / --reject / --reset; `harvest list`
node src/cli.ts run --setups claude-code:claude-opus-5-5,codex:gpt-6.2-sol,gemini-cli:gemini-3-pro,agent:xai:grok-5 \
                    --budget 10 --dry-run      # offline: estimated cost per setup, per company, total
node src/cli.ts run --setups ... --budget 10 --time-budget 120 [--runs 3] [--setup-command "npm ci"]
node src/cli.ts runners                        # which tools are installed, versions, flag check
```

- **Harvest** (`src/replay/harvest.ts`, offline, reads `.git` with the P1 pure-TS reader): a task is
  replayable when (1) its starting commit is clean: trunk just before the task, and the first `Edit` the
  AI made to each file matches that file at that commit (otherwise you had uncommitted work or were on
  another branch: blocked); (2) it has the original request (the opening prompt as scan stored it);
  (3) it has a known accepted result: the first trunk commit that contains the AI's new lines.
  Warnings (you decide): later prompts in the task, other commits between start and accepted,
  redacted text in the request, a start that could only be checked for new files. Nothing runs until
  you approve tasks; a re-harvest that finds a task no longer replayable drops its approval.
- **Sandbox** (`src/replay/sandbox.ts`, `isolation.ts`): every run gets its own **clone**, not a
  worktree (see plan problems below), at the starting commit, with no remote, `protocol.allow=never`,
  hooks that refuse commit/push, and no git identity. Commands run inside **bubblewrap** (Linux) or
  **sandbox-exec** (macOS): system read-only, home folder hidden, writes only to the clone. Without
  either, `run` refuses unless `--allow-weak-sandbox` (Linux `unshare`: no network, files not
  confined). Your real repository is fingerprinted (HEAD, refs, `git status`, with
  `GIT_OPTIONAL_LOCKS=0`) before and after each run; any change stops the batch with exit code 4.
- **Network**: the neutral agent's bash has none. Claude Code / Codex / Gemini CLI get an allowlist
  HTTPS proxy (`src/replay/proxy.ts`) that tunnels only their model API host and records everything
  else it refused (`blockedHosts` on the run). Each tool gets only its own API key, an isolated HOME
  (its session logs never land in your real `~/.claude` and never show up in a later scan), and a
  copy of your settings/instructions/skills (never credentials; `--no-user-config` to skip).
- **Budget** (`src/replay/budget.ts`): a run starts only if its expected cost fits the money left and
  there is time left; each run gets min(per-run limit, time left) and its process group is killed at
  the limit. Runs are interleaved (run 1 of everything, then run 2...) so a budget cut leaves every
  setup with the same coverage. A run whose cost cannot be read is charged its high estimate.
- **Results**: one row per run in `replay_runs` (DB schema v4): status, cost and where it came from
  (tool-reported / price table / local), usage, turns, models the tool reported, files changed,
  whether it committed, blocked hosts, sandbox kind, redacted output tail. The raw patch is kept at
  `~/.benchstick/replay/<batch>/<run>.patch` (mode 0600) for P4 grading. Neutral-agent runs also
  store their full agent record in `agent_runs`.
- **Tool flags** live in `src/replay/runners/defs.ts` and can be replaced per tool in
  `~/.benchstick/runners.json` (`{"codex": {"args": ["exec", "--json", "-m", "{model}", "{prompt}"]}}`).
  Flags marked optional (e.g. Claude Code `--max-budget-usd`) are passed only if the tool's `--help`
  mentions them.

## P4: grading

```bash
node src/cli.ts grade --dry-run --judges google:gemini-3-pro,xai:grok-5,openai:gpt-6.2   # offline: checks, tests, judge cost
node src/cli.ts grade --setup-command "npm ci" --judges google:gemini-3-pro,xai:grok-5,openai:gpt-6.2 --judge-budget 2
node src/cli.ts grade show                     # per-setup table, judge agreement, pair ids
node src/cli.ts grade override 'TASK|SETUP-A|SETUP-B|1' --winner b --note "Never rename my functions"
node src/cli.ts rubric learn --project ~/code/acme-shop   # your taste rubric (edit the JSON file it names)
```

Every replay run is graded on six layers, each reported on its own with the number of runs it was
measured on (no blended score; P5 ranks):

1. **Executable truth** (`src/grade/detect.ts`, `workspace.ts`): your project's own build / typecheck /
   lint / tests, auto-detected (npm/pnpm/yarn/bun scripts, tsc, Cargo, Go, pytest/ruff/mypy, Makefile)
   or set in `~/.benchstick/checks.json`. Each check also runs on the starting code and on **your accepted
   code**; only checks that pass on your accepted code count (a lint that already fails there is not the
   replay's fault). **Future tests** (`history.ts`): test files you added or changed on trunk in the 60
   days after the accepted commit that relate to the task's files (name, import, Go package) are run
   against the replay, but only those that pass on your accepted code (calibration); "discriminating" =
   they also fail on the starting code.
2. **Matches what you kept** (`api-shape.ts`): the test files you committed with the accepted result,
   run against the replay (calibrated the same way), and the public API your change added (exported
   names, kinds, parameter counts in TS/JS, Python, Go, Rust) looked up in the replay. Not text similarity.
3. **Taste: judge panel** (`judge/`, `src/rubric/`): pairwise, blind (patch only, names / attribution /
   secrets stripped), each pair shown to each judge in both orders (disagreement between orders becomes a
   tie and is counted as order-swap inconsistency), plurality of judges decides. **A judge whose company
   made either contestant is left out**, and so is a judge whose company is unknown (local models' company
   is inferred from the model name, e.g. gpt-oss -> openai, and marked as a guess; pin it with
   `models add --company`). Agreement is reported per pair and as Krippendorff's alpha per batch (< 0.4 is
   flagged LOW). Judges score against your **rubric**: preferences extracted from CLAUDE.md / AGENTS.md /
   GEMINI.md / cursor rules / Claude Code project memory, repeated past corrections, and your override
   notes; edit the rubric file and your edits survive re-learning. **Your overrides win** over the panel
   (even after judging) and become rubric items. `--local-judges` allows only judges on this machine;
   `--offline` skips judges. Judge calls go through the P2 adapters with a hard `--judge-budget`.
4. **Visual** (`visual/`): for UI tasks, your app is started in the sandbox (detected for Vite / Next /
   Astro, or `"visual": {"start": "... {port}", "paths": ["/"]}` in checks.json) and screenshotted with
   an installed Chrome / Chromium / Edge at 390x844, 820x1180 and 1440x900. Pixel difference and block
   layout similarity against your accepted code; your accepted code is captured twice and if those differ
   by more than 2% (clocks, live data, animations) the visual layer is marked unreliable. Screenshots are
   kept in `~/.benchstick/grades/<batch>/`.
5. **Rules** (`rules.ts`): committed without being asked, AI attribution, banned patterns, ignored
   "don't touch X", push attempts (neutral agent); out-of-scope files and refused hosts are shown but not
   counted.
6. **Efficiency** (`efficiency.ts`): money and wall time relative to the cheapest / fastest finished run
   of the same task and to the original task's cost. Never tokens.

Safety: one throwaway clone per task (P3's sandbox), every command (your checks, AI-written code, the dev
server, git) runs in the OS sandbox with **no network**; only `--setup-command` has network. Your
repository is fingerprinted before and after; a change stops grading (exit 4). DB schema v5 adds
`run_grades`, `judge_pairs`, `judge_overrides`.

### P4 limits

- **No real judge model was called.** The panel is tested with mock judges and with fake Gemini / xAI
  HTTP responses through the real adapters. Judge reliability (do these models agree with you?) is
  unknown until you run it and override some pairs; watch the alpha and swap-consistency numbers.
- **Blinding hides names, not style.** A judge may still recognise a model's coding style. The judges see
  diffs only (3 lines of context), not the whole repository.
- **Grading runs only what your repository can run offline.** Without `--setup-command` most projects
  have no dependencies in the clone; checks then fail on your accepted code too and are not counted
  (reported, not guessed). Detection covers common layouts only; monorepos are checked at the root.
  Tools installed under your home folder are re-exposed read-only; tools that must write there (e.g.
  cargo's registry cache) may fail inside bubblewrap.
- **Future / kept tests need a one-file test command** (detected for node:test, vitest, jest, mocha,
  bun, pytest, go). Relatedness is a heuristic (names and imports); calibration removes tests that need
  later code, but a test that passes on both the accepted code and the starting code tells you little
  (shown as not discriminating).
- **API shape is regex-based**, not a parser: unusual export styles can be missed.
- **Visual check**: verified here with real headless Chrome and no OS sandbox. bubblewrap sets up its own
  loopback (per its docs; bubblewrap was not available here); with the weak `unshare` sandbox the loopback is only brought up if `ip` (iproute2) is
  installed. Only the first screen is captured. Your app must start without network or secrets.
- **Rule coverage differs by runner**: the neutral agent's commands are all visible; Claude Code / Codex /
  Gemini CLI keep their history in the deleted run HOME, so only their result (patch, commits, refused
  hosts) is checked, and commit messages are not captured.
- "Permission prompts caused" cannot be measured in replay (tools run without prompts there).
- Rubric extraction and correction detection are English-only heuristics; expect a few items that are
  about process rather than taste. Edit the file.

## P5: answers (rank, recommend, Pareto, scoreboard, apply)

All offline (the offline guard is on; `test/no-network.test.ts` checks the import graph).

```bash
node src/cli.ts rank [--project P] [--type T] [--level setup|model] [--layer quality|exec|future|acceptance|rules|judge|visual]
node src/cli.ts recommend [--project P]        # one card per project
node src/cli.ts pareto [--project P] [--type T] # cost vs quality front
node src/cli.ts scoreboard                      # which company wins which task type, for you
node src/cli.ts apply                           # shows diffs; writes only after "y" or --yes
node src/cli.ts apply --undo <backup-id>        # restore what apply changed
```

The HTML report gets a "What to use" section: the cards, a cost-vs-quality chart per project (inline SVG,
95% bars) and the company scoreboard.

**How the ranking works.**
- Only replayed and graded runs are ranked (Mode B). Two runs are compared only when they did the same
  task in the same batch with the same run number. Each (task, setup pair) carries total weight 1, so a task
  run three times does not count three times.
- **Bradley-Terry** fitted by Newton's method with a weak prior (each setup plays one virtual game against an
  average reference, winning half). The prior keeps estimates finite when one setup wins everything.
- **95% intervals come from resampling whole tasks** (cluster bootstrap, seeded). Resampling single
  comparisons would treat the 3 runs of one task as independent evidence and give intervals far too narrow.
- **Elo** is shown next to it, averaged over 100 random game orders, for familiarity only. No decision uses it.
- Cells: project × task type, project × all types, all projects × task type. **Neutral arena (level `model`) and
  real tools (level `setup`) are never ranked together** and every line is labelled with its level.
- **Which run won a pair (the "quality" verdict)** is lexicographic, not a weighted blend of the P4 layers:
  usable result > correctness (exec checks, future tests, kept tests/API; decides only when the measured layers
  agree) > fewer rule violations > judge panel (your overrides win) > visual match > tie. Cost and time are not
  part of quality; they are the other axis of the Pareto chart. `--layer` ranks on one layer instead.

**When it answers, and when it says "not enough data".**
- Fewer than 5 compared tasks in a cell: no ranking at all. 5–9 tasks: ranking shown, labelled early,
  **no recommendation** (with so few tasks a 5-of-5 result has no bootstrap spread and would look certain).
- **Clearly best**: the 95% interval of P(top beats X) is above 50% for every other setup X (tested directly
  from the bootstrap draws, not by checking whether two intervals overlap).
- **Cheaper and as good** (the plan's "cheapest setup that is still good enough"): only when the lower end of
  the 95% interval of P(cheaper beats best) is at least 40%: a non-inferiority test. "Not clearly worse" is
  not treated as "as good".
- The card says "wins 47% of head-to-heads against X (95%: 41–53%) at 30% of its cost", not "96% of the
  quality": Bradley-Terry has no ratio scale, so a percentage of quality would be made up.
- Setups that were never compared on the same task cannot share one scale; the best-supported connected
  group is ranked and the others are named.
- Mode A (scan) findings for the project are shown on the card in their own "observational" section and never
  pick the recommendation.

**`benchstick apply`.** One project has one model setting per tool, so apply decides from the project's
"all task types" cell (`--type` picks one type). It writes the recommended setup's model into that setup's tool,
and for each other tool you use in the project, the best setup of that tool if it is not clearly worse than the
best (otherwise it says to consider switching tool). Files, per project only:

| Tool | File | Key | Status |
|---|---|---|---|
| Claude Code | `.claude/settings.local.json` (personal, git-ignored) | `model` | documented setting |
| Gemini CLI | `.gemini/settings.json` | `model.name` (or `model` if a string is there) | **unverified** |
| Codex CLI | `.codex/config.toml` | top-level `model` | **unverified**; Codex reads project config only for trusted projects |

Only the model key changes; a file that cannot be parsed is not touched. It prints a diff per file, asks
(non-interactive runs without `--yes` write nothing), backs every original up to
`~/.benchstick/backups/<id>/` with a manifest, re-checks that no file changed since the diff, then writes.
`--prefer quality` applies only a clearly best setup, never the cheaper pick. Neutral-arena results are applied
only with `--allow-model-level`, and then only into a tool from the same company.

### P5 limits

- **Data volume is the real constraint.** With the plan's 10–20 replayed tasks split over task types, most
  project × type cells will have under 10 tasks and get no recommendation. The "all types" cell per project
  is usually the first to say anything. Expect "not enough data" to be the common, correct answer.
- Bradley-Terry assumes one strength per setup inside a cell (no "A is better at small tasks, B at big ones").
- The scoreboard picks each company's best setup per type, which favours companies you tested more setups of.
- Nothing here has been run on real replay results yet: all tests use synthetic grades.
- Effort / reasoning settings are not written by apply (setups do not record them yet).

## P6: ways in (MCP server, Claude Code plugin, dashboard)

```bash
node src/cli.ts compare [--project P] [--type T] [--setups opus,codex] [--json]   # offline
node src/cli.ts mcp [--max-budget 10] [--db FILE]     # MCP server on stdio
node src/cli.ts hook enable|disable|status            # optional end-of-task recording
node src/cli.ts version
npm run build:plugin                                  # bundle dist/ into plugin/engine/
```

### MCP server (`benchstick mcp`)

Five tools for any MCP client (Claude Code, Cursor, Codex, Gemini CLI, Claude Desktop):

| Tool | Does | Network / writes |
|---|---|---|
| `benchstick_scan` | scan logs into the DB, per-setup digest with 95% intervals and findings | offline |
| `benchstick_compare` | setups side by side: observational (logs) + controlled (graded replays) | offline, read-only |
| `benchstick_recommend` | recommendation card per project; without grades, says so and shows the log view | offline, read-only |
| `benchstick_replay` | replay approved tasks under a hard `budget_usd` | **model providers, money** |
| `benchstick_apply` | write recommended models into project settings | **writes files** |

No SDK: `src/mcp/protocol.ts` implements the JSON-RPC 2.0 / MCP stdio subset a tools-only server needs
(initialize with version negotiation, ping, tools/list, tools/call, cancellation, and server-to-client
`elicitation/create`). Zero runtime dependencies stays true.

**Every tool call runs in a child `benchstick` process** (`src/mcp/spawn.ts`, the only MCP file allowed
`child_process`). The offline guard is one-way per process, so a long-lived server could not keep scan
offline and still replay; per-call children run scan/compare/recommend/apply under the guard exactly as
in a terminal. The server process itself imports no network code (CI import-graph test). Children run one
at a time; SQLite now has a 15 s busy timeout for the hook / server / terminal overlap.

**Replay and apply never act on the first call.** Without `confirm_token` they return the dry-run estimate
or the exact settings diff, plus a token: an HMAC (random per-server secret, 15-minute expiry) over the
tool name and the exact arguments (and, for apply, the plan hash). Changing the budget, setups or project
invalidates it. When the client supports MCP elicitation (Claude Code 2.1.334 does), the server also asks
the human directly and starts nothing unless they tick "Yes". Apply passes `--expect-plan HASH`, so if
grades or a settings file changed since the preview, nothing is written (exit 3). Replay: `budget_usd` is
required and capped by `--max-budget` (default $10), only one batch at a time, runs detached in the
background (job files in `~/.benchstick/mcp-jobs/`, status via `{"job_id": ...}`), and
`--allow-weak-sandbox` / `--allow-unpriced` are not reachable from MCP (terminal only).

### Claude Code plugin (`plugin/`)

`.claude-plugin/plugin.json` (declares the provider hosts replay may reach), `.mcp.json` (the server),
`skills/benchstick/SKILL.md`, `commands/benchstick.md` (`/benchstick scan | report | compare`),
`hooks/hooks.json` (Stop + SessionEnd → `benchstick hook record`), `scripts/benchstick.mjs` (launcher).

The launcher runs the bundled engine (`plugin/engine/`, from `npm run build:plugin`) or `$BENCHSTICK_BIN`.
It never falls back to `npx benchstick` or PATH: a plugin must never download code at run time. (Note from P6: the
product was then called Yardstick, and the npm name `yardstick` belongs to an unrelated package; renamed to
Caliperly in P7, then to Benchstick in December 2026.)

Verified here against the real Claude Code 2.1.334: `claude plugin validate --strict plugin` passes; a
`claude -p "/benchstick scan" --plugin-dir plugin` run connected the MCP server, listed all five tools as
`mcp__plugin_benchstick_benchstick__*`, resolved the unnamespaced `/benchstick scan`, called
`benchstick_scan`, and fired the Stop and SessionEnd hooks, which ingested the session. Real hook payloads
are in `test/fixtures/hooks/`.

**Hook (optional, off by default).** `benchstick hook enable` turns it on. On Stop / SessionEnd it ingests
that one session (plus subagent transcripts) into the database, skipping survival and the report, so tasks
survive Claude Code's 30-day transcript cleanup even if you rarely run a full scan. It always exits 0,
prints nothing, and never stores `last_assistant_message`. Claude Code's payload has no "was the user
happy" field, so the hook adds durability, not a new outcome signal.

### Dashboard

`benchstick scan` / `report` still write one HTML file, now with: a headline (the recommendation, or an
honest "not enough data" with the next step), key-number tiles, section navigation, light/dark/auto theme,
**share mode** (blurs project names, paths, prompts and card titles for screenshots; the file still contains
them), a table filter, keyboard-sortable tables, print styles, and a `Content-Security-Policy` of
`default-src 'none'` so the page cannot fetch anything even if a string slipped through. Works with
JavaScript off (toggles are hidden until the script runs). Checked in headless Chromium at 1280 px and
390 px (no horizontal scroll, no console errors, no requests).

### P6 limits

- **MCP protocol:** Claude Code 2.1.334 first probes `server/discover` with protocol `2026-07-28`; Benchstick
  answers "method not found" and the client falls back to `initialize` (2025-11-25). Verified working, but
  the newer protocol itself is not implemented. Only Claude Code was tried; Cursor, Codex, Gemini CLI and
  Claude Desktop are untested.
- **Confirmation is only as strong as the client.** A token proves a preview happened, not that a human
  read it. The real gates are elicitation (when supported) and the client's tool-permission prompt (both
  tools are annotated destructive / open-world). In headless `claude -p` runs elicitation may be
  auto-cancelled, which correctly means nothing runs.
- **Node 24 is required on PATH** for the plugin. Claude Code's native installer does not ship Node, so
  some users will hit the launcher's "needs Node 24" message.
- **Not published anywhere yet.** No marketplace listing, no npm package (and the npm name must change
  before P7), no plugin icon (the directory profile warns).
- `/benchstick report` refreshes via `benchstick_scan` with `skip_survival` (there is no separate report tool;
  the plan lists exactly five tools).
- Replay jobs started from MCP keep running if the server exits (by design); status after a server
  restart is inferred from the job's output file and whether its process is alive.

## P8: growth (more tools, teams, add-ons, alerts, leaderboard client, GitHub Action)

### More log adapters

`benchstick scan` now reads every registered tool (src/adapters/logs/index.ts). `benchstick tools`
lists them with the folder used and how the format was checked.

| Tool | Default folder | Format checked against |
|---|---|---|
| Claude Code | `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) | real transcripts (2.0.x, 2.1.x) |
| Codex CLI | `$CODEX_HOME/sessions` (default `~/.codex/sessions`), `rollout-*.jsonl` | field names in the 0.173.0 binary only: **unverified** nesting |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.json(l)` | source of `@google/gemini-cli-core` 0.72.0 |
| Aider | none: `--aider-logs DIR` (finds `.aider.chat.history.md`) | source of `aider-chat` 0.86.2 |

Options: `--tools codex,gemini-cli`, `--<tool>-logs DIR`. `--logs DIR` alone keeps its old meaning
(Claude Code only). Not supported: OpenCode (its storage format changed between versions and could not
be checked), Cursor (closed, undocumented SQLite), Cline/Roo, Windsurf, Copilot agent.

Honest limits per tool: Gemini CLI stores the project as a slug or hash, resolved through
`<project>/.project_root` or `~/.gemini/projects.json` (else no survival/rules for that session).
Aider logs only the session start time (durations unknown), rounds token counts (cost approximate) and
only SEARCH/REPLACE edits are read.

### Team mode (no code, no prompts)

```bash
benchstick team export --member ana --project ~/code/web --as "web app"   # writes ~/.benchstick/team/ana.team.json
benchstick team check bundles/*.json
benchstick team merge bundles/*.json [--json]
```

A bundle holds anonymous scan groups (tool, model, task type, band, main language; groups under 3
tasks dropped; custom model names become "other") and shareable Task Cards. `check` and `merge` reject
unknown fields, private cards and `x-` extension fields. `merge` pools scan groups (observational) and
ranks setups from the cards with Bradley-Terry and a bootstrap over cards (5+ cards per level).

For CI or a new laptop, a **shared suite** is a folder of PRIVATE cards in the team's own repository:
`benchstick card export --out .benchstick/suite`, then `benchstick suite import .benchstick/suite --repo .`.

### Add-on impact, variants and badges

`benchstick impact` shows two kinds of evidence, never mixed:

- **Controlled**: replay `claude-code:<model>` and `claude-code:<model>+<variant>` on the same tasks.
  Variants live in `~/.benchstick/variants.json`:
  `{"rev": {"addon": {"kind": "skill", "name": "code-review"}, "copy": [{"from": "/abs/skill", "to": ".claude/skills/code-review"}], "args": []}}`.
  `copy` goes into the run's isolated HOME; `args` are appended (placeholders `{home}` `{workspace}` `{model}`).
  Verdict from P(with beats without): helps / hurts / no clear effect (95% interval vs 50%), 10+ tasks.
  Whether a tool honours a given folder or flag is that tool's behaviour: check one run first.
- **Observational**: tasks that used a skill, subagent, MCP server or plugin command vs tasks that
  did not, inside the same setup + type + band; findings need 20+ tasks each side. Installed-but-unused
  add-ons are invisible to it.

`benchstick badge <variant> [--out DIR]` writes `<variant>.svg` and `<variant>.evidence.json`, only
from controlled evidence with 10+ tasks.

### New-model alerts

`benchstick watch models [--providers a,b] [--rerun]` fetches each provider's model list (network, only
when you run it; `--offline` fails it before any request). The first check records what exists; later
checks print new ids (filtered by `include` / `exclude` in `~/.benchstick/watch.json`), append to
`~/.benchstick/alerts.json` and print the exact `benchstick run` command to compare them with your
baseline. `--rerun` runs it under the hard budget only if `watch.json` also says
`"rerun": {"enabled": true, "baseline": [...], "budgetUsd": N}`. Benchstick never schedules itself:
use cron / launchd / Task Scheduler / a scheduled CI job.

### Community leaderboard (client only)

`benchstick leaderboard preview` prints the exact payload (anonymous groups, the month, the version) and
its SHA-256. `benchstick leaderboard submit --endpoint URL` sends it only after you type "yes", or with
`--yes --expect-hash <SHA-256>` when there is no terminal. **There is no leaderboard server and no
default endpoint.** The payload has no member id, so a server cannot link or de-duplicate submissions.

### GitHub Action

`action/action.yml` + `action/example-workflow.yml`: on changes to instruction files, `.claude/`,
`.codex/`, `.gemini/`, `.mcp.json` or `.benchstick/`, weekly, or by hand: import the shared suite,
dry-run, replay under the budget, grade, write `recommend` + `impact` to the job summary, upload
shareable cards + the report. **Not run on GitHub yet**; see action/README.md for limits (bubblewrap on
Ubuntu 24.04 runners, tools must be installed, never `pull_request_target`).

### Names

New code takes the product name, command, folder and env prefix from `src/brand.ts`.

## Layout

```
src/adapters/logs/claude-code.ts   JSONL -> normalized Session (redacts everything it emits)
src/tasks/split.ts                 Session -> Tasks (heuristic, see header comment)
src/tasks/classify.ts              task type + difficulty band (P1)
src/tasks/language.ts              English / not-English detection for the English-only heuristics (P1)
src/tasks/edits.ts                 lines the AI added per successful Edit/MultiEdit/Write (P1)
src/signals/                       corrections, interrupts, failures/retries, rework,
                                   rules.ts + instructions.ts: rule-violation checks (P1)
src/survival/git.ts                read-only pure-TS git object reader (P1)
src/survival/survival.ts           7/30-day line survival on trunk (P1)
src/stats/ci.ts                    Wilson + seeded bootstrap intervals (P1)
src/report/truth.ts                per-setup / per-stratum rows with intervals, findings (P1)
src/pricing/                       price table (dated), model-id normalization, overrides, cost
src/privacy/                       redaction rules, runtime offline guard
src/store/db.ts                    node:sqlite store
src/report/                        aggregation per setup/project, static HTML
src/adapters/providers/           provider adapters, registry, retry, HTTP error mapping (P2)
src/net/http.ts                    the only network code: fetch transport, offline + local-only checks (P2)
src/agent/                         neutral minimal agent: prompt, tools, bash, limits, loop (P2)
src/commands/                      providers / models / prices / agent run commands (P2); harvest / run / runners (P3)
src/replay/                        harvest, estimate, budget, setups, sandbox (clone), isolation (bwrap / sandbox-exec /
                                   unshare), proxy, exec, runners/ (Claude Code, Codex, Gemini CLI, neutral), replay.ts (P3)
src/grade/                         P4: check detection, kept/future tests from git, API shape, rules, efficiency,
                                   workspace (sandboxed grading clone), judge/ (panel, blinding, agreement),
                                   visual/ (PNG, diff, headless-browser capture), grade.ts (orchestrator)
src/rubric/                        P4: taste rubric learned from instructions, memory, corrections, overrides
src/stats/bradley-terry.ts         P5: Bradley-Terry (Newton, prior), cluster bootstrap, Elo
src/recommend/                     P5: outcomes (pair verdicts), rank (cells), answers (cards, Pareto, scoreboard),
                                   observational (scan findings per project), apply (writers, diff, backup, undo)
src/report/answers-html.ts         P5: "What to use" report section with the cost-vs-quality SVG
src/report/digest.ts, dashboard.ts P6: JSON digest for scan/compare; dashboard shell (tiles, nav, share mode, CSP)
src/commands/compare.ts, hook.ts   P6: `benchstick compare`, `benchstick hook`
src/hooks/record.ts                P6: end-of-task hook ingest
src/mcp/                           P6: protocol (JSON-RPC stdio), tools, confirm tokens, jobs, spawn (children), main
plugin/                            P6: Claude Code plugin (manifest, skill, command, hooks, MCP config, launcher)
scripts/build-plugin.mjs           P6: bundle dist/ into plugin/engine/
src/brand.ts                       P8: product name, command, folder and env prefix in one place
src/adapters/logs/                 P8: index.ts (registry + contract), codex.ts, gemini-cli.ts, aider.ts, common.ts
src/share/                         P8: anonymous.ts (anonymous groups), team.ts, suite.ts, badge.ts, leaderboard.ts
src/recommend/impact.ts            P8: add-on impact (controlled from variants, observational from scan)
src/replay/variants.ts             P8: with/without add-on setup variants
src/alerts/                        P8: watch.ts (snapshots, diffs, re-run plan), list-models.ts (network)
src/commands/team, suite, impact, leaderboard, watch .ts   P8 commands
action/                            P8: GitHub Action + example workflow (not run on GitHub yet)
src/scan.ts, src/cli.ts            pipeline + CLI
test/fixtures/                     fake logs, sessions, prices, privacy samples
```

## Honest limits

- Observational data: harder tasks go to stronger models. The report compares setups only inside the
  same task type + difficulty band and states a difference only when both have 20+ tasks there and their
  95% intervals don't overlap. For most personal histories that means "no clear difference yet".
- Difficulty bands use files written and lines added, not turns/time/cost (those are outcomes: a
  struggling model would push its own tasks into a harder band). Lines are still partly an outcome.
- Survival matches lines by content on your trunk branch (origin's default branch as last fetched, else
  main/master). Reformatted lines count as removed; renamed files count as deleted; code written through
  shell commands is invisible; a stale `origin` ref makes recent code look like it survived. SHA-256 and
  reftable repositories are not supported yet (reported, never guessed).
- Claude Code deletes transcripts after 30 days by default. Tasks stay in Benchstick's database, so scan
  at least monthly to get 30-day survival.
- Rule checks are heuristics. "Asked to commit" and "don't touch X" are English-only; instruction files
  are read as they are today, not as they were when the task ran.
- Correction detection and type keywords are English-only. Non-English tasks are now detected and left
  out of correction rates (shown as "N not English") instead of counting as zero corrections.
- Claude Code's log format is undocumented and changes between versions. The adapter was checked
  against real 2.1.x logs; older versions are covered only by fake fixtures.
- Task splitting and correction detection are English-only heuristics.
- Cost is the API list-price equivalent, not what a Pro/Max subscriber pays.

### P2 limits

- **Nothing was called for real.** Every adapter is tested against hand-written responses in the
  documented shapes, not recordings of live calls (no keys were used). The first real run against
  each provider may surface field-name or behaviour drift; the adapters' header comments list every
  assumption (e.g. Gemini 3 thinking levels, OpenAI reasoning-item echo with `store: false`, which
  OpenAI-compatible endpoints accept `max_tokens`).
- **Prices**: OpenAI flagship and Google prices were read from the companies' own pages on
  2026-12-02; xAI, some OpenAI models (Terra, Luna, older GPT-5.x) and OpenAI's long-context tier come
  from third-party trackers and are tagged `secondary-source`. OpenAI's page showed half the tracker's
  price for Terra/Luna in a table whose tier label could not be read: verify those two. Anthropic's
  prices are unchanged from P0 (2026-11-03).
- **Effort is not truly equal.** "high" maps to each provider's own knob (Anthropic effort, OpenAI
  reasoning effort, Gemini thinking level/budget, OpenRouter reasoning, gpt-oss on Ollama). Several
  models have no knob (xAI over the generic API, most local models); the run records
  `effortApplied`. Thinking tokens are counted differently by each company, which is why
  comparisons use money and time, not tokens.
- **Reasoning carry-over differs.** Anthropic thinking blocks, OpenAI reasoning items and Gemini
  thought signatures are sent back between turns. DeepSeek/other OpenAI-compatible reasoning text
  and Ollama thinking are not (many endpoints reject them), which may handicap those models slightly.
- **No streaming.** Requests are non-streaming with a 10-minute timeout and 16k output tokens per
  turn, so a very long single response can time out.
- **`agent run`'s bash tool is not sandboxed**: it runs real commands with your permissions in
  `--workspace` (which may not be your home folder or a parent of it). Use a scratch copy. Env-var
  scrubbing is by name only; a `.env` file in the workspace is readable by the model. (P3 `run`
  sandboxes the same agent's bash; prefer it.)
- `--local-only` is an in-process host check, not a firewall.

### P3 limits

- **No real tool was run.** Claude Code, Codex CLI and Gemini CLI are driven with flags and output
  formats written from their docs; tests use fake binaries that print those shapes. Run
  `benchstick runners` first: it shows which of our flags each installed tool's `--help` does not
  mention. Expect to adjust `runners.json` on the first real run. Specific doubts: Codex's own
  `--sandbox workspace-write` nested inside bubblewrap; Gemini CLI auth with only `GEMINI_API_KEY`
  in an empty HOME; Claude Code refuses `--dangerously-skip-permissions` when run as root.
- **Replay uses API keys**, not your logged-in subscription session (the run's HOME is empty on
  purpose). Costs are API list prices.
- **bubblewrap and sandbox-exec were not available here.** Their argument lists / profile are
  unit-tested, not run. What did run here: the clone, lock-down, capture, fingerprint, proxy, the
  `unshare` no-network namespace (tested: a connection that works outside fails inside), and full
  batches with fake tools and a fake provider.
- **On Linux the "model API only" rule for CLI tools is cooperative**: they keep the host network
  and are pointed at the proxy with `HTTPS_PROXY` etc. A program that ignores proxy settings is not
  stopped (it is on macOS, where the profile allows only the proxy port). The neutral agent's
  commands have no network at all.
- **Money cap for CLI tools is checked between runs**: Benchstick cannot stop a tool mid-call, so one
  run can overshoot by its own cost (Claude Code gets `--max-budget-usd` if its `--help` lists it).
  The neutral agent is capped before every model call.
- **Estimates are rough**: the original task's tokens priced at each model, 0.5x to 2.5x.
- **Replay starts from a clean clone**: no `node_modules`, no `.env`, no build output. Use
  `--setup-command` (runs with network, inside the sandbox; its files are excluded from the patch).
- **Only the opening request is replayed.** Tasks with later prompts are flagged; their accepted
  result also reflects instructions the replay never sends.
- The "starting commit" is trunk just before the task; work on a feature branch is only replayable
  when its first edits match trunk.
- Each run clones the whole repository (no hardlinks): slow for very large repositories.
