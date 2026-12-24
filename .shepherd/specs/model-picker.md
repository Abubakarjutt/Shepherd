# model-picker: /model lets you choose with the keyboard

/model printed a list with nothing to select; switching needed a second command.

## Goal

Choosing a model is one command and a keypress.

## Requirements

- R1: **Picker.** `/model` with no argument opens a list of the served models with the current one highlighted; ↑↓ move, Enter selects, 1-9 pick directly, Esc closes.
- R2: **Window.** At most 10 rows are drawn, keeping the highlighted one in view.
- R3: **Unchanged.** `/model <number|model|provider>` still switches directly, and a server that cannot answer is still reported.

## Out of scope

- Loading or unloading models on a server.
- Searching within the list.

## Expected places

- src/chat/tui.tsx
- src/chat/models.ts
- tests/model-discovery.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- The picker opens after the servers answer, up to 3 seconds later, and then takes the keyboard.