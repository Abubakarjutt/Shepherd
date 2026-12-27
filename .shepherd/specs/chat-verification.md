# chat-verification — chat runs the checks before it calls a change done

## Goal

In `shepherd chat`, the verifier decides whether a change is done, not the model.

## Requirements

- R1: Harness-run checks — before a turn that changed code can finish, chat runs the configured typecheck, lint, tests and build commands. A failure goes back to the model, at most three rounds. Permissions, approval and hooks apply as for any command. `chat.verify: false` turns it off.
- R2: Exit status — `chat --print` exits non-zero when the checks still fail.
- R3: Honest detection — a command whose exit status can hide a failure does not count as a check, and files changed by shell commands count as changes.
- R4: Default model — this repository names `local/qwen4`, which its server serves. Changes existing tests: `tests/config.test.ts`, `.shepherd.yaml`.

## Out of scope

The test proof, and `enforcement: report-only`.

## Expected places

- src/chat/session.ts
- src/chat/tui.tsx
- src/chat/unchecked.ts
- src/config/index.ts
- src/index.ts
- src/loop/step.ts
- src/types.ts
- tests/chat-verify.test.ts
- tests/config.test.ts
- .shepherd.yaml
- README.md

## Acceptance checks

- `bun run typecheck`, `bun run lint` and `bun run test` pass.

## Risks

A turn that edits code now takes as long as the checks do.