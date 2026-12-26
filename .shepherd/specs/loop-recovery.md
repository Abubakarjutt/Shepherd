# loop-recovery: a turn survives the failures that are not the user's

See `research/analysis/harness-principles.md`, rows 4 to 8.

## Goal

A full window, a busy server, a quiet stream or a crash does not throw away a turn.

## Requirements

- R1: **Overflow.** When the server says the context does not fit, the chat trims the history and sends the step again, once per step. Without something to trim, the turn ends as before.
- R2: **Retry.** Overloaded and server errors are re-issued like rate limits, with growing waits.
- R3: **Retry-after.** A wait the server asks for is honoured, up to 60 seconds.
- R4: **Idle timeout.** A streaming request to an OpenAI-compatible server is cut off only after a silence, not after a total length. A stream that breaks is a connection error.
- R5: **Persist per step.** A persisted chat writes each step to the session log as it happens.
- R6: **Thinking after an edit.** When history is rewritten by trimming or summarising, signed thinking blocks are removed from what is sent.

## Out of scope

- Cross-provider fallback.
- Retrying authentication or bad-request errors.

## Expected places

- src/providers/types.ts
- src/providers/anthropic.ts
- src/providers/openai.ts
- src/providers/responses.ts
- src/loop/step.ts
- src/chat/session.ts
- src/chat/compaction.ts
- tests/loop-recovery.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.

## Risks

- Overflow is recognised from the server's error code or wording; a server that words it differently ends the turn as before.
- More retries make a hard outage take longer to report.