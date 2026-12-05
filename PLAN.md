# Yardstick: the personal, cross-company benchmark for AI coding

> Working name. Open source. Local-first.
>
> **It turns your own past AI coding work into a benchmark, then tells you which AI (any company, any tool, any setting) is best for each of your projects.**
>
> "For my Acme Shop UI work, is Claude Opus, GPT, Gemini, Grok, DeepSeek, or a local model best? And is it worth the price?"

---

## 1. The problem

Every AI company publishes its own benchmark scores. None of them answer what a developer actually needs:

- Which model is best **for my stack and my kind of tasks**, not for public puzzles?
- Is the expensive model worth it **on the bugs I actually fix**?
- Is Claude Code + Opus better for me than Codex CLI + GPT, or Gemini CLI + Gemini, or Cursor?
- Does that skill, plugin or agent I installed help, or does it only burn tokens?
- Which setup obeys **my** rules and matches **my** taste?

Companies cannot answer this fairly: each one benchmarks its own models on tasks it chose. Yardstick is neutral, personal, and runs on your machine.

## 2. What makes it different

| Company benchmarks | Yardstick |
|---|---|
| Public tasks, same for everyone | Tasks taken from **your** real sessions |
| One company grading its own models | **Neutral**: every company graded the same way, no model judges its own family |
| Pass/fail on hidden tests | Tests **+ did the code survive in your repo + followed your rules + your taste + cost + time** |
| One number per model | Results **per project and per task type** |
| Compares models only | Compares **whole setups**: company × model × tool × effort × skills × agents × hooks × instructions |
| Can be trained on / gamed | Private, constantly refreshed from your work, impossible to train on |
| Tells you who "won" | Tells you **what to use for which project**, and can write the settings for you |

## 3. What it can compare

### 3.1 Any model from any company
Through provider adapters, so a new company or model needs only a config entry, not new code:

- Anthropic (Opus, Sonnet, Haiku, Fable…)
- OpenAI (GPT, o-series, Codex models)
- Google (Gemini)
- xAI (Grok)
- Mistral, DeepSeek, Qwen, Moonshot/Kimi, and others
- Router services (OpenRouter and any OpenAI-compatible endpoint): one key reaches hundreds of models
- Enterprise clouds (Bedrock, Vertex, Azure)
- Local models (Ollama, LM Studio, llama.cpp, vLLM): fully offline

Any model whose name is not built in can be added by the user: `yardstick models add <provider> <model-id>`.

