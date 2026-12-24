# tui-design: the chat screen reads like a verification instrument

The user asked for the chat screen to look like a professional harness. It used one accent colour for branding, showed a ticked to-do in the same green as a success, and its status rail broke into three columns on long paths.

## Goal

A quiet, aligned chat screen where colour reports state only.

## Requirements

- R1: **Colour is state.** Green only for a passing test or typecheck command without shell control; amber for waiting on the person; red for failure. A completed to-do is not green.
- R2: **Work log.** Tool calls render one per row with aligned labels; a call rejected before it starts is shown too.
- R3: **Decisions.** Approvals and questions sit behind a left bar with their keys in a column.
- R4: **Dock.** The input sits between two rules; one status line below it never wraps.
- R5: **Masthead.** The session opens with the name, version, workspace, model, session and history.

## Out of scope

- Key bindings, commands and behaviour.
- The website and its design notes.
- Theme names and palette values.

## Expected places

- src/chat/tui.tsx
- src/chat/view.ts
- tests/tui-view.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- The screen has no automated rendering test, so layout is checked by hand.