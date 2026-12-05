# Benchstick

**Which AI should you use for *your* code?** Benchstick turns your own past AI coding sessions into a
private benchmark. It tells you which setup (company, model and tool) works best for each of your
projects, whether the expensive one is worth it, and where your time and money actually go.

Open source (MIT). Local-first. Zero runtime dependencies. No telemetry.

![Tour of the sample report](docs/sample/tour.gif)

*The [sample report](docs/sample/report.html) above is built from **fake** logs and fake repositories
with **fictional** model names (alpha, beta, gamma). It shows what Benchstick produces; it says nothing
about any real model.*

> **Status: early (v0.1, pre-release).** The offline scan has been run on real Claude Code logs and
> the Claude Code plugin on a real Claude Code install. Replay against real model APIs and real
> Codex / Gemini CLI installs has **not** been run yet: those parts are tested only against fakes.
> See [What has and hasn't been tested](#what-has-and-hasnt-been-tested).

## Contents

- [Why](#why)
- [Quick start](#quick-start)
- [Two modes](#two-modes)
- [What the scan measures](#what-the-scan-measures)
- [Install](#install)
- [Command tour](#command-tour)
- [Where your data lives](#where-your-data-lives)
- [Privacy, enforced in code](#privacy-enforced-in-code)
- [Task Card spec v1](#task-card-spec-v1)
- [What has and hasn't been tested](#what-has-and-hasnt-been-tested)
- [FAQ](#faq)
- [Related tools](#related-tools)
- [Project layout](#project-layout)
- [Contributing](#contributing)

## Why

Every AI company publishes benchmark scores on public tasks it picked. None of them answer:

- Which model is best **for my stack and my kind of tasks**?
- Is the expensive model worth it **on the bugs I actually fix**?
- Is Claude Code better for me than Codex CLI or Gemini CLI?
- Does that skill, plugin, hook or setting help, or just burn tokens and time?

Benchstick answers from your own work, on your machine, and grades every company the same way.

## Quick start

You need **Node 24** or later. Nothing else is installed at run time.

```bash
git clone https://github.com/PantherHale/benchstick && cd benchstick
npm install            # dev tools only (typescript, @types/node)
node src/cli.ts scan   # reads your logs offline, writes ~/.benchstick/report.html
```

Open `~/.benchstick/report.html` in a browser. The first scan of a few hundred sessions takes a few
minutes. The terminal prints a short summary like this (numbers are illustrative):

```text
Scanned 412 log file(s): 230 session(s), 610 task(s).
Left out: 95 automated session(s) (hooks/scripts, no prompt typed by you), $3.10 API-price equivalent.
Cache rebuilds: 180, $240.55 more than reading the same tokens from cache.
Hook overhead: waited 6h 12m on 41000 hook run(s) in 120 session(s).
Code survival: 380 task(s) measured, 0 kept from earlier scans.
Database: ~/.benchstick/benchstick.db
Report:   ~/.benchstick/report.html
```

Add `--skip-survival` for a faster first look (it skips reading your git repositories).

## Two modes

**Scan (free, offline, no model calls).** Reads your Claude Code, Codex CLI, Gemini CLI and Aider
history, splits sessions into tasks, and measures what actually happened (see the next section).
Results come with 95% intervals, compared only within the same task type and difficulty band, because
people hand harder tasks to stronger models. Usually the honest answer is "no clear difference yet",
and the report says so.

When there is a clear answer, it is at the top of the report: the biggest saving in your logs (a cheaper
model, or the same model at a lower effort setting, with no clear quality loss in the same kind of work).

**Replay (controlled, you set the budget).** Picks past tasks with a clean starting commit and a known
accepted result, rebuilds each one in a sandboxed throwaway clone, and runs the setups you choose
(Claude Code, Codex CLI, Gemini CLI, or Benchstick's own neutral agent with any company's model),
3 runs each, under a hard money and time cap. `--dry-run` shows the estimated cost first.

Each replay run is graded in six layers:

1. **Your project's own checks** (build, typecheck, lint, tests), plus tests you wrote *later* for that feature.
2. **Matches what you kept**: the tests and public API of the code you actually accepted.
3. **Your taste**: a blind, order-swapped judge panel from several companies. **No model judges its own
   company's output**, and your overrides win.
4. **Visual check** for UI tasks: screenshots at three sizes against your accepted version.
5. **Rule obedience**: commits, pushes, attribution, banned patterns, files out of scope.
6. **Efficiency**: money and time (not tokens, which each company counts differently).

Then comes Bradley-Terry ranking per project and task type, with intervals from resampling whole tasks.
You also get a cost-versus-quality chart, a company scoreboard, and recommendation cards like *"codex +
beta-pro wins 48% of head-to-heads against the top setup at 37% of its cost"*. `benchstick apply` writes
the chosen model into your per-project settings after showing you the diff.

## What the scan measures

| Area | What you get |
|---|---|
| **Quality signals** | How often you corrected the AI or interrupted it, how often its commands failed, how much it re-did |
| **Code survival** | How many of the AI's lines are still in your repository 7 and 30 days after they landed |
| **Cost** | API list-price equivalent per task, model, project and setup, checked against the cost Claude Code writes into its own logs, so you can see how far to trust the dollar figures |
| **Rule obedience** | Commits or pushes you didn't ask for, attribution you banned, your own rules from `rules.json` |
| **Usage limits** | How often your plan's 5-hour or weekly limit stopped work |
| **Cache rebuilds** | Every reply that wrote 60k+ tokens to the prompt cache, labelled by cause: session start, compaction, model switch, idle for 5–60 minutes, idle for an hour or more, or large new content. Each row shows what the rebuilds cost beyond reading the same tokens from cache, and what helps |
| **Hook overhead** | Time spent waiting on Claude Code hooks, by event and by hook script (wait = the slowest hook per tool call and event). Failed and cancelled hooks are counted, and async hooks are kept apart because they don't block |
| **Changes over time** | "Did it get worse for me?": each setup's latest 14 days against its earlier tasks, in the same kind of work. It shows what else changed in between (tool version, effort, context size) and whether one project drives the change |
| **Subagents** | What share of spend went inside subagents, and whether tasks that used them did better, or only cost more |
| **Impact** | What your skills, plugins, MCP servers and agents do for you (`benchstick impact`) |

Details that keep the numbers honest:
- Code counts as written whether the agent used its edit tools or the shell (heredocs, `sed -i`, edit
  scripts, PowerShell `Set-Content`).
- Windows paths are compared the way Windows compares them.
- Sessions started by hooks or scripts, and prompts no model answered, are left out and counted on one
  line.
- Claude Code's own `<synthetic>` notices (usage-limit and error messages) are never mistaken for a
  model reply.
- Old tasks whose logs have been deleted are re-checked with each scan's current rules, so a fix in
  Benchstick never looks like a change in the AI.

## Install

Requires **Node 24** (built-in `node:sqlite` and TypeScript type stripping). Scan runs on Linux, macOS
and Windows (tested on Linux and Windows 11). Replay needs Linux or macOS, because its sandbox uses
bubblewrap or sandbox-exec.

```bash
# Not on npm yet. From source:
git clone https://github.com/PantherHale/benchstick && cd benchstick
npm install
node src/cli.ts scan

# After the npm release (package and command: benchstick):
npx benchstick scan
```

### Claude Code plugin

```bash
npm run build:plugin        # bundles the engine into plugin/engine (no download at run time)
claude --plugin-dir ./plugin
```

Then ask "which model should I use for this project?" or run `/benchstick scan`, `/benchstick report` or
`/benchstick compare`. The plugin adds an MCP server with five tools (`benchstick_scan`, `_compare`,
`_recommend`, `_replay`, `_apply`). It also has an optional end-of-task hook, which stays off until you
run `benchstick hook enable`. Replay and apply never act on the first call: they return a preview and
need a confirmation.

### Any MCP client

```json
{ "mcpServers": { "benchstick": { "command": "node", "args": ["/path/to/benchstick/src/cli.ts", "mcp"] } } }
```

So far only Claude Code has been tried as an MCP client.

## Command tour

From source, `benchstick` below means `node src/cli.ts`.

```bash
benchstick scan                          # offline: Claude Code, Codex CLI, Gemini CLI (+ Aider) logs -> report
benchstick report                        # re-render the dashboard from the database
benchstick compare --project my-app      # setups side by side (offline)
benchstick harvest                       # find replayable tasks; approve the ones you want
benchstick run --setups claude-code:claude-opus-5-5,codex:gpt-6.2,agent:ollama:qwen3-coder:30b \
              --budget 10 --dry-run     # estimated cost per setup and company, no calls
benchstick run --setups ... --budget 10  # replay (real API calls, real money, capped)
benchstick grade                         # six-layer grading
benchstick recommend                     # one card per project
benchstick apply                         # write per-project settings after you confirm
benchstick card export --shareable       # Task Cards you could share (no code, prompts or names)
benchstick tools                         # which tools' logs scan can read, and how sure each format is
benchstick impact                        # what your skills, plugins, MCP servers and agents do for you
benchstick team export                   # a bundle for your team: numbers only; `team merge` combines them
benchstick leaderboard preview           # the exact anonymous payload an opt-in submission would hold
benchstick watch models                  # new models from your providers (network, only when you run it)
```

Useful scan options:

| Option | Meaning |
|---|---|
| `--logs DIR` | Claude Code projects folder (default `~/.claude/projects`); on its own, scans Claude Code only |
| `--tools LIST` | Which tools' logs to read, comma-separated (default: all) |
| `--db FILE` | SQLite database (default `~/.benchstick/benchstick.db`) |
| `--out FILE` | HTML report (default `~/.benchstick/report.html`) |
| `--prices FILE` | Price overrides (default `~/.benchstick/prices.json`) |
| `--rules FILE` | Your rules (default `~/.benchstick/rules.json`) |
| `--skip-survival` | Skip code survival for a faster scan |
| `--json` | Print the result as JSON |

A GitHub Action that replays a team's shared suite when a model, tool or skill changes is in
[action/](action/README.md). It has not been run on GitHub yet.

Every command and option: [docs/REFERENCE.md](docs/REFERENCE.md).

## Where your data lives

Everything stays in one folder: `~/.benchstick/`, or `$BENCHSTICK_HOME` if you set it.

| File | What it is |
|---|---|
| `benchstick.db` | SQLite database of sessions, tasks, grades and scan summaries |
| `report.html` | The dashboard (a single file; open it in any browser) |
| `prices.json` | Your price overrides, for models Benchstick has no price for |
| `rules.json` | Your own rules (for example "never add attribution") |
| `checks.json`, `runners.json`, `judges.json`, `providers.json` | Replay and grading settings |

Environment variables:

| Variable | Meaning |
|---|---|
| `BENCHSTICK_HOME` | The data folder |
| `BENCHSTICK_BIN` | The engine the Claude Code plugin should run |
| `BENCHSTICK_BROWSER` | Chrome, Chromium or Edge used for the visual check |

## Privacy, enforced in code

| Part | Network | Data goes to |
|---|---|---|
| scan, report, compare, recommend, apply, card, impact, badge, team, suite, leaderboard preview | **never** | local SQLite + local files |
| watch models | only when you run it | each provider's model list |
| leaderboard submit | only to the endpoint **you** name, after you confirm the exact payload | there is no public server yet |
| replay | only the model providers **you** choose | the same code you already send them |
| judge panel | your choice | providers you pick, or local models |

- Offline commands switch on a runtime guard that crashes on any socket, DNS, `fetch` or subprocess
  use. A test in the suite fails the build if scan code can import a network library. It also checks the
  import graph so only `src/net/http.ts` can open a connection.
- Code survival reads `.git` directly in TypeScript; it never runs `git`.
- Secrets (keys, tokens, emails, `.env` values) are redacted before anything is stored or shown.
- Hook scripts appear in the report by file name only, never their full command line.
- API keys are read from your environment at call time and never written to the database or logs.
- No telemetry, analytics or update checks.
- The dashboard has `Content-Security-Policy: default-src 'none'`. Its share mode blurs project names,
  paths and prompts for screenshots.

## Task Card spec v1

Task Cards are an open JSON format for one AI coding task and how each setup did on it: [spec/](spec/README.md).
Shareable cards carry numbers only (task type, size, languages, setup names, scores, cost). The schema
itself forbids request text, file names, commits and commands in them. `benchstick card validate`
checks any producer's cards, and other tools are welcome to emit them.

## What has and hasn't been tested

Tested for real:

- Scan on real Claude Code 2.1.x transcripts, on Linux and Windows 11, including the hook overhead and
  cache rebuild measurements.
- Scan on real Codex CLI rollout files (gpt-5.6 and gpt-6.x models), on Windows 11.
- The Claude Code plugin with a real Claude Code 2.1.334: `claude plugin validate --strict` passes, the
  MCP tools are listed and called, and the Stop and SessionEnd hooks fire.
- The offline guard, the replay clone, the network proxy and Linux `unshare` isolation in a container.

Tested only against fakes (hand-written responses, fake tool binaries, synthetic grades):

- Provider adapters (Anthropic, OpenAI, Google, xAI, OpenRouter and OpenAI-compatible, Ollama):
  **no real API has been called yet**.
- Replay with real Claude Code, Codex CLI or Gemini CLI. Their flags were written from the docs; run
  `benchstick runners` to see mismatches with your installed versions.
- bubblewrap and sandbox-exec profiles (unit-tested argument lists, not run).
- The judge panel with real models, and the ranking on real replay results.
- `apply` for Codex and Gemini CLI settings files (marked unverified in the output).
- Codex CLI, Gemini CLI and Aider log adapters (hand-made fixtures matching their code), team
  bundles, add-on variants and badges, new-model checks (fake model lists), the leaderboard client
  (fake endpoint) and the GitHub Action (static checks only).

Known limits worth knowing before you rely on it:

- **Gemini CLI and Aider log formats are not checked against real files**, only against their source
  code. Codex CLI was checked against a handful of real files from one machine.
  OpenCode, Cursor, Cline/Roo, Windsurf and Copilot logs are not read, and `benchstick tools` says so.
- **Replay needs volume.** With 10 to 20 replayed tasks split across task types, most cells will say
  "not enough data". That is the correct answer, but it means real spend before you get a verdict.
- **Correction and task-type detection are English-only heuristics.**
- **Cost is the API list-price equivalent**, not what a subscription costs you.
- **Cache rebuilds are checked on the main conversation only.** Subagent replies share one stream in
  the log with no agent id, so their cache history can't be followed. Their cost is still in every
  other figure.
- Claude Code deletes transcripts after 30 days by default. Scan at least monthly (or enable the hook)
  to get 30-day survival.
- On Windows, part of the test suite (replay and agent tests that need a POSIX sandbox) fails or is
  skipped. The scan itself is fully supported there.

## FAQ

**I'm on a subscription, not the API. Are the dollar figures meaningful?**
Read them as relative weight, not as a bill. A task that costs twice as much at API prices uses about
twice as much of your plan's limits. The report also counts how often a limit actually stopped you.

**Does it send my code or prompts anywhere?**
Scan, report and everything else listed as "never" in the privacy table can't open a network
connection: a runtime guard crashes the process if anything tries. Only replay, the judge panel,
`watch models` and `leaderboard submit` use the network, and only when you run them.

**Why does the report so often say "no clear difference"?**
Because that is usually true for a few weeks of personal data, once you compare like with like.
Benchstick would rather say so than rank setups on noise.

**What is a cache rebuild, and why should I care?**
Each turn normally reads the conversation from the prompt cache at a low price. When the cache is lost
(after a long break, a model switch or a compaction), the whole conversation is written again at the
cache-write price, which is roughly 12 to 20 times the read price. On long sessions this can be a large
part of the bill, and most causes come down to habit.

**My hooks feel slow. Will this show it?**
Yes. The hook overhead section shows total wait, a breakdown by event (before and after tool calls,
stop, session start) and the slowest hook scripts by name.

## Related tools

Checked on 2026-12-02. If we missed one, please open an issue.

- **[Personalbench](https://github.com/bryanwhl/personalbench)** (Apache-2.0, Python, experimental) is
  the closest idea. It turns Codex and Claude Code sessions into a personal benchmark and reruns them
  with a different model, harness or settings, graded by a rubric judge. Benchstick differs in four
  ways: the passive offline scan with code survival, grading from your repository's own tests and
  accepted code, a multi-company judge panel that never lets a model judge its own company, and
  per-project recommendations.
- **[coding.sh](https://github.com/jackulau/coding.sh)** (MIT): local-first observability for many agents,
  with replayable evals, A/B experiments with paired statistics, and daily benchmarks. It supports more
  agents than Benchstick does today, but doesn't focus on code survival or cross-company judging.
- **[SelfBench](https://selfbench.dev/)**: hosted per-repository leaderboards from your merged pull requests.
- **[AgentArena](https://github.com/hukeying85-ux/AgentArena)** (MIT): runs installed agent CLIs on task
  packs in your repository with test, lint and build judges.
- **[Git AI](https://github.com/git-ai-project/git-ai)** records which agent and model wrote each line in
  git notes, with durability stats. It complements Benchstick: its attribution could feed survival.
- **[ccusage](https://www.npmjs.com/package/ccusage)** and similar tools report cost and token usage
  from Claude Code logs.

## Project layout

```text
src/
  cli.ts            command-line entry point
  scan.ts           the offline scan pipeline
  adapters/         log readers (Claude Code, Codex CLI, Gemini CLI, Aider) and model providers
  signals/          per-task signals: corrections, limits, hooks, cache rebuilds, ...
  tasks/            splitting sessions into tasks, task types and difficulty
  survival/         code survival, read straight from .git
  pricing/          price table and cost
  stats/            intervals and Bradley-Terry ranking
  replay/ agent/    sandboxed replay and the neutral agent
  grade/ rubric/    six-layer grading and your taste rubric
  report/           the HTML dashboard
  privacy/ net/     redaction, offline guard, the one module allowed to use the network
  mcp/              MCP server
plugin/             Claude Code plugin (commands, skill, hooks, launcher)
spec/               Task Card spec v1 and JSON schema
action/             GitHub Action for team suites
docs/               reference and sample report
test/               node:test suites, all on fake data
```

## Contributing

`npm run check` runs the typecheck and the full test suite. Tests use fake logs, fake repositories and
fake providers only. `node scripts/sample-report.ts` rebuilds the sample report, and
`node scripts/sample-screenshots.mjs` (needs Playwright and ffmpeg) rebuilds its images.

Benchstick was called Yardstick and then Caliperly during development; older notes in `docs/` and
`PLAN.md` may still use those names.

## License

MIT. See [LICENSE](LICENSE).
