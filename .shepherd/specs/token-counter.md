# token-counter: the status line shows tokens used

The user could not tell how many tokens a session had used; only /cost showed it.

## Goal

Token use is visible without asking.

## Requirements

- R1: **Totals.** The status line shows the session's input tokens (cached included) and output tokens, from the same ledger as `/cost`, updated as each model step finishes.
- R2: **One row.** The status line still never wraps; context use and permission mode outrank the totals for space.

## Out of scope

- Dollar cost on the status line.
- Carrying totals into a resumed session.

## Expected places

- src/chat/view.ts
- src/chat/tui.tsx
- tests/tui-view.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A server that reports no usage gets estimated counts.