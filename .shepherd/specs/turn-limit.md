# turn-limit: long chat turns finish

Chat stops a turn after 15 minutes, counting time spent waiting for the person. Past 60% of the context window it also clears old tool output on almost every step, so a local server rereads the history each time.

## Goal

A turn has a limit the person can set, and clearing no longer happens step after step.

## Requirements

- R1: **Setting.** `chat.turnTimeoutMs` in the config sets how long one chat turn may work; unset keeps 15 minutes.
- R2: **Waiting.** Time spent waiting for an approval, a question or a plan answer counts against neither the turn nor its subagents.
- R3: **Message.** A turn stopped for time says so, how to carry on and which setting raises the limit.
- R4: **Batches.** A clearing pass runs only when it frees at least 15% of the context window, or when the history has reached the summary threshold.
- R5: Untested code: `src/chat/tui.tsx`.
- R6: Untested code: `src/index.ts`.

## Out of scope

- The limits of `shepherd task`, the fix loop and subagents.
- The token budget and the clearing start and summary thresholds.

## Expected places

- src/chat/compaction.ts
- src/chat/session.ts
- src/chat/tui.tsx
- src/config/index.ts
- src/index.ts
- src/loop/guards.ts
- src/loop/task.ts
- src/types.ts
- tests/turn-limit.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.
- A4: A test shows time at a prompt does not stop a turn.
- A5: A test shows a long turn clears in a few batches.

## Risks

- A longer limit lets a model that is going in circles run longer.
- Between passes the history is larger than before, so each step sends more.