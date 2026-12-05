# Benchstick for Claude Code

Find out which AI coding setup (coding tool + model, from any company) works best on **your**
projects, measured on your own tasks instead of public leaderboards.

## What you get

- **MCP tools** (server `benchstick`): `benchstick_scan`, `benchstick_compare`, `benchstick_recommend`
  (free, offline: nothing leaves your machine), `benchstick_replay` (re-runs your tasks with other
  models under a hard budget; costs money) and `benchstick_apply` (writes the recommended model into
  project settings). Replay and apply always show a preview first and act only after you approve it.
- **`/benchstick scan | report | compare`** slash command.
- **Skill** that tells Claude when to use Benchstick and how to report results honestly (intervals,
  observational vs controlled, no invented "% of quality" figures).
- **Optional hook**: after `benchstick hook enable`, each session is saved to Benchstick's local
  database when a turn or session ends, so your history survives Claude Code's 30-day transcript
  cleanup. Off by default; offline; never blocks Claude Code.
- **Dashboard**: one offline HTML file (`~/.benchstick/report.html`) with a share mode for screenshots.

## Install

```
/plugin install benchstick --marketplace PantherHale/benchstick
```

Or from a shell: `claude plugin marketplace add PantherHale/benchstick`, then `claude plugin install benchstick@benchstick`.

## Setup

Needs Node 24 or newer on your PATH (`node --version`). The engine is bundled in `engine/` by
`npm run build:plugin` in the Benchstick repository. To use a checkout instead, set
`BENCHSTICK_BIN=/path/to/benchstick`. The plugin never downloads code: it runs only the bundled engine or the one you point it to.

Replay is capped at $10 per batch from MCP by default. Data lives in `~/.benchstick` (`BENCHSTICK_HOME`).
