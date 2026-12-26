# tool-discipline: edits are safe, errors show up at once, and stop means stop

See `research/analysis/harness-principles.md`, rows 9 to 12.

## Goal

The model does not overwrite work it has not seen, learns of broken code from the edit itself, and the user can stop a turn without waiting.

## Requirements

- R1: **Read first.** Overwriting an existing file that the session has not read is refused with the reason.
- R2: **Changed since read.** Writing or editing a file that changed on disk after the session last saw it is refused until it is read again.
- R3: **Trailing space.** When `old_string` is not found exactly, a single match that differs only in trailing spaces or line endings is edited, and the result says so.
- R4: **Diagnostics.** With language servers configured, a successful edit or write reports the errors in that file.
- R5: **Stop.** An interrupt cancels the model request in flight and the running foreground command, and the history stays valid.

## Out of scope

- Fuzzy matching of anything but trailing space and line endings.
- Sandboxing chat commands.

## Expected places

- src/tools/index.ts
- src/tools/tracker.ts
- src/chat/session.ts
- src/loop/step.ts
- src/gates/runner.ts
- src/providers/types.ts
- src/providers/anthropic.ts
- src/providers/openai.ts
- src/providers/responses.ts
- tests/tool-discipline.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.

## Risks

- A command that writes files makes the next edit ask for a fresh read.
- A cancelled command may leave work half done.