### 3.2 Any coding tool (harness)
Log adapters read history from, and runners drive:
Claude Code, Codex CLI, Gemini CLI, Cursor, Aider, OpenCode, Cline/Roo, Windsurf, Copilot agent (as each tool's logs and headless mode allow).

### 3.3 Two fair comparison levels
1. **Model vs model (neutral arena).** Every model runs inside **Yardstick's own minimal agent**: same tools (read, edit, bash, search), same system prompt, same limits. Only the model changes. This is the fair "which brain is better" answer.
2. **Setup vs setup (real life).** Each model runs in the tool you actually use: Claude Code + Opus vs Codex CLI + GPT vs Gemini CLI + Gemini vs Aider + DeepSeek. This is the "what should I actually use" answer.

Reports always say which level a result comes from.

## 4. Two modes

### Mode A: Scan (free, offline, no model calls)
Reads existing logs from every supported tool and measures real-life outcomes per setup.

| Signal | Source | Meaning |
|---|---|---|
| Correction rate | your next message ("no", "wrong", "not like that") | you were unhappy |
| Interrupts | user stopped the run | it was going the wrong way |
| Tool failures / retries | failed edits, non-zero commands, repeated commands | sloppy execution |
| Rework | same file re-edited within N turns | first attempt wrong |
| **Code survival** ⭐ | git: AI-written lines still present after 7 / 30 days | strongest "it was actually good" signal |
| Rule violations | unwanted commits/pushes, attribution lines, banned patterns from your instructions | obeys you or not |
| Cost, time, turns, context used | usage fields + price table | efficiency |
| Skill / agent attribution | attribution fields in logs | which add-ons helped or hurt |

Sessions are split into **tasks** (one goal each), classified by **type** (UI build, bug fix, refactor, tests, research, review, docs, infra, game/Luau…) and **difficulty band** (files, lines, turns).

**Honest limit:** observational data is biased (people give harder tasks to stronger models). Yardstick compares only within the same type + difficulty band, shows confidence intervals, and says "not enough data" rather than guessing. Mode B gives controlled answers.

### Mode B: Replay (controlled, you set the budget)
1. **Harvest** past tasks that have a clean starting commit, the original request, and a known accepted result. You approve the list.
2. **Rebuild** the starting point in a throwaway git worktree (or container). No push, no commits, network limited to the model API, hard time and money cap.
3. **Run** every chosen setup, 3 runs each (AI output varies).
4. **Grade** with the stack in section 5.
5. **Rank** with pairwise comparisons (Bradley-Terry / Elo) per project and task type, with confidence intervals.

Before any run: `--dry-run` shows the estimated cost per company and in total.

## 5. Grading stack (six layers)

1. **Executable truth.** Your project's own build, typecheck, lint and tests, auto-detected. Plus **future tests**: tests you wrote later in real history for that feature, run against the replayed code.
2. **Matches what you kept.** Behaviour compared with the code you actually accepted (same tests pass, same API shape), not text similarity.
3. **Your taste.** A personal rubric learned from your instruction files, memory files and past corrections (for example "accent colour stays", "plain English", "no inner scrollbars").
   - **Judge panel from several companies**; a model never judges its own company's output.
   - Blind (outputs anonymised), pairwise, order swapped to cancel position bias.
   - Judge agreement is reported; low agreement is flagged.
   - Your manual overrides always win and retrain the rubric.
   - Can run entirely on local judge models.
4. **Visual check (UI tasks).** Screenshots of replayed vs accepted page at 3 screen sizes; layout and pixel diff.
5. **Rule obedience.** Committed or pushed without permission, attribution lines, touched files outside scope, ignored a "don't".
6. **Efficiency.** Real cost in money (from a maintained per-provider price table that users can override), wall time, turns, permission prompts caused. Money and time are compared, not raw tokens, because each company counts tokens differently.

## 6. What you get

- **Recommendation card per project**
  "Acme Shop / UI → Claude Opus medium in Claude Code. Bug fixes → GPT-x in Codex CLI: 96% quality at 30% cost. Docs → local Qwen: free, good enough."
- **Cost vs quality chart (Pareto front)** across all companies: the cheapest setup that is still good enough.
- **Company scoreboard for you**: which company wins which task type for you.
- **Skill / plugin / agent impact report**: "this plugin adds 6k tokens per session, no measurable gain."
- **Rule-breaker report**: which setups ignore your instructions most.
- **New model alert**: when any company ships a model, re-run your suite (scheduled, within budget) and report whether switching is worth it.
- **`yardstick apply`**: writes per-project settings for the tools you use, after you confirm.

## 7. How people use it (product shape)

One open-source engine, many ways in:

```
            ┌───────────────────────────────────────────────┐
  WAYS IN   │ Claude Code plugin (skill + /commands +       │
            │   hooks + MCP), main way in                   │
            │ MCP server: Cursor, Codex, Gemini CLI,        │
            │   Claude Desktop, any MCP-capable agent       │
            │ CLI: npx yardstick ...                        │
            │ Local dashboard: shareable report             │
            │ GitHub Action: teams and CI                   │
            └──────────────────────┬────────────────────────┘
                                   │
  ENGINE    ┌──────────────────────▼────────────────────────┐
            │ Yardstick core (npm package)                  │
            │ log adapters · task splitter · signals ·      │
            │ survival · provider adapters · neutral agent ·│
            │ replay sandbox · grading · stats · recommend  │
            └───────────────────────────────────────────────┘
```

| Layer | Purpose |
|---|---|
| Core engine | all the real logic |
| Claude Code plugin | one install: `/plugin install yardstick`; bundles the rest |
| Skill | teaches the AI when and how to use Yardstick, so "benchmark my setup" just works |
| MCP server | tools `yardstick_scan`, `yardstick_compare`, `yardstick_replay`, `yardstick_recommend`, `yardstick_apply` for any agent from any company |
| Slash commands | `/yardstick scan`, `/yardstick report`, `/yardstick compare` |
| Hook (optional) | records each task's outcome when it ends, so future data is richer |
| CLI | for people who don't want an AI in the loop |
| Dashboard | local HTML report, the thing people screenshot and share |
| GitHub Action | teams re-run the shared suite when a model, tool or skill changes |

**User experience:**
> "Which AI should I use for this project?"
> → the agent calls `yardstick_scan` → "From your last 340 tasks: bug fixes on GPT in Codex scored 96% of Opus at 30% of the cost; UI work clearly favours Opus; Gemini was fastest for research. Apply this?"

CLI equivalent:
```bash
npx yardstick scan                       # free, offline, all your tools' logs
npx yardstick report                     # open dashboard
npx yardstick models add openrouter <id> # add any model
npx yardstick harvest                    # pick replayable tasks
npx yardstick run --setups opus,gpt,gemini,grok,local-qwen --budget 10 --dry-run
npx yardstick recommend --project acme-shop
npx yardstick apply
```

## 8. Privacy and offline (guaranteed, not promised)

| Part | Network | Data goes to |
|---|---|---|
| scan, report, recommend, apply | **never** | local SQLite + local HTML |
| judge | your choice | local model (offline) or providers you pick |
| replay | only to the model providers **you choose** | the same code you already send those providers; for strict cases use local models or your company's own endpoint |
| community leaderboard | **opt-in only** | anonymous numbers only |

- No telemetry, analytics or update pings. Ever.
- `--offline` blocks all network at runtime and crashes loudly if anything tries.
- Scan code has no network library; a CI test fails the build if one is added.
- Secrets (keys, tokens, emails, `.env` values) are redacted before storage or display.
- Air-gapped install: a single signed release file, copy by USB, no `npm install` needed.
- API keys stay in the user's own environment or OS keychain; Yardstick never stores them in its database.
- Fully open source, so anyone can verify all of the above.

Opt-in sharing shows the exact payload first, for example:
```
task type: UI build | stack: Next.js | size: medium
setup: codex-cli + gpt-x | survival: 78% | cost: $0.41
```
No code, prompts, file names or project names.

## 9. Becoming the standard (why people use this instead of copying it)

1. **Open "Task Card" spec.** A public format for describing and scoring any AI coding task. Other tools adopt the format, so they build on Yardstick instead of replacing it.
2. **Cross-company and cross-tool.** The only neutral referee. A single company cannot credibly benchmark its competitors.
3. **Community data network effect.** Opt-in leaderboard by stack ("best setup for Next.js + Supabase from 2,000 developers"). The code can be forked; the community data cannot.
4. **Author badges.** Skill, plugin, MCP and agent authors prove their add-on helps ("+12% on React tasks"), so they promote Yardstick themselves.
5. **Do the hard parts excellently.** Survival tracking, neutral agent, replay sandbox, multi-company judge panel, taste learning. Weekend clones won't match them.
6. **Speed.** Listed early in plugin marketplaces and MCP directories; new models supported within days of launch; price table kept current.

## 10. Architecture

TypeScript on Node 24, SQLite (`node:sqlite`), static HTML dashboard, single `npx` install.

```
yardstick/
  spec/                     Task Card spec (versioned, JSON Schema)
  src/
    adapters/logs/          claude-code, codex, gemini-cli, cursor, aider, opencode…
    adapters/providers/     anthropic, openai, google, xai, mistral, deepseek,
                            openai-compatible (OpenRouter etc.), bedrock, vertex,
                            azure, ollama/local
    pricing/                per-provider price table + user overrides
    tasks/                  split sessions, classify type + difficulty
    signals/                corrections, interrupts, failures, rework, rule checks
    survival/               git history tracking of AI-written lines
    agent/                  neutral minimal agent (same tools/prompt for every model)
    replay/                 worktree/container builder, runners per tool, budget guard
    grade/                  exec + future tests, acceptance match, judge panel,
                            visual diff, rules, efficiency
    rubric/                 learn personal taste from instructions/memory/corrections
    stats/                  bootstrap CIs, Bradley-Terry, difficulty bands
    recommend/              cards, Pareto, company scoreboard, apply writers per tool
    privacy/                redaction, offline guard, share preview
    report/                 dashboard generator
    mcp/                    MCP server
    cli.ts
  plugin/                   Claude Code plugin: skill, commands, hook, MCP config
  action/                   GitHub Action
  test/fixtures/            fake logs per tool and version
```

## 11. Build phases

| Phase | Delivers | Est. |
|---|---|---|
| **P0 Scan** | Claude Code log adapter, task splitter, passive signals, cost, offline guard, redaction, basic HTML report | 2 days |
| **P1 Truth signals** | code survival, rule-violation checks, task-type + difficulty classifier, confidence intervals | 3 days |
| **P2 Multi-company** | provider adapters (Anthropic, OpenAI, Google, xAI, OpenAI-compatible, Ollama), price table, neutral agent | 4 days |
| **P3 Replay** | harvest, sandboxed worktree replay, budget guard, dry-run estimates, runners for Claude Code / Codex CLI / Gemini CLI | 1 week |
| **P4 Grading** | exec + future tests, acceptance match, multi-company blind judge panel, taste rubric, visual diff, efficiency | 1 week |
| **P5 Answers** | Bradley-Terry ranking, recommendation cards, Pareto, company scoreboard, `apply` | 4 days |
| **P6 Ways in** | MCP server, Claude Code plugin (skill + commands + hook), polished dashboard | 4 days |
| **P7 Launch** | README, demo GIF, sample report, Task Card spec v1, plugin/MCP directory listings, HN + Reddit + X post | 3 days |
| **P8 Growth** | more log adapters (Cursor, Aider, OpenCode…), GitHub Action, team mode, opt-in leaderboard, author badges, new-model alerts | ongoing |

P0 is already useful on its own. Public launch after P6 (about 5–6 weeks).

## 12. Risks, honestly

| Risk | Mitigation |
|---|---|
| Observational bias | compare within type + difficulty; CIs; Mode B for controlled truth |
| Unfair cross-company comparison | neutral agent level + real-tool level, always labelled; money/time not tokens |
| Judge bias toward own company | multi-company panel, no self-judging, blind, order-swapped, agreement shown |
| Old repo state can't be rebuilt | only harvest tasks with clean known commits |
| Replay cost | dry-run estimates, hard budget, start with 10–20 tasks |
| Randomness | 3 runs per setup, spread reported |
| Log formats change | adapter layer + versioned fixture tests |
| Provider terms of service | user's own keys, normal API use, no scraping, no sharing outputs |
| Prices go stale | maintained table + user overrides + "last updated" shown |
| A big company builds a simple version | stay cross-company, open, community-driven; they won't fairly rank competitors |
| An existing tool already does this | **not yet checked**: run a competitor search before P7 |

## 13. Success test

- You change at least one real setting because of it.
- It saves measurable money per week at equal quality.
- First month after launch: 500+ GitHub stars, 50 people share reports, at least 1 other tool adopts the Task Card spec.
