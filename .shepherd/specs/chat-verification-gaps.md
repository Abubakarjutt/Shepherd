# chat-verification-gaps: wire gate runs into chat turn tracking and prompt

Chat currently tracks only typecheck/lint/tests/build commands via CheckWatch. The gate stages (test-proof, test-integrity, ai-review, property-gen) run only inside the `shepherd gate` pipeline and are invisible to chat turns. This spec makes the harness recognize gate runs as check commands and update the system prompt to mention gate verification.

## Goal

Wire gate verification into chat turns so the harness tracks and reminds about gate runs. Currently chat tracks only typecheck/lint/tests/build commands; the gate stages (test-proof, test-integrity, ai-review, property-gen) run only inside the `shepherd gate` pipeline and are invisible to chat turns. This spec makes the harness recognize gate runs as check commands and update the system prompt to mention gate verification.

## Requirements

R1: Recognize `shepherd gate` as a check command in CheckWatch so gate runs are tracked.
R2: Recognize `bun run gate` (and similar package manager commands) as check commands.
R3: Update CHAT_SYSTEM_PROMPT to mention gate verification alongside tests and typecheck.
R4: Tests cover the new check command recognition for both `shepherd gate` and `bun run gate`.
R5: Tests cover the system prompt update with verbatim assertions.

## Out of scope

- Auto-running the gate at turn end (the task runner already does this).
- Per-stage gate tracking (test-proof, test-integrity, ai-review, property-gen individually).
- Config changes for gate commands (the gate pipeline is already configured).

## Expected places

- `src/chat/unchecked.ts` — add CHECKS pattern for `shepherd gate` and add `gate` to the bun/npm/pnpm/yarn pattern.
- `src/chat/prompt.ts` — update CHAT_SYSTEM_PROMPT to mention gate verification.
- `tests/chat-verify.test.ts` — add tests for the new check command recognition and system prompt assertions.

## Acceptance checks

- Full suite passes with no regressions.
- Gate passes (all stages including test-proof).
- New tests cover the check command recognition and system prompt update.
- No trailing newline in the spec file.

## Risks

- Adding `gate` to the CHECKS patterns might match unintended commands (e.g., `bun run gatekeeper`). Mitigation: use `(?![\w-])` to prevent partial matches.
- System prompt changes might affect existing tests. Mitigation: add verbatim assertions for the new prose lines.