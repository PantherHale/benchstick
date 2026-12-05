# Benchstick GitHub Action

Re-runs a team's **shared suite** whenever a model, tool, skill or instruction file changes, under a
hard money cap, and writes the result to the job summary plus an artifact (shareable Task Cards and
the HTML report).

> **Status: not yet run on GitHub.** The action file and example workflow are checked by
> `test/action/action.test.ts` (inputs, secrets handling, commands exist), but no real workflow run
> has happened. Expect to fix small things on the first run. Read "Known limits" first.

## 1. Make the suite (once, on a laptop)

```bash
benchstick scan && benchstick harvest            # find replayable past tasks
benchstick harvest --approve <ids>              # pick 10-20 good ones
benchstick card export --out .benchstick/suite   # PRIVATE cards: they contain the request text
git add .benchstick/suite && git commit -m "Benchstick suite"
```

Private cards hold the original request, follow-ups, file names and commit ids. They belong in
**your own** repository only. Never put them in a public repository.

## 2. Add the workflow

Copy [`example-workflow.yml`](example-workflow.yml) to `.github/workflows/benchstick.yml`, set
`setups` and `budget`, and add the API keys your setups need as repository secrets
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, ...).

To compare a skill/plugin/MCP server, define a variant in `.benchstick/variants.json` and add both
`claude-code:<model>` and `claude-code:<model>+<variant>` to `setups`; `benchstick impact` in the
summary then shows the controlled with/without result.

## Inputs

| Input | Required | Default | Meaning |
|---|---|---|---|
| `setups` | yes | | comma-separated setups |
| `budget` | yes | | hard USD cap for the whole run |
| `suite` | | `.benchstick/suite` | folder of private Task Cards |
| `runs` | | `1` | runs per setup and task |
| `judges` | | empty | judge panel for the taste layer |
| `cli` | | `npx --yes benchstick@0.1.0` | how to start Benchstick (the npm package is **not published yet**: point this at a checkout until it is) |
| `allow-weak-sandbox` | | `false` | run without the bubblewrap file sandbox |
| `trunk` | | `main` | branch the suite's commits live on |

## Known limits

- **Not run on GitHub yet.** See the status note above.
- **Sandbox on Ubuntu 24.04 runners.** Ubuntu 24.04 restricts unprivileged user namespaces with
  AppArmor, which can stop bubblewrap. If the replay step refuses to start, either allow it on the
  runner or set `allow-weak-sandbox: 'true'` (the runner is throwaway, but the AI then sees the
  whole runner filesystem, including this checkout and its git history).
- **Real tools must be installed on the runner.** `claude-code:` / `codex:` / `gemini-cli:` setups
  need that CLI on PATH (add an install step). `agent:` setups need nothing extra.
- **Secrets.** Keys are passed only through `env`. Never trigger this from `pull_request_target` or
  from forks.
- **Cost.** Every push to the watched paths runs the suite. The budget is a hard cap per run, not per
  month: use `paths` and `concurrency` (as in the example) to keep runs rare.
