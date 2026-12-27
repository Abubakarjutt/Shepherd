# chat-check-followups — checks Shepherd runs do not repeat, mislead or overrule the user

## Goal

When chat runs the project checks, the person can see that Shepherd ran them and how they ended, and the model is not pushed past what the person asked.

## Requirements

- R1: No repeats — a check that already ran is not run again until the code has changed.
- R2: Failures stick — a later check passing does not clear an earlier configured check that failed on the same code.
- R3: Clear sender — the failure message says it comes from Shepherd, not the user, and that what the user said still applies.
- R4: Visible — on the chat screen, runs made by Shepherd are labelled, and a check that exited non-zero or timed out is marked failed with that reason.
- R5: Untested code: `src/chat/tui.tsx`. It only passes values to the functions in `src/chat/view.ts`, and the screen has no rendering test.

## Out of scope

Print mode and `shepherd task` output.

## Expected places

- src/chat/unchecked.ts
- src/chat/session.ts
- src/chat/view.ts
- src/chat/tui.tsx
- src/loop/step.ts
- src/types.ts
- tests/chat-check-followups.test.ts
- README.md

## Acceptance checks

- `bun run typecheck`, `bun run lint` and `bun run test` pass.

## Risks

A check that fails for a passing reason, such as a flaky test, is not retried by Shepherd until the code changes.