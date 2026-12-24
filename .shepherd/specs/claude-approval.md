# claude-approval: the approval prompt is a numbered list, like Claude Code

The user asked for the approval prompt to be laid out like Claude Code's.

## Goal

A prompt that is quick to read and can be answered with the arrows or a number.

## Requirements

- R1: **List.** The prompt shows a title, the request, the reason, then `1. Yes`, `2. Yes, and don't ask again`, `3. No`. The command-wide grants sit on one dim line.
- R2: **Pointer.** The arrows move it and Enter confirms it. Enter does nothing until the pointer has moved.
- R3: **Keys.** `1 y`, `2 a`, `3 n`, `f`, `b` and Esc do what they did.
- R4: **Plans.** A plan offers only yes and no; `2` now rejects.

## Out of scope

- What a saved rule covers.
- Question prompts and pickers.

## Expected places

- src/chat/approval.ts
- src/chat/tui.tsx
- tests/approval.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- An arrow press followed by a stray Enter confirms whatever the pointer is on.