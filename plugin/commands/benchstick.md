---
description: Benchmark your AI coding setups on your own tasks (scan, report, compare)
argument-hint: scan | report | compare [project or task type]
---

The user ran `/benchstick $ARGUMENTS`. Use the Benchstick MCP tools (server `benchstick`) and follow
the benchstick skill's rules for reporting (label observational vs controlled, quote intervals, no
"% of quality" claims).

Read the first word of the arguments:

- **scan** (or no arguments): call `benchstick_scan`. Summarise in a few sentences: how many tasks and
  setups, any findings (only the ones Benchstick lists), which setups have too little data, and the
  dashboard path. Mention that nothing left the machine.
- **report**: call `benchstick_scan` with `skip_survival: true` to refresh the data and the dashboard,
  then give the user the dashboard path from the result (a single offline HTML file they can open in a
  browser and screenshot). Offer to open it.
- **compare**: call `benchstick_compare`. If the remaining arguments name a task type (ui, bugfix,
  feature, refactor, tests, docs, infra, research, review, game) pass it as `task_type`; otherwise pass
  them as `project`. Explain the result in plain words, separating "from your logs" from "from
  graded replays".

Anything else: explain the three subcommands in one line each. Do not start a replay or apply from this
command; if the user wants one, explain that it costs money / writes files and needs their approval.
