Fake Gemini CLI chat recordings (no real user data), written by hand to match the
source of @google/gemini-cli-core 0.72.0 (chatRecordingService.js, chatRecordingTypes.d.ts,
config/storage.js, config/projectRegistry.js). Not files from a real run.

- `v0.72-shape/tmp/acme-app/`: slug folder with `.project_root`, a JSONL recording using
  upserts, `$patch`, `$set`, `$rewindTo`, a subagent recording in `chats/<parentId>/`.
- `v0.72-shape/tmp/<sha256>/`: an older hash-named folder with a single-object `.json`
  recording; its project is found by hashing the paths in `projects.json`.
