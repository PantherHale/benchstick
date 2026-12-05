Fake Codex CLI rollout files (no real user data).

- `v0.173-shape/`: written by hand to the record shapes described in
  src/adapters/logs/codex.ts. Record and field names were found in the Codex CLI
  0.173.0 binary; the nesting is NOT confirmed against a real rollout file.
- `early-2025/`: the early shape (first line `{id, timestamp, instructions}`,
  bare response items, `record_type: state`), from public descriptions.

Replace these with sanitized real rollouts as soon as one is available.
