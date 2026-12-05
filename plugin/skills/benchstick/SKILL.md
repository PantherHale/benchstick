---
name: benchstick
description: Benchmark the user's own AI coding setups (coding tool + model, from any company) on their real tasks and recommend which to use per project. Use when the user asks which AI, model or coding tool works best for them or for a project, wants to compare Claude/GPT/Gemini/Grok/local models or Claude Code/Codex/Gemini CLI, asks what their AI coding costs, whether a cheaper model is good enough, or says "benchmark my setup".
---

# Benchstick: which AI should I use for this project?

Benchstick measures the user's OWN history, not public leaderboards. Its MCP tools
(server `benchstick`) do the work; prefer them over guessing.

## Free and offline (no model calls, nothing leaves the machine)

1. **`benchstick_scan`**: reads Claude Code logs into the local database and returns, per setup,
   correction rate, interrupts, rule violations, code survival in git, cost, each with a 95% interval.
   Run it first when the data may be stale. It also rewrites the local dashboard (path in the result).
2. **`benchstick_compare`**: setups side by side, filtered by `project`, `task_type` or `setups`.
3. **`benchstick_recommend`**: the recommendation card per project. Needs graded replays; without them
   it says so and shows what the logs suggest.

## Costs money or writes files: always two steps, always ask

4. **`benchstick_replay`** re-runs approved tasks with several setups under a hard `budget_usd`.
   First call WITHOUT `confirm_token`: you get the cost estimate and a token. Show the estimate
   (per setup, per company, total, budget verdict) and ask the user. Only after an explicit yes, call
   again with the same arguments plus `confirm_token`. Then poll with `{ "job_id": ... }`.
   Tasks must be approved first (`benchstick harvest` in a terminal); grading is `benchstick grade`.
5. **`benchstick_apply`** writes the recommended model into project settings. Same two steps: show the
   diff, get an explicit yes, then confirm. Undo is `benchstick apply --undo <id>` in a terminal.

Never pass a `confirm_token` the user has not approved, never raise a budget on your own, and never
retry with a bigger budget after a refusal.

## How to report results honestly

- Say which kind of evidence an answer comes from: **observational** (from logs; harder tasks go to
  stronger models, so it is biased) or **controlled** (graded replays of the same tasks).
- Quote numbers with their intervals and task counts. "Not enough data" means do not rank.
- Only call a difference real when Benchstick lists it as a finding (intervals do not overlap).
- Use head-to-head win rates ("beats X in 64% of tasks, 51–75%"). Do not convert them into
  "N% of the quality" or "as good as" claims Benchstick did not make.
- Costs are API list-price equivalents; subscription users may not pay them.

## Without the MCP server

The same engine is a CLI: `benchstick scan`, `benchstick compare`, `benchstick recommend`,
`benchstick run --dry-run`, `benchstick apply`. In this plugin it is
`node "${CLAUDE_PLUGIN_ROOT}/scripts/benchstick.mjs" <command>`.
