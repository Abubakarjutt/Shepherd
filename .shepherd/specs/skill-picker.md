# skill-picker: search and choose a skill from /skills

With 146 skills, a printed list and prefix hints were not a usable way to choose one.

## Goal

Find a skill by typing part of what it is and put its command in the input.

## Requirements

- R1: **Search.** `/skills` opens a picker; typing filters by words in the name or description, name matches first. `/skills <text>` opens it filtered.
- R2: **Choose.** ↑↓ move, Enter puts `/<name> ` in the input without running it, Esc closes.
- R3: **Window.** At most 10 rows are drawn, keeping the highlighted one in view.

## Out of scope

- Running a skill directly from the picker.
- Enabling or disabling skills.

## Expected places

- src/chat/tui.tsx
- src/chat/skills.ts
- tests/external-skills.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A skill that shares a built-in command's name still runs the command.