# Task Card spec v1

A Task Card describes **one AI coding task taken from real work** and **how each setup did on it**.
It is plain JSON, defined by a JSON Schema (draft 2020-12):
[`task-card-v1.schema.json`](task-card-v1.schema.json).

Status: **v1.0, draft for feedback.** Benchstick is the only producer today. The schema's `$id` is a
URN (`urn:benchstick:spec:task-card:1`) until it has a stable public URL.

## Why a shared format

Benchmarks built from your own work are only comparable if tools describe tasks and results the same
way. A Task Card is small enough to emit from any agent, eval harness or CI job, and strict enough that
a shareable card cannot leak code by accident.

## Shape

```jsonc
{
  "specVersion": "1.0",
  "id": "a4e3da4cbda638bdd6d1e3ec",        // shareable: opaque hash, 8-64 [A-Za-z0-9_-]
  "visibility": "shareable",                // or "private"
  "createdAt": "2026-12-02T12:00:00.000Z",
  "producer": { "name": "benchstick", "version": "0.1.0" },
  "task": {
    "type": "bugfix",                       // ui bugfix feature refactor tests docs infra research review game other
    "band": "small",                        // no-code small medium large, or null
    "languages": ["typescript"],
    "source": { "tool": "claude-code", "model": "alpha-medium", "recordedAt": "2026-11-01T00:00:00Z" },
    "checks": [{ "kind": "test" }, { "kind": "typecheck" }]
  },
  "original": { "costUsd": 0.84, "turns": 14, "survival": [{ "days": 7, "rate": 0.95 }, { "days": 30, "rate": 0.86 }] },
  "runs": [
    {
      "setup": { "id": "codex:beta-pro", "runner": "codex", "provider": "beta", "model": "beta-pro", "company": "beta", "level": "setup", "local": false },
      "runIndex": 1,
      "status": "completed",
      "costUsd": 0.31, "costSource": "price-table", "durationMs": 95000, "turns": 9,
      "scores": { "exec": 1, "acceptance": 0.5, "taste": 0.5, "visual": null },
      "rules": { "violations": 0, "findings": [] },
      "efficiency": { "costRatio": null, "timeRatio": 1 }
    }
  ]
}
```

Full examples: [`examples/private.json`](examples/private.json),
[`examples/shareable.json`](examples/shareable.json). (Fake data, fictional model names.)

## Rules

- **Scores are 0 to 1, higher is better. `null` means "not measured", never zero.** A consumer must not
  average a `null` as 0.
- `scores.exec`: share of the project's own checks (build, typecheck, lint, tests) that pass.
- `scores.acceptance`: match with the code the person kept (their tests and public API).
- `scores.taste`: share of blind pairwise judgements won against the other setups on the same task.
- `scores.visual`: 1 minus the mean pixel difference against the accepted UI.
- `setup.level`: `model` when every model ran in the same neutral agent (only the model changed),
  `setup` when each model ran in its own real tool. Do not rank the two levels together.
- `original.survival`: share of the AI's landed lines still in the repository N days after they landed.
- `band`: the higher of two levels, files written (1 / 2-4 / 5+) and lines added (up to 40 / 41-250 / 251+).
- **Extensions:** any key starting with `x-` is allowed at the top level, in `task`, `original`, each run
  and `scores`. Every other unknown key is invalid, so typos are caught.

## Shareable cards

A card with `"visibility": "shareable"` **must not** contain `task.request`, `task.followUps`,
`task.files`, `task.repo`, `checks[].command` or `runs[].rules.details`, and its `id` must be an opaque
token (not a session id). The schema enforces this, so a validator rejects a leaky card. Benchstick also
keeps only the day of `recordedAt` in shareable cards.

The schema cannot see inside free text you add under `x-` keys, model names or setup ids: check those
before you share.

## Validate

```bash
benchstick card validate my-card.json other.json   # any producer
benchstick card schema                              # print the schema
benchstick card export [--shareable] [--out DIR]    # cards for your graded replay tasks
```

Any JSON Schema 2020-12 validator works too. Benchstick ships a small built-in validator
(`src/spec/validate.ts`) that implements exactly the keywords this schema uses, so it keeps zero
runtime dependencies; its tests fail if the schema starts using a keyword it does not implement.

## Versioning

`specVersion` is `"1.0"`, and each version has its own schema file. Adding optional fields makes a
minor version (`1.1`, new file); removing a field or changing its meaning makes a new major version.
Because unknown keys are invalid, a 1.1 card will not pass the 1.0 schema: consumers pick the schema by
`specVersion`. Producers that want 1.0 consumers to accept extra data should put it under `x-` keys.
