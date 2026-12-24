# approval-attention: a request waiting on the person is hard to miss

A chat session sat for 16 minutes on an approval that looked like work in progress: the box was above the running commentary and the spinner kept turning.

## Goal

When chat needs the person, they can tell.

## Requirements

- R1: **Placement.** Approval and question panels are drawn after the busy block and checklist, next to the input and status line; the typing caret stays on the input line.
- R2: **Still.** While a panel is up, no spinner or timer is drawn and the screen does not redraw on its own.
- R3: **Bell.** The terminal bell rings once for each new approval or question.

## Out of scope

- The `notifications:` config and its command hook.
- What needs approval.

## Expected places

- src/chat/tui.tsx
- tests/tui-view.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- With `notifications.bell` on, an approval rings twice at once.
- Whether a bell is audible or shown depends on the terminal